import { metering } from 'flowise-components'
import type { IExecuteFlowParams } from '../Interface'

type MeteringData = Pick<IExecuteFlowParams, 'metering' | 'baseURL' | 'signal'>

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'

/**
 * 외부 호출자 실행의 결과를 끝남 상태로 나눈다. 빈 답(EMPTY)은 `text` 가 문자열이고 비었을 때만이다 —
 * 모양을 모르는 결과를 빈 답(= 0원)으로 단정하지 않는다(알 수 없으면 OK).
 */
function summarize(result: unknown): { status: 'OK' | 'EMPTY'; tools: string[] } {
    if (!isRecord(result)) return { status: 'OK', tools: [] }
    const tools = Array.isArray(result.usedTools)
        ? result.usedTools.flatMap((t) => (isRecord(t) && typeof t.tool === 'string' ? [t.tool] : []))
        : []
    const empty = typeof result.text === 'string' && result.text.trim() === '' && result.json === undefined
    return { status: empty ? 'EMPTY' : 'OK', tools }
}

/** 최상위 외부 호출자 실행이 끝났음을 VORA 에 알린다(`buf:end`). 본문은 싣지 않고, 실패해도 실행 결과를 바꾸지 않는다. */
async function emitEnd(
    m: metering.MeteringJobContext & { external: NonNullable<metering.MeteringJobContext['external']> },
    nonce: string,
    status: metering.EndStatus,
    tools: string[]
): Promise<void> {
    try {
        const event = metering.buildEndEvent({
            step: m.step,
            attempt: `${m.attempt}.${nonce}`,
            d: m.date,
            u: m.user,
            caller: m.external.caller,
            chatflowId: m.external.chatflowId,
            status,
            tools,
            ts: Date.now()
        })
        await metering.pushExternalEvent(m.ns, 'end', event)
    } catch {
        metering.incrCounter('ext_end_event_error')
    }
}

/** 중지(abort)는 결과가 오든 예외가 나든 STOPPED 다 — 끊긴 실행도 그때까지의 원가는 차감한다. */
async function runAndEmitEnd<T>(
    m: Parameters<typeof emitEnd>[0],
    nonce: string,
    signal: AbortController | undefined,
    run: () => Promise<T>
): Promise<T> {
    let result: T
    try {
        result = await run()
    } catch (error) {
        await emitEnd(m, nonce, signal?.signal.aborted ? 'STOPPED' : 'ERROR', [])
        throw error
    }
    const { status, tools } = summarize(result)
    await emitEnd(m, nonce, signal?.signal.aborted ? 'STOPPED' : status, tools)
    return result
}

/** executeFlow 를 감싼다. metering 칸이 없거나 설정이 꺼져 있으면 `fn()` 그대로 — 기존과 같은 동작. */
export function withMetering<T>(data: MeteringData, fn: () => Promise<T>): Promise<T> {
    const m = data.metering
    if (!m) return fn()
    const config = metering.getConfig()
    if (!config.enabled || !metering.isValidNs(m.ns)) return fn()
    // 최상위는 실행마다 새 nonce(BullMQ 재실행 포함), 자식은 부모 nonce 를 쓴다.
    // selfOrigin: 자식 헤더(cap)를 이 서버로 가는 요청에만 붙이는 기준. baseURL 은 이 요청을 받은 주소다(queue 모드면 web 이 받은 주소).
    // sig: 자식 요청 서명. 이 환경의 key 해시가 없으면 만들지 않는다 — 그 환경은 원래 기록하지 않는다.
    const keyHash = Object.prototype.hasOwnProperty.call(config.keyHashes, m.ns) ? config.keyHashes[m.ns] : undefined
    const nonce = m.nonce ?? metering.generateNonce()
    const run = () =>
        metering.runWithRecorder(
            {
                ...m,
                nonce,
                selfOrigin: metering.originOf(data.baseURL),
                sig: keyHash ? metering.childSig(keyHash, m.ns, m.step, m.cap) : undefined
            },
            fn
        )
    // 끝남 이벤트는 외부 호출자가 연 최상위 실행에만 있다(자식 문맥에는 external 이 없다). 기록만(SYS)은 정산이 없어 내지 않는다.
    if (!m.external || m.child || m.mode === 'SYS') return run()
    return runAndEmitEnd({ ...m, external: m.external }, nonce, data.signal, run)
}
