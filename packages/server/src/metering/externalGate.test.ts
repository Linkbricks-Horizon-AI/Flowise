import { createHash } from 'crypto'
import express from 'express'
import request from 'supertest'
import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
// 외부 호출자 입구의 Redis 쓰기(admit·이벤트 push)는 testSupport 의 jest.fn 으로 — 설정 해석(getExternalConfig 등)은 실제 코드를 쓴다.
jest.mock('flowise-components', () => ({ metering: mockMetering }))

import { createGate } from './gate'
import { handleExternal } from './externalGate'
import { getRequestContext } from './requestContext'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const VORA_KEY = 'vora-secret-key'
const N8N_STG = 'n8n-stg-key'
const N8N_PRD = 'n8n-prd-key'
const NS = 'm:stg'
const CAP = 'a'.repeat(32)
const USER = '7B0E6A52-1F6B-4D8E-9D52-1D5A0A1B2C3D'

const ENV_KEYS = [
    'ENABLE_METERING',
    'METERING_STAGE',
    'METERING_REDIS_URL_STG',
    'METERING_REDIS_URL_PRD',
    'METERING_VORA_KEY_HASH_STG',
    'METERING_VORA_KEY_HASH_PRD',
    'METERING_EXTERNAL_CALLERS_ENABLED',
    'METERING_EXTERNAL_MAX_CONCURRENT',
    'METERING_N8N_KEY_HASHES_STG',
    'METERING_N8N_CHATFLOWS_STG',
    'METERING_N8N_CHARGE_STG',
    'METERING_N8N_KEY_HASHES_PRD',
    'METERING_N8N_CHATFLOWS_PRD',
    'METERING_N8N_CHARGE_PRD',
    'METERING_VIVI_KEY_HASHES_STG',
    'METERING_VIVI_CHATFLOWS_STG',
    'METERING_VIVI_CHARGE_STG',
    'METERING_DOCS_KEY_HASHES_STG',
    'METERING_DOCS_CHATFLOWS_STG',
    'METERING_DOCS_CHARGE_STG'
]
const setEnv = (over: Record<string, string | undefined> = {}) => {
    for (const k of ENV_KEYS) delete process.env[k]
    Object.assign(process.env, {
        ENABLE_METERING: 'true',
        METERING_STAGE: 'GATE',
        METERING_REDIS_URL_STG: 'redis://dev-kv:6379',
        METERING_REDIS_URL_PRD: 'redis://prod-kv:6379',
        METERING_VORA_KEY_HASH_STG: sha(VORA_KEY),
        METERING_VORA_KEY_HASH_PRD: sha(VORA_KEY),
        METERING_EXTERNAL_CALLERS_ENABLED: 'true',
        METERING_N8N_KEY_HASHES_STG: sha(N8N_STG),
        METERING_N8N_CHATFLOWS_STG: 'flow-1,flow-2',
        METERING_N8N_CHARGE_STG: 'true',
        METERING_N8N_KEY_HASHES_PRD: sha(N8N_PRD),
        METERING_N8N_CHATFLOWS_PRD: 'flow-prd',
        METERING_N8N_CHARGE_PRD: 'true',
        METERING_VIVI_KEY_HASHES_STG: sha('vivi-stg-key'),
        METERING_VIVI_CHATFLOWS_STG: 'flow-vivi',
        METERING_DOCS_KEY_HASHES_STG: sha('docs-stg-key'),
        METERING_DOCS_CHATFLOWS_STG: 'flow-docs',
        ...over
    })
    for (const k of Object.keys(over)) if (over[k] === undefined) delete process.env[k]
}

// VORA 경로(게이트가 쓰는 getConfig)는 mock 으로 고정한다. VORA key 는 두 환경이 같은 값이어도 된다(이 테스트에서만).
const realGetConfig = mockMetering.getConfig.getMockImplementation() as () => unknown

