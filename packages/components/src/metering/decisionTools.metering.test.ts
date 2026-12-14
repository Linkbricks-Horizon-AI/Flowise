import { HumanMessage } from '@langchain/core/messages'
import { DynamicStructuredTool } from '@langchain/core/tools'
import { z } from 'zod/v3'
import { DecisionToolsRuntime, type DecisionToolsOptions } from '../decisionTools/runtime'
import { runWithContext, type MeteringRuntimeContext } from './context'

const mockRecordCall = jest.fn()
jest.mock('./redis', () => ({ ...jest.requireActual('./redis'), recordCall: (...args: unknown[]) => mockRecordCall(...args) }))

const config = { version: 1 as const, enabled: true, modelName: 'provider/decision-model', credentialId: 'credential', revision: 1 }
const tool = (name: string) =>
    new DynamicStructuredTool({
        name,
        description: 'Description of ' + name,
        schema: z.object({ input: z.string() }),
        func: async () => 'result'
    })
const messages = [new HumanMessage('Compare the contract and law')]
const options = (): DecisionToolsOptions => ({ config, workflowId: 'main', loadApiKeys: jest.fn(async () => 'key-one,key-two') })
const ok = (body: unknown) => ({ ok: true, json: async () => body })
const answers = (complete: number) => ({
    answers: { context_complete: { type: 'noul', noul: complete }, t0: { type: 'noul', noul: 0.9 }, t1: { type: 'noul', noul: 0 } },
    usage: { input_tokens: 10, output_tokens: 3, cost: 0.001 },
    id: 'gen-abc'
})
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
const fetchMock = jest.fn()
const originalFetch = global.fetch
beforeEach(() => {
    fetchMock.mockReset()
    mockRecordCall.mockReset()
    mockRecordCall.mockResolvedValue({ code: 'OK', len: 1 })
    global.fetch = fetchMock
})
afterAll(() => {
    global.fetch = originalFetch
})

const run = (inside: boolean, body: unknown) => {
    fetchMock.mockResolvedValue(ok(body))
    const runtime = new DecisionToolsRuntime([tool('a'), tool('b')], options())
    const exec = () => runtime.select('find a contract', messages, [])
    return inside ? runWithContext(ctx, exec) : exec()
}

describe('FK-U16: Decision Tools cost recording', () => {
    it('with context: one record per provider response, including the success path', async () => {
        await run(true, answers(1))
        expect(mockRecordCall).toHaveBeenCalledTimes(1)
        expect(mockRecordCall.mock.calls[0][0]).toMatchObject({
            ns: 'm:stg',
            callId: 'gen-abc',
            model: 'provider/decision-model',
            costNano: '1000000',
            tokens: '10,3',
            status: 'OK',
            attempt: 'att-1.abcdef012345'
        })
    })

    it('with context: invalid-response and incomplete-context (early returns) are still recorded', async () => {
        await run(true, { answers: 'broken', usage: { cost: 0.002 } })
        await run(true, answers(0.1))
        expect(mockRecordCall).toHaveBeenCalledTimes(2)
        expect(mockRecordCall.mock.calls[0][0].costNano).toBe('2000000')
        expect(mockRecordCall.mock.calls[1][0].costNano).toBe('1000000')
    })

    it('without context: zero records', async () => {
        await run(false, answers(1))
        await run(false, { answers: 'broken' })
        expect(mockRecordCall).not.toHaveBeenCalled()
    })

    it('is not awaited: a hung recordCall does not delay the selection', async () => {
        mockRecordCall.mockImplementation(() => new Promise(() => undefined))
        const started = Date.now()
        await run(true, answers(1))
        expect(Date.now() - started).toBeLessThan(500)
    })
})
