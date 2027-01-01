import { timingSafeEqual } from 'crypto'
import Redis from 'ioredis'
import { getConfig, type MeteringConfig } from './config'
import { getExternalConfig, isMeterClient } from './external'
import type { MeteringJobContext } from './context'
import { EXTERNAL_STEP_PREFIX, isValidNs, meterKeys } from './keys'
import { ADMIT_CODES, ADMIT_LUA, CALL_CODES, CALL_LUA, admitInvocation, callInvocation, type AdmitArgs, type CallArgs } from './lua'

// 차감 전용 Redis 연결. Flowise 큐·캐시용 Redis(REDIS_URL)와 분리되며, 모든 실패는 null 로 돌려 호출자가 통과시킨다(fail-open).
// 연결·쿨다운·동시 명령 상한은 주소마다 따로다 — 한 환경의 Redis 장애가 다른 환경의 미터링을 멈추지 않는다.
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
    meterPush(...keysAndArgv: string[]): Promise<unknown>
}

// 외부 호출자(스텝이 `ext:`) 트래픽은 별도 연결을 쓴다 — 폭주해도 VORA 경로의 연결·동시 명령 상한·쿨다운을 쓰지 않는다.
type Pool = 'main' | 'external'
const EXTERNAL_PREFIX = 'ext|'
const poolOfStep = (step: unknown): Pool => (typeof step === 'string' && step.startsWith(EXTERNAL_STEP_PREFIX) ? 'external' : 'main')
const holderId = (pool: Pool, url: string) => (pool === 'external' ? `${EXTERNAL_PREFIX}${url}` : url)
const urlOfId = (id: string) => (id.startsWith(EXTERNAL_PREFIX) ? id.slice(EXTERNAL_PREFIX.length) : id)

// 외부 호출자 끝남·막힘 이벤트를 목록에 넣는다. 상한을 넘으면 넣지 않는다(-1) — 소비가 멈춘 채 Redis 가 차는 것을 막는다.
const PUSH_LUA = `
if redis.call('LLEN', KEYS[1]) >= tonumber(ARGV[2]) then return -1 end
return redis.call('RPUSH', KEYS[1], ARGV[1])
`
const EVENT_LIST_MAX = 400000

interface Holder {
    id: string
    pool: Pool
    url: string
    client: MeteringRedis
    connecting?: Promise<void>
    inflight: number
}
const holders = new Map<string, Holder>()
// 버린 클라이언트의 쿨다운도 남아야 하므로 holder 와 따로 둔다.
const cooldownUntil = new Map<string, number>()
// 마지막으로 맞춰 본 설정. 설정이 바뀌면(주소 제거·꺼짐) 그 주소의 연결과 쿨다운을 정리한다.
let reconciledWith: MeteringConfig | undefined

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
    client.defineCommand('meterPush', { numberOfKeys: 1, lua: PUSH_LUA })
    return client
}

/** 설정이 바뀌었을 때만 돈다(getConfig 는 설정이 같으면 같은 객체를 돌려준다). 연결을 새로 만들지는 않는다. */
function reconcile(config: MeteringConfig): void {
    if (config === reconciledWith) return
    reconciledWith = config
    const activeUrls = new Set(config.enabled ? Object.values(config.redisUrls) : [])
    for (const [id, h] of holders) {
        if (activeUrls.has(h.url)) continue
        h.client.disconnect()
        holders.delete(id)
    }
    for (const id of cooldownUntil.keys()) if (!activeUrls.has(urlOfId(id))) cooldownUntil.delete(id)
}

function getHolder(url: string, pool: Pool = 'main'): Holder {
    const id = holderId(pool, url)
    let h = holders.get(id)
    if (!h) {
        h = { id, pool, url, client: createClient(url), inflight: 0 }
        holders.set(id, h)
    }
    return h
}

export function closeRedis(): void {
    for (const h of holders.values()) h.client.disconnect()
    holders.clear()
    cooldownUntil.clear()
    reconciledWith = undefined
    clearExternalRetries()
}

/**
 * ioredis 는 타임아웃 난 명령을 연결 큐에 그대로 두므로, 멈춘 연결에서는 큐가 무한히 자란다.
 * 그래서 마감을 넘기면 클라이언트를 버리고(큐 폐기) 잠시 쿨다운한다.
 */
function retire(h: Holder): void {
    h.client.disconnect()
    if (!isCurrent(h)) return
    holders.delete(h.id)
    cooldownUntil.set(h.id, Date.now() + COOLDOWN_MS)
    // 쿨다운 동안 새 연결을 미리 맺어 둔다 — 쿨다운이 끝난 첫 요청이 연결 시간(원격 TLS 는 마감보다 길다)에 막히지 않게.
    startConnect(getHolder(h.url, h.pool))
}

function startConnect(h: Holder): void {
    if (h.client.status === 'wait') h.connecting = h.client.connect().catch(() => undefined)
}

