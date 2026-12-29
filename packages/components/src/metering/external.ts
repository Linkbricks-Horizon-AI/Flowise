import { createHash, timingSafeEqual } from 'crypto'
import { getConfig, type MeteringConfig } from './config'

/**
 * 외부 호출자(n8n 등) 입구 설정과 이벤트 모양. VORA 계약(meter-contract.v1.json `externalEvents`)의 거울이다.
 * `METERING_EXTERNAL_CALLERS_ENABLED=true` 가 아니면 이 모듈은 아무것도 등록하지 않는다 — 기존 동작과 100% 같다.
 */
export type ExternalCallerName = 'n8n' | 'vivi' | 'docs'
/** 장부(`usage_ledger.client`)에 남는 값. VORA DB 제약(`vora`·`vivi`·`docs`)과 같다. */
export type MeterClient = 'vora' | 'vivi' | 'docs'
const METER_CLIENTS: readonly string[] = ['vora', 'vivi', 'docs']
export const isMeterClient = (value: unknown): value is MeterClient => typeof value === 'string' && METER_CLIENTS.includes(value)

/** 호출자 → 장부 feature. 계약 `externalEvents.callerFeatures` 와 같아야 한다(FK-C10). */
export const EXTERNAL_CALLER_FEATURES = { n8n: 'AUTOMATION', vivi: 'VIVI', docs: 'DOCS' } as const
/** 호출자 → 장부 client. n8n 은 기존대로 `vora`(기능 AUTOMATION 으로 구분), VIVI·DOCS 는 자기 이름. */
export const EXTERNAL_CALLER_CLIENTS = { n8n: 'vora', vivi: 'vivi', docs: 'docs' } as const satisfies Record<
    ExternalCallerName,
    MeterClient
>
export const END_EVENT_FIELDS = ['v', 'step', 'attempt', 'd', 'u', 'caller', 'chatflowId', 'status', 'tools', 'ts'] as const
export const BLOCK_EVENT_FIELDS = ['v', 'u', 'caller', 'chatflowId', 'title', 'ts'] as const
export const END_STATUSES = ['OK', 'EMPTY', 'ERROR', 'STOPPED'] as const
export type EndStatus = (typeof END_STATUSES)[number]

const MAX_TITLE = 2000
// UTF-8 한 글자는 최대 4바이트 — 끊긴 글자는 `%XX` 를 최대 3개 떼면 사라진다.
const MAX_UTF8_CONTINUATION = 3
const MAX_TOOLS = 50
const MAX_TOOL_NAME = 100
const DEFAULT_MAX_CONCURRENT = 10
const MAX_CONCURRENT_LIMIT = 1000

export interface ExternalCallerEntry {
    caller: ExternalCallerName
    /** 이 호출자가 hold·장부에 남기는 client */
    client: MeterClient
    ns: string
    /** 소문자 hex sha256 배열 — 교체 중에는 새 key 와 옛 key 가 함께 있을 수 있다. */
    keyHashes: readonly string[]
    /** 이 key 로 부를 수 있는 chatflow id. 다른 chatflow 는 거절한다. */
    chatflows: readonly string[]
    /** true 면 0% 를 막고 차감한다. false(기본)면 SYS 모드 hold 로 기록만 한다. */
    charge: boolean
}

export interface ExternalConfig {
    enabled: boolean
    entries: readonly ExternalCallerEntry[]
    /** 이 프로세스에서 동시에 처리하는 외부 호출자 요청의 상한. */
    maxConcurrent: number
}

const DISABLED: ExternalConfig = { enabled: false, entries: [], maxConcurrent: DEFAULT_MAX_CONCURRENT }

