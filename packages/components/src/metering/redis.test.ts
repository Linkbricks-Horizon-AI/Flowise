interface MockCommand {
    name: string
    args: unknown[]
}
const mockCtor: { url: string; opts: Record<string, unknown> }[] = []
const mockCommands: MockCommand[] = []
let mockHang = false
let mockReply: unknown = undefined
let mockHmget: unknown[] = ['k'.repeat(32), 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vora']
const mockHandlers: Record<string, ((...a: unknown[]) => void)[]> = {}

jest.mock('ioredis', () => {
    class FakeRedis {
        status = 'wait'
        constructor(url: string, opts: Record<string, unknown>) {
            mockCtor.push({ url, opts })
        }
        on(event: string, cb: (...a: unknown[]) => void) {
            ;(mockHandlers[event] ??= []).push(cb)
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
                mockCommands.push({ name, args })
                if (mockHang) return new Promise(() => undefined)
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
const setEnv = (extra: Record<string, string> = {}) => {
    Object.assign(process.env, {
        ENABLE_METERING: 'true',
        METERING_STAGE: 'HOLD',
        METERING_REDIS_URL: URL,
        METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: true } }),
        ...extra
    })
}
const ENV_KEYS = ['ENABLE_METERING', 'METERING_STAGE', 'METERING_REDIS_URL', 'METERING_CLIENTS', 'REDIS_URL', 'REDIS_HOST']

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
    mockReply = undefined
    mockHmget = ['k'.repeat(32), 'u-1', '2026-12-14', 'CHAT', 'CHG', 'vora']
    for (const k of Object.keys(mockHandlers)) delete mockHandlers[k]
    resetCounters()
    closeRedis()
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

    describe('FK-U15: connection uses METERING_REDIS_URL only', () => {
        it('constructor receives METERING_REDIS_URL even when REDIS_URL / REDIS_HOST exist', async () => {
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

        it('no METERING_REDIS_URL + REDIS_URL present: never connects', async () => {
            setEnv({ REDIS_URL: 'redis://queue:6379' })
            delete process.env.METERING_REDIS_URL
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