/**
 * 시작할 때 설정된 모든 주소에 연결을 미리 맺는다. 첫 요청이 연결 시간을 마감(250ms) 안에서 기다리다
 * 쿨다운에 걸려 기록 없이 통과하는 것을 막는다. 꺼져 있으면 아무것도 하지 않는다. 실패해도 던지지 않는다.
 */
export function warmUp(): void {
    try {
        const config = getConfig()
        reconcile(config)
        if (!config.enabled) return
        for (const url of new Set(Object.values(config.redisUrls))) startConnect(getHolder(url))
        // 외부 호출자 연결도 미리 맺는다 — 첫 요청이 연결 시간을 마감 안에서 못 맺고 기록 없이 통과하는 것을 막는다.
        for (const entry of getExternalConfig().entries) {
            const url = Object.prototype.hasOwnProperty.call(config.redisUrls, entry.ns) ? config.redisUrls[entry.ns] : undefined
            if (url) startConnect(getHolder(url, 'external'))
        }
    } catch {
        incrCounter('warmup_error')
    }
}

/**
 * 이 연결이 아직 그 주소의 현재 연결인가. 설정 변경으로 정리됐거나 새 연결로 바뀐 뒤 늦게 실패한 옛 연결은
 * 쿨다운을 남기지 않는다(정리된 칸을 되살리거나 새 연결을 멈추지 않게).
 */
function isCurrent(h: Holder): boolean {
    return holders.get(h.id) === h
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
    if (status() === 'wait') startConnect(h)
    // 우리가 맺는 중인 연결(connecting → connect → ready)만 마감 안에서 기다린다. 끊겨서 재연결 중이면 바로 실패한다(지연 0).
    else if (!h.connecting || (status() !== 'connecting' && status() !== 'connect')) return false
    await withTimeout(h.connecting as Promise<void>, Math.max(0, deadline - Date.now())).catch(() => undefined)
    return status() === 'ready'
}