const CALLERS = [
    {
        caller: 'n8n',
        environments: [
            {
                ns: 'm:stg',
                keys: 'METERING_N8N_KEY_HASHES_STG',
                chatflows: 'METERING_N8N_CHATFLOWS_STG',
                charge: 'METERING_N8N_CHARGE_STG'
            },
            { ns: 'm:prd', keys: 'METERING_N8N_KEY_HASHES_PRD', chatflows: 'METERING_N8N_CHATFLOWS_PRD', charge: 'METERING_N8N_CHARGE_PRD' }
        ]
    },
    {
        caller: 'vivi',
        environments: [
            {
                ns: 'm:stg',
                keys: 'METERING_VIVI_KEY_HASHES_STG',
                chatflows: 'METERING_VIVI_CHATFLOWS_STG',
                charge: 'METERING_VIVI_CHARGE_STG'
            },
            {
                ns: 'm:prd',
                keys: 'METERING_VIVI_KEY_HASHES_PRD',
                chatflows: 'METERING_VIVI_CHATFLOWS_PRD',
                charge: 'METERING_VIVI_CHARGE_PRD'
            }
        ]
    },
    {
        caller: 'docs',
        environments: [
            {
                ns: 'm:stg',
                keys: 'METERING_DOCS_KEY_HASHES_STG',
                chatflows: 'METERING_DOCS_CHATFLOWS_STG',
                charge: 'METERING_DOCS_CHARGE_STG'
            },
            {
                ns: 'm:prd',
                keys: 'METERING_DOCS_KEY_HASHES_PRD',
                chatflows: 'METERING_DOCS_CHATFLOWS_PRD',
                charge: 'METERING_DOCS_CHARGE_PRD'
            }
        ]
    }
] as const
const SWITCH = 'METERING_EXTERNAL_CALLERS_ENABLED'
const MAX_CONCURRENT_ENV = 'METERING_EXTERNAL_MAX_CONCURRENT'
const ENV_NAMES = [SWITCH, MAX_CONCURRENT_ENV, ...CALLERS.flatMap((c) => c.environments.flatMap((e) => [e.keys, e.chatflows, e.charge]))]
const HASH_PATTERN = /^(?:sha256:)?([0-9a-f]{64})$/i
const CHATFLOW_PATTERN = /^[\w-]{1,128}$/

const warned = new Set<string>()
function warnOnce(message: string) {
    if (warned.has(message)) return
    warned.add(message)
    console.warn(`[metering] ${message}`)
}

const splitList = (value: string | undefined): string[] =>
    (value ?? '')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)

interface RawEntry {
    caller: ExternalCallerName
    ns: string
    envName: string
    hashes: string[]
    chatflows: string[]
    charge: boolean
}

function readEntries(env: NodeJS.ProcessEnv, base: MeteringConfig): RawEntry[] {
    const entries: RawEntry[] = []
    for (const c of CALLERS) {
        for (const e of c.environments) {
            const rawHashes = splitList(env[e.keys])
            if (rawHashes.length === 0 && !env[e.chatflows]?.trim()) continue
            if (!Object.prototype.hasOwnProperty.call(base.redisUrls, e.ns)) {
                warnOnce(`${e.keys}: ${e.ns} has no metering Redis/VORA key — external ${c.caller} is not registered for it`)
                continue
            }
            const hashes = new Set<string>()
            for (const raw of rawHashes) {
                const hex = HASH_PATTERN.exec(raw)?.[1]?.toLowerCase()
                if (hex) hashes.add(hex)
                else warnOnce(`${e.keys} has an entry that is not a 64-hex sha256 — ignored`)
            }
            const chatflows = splitList(env[e.chatflows]).filter((id) => CHATFLOW_PATTERN.test(id))
            entries.push({
                caller: c.caller,
                ns: e.ns,
                envName: e.keys,
                hashes: [...hashes],
                chatflows,
                charge: env[e.charge] === 'true'
            })
        }
    }
    return entries
}

function resolve(env: NodeJS.ProcessEnv, base: MeteringConfig): ExternalConfig {
    const raw = Number(env[MAX_CONCURRENT_ENV])
    const maxConcurrent = Number.isInteger(raw) && raw >= 1 && raw <= MAX_CONCURRENT_LIMIT ? raw : DEFAULT_MAX_CONCURRENT
    if (env[MAX_CONCURRENT_ENV] && maxConcurrent !== raw) warnOnce(`${MAX_CONCURRENT_ENV} is invalid — using ${DEFAULT_MAX_CONCURRENT}`)
    const raws = readEntries(env, base)
    // 같은 해시가 두 환경 / VORA key 에 걸려 있으면 어느 장부에 기록할지 정할 수 없다 — 그 해시만 모든 곳에서 뺀다.
    const owners = new Map<string, Set<string>>()
    const own = (hash: string, owner: string) => owners.set(hash, (owners.get(hash) ?? new Set()).add(owner))
    for (const hash of Object.values(base.keyHashes)) own(hash, 'vora')
    for (const r of raws) for (const hash of r.hashes) own(hash, `${r.caller}:${r.ns}`)
    const entries: ExternalCallerEntry[] = []
    for (const r of raws) {
        const keyHashes = r.hashes.filter((h) => (owners.get(h)?.size ?? 0) === 1)
        if (keyHashes.length !== r.hashes.length)
            warnOnce(`${r.envName} shares a key hash with another environment or a VORA key — those hashes are disabled`)
        if (keyHashes.length === 0 || r.chatflows.length === 0) {
            warnOnce(`${r.envName} needs at least one valid key hash and one chatflow id — ${r.caller}/${r.ns} is not registered`)
            continue
        }
        entries.push({
            caller: r.caller,
            client: EXTERNAL_CALLER_CLIENTS[r.caller],
            ns: r.ns,
            keyHashes,
            chatflows: r.chatflows,
            charge: r.charge
        })
    }
    return { enabled: entries.length > 0, entries, maxConcurrent }
}