function build(handler?: express.RequestHandler) {
    const seen: { ctx: unknown; called: number } = { ctx: undefined, called: 0 }
    const app = express()
    app.use(express.json())
    app.post(
        '/api/v1/prediction/:id',
        createGate(),
        handler ??
            ((req, res) => {
                seen.called++
                seen.ctx = getRequestContext(req)
                res.json({ ok: true })
            })
    )
    return { app, seen }
}
const call = (app: express.Express, key: string | undefined, headers: Record<string, string> = {}, id = 'flow-1') => {
    const r = request(app).post(`/api/v1/prediction/${id}`)
    if (key) r.set('Authorization', `Bearer ${key}`)
    for (const [k, v] of Object.entries(headers)) r.set(k, v)
    return r.send({ question: 'SECRET-QUESTION' })
}
const waitFor = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    if (!done()) throw new Error('timed out waiting')
}

const saved = { ...process.env }
beforeEach(() => {
    jest.clearAllMocks()
    setEnv()
    mockMetering.getConfig.mockImplementation(realGetConfig as never)
    mockMetering.admit.mockReset()
    mockMetering.lookupChild.mockReset()
    mockMetering.pushExternalEvent.mockReset()
    mockMetering.pushExternalEvent.mockResolvedValue(true)
    mockMetering.admit.mockResolvedValue({ code: 'ADMITTED', cap: CAP })
})
afterAll(() => {
    process.env = { ...saved }
})

describe('FK-X10 옵션 끔(스위치 미설정) = 기존 동작 100% 동일', () => {
    it.each([undefined, '', 'false'])(
        'METERING_EXTERNAL_CALLERS_ENABLED=%p: n8n key + X-Vora-User 가 있어도 통과, Redis 0회, 문맥 없음',
        async (value) => {
            setEnv({ METERING_EXTERNAL_CALLERS_ENABLED: value })
            const { app, seen } = build()
            const res = await call(app, N8N_STG, { 'x-vora-user': USER })
            expect(res.status).toBe(200)
            expect(seen.ctx).toBeUndefined()
            expect(mockMetering.admit).not.toHaveBeenCalled()
            expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
        }
    )

    it('스위치가 꺼져 있으면 key 해시도 계산하지 않는다(헤더 없는 요청은 동기 통과)', async () => {
        setEnv({ METERING_EXTERNAL_CALLERS_ENABLED: undefined })
        const spy = jest.spyOn(mockMetering, 'matchExternalCaller')
        const { app } = build()
        await call(app, N8N_STG)
        expect(spy).not.toHaveBeenCalled()
        spy.mockRestore()
    })

    it('스위치가 켜져도 외부 key 가 아니면(없음·다른 key·VORA key) 외부 입구에 들어오지 않는다', async () => {
        const { app, seen } = build()
        for (const key of [undefined, 'whatever', VORA_KEY]) {
            expect((await call(app, key, { 'x-vora-user': USER })).status).toBe(200)
        }
        expect(seen.called).toBe(3)
        expect(mockMetering.admit).not.toHaveBeenCalled()
    })
})

