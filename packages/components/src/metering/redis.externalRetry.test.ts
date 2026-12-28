// F2 외부 연결 예열 · F3 이벤트 push 재시도. ioredis 는 가짜로 대체한다.
const ctor: { url: string }[] = []
const pushed: { key: string; json: string }[] = []
let failNs: string | 'all' | undefined
let hangPush = false
let connectFails = false

jest.mock('ioredis', () => {
    class FakeRedis {
        status = 'wait'
        constructor(readonly url: string) {
            ctor.push({ url })
        }
        on() {
            return this
        }
        connect() {
            if (connectFails) return Promise.reject(new Error('connect refused'))
            this.status = 'ready'
            return Promise.resolve()
        }
        disconnect() {
            this.status = 'end'
        }
        defineCommand(name: string) {
            ;(this as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
                if (name !== 'meterPush') return Promise.resolve(['OK', 1])
                const key = String(args[0])
                if (hangPush) return new Promise(() => undefined)
                if (failNs === 'all' || (failNs && key.startsWith(`${failNs}:`))) return Promise.reject(new Error('redis down'))
                pushed.push({ key, json: String(args[1]) })
                return Promise.resolve(1)
            }
        }
    }
    return { __esModule: true, default: FakeRedis }
})

import { closeRedis, flushExternalRetries, getCounters, pushExternalEvent, resetCounters, warmUp } from './redis'
import { resetConfigState } from './config'
import { resetExternalConfigState } from './external'

const ENV = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://dev-kv:6379',
    METERING_REDIS_URL_PRD: 'redis://prod-kv:6379',
    METERING_VORA_KEY_HASH_STG: 'a'.repeat(64),
    METERING_VORA_KEY_HASH_PRD: 'b'.repeat(64),
    METERING_EXTERNAL_CALLERS_ENABLED: 'true',
    METERING_N8N_KEY_HASHES_STG: 'c'.repeat(64),
    METERING_N8N_CHATFLOWS_STG: 'flow-1'
}
const ENV_KEYS = [...Object.keys(ENV), 'METERING_N8N_KEY_HASHES_PRD', 'METERING_N8N_CHATFLOWS_PRD']
const setEnv = (over: Record<string, string | undefined> = {}) => {
    for (const k of ENV_KEYS) delete process.env[k]
    for (const [k, v] of Object.entries({ ...ENV, ...over })) if (v !== undefined) process.env[k] = v
    resetConfigState()
    resetExternalConfigState()
}

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    jest.useFakeTimers()
    setEnv()
    ctor.length = 0
    pushed.length = 0
    failNs = undefined
    hangPush = false
    connectFails = false
    resetCounters()
    closeRedis()
})
afterEach(() => {
    closeRedis()
    jest.useRealTimers()
})
afterAll(() => {
    for (const k of ENV_KEYS) delete process.env[k]
})

describe('F2-1 warmUp 외부 연결 예열', () => {
    it('외부 스위치 끔: 기본 연결만(환경당 1개), 외부 연결 0개', () => {
        setEnv({ METERING_EXTERNAL_CALLERS_ENABLED: undefined })
        warmUp()
        expect(ctor).toHaveLength(2)
    })

    it('켬: 등록된 환경마다 외부 연결이 1개 더 생긴다(같은 주소 아님 — 별도 연결)', () => {
        warmUp()
        expect(ctor.map((c) => c.url)).toEqual(['redis://dev-kv:6379', 'redis://prod-kv:6379', 'redis://dev-kv:6379'])
        warmUp()
        expect(ctor).toHaveLength(3)
    })

    it('두 환경 모두 등록하면 외부 연결 2개', () => {
        setEnv({ METERING_N8N_KEY_HASHES_PRD: 'd'.repeat(64), METERING_N8N_CHATFLOWS_PRD: 'flow-2' })
        warmUp()
        expect(ctor).toHaveLength(4)
    })

    it('주소가 없는 환경의 외부 key 는 건너뛴다', () => {
        setEnv({
            METERING_REDIS_URL_PRD: undefined,
            METERING_VORA_KEY_HASH_PRD: undefined,
            METERING_N8N_KEY_HASHES_PRD: 'd'.repeat(64),
            METERING_N8N_CHATFLOWS_PRD: 'flow-2'
        })
        warmUp()
        expect(ctor.map((c) => c.url)).toEqual(['redis://dev-kv:6379', 'redis://dev-kv:6379'])
    })

    it('연결이 실패해도 던지지 않는다', () => {
        connectFails = true
        expect(() => warmUp()).not.toThrow()
    })
})

const ev = (n: number) => ({ v: 1, step: `ext:n8n:${n}` })

