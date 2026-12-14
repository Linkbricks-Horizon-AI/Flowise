export type MeteringStage = 'HOLD' | 'GATE'

export interface MeteringConfig {
    enabled: boolean
    stage: MeteringStage
    /**
     * 키 접두어(ns) → 그 환경 VORA key 의 sha256(소문자 hex 64자리). 그 환경 장부에는 이 key 로 온 요청만 기록한다
     * (스테이징 key 로 운영 장부를 건드릴 수 없다). 주소와 해시가 둘 다 있는 환경만 들어 있다.
     */
    keyHashes: Readonly<Record<string, string>>
    /** 키 접두어(ns) → 차감 Redis 주소. 표에 없는 ns 의 요청은 Redis 에 닿지 않고 통과한다. */
    redisUrls: Readonly<Record<string, string>>
}

const DISABLED: MeteringConfig = { enabled: false, stage: 'HOLD', keyHashes: {}, redisUrls: {} }
// 환경마다 Redis 와 VORA key 를 1:1 로 둔다(스테이징 = 개발 KV + 스테이징 key, 운영 = 운영 KV + 운영 key).
// ns 는 VORA 가 보낸 헤더 `k` 의 `m:{env}`. 이름을 고정해 읽는다 — env 전체를 훑으면 호출마다 비용이 env 크기에 비례한다.
const ENVIRONMENTS = [
    { ns: 'm:stg', url: 'METERING_REDIS_URL_STG', keyHash: 'METERING_VORA_KEY_HASH_STG' },
    { ns: 'm:prd', url: 'METERING_REDIS_URL_PRD', keyHash: 'METERING_VORA_KEY_HASH_PRD' }
] as const
const ENV_NAMES = ENVIRONMENTS.flatMap((e) => [e.url, e.keyHash])
// 64자리 hex. `sha256:` 접두어는 있어도 된다.
const KEY_HASH_PATTERN = /^(?:sha256:)?([0-9a-f]{64})$/i

const warned = new Set<string>()
function warnOnce(message: string) {
    if (warned.has(message)) return
    warned.add(message)
    console.warn(`[metering] ${message}`)
}

/** 한 환경의 주소·해시. 둘 다 맞을 때만 값을 돌려주고, 하나만 있거나 해시가 틀리면 경고만 남긴다(그 환경은 기록하지 않음). */
function resolveEnvironment(env: NodeJS.ProcessEnv, e: (typeof ENVIRONMENTS)[number]): { url: string; keyHash: string } | null {
    const url = env[e.url]?.trim()
    const rawHash = env[e.keyHash]?.trim()
    if (!url && !rawHash) return null
    const keyHash = rawHash ? KEY_HASH_PATTERN.exec(rawHash)?.[1]?.toLowerCase() : undefined
    if (rawHash && !keyHash) {
        warnOnce(`${e.keyHash} must be the 64-hex sha256 of the VORA key — ${e.ns} is not metered`)
        return null
    }
    if (!url || !keyHash) {
        warnOnce(`${e.ns} needs both ${e.url} and ${e.keyHash} — ${e.ns} is not metered`)
        return null
    }
    return { url, keyHash }
}

function resolve(env: NodeJS.ProcessEnv): MeteringConfig {
    if (env.ENABLE_METERING !== 'true') return DISABLED
    const stage = env.METERING_STAGE
    if (stage !== 'HOLD' && stage !== 'GATE') {
        warnOnce('disabled: METERING_STAGE must be HOLD or GATE')
        return DISABLED
    }
    // 큐·캐시용 REDIS_URL / REDIS_HOST 로는 절대 대체하지 않는다.
    const redisUrls: Record<string, string> = {}
    const keyHashes: Record<string, string> = {}
    for (const e of ENVIRONMENTS) {
        const resolved = resolveEnvironment(env, e)
        if (!resolved) continue
        redisUrls[e.ns] = resolved.url
        keyHashes[e.ns] = resolved.keyHash
    }
    if (Object.keys(redisUrls).length === 0) {
        warnOnce('disabled: no environment has both METERING_REDIS_URL_<ENV> and METERING_VORA_KEY_HASH_<ENV>')
        return DISABLED
    }
    return { enabled: true, stage, keyHashes, redisUrls }
}

let memo: { raw: string; value: MeteringConfig } | undefined

/** env 는 읽는 시점에 해석한다 — 모듈 적재 시점에는 dotenv 가 아직 안 돌았을 수 있다. */
export function getConfig(env: NodeJS.ProcessEnv = process.env): MeteringConfig {
    if (env.ENABLE_METERING !== 'true') return DISABLED
    const raw = JSON.stringify([env.METERING_STAGE, ...ENV_NAMES.map((name) => env[name])])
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
