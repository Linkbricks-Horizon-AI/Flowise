import '@langchain/core/context' // 전역 LangChain ALS 를 초기화한다 (Flowise 에서는 langgraph 등이 이미 해둔다)
import { CallbackManager } from '@langchain/core/callbacks/manager'
import { ChatOpenAI } from '@langchain/openai'
import type { MeteringRuntimeContext } from './context'
import { getContext } from './context'

const mockRecordCall = jest.fn()
jest.mock('./redis', () => ({ ...jest.requireActual('./redis'), recordCall: (...args: unknown[]) => mockRecordCall(...args) }))

import { runWithRecorder } from './langchainScope'
import { recordExternalCall } from './recorder'
import { resetConfigState } from './config'

const HASH = `sha256:${'a'.repeat(64)}`
const ENV = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://localhost:6379',
    METERING_REDIS_URL_PRD: 'redis://localhost:6379',
    METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: true } })
}
const ctx: MeteringRuntimeContext = {
    v: 1,
    client: 'vora',
    step: 'chat:s1',
    attempt: 'att-1',
    nonce: 'abcdef012345',
    user: 'u-1',
    date: '2026-12-14',
    feature: 'CHAT',
    mode: 'CHG',
    cap: 'c'.repeat(32),
    child: false,
    ns: 'm:stg'
}
const recorderIn = async () => (await CallbackManager.configure())?.handlers.some((h) => h.name === 'vora_meter_recorder') ?? false
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

const sse = (chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' }
    })
const base = { id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'openai/x' }
// OpenRouter 의 현재 모양: usage chunk 에 내용 없는 choice 가 들어 있다
export const openRouterStream = (cost: number) =>
    sse([
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] },
        {
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: null }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost }
        }
    ])
const completion = (cost: number) =>
    new Response(
        JSON.stringify({
            id: 'gen-2',
            object: 'chat.completion',
            created: 1,
            model: 'openai/x',
            system_fingerprint: 'fp',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Yo' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost }
        }),
        { headers: { 'content-type': 'application/json' } }
    )
const model = (fetch: (url: unknown, init: { body: string }) => Promise<Response>, streaming = false) =>
    new ChatOpenAI({
        model: 'openai/x',
        apiKey: 'k',
        streaming,
        streamUsage: streaming,
        configuration: { baseURL: 'http://fake', fetch: fetch as never }
    })

beforeEach(() => {
    mockRecordCall.mockReset()
    mockRecordCall.mockResolvedValue({ code: 'OK', len: 1 })
    Object.assign(process.env, ENV)
    resetConfigState()
})
afterAll(() => {
    for (const k of Object.keys(ENV)) delete process.env[k]
})

describe('FK-R05: the recorder is visible only inside the metered execution', () => {
    it('a concurrent non-metered execution and the caller never see the handler', async () => {
        expect(await recorderIn()).toBe(false)
        let insideMetered = false
        let concurrentSeen = true
        let concurrentAfterSeen = true

        const metered = runWithRecorder(ctx, async () => {
            await tick(30)
            insideMetered = await recorderIn()
            await tick(30)
        })
        const concurrent = (async () => {
            await tick(10)
            concurrentSeen = await recorderIn()
            await tick(60)
            concurrentAfterSeen = await recorderIn()
        })()
        await Promise.all([metered, concurrent])

        expect(insideMetered).toBe(true)
        expect(concurrentSeen).toBe(false)
        expect(concurrentAfterSeen).toBe(false)
        expect(await recorderIn()).toBe(false)
    })

    it('exposes the metering context inside, not outside, and propagates results and errors unchanged', async () => {
        const seen = await runWithRecorder(ctx, async () => getContext())
        expect(seen).toBe(ctx)
        expect(getContext()).toBeUndefined()
        await expect(runWithRecorder(ctx, async () => Promise.reject(new Error('same')))).rejects.toThrow('same')
        expect(await recorderIn()).toBe(false)
    })
})

