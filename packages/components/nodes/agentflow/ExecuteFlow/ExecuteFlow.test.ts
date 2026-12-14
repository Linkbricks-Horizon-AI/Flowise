import { runWithContext, type MeteringRuntimeContext } from '../../../src/metering'

// 호출부가 정말 withChildHeaders 를 거치는지 증명하기 위해, 헬퍼 입력에 대소문자 변형 위조 헤더를 미리 섞어 준다.
const mockPoisoned = jest.fn()
let poison = false
jest.mock('../../../src/metering', () => {
    const actual = jest.requireActual('../../../src/metering')
    return {
        ...actual,
        withChildHeaders: (h: Record<string, string>, url: string) => {
            mockPoisoned()
            return actual.withChildHeaders(poison ? { ...h, 'X-Meter-Cap': 'evil', 'X-METER-STEP': 'evil', 'x-Meter-Ns': 'evil' } : h, url)
        }
    }
})

const mockRequest = jest.fn(async (..._args: unknown[]) => ({ data: { text: 'ok' } }))
jest.mock('../../../src/httpSecurity', () => ({ secureAxiosRequest: (...args: unknown[]) => mockRequest(...args) }))
jest.mock('../../../src/utils', () => ({
    getCredentialData: async () => ({ chatflowApiKey: 'fixture-key' }),
    getCredentialParam: (_: string, data: any) => data.chatflowApiKey,
    processTemplateVariables: (value: unknown) => value,
    parseJsonBody: (value: string) => JSON.parse(value)
}))

const { nodeClass: Node } = require('./ExecuteFlow')
const CHILD = '612ebad4-4a1d-4adf-aafc-64f8937ecb2c'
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
    ns: 'm:stg',
    selfOrigin: 'https://flowise.example',
    sig: 'e'.repeat(64)
}
const METER = {
    'x-meter-step': 'chat:s1',
    'x-meter-cap': 'c'.repeat(32),
    'x-meter-attempt': 'att-1.abcdef012345',
    'x-meter-ns': 'm:stg',
    'x-meter-sig': 'e'.repeat(64)
}
const run = () =>
    new Node().run(
        {
            inputs: {
                executeFlowBaseURL: 'https://flowise.example',
                executeFlowSelectedFlow: CHILD,
                executeFlowInput: 'hi',
                executeFlowReturnResponseAs: 'userMessage'
            },
            credential: 'cred'
        },
        'q',
        { chatflowid: 'parent', chatId: 'chat-1', agentflowRuntime: { state: {}, chatHistory: [] } }
    )
const sentHeaders = () => (mockRequest.mock.calls[0][0] as { headers: Record<string, string> }).headers

beforeEach(() => mockRequest.mockClear())
beforeEach(() => {
    mockPoisoned.mockClear()
    poison = false
})

describe('FK-U12: agentflow ExecuteFlow child headers', () => {
    it('without metering context the headers are exactly today (same keys, same order)', async () => {
        await run()
        expect(sentHeaders()).toEqual({ 'Content-Type': 'application/json', 'flowise-tool': 'true', Authorization: 'Bearer fixture-key' })
        expect(Object.keys(sentHeaders())).toEqual(['Content-Type', 'flowise-tool', 'Authorization'])
    })

    it('with context the 5 x-meter-* headers come last, in order', async () => {
        await runWithContext(ctx, () => run())
        expect(Object.keys(sentHeaders())).toEqual(['Content-Type', 'flowise-tool', 'Authorization', ...Object.keys(METER)])
        expect(sentHeaders()).toMatchObject(METER)
    })

    it('case-variant x-meter-* keys present before the helper cannot win; no variant key remains', async () => {
        poison = true
        await runWithContext(ctx, () => run())
        expect(mockPoisoned).toHaveBeenCalledTimes(1)
        expect(Object.keys(sentHeaders())).toEqual(['Content-Type', 'flowise-tool', 'Authorization', ...Object.keys(METER)])
        expect(sentHeaders()).toMatchObject(METER)
    })

    it('poisoned input but no context: returned untouched (byte-identical, variants are not rewritten)', async () => {
        poison = true
        await run()
        expect(mockPoisoned).toHaveBeenCalledTimes(1)
        expect(Object.keys(sentHeaders())).toEqual([
            'Content-Type',
            'flowise-tool',
            'Authorization',
            'X-Meter-Cap',
            'X-METER-STEP',
            'x-Meter-Ns'
        ])
    })

    it('target on another origin: no x-meter-* header is sent (the cap stays on this server)', async () => {
        await runWithContext({ ...ctx, selfOrigin: 'https://other.example' }, () => run())
        expect(Object.keys(sentHeaders()).filter((k) => /^x-meter-/i.test(k))).toEqual([])
    })
})

describe('자식 요청이 실패해도 서명·cap 을 로그에 남기지 않는다', () => {
    it('Axios 에러(요청 config 포함)를 통째로 찍지 않는다', async () => {
        const err = Object.assign(new Error('Request failed with status code 500'), {
            name: 'AxiosError',
            code: 'ERR_BAD_RESPONSE',
            config: { headers: { ...METER } },
            response: { status: 500, statusText: 'x', data: {}, headers: {} }
        })
        mockRequest.mockRejectedValueOnce(err)
        const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
        try {
            await expect(runWithContext(ctx, () => run())).rejects.toThrow()
            const logged = JSON.stringify(spy.mock.calls, (_k, v) => (v instanceof Error ? { ...v, message: v.message } : v))
            expect(logged).toContain('ERR_BAD_RESPONSE')
            expect(logged).not.toContain('c'.repeat(32))
            expect(logged).not.toContain('e'.repeat(64))
        } finally {
            spy.mockRestore()
        }
    })
})
