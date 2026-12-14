import { readFileSync } from 'fs'
import path from 'path'
import Redis from 'ioredis'
import contract from './__fixtures__/meter-contract.v1.json'
import { admit, closeRedis, lookupChild, recordCall, resetCounters } from './redis'
import { kstHourKey, meterKeys } from './keys'

// 로컬 Redis 가 필요하다: METERING_TEST_REDIS_URL=redis://localhost:6379 (없으면 건너뜀, 원격 주소는 즉시 throw)
const TEST_URL = process.env.METERING_TEST_REDIS_URL
if (TEST_URL && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(TEST_URL).hostname)) {
    throw new Error(`METERING_TEST_REDIS_URL must be local, got ${new URL(TEST_URL).hostname}`)
}
const suite = TEST_URL ? describe : describe.skip
// 운영 ns(m:stg / m:prd)를 그대로 쓰므로 이 파일 전용 DB 번호로 다른 테스트·로컬 데이터와 나눈다.
const DB_URL = TEST_URL ? Object.assign(new URL(TEST_URL), { pathname: '/11' }).toString() : undefined
const OWNER_KEY = 'flowise-metering-test:owner'
const OWNER = 'lua'
const urlEnv = (ns: string) => (ns === 'm:stg' ? 'METERING_REDIS_URL_STG' : 'METERING_REDIS_URL_PRD')

const HASH = `sha256:${'a'.repeat(64)}`
const GOLDEN = JSON.parse(readFileSync(path.join(__dirname, '__fixtures__', 'flowise-hold.golden.json'), 'utf8'))