describe('FK-X11 외부 호출자 정상 입구', () => {
    it('차감 켬: Flowise 가 ext:n8n:{uuid} 스텝을 발급하고 hold 를 만든다(cl=vora, AUTOMATION, 자리표시자 fx/m)', async () => {
        const { app, seen } = build()
        const res = await call(app, N8N_STG, { 'x-vora-user': USER })
        expect(res.status).toBe(200)
        expect(mockMetering.admit).toHaveBeenCalledTimes(1)
        const args = mockMetering.admit.mock.calls[0][0]
        expect(args).toMatchObject({
            ns: NS,
            user: USER.toLowerCase(),
            client: 'vora',
            metered: true,
            mode: 'CHG',
            fx: '1',
            mult: 1000,
            feature: 'AUTOMATION',
            retry: false
        })
        expect(args.step).toMatch(/^ext:n8n:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(args.date).toBe(mockMetering.kstDate(new Date()))
        expect(seen.ctx).toMatchObject({
            v: 1,
            client: 'vora',
            step: args.step,
            user: USER.toLowerCase(),
            feature: 'AUTOMATION',
            mode: 'CHG',
            cap: CAP,
            child: false,
            ns: NS,
            external: { caller: 'n8n', chatflowId: 'flow-1' }
        })
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })

    it.each([
        ['vivi', 'vivi-stg-key', 'flow-vivi', 'VIVI'],
        ['docs', 'docs-stg-key', 'flow-docs', 'DOCS']
    ])(
        '계획 83: %s 는 기본 기록만(SYS) — client·feature 가 호출자 이름이고 잔량으로 막지 않는다(retry=true)',
        async (caller, key, flow, feature) => {
            const { app, seen } = build()
            const res = await call(app, key, { 'x-vora-user': USER }, flow)
            expect(res.status).toBe(200)
            const args = mockMetering.admit.mock.calls[0][0]
            expect(args).toMatchObject({ ns: NS, client: caller, mode: 'SYS', retry: true, feature })
            expect(args.step).toMatch(new RegExp(`^ext:${caller}:`))
            expect(seen.ctx).toMatchObject({ client: caller, feature, mode: 'SYS', external: { caller, chatflowId: flow } })
            expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
        }
    )

    it('계획 83: vivi key 로 docs chatflow 를 부르면 403 (호출자별 허용 chatflow)', async () => {
        const { app } = build()
        const res = await call(app, 'vivi-stg-key', { 'x-vora-user': USER }, 'flow-docs')
        expect(res.status).toBe(403)
        expect(res.body.code).toBe('EXTERNAL_CHATFLOW_FORBIDDEN')
    })

    it('요청마다 새 스텝 id (같은 회원 두 건은 서로 다른 스텝)', async () => {
        const { app } = build()
        await call(app, N8N_STG, { 'x-vora-user': USER })
        await call(app, N8N_STG, { 'x-vora-user': USER })
        const [a, b] = mockMetering.admit.mock.calls.map((c: unknown[]) => (c[0] as { step: string }).step)
        expect(a).not.toBe(b)
    })

    it('호출자가 보낸 날짜·모드·배율·스텝 헤더는 값에 영향이 없다', async () => {
        const { app } = build()
        await call(app, N8N_STG, {
            'x-vora-user': USER,
            'x-vora-meter': JSON.stringify({
                v: 1,
                u: 'evil',
                s: 'chat:evil',
                a: 'a',
                d: '2020-01-01',
                f: 'CHAT',
                p: 'SYSTEM',
                fx: '9',
                m: 1,
                r: 1,
                k: NS
            }),
            'x-meter-step': 'chat:evil'
        })
        expect(mockMetering.admit.mock.calls[0][0]).toMatchObject({
            user: USER.toLowerCase(),
            mode: 'CHG',
            feature: 'AUTOMATION',
            mult: 1000
        })
        expect(mockMetering.admit.mock.calls[0][0].step).toMatch(/^ext:n8n:/)
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
    })

    it('환경은 key 가 정한다: 운영 key 는 m:prd 장부로만', async () => {
        const { app } = build()
        await call(app, N8N_PRD, { 'x-vora-user': USER }, 'flow-prd')
        expect(mockMetering.admit.mock.calls[0][0].ns).toBe('m:prd')
        // 스테이징 key 로 운영 chatflow 는 못 부른다(허용 목록이 환경마다 다르다)
        expect((await call(app, N8N_STG, { 'x-vora-user': USER }, 'flow-prd')).status).toBe(403)
        expect((await call(app, N8N_PRD, { 'x-vora-user': USER }, 'flow-1')).status).toBe(403)
        expect(mockMetering.admit).toHaveBeenCalledTimes(1)
    })
})

describe('FK-X12 400 / 403', () => {
    it.each([
        ['없음', undefined],
        ['빈 값', ''],
        ['UUID 아님', 'user-1'],
        ['UUID + 덧붙임', `${USER}x`],
        ['앞에 덧붙임', `x${USER}`]
    ])('차감 켬 + X-Vora-User %s → 400 METER_USER_REQUIRED, 실행·Redis 없음', async (_n, value) => {
        const { app, seen } = build()
        const res = await call(app, N8N_STG, value === undefined ? {} : { 'x-vora-user': value })
        expect(res.status).toBe(400)
        expect(res.body).toEqual({ error: 'METER_USER_REQUIRED', code: 'METER_USER_REQUIRED' })
        expect(seen.called).toBe(0)
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })

    it('0% → 403 DAILY_USAGE_EXHAUSTED(기존 형식) + buf:block 막힘 이벤트(title 은 헤더 원문)', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        const raw = '%EC%A3%BC%EA%B0%84%20%EB%A6%AC%ED%8F%AC%ED%8A%B8'
        const { app, seen } = build()
        const res = await call(app, N8N_STG, { 'x-vora-user': USER, 'x-vora-title': raw })
        expect(res.status).toBe(403)
        expect(res.body).toEqual({ error: 'DAILY_USAGE_EXHAUSTED', code: 'DAILY_USAGE_EXHAUSTED' })
        expect(seen.called).toBe(0)
        expect(mockMetering.pushExternalEvent).toHaveBeenCalledTimes(1)
        const [ns, list, event] = mockMetering.pushExternalEvent.mock.calls[0]
        expect([ns, list]).toEqual([NS, 'block'])
        expect(event).toEqual({ v: 1, u: USER.toLowerCase(), caller: 'n8n', chatflowId: 'flow-1', title: raw, ts: expect.any(Number) })
        expect(JSON.stringify(event)).not.toContain('SECRET-QUESTION')
    })

    it('작업명 헤더가 없으면 막힘 이벤트에서 title 을 뺀다', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        const { app } = build()
        await call(app, N8N_STG, { 'x-vora-user': USER })
        expect('title' in mockMetering.pushExternalEvent.mock.calls[0][2]).toBe(false)
    })

    it('막힘 이벤트를 못 넣어도(Redis 장애) 403 은 그대로 나간다', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        mockMetering.pushExternalEvent.mockRejectedValue(new Error('down'))
        const { app } = build()
        const res = await call(app, N8N_STG, { 'x-vora-user': USER })
        expect(res.status).toBe(403)
    })

    it('허용 목록에 없는 chatflow → 403 EXTERNAL_CHATFLOW_FORBIDDEN, admit 없음', async () => {
        const { app, seen } = build()
        const res = await call(app, N8N_STG, { 'x-vora-user': USER }, 'flow-other')
        expect(res.status).toBe(403)
        expect(res.body.code).toBe('EXTERNAL_CHATFLOW_FORBIDDEN')
        expect(seen.called).toBe(0)
        expect(mockMetering.admit).not.toHaveBeenCalled()
    })
})