async function run<T>(
    failCounter: string,
    ns: unknown,
    exec: (client: MeteringRedis) => Promise<T | null>,
    pool: Pool = 'main'
): Promise<T | null> {
    try {
        // 유효한 ns 와 켜진 설정이 있을 때만 Redis 에 닿는다.
        if (!isValidNs(ns)) return null
        const config = getConfig()
        reconcile(config)
        if (!config.enabled) return null
        const url = Object.prototype.hasOwnProperty.call(config.redisUrls, ns) ? config.redisUrls[ns] : undefined
        if (!url) {
            // 이 환경의 Redis 가 설정되지 않았다 — 기록하지 않고 통과한다.
            incrCounter('ns_unmapped')
            return null
        }
        const id = holderId(pool, url)
        if (Date.now() < (cooldownUntil.get(id) ?? 0)) {
            incrCounter('cooldown_skip')
            return null
        }
        const deadline = Date.now() + DEADLINE_MS
        const h = getHolder(url, pool)
        if (!(await ensureReady(h, deadline))) {
            // 준비가 마감 안에 안 되면 매 요청이 기다리지 않도록 쿨다운한다(ioredis 는 뒤에서 계속 재연결한다).
            if (isCurrent(h)) cooldownUntil.set(id, Date.now() + COOLDOWN_MS)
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
    return run(
        'admit_fail',
        a.ns,
        async (client) => {
            const { keys, argv } = admitInvocation(a)
            const reply = await client.meterAdmit(...keys, ...argv)
            if (!Array.isArray(reply) || !isCode(ADMIT_CODES, reply[0]) || typeof reply[1] !== 'string') return null
            return { code: reply[0], cap: reply[1] }
        },
        poolOfStep(a.step)
    )
}

export interface CallResult {
    code: (typeof CALL_CODES)[number]
    len: number
}

const ATTEMPT_PATTERN = /^[0-9A-Za-z-]{1,64}\.[0-9A-Za-z-]{1,64}$/

/** LLM 호출 1번의 원가를 hold 에 더한다. 형식이 틀린 attempt 는 Redis 에 보내지 않는다. */
export function recordCall(c: CallArgs): Promise<CallResult | null> {
    if (!ATTEMPT_PATTERN.test(c.attempt)) return Promise.resolve(null)
    return run(
        'call_fail',
        c.ns,
        async (client) => {
            const { keys, argv } = callInvocation(c)
            const reply = await client.meterCall(...keys, ...argv)
            if (!Array.isArray(reply) || !isCode(CALL_CODES, reply[0]) || typeof reply[1] !== 'number') return null
            return { code: reply[0], len: reply[1] }
        },
        poolOfStep(c.step)
    )
}

const sameCap = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

const NO_PARENT = 'NO_PARENT' as const
type ParentContext = Omit<MeteringJobContext, 'attempt' | 'nonce'>

/**
 * 자식 요청의 cap 이 hold 의 cap 과 같을 때만 부모 문맥을 돌려준다(판정은 하지 않는다).
 * hold 가 없거나 맞지 않으면 `child_cap_mismatch`, Redis 실패는 `lookup_fail` 로 따로 센다.
 */
export async function lookupChild(ns: string, step: string, cap: string): Promise<ParentContext | null> {
    if (!CAP_PATTERN.test(cap)) return null
    const result = await run<ParentContext | typeof NO_PARENT>(
        'lookup_fail',
        ns,
        async (client) => {
            const [holdCap, user, date, feature, mode, cl] = await client.hmget(
                meterKeys(ns).hold(step),
                'cap',
                'u',
                'd',
                'f',
                'mode',
                'cl'
            )
            if (!holdCap || !sameCap(holdCap, cap) || !user || !date || !feature || !isMeterClient(cl)) return NO_PARENT
            if (mode !== 'CHG' && mode !== 'SYS') return NO_PARENT
            return { v: 1 as const, client: cl, step, user, date, feature, mode, cap, child: true, ns }
        },
        poolOfStep(step)
    )
    if (result !== NO_PARENT) return result
    incrCounter('child_cap_mismatch')
    return null
}

async function pushOnce(ns: string, list: 'end' | 'block', event: object): Promise<boolean> {
    const result = await run<boolean>(
        'push_fail',
        ns,
        async (client) => {
            const keys = meterKeys(ns)
            const reply = await client.meterPush(
                list === 'end' ? keys.bufEnd() : keys.bufBlock(),
                JSON.stringify(event),
                String(EVENT_LIST_MAX)
            )
            if (typeof reply !== 'number') return null
            if (reply < 0) incrCounter(`ext_${list}_full`)
            return reply >= 0
        },
        'external'
    )
    return result === true
}

// 못 넣은 이벤트를 환경마다 메모리에 잠시 쥐고 다시 보낸다. 끝남을 잃으면 그 실행은 0원이 된다.
// 프로세스가 죽으면 잃는다(VORA 의 만료 경보가 알린다). 정산은 settled 키·알림 멱등 키로 중복에 안전하다.
const RETRY_INTERVAL_MS = 6000
const RETRY_MAX_PER_NS = 1000
const RETRY_MAX_AGE_MS = 5 * 60_000
const RETRY_FLUSH_MS = 2000
interface PendingEvent {
    list: 'end' | 'block'
    event: object
    at: number
}
const retryQueues = new Map<string, PendingEvent[]>()
let retryTimer: NodeJS.Timeout | undefined
let draining = false

function clearExternalRetries(): void {
    retryQueues.clear()
    if (retryTimer) clearInterval(retryTimer)
    retryTimer = undefined
}

function enqueueRetry(ns: string, list: 'end' | 'block', event: object): void {
    const queue = retryQueues.get(ns) ?? []
    if (queue.length >= RETRY_MAX_PER_NS) {
        incrCounter('ext_retry_dropped')
        return
    }
    queue.push({ list, event, at: Date.now() })
    retryQueues.set(ns, queue)
    if (!retryTimer) {
        retryTimer = setInterval(() => void drainRetries(), RETRY_INTERVAL_MS)
        retryTimer.unref()
    }
}

/** 환경마다 앞에서부터 보낸다. 한 건이 실패하면 그 환경은 다음 주기로 미룬다(순서 유지, 다른 환경은 계속). */
async function drainRetries(): Promise<void> {
    if (draining) return
    draining = true
    try {
        for (const [ns, queue] of retryQueues) {
            while (queue.length > 0) {
                const head = queue[0]
                if (Date.now() - head.at > RETRY_MAX_AGE_MS) {
                    queue.shift()
                    incrCounter('ext_retry_dropped')
                    continue
                }
                if (!(await pushOnce(ns, head.list, head.event))) break
                queue.shift()
            }
            if (queue.length === 0) retryQueues.delete(ns)
        }
    } catch {
        incrCounter('ext_retry_error')
    } finally {
        draining = false
        if (retryQueues.size === 0 && retryTimer) {
            clearInterval(retryTimer)
            retryTimer = undefined
        }
    }
}

/** 종료할 때 남은 이벤트를 최대 2초 동안 보낸다. 던지지 않는다. */
export async function flushExternalRetries(): Promise<void> {
    if (retryQueues.size === 0) return
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RETRY_FLUSH_MS)
    })
    try {
        await Promise.race([drainRetries(), deadline])
    } finally {
        if (timer) clearTimeout(timer)
    }
}

/**
 * 외부 호출자의 끝남(`buf:end`)·막힘(`buf:block`) 이벤트를 목록 끝에 넣는다. 넣었으면 true.
 * 실패·시간초과·목록 가득 참은 false(호출자는 응답을 바꾸지 않는다) — 켜진 환경이면 메모리 큐에 넣어 다시 보낸다.
 * 외부 호출자 전용 연결을 쓴다.
 */
export async function pushExternalEvent(ns: string, list: 'end' | 'block', event: object): Promise<boolean> {
    if (await pushOnce(ns, list, event)) return true
    try {
        const config = getConfig()
        if (config.enabled && isValidNs(ns) && Object.prototype.hasOwnProperty.call(config.redisUrls, ns)) enqueueRetry(ns, list, event)
    } catch {
        incrCounter('ext_retry_error')
    }
    return false
}
