import { randomUUID } from 'crypto'
import { BaseCallbackHandler } from '@langchain/core/callbacks/base'
import { getContext, type MeteringRuntimeContext } from './context'
import { chooseCostUsd, costFromEnd, costFromMessageMetadata, modelOf, tokensOf, usdToNano } from './cost'
import { incrCounter, recordCall } from './redis'

export const RECORDER_NAME = 'vora_meter_recorder'
const MAX_CALL_ID_LENGTH = 100
// 실행이 끝날 때 아직 안 끝난 외부 호출 기록을 기다리는 최대 시간(recordCall 자체의 마감과 같다).
const DRAIN_MS = 250

// 외부 호출 기록은 기다리지 않고 던져 두지만, 실행이 끝나기 전에 정산(hold 삭제)이 먼저 오면 원가가 ORPHAN 이 된다.
// 그래서 실행 문맥별로 진행 중인 기록을 모아 두었다가 runWithRecorder 가 끝나기 직전에 짧게 기다린다.
const pendingByContext = new WeakMap<MeteringRuntimeContext, Set<Promise<unknown>>>()

/** 실행이 끝나기 전에, 아직 쓰는 중인 외부 호출 기록을 `DRAIN_MS` 까지만 기다린다. 던지지 않는다. */
export async function drainExternalCalls(ctx: MeteringRuntimeContext): Promise<void> {
    const pending = pendingByContext.get(ctx)
    if (!pending || pending.size === 0) return
    let timer: NodeJS.Timeout | undefined
    const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DRAIN_MS)
    })
    try {
        await Promise.race([Promise.allSettled([...pending]), bound])
    } finally {
        clearTimeout(timer)
    }
}

interface RunState {
    model: string
    tokenCost?: number
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'

function usageMetadataOf(output: unknown): unknown {
    const first = isRecord(output) && Array.isArray(output.generations) ? output.generations[0] : undefined
    const generation: unknown = Array.isArray(first) ? first[0] : undefined
    return isRecord(generation) && isRecord(generation.message) ? generation.message.usage_metadata : undefined
}

/**
 * LLM 호출 1번마다 원가를 hold 에 더하는 LangChain 핸들러. 미터링되는 실행 1건당 인스턴스 1개다.
 * - `_awaitHandler:true`: 기록이 끝나야 그 LLM 호출이 끝난 것으로 친다(마지막 호출이 답변 끝보다 먼저 반영).
 * - LLM 이벤트만 받는다. `lc_prefer_streaming` 을 켜지 않아 비스트리밍 호출을 스트리밍으로 바꾸지 않는다.
 * - 모든 실패는 삼킨다(fail-open).
 */
class MeterRecorder extends BaseCallbackHandler {
    name = RECORDER_NAME
    private readonly runs = new Map<string, RunState>()
    private readonly recorded = new Set<string>()

    constructor(private readonly ctx: MeteringRuntimeContext) {
        super({ ignoreChain: true, ignoreAgent: true, ignoreRetriever: true, ignoreCustomEvent: true, _awaitHandler: true })
    }

    // 상태가 갈라지지 않게 복사본을 만들지 않는다.
    copy(): this {
        return this
    }

    handleLLMStart(
        _llm: unknown,
        _prompts: string[],
        runId: string,
        _parent?: string,
        extraParams?: Record<string, unknown>,
        _tags?: string[],
        metadata?: Record<string, unknown>
    ) {
        try {
            this.runs.set(runId, { model: modelOf(extraParams?.invocation_params, metadata) })
        } catch {
            incrCounter('recorder_error')
        }
    }

    // 스트리밍 원가는 토큰 이벤트의 값이 정확하다 — 끝 값은 LangChain 이 2배로 합친다. 마지막으로 본 값을 쓴다.
    handleLLMNewToken(_token: string, _idx: unknown, runId: string, _parent?: string, _tags?: string[], fields?: unknown) {
        try {
            const chunk = isRecord(fields) ? fields.chunk : undefined
            const message = isRecord(chunk) ? chunk.message : undefined
            const cost = costFromMessageMetadata(isRecord(message) ? message.response_metadata : undefined)
            if (cost === undefined) return
            const state = this.runs.get(runId)
            // 여러 chunk 가 usage 를 실을 때 마지막 값이 최종이다. 이미 양수 원가를 봤다면 뒤늦은 0 으로 지우지 않는다.
            if (state && !(cost === 0 && (state.tokenCost ?? 0) > 0)) state.tokenCost = cost
        } catch {
            incrCounter('recorder_error')
        }
    }

    async handleLLMEnd(output: unknown, runId: string, _parent?: string, _tags?: string[], extraParams?: Record<string, unknown>) {
        await this.finish(runId, 'OK', extraParams, output)
    }

    async handleLLMError(_err: unknown, runId: string, _parent?: string, _tags?: string[], extraParams?: Record<string, unknown>) {
        await this.finish(runId, 'ERROR', extraParams)
    }

    private async finish(runId: string, status: 'OK' | 'ERROR', extraParams: Record<string, unknown> | undefined, output?: unknown) {
        try {
            const state = this.runs.get(runId)
            this.runs.delete(runId)
            if (extraParams?.cached) return // 캐시 적중: 실제 HTTP 호출이 없었다
            if (this.recorded.has(runId)) return
            this.recorded.add(runId)
            const costUsd = status === 'OK' ? chooseCostUsd(state?.tokenCost, costFromEnd(output)) : state?.tokenCost
            await recordCall({
                ns: this.ctx.ns,
                step: this.ctx.step,
                attempt: `${this.ctx.attempt}.${this.ctx.nonce}`,
                callId: runId,
                costNano: usdToNano(costUsd),
                status,
                model: state?.model ?? '',
                tokens: tokensOf(usageMetadataOf(output)),
                ts: Date.now()
            })
        } catch {
            incrCounter('recorder_error')
        }
    }
}

export function createRecorder(ctx: MeteringRuntimeContext): MeterRecorder {
    return new MeterRecorder(ctx)
}

export interface ExternalCall {
    callId?: string
    model?: string
    /** 제공사가 준 usd 원가. 숫자가 아니면 nocost. */
    costUsd?: unknown
    /** `{input_tokens, output_tokens}` 모양이면 토큰으로 기록한다. */
    usage?: unknown
    status: 'OK' | 'ERROR'
}

/** LangChain 밖에서 직접 부른 LLM(Decision Tools 등)의 원가 기록. 문맥이 없으면 no-op. 기다리지 않고 절대 던지지 않는다. */
export function recordExternalCall(call: ExternalCall): void {
    try {
        const ctx = getContext()
        if (!ctx) return
        const callId =
            typeof call.callId === 'string' && call.callId && call.callId.length <= MAX_CALL_ID_LENGTH ? call.callId : randomUUID()
        const write = Promise.resolve(
            recordCall({
                ns: ctx.ns,
                step: ctx.step,
                attempt: `${ctx.attempt}.${ctx.nonce}`,
                callId,
                costNano: usdToNano(call.costUsd),
                status: call.status,
                model: modelOf({ model: call.model }, undefined),
                tokens: tokensOf(call.usage),
                ts: Date.now()
            })
        ).catch(() => incrCounter('recorder_error'))
        let pending = pendingByContext.get(ctx)
        if (!pending) pendingByContext.set(ctx, (pending = new Set()))
        const tracked = pending
        tracked.add(write)
        void write.then(() => tracked.delete(write))
    } catch {
        incrCounter('recorder_error')
    }
}
