import { Response } from 'node-fetch'
import { secureFetch } from '../../../src/httpSecurity'
import { runWithContext, type MeteringRuntimeContext } from '../../../src/metering'

jest.mock('../../../src/httpSecurity', () => ({ secureFetch: jest.fn() }))
jest.mock('../../../src/utils', () => ({
    getCredentialData: async () => ({ chatflowApiKey: 'fixture-key' }),
    getCredentialParam: (_: string, data: any) => data.chatflowApiKey,
    parseWithTypeConversion: (schema: any, value: any) => schema.parseAsync(value)
}))

const { nodeClass: VoraNode } = require('./VoraChatflowTool')
const CHILD = '612ebad4-4a1d-4adf-aafc-64f8937ecb2c'
const fetchMock = jest.mocked(secureFetch)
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
    new VoraNode().init(
        { inputs: { selectedChatflow: CHILD, name: 'child', description: 'd', returnDirect: false, vars: { user_id: 'user-A' } } },
        'q',
        { baseURL: 'https://flowise.example/', chatflowid: 'parent' }
    )
const call = async (tool: any) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ text: 'answer' })) as any)
    await tool.call({ input: 'query' }, undefined, undefined, { sessionId: 's', chatId: 'c' })
    return fetchMock.mock.calls[0][1]!.headers as Record<string, string>
}

beforeEach(() => fetchMock.mockReset())

describe('FK-U12: VoraChatflowTool child headers', () => {
    it('without metering context the headers are exactly today (same keys, same order)', async () => {
        const headers = await call(await make())
        expect(headers).toEqual({ 'Content-Type': 'application/json', 'flowise-tool': 'true', Authorization: 'Bearer fixture-key' })
        expect(Object.keys(headers)).toEqual(['Content-Type', 'flowise-tool', 'Authorization'])
    })

    it('with context the 5 x-meter-* headers come last, in order', async () => {
        const tool = await make()
        const headers = await runWithContext(ctx, () => call(tool))
        expect(Object.keys(headers)).toEqual(['Content-Type', 'flowise-tool', 'Authorization', ...Object.keys(METER)])
        expect(headers).toMatchObject(METER)
    })

    it('user-supplied x-meter-* cannot win over the real ones', async () => {
        const tool = await make()
        tool.settings.headers = { Authorization: 'Bearer fixture-key', 'x-meter-cap': 'f'.repeat(32), 'x-meter-ns': 'm:evil' }
        const headers = await runWithContext(ctx, () => call(tool))
        expect(headers).toMatchObject(METER)
    })

    it('case-variant user headers (X-Meter-Cap) are dropped, not merged into one header', async () => {
        const tool = await make()
        tool.settings.headers = {
            Authorization: 'Bearer fixture-key',
            'X-Meter-Cap': 'evil',
            'X-METER-NS': 'm:evil',
            'x-Meter-Step': 'forged'
        }
        const headers = await runWithContext(ctx, () => call(tool))
        expect(Object.keys(headers).filter((k) => /^x-meter-/i.test(k))).toEqual(Object.keys(METER))
        expect(headers).toMatchObject(METER)
    })

    it('target on another origin: no x-meter-* header is sent (the cap stays on this server)', async () => {
        const tool = await make()
        const headers = await runWithContext({ ...ctx, selfOrigin: 'https://other.example' }, () => call(tool))
        expect(Object.keys(headers).filter((k) => /^x-meter-/i.test(k))).toEqual([])
    })
})
