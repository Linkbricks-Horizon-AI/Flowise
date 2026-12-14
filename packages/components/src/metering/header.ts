import { createHmac } from 'crypto'
import { isValidNs } from './keys'

export const METER_HEADER_NAME = 'x-vora-meter'
export const METER_HEADER_FIELDS = ['v', 'u', 's', 'a', 'd', 'f', 'p', 'fx', 'm', 'r', 'k'] as const
export const METER_HEADER_MAX_BYTES = 1024
const MAX_MULT = 999999999999999

export interface ParsedMeterHeader {
    v: 1
    u: string
    s: string
    a: string
    d: string
    f: string
    p: 'USER' | 'SYSTEM'
    fx: string
    m: number
    r: 0 | 1
    ns: string
}

const str = (value: unknown, pattern: RegExp): string | null => (typeof value === 'string' && pattern.test(value) ? value : null)

/**
 * `x-vora-meter` 헤더 파서. 틀리면 null — 호출자는 미터링 없이 통과시킨다(fail-open).
 * 모든 필드가 필수이고, 모르는 필드는 무시한다. `k` 는 `^m:[a-z]{2,8}$` 여야 하며 `ns` 로 돌려준다.
 */
export function parseMeterHeader(raw: unknown): ParsedMeterHeader | null {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > METER_HEADER_MAX_BYTES) return null
    let json: unknown
    try {
        json = JSON.parse(raw)
    } catch {
        return null
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null
    const h = json as Record<string, unknown>

    const u = str(h.u, /^[0-9A-Za-z-]{1,64}$/)
    const s = str(h.s, /^[A-Za-z0-9:_.-]{1,160}$/)
    const a = str(h.a, /^[0-9A-Za-z-]{1,64}$/)
    const d = str(h.d, /^\d{4}-\d{2}-\d{2}$/)
    const f = str(h.f, /^[A-Za-z0-9_:-]{1,64}$/)
    const fx = str(h.fx, /^\d{1,10}(\.\d{0,6})?$/)
    const p = h.p === 'USER' || h.p === 'SYSTEM' ? h.p : null
    const m = typeof h.m === 'number' && Number.isSafeInteger(h.m) && h.m >= 1 && h.m <= MAX_MULT ? h.m : null
    const r = h.r === 0 || h.r === 1 ? h.r : null
    const ns = isValidNs(h.k) ? h.k : null

    if (h.v !== 1 || !u || !s || !a || !d || !f || !fx || !p || m === null || r === null || !ns) return null
    return { v: 1, u, s, a, d, f, p, fx, m, r, ns }
}

export const CHILD_HEADER_NAMES = ['x-meter-step', 'x-meter-cap', 'x-meter-attempt', 'x-meter-ns', 'x-meter-sig'] as const

/**
 * 자식 요청 서명. 그 환경 VORA key 의 sha256 으로 (ns, step, cap) 을 HMAC 한다 — gate 가 Redis 에 가기 전에 확인해,
 * VORA key 재료가 없는 요청은 최상위와 마찬가지로 미터링 Redis 에 닿지 못한다. ns 가 들어가므로 해시가 같아도 환경끼리 섞이지 않는다.
 */
export function childSig(keyHash: string, ns: string, step: string, cap: string): string {
    return createHmac('sha256', keyHash).update(`child/v1\n${ns}\n${step}\n${cap}`).digest('hex')
}

export interface ParsedChildHeaders {
    step: string
    cap: string
    attempt: string
    nonce: string
    ns: string
    sig: string
}

type HeaderBag = Record<string, string | string[] | undefined>

/**
 * 자식 흐름 요청의 `x-meter-*` 5개. 하나라도 없거나 형식이 틀리면 null(문맥 없이 통과, Redis 0회).
 * 판정은 하지 않는다 — 서명은 gate 가, cap 이 hold 와 맞는지는 lookupChild 가 본다.
 */
export function parseChildHeaders(headers: HeaderBag): ParsedChildHeaders | null {
    const one = (name: string) => (typeof headers[name] === 'string' ? (headers[name] as string) : null)
    const step = str(one('x-meter-step'), /^[A-Za-z0-9:_.-]{1,160}$/)
    const cap = str(one('x-meter-cap'), /^[0-9a-f]{32}$/)
    const attempt = /^([0-9A-Za-z-]{1,64})\.([0-9a-z]{1,32})$/.exec(one('x-meter-attempt') ?? '')
    const k = one('x-meter-ns')
    const ns = isValidNs(k) ? k : null
    const sig = str(one('x-meter-sig'), /^[0-9a-f]{64}$/)
    if (!step || !cap || !attempt || !ns || !sig) return null
    return { step, cap, attempt: attempt[1], nonce: attempt[2], ns, sig }
}