describe('FK-X13 차감 끔(기본) = SYS 모드로 기록만', () => {
    beforeEach(() => setEnv({ METERING_N8N_CHARGE_STG: undefined }))

    it('회원 있음: mode SYS + retry=true(막지 않음), 문맥에 external 이 실린다', async () => {
        const { app, seen } = build()
        expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(200)
        expect(mockMetering.admit.mock.calls[0][0]).toMatchObject({ mode: 'SYS', retry: true, feature: 'AUTOMATION' })
        expect(seen.ctx).toMatchObject({ mode: 'SYS', external: { caller: 'n8n', chatflowId: 'flow-1' } })
    })

    it('회원 없음: 400 이 아니라 통과(카운터만), admit 없음', async () => {
        const { app, seen } = build()
        expect((await call(app, N8N_STG, {})).status).toBe(200)
        expect(seen.called).toBe(1)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(mockMetering.incrCounter).toHaveBeenCalledWith('ext_user_missing')
    })

    it('Lua 가 BLOCKED 를 줘도 막지 않는다(막힘 이벤트 없음)', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        const { app } = build()
        expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(200)
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })
})

describe('FK-X14 스텝 위조 불가', () => {
    it('외부 key 로 x-meter-step: ext:… 를 보내도 그 값은 쓰이지 않는다(lookupChild 0회, 새 스텝 발급)', async () => {
        const { app } = build()
        await call(app, N8N_STG, { 'x-vora-user': USER, 'x-meter-step': 'ext:n8n:forged', 'x-meter-cap': CAP })
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
        expect(mockMetering.admit.mock.calls[0][0].step).not.toBe('ext:n8n:forged')
    })

    it('VORA key 로 온 x-vora-meter 의 스텝이 ext: 로 시작하면 400, Redis 0회', async () => {
        const { app, seen } = build()
        const h = JSON.stringify({
            v: 1,
            u: 'user-1',
            s: 'ext:n8n:forged',
            a: 'a',
            d: '2026-12-28',
            f: 'CHAT',
            p: 'USER',
            fx: '1',
            m: 1000,
            r: 0,
            k: NS
        })
        const res = await call(app, VORA_KEY, { 'x-vora-meter': h })
        expect(res.status).toBe(400)
        expect(res.body.code).toBe('METER_STEP_FORBIDDEN')
        expect(seen.called).toBe(0)
        expect(mockMetering.admit).not.toHaveBeenCalled()
    })

    it('서명 없는/틀린 자식 헤더의 스텝이 ext: 면 400', async () => {
        const { app, seen } = build()
        const res = await call(app, undefined, {
            'x-meter-step': 'ext:n8n:forged',
            'x-meter-cap': CAP,
            'x-meter-attempt': 'a.0123456789ab',
            'x-meter-ns': NS,
            'x-meter-sig': 'f'.repeat(64)
        })
        expect(res.status).toBe(400)
        expect(seen.called).toBe(0)
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
    })

    it('서명이 맞는 정상 자식(외부 실행이 부른 하위 호출)은 통과한다', async () => {
        const step = 'ext:n8n:7b0e6a52-1f6b-4d8e-9d52-1d5a0a1b2c3d'
        const sig = mockMetering.childSig(sha(VORA_KEY), NS, step, CAP)
        mockMetering.lookupChild.mockResolvedValue({
            v: 1,
            client: 'vora',
            step,
            user: USER.toLowerCase(),
            date: '2026-12-28',
            feature: 'AUTOMATION',
            mode: 'CHG',
            cap: CAP,
            child: true,
            ns: NS
        })
        const { app, seen } = build()
        const res = await call(app, undefined, {
            'x-meter-step': step,
            'x-meter-cap': CAP,
            'x-meter-attempt': 'x1.0123456789ab',
            'x-meter-ns': NS,
            'x-meter-sig': sig
        })
        expect(res.status).toBe(200)
        expect(seen.ctx).toMatchObject({ child: true, step })
        // 자식 문맥에는 external 이 없다 → 끝남 이벤트는 최상위만 낸다
        expect((seen.ctx as { external?: unknown }).external).toBeUndefined()
    })
})

