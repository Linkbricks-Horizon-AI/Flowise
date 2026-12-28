// 외부 호출자(스텝 `ext:`) 전용 연결과 이벤트 push 확인. ioredis 는 가짜로 대체한다.
interface Cmd {
    conn: number
    name: string
    args: unknown[]
}
const ctor: { url: string }[] = []
const cmds: Cmd[] = []
let hangExternal = false
let pushReply: unknown = 1

jest.mock('ioredis', () => {
    let seq = 0
    class FakeRedis {
        status = 'wait'
        private readonly id = seq++
        constructor(readonly url: string) {
            ctor.push({ url })
        }
        on() {
            return this
        }
        connect() {
            this.status = 'ready'
            return Promise.resolve()
        }
        disconnect() {
            this.status = 'end'
        }
        defineCommand(name: string) {
            ;(this as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
                cmds.push({ conn: this.id, name, args })
                const isExternal = String(args[0]).includes(':ext:') || name === 'meterPush'
                if (hangExternal && isExternal) return new Promise(() => undefined)
                if (name === 'meterPush') return Promise.resolve(pushReply)
                return Promise.resolve(name === 'meterCall' ? ['OK', 1] : ['ADMITTED', 'c'.repeat(32)])
            }
        }
    }
    return { __esModule: true, default: FakeRedis }
})

import { admit, closeRedis, getCounters, pushExternalEvent, recordCall, resetCounters } from './redis'

const ENV = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://dev-kv:6379',
    METERING_REDIS_URL_PRD: 'redis://prod-kv:6379',
    METERING_VORA_KEY_HASH_STG: 'a'.repeat(64),
    METERING_VORA_KEY_HASH_PRD: 'b'.repeat(64)
}
const admitArgs = (step: string) => ({
    ns: 'm:stg',
    step,
    user: 'u-1',
    date: '2026-12-28',
    client: 'vora' as const,
    metered: true,
    mode: 'CHG' as const,
    fx: '1',
    mult: 1000,
    feature: 'AUTOMATION',
    retry: false
})

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    Object.assign(process.env, ENV)
    ctor.length = 0
    cmds.length = 0
    hangExternal = false
    pushReply = 1
    resetCounters()
    closeRedis()
})
afterAll(() => {
    for (const k of Object.keys(ENV)) delete process.env[k]
    closeRedis()
})

describe('FK-X03 external caller Redis isolation', () => {
    it('an ext: step uses its own connection to the same Redis; VORA steps keep the original one', async () => {
        await admit(admitArgs('chat:s1'))
        await admit(admitArgs('ext:n8n:1'))
        await admit(admitArgs('chat:s2'))
        await recordCall({
            ns: 'm:stg',
            step: 'ext:n8n:1',
            attempt: 'a.n',
            callId: 'c',
            costNano: '1',
            status: 'OK',
            model: 'm',
            tokens: '',
            ts: Date.now()
        })
        expect(ctor.map((c) => c.url)).toEqual(['redis://dev-kv:6379', 'redis://dev-kv:6379'])
        const [vora1, ext1, vora2, extCall] = cmds
        expect(vora1.conn).toBe(vora2.conn)
        expect(ext1.conn).toBe(extCall.conn)
        expect(ext1.conn).not.toBe(vora1.conn)
    })

    it('a hung external connection saturates/cools down only itself — VORA admit still works', async () => {
        hangExternal = true
        expect(await admit(admitArgs('ext:n8n:1'))).toBeNull()
        // 외부 연결은 쿨다운에 들어갔다: 두 번째 외부 호출은 Redis 에 가지 않는다.
        const before = cmds.length
        expect(await admit(admitArgs('ext:n8n:2'))).toBeNull()
        expect(cmds.length).toBe(before)
        expect(getCounters().cooldown_skip).toBe(1)
        // VORA 경로는 영향 없음
        expect(await admit(admitArgs('chat:s1'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
    })
})

describe('FK-X04 pushExternalEvent', () => {
    it('RPUSHes JSON to {ns}:buf:end / buf:block through the external connection, with a length cap', async () => {
        expect(await pushExternalEvent('m:stg', 'end', { v: 1, step: 'ext:n8n:1' })).toBe(true)
        expect(await pushExternalEvent('m:stg', 'block', { v: 1, u: 'x' })).toBe(true)
        expect(cmds.map((c) => [c.name, c.args[0]])).toEqual([
            ['meterPush', 'm:stg:buf:end'],
            ['meterPush', 'm:stg:buf:block']
        ])
        expect(JSON.parse(cmds[0].args[1] as string)).toEqual({ v: 1, step: 'ext:n8n:1' })
        expect(Number(cmds[0].args[2])).toBeGreaterThan(300000)
    })

    it('a full list returns false and is counted; garbage reply returns false', async () => {
        pushReply = -1
        expect(await pushExternalEvent('m:stg', 'end', {})).toBe(false)
        expect(getCounters().ext_end_full).toBe(1)
        pushReply = 'weird'
        expect(await pushExternalEvent('m:stg', 'block', {})).toBe(false)
    })

    it('hung Redis: false within the deadline, never throws', async () => {
        hangExternal = true
        await expect(pushExternalEvent('m:stg', 'end', {})).resolves.toBe(false)
    })

    it('invalid ns / disabled metering never reach Redis', async () => {
        expect(await pushExternalEvent('m:STG', 'end', {})).toBe(false)
        delete process.env.ENABLE_METERING
        expect(await pushExternalEvent('m:stg', 'end', {})).toBe(false)
        expect(ctor).toHaveLength(0)
    })

    it('each environment pushes to its own Redis', async () => {
        await pushExternalEvent('m:prd', 'end', {})
        expect(ctor.map((c) => c.url)).toEqual(['redis://prod-kv:6379'])
        expect(cmds[0].args[0]).toBe('m:prd:buf:end')
    })
})
