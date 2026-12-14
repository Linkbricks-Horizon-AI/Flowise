import { createHash } from 'crypto'
import net from 'net'
import express from 'express'
import request from 'supertest'
import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ metering: mockMetering }))
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
jest.mock('../utils/logger', () => ({ __esModule: true, default: mockLogger }))

import { createGate } from './gate'
import { getRequestContext } from './requestContext'

const KEY = 'vora-secret-key'
const KEY_HASH = `sha256:${createHash('sha256').update(KEY).digest('hex')}`
const NS = 'm:stg'
const CAP = 'b'.repeat(32)
const USER = 'user-secret-77'

const header = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
        v: 1,
        u: USER,
        s: 'chat:abc',
        a: 'att-1',
        d: '2026-12-14',
        f: 'CHAT',
        p: 'USER',
        fx: '1400.5',
        m: 100,
        r: 0,
        k: NS,
        ...over
    })

const setConfig = (stage: 'HOLD' | 'GATE') =>
    mockMetering.getConfig.mockReturnValue({
        enabled: true,
        stage,
        keyHashes: { 'm:stg': KEY_HASH.slice('sha256:'.length), 'm:prd': KEY_HASH.slice('sha256:'.length) },
        redisUrl: 'redis://127.0.0.1:1'
    })

function build() {
    const seen = { called: 0, ctx: undefined as unknown }
    const app = express()
    app.post('/p/:id', createGate(), (req, res) => {
        seen.called++
        seen.ctx = getRequestContext(req)
        res.json({ ok: true })
    })
    return { app, seen }
}
const send = (app: express.Express, h: string) =>
    request(app).post('/p/x').set('Authorization', `Bearer ${KEY}`).set('x-vora-meter', h).send({})

beforeEach(() => {
    jest.clearAllMocks()
    mockMetering.admit.mockReset()
    setConfig('GATE')
})

describe('QA1 GATE 에서도 SYS 는 잔량으로 막지 않는다', () => {
    it('GATE + SYSTEM + r=0 → admit 에 retry=true 로 보낸다', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'ADMITTED', cap: CAP })
        const { app, seen } = build()
        expect((await send(app, header({ p: 'SYSTEM', r: 0 }))).status).toBe(200)
        expect(mockMetering.admit.mock.calls[0][0]).toMatchObject({ mode: 'SYS', retry: true })
        expect(seen.called).toBe(1)
    })

    it('GATE + USER + r=0 → retry=false, BLOCKED 면 여전히 403', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        const { app, seen } = build()
        const res = await send(app, header({ p: 'USER', r: 0 }))
        expect(mockMetering.admit.mock.calls[0][0]).toMatchObject({ mode: 'CHG', retry: false })
        expect(res.status).toBe(403)
        expect(seen.called).toBe(0)
    })

    it('GATE + SYSTEM 에 BLOCKED 가 와도(방어) 통과한다', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        const { app, seen } = build()
        expect((await send(app, header({ p: 'SYSTEM', r: 0 }))).status).toBe(200)
        expect(seen.called).toBe(1)
    })
})

describe('QA2 헤더 없는 요청은 gate 가 반환되기 전에 동기로 next()', () => {
    it('미터링 켜짐 + 헤더 없음 → 반환 시점에 next 가 이미 불렸다', () => {
        const gate = createGate()
        const next = jest.fn()
        const ret = gate({ headers: {} } as any, {} as any, next)
        expect(next).toHaveBeenCalledTimes(1)
        expect(ret).toBeUndefined()
        expect(mockMetering.getConfig).not.toHaveBeenCalled()
    })
})

describe('QA3 admit 대기 중 클라이언트가 끊기면 next 를 부르지 않는다', () => {
    const fake = (destroyed: boolean) => {
        let release!: (v: unknown) => void
        mockMetering.admit.mockReturnValue(new Promise((r) => (release = r)))
        const req: any = { headers: { authorization: `Bearer ${KEY}`, 'x-vora-meter': header() } }
        const res: any = {
            destroyed: false,
            writableEnded: false,
            socket: { destroyed: false },
            status: jest.fn(() => res),
            json: jest.fn()
        }
        const next = jest.fn()
        createGate()(req, res, next)
        return {
            req,
            res,
            next,
            finish: async () => {
                if (destroyed) res.socket.destroyed = true
                release({ code: 'ADMITTED', cap: CAP })
                await new Promise((r) => setImmediate(r))
            }
        }
    }

    it('끊김 → next·403·문맥 모두 없음', async () => {
        const t = fake(true)
        await t.finish()
        expect(t.next).not.toHaveBeenCalled()
        expect(t.res.status).not.toHaveBeenCalled()
        expect(getRequestContext(t.req)).toBeUndefined()
    })

    it('끊기지 않음 → 정상 next 1회', async () => {
        const t = fake(false)
        await t.finish()
        expect(t.next).toHaveBeenCalledTimes(1)
        expect(getRequestContext(t.req)).toBeDefined()
    })
})

describe('QA4 FK-U13 로그에 민감 값이 없다', () => {
    const real = jest.requireActual('../../../components/src/metering')
    const { closeRedis } = jest.requireActual('../../../components/src/metering/redis')
    let spies: jest.SpyInstance[]
    beforeEach(() => {
        spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined))
    })
    afterEach(() => spies.forEach((s) => s.mockRestore()))

    const logged = () => JSON.stringify([...spies.map((s) => s.mock.calls), ...Object.values(mockLogger).map((l) => l.mock.calls)])
    const forbidden = () => [header(), CAP, USER, KEY_HASH, KEY_HASH.slice(7), KEY]

    it.each([
        ['정상 헤더(cap 발급)', async () => mockMetering.admit.mockResolvedValue({ code: 'ADMITTED', cap: CAP }), header()],
        ['잘못된 헤더', async () => undefined, `{"u":"${USER}","bad":true`],
        ['admit throw', async () => mockMetering.admit.mockRejectedValue(new Error(`boom ${USER} ${CAP}`)), header()],
        ['BLOCKED(GATE)', async () => mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' }), header()]
    ])('%s', async (_n, arrange, h) => {
        await arrange()
        const { app } = build()
        await send(app, h)
        const out = logged()
        for (const secret of forbidden()) expect(out).not.toContain(secret)
    })

    it('실제 admit + 끊는 Redis 서버(redis 에러)', async () => {
        const server = net.createServer((s) => s.destroy())
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
        const saved = { ...process.env }
        try {
            process.env.ENABLE_METERING = 'true'
            process.env.METERING_STAGE = 'GATE'
            process.env.METERING_REDIS_URL_STG = `redis://:pw-secret@127.0.0.1:${(server.address() as net.AddressInfo).port}`
            process.env.METERING_REDIS_URL_PRD = process.env.METERING_REDIS_URL_STG
            process.env.METERING_VORA_KEY_HASH_STG = KEY_HASH
            process.env.METERING_VORA_KEY_HASH_PRD = KEY_HASH
            mockMetering.getConfig.mockImplementation(real.getConfig)
            mockMetering.admit.mockImplementation(real.admit)
            const { app } = build()
            expect((await send(app, header())).status).toBe(200)
            const out = logged()
            for (const secret of [...forbidden(), 'pw-secret']) expect(out).not.toContain(secret)
        } finally {
            process.env = saved
            closeRedis()
            await new Promise((r) => server.close(r))
        }
    })
})
