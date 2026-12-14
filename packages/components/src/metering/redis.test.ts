interface MockCommand {
    name: string
    args: unknown[]
}
const mockCtor: { url: string; opts: Record<string, unknown> }[] = []
const mockCommands: MockCommand[] = []
let mockHang = false
// 이 주소의 연결만 응답하지 않는다(환경별 장애 격리 확인용).
const mockHangUrls = new Set<string>()
const mockDisconnected: string[] = []
// 이 주소의 연결은 준비되지 않은 채 멈춘다.
const mockSlowConnectUrls = new Set<string>()
let mockReply: unknown = undefined
let mockHmget: unknown[] = ['k'.repeat(32), 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vora']
const mockHandlers: Record<string, ((...a: unknown[]) => void)[]> = {}

jest.mock('ioredis', () => {
    class FakeRedis {
        status = 'wait'
        private readonly url: string
        constructor(url: string, opts: Record<string, unknown>) {
            this.url = url
            mockCtor.push({ url, opts })
        }
        on(event: string, cb: (...a: unknown[]) => void) {
            ;(mockHandlers[event] ??= []).push(cb)
            return this
        }
        connect() {
            if (mockSlowConnectUrls.has(this.url)) {
                this.status = 'connecting'
                return new Promise(() => undefined)
            }
            this.status = 'ready'
            return Promise.resolve()
        }
        disconnect() {
            this.status = 'end'
            mockDisconnected.push(this.url)
        }
        defineCommand(name: string) {
            ;(this as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
                mockCommands.push({ name, args })
                if (mockHang || mockHangUrls.has(this.url)) return new Promise(() => undefined)
                if (mockReply !== undefined) return Promise.resolve(mockReply)
                return Promise.resolve(name === 'meterCall' ? ['OK', 1] : ['ADMITTED', 'c'.repeat(32)])
            }
        }
        hmget(...args: unknown[]) {
            mockCommands.push({ name: 'hmget', args })
            return Promise.resolve(mockHmget)
        }
    }
    return { __esModule: true, default: FakeRedis }
})

import { getConfig } from './config'
import { admit, closeRedis, getCounters, lookupChild, recordCall, resetCounters } from './redis'

const HASH = `sha256:${'a'.repeat(64)}`
const URL = 'redis://metering-host:6379'
const STG_URL = 'redis://dev-kv:6379'
const PRD_URL = 'redis://prod-kv:6379'
const setEnv = (extra: Record<string, string> = {}) => {
    Object.assign(process.env, {
        ENABLE_METERING: 'true',
        METERING_STAGE: 'HOLD',
        METERING_REDIS_URL_STG: URL,
        METERING_REDIS_URL_PRD: URL,
        METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: true } }),
        ...extra
    })
}
const ENV_KEYS = [
    'ENABLE_METERING',
    'METERING_STAGE',
    'METERING_REDIS_URL_STG',
    'METERING_REDIS_URL_PRD',
    'METERING_CLIENTS',
    'REDIS_URL',
    'REDIS_HOST'
]

const admitArgs = (ns: unknown) => ({
    ns: ns as string,
    step: 'chat:s1',
    user: 'u-1',
    date: '2026-12-14',
    client: 'vora' as const,
    metered: true,
    mode: 'CHG' as const,
    fx: '1380',
    mult: 1000,
    feature: 'CHAT',
    retry: true
})
const callArgs = (ns: unknown) => ({
    ns: ns as string,
    step: 'chat:s1',
    attempt: 'a1.n1',
    callId: 'c1',
    costNano: '100',
    status: 'OK' as const,
    model: 'm',
    tokens: '',
    ts: Date.now()
})

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    for (const k of ENV_KEYS) delete process.env[k]
    mockCtor.length = 0
    mockCommands.length = 0
    mockHang = false
    mockHangUrls.clear()
    mockSlowConnectUrls.clear()
    mockReply = undefined
    mockHmget = ['k'.repeat(32), 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vora']
    for (const k of Object.keys(mockHandlers)) delete mockHandlers[k]
    resetCounters()
    closeRedis()
    // closeRedis 가 앞 테스트의 연결을 닫으며 남긴 기록을 비운다.
    mockDisconnected.length = 0
})
afterAll(() => {
    for (const k of ENV_KEYS) delete process.env[k]
    closeRedis()
})

