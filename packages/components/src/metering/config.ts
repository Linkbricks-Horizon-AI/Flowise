export type MeteringStage = 'HOLD' | 'GATE'

export interface ClientRule {
    keyHashes: string[]
    metered: boolean
}

export interface MeteringConfig {
    enabled: boolean
    stage: MeteringStage
    clients: { vora?: ClientRule }
    /** 키 접두어(ns) → 차감 Redis 주소. 표에 없는 ns 의 요청은 Redis 에 닿지 않고 통과한다. */
    redisUrls: Readonly<Record<string, string>>
}

const DISABLED: MeteringConfig = { enabled: false, stage: 'HOLD', clients: {}, redisUrls: {} }
// 환경마다 다른 Redis 를 쓴다(스테이징 = 개발 KV, 운영 = 운영 KV). ns 는 VORA 가 보낸 헤더 `k` 의 `m:{env}`.
// 이름을 고정해 읽는다 — env 전체를 훑으면 호출마다 비용이 env 크기에 비례한다.
const REDIS_URL_ENVS = [
    ['m:stg', 'METERING_REDIS_URL_STG'],
    ['m:prd', 'METERING_REDIS_URL_PRD']
] as const
const KEY_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/

const warned = new Set<string>()
function warnOnce(reason: string) {
    if (warned.has(reason)) return
    warned.add(reason)
    console.warn(`[metering] disabled: ${reason}`)
}

function parseClients(raw: string | undefined): MeteringConfig['clients'] | null {
    if (!raw) return null
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return null
    }
    const vora = (parsed as { vora?: Partial<ClientRule> } | null)?.vora
    if (!vora || typeof vora !== 'object' || typeof vora.metered !== 'boolean') return null
    const hashes = vora.keyHashes
    if (!Array.isArray(hashes) || hashes.length === 0) return null
    if (!hashes.every((h) => typeof h === 'string' && KEY_HASH_PATTERN.test(h))) return null
    return { vora: { keyHashes: hashes, metered: vora.metered } }
}

function resolve(env: NodeJS.ProcessEnv): MeteringConfig {
    if (env.ENABLE_METERING !== 'true') return DISABLED
    const stage = env.METERING_STAGE
    if (stage !== 'HOLD' && stage !== 'GATE') {
        warnOnce('METERING_STAGE must be HOLD or GATE')
        return DISABLED
    }
    // 큐·캐시용 REDIS_URL / REDIS_HOST 로는 절대 대체하지 않는다.
    const redisUrls: Record<string, string> = {}
    for (const [ns, name] of REDIS_URL_ENVS) {
        const url = env[name]?.trim()
        if (url) redisUrls[ns] = url
    }
    if (Object.keys(redisUrls).length === 0) {
        warnOnce('METERING_REDIS_URL_STG and METERING_REDIS_URL_PRD are both missing')
        return DISABLED
    }
    const clients = parseClients(env.METERING_CLIENTS)
    if (!clients) {
        warnOnce('METERING_CLIENTS is missing or invalid')
        return DISABLED
    }
    return { enabled: true, stage, clients, redisUrls }
}

let memo: { raw: string; value: MeteringConfig } | undefined

/** env 는 읽는 시점에 해석한다 — 모듈 적재 시점에는 dotenv 가 아직 안 돌았을 수 있다. */
export function getConfig(env: NodeJS.ProcessEnv = process.env): MeteringConfig {
    if (env.ENABLE_METERING !== 'true') return DISABLED
    const raw = JSON.stringify([env.METERING_STAGE, ...REDIS_URL_ENVS.map(([, name]) => env[name]), env.METERING_CLIENTS])
    if (memo?.raw === raw) return memo.value
    const value = resolve(env)
    memo = { raw, value }
    return value
}

/** 테스트 전용 — 메모와 경고 중복 방지를 비운다. */
export function resetConfigState(): void {
    memo = undefined
    warned.clear()
}
