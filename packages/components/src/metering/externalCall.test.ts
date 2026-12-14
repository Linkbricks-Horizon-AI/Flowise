const mockRecordCall = jest.fn()
jest.mock('./redis', () => ({ ...jest.requireActual('./redis'), recordCall: (...args: unknown[]) => mockRecordCall(...args) }))

import { runWithContext, type MeteringRuntimeContext } from './context'
import { recordExternalCall } from './recorder'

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

beforeEach(() => {
    mockRecordCall.mockReset()
    mockRecordCall.mockResolvedValue({ code: 'OK', len: 1 })
})

describe('recordExternalCall', () => {
    it('no context: a pure no-op (no Redis call, returns undefined)', () => {
        expect(recordExternalCall({ callId: 'x', model: 'm', costUsd: 0.1, status: 'OK' })).toBeUndefined()
        expect(mockRecordCall).not.toHaveBeenCalled()
    })

    it('with context: records once with ns/step/attempt.nonce, nano cost and tokens', () => {
        runWithContext(ctx, () =>
            recordExternalCall({
                callId: 'ext-1',
                model: 'provider/model',
                costUsd: 0.001,
                usage: { input_tokens: 10, output_tokens: 4 },
                status: 'OK'
            })
        )
        expect(mockRecordCall).toHaveBeenCalledTimes(1)
        expect(mockRecordCall).toHaveBeenCalledWith(
            expect.objectContaining({
                ns: 'm:stg',
                step: 'chat:s1',
                attempt: 'att-1.abcdef012345',
                callId: 'ext-1',
                costNano: '1000000',
                status: 'OK',
                model: 'provider/model',
                tokens: '10,4'
            })
        )
    })

    it('is never awaited by the caller: returns before a slow recordCall settles', () => {
        let settled = false
        mockRecordCall.mockImplementation(() => new Promise((r) => setTimeout(() => ((settled = true), r(null)), 50)))
        const result = runWithContext(ctx, () => recordExternalCall({ callId: 'ext-2', model: 'm', costUsd: 0.1, status: 'OK' }))
        expect(result).toBeUndefined()
        expect(settled).toBe(false)
    })

    it('never throws: rejected/throwing recordCall, bad cost, missing callId', async () => {
        mockRecordCall.mockRejectedValueOnce(new Error('boom'))
        mockRecordCall.mockImplementationOnce(() => {
            throw new Error('sync boom')
        })
        runWithContext(ctx, () => {
            expect(() => recordExternalCall({ callId: 'a', model: 'm', costUsd: 0.1, status: 'OK' })).not.toThrow()
            expect(() => recordExternalCall({ callId: 'b', model: 'm', costUsd: 0.1, status: 'OK' })).not.toThrow()
            expect(() => recordExternalCall({ model: 'm', costUsd: 'garbage', usage: 'x', status: 'OK' })).not.toThrow()
        })
        await new Promise((r) => setTimeout(r, 10))
        const last = mockRecordCall.mock.calls[2][0]
        expect(last.costNano).toBe('')
        expect(last.tokens).toBe('')
        expect(last.callId).toMatch(/^[0-9a-f-]{36}$/)
    })

    it('callId: kept up to 100 chars, replaced by a uuid when longer or not a string', () => {
        runWithContext(ctx, () => {
            recordExternalCall({ callId: 'x'.repeat(100), model: 'm', costUsd: 0.1, status: 'OK' })
            recordExternalCall({ callId: 'x'.repeat(101), model: 'm', costUsd: 0.1, status: 'OK' })
            recordExternalCall({ callId: 42 as unknown as string, model: 'm', costUsd: 0.1, status: 'OK' })
            recordExternalCall({ callId: '', model: 'm', costUsd: 0.1, status: 'OK' })
        })
        const ids = mockRecordCall.mock.calls.map((c) => c[0].callId)
        expect(ids[0]).toBe('x'.repeat(100))
        for (const id of ids.slice(1)) expect(id).toMatch(/^[0-9a-f-]{36}$/)
    })
})