describe('metering redis wrapper', () => {
    describe('zero Redis commands without a valid ns (plan 5-2a)', () => {
        it.each([undefined, null, '', 'm', 'stg', 'm:', 'm:a', 'm:abcdefghi', 'm:STG', 'm:st-g', 'm:stg:x', 5])(
            'ns=%p: no connection, no command, null result',
            async (ns) => {
                setEnv()
                expect(await admit(admitArgs(ns))).toBeNull()
                expect(await recordCall(callArgs(ns))).toBeNull()
                expect(await lookupChild(ns as string, 'chat:s1', 'k'.repeat(32))).toBeNull()
                expect(mockCtor).toHaveLength(0)
                expect(mockCommands).toHaveLength(0)
            }
        )

        it('a valid ns does reach Redis (guard is not just blocking everything)', async () => {
            setEnv()
            expect(await admit(admitArgs('m:stg'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(mockCommands.map((c) => c.name)).toEqual(['meterAdmit'])
            expect(mockCommands[0].args[0]).toBe('m:stg:hold:chat:s1')
        })

        it('the ns of each call decides the key prefix — m:stg and m:prd never mix', async () => {
            setEnv()
            await admit(admitArgs('m:stg'))
            await admit(admitArgs('m:prd'))
            await recordCall(callArgs('m:prd'))
            await recordCall(callArgs('m:stg'))
            const keysOf = (c: MockCommand) => c.args.slice(0, 3) as string[]
            expect(mockCommands.map((c) => keysOf(c).every((k) => k.startsWith('m:stg:') || k.startsWith('m:prd:')))).toEqual([
                true,
                true,
                true,
                true
            ])
            expect(keysOf(mockCommands[0]).every((k) => k.startsWith('m:stg:'))).toBe(true)
            expect(keysOf(mockCommands[1]).every((k) => k.startsWith('m:prd:'))).toBe(true)
            expect(keysOf(mockCommands[2]).every((k) => k.startsWith('m:prd:'))).toBe(true)
            expect(keysOf(mockCommands[3]).every((k) => k.startsWith('m:stg:'))).toBe(true)
        })

        it('malformed attempt for recordCall is rejected before Redis', async () => {
            setEnv()
            for (const attempt of ['a1', 'a1.', '.n1', 'a.b.c.', '']) {
                expect(await recordCall({ ...callArgs('m:stg'), attempt })).toBeNull()
            }
            expect(mockCommands).toHaveLength(0)
        })
    })

    describe('disabled configuration touches nothing', () => {
        it('disabled: no connection, null', async () => {
            expect(getConfig().enabled).toBe(false)
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            expect(await recordCall(callArgs('m:stg'))).toBeNull()
            expect(mockCtor).toHaveLength(0)
        })
    })

    describe('FK-U15: connection uses METERING_REDIS_URL_STG / _PRD only', () => {
        it('constructor receives the metering URL even when REDIS_URL / REDIS_HOST exist', async () => {
            setEnv({ REDIS_URL: 'redis://queue:6379', REDIS_HOST: 'queue' })
            await admit(admitArgs('m:stg'))
            expect(mockCtor).toHaveLength(1)
            expect(mockCtor[0].url).toBe(URL)
            expect(mockCtor[0].opts).toMatchObject({
                lazyConnect: true,
                enableOfflineQueue: false,
                maxRetriesPerRequest: 0,
                commandTimeout: 200,
                connectTimeout: 2000,
                connectionName: 'flowise-metering'
            })
        })

        it('no METERING_REDIS_URL_STG / _PRD + REDIS_URL present: never connects', async () => {
            setEnv({ REDIS_URL: 'redis://queue:6379' })
            delete process.env.METERING_REDIS_URL_STG
            delete process.env.METERING_REDIS_URL_PRD
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            expect(mockCtor).toHaveLength(0)
        })

        it('one connection is reused across calls', async () => {
            setEnv()
            await admit(admitArgs('m:stg'))
            await recordCall(callArgs('m:stg'))
            await lookupChild('m:stg', 'chat:s1', 'k'.repeat(32))
            expect(mockCtor).toHaveLength(1)
        })
    })

    describe('one Redis per environment (ns → URL)', () => {
        const setSplitEnv = () => setEnv({ METERING_REDIS_URL_STG: STG_URL, METERING_REDIS_URL_PRD: PRD_URL })

        it('m:stg goes to the STG URL and m:prd to the PRD URL, each on its own connection', async () => {
            setSplitEnv()
            await admit(admitArgs('m:stg'))
            await admit(admitArgs('m:prd'))
            await recordCall(callArgs('m:stg'))
            await lookupChild('m:prd', 'chat:s1', 'k'.repeat(32))
            expect(mockCtor.map((c) => c.url)).toEqual([STG_URL, PRD_URL])
        })

        it('an ns without a configured URL never connects and passes through', async () => {
            setEnv({ METERING_REDIS_URL_STG: STG_URL, METERING_REDIS_URL_PRD: '' })
            expect(await admit(admitArgs('m:prd'))).toBeNull()
            expect(await recordCall(callArgs('m:prd'))).toBeNull()
            expect(await admit(admitArgs('m:dev'))).toBeNull()
            expect(mockCtor).toHaveLength(0)
            expect(mockCommands).toHaveLength(0)
            expect(getCounters().ns_unmapped).toBe(3)
            expect(getCounters().admit_fail).toBeUndefined()
        })

        it('a stalled STG Redis cools down only STG — PRD keeps metering', async () => {
            setSplitEnv()
            mockHangUrls.add(STG_URL)
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            expect(getCounters().cooldown_skip).toBe(1)
            expect(await admit(admitArgs('m:prd'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(mockCommands.filter((c) => (c.args[0] as string).startsWith('m:prd:'))).toHaveLength(1)
        })

        it('the same URL for both environments shares one connection', async () => {
            setEnv({ METERING_REDIS_URL_STG: URL, METERING_REDIS_URL_PRD: URL })
            await admit(admitArgs('m:stg'))
            await admit(admitArgs('m:prd'))
            expect(mockCtor).toHaveLength(1)
        })

        it('a URL removed from the env has its connection closed and is not used again', async () => {
            setSplitEnv()
            await admit(admitArgs('m:stg'))
            await admit(admitArgs('m:prd'))
            process.env.METERING_REDIS_URL_STG = 'redis://dev-kv-2:6379'
            await admit(admitArgs('m:prd'))
            expect(mockDisconnected).toEqual([STG_URL])
            await admit(admitArgs('m:stg'))
            expect(mockCtor.map((c) => c.url)).toEqual([STG_URL, PRD_URL, 'redis://dev-kv-2:6379'])
        })

        it('removing a URL closes its connection even if only that environment keeps calling', async () => {
            setSplitEnv()
            await admit(admitArgs('m:stg'))
            process.env.METERING_REDIS_URL_STG = ''
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            expect(mockDisconnected).toEqual([STG_URL])
            expect(getCounters().ns_unmapped).toBe(1)
        })

        it('turning metering off closes every metering connection', async () => {
            setSplitEnv()
            await admit(admitArgs('m:stg'))
            await admit(admitArgs('m:prd'))
            process.env.ENABLE_METERING = 'false'
            expect(await admit(admitArgs('m:prd'))).toBeNull()
            expect(mockDisconnected.sort()).toEqual([PRD_URL, STG_URL].sort())
        })

        it('a command that fails after its URL was removed does not leave a cooldown behind', async () => {
            setSplitEnv()
            mockHangUrls.add(STG_URL)
            const pending = admit(admitArgs('m:stg'))
            await new Promise((r) => setTimeout(r, 20))
            process.env.METERING_REDIS_URL_STG = ''
            await admit(admitArgs('m:prd'))
            expect(await pending).toBeNull()
            mockHangUrls.clear()
            process.env.METERING_REDIS_URL_STG = STG_URL
            expect(await admit(admitArgs('m:stg'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(getCounters().cooldown_skip).toBeUndefined()
        })

        it('a connection still getting ready when its URL is removed does not leave a cooldown behind', async () => {
            setSplitEnv()
            mockSlowConnectUrls.add(STG_URL)
            const pending = admit(admitArgs('m:stg'))
            await new Promise((r) => setTimeout(r, 20))
            process.env.METERING_REDIS_URL_STG = ''
            await admit(admitArgs('m:prd'))
            expect(await pending).toBeNull()
            mockSlowConnectUrls.clear()
            process.env.METERING_REDIS_URL_STG = STG_URL
            expect(await admit(admitArgs('m:stg'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(getCounters().cooldown_skip).toBeUndefined()
        })

        it('an old command failing after its URL was re-added does not cool down the new connection', async () => {
            setSplitEnv()
            mockHangUrls.add(STG_URL)
            const pending = admit(admitArgs('m:stg'))
            await new Promise((r) => setTimeout(r, 20))
            process.env.METERING_REDIS_URL_STG = ''
            await admit(admitArgs('m:prd'))
            process.env.METERING_REDIS_URL_STG = STG_URL
            mockHangUrls.clear()
            expect(await admit(admitArgs('m:stg'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(await pending).toBeNull()
            expect(await admit(admitArgs('m:stg'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(getCounters().cooldown_skip).toBeUndefined()
        })

        it('a removed URL forgets its cooldown — added back, it connects at once', async () => {
            setSplitEnv()
            mockHangUrls.add(STG_URL)
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            mockHangUrls.clear()
            process.env.METERING_REDIS_URL_STG = ''
            await admit(admitArgs('m:prd'))
            process.env.METERING_REDIS_URL_STG = STG_URL
            expect(await admit(admitArgs('m:stg'))).toEqual({ code: 'ADMITTED', cap: 'c'.repeat(32) })
            expect(getCounters().cooldown_skip).toBeUndefined()
        })
    })

    describe('fail-open', () => {
        it('a hanging Redis is cut at ~250ms and returns null without throwing', async () => {
            setEnv()
            mockHang = true
            const t0 = Date.now()
            expect(await admit(admitArgs('m:stg'))).toBeNull()
            const elapsed = Date.now() - t0
            expect(elapsed).toBeGreaterThanOrEqual(240)
            expect(elapsed).toBeLessThan(600)
            expect(getCounters().admit_fail).toBe(1)
        })

        it('an unknown reply is rejected (null) and counted', async () => {
            setEnv()
            for (const reply of [['WEIRD', 'x'], 'OK', null, [], ['ADMITTED']]) {
                mockReply = reply
                expect(await admit(admitArgs('m:stg'))).toBeNull()
            }
            expect(getCounters().admit_fail).toBe(5)
            mockReply = ['NOPE', 3]
            expect(await recordCall(callArgs('m:stg'))).toBeNull()
            expect(getCounters().call_fail).toBe(1)
        })
    })

    it('cap is generated when absent: 32 lowercase hex', async () => {
        setEnv()
        await admit(admitArgs('m:stg'))
        const cap = mockCommands[0].args[3 + 9] as string
        expect(cap).toMatch(/^[0-9a-f]{32}$/)
    })
})

describe('lookupChild validation of the stored hold', () => {
    const CAP = 'a'.repeat(32)
    const lookup = (hold: unknown[]) => {
        setEnv()
        mockHmget = hold
        return lookupChild('m:stg', 'chat:s1', CAP)
    }

    it('returns the parent context for a well-formed hold', async () => {
        expect(await lookup([CAP, 'u-1', '2026-12-14', 'CHAT', 'SYS', 'vora'])).toMatchObject({
            user: 'u-1',
            mode: 'SYS',
            client: 'vora',
            child: true,
            ns: 'm:stg'
        })
    })

    it.each([
        ['client is not vora', [CAP, 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vivi']],
        ['client missing', [CAP, 'u-1', '2026-12-14', 'CHAT', 'CHG', null]],
        ['mode unknown', [CAP, 'u-1', '2026-12-14', 'CHAT', 'metered', 'vora']],
        ['mode missing', [CAP, 'u-1', '2026-12-14', 'CHAT', null, 'vora']],
        ['user missing', [CAP, null, '2026-12-14', 'CHAT', 'CHG', 'vora']],
        ['user empty', [CAP, '', '2026-12-14', 'CHAT', 'CHG', 'vora']],
        ['date missing', [CAP, 'u-1', null, 'CHAT', 'CHG', 'vora']],
        ['feature missing', [CAP, 'u-1', '2026-12-14', null, 'CHG', 'vora']],
        ['cap missing', [null, 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vora']],
        ['cap different', ['b'.repeat(32), 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vora']]
    ])('null when %s', async (_name, hold) => {
        expect(await lookup(hold as unknown[])).toBeNull()
    })
})

describe('redis error event handling', () => {
    it('registers an error listener and logs an error storm at most once a minute', async () => {
        setEnv()
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
        warn.mockClear()
        const realNow = Date.now.bind(Date)
        let offset = 0
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
        try {
            await admit(admitArgs('m:stg'))
            expect(mockHandlers.error).toHaveLength(1)
            for (let i = 0; i < 500; i++) mockHandlers.error[0](new Error('connect ECONNREFUSED'))
            expect(warn).toHaveBeenCalledTimes(1)
            offset = 59_000
            mockHandlers.error[0](new Error('again'))
            expect(warn).toHaveBeenCalledTimes(1)
            offset = 61_000
            mockHandlers.error[0](new Error('later'))
            expect(warn).toHaveBeenCalledTimes(2)
        } finally {
            nowSpy.mockRestore()
        }
    })
})