describe('FK-R06 / FK-I09: real ChatOpenAI inside the scope', () => {
    it('non-streaming call stays non-streaming (body stream:false) and is recorded with the end cost', async () => {
        const bodies: string[] = []
        const m = model(async (_u, init) => (bodies.push(init.body), completion(0.0003)))
        await runWithRecorder(ctx, async () => m.invoke('hi'))
        expect(JSON.parse(bodies[0]).stream).toBe(false)
        expect(mockRecordCall).toHaveBeenCalledTimes(1)
        expect(mockRecordCall.mock.calls[0][0]).toMatchObject({
            costNano: '300000',
            status: 'OK',
            model: 'openai/x',
            tokens: '3,2',
            attempt: 'att-1.abcdef012345'
        })
    })

    it('streaming OpenRouter-shaped usage is counted once (1x), not doubled by LangChain', async () => {
        const m = model(async () => openRouterStream(0.0001), true)
        await runWithRecorder(ctx, async () => m.invoke('hi'))
        expect(mockRecordCall).toHaveBeenCalledTimes(1)
        expect(mockRecordCall.mock.calls[0][0].costNano).toBe('100000')
    })

    it('without runWithRecorder nothing is recorded', async () => {
        await model(async () => completion(0.5)).invoke('hi')
        expect(mockRecordCall).not.toHaveBeenCalled()
    })
})

describe('FK-I08: the last call is recorded before the execution finishes', () => {
    it('runWithRecorder resolves only after the (slow) record of the last LLM call completed', async () => {
        let recorded = false
        mockRecordCall.mockImplementation(() => new Promise((r) => setTimeout(() => ((recorded = true), r({ code: 'OK', len: 1 })), 80)))
        const m = model(async () => completion(0.0003))
        await runWithRecorder(ctx, async () => m.invoke('hi'))
        expect(recorded).toBe(true)
    })
})

describe('zero impact when metering is off', () => {
    it('config off: fn runs as-is, no context, no handler, no recording', async () => {
        delete process.env.ENABLE_METERING
        resetConfigState()
        const seen = await runWithRecorder(ctx, async () => ({ context: getContext(), handler: await recorderIn() }))
        expect(seen).toEqual({ context: undefined, handler: false })
        await runWithRecorder(ctx, async () => model(async () => completion(0.5)).invoke('hi'))
        expect(mockRecordCall).not.toHaveBeenCalled()
    })
})

describe('external-call records are drained before runWithRecorder settles', () => {
    it('a delayed write issued right before completion lands before runWithRecorder resolves', async () => {
        let landed = false
        mockRecordCall.mockImplementation(() => new Promise((r) => setTimeout(() => ((landed = true), r({ code: 'OK', len: 1 })), 80)))
        await runWithRecorder({ ...ctx }, async () => {
            recordExternalCall({ callId: 'ext', model: 'm', costUsd: 0.1, status: 'OK' })
            return 'done'
        })
        expect(landed).toBe(true)
    })

    it('the error path drains too, and the original error propagates', async () => {
        let landed = false
        mockRecordCall.mockImplementation(() => new Promise((r) => setTimeout(() => ((landed = true), r({ code: 'OK', len: 1 })), 80)))
        await expect(
            runWithRecorder({ ...ctx }, async () => {
                recordExternalCall({ callId: 'ext', model: 'm', costUsd: 0.1, status: 'OK' })
                throw new Error('flow failed')
            })
        ).rejects.toThrow('flow failed')
        expect(landed).toBe(true)
    })

    it('a stalled write is waited for only up to the bound (fail open)', async () => {
        mockRecordCall.mockImplementation(() => new Promise(() => undefined))
        const t0 = Date.now()
        await runWithRecorder({ ...ctx }, async () => {
            recordExternalCall({ callId: 'ext', model: 'm', costUsd: 0.1, status: 'OK' })
        })
        const elapsed = Date.now() - t0
        expect(elapsed).toBeGreaterThanOrEqual(200)
        expect(elapsed).toBeLessThan(500)
    })

    it('recordExternalCall itself stays non-blocking inside the scope', async () => {
        mockRecordCall.mockImplementation(() => new Promise((r) => setTimeout(() => r({ code: 'OK', len: 1 }), 80)))
        await runWithRecorder({ ...ctx }, async () => {
            const t0 = Date.now()
            recordExternalCall({ callId: 'ext', model: 'm', costUsd: 0.1, status: 'OK' })
            expect(Date.now() - t0).toBeLessThan(20)
        })
    })

    it('no external calls: no added delay', async () => {
        const t0 = Date.now()
        await runWithRecorder({ ...ctx }, async () => 1)
        expect(Date.now() - t0).toBeLessThan(50)
    })
})
