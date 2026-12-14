import { timingSafeEqual } from 'crypto'
import Redis from 'ioredis'
import { getConfig } from './config'
import type { MeteringJobContext } from './context'
import { isValidNs, meterKeys } from './keys'
import { ADMIT_CODES, ADMIT_LUA, CALL_CODES, CALL_LUA, admitInvocation, callInvocation, type AdmitArgs, type CallArgs } from './lua'

// 차감 전용 Redis 연결. Flowise 큐·캐시용 Redis(REDIS_URL)와 분리되며, 모든 실패는 null 로 돌려 호출자가 통과시킨다(fail-open).
// 연결 준비 대기와 명령 실행이 하나의 마감(250ms)을 나눠 쓴다 — 첫 SSE 바이트 앞에 붙는 최대 지연.
const DEADLINE_MS = 250
// 마감을 넘기면 그 클라이언트를 버리고 이 시간 동안은 Redis 에 닿지 않고 즉시 통과시킨다.
const COOLDOWN_MS = 5000
// 응답을 못 받은 채 연결에 남아 있을 수 있는 미터링 명령의 상한. 넘으면 즉시 통과시킨다.
const MAX_INFLIGHT = 64
const ERROR_LOG_INTERVAL_MS = 60_000
const CAP_PATTERN = /^[0-9a-f]{32}$/

type MeteringRedis = Redis & {
    meterAdmit(...keysAndArgv: string[]): Promise<unknown>
    meterCall(...keysAndArgv: string[]): Promise<unknown>
}

interface Holder {
    url: string
    client: MeteringRedis
    connecting?: Promise<void>
    inflight: number
}
let holder: Holder | undefined
let cooldownUntil = 0

const counters: Record<string, number> = {}
export function incrCounter(name: string): void {
    counters[name] = (counters[name] ?? 0) + 1
}
export const getCounters = (): Readonly<Record<string, number>> => ({ ...counters })
export function resetCounters(): void {
    for (const k of Object.keys(counters)) delete counters[k]
}

function createClient(url: string): MeteringRedis {
    const client = new Redis(url, {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        commandTimeout: 200,
        connectTimeout: 2000,
        connectionName: 'flowise-metering'
    }) as MeteringRedis
    let lastLoggedAt = 0
    client.on('error', (err: Error) => {
        const now = Date.now()
        if (now - lastLoggedAt < ERROR_LOG_INTERVAL_MS) return
        lastLoggedAt = now
        console.warn(`[metering] redis error: ${err.message}`)
    })
    client.defineCommand('meterAdmit', { numberOfKeys: 3, lua: ADMIT_LUA })
    client.defineCommand('meterCall', { numberOfKeys: 3, lua: CALL_LUA })
    return client
}

function getHolder(url: string): Holder {
    if (holder?.url === url) return holder
    holder?.client.disconnect()
    holder = { url, client: createClient(url), inflight: 0 }
    return holder
}

export function closeRedis(): void {
    holder?.client.disconnect()
    holder = undefined
    cooldownUntil = 0
}

/**
 * ioredis 는 타임아웃 난 명령을 연결 큐에 그대로 두므로, 멈춘 연결에서는 큐가 무한히 자란다.
 * 그래서 마감을 넘기면 클라이언트를 버리고(큐 폐기) 잠시 쿨다운한다.
 */
function retire(h: Holder): void {
    h.client.disconnect()
    if (holder === h) holder = undefined
    cooldownUntil = Date.now() + COOLDOWN_MS
}

class TimeoutError extends Error {}
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError('metering redis timeout')), ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function ensureReady(h: Holder, deadline: number): Promise<boolean> {
    const status = (): string => h.client.status
    if (status() === 'ready') return true
    if (status() === 'wait') h.connecting = h.client.connect().catch(() => undefined)
    // 끊겨서 재연결 중이면 기다리지 않고 바로 실패한다(지연 0).
    else if (!h.connecting || status() !== 'connecting') return false
    await withTimeout(h.connecting as Promise<void>, Math.max(0, deadline - Date.now())).catch(() => undefined)
    return status() === 'ready'
}

