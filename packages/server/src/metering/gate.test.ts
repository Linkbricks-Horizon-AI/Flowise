import { createHash } from 'crypto'
import net from 'net'
import express from 'express'
import request from 'supertest'
import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ metering: mockMetering }))

import { createGate } from './gate'
import { getRequestContext } from './requestContext'

const KEY = 'vora-secret-key'
const KEY_HASH = `sha256:${createHash('sha256').update(KEY).digest('hex')}`
const NS = 'm:stg'
const CAP = 'a'.repeat(32)

const header = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
        v: 1,
        u: 'user-1',
        s: 'chat:abc',
        a: 'att-1',
        d: '2026-12-14',
        f: 'CHAT',
        p: 'USER',
        fx: '1400.5',
        m: 100,
        r: 1,
        k: NS,
        ...over
    })

const setConfig = (stage: 'HOLD' | 'GATE', enabled = true) =>
    mockMetering.getConfig.mockReturnValue({
        enabled,
        stage,
        keyHashes: { 'm:stg': KEY_HASH.slice('sha256:'.length), 'm:prd': KEY_HASH.slice('sha256:'.length) },
        redisUrl: 'redis://127.0.0.1:1'
    })

function build() {
    const seen: { ctx: unknown; called: number } = { ctx: undefined, called: 0 }
    const app = express()
    app.use(express.json())
    app.post('/api/v1/prediction/:id', createGate(), (req, res) => {
        seen.called++
        seen.ctx = getRequestContext(req)
        res.json({ ok: true })
    })
    return { app, seen }
}

const admitResult = (code: string, cap = CAP) => mockMetering.admit.mockResolvedValue({ code, cap })

beforeEach(() => {
    jest.clearAllMocks()
    setConfig('HOLD')
    mockMetering.admit.mockReset()
    mockMetering.lookupChild.mockReset()
})

describe('FK-U03 key 가 VORA 가 아니면 헤더를 믿지 않는다', () => {
    it.each([
        ['다른 key', 'Bearer other-key'],
        ['Authorization 없음', undefined]
    ])('%s: Redis 호출 0, 문맥 없음, 통과', async (_n, auth) => {
        const { app, seen } = build()
        const r = request(app).post('/api/v1/prediction/x').set('x-vora-meter', header())
        if (auth) r.set('Authorization', auth)
        const res = await r.send({})
        expect(res.status).toBe(200)
        expect(seen.called).toBe(1)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
        expect(mockMetering.incrCounter).toHaveBeenCalledWith('skip_foreign_key')
    })
})

describe('환경마다 key 와 장부를 짝 짓는다 (스테이징 key 로 운영 장부를 건드릴 수 없다)', () => {
    const STG_KEY = 'vora-stg-key'
    const PRD_KEY = 'vora-prd-key'
    const hex = (key: string) => createHash('sha256').update(key).digest('hex')
    beforeEach(() =>
        mockMetering.getConfig.mockReturnValue({
            enabled: true,
            stage: 'HOLD',
            keyHashes: { 'm:stg': hex(STG_KEY), 'm:prd': hex(PRD_KEY) },
            redisUrls: {}
        })
    )
    const send = (key: string, k: string) =>
        request(build().app).post('/api/v1/prediction/x').set('x-vora-meter', header({ k })).set('Authorization', `Bearer ${key}`).send({})

    it.each([
        ['스테이징 key + 운영 장부', STG_KEY, 'm:prd'],
        ['운영 key + 스테이징 장부', PRD_KEY, 'm:stg']
    ])('%s: Redis 호출 0, 통과, skip_foreign_key', async (_n, key, k) => {
        expect((await send(key, k)).status).toBe(200)
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(mockMetering.incrCounter).toHaveBeenCalledWith('skip_foreign_key')
    })

    it.each([
        ['스테이징 key + 스테이징 장부', STG_KEY, 'm:stg'],
        ['운영 key + 운영 장부', PRD_KEY, 'm:prd']
    ])('%s: 그 장부로 admit', async (_n, key, k) => {
        admitResult('ADMITTED')
        expect((await send(key, k)).status).toBe(200)
        expect(mockMetering.admit).toHaveBeenCalledTimes(1)
        expect(mockMetering.admit.mock.calls[0][0]).toMatchObject({ ns: k })
    })

    it('설정되지 않은 장부(m:dev): 어떤 key 든 Redis 호출 0', async () => {
        expect((await send(STG_KEY, 'm:dev')).status).toBe(200)
        expect(mockMetering.admit).not.toHaveBeenCalled()
    })
})