describe('F3-1 push 실패 뒤 재시도', () => {
    it('첫 push 실패는 false 를 돌려주되, 6초 뒤 다시 보내 목록에 1건만 쌓인다', async () => {
        failNs = 'all'
        expect(await pushExternalEvent('m:stg', 'end', ev(1))).toBe(false)
        expect(pushed).toHaveLength(0)
        failNs = undefined
        await jest.advanceTimersByTimeAsync(6000)
        expect(pushed).toHaveLength(1)
        expect(pushed[0].key).toBe('m:stg:buf:end')
        expect(JSON.parse(pushed[0].json)).toEqual(ev(1))
        await jest.advanceTimersByTimeAsync(60000)
        expect(pushed).toHaveLength(1)
    })

    it('막힘 이벤트도 같다, 순서가 유지된다', async () => {
        failNs = 'all'
        await pushExternalEvent('m:stg', 'end', ev(1))
        await pushExternalEvent('m:stg', 'block', ev(2))
        failNs = undefined
        await jest.advanceTimersByTimeAsync(6000)
        expect(pushed.map((p) => [p.key, JSON.parse(p.json).step])).toEqual([
            ['m:stg:buf:end', 'ext:n8n:1'],
            ['m:stg:buf:block', 'ext:n8n:2']
        ])
    })

    it('성공한 push 는 큐에 넣지 않는다', async () => {
        expect(await pushExternalEvent('m:stg', 'end', ev(1))).toBe(true)
        await jest.advanceTimersByTimeAsync(60000)
        expect(pushed).toHaveLength(1)
    })

    it('꺼짐·잘못된 ns 는 큐에 넣지 않는다', async () => {
        expect(await pushExternalEvent('m:STG', 'end', ev(1))).toBe(false)
        delete process.env.ENABLE_METERING
        resetConfigState()
        expect(await pushExternalEvent('m:stg', 'end', ev(2))).toBe(false)
        process.env.ENABLE_METERING = 'true'
        resetConfigState()
        await jest.advanceTimersByTimeAsync(60000)
        expect(pushed).toHaveLength(0)
    })
})

describe('F3-2 상한·만료·격리·종료', () => {
    it('환경당 1,000건을 넘으면 버리고 센다', async () => {
        failNs = 'all'
        for (let i = 0; i < 1001; i++) await pushExternalEvent('m:stg', 'end', ev(i))
        expect(getCounters().ext_retry_dropped).toBe(1)
        failNs = undefined
        await jest.advanceTimersByTimeAsync(6000)
        expect(pushed).toHaveLength(1000)
        expect(JSON.parse(pushed[0].json)).toEqual(ev(0))
    })

    it('5분이 지난 이벤트는 보내지 않고 버린 수에 센다', async () => {
        failNs = 'all'
        await pushExternalEvent('m:stg', 'end', ev(1))
        await jest.advanceTimersByTimeAsync(5 * 60_000 + 7000)
        failNs = undefined
        await jest.advanceTimersByTimeAsync(12000)
        expect(pushed).toHaveLength(0)
        expect(getCounters().ext_retry_dropped).toBe(1)
    })

    it('한 환경이 계속 실패해도 다른 환경은 전송된다', async () => {
        failNs = 'm:stg'
        await pushExternalEvent('m:stg', 'end', ev(1))
        failNs = 'm:prd'
        await pushExternalEvent('m:prd', 'end', ev(2))
        failNs = 'm:stg'
        await jest.advanceTimersByTimeAsync(6000)
        expect(pushed.map((p) => p.key)).toEqual(['m:prd:buf:end'])
    })

    it('종료: 남은 것을 보낸다', async () => {
        failNs = 'all'
        await pushExternalEvent('m:stg', 'end', ev(1))
        failNs = undefined
        closeRedisCooldownReset()
        await flushExternalRetries()
        expect(pushed).toHaveLength(1)
    })

    it('종료: Redis 가 멈춰 있어도 2초 안에 끝난다', async () => {
        failNs = 'all'
        await pushExternalEvent('m:stg', 'end', ev(1))
        hangPush = true
        let done = false
        const p = flushExternalRetries().then(() => {
            done = true
        })
        await jest.advanceTimersByTimeAsync(2000)
        await p
        expect(done).toBe(true)
    })

    it('큐가 비면 타이머가 남지 않는다', async () => {
        failNs = 'all'
        await pushExternalEvent('m:stg', 'end', ev(1))
        failNs = undefined
        await jest.advanceTimersByTimeAsync(6000)
        expect(jest.getTimerCount()).toBe(0)
    })
})

// 쿨다운(5초)은 실패한 연결에만 걸린다 — 종료 시 재시도는 쿨다운이 풀린 뒤에 보낸다.
function closeRedisCooldownReset() {
    jest.advanceTimersByTime(5001)
}
