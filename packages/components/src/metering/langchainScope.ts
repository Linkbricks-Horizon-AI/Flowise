import { getConfig } from './config'
import { runWithContext, type MeteringRuntimeContext } from './context'
import { createRecorder, drainExternalCalls, RECORDER_NAME } from './recorder'
import { incrCounter } from './redis'

// 전역 LangChain ALS 의 위치 (@langchain/core/singletons/async_local_storage/globals)
const TRACING_ALS_KEY = Symbol.for('ls:tracing_async_local_storage')

interface LangchainAls {
    getStore(): unknown
    run<T>(store: unknown, callback: () => T): T
}

let warnedMissingAls = false

/**
 * 미터링되는 실행 1건의 범위 안에서만 LangChain 기록기를 건다.
 * - `registerConfigureHook`/`setContextVariable` 은 현재 비동기 문맥에 `enterWith` 하므로, 전역 ALS 의 `run` 으로 감싸 그 실행 안에만 보이게 한다.
 * - `@langchain/core/context` 는 import 만 해도 전역 ALS 를 초기화한다. 이미 있을 때만 불러오고, 없으면 기록을 포기한다(우리가 만들지 않는다).
 */
async function withRecorderHook<T>(ctx: MeteringRuntimeContext, fn: () => Promise<T>): Promise<T> {
    const als = (globalThis as Record<symbol, LangchainAls | undefined>)[TRACING_ALS_KEY]
    if (!als) {
        incrCounter('lc_als_missing')
        if (!warnedMissingAls) {
            warnedMissingAls = true
            console.warn('[metering] global LangChain AsyncLocalStorage is missing: LLM call costs are not recorded')
        }
        return fn()
    }
    let register: ((config: { contextVar: string; inheritable: boolean }) => void) | undefined
    let setVar: ((name: string, value: unknown) => void) | undefined
    try {
        const mod = await import('@langchain/core/context')
        register = mod.registerConfigureHook
        setVar = mod.setContextVariable
    } catch {
        incrCounter('lc_hook_fail')
        return fn()
    }
    const handler = createRecorder(ctx)
    return als.run(als.getStore(), () => {
        try {
            register?.({ contextVar: RECORDER_NAME, inheritable: true })
            setVar?.(RECORDER_NAME, handler)
        } catch {
            incrCounter('lc_hook_fail')
        }
        return fn()
    })
}

/**
 * 미터링 실행 진입점. 설정이 꺼져 있으면 `fn()` 만 호출한다 — 문맥·핸들러·LangChain 모듈 모두 건드리지 않는다.
 */
export async function runWithRecorder<T>(ctx: MeteringRuntimeContext, fn: () => Promise<T>): Promise<T> {
    if (!getConfig().enabled) return fn()
    try {
        return await runWithContext(ctx, () => withRecorderHook(ctx, fn))
    } finally {
        // 성공·실패 모두 — 직접 부른 외부 LLM 의 기록이 정산보다 먼저 도착하게 한다.
        await drainExternalCalls(ctx)
    }
}