async function run<T>(failCounter: string, ns: unknown, exec: (client: MeteringRedis) => Promise<T | null>): Promise<T | null> {
    try {
        // 유효한 ns 와 켜진 설정이 있을 때만 Redis 에 닿는다.
        if (!isValidNs(ns)) return null
        const config = getConfig()
        if (!config.enabled) return null
        if (Date.now() < cooldownUntil) {
            incrCounter('cooldown_skip')
            return null
        }
        const deadline = Date.now() + DEADLINE_MS
        const h = getHolder(config.redisUrl)
        if (!(await ensureReady(h, deadline))) {
            // 준비가 마감 안에 안 되면 매 요청이 기다리지 않도록 쿨다운한다(ioredis 는 뒤에서 계속 재연결한다).
            cooldownUntil = Date.now() + COOLDOWN_MS
            incrCounter(failCounter)
            return null
        }
        if (h.inflight >= MAX_INFLIGHT) {
            incrCounter('saturated')
            return null
        }
        h.inflight++
        const pending = exec(h.client)
        pending.then(
            () => h.inflight--,
            () => h.inflight--
        )
        try {
            const result = await withTimeout(pending, Math.max(0, deadline - Date.now()))
            if (result === null) incrCounter(failCounter)
            return result
        } catch (error) {
            // 서버가 준 에러 응답(ReplyError)이 아닌 모든 실패(우리 마감, ioredis commandTimeout, 연결 끊김)는 연결 큐를 믿을 수 없다.
            if (error instanceof TimeoutError || (error as Error | undefined)?.name !== 'ReplyError') retire(h)
            throw error
        }
    } catch {
        incrCounter(failCounter)
        return null
    }
}

const isCode = <T extends string>(codes: readonly T[], value: unknown): value is T => codes.includes(value as T)

export interface AdmitResult {
    code: (typeof ADMIT_CODES)[number]
    cap: string
}

/** hold 를 연다(멱등). 실패·시간초과·알 수 없는 응답은 null — 호출자는 그대로 통과시킨다. */
export function admit(a: AdmitArgs): Promise<AdmitResult | null> {
    return run('admit_fail', a.ns, async (client) => {
        const { keys, argv } = admitInvocation(a)
        const reply = await client.meterAdmit(...keys, ...argv)
        if (!Array.isArray(reply) || !isCode(ADMIT_CODES, reply[0]) || typeof reply[1] !== 'string') return null
        return { code: reply[0], cap: reply[1] }
    })
}

export interface CallResult {
    code: (typeof CALL_CODES)[number]
    len: number
}

const ATTEMPT_PATTERN = /^[0-9A-Za-z-]{1,64}\.[0-9A-Za-z-]{1,64}$/

/** LLM 호출 1번의 원가를 hold 에 더한다. 형식이 틀린 attempt 는 Redis 에 보내지 않는다. */
export function recordCall(c: CallArgs): Promise<CallResult | null> {
    if (!ATTEMPT_PATTERN.test(c.attempt)) return Promise.resolve(null)
    return run('call_fail', c.ns, async (client) => {
        const { keys, argv } = callInvocation(c)
        const reply = await client.meterCall(...keys, ...argv)
        if (!Array.isArray(reply) || !isCode(CALL_CODES, reply[0]) || typeof reply[1] !== 'number') return null
        return { code: reply[0], len: reply[1] }
    })
}

const sameCap = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** 자식 요청의 cap 이 hold 의 cap 과 같을 때만 부모 문맥을 돌려준다(판정은 하지 않는다). */
export function lookupChild(ns: string, step: string, cap: string): Promise<Omit<MeteringJobContext, 'attempt' | 'nonce'> | null> {
    if (!CAP_PATTERN.test(cap)) return Promise.resolve(null)
    return run('lookup_fail', ns, async (client) => {
        const [holdCap, user, date, feature, mode, cl] = await client.hmget(meterKeys(ns).hold(step), 'cap', 'u', 'd', 'f', 'mode', 'cl')
        if (!holdCap || !sameCap(holdCap, cap) || !user || !date || !feature || cl !== 'vora') return null
        if (mode !== 'CHG' && mode !== 'SYS') return null
        return { v: 1 as const, client: 'vora' as const, step, user, date, feature, mode, cap, child: true, ns }
    })
}
