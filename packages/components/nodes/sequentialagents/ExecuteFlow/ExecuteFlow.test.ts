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

const mockSandbox = jest.fn((..._args: unknown[]) => ({}))
jest.mock('../../../src/utils', () => ({
    getCredentialData: async () => ({ chatflowApiKey: 'fixture-key' }),
    getCredentialParam: (_: string, data: any) => data.chatflowApiKey,
    getVars: async () => [],
    createCodeExecutionSandbox: (...args: unknown[]) => mockSandbox(...args),
    executeJavaScriptCode: async () => 'ok'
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
const exec = async () => {
    const node = await new Node().init(
        {
            id: 'n1',
            inputs: {
                selectedFlow: CHILD,
                seqExecuteFlowName: 'child',
                seqExecuteFlowInput: 'userQuestion',
                sequentialNode: [{ startLLM: {} }]
            }
        },
        'q',
        { baseURL: 'https://flowise.example', chatflowid: 'parent', sessionId: 's', chatId: 'c' }
    )
    return node.node({ messages: [] })
}
const capturedHeaders = () => (mockSandbox.mock.calls[0][3] as { $callOptions: { headers: Record<string, string> } }).$callOptions.headers

beforeEach(() => mockSandbox.mockClear())
beforeEach(() => {
    mockPoisoned.mockClear()
    poison = false
})

describe('FK-U12: sequentialagents ExecuteFlow child headers', () => {
    it('without metering context the headers are exactly today (same keys, same order)', async () => {
        await exec()
        expect(capturedHeaders()).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer fixture-key' })
        expect(Object.keys(capturedHeaders())).toEqual(['Content-Type', 'Authorization'])
    })

    it('with context (read at call time, not at init) the 5 x-meter-* headers come last, in order', async () => {
        await runWithContext(ctx, () => exec())
        expect(Object.keys(capturedHeaders())).toEqual(['Content-Type', 'Authorization', ...Object.keys(METER)])
        expect(capturedHeaders()).toMatchObject(METER)
    })

    it('context present only while the node runs is enough: init outside, run inside', async () => {
        const node = await new Node().init(
            {
                id: 'n1',
                inputs: {
                    selectedFlow: CHILD,
                    seqExecuteFlowName: 'child',
                    seqExecuteFlowInput: 'userQuestion',
                    sequentialNode: [{ startLLM: {} }]
                }
            },
            'q',
            { baseURL: 'https://flowise.example', chatflowid: 'parent', sessionId: 's', chatId: 'c' }
        )
        await runWithContext(ctx, () => node.node({ messages: [] }))
        expect(capturedHeaders()).toMatchObject(METER)
    })

    it('case-variant x-meter-* keys present before the helper cannot win; no variant key remains', async () => {
        poison = true
        await runWithContext(ctx, () => exec())
        expect(mockPoisoned).toHaveBeenCalledTimes(1)
        expect(Object.keys(capturedHeaders())).toEqual(['Content-Type', 'Authorization', ...Object.keys(METER)])
        expect(capturedHeaders()).toMatchObject(METER)
    })

    it('target on another origin: no x-meter-* header is sent (the cap stays on this server)', async () => {
        await runWithContext({ ...ctx, selfOrigin: 'https://other.example' }, () => exec())
        expect(Object.keys(capturedHeaders()).filter((k) => /^x-meter-/i.test(k))).toEqual([])
    })
})