describe('FK-X15 Redis 장애 = 기존 gate 정책(통과, 기록 없음)', () => {
    it('admit 이 null(장애·시간초과) → 통과, 문맥 없음, 막힘 이벤트 없음', async () => {
        mockMetering.admit.mockResolvedValue(null)
        const { app, seen } = build()
        expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })

    it('admit 이 throw 해도 통과', async () => {
        mockMetering.admit.mockRejectedValue(new Error('boom'))
        const { app, seen } = build()
        expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(200)
        expect(seen.ctx).toBeUndefined()
        expect(mockMetering.incrCounter).toHaveBeenCalledWith('gate_error')
    })

    it('알 수 없는 응답 코드·잘못된 cap 은 문맥 없이 통과', async () => {
        const { app, seen } = build()
        mockMetering.admit.mockResolvedValue({ code: 'ADMITTED', cap: 'short' })
        await call(app, N8N_STG, { 'x-vora-user': USER })
        expect(seen.ctx).toBeUndefined()
    })
})

describe('FK-X16 별도 동시 처리 상한', () => {
    it('상한을 넘으면 429 로 거절(admit 없음), 끝난 뒤에는 다시 받는다', async () => {
        setEnv({ METERING_EXTERNAL_MAX_CONCURRENT: '2' })
        const release: Array<() => void> = []
        const { app } = build((_req, res) => {
            release.push(() => res.json({ ok: true }))
        })
        const first = call(app, N8N_STG, { 'x-vora-user': USER }).then((r) => r)
        const second = call(app, N8N_STG, { 'x-vora-user': USER }).then((r) => r)
        await waitFor(() => release.length >= 2)
        const third = await call(app, N8N_STG, { 'x-vora-user': USER })
        expect(third.status).toBe(429)
        expect(third.body.code).toBe('EXTERNAL_CONCURRENCY_EXCEEDED')
        expect(mockMetering.admit).toHaveBeenCalledTimes(2)
        release.forEach((r) => r())
        await Promise.all([first, second])
        await new Promise((resolve) => setTimeout(resolve, 30)) // 서버 쪽 close 이벤트가 클라이언트 응답보다 조금 늦다
        const fourth = call(app, N8N_STG, { 'x-vora-user': USER }).then((r) => r)
        await waitFor(() => release.length >= 3)
        release[2]()
        expect((await fourth).status).toBe(200)
    })

    it('400·403 으로 끝난 요청도 자리를 돌려준다(누수 없음)', async () => {
        setEnv({ METERING_EXTERNAL_MAX_CONCURRENT: '1' })
        const { app } = build()
        for (let i = 0; i < 5; i++) expect((await call(app, N8N_STG, {})).status).toBe(400)
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        for (let i = 0; i < 5; i++) expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(403)
        mockMetering.admit.mockResolvedValue({ code: 'ADMITTED', cap: CAP })
        expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(200)
    })
})

