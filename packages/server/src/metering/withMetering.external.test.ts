import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ metering: mockMetering }))

import { withMetering } from './withMetering'

const NS = 'm:stg'
const STEP = 'ext:n8n:7b0e6a52-1f6b-4d8e-9d52-1d5a0a1b2c3d'
const USER = '7b0e6a52-1f6b-4d8e-9d52-1d5a0a1b2c3d'
const base = {
    v: 1,
    client: 'vora',
    step: STEP,
    attempt: 'x1',
    user: USER,
    date: '2026-12-28',
    feature: 'AUTOMATION',
    mode: 'CHG',
    cap: 'a'.repeat(32),
    child: false,
    ns: NS,
    external: { caller: 'n8n', chatflowId: 'flow-1' }
}
const saved = { ...process.env }
const enable = () => {
    process.env.ENABLE_METERING = 'true'
    process.env.METERING_STAGE = 'GATE'
    process.env.METERING_REDIS_URL_STG = 'redis://127.0.0.1:1'
    process.env.METERING_VORA_KEY_HASH_STG = 'a'.repeat(64)
}
const run = <T>(over: Record<string, unknown>, fn: () => Promise<T>) =>
    withMetering({ metering: base, baseURL: 'https://f.example', ...over } as any, fn)
const lastEnd = () => {
    const calls = mockMetering.pushExternalEvent.mock.calls
    return calls.length ? { ns: calls[0][0], list: calls[0][1], event: calls[0][2] } : undefined
}

beforeEach(() => {
    jest.clearAllMocks()
    enable()
    mockMetering.pushExternalEvent.mockReset()
    mockMetering.pushExternalEvent.mockResolvedValue(true)
})
afterAll(() => {
    process.env = { ...saved }
})

describe('FK-X20 끝남 이벤트(buf:end) 4상태', () => {
    it('정상 답: OK, 도구 이름만(본문 없음), 이긴 시도 = attempt.nonce, d = hold 날짜', async () => {
        let nonce = ''
        const result = await run({}, async () => {
            nonce = mockMetering.getContext().nonce
            return {
                text: 'SECRET-ANSWER',
                question: 'SECRET-QUESTION',
                usedTools: [{ tool: 'gmail', toolInput: { body: 'SECRET-BODY' }, toolOutput: 'SECRET-OUT' }, { tool: 'search' }]
            }
        })
        expect(result).toMatchObject({ text: 'SECRET-ANSWER' })
        const end = lastEnd()!
        expect([end.ns, end.list]).toEqual([NS, 'end'])
        expect(end.event).toEqual({
            v: 1,
            step: STEP,
            attempt: `x1.${nonce}`,
            d: '2026-12-28',
            u: USER,
            caller: 'n8n',
            chatflowId: 'flow-1',
            status: 'OK',
            tools: ['gmail', 'search'],
            ts: expect.any(Number)
        })
        expect(nonce).toMatch(/^[0-9a-f]{12}$/)
        expect(JSON.stringify(end.event)).not.toMatch(/SECRET/)
    })

    it('빈 답(text 가 비었거나 공백): EMPTY', async () => {
        for (const text of ['', '   \n']) {
            mockMetering.pushExternalEvent.mockClear()
            await run({}, async () => ({ text }))
            expect(lastEnd()!.event.status).toBe('EMPTY')
        }
    })

    it('text 필드가 없는 결과(모양을 모름)는 빈 답으로 단정하지 않는다: OK', async () => {
        await run({}, async () => ({ json: { a: 1 } }))
        expect(lastEnd()!.event.status).toBe('OK')
        mockMetering.pushExternalEvent.mockClear()
        await run({}, async () => undefined)
        expect(lastEnd()!.event.status).toBe('OK')
    })

    it('오류: ERROR 이벤트를 내고 원래 예외를 그대로 던진다', async () => {
        const err = new Error('boom')
        await expect(run({}, async () => Promise.reject(err))).rejects.toBe(err)
        expect(lastEnd()!.event.status).toBe('ERROR')
        expect(lastEnd()!.event.tools).toEqual([])
    })

    it('중지(abort): 결과가 와도, 예외가 나도 STOPPED', async () => {
        const stopped = new AbortController()
        stopped.abort()
        await run({ signal: stopped }, async () => ({ text: 'partial' }))
        expect(lastEnd()!.event.status).toBe('STOPPED')
        mockMetering.pushExternalEvent.mockClear()
        await expect(run({ signal: stopped }, async () => Promise.reject(new Error('aborted')))).rejects.toThrow('aborted')
        expect(lastEnd()!.event.status).toBe('STOPPED')
    })

    it('중지되지 않은 AbortController 는 영향 없음', async () => {
        await run({ signal: new AbortController() }, async () => ({ text: 'ok' }))
        expect(lastEnd()!.event.status).toBe('OK')
    })

    it('원가 기록이 끝난 뒤에 낸다(runWithRecorder 가 끝난 다음)', async () => {
        const order: string[] = []
        mockMetering.pushExternalEvent.mockImplementation(async () => {
            order.push('push')
            return true
        })
        await run({}, async () => {
            await new Promise((resolve) => setTimeout(resolve, 20))
            order.push('fn-done')
            return { text: 'x' }
        })
        expect(order).toEqual(['fn-done', 'push'])
    })

    it('이벤트를 못 넣어도(Redis 장애) 실행 결과·예외는 그대로', async () => {
        mockMetering.pushExternalEvent.mockRejectedValue(new Error('redis down'))
        await expect(run({}, async () => ({ text: 'fine' }))).resolves.toEqual({ text: 'fine' })
        mockMetering.pushExternalEvent.mockResolvedValue(false)
        await expect(run({}, async () => ({ text: 'fine' }))).resolves.toEqual({ text: 'fine' })
    })

    it('F5-1 기록만(SYS)은 끝남을 내지 않는다 — 호출 기록(recorder)은 그대로 돈다', async () => {
        let ctxMode: string | undefined
        await run({ metering: { ...base, mode: 'SYS' } }, async () => {
            ctxMode = mockMetering.getContext()?.mode
            return { text: 'x' }
        })
        expect(ctxMode).toBe('SYS')
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
        await run({ metering: { ...base, mode: 'SYS' } }, async () => Promise.reject(new Error('boom'))).catch(() => undefined)
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })
})

describe('FK-X21 이벤트를 내지 않는 경우(기존 동작 동일)', () => {
    it.each([
        ['external 없음(VORA 경로)', { metering: { ...base, external: undefined, step: 'chat:abc' } }],
        ['자식 요청', { metering: { ...base, child: true, nonce: 'abcdef012345' } }],
        ['ns 가 틀림', { metering: { ...base, ns: 'bad' } }]
    ])('%s', async (_n, over) => {
        await run(over as Record<string, unknown>, async () => ({ text: 'x' }))
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })

    it('설정이 꺼져 있으면(ENABLE_METERING 없음) fn 만 호출', async () => {
        delete process.env.ENABLE_METERING
        const out = await run({}, async () => ({ text: 'x' }))
        expect(out).toEqual({ text: 'x' })
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })

    it('metering 칸이 없으면 그대로', async () => {
        await withMetering({} as any, async () => ({ text: 'x' }))
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })

    it('job 데이터(metering 칸)를 바꾸지 않는다', async () => {
        const data = { metering: { ...base }, baseURL: 'https://f.example' }
        await withMetering(data as any, async () => ({ text: 'x' }))
        expect(data.metering).toEqual(base)
    })
})
