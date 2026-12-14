import type { MeteringRuntimeContext } from './context'

const mockRecordCall = jest.fn()
jest.mock('./redis', () => ({ ...jest.requireActual('./redis'), recordCall: (...args: unknown[]) => mockRecordCall(...args) }))

import { createRecorder } from './recorder'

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
type Handler = ReturnType<typeof createRecorder>
const start = (h: Handler, runId: string, model = 'openai/gpt-x') =>
    h.handleLLMStart({} as never, ['p'], runId, undefined, { invocation_params: { model } }, [], { ls_model_name: model })
const tokenFields = (usage: unknown) => ({ chunk: { message: { response_metadata: { usage } } } })
const endOutput = (cost: number | undefined, extra: Record<string, unknown> = {}) => ({
    generations: [
        [
            {
                message: {
                    response_metadata: cost === undefined ? {} : { usage: { cost } },
                    usage_metadata: { input_tokens: 3, output_tokens: 2 }
                },
                ...extra
            }
        ]
    ]
})

beforeEach(() => {
    mockRecordCall.mockReset()
    mockRecordCall.mockResolvedValue({ code: 'OK', len: 1 })
})

describe('recorder handler configuration', () => {
    it('awaits (so the call is not finished before it is recorded), ignores non-LLM events, does not force streaming', () => {
        const h = createRecorder(ctx) as unknown as Record<string, unknown>
        expect(h.name).toBe('vora_meter_recorder')
        expect(h.awaitHandlers).toBe(true)
        expect([h.ignoreChain, h.ignoreAgent, h.ignoreRetriever, h.ignoreCustomEvent]).toEqual([true, true, true, true])
        expect(h.ignoreLLM).toBe(false)
        expect(h.lc_prefer_streaming).not.toBe(true)
        expect(h.raiseError).toBe(false)
    })
})

describe('FK-U05: streaming cost is counted once (LangChain doubles the end value)', () => {
    it('uses the last token-event cost, not the end value', async () => {
        const h = createRecorder(ctx)
        await start(h, 'run-1')
        h.handleLLMNewToken('Hi', { prompt: 0, completion: 0 }, 'run-1', undefined, undefined, tokenFields({}) as never)
        h.handleLLMNewToken('', { prompt: 0, completion: 0 }, 'run-1', undefined, undefined, tokenFields({ cost: 0.0001 }) as never)
        h.handleLLMNewToken('', { prompt: 0, completion: 0 }, 'run-1', undefined, undefined, tokenFields({}) as never)
        await h.handleLLMEnd(endOutput(0.0002) as never, 'run-1')
        expect(mockRecordCall).toHaveBeenCalledTimes(1)
        expect(mockRecordCall).toHaveBeenCalledWith(
            expect.objectContaining({
                ns: 'm:stg',
                step: 'chat:s1',
                attempt: 'att-1.abcdef012345',
                callId: 'run-1',
                costNano: '100000',
                status: 'OK',
                model: 'openai/gpt-x',
                tokens: '3,2'
            })
        )
    })

    it('spec-shaped stream (no cost on token events): the end value is used once', async () => {
        const h = createRecorder(ctx)
        await start(h, 'run-2')
        h.handleLLMNewToken('Hi', { prompt: 0, completion: 0 }, 'run-2', undefined, undefined, tokenFields({}) as never)
        await h.handleLLMEnd(endOutput(0.0001) as never, 'run-2')
        expect(mockRecordCall).toHaveBeenCalledWith(expect.objectContaining({ costNano: '100000' }))
    })

    it('non-streaming: end value; without cost → blank (nocost)', async () => {
        const h = createRecorder(ctx)
        await start(h, 'run-3')
        await h.handleLLMEnd(endOutput(0.0003) as never, 'run-3')
        await start(h, 'run-4')
        await h.handleLLMEnd(endOutput(undefined) as never, 'run-4')
        expect(mockRecordCall.mock.calls.map((c) => c[0].costNano)).toEqual(['300000', ''])
    })

    it('multiple chunks carrying usage: the LAST non-zero cost wins, later empty or zero usage does not erase it', async () => {
        const h = createRecorder(ctx)
        await start(h, 'multi-1')
        const tok = (usage: unknown) =>
            h.handleLLMNewToken('', { prompt: 0, completion: 0 }, 'multi-1', undefined, undefined, tokenFields(usage) as never)
        tok({ cost: 0.0001 })
        tok({ cost: 0.0003 })
        tok({})
        tok({ cost: 0 })
        await h.handleLLMEnd(endOutput(0.0008) as never, 'multi-1')
        expect(mockRecordCall.mock.calls[0][0].costNano).toBe('300000')
    })

    it('a genuinely free call (only zero costs) is recorded as 0, not as nocost', async () => {
        const h = createRecorder(ctx)
        await start(h, 'free-1')
        h.handleLLMNewToken('', { prompt: 0, completion: 0 }, 'free-1', undefined, undefined, tokenFields({ cost: 0 }) as never)
        await h.handleLLMEnd(endOutput(0.5) as never, 'free-1')
        expect(mockRecordCall.mock.calls[0][0].costNano).toBe('0')
    })

    it('a malformed token event never throws', () => {
        const h = createRecorder(ctx)
        expect(() => h.handleLLMNewToken('x', { prompt: 0, completion: 0 }, 'run-5', undefined, undefined, undefined)).not.toThrow()
        expect(() =>
            h.handleLLMNewToken('x', { prompt: 0, completion: 0 }, 'run-5', undefined, undefined, { chunk: null } as never)
        ).not.toThrow()
    })
})