describe('FK-X17 VORA 경로 무회귀 (스위치 켠 상태에서도)', () => {
    it('x-vora-meter + VORA key: 기존대로 vora 스텝·client vora 로 admit', async () => {
        const h = JSON.stringify({
            v: 1,
            u: 'user-1',
            s: 'chat:abc',
            a: 'att-1',
            d: '2026-12-14',
            f: 'CHAT',
            p: 'USER',
            fx: '1400.5',
            m: 100,
            r: 0,
            k: NS
        })
        const { app, seen } = build()
        expect((await call(app, VORA_KEY, { 'x-vora-meter': h })).status).toBe(200)
        expect(mockMetering.admit.mock.calls[0][0]).toMatchObject({
            ns: NS,
            step: 'chat:abc',
            user: 'user-1',
            client: 'vora',
            mode: 'CHG',
            feature: 'CHAT'
        })
        expect((seen.ctx as { external?: unknown }).external).toBeUndefined()
    })

    it('VORA 경로 BLOCKED(GATE) → 기존 403 이고 막힘 이벤트는 만들지 않는다', async () => {
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        const h = JSON.stringify({
            v: 1,
            u: 'user-1',
            s: 'chat:abc',
            a: 'att-1',
            d: '2026-12-14',
            f: 'CHAT',
            p: 'USER',
            fx: '1400.5',
            m: 100,
            r: 0,
            k: NS
        })
        const { app } = build()
        const res = await call(app, VORA_KEY, { 'x-vora-meter': h })
        expect(res.status).toBe(403)
        expect(mockMetering.pushExternalEvent).not.toHaveBeenCalled()
    })
})

describe('FK-X18 key 평문 로그 금지', () => {
    it('어떤 경로에서도 console 에 key·해시·질문이 나오지 않는다', async () => {
        const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) =>
            jest.spyOn(console, m).mockImplementation(() => undefined)
        )
        const { app } = build()
        await call(app, N8N_STG, { 'x-vora-user': USER })
        await call(app, N8N_STG, {})
        mockMetering.admit.mockResolvedValue({ code: 'BLOCKED', cap: '' })
        await call(app, N8N_STG, { 'x-vora-user': USER, 'x-vora-title': 'T' })
        const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls))
        for (const secret of [N8N_STG, sha(N8N_STG), 'SECRET-QUESTION']) expect(logged).not.toContain(secret)
        spies.forEach((s) => s.mockRestore())
    })
})

describe('FK-X19 이미 끊긴 요청은 슬롯을 잡지 않는다', () => {
    it('close 가 이미 지나간 res 로 상한 횟수 넘게 들어와도 슬롯이 새지 않는다', async () => {
        setEnv({ METERING_EXTERNAL_MAX_CONCURRENT: '2' })
        const entry = mockMetering.matchExternalCaller(N8N_STG)
        const next = jest.fn()
        for (let i = 0; i < 5; i++) {
            const res = {
                destroyed: true,
                socket: { destroyed: true },
                writableEnded: false,
                once: jest.fn(),
                status: jest.fn(),
                json: jest.fn()
            }
            await handleExternal({ params: { id: 'flow-1' }, headers: { 'x-vora-user': USER } } as any, res as any, next, entry)
            expect(res.once).not.toHaveBeenCalled()
        }
        expect(next).not.toHaveBeenCalled()
        const { app } = build()
        expect((await call(app, N8N_STG, { 'x-vora-user': USER })).status).toBe(200)
    })
})