suite('metering Lua against a real Redis', () => {
    const ns = 'm:stg'
    const otherNs = 'm:prd'
    const keys = meterKeys(ns)
    const DATE = '2026-12-14'
    let redis: Redis
    // 소유를 확인한 뒤에만 키를 지운다(beforeAll 이 멈춰도 afterAll 은 돈다).
    let mayClean = false
    let n = 0
    const step = () => `chat:t${++n}`

    const base = (s: string, over: Record<string, unknown> = {}) => ({
        ns,
        step: s,
        user: 'u-1',
        date: DATE,
        client: 'vora' as const,
        metered: true,
        mode: 'CHG' as const,
        fx: '1380.5',
        mult: 1000,
        feature: 'CHAT',
        retry: true,
        ...over
    })
    const seedBal = (user: string, fields: Record<string, string | number> = { r: 1000, g: 3, lim: 5000 }) =>
        redis.hset(keys.bal(user, DATE), fields)
    const callOf = (s: string, over: Record<string, unknown> = {}) => ({
        ns,
        step: s,
        attempt: 'a1.n1',
        callId: `call-${++n}`,
        costNano: '100',
        status: 'OK' as const,
        model: 'm/x',
        tokens: '1,2',
        ts: Date.now(),
        ...over
    })
    const metricsOf = (ts = Date.now()) => redis.hgetall(keys.metrics(kstHourKey(new Date(ts))))

    beforeAll(async () => {
        Object.assign(process.env, {
            ENABLE_METERING: 'true',
            METERING_STAGE: 'HOLD',
            [urlEnv(ns)]: DB_URL,
            [urlEnv(otherNs)]: DB_URL,
            METERING_VORA_KEY_HASH_STG: HASH,
            METERING_VORA_KEY_HASH_PRD: HASH
        })
        redis = new Redis(DB_URL as string)
        // 이 DB 를 이 테스트가 쓰는 것으로 표시해 둔다. 표시 없이 키가 있으면 다른 데이터로 보고 지우지 않고 멈춘다.
        const owned = (await redis.get(OWNER_KEY)) === OWNER
        if (!owned && (await redis.dbsize()) > 0) throw new Error(`metering test DB ${DB_URL} is not empty and not owned by this suite`)
        await redis.set(OWNER_KEY, OWNER)
        mayClean = true
        // 앞선 실행이 남긴 키를 지운다(고정 ns 라서).
        for (const prefix of [ns, otherNs]) {
            const found = await redis.keys(`${prefix}:*`)
            if (found.length) await redis.del(...found)
        }
    })
    beforeEach(() => resetCounters())
    afterAll(async () => {
        if (mayClean) {
            for (const prefix of [ns, otherNs]) {
                const found = await redis.keys(`${prefix}:*`)
                if (found.length) await redis.del(...found)
            }
        }
        closeRedis()
        redis.disconnect()
        for (const k of [
            'ENABLE_METERING',
            'METERING_STAGE',
            urlEnv(ns),
            urlEnv(otherNs),
            'METERING_VORA_KEY_HASH_STG',
            'METERING_VORA_KEY_HASH_PRD'
        ])
            delete process.env[k]
    })

    it('FK-I01: admit ADMITTED creates the 10-field hold with TTL 86400 and a holds score', async () => {
        const s = step()
        await seedBal('u-1')
        const before = Date.now()
        const res = await admit(base(s))
        expect(res).toEqual({ code: 'ADMITTED', cap: expect.stringMatching(/^[0-9a-f]{32}$/) })
        const hold = await redis.hgetall(keys.hold(s))
        expect(hold).toEqual({
            u: 'u-1',
            d: DATE,
            g: '3',
            cl: 'vora',
            f: 'CHAT',
            mode: 'CHG',
            fx: '1380.5',
            m: '1000',
            cap: res?.cap,
            nokey: '0'
        })
        expect(Object.keys(hold).sort()).toEqual([...contract.fields.hold].sort())
        const ttl = await redis.ttl(keys.hold(s))
        expect(ttl).toBeGreaterThanOrEqual(86398)
        expect(ttl).toBeLessThanOrEqual(86400)
        const score = Number(await redis.zscore(keys.holds(), s))
        expect(score).toBeGreaterThanOrEqual(before + 86400000 - 2000)
        expect(score).toBeLessThanOrEqual(Date.now() + 86400000 + 2000)
    })

    it('FK-I01: the same step again is PASS with the same cap (idempotent, one hold)', async () => {
        const s = step()
        await seedBal('u-1')
        const first = await admit(base(s))
        const second = await admit(base(s, { retry: false }))
        expect(second).toEqual({ code: 'PASS', cap: first?.cap })
        expect(await redis.zcard(keys.holds())).toBeGreaterThanOrEqual(1)
        expect(await redis.zrank(keys.holds(), s)).not.toBeNull()
    })

    it('FK-I02: no balance key → NOKEY with g=0 and nokey=1', async () => {
        const s = step()
        const res = await admit(base(s, { user: 'u-nokey' }))
        expect(res?.code).toBe('NOKEY')
        expect(res?.cap).toMatch(/^[0-9a-f]{32}$/)
        const hold = await redis.hgetall(keys.hold(s))
        expect(hold).toMatchObject({ g: '0', nokey: '1', u: 'u-nokey' })
    })

    it('FK-I03: r<=0 → HOLD stage (retry=1) still creates a hold, GATE stage (retry=0) is BLOCKED without a hold', async () => {
        await seedBal('u-zero', { r: 0, g: 7, lim: 5000 })
        const hold = step()
        expect(await admit(base(hold, { user: 'u-zero', retry: true }))).toMatchObject({ code: 'ADMITTED' })
        expect(await redis.hget(keys.hold(hold), 'g')).toBe('7')

        const gate = step()
        expect(await admit(base(gate, { user: 'u-zero', retry: false }))).toEqual({ code: 'BLOCKED', cap: '' })
        expect(await redis.exists(keys.hold(gate))).toBe(0)
        expect(await redis.zscore(keys.holds(), gate)).toBeNull()
    })

    it('FK-I03b: SYS with r<=0 and retry=0 is never BLOCKED at the Lua level (defense in depth); CHG still is', async () => {
        await seedBal('u-sys-zero', { r: 0, g: 5, lim: 5000 })
        const sys = step()
        expect(await admit(base(sys, { user: 'u-sys-zero', mode: 'SYS', retry: false }))).toMatchObject({ code: 'ADMITTED' })
        expect(await redis.hget(keys.hold(sys), 'mode')).toBe('SYS')
        expect(await redis.zscore(keys.holds(), sys)).toBeNull()
        const chg = step()
        expect(await admit(base(chg, { user: 'u-sys-zero', mode: 'CHG', retry: false }))).toEqual({ code: 'BLOCKED', cap: '' })
    })

    it('FK-I03: metered=0 with a balance → PASS without cap and without a hold', async () => {
        const s = step()
        await seedBal('u-1')
        expect(await admit(base(s, { metered: false }))).toEqual({ code: 'PASS', cap: '' })
        expect(await redis.exists(keys.hold(s))).toBe(0)
    })

    it('FK-I04: call accumulates, dedups by callId, and n:{a} follows the last nonce', async () => {
        const s = step()
        await seedBal('u-1')
        await admit(base(s))
        expect(await recordCall(callOf(s, { callId: 'c1', costNano: '100' }))).toMatchObject({ code: 'OK' })
        expect(await recordCall(callOf(s, { callId: 'c2', costNano: '250' }))).toMatchObject({ code: 'OK' })
        expect(await recordCall(callOf(s, { callId: 'c1', costNano: '100' }))).toMatchObject({ code: 'DUP' })
        let hold = await redis.hgetall(keys.hold(s))
        expect(hold['c:a1.n1']).toBe('350')
        expect(hold['n:a1']).toBe('n1')
        expect(hold['k:c1']).toBe('1')
        expect((await metricsOf()).dup).toBe('1')

        expect(await recordCall(callOf(s, { callId: 'c3', attempt: 'a1.n2', costNano: '100' }))).toMatchObject({ code: 'OK' })
        hold = await redis.hgetall(keys.hold(s))
        expect(hold['c:a1.n2']).toBe('100')
        expect(hold['c:a1.n1']).toBe('350')
        expect(hold['n:a1']).toBe('n2')
        // settle(meter-lua.ts:249-257) 는 n:{a} 가 가리키는 마지막 nonce 몫만 센다
        expect(Number(hold[`c:a1.${hold['n:a1']}`])).toBe(100)
    })

    it('FK-I04: event JSON v1 is pushed to buf:call', async () => {
        const s = step()
        await seedBal('u-1')
        await admit(base(s))
        const ts = Date.now()
        await recordCall(callOf(s, { callId: 'ev1', costNano: '19992', tokens: '10,20', model: 'openai/gpt-x', ts }))
        const events = (await redis.lrange(keys.bufCall(), 0, -1)).map((e) => JSON.parse(e)).filter((e) => e.call === 'ev1')
        expect(events).toEqual([
            {
                v: 1,
                step: s,
                a: 'a1',
                n: 'n1',
                call: 'ev1',
                cost: 19992,
                st: 'OK',
                model: 'openai/gpt-x',
                ti: 10,
                to: 20,
                ts,
                u: 'u-1',
                d: DATE,
                cl: 'vora',
                f: 'CHAT',
                mode: 'CHG',
                orphan: 0
            }
        ])
    })

    it('FK-I05: SYS hold has TTL 7200, no holds entry, no c:/k:/n: fields, but still emits an event', async () => {
        const s = step()
        await seedBal('u-1')
        expect(await admit(base(s, { mode: 'SYS' }))).toMatchObject({ code: 'ADMITTED' })
        const ttl = await redis.ttl(keys.hold(s))
        expect(ttl).toBeGreaterThanOrEqual(7198)
        expect(ttl).toBeLessThanOrEqual(7200)
        expect(await redis.zscore(keys.holds(), s)).toBeNull()
        expect(await recordCall(callOf(s, { callId: 'sys1', costNano: '500' }))).toMatchObject({ code: 'OK' })
        expect(await recordCall(callOf(s, { callId: 'sys1', costNano: '500' }))).toMatchObject({ code: 'OK' })
        const fields = Object.keys(await redis.hgetall(keys.hold(s)))
        expect(fields.filter((f) => /^[ckn]:/.test(f))).toEqual([])
        const events = (await redis.lrange(keys.bufCall(), 0, -1)).map((e) => JSON.parse(e)).filter((e) => e.step === s)
        expect(events).toHaveLength(2)
        expect(events[0]).toMatchObject({ mode: 'SYS', cost: 500, orphan: 0 })
    })

    it('FK-I06: a child call with the parent nonce adds to the same c: field and leaves n: untouched', async () => {
        const s = step()
        await seedBal('u-1')
        await admit(base(s))
        await recordCall(callOf(s, { callId: 'p1', costNano: '100' }))
        await recordCall(callOf(s, { callId: 'child1', costNano: '50' }))
        const hold = await redis.hgetall(keys.hold(s))
        expect(hold['c:a1.n1']).toBe('150')
        expect(hold['n:a1']).toBe('n1')
        expect(Object.keys(hold).filter((f) => f.startsWith('n:'))).toEqual(['n:a1'])
    })

    it('FK-I06: lookupChild returns the parent context only when cap matches', async () => {
        const s = step()
        await seedBal('u-1')
        const res = await admit(base(s))
        const cap = res?.cap as string
        expect(await lookupChild(ns, s, cap)).toEqual({
            v: 1,
            client: 'vora',
            step: s,
            user: 'u-1',
            date: DATE,
            feature: 'CHAT',
            mode: 'CHG',
            cap,
            child: true,
            ns
        })
        expect(await lookupChild(ns, s, 'f'.repeat(32))).toBeNull()
        expect(await lookupChild(ns, s, 'short')).toBeNull()
        expect(await lookupChild(ns, 'chat:missing', cap)).toBeNull()
        expect(await lookupChild(otherNs, s, cap)).toBeNull()
    })

    it('FK-I07: ORPHAN (no hold) counts the metric and pushes an orphan event with null context', async () => {
        const s = step()
        const res = await recordCall(callOf(s, { callId: 'orph1' }))
        expect(res?.code).toBe('ORPHAN')
        expect(res?.len).toBeGreaterThan(0)
        expect(Number((await metricsOf()).orphan)).toBeGreaterThanOrEqual(1)
        const ev = (await redis.lrange(keys.bufCall(), 0, -1)).map((e) => JSON.parse(e)).find((e) => e.call === 'orph1')
        expect(ev).toMatchObject({ orphan: 1, u: null, d: null, cl: null, f: null, mode: null, step: s, a: 'a1', n: 'n1' })
        expect(await redis.exists(keys.hold(s))).toBe(0)
    })

    it('FK-I07: blank cost counts nocost, accumulates 0 and emits cost=null; metrics key has a 3-day TTL', async () => {
        const s = step()
        await seedBal('u-1')
        await admit(base(s))
        const before = Number((await metricsOf()).nocost ?? 0)
        expect(await recordCall(callOf(s, { callId: 'nc1', costNano: '', status: 'ERROR', tokens: '' }))).toMatchObject({ code: 'OK' })
        expect(Number((await metricsOf()).nocost)).toBe(before + 1)
        expect(await redis.hget(keys.hold(s), 'c:a1.n1')).toBe('0')
        const ev = (await redis.lrange(keys.bufCall(), 0, -1)).map((e) => JSON.parse(e)).find((e) => e.call === 'nc1')
        expect(ev).toMatchObject({ cost: null, st: 'ERROR', ti: null, to: null })
        const ttl = await redis.ttl(keys.metrics(kstHourKey(new Date())))
        expect(ttl).toBeGreaterThan(259200 - 10)
        expect(ttl).toBeLessThanOrEqual(259200)
    })

    it('FK-I07: buf:call is capped at 300000 — beyond that the event is dropped and buf_drop is counted', async () => {
        const s = step()
        await seedBal('u-1')
        await admit(base(s))
        const list = keys.bufCall()
        await redis.del(list)
        for (let i = 0; i < 300; i++) await redis.rpush(list, ...Array.from({ length: 1000 }, () => '{}'))
        expect(await redis.llen(list)).toBe(300000)
        const dropBefore = Number((await metricsOf()).buf_drop ?? 0)
        const res = await recordCall(callOf(s, { callId: 'drop1', costNano: '10' }))
        expect(res).toEqual({ code: 'OK', len: 300000 })
        expect(await redis.llen(list)).toBe(300000)
        expect(Number((await metricsOf()).buf_drop)).toBe(dropBefore + 1)
        // 누적은 이벤트가 버려져도 계속된다
        expect(await redis.hget(keys.hold(s), 'c:a1.n1')).toBe('10')
        await redis.del(list)
    })

    it('ns isolation: the same step under two ns never shares a key, and no unprefixed m: key is written', async () => {
        const s = step()
        await seedBal('u-1')
        await redis.hset(meterKeys(otherNs).bal('u-1', DATE), { r: 1000, g: 9, lim: 5000 })
        const a = await admit(base(s))
        const b = await admit({ ...base(s), ns: otherNs })
        expect(a?.code).toBe('ADMITTED')
        expect(b?.code).toBe('ADMITTED')
        expect(a?.cap).not.toBe(b?.cap)
        expect(await redis.hget(keys.hold(s), 'g')).toBe('3')
        expect(await redis.hget(meterKeys(otherNs).hold(s), 'g')).toBe('9')
        await recordCall(callOf(s, { callId: 'iso1', costNano: '7' }))
        expect(await redis.hget(keys.hold(s), 'c:a1.n1')).toBe('7')
        expect(await redis.hget(meterKeys(otherNs).hold(s), 'c:a1.n1')).toBeNull()
        expect(await redis.exists(`m:hold:${s}`)).toBe(0)
        expect(await redis.zscore('m:holds', s)).toBeNull()
        expect(await redis.zscore(meterKeys(otherNs).holds(), s)).not.toBeNull()
    })

    describe('FK-I10: golden hold passes VORA settle validation', () => {
        // meter-lua.ts:225-232, 249-257 의 검증 조건을 그대로 옮긴 것. VORA 쪽 실제 settle 은 FK-X01 이 같은 golden 으로 실행한다.
        const parseFxMicro = (str?: string) => {
            const m = str === undefined ? null : /^(\d+)\.?(\d*)$/.exec(str)
            if (!m || m[1].length > 10 || m[2].length > 6) return null
            return Number(m[1]) * 1000000 + Number((m[2] + '000000').slice(0, 6))
        }
        const parseUint = (str?: string) => (str === undefined || str.length > 16 || !/^\d+$/.test(str) ? null : Number(str))
        const validate = (h: Record<string, string>, u: string, d: string) => {
            if (h.u !== u || h.d !== d) return 'REJECTED'
            const fx = parseFxMicro(h.fx)
            const m = parseUint(h.m)
            const g = Number(h.g)
            if (fx === null || fx <= 0 || m === null || m <= 0 || m > 999999999999999 || Number.isNaN(g) || g < 0) return 'BADHOLD'
            if (!h.f || !['vora', 'vivi', 'docs'].includes(h.cl)) return 'BADHOLD'
            return 'OK'
        }

        it('the stored golden equals what Flowise writes for the golden scenario', async () => {
            const s = step()
            await seedBal(GOLDEN.scenario.user, { r: 1000, g: GOLDEN.scenario.balG, lim: 5000 })
            const res = await admit(base(s, { user: GOLDEN.scenario.user, cap: GOLDEN.scenario.cap, fx: GOLDEN.scenario.fx }))
            expect(res).toEqual({ code: 'ADMITTED', cap: GOLDEN.scenario.cap })
            for (const c of GOLDEN.scenario.calls)
                await recordCall(callOf(s, { callId: c.callId, attempt: c.attempt, costNano: c.costNano }))
            expect(await redis.hgetall(keys.hold(s))).toEqual(GOLDEN.hold)
        })

        it('golden hold is not BADHOLD and the last-nonce attempt cost equals the sum', () => {
            expect(validate(GOLDEN.hold, GOLDEN.scenario.user, GOLDEN.scenario.date)).toBe('OK')
            const h = GOLDEN.hold as Record<string, string>
            const nonce = h[`n:${GOLDEN.expected.attempt}`]
            expect(nonce).toBeDefined()
            expect(parseUint(h[`c:${GOLDEN.expected.attempt}.${nonce}`])).toBe(GOLDEN.expected.attemptCostNano)
        })

        it('validation port rejects a hold missing g (why the NOKEY path must write g=0)', () => {
            const { g: _g, ...rest } = GOLDEN.hold as Record<string, string>
            expect(validate(rest, GOLDEN.scenario.user, GOLDEN.scenario.date)).toBe('BADHOLD')
        })
    })
})