describe('FK-U07: cache hits and duplicate runIds', () => {
    it('a cache hit (extraParams.cached) is not recorded, on end or error', async () => {
        const h = createRecorder(ctx)
        await start(h, 'cache-1')
        await h.handleLLMEnd(endOutput(0.5) as never, 'cache-1', undefined, undefined, { cached: true })
        await start(h, 'cache-2')
        await h.handleLLMError(new Error('x'), 'cache-2', undefined, undefined, { cached: true })
        expect(mockRecordCall).not.toHaveBeenCalled()
    })

    it('the same runId ending twice is recorded once', async () => {
        const h = createRecorder(ctx)
        await start(h, 'dup-1')
        await h.handleLLMEnd(endOutput(0.0001) as never, 'dup-1')
        await h.handleLLMEnd(endOutput(0.0001) as never, 'dup-1')
        await h.handleLLMError(new Error('late'), 'dup-1')
        expect(mockRecordCall).toHaveBeenCalledTimes(1)
    })

    it('error: ERROR status, token-event cost if seen, otherwise blank', async () => {
        const h = createRecorder(ctx)
        await start(h, 'err-1')
        h.handleLLMNewToken('x', { prompt: 0, completion: 0 }, 'err-1', undefined, undefined, tokenFields({ cost: 0.00002 }) as never)
        await h.handleLLMError(new Error('aborted'), 'err-1')
        await start(h, 'err-2')
        await h.handleLLMError(new Error('aborted'), 'err-2')
        expect(mockRecordCall.mock.calls.map((c) => [c[0].status, c[0].costNano])).toEqual([
            ['ERROR', '20000'],
            ['ERROR', '']
        ])
    })

    it('a failing recordCall never breaks the LLM call (fail-open)', async () => {
        mockRecordCall.mockRejectedValue(new Error('boom'))
        const h = createRecorder(ctx)
        await start(h, 'f-1')
        await expect(h.handleLLMEnd(endOutput(0.1) as never, 'f-1')).resolves.toBeUndefined()
    })
})

describe('FK-I08 (unit): the call is recorded before the handler resolves', () => {
    it('a slow recordCall is awaited by handleLLMEnd', async () => {
        let done = false
        mockRecordCall.mockImplementation(() => new Promise((r) => setTimeout(() => ((done = true), r({ code: 'OK', len: 1 })), 60)))
        const h = createRecorder(ctx)
        await start(h, 'slow-1')
        await h.handleLLMEnd(endOutput(0.1) as never, 'slow-1')
        expect(done).toBe(true)
    })
})
