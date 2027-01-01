import Redis from 'ioredis'
import { admit, closeRedis, pushExternalEvent, recordCall, resetCounters } from './redis'
import { buildEndEvent } from './external'
import { meterKeys } from './keys'
import contract from './__fixtures__/meter-contract.v1.json'

// 로컬 Redis 가 필요하다: METERING_TEST_REDIS_URL=redis://localhost:6379 (없으면 건너뜀, 원격 주소는 즉시 throw)
const TEST_URL = process.env.METERING_TEST_REDIS_URL
if (TEST_URL && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(TEST_URL).hostname)) {
    throw new Error(`METERING_TEST_REDIS_URL must be local, got ${new URL(TEST_URL).hostname}`)
}
const suite = TEST_URL ? describe : describe.skip
const DB_URL = TEST_URL ? Object.assign(new URL(TEST_URL), { pathname: '/12' }).toString() : undefined
const OWNER_KEY = 'flowise-metering-test:owner'
const OWNER = 'external'

suite('external caller flow against a real Redis (FK-XI)', () => {
    const ns = 'm:stg'
    const keys = meterKeys(ns)
    const DATE = '2026-12-28'
    const USER = '7b0e6a52-1f6b-4d8e-9d52-1d5a0a1b2c3d'
    let redis: Redis
    let mayClean = false
    let n = 0
    const stepId = () => `ext:n8n:t${++n}`
    const args = (step: string, over: Record<string, unknown> = {}) => ({
        ns,
        step,
        user: USER,
        date: DATE,
        client: 'vora' as const,
        metered: true,
        mode: 'CHG' as const,
        fx: '1',
        mult: 1000,
        feature: 'AUTOMATION',
        retry: false,
        ...over
    })
    const clean = async () => {
        const found = await redis.keys(`${ns}:*`)
        if (found.length) await redis.del(...found)
    }

    beforeAll(async () => {
        Object.assign(process.env, {
            ENABLE_METERING: 'true',
            METERING_STAGE: 'GATE',
            METERING_REDIS_URL_STG: DB_URL,
            METERING_VORA_KEY_HASH_STG: 'a'.repeat(64)
        })
        redis = new Redis(DB_URL as string)
        const owned = (await redis.get(OWNER_KEY)) === OWNER
        if (!owned && (await redis.dbsize()) > 0) throw new Error(`metering test DB ${DB_URL} is not empty and not owned by this suite`)
        await redis.set(OWNER_KEY, OWNER)
        mayClean = true
        await clean()
    })
    beforeEach(() => resetCounters())
    afterAll(async () => {
        if (mayClean) await clean()
        closeRedis()
        redis.disconnect()
        for (const k of ['ENABLE_METERING', 'METERING_STAGE', 'METERING_REDIS_URL_STG', 'METERING_VORA_KEY_HASH_STG']) delete process.env[k]
    })

    it('FK-XI01: 0% + CHG → BLOCKED(hold 없음), 차감 끔(SYS, retry) → 막지 않고 SYS hold 를 만든다', async () => {
        await redis.hset(keys.bal(USER, DATE), { r: 0, g: 3, lim: 5000 })
        const blocked = stepId()
        expect(await admit(args(blocked))).toEqual({ code: 'BLOCKED', cap: '' })
        expect(await redis.exists(keys.hold(blocked))).toBe(0)

        const sys = stepId()
        const res = await admit(args(sys, { mode: 'SYS', retry: true }))
        expect(res?.code).toBe('ADMITTED')
        expect(await redis.hmget(keys.hold(sys), 'cl', 'f', 'mode', 'm', 'fx', 'u', 'd')).toEqual([
            'vora',
            'AUTOMATION',
            'SYS',
            '1000',
            '1',
            USER,
            DATE
        ])
        expect(await redis.ttl(keys.hold(sys))).toBeLessThanOrEqual(7200)
    })

    it('FK-XI02: 남은 사용량이 있으면 CHG hold(TTL 24h, holds 등록)가 만들어지고 외부 연결로 원가가 쌓인다', async () => {
        await redis.hset(keys.bal(USER, DATE), { r: 500, g: 3, lim: 5000 })
        const step = stepId()
        const res = await admit(args(step))
        expect(res?.code).toBe('ADMITTED')
        expect(await redis.ttl(keys.hold(step))).toBeGreaterThan(86000)
        expect(await redis.zscore(keys.holds(), step)).not.toBeNull()
        const call = await recordCall({
            ns,
            step,
            attempt: 'x1.abcdef012345',
            callId: 'c1',
            costNano: '700',
            status: 'OK',
            model: 'm',
            tokens: '',
            ts: Date.now()
        })
        expect(call?.code).toBe('OK')
        expect(await redis.hget(keys.hold(step), 'c:x1.abcdef012345')).toBe('700')
    })

    it('K-1: Flowise 가 실제로 남기는 hold 가 계약 샘플과 같다(원가 20,000 · 시도 n:x1 = nonce)', async () => {
        const { hold } = contract.externalEvents.samples
        const step = stepId()
        await redis.hset(keys.bal(hold.u, hold.d), { r: 500, g: 0, lim: 5000 })
        const res = await admit(args(step, { user: hold.u, date: hold.d, cap: hold.cap }))
        expect(res?.code).toBe('ADMITTED')
        await recordCall({
            ns,
            step,
            attempt: 'x1.abcdef012345',
            callId: 'call-1',
            costNano: '20000',
            status: 'OK',
            model: 'm',
            tokens: '',
            ts: Date.now()
        })
        expect(await redis.hgetall(keys.hold(step))).toEqual(hold)
    })

    it('FK-XI03: 잔량 키가 없으면(NOKEY) 통과 + nokey hold', async () => {
        const step = stepId()
        const res = await admit(args(step, { user: '11111111-2222-3333-4444-555555555555' }))
        expect(res?.code).toBe('NOKEY')
        expect(await redis.hget(keys.hold(step), 'nokey')).toBe('1')
    })

    it('FK-XI04: pushExternalEvent 는 목록 끝에 JSON 을 넣고, 같은 순서로 읽힌다', async () => {
        const e1 = buildEndEvent({
            step: 'ext:n8n:a',
            attempt: 'x1.n',
            d: DATE,
            u: USER,
            caller: 'n8n',
            chatflowId: 'f',
            status: 'OK',
            tools: ['gmail'],
            ts: 1
        })
        const e2 = { ...e1, step: 'ext:n8n:b', status: 'STOPPED' as const }
        expect(await pushExternalEvent(ns, 'end', e1)).toBe(true)
        expect(await pushExternalEvent(ns, 'end', e2)).toBe(true)
        expect(await pushExternalEvent(ns, 'block', { v: 1, u: USER, caller: 'n8n', chatflowId: 'f', ts: 2 })).toBe(true)
        expect((await redis.lrange(keys.bufEnd(), 0, -1)).map((s) => JSON.parse(s))).toEqual([e1, e2])
        expect(await redis.llen(keys.bufBlock())).toBe(1)
    })
})