let memo: { raw: string; base: MeteringConfig; value: ExternalConfig } | undefined

/** 스위치가 꺼져 있으면 env 를 더 읽지 않는다(요청마다 호출되므로 꺼짐 비용 = 문자열 비교 1회). */
export function getExternalConfig(env: NodeJS.ProcessEnv = process.env): ExternalConfig {
    if (env[SWITCH] !== 'true') return DISABLED
    const base = getConfig(env)
    if (!base.enabled) return DISABLED
    const raw = JSON.stringify(ENV_NAMES.map((name) => env[name]))
    if (memo && memo.raw === raw && memo.base === base) return memo.value
    const value = resolve(env, base)
    memo = { raw, base, value }
    return value
}

/** 테스트 전용 */
export function resetExternalConfigState(): void {
    memo = undefined
    warned.clear()
}

/**
 * Bearer 가 등록된 외부 호출자 key 인가. 해시 하나와 비교하는 것이 아니라 등록된 전부와 상수시간으로 비교한다(맞은 곳에서 멈추지 않는다).
 * key 평문은 이 함수 밖으로 나가지 않는다.
 */
export function matchExternalCaller(bearer: string, env: NodeJS.ProcessEnv = process.env): ExternalCallerEntry | undefined {
    if (!bearer) return undefined
    const config = getExternalConfig(env)
    if (!config.enabled) return undefined
    const digest = createHash('sha256').update(bearer).digest()
    let matched: ExternalCallerEntry | undefined
    for (const entry of config.entries) {
        for (const hash of entry.keyHashes) {
            if (timingSafeEqual(Buffer.from(hash, 'hex'), digest)) matched = entry
        }
    }
    return matched
}

export interface EndEventInput {
    step: string
    /** `{attempt}.{nonce}` — 정산이 이긴 시도를 이 값으로 고른다. */
    attempt: string
    /** hold 날짜 `YYYY-MM-DD` */
    d: string
    u: string
    caller: ExternalCallerName
    chatflowId: string
    status: EndStatus
    tools: readonly string[]
    ts: number
}

/** 끝남 이벤트. 본문·질문·답변은 넣지 않는다 — 도구 이름만. */
export function buildEndEvent(input: EndEventInput) {
    const tools = [...new Set(input.tools.map((t) => t.trim().slice(0, MAX_TOOL_NAME)).filter(Boolean))].slice(0, MAX_TOOLS)
    return {
        v: 1 as const,
        step: input.step,
        attempt: input.attempt,
        d: input.d,
        u: input.u,
        caller: input.caller,
        chatflowId: input.chatflowId,
        status: input.status,
        tools,
        ts: input.ts
    }
}

export interface BlockEventInput {
    u: string
    caller: ExternalCallerName
    chatflowId: string
    ts: number
    /** `X-Vora-Title` 헤더 원문(퍼센트 인코딩 그대로). 디코딩은 VORA 가 한다. */
    title?: string
}

export interface BlockEvent {
    v: 1
    u: string
    caller: ExternalCallerName
    chatflowId: string
    title?: string
    ts: number
}

/**
 * 퍼센트 인코딩 값을 2,000자에서 자르되, 중간에 끊긴 `%XX` 조각을 떼어 디코딩되게 한다(한글은 글자당 9자).
 * 2,000자 이하는 그대로 둔다. 어떻게 해도 디코딩이 안 되면 단순히 자른 값을 쓴다.
 */
function cutEncodedTitle(title: string): string {
    if (title.length <= MAX_TITLE) return title
    const sliced = title.slice(0, MAX_TITLE)
    let candidate = sliced.replace(/%[0-9A-Fa-f]?$/, '')
    for (let i = 0; i <= MAX_UTF8_CONTINUATION; i++) {
        try {
            decodeURIComponent(candidate)
            return candidate
        } catch {
            candidate = candidate.replace(/%[0-9A-Fa-f]{2}$/, '')
        }
    }
    return sliced
}

export function buildBlockEvent(input: BlockEventInput): BlockEvent {
    const base = { v: 1 as const, u: input.u, caller: input.caller, chatflowId: input.chatflowId }
    const title = input.title === undefined ? undefined : cutEncodedTitle(input.title)
    return title ? { ...base, title, ts: input.ts } : { ...base, ts: input.ts }
}