describe('FK-U04 본문의 metering 값은 무시한다', () => {
    it('본문에 metering·x-vora-meter 를 넣어도 문맥 없음', async () => {
        const { app, seen } = build()
        const res = await request(app)
            .post('/api/v1/prediction/x')
            .set('Authorization', `Bearer ${KEY}`)
            .send({ question: 'hi', metering: { step: 's', cap: CAP }, 'x-vora-meter': header() })
        expect(res.status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.admit).not.toHaveBeenCalled()
    })
})

describe('헤더 검증', () => {
    it.each([
        ['JSON 아님', 'not-json'],
        ['v!=1', header({ v: 2 })],
        ['k 없음', header({ k: undefined })],
        ['k 틀림', header({ k: 'm:STG' })],
        ['1024B 초과', header({ s: 'x'.repeat(2000) })]
    ])('%s → 통과 + skip_invalid_header, Redis 0', async (_n, h) => {
        const { app, seen } = build()
        const res = await request(app).post('/api/v1/prediction/x').set('Authorization', `Bearer ${KEY}`).set('x-vora-meter', h).send({})
        expect(res.status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(mockMetering.incrCounter).toHaveBeenCalledWith('skip_invalid_header')
    })
})

describe('FK-U09 admit 결과별 gate 동작', () => {
    const send = (app: express.Express, h = header()) =>
        request(app).post('/api/v1/prediction/x').set('Authorization', `Bearer ${KEY}`).set('x-vora-meter', h).send({})

    it.each(['ADMITTED', 'NOKEY', 'PASS'])('%s + cap → 문맥을 붙이고 통과', async (code) => {
        admitResult(code)
        const { app, seen } = build()
        expect((await send(app)).status).toBe(200)
        expect(seen.ctx).toEqual({
            v: 1,
            client: 'vora',
            step: 'chat:abc',
            attempt: 'att-1',
            user: 'user-1',
            date: '2026-12-14',
            feature: 'CHAT',
            mode: 'CHG',
            cap: CAP,
            child: false,
            ns: NS
        })
    })

    it('PASS 이고 cap 없음 → 문맥 없이 통과', async () => {
        admitResult('PASS', '')
        const { app, seen } = build()
        expect((await send(app)).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
    })

    it.each([
        ['null(실패)', null],
        ['알 수 없는 코드', { code: 'WAT', cap: CAP }]
    ])('admit %s → 문맥 없이 통과', async (_n, value) => {
        mockMetering.admit.mockResolvedValue(value)
        const { app, seen } = build()
        expect((await send(app)).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
    })

    it('admit 이 throw 해도 통과하고 next 는 1번', async () => {
        mockMetering.admit.mockRejectedValue(new Error('boom'))
        const { app, seen } = build()
        expect((await send(app)).status).toBe(200)
        expect(seen.called).toBe(1)
    })

    it('SYSTEM → mode SYS, 인자 매핑(HOLD 는 retry=true, holdTtl 은 lua 가 결정)', async () => {
        admitResult('ADMITTED')
        const { app, seen } = build()
        await send(app, header({ p: 'SYSTEM', r: 0 }))
        expect((seen.ctx as any).mode).toBe('SYS')
        const args = mockMetering.admit.mock.calls[0][0]
        expect(args).toMatchObject({
            ns: NS,
            step: 'chat:abc',
            user: 'user-1',
            date: '2026-12-14',
            client: 'vora',
            metered: true,
            mode: 'SYS',
            fx: '1400.5',
            mult: 100,
            feature: 'CHAT',
            retry: true
        })
        expect(args.cap).toMatch(/^[0-9a-f]{32}$/)
    })

    it('GATE 단계는 헤더 r 을 retry 로 쓴다', async () => {
        setConfig('GATE')
        admitResult('ADMITTED')
        const { app } = build()
        await send(app, header({ r: 0 }))
        expect(mockMetering.admit.mock.calls[0][0].retry).toBe(false)
        await send(app, header({ r: 1 }))
        expect(mockMetering.admit.mock.calls[1][0].retry).toBe(true)
    })
})

describe('FK-U10 BLOCKED', () => {
    const send = (app: express.Express) =>
        request(app)
            .post('/api/v1/prediction/x')
            .set('Authorization', `Bearer ${KEY}`)
            .set('x-vora-meter', header({ r: 0 }))
            .send({})

    it('GATE: 403 + code, next 안 불림, SSE 헤더 없음', async () => {
        setConfig('GATE')
        admitResult('BLOCKED', '')
        const { app, seen } = build()
        const res = await send(app)
        expect(res.status).toBe(403)
        expect(res.body).toEqual({ error: 'DAILY_USAGE_EXHAUSTED', code: 'DAILY_USAGE_EXHAUSTED' })
        expect(seen.called).toBe(0)
        expect(res.headers['content-type']).not.toMatch(/event-stream/)
    })

    it('HOLD: BLOCKED 가 와도 통과(이중 안전장치)', async () => {
        admitResult('BLOCKED', '')
        const { app, seen } = build()
        expect((await send(app)).status).toBe(200)
        expect(seen.called).toBe(1)
        expect(seen.ctx).toBeUndefined()
    })
})

describe('FK-U08 KV 끊김·느림 (실제 admit)', () => {
    const real = jest.requireActual('../../../components/src/metering')
    const { closeRedis } = jest.requireActual('../../../components/src/metering/redis')
    const saved = { ...process.env }
    const useRealAdmit = (url: string) => {
        process.env.ENABLE_METERING = 'true'
        process.env.METERING_STAGE = 'HOLD'
        process.env.METERING_REDIS_URL_STG = url
        process.env.METERING_REDIS_URL_PRD = process.env.METERING_REDIS_URL_STG
        process.env.METERING_VORA_KEY_HASH_STG = KEY_HASH
        process.env.METERING_VORA_KEY_HASH_PRD = KEY_HASH
        mockMetering.getConfig.mockImplementation(real.getConfig)
        mockMetering.admit.mockImplementation(real.admit)
    }
    afterEach(async () => {
        process.env = { ...saved }
        closeRedis()
        // ioredis 는 disconnect 뒤 소켓 close 를 기다리며 2초 타이머를 건다 — close 가 올 때까지 잠깐 기다린다.
        await new Promise((r) => setTimeout(r, 50))
    })
    const send = (app: express.Express) =>
        request(app).post('/api/v1/prediction/x').set('Authorization', `Bearer ${KEY}`).set('x-vora-meter', header()).send({})

    it('연결 즉시 끊는 서버(끊김) → 통과, throw 없음, 문맥 없음', async () => {
        // 거부 포트(ECONNREFUSED)는 ioredis 가 소켓 없이 2초 타이머를 남겨 jest 가 늦게 끝난다 — 연결 후 끊는 서버로 같은 효과를 낸다.
        const server = net.createServer((sock) => sock.destroy())
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
        try {
            useRealAdmit(`redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
            const { app, seen } = build()
            const t = Date.now()
            expect((await send(app)).status).toBe(200)
            expect(seen.ctx).toBeUndefined()
            expect(Date.now() - t).toBeLessThan(600)
        } finally {
            closeRedis()
            await new Promise((r) => server.close(r))
        }
    })

    it('응답 없는 서버(느림) → 250ms 근처에서 잘라 통과', async () => {
        const sockets: net.Socket[] = []
        const server = net.createServer((sock) => {
            sockets.push(sock)
        })
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
        try {
            useRealAdmit(`redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`)
            const { app, seen } = build()
            const t = Date.now()
            expect((await send(app)).status).toBe(200)
            expect(seen.ctx).toBeUndefined()
            expect(Date.now() - t).toBeLessThan(700)
        } finally {
            closeRedis()
            sockets.forEach((sock) => sock.destroy())
            await new Promise((r) => server.close(r))
        }
    })
})

describe('FK-U11 자식 요청', () => {
    const SIG = mockMetering.childSig(KEY_HASH.slice('sha256:'.length), NS, 'chat:abc', CAP)
    const child = (over: Record<string, string | undefined> = {}) => ({
        'x-meter-step': 'chat:abc',
        'x-meter-cap': CAP,
        'x-meter-attempt': 'att-1.0123456789ab',
        'x-meter-ns': NS,
        'x-meter-sig': SIG,
        ...over
    })
    const send = (app: express.Express, headers: Record<string, string | undefined>) => {
        const r = request(app).post('/api/v1/prediction/x')
        for (const [k, v] of Object.entries(headers)) if (v !== undefined) r.set(k, v)
        return r.send({})
    }
    const parent = {
        v: 1,
        client: 'vora',
        step: 'chat:abc',
        user: 'user-1',
        date: '2026-12-14',
        feature: 'CHAT',
        mode: 'CHG',
        cap: CAP,
        child: true,
        ns: NS
    }

    it('서명·cap 일치 → 부모 문맥 + attempt·nonce 상속 (Bearer 불필요, 서명이 key 재료다)', async () => {
        mockMetering.lookupChild.mockResolvedValue(parent)
        const { app, seen } = build()
        expect((await send(app, child())).status).toBe(200)
        expect(mockMetering.lookupChild).toHaveBeenCalledWith(NS, 'chat:abc', CAP)
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(seen.ctx).toEqual({ ...parent, attempt: 'att-1', nonce: '0123456789ab', child: true })
    })

    it('서명은 맞지만 부모가 없음(null) → 문맥 없음, gate 는 따로 세지 않는다(lookupChild 가 사유별로 센다)', async () => {
        mockMetering.lookupChild.mockResolvedValue(null)
        const { app, seen } = build()
        expect((await send(app, child())).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.incrCounter).not.toHaveBeenCalled()
    })

    // W2: VORA key 재료(서명) 없이 미터링 Redis 에 닿지 못한다.
    it.each([
        ['서명 없음', { 'x-meter-sig': undefined }, 'child_header_invalid'],
        ['서명 형식 틀림', { 'x-meter-sig': 'zz' }, 'child_header_invalid'],
        ['서명 위조(형식만 맞음)', { 'x-meter-sig': 'f'.repeat(64) }, 'child_sig_invalid'],
        ['다른 ns 로 옮긴 서명(m:prd)', { 'x-meter-ns': 'm:prd' }, 'child_sig_invalid'],
        ['다른 step 으로 옮긴 서명', { 'x-meter-step': 'chat:other' }, 'child_sig_invalid'],
        ['다른 cap 으로 옮긴 서명', { 'x-meter-cap': 'b'.repeat(32) }, 'child_sig_invalid'],
        ['해시가 없는 ns', { 'x-meter-ns': 'm:dev' }, 'child_sig_invalid']
    ])('%s → Redis 0회, 문맥 없음, 통과 (%s)', async (_n, over, counter) => {
        const { app, seen } = build()
        expect((await send(app, child(over as any))).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
        expect(mockMetering.incrCounter).toHaveBeenCalledWith(counter)
    })

    it.each([
        ['cap 누락', { 'x-meter-cap': undefined }],
        ['cap 형식', { 'x-meter-cap': 'zz' }],
        ['attempt 누락', { 'x-meter-attempt': undefined }],
        ['attempt 에 점 없음', { 'x-meter-attempt': 'att1' }],
        ['ns 누락', { 'x-meter-ns': undefined }],
        ['ns 형식', { 'x-meter-ns': 'm:STG' }],
        ['step 형식', { 'x-meter-step': 'bad step!' }]
    ])('%s → Redis 0, 문맥 없음, 통과', async (_n, over) => {
        const { app, seen } = build()
        expect((await send(app, child(over as any))).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
    })

    it('lookupChild 가 throw 해도 통과', async () => {
        mockMetering.lookupChild.mockRejectedValue(new Error('x'))
        const { app, seen } = build()
        expect((await send(app, child())).status).toBe(200)
        expect(seen.called).toBe(1)
    })
})
