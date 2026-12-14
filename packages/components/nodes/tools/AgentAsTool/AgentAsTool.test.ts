import { runWithContext, type MeteringRuntimeContext } from '../../../src/metering'

const mockSandbox = jest.fn((..._args: unknown[]) => ({}))
jest.mock('../../../src/utils', () => ({
    getCredentialData: async () => ({ agentflowApiKey: 'fixture-key' }),
    getCredentialParam: (_: string, data: any) => data.agentflowApiKey,
    parseWithTypeConversion: (schema: any, value: any) => schema.parseAsync(value),
    createCodeExecutionSandbox: (...args: unknown[]) => mockSandbox(...args),
    executeJavaScriptCode: async () => 'ok'
}))

const { nodeClass: Node } = require('./AgentAsTool')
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
const make = () =>
    new Node().init({ inputs: { selectedAgentflow: CHILD, name: 'child', description: 'd' } }, 'q', {
        baseURL: 'https://flowise.example',
        agentflowid: 'parent'
    })
const capturedOptions = () => (mockSandbox.mock.calls[0][3] as { $callOptions: { headers: Record<string, string> } }).$callOptions

beforeEach(() => mockSandbox.mockClear())

describe('FK-U12: AgentAsTool child headers', () => {
    it('without metering context the headers are exactly today (same keys, same order)', async () => {
        const tool = await make()
        await tool._call({ input: 'q' }, undefined, { chatId: 'c', sessionId: 's' })
        const headers = capturedOptions().headers
        expect(headers).toEqual({ 'Content-Type': 'application/json', 'flowise-tool': 'true', Authorization: 'Bearer fixture-key' })
        expect(Object.keys(headers)).toEqual(['Content-Type', 'flowise-tool', 'Authorization'])
    })

    it('with context the 5 x-meter-* headers come last, in order', async () => {
        const tool = await make()
        await runWithContext(ctx, () => tool._call({ input: 'q' }, undefined, { chatId: 'c', sessionId: 's' }))
        const headers = capturedOptions().headers
        expect(Object.keys(headers)).toEqual(['Content-Type', 'flowise-tool', 'Authorization', ...Object.keys(METER)])
        expect(headers).toMatchObject(METER)
    })

    it('user-supplied x-meter-* cannot win over the real ones', async () => {
        const tool = await make()
        tool.headers = { Authorization: 'Bearer fixture-key', 'x-meter-cap': 'f'.repeat(32), 'x-meter-step': 'forged' }
        await runWithContext(ctx, () => tool._call({ input: 'q' }, undefined, {}))
        expect(capturedOptions().headers).toMatchObject(METER)
    })

    it('case-variant user headers (X-Meter-Cap) are dropped, not merged into one header', async () => {
        const tool = await make()
        tool.headers = { Authorization: 'Bearer fixture-key', 'X-Meter-Cap': 'evil', 'X-METER-NS': 'm:evil', 'x-Meter-Step': 'forged' }
        const headers = await runWithContext(ctx, () => tool._call({ input: 'q' }, undefined, {}).then(() => capturedOptions().headers))
        expect(Object.keys(headers).filter((k) => /^x-meter-/i.test(k))).toEqual(Object.keys(METER))
        expect(headers).toMatchObject(METER)
    })

    it('target on another origin: no x-meter-* header is sent (the cap stays on this server)', async () => {
        const tool = await make()
        await runWithContext({ ...ctx, selfOrigin: 'https://other.example' }, () => tool._call({ input: 'q' }, undefined, {}))
        expect(Object.keys(capturedOptions().headers).filter((k) => /^x-meter-/i.test(k))).toEqual([])
    })
})
