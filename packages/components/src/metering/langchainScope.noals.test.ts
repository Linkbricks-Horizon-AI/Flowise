// 이 파일은 전역 LangChain ALS 가 없는 상태를 검사한다 — @langchain/core/context 를 import 하지 않는다.
const mockContextLoaded = jest.fn()
jest.mock('@langchain/core/context', () => {
    mockContextLoaded()
    return { registerConfigureHook: jest.fn(), setContextVariable: jest.fn() }
})
const mockRecordCall = jest.fn()
jest.mock('./redis', () => ({ ...jest.requireActual('./redis'), recordCall: (...args: unknown[]) => mockRecordCall(...args) }))

import { resetConfigState } from './config'
import { getContext } from './context'
import { runWithRecorder } from './langchainScope'
import { getCounters, resetCounters } from './redis'

const ALS_KEY = Symbol.for('ls:tracing_async_local_storage')
const HASH = `sha256:${'a'.repeat(64)}`
const ENV = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://localhost:6379',
    METERING_REDIS_URL_PRD: 'redis://localhost:6379',
    METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: true } })
}
const ctx = {
    v: 1 as const,
    client: 'vora' as const,
    step: 'chat:s1',
    attempt: 'att-1',
    nonce: 'abcdef012345',
    user: 'u-1',
    date: '2026-12-14',
    feature: 'CHAT',
    mode: 'CHG' as const,
    cap: 'c'.repeat(32),
    child: false,
    ns: 'm:stg'
}

beforeEach(() => {
    mockContextLoaded.mockClear()
    resetCounters()
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    delete (globalThis as Record<symbol, unknown>)[ALS_KEY]
    Object.assign(process.env, ENV)
    resetConfigState()
})
afterAll(() => {
    for (const k of Object.keys(ENV)) delete process.env[k]
})

describe('FK-R07: no global LangChain ALS', () => {
    it('does not register, does not create the global ALS, counts lc_als_missing, still runs fn and keeps our context', async () => {
        const seen = await runWithRecorder(ctx, async () => getContext())
        expect(seen).toBe(ctx)
        expect(mockContextLoaded).not.toHaveBeenCalled()
        expect((globalThis as Record<symbol, unknown>)[ALS_KEY]).toBeUndefined()
        expect(getCounters().lc_als_missing).toBe(1)
    })

    it('the fn result and errors pass through unchanged', async () => {
        await expect(runWithRecorder(ctx, async () => 'ok')).resolves.toBe('ok')
        await expect(runWithRecorder(ctx, async () => Promise.reject(new Error('same')))).rejects.toThrow('same')
    })
})

describe('FK-R04 (components side): metering off never touches LangChain context', () => {
    it('config off: @langchain/core/context is not loaded, no counters, global ALS stays absent', async () => {
        delete process.env.ENABLE_METERING
        resetConfigState()
        await runWithRecorder(ctx, async () => 1)
        expect(mockContextLoaded).not.toHaveBeenCalled()
        expect(getCounters().lc_als_missing).toBeUndefined()
        expect((globalThis as Record<symbol, unknown>)[ALS_KEY]).toBeUndefined()
        expect(getContext()).toBeUndefined()
        expect(mockRecordCall).not.toHaveBeenCalled()
    })
})
