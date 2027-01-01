import { AsyncLocalStorage } from 'async_hooks'
import { randomBytes } from 'crypto'
import type { ExternalCallerName, MeterClient } from './external'

/** web → worker 로 job 데이터의 최상위 `metering` 칸에 실리는 문맥(평범한 JSON). `ns` 는 요청 시점의 헤더 `k` 로, 끝까지 같은 값을 쓴다. */
export interface MeteringJobContext {
    v: 1
    client: MeterClient
    step: string
    attempt: string
    nonce?: string
    user: string
    date: string
    feature: string
    mode: 'CHG' | 'SYS'
    cap: string
    child: boolean
    ns: string
    /** 외부 호출자(n8n 등)가 연 최상위 실행이면 호출자와 chatflow id. 있으면 끝날 때 `buf:end` 이벤트를 낸다. */
    external?: { caller: ExternalCallerName; chatflowId: string }
}

/**
 * `selfOrigin`: 이 실행을 받은 Flowise 서버의 origin. 자식 헤더(cap 포함)는 이 origin 으로 가는 요청에만 붙인다.
 * `sig`: 자식 요청 서명(`childSig`). 이 프로세스의 env 로 만들고, 없으면 자식 헤더를 붙이지 않는다. 둘 다 job 데이터에는 싣지 않는다.
 */
export type MeteringRuntimeContext = MeteringJobContext & { nonce: string; selfOrigin?: string; sig?: string }

/** URL 의 origin. 틀린 URL 이면 undefined. */
export function originOf(url: string | undefined): string | undefined {
    if (!url) return undefined
    try {
        return new URL(url).origin
    } catch {
        return undefined
    }
}

// 같은 프로세스에서 모듈이 두 번 적재돼도 ALS 가 하나이도록 globalThis 에 둔다. 처음 쓸 때 만든다(적재 시 부작용 없음).
const ALS_KEY = Symbol.for('flowise.metering.als')
type Store = AsyncLocalStorage<MeteringRuntimeContext>
const holder = globalThis as unknown as Record<symbol, Store | undefined>

export function runWithContext<T>(ctx: MeteringRuntimeContext, fn: () => T): T {
    const als = (holder[ALS_KEY] ??= new AsyncLocalStorage<MeteringRuntimeContext>())
    return als.run(ctx, fn)
}

/** 문맥이 없으면 undefined. ALS 를 만들지 않는다. */
export function getContext(): MeteringRuntimeContext | undefined {
    return holder[ALS_KEY]?.getStore()
}

/** 자식 흐름 요청 헤더. 문맥이나 서명이 없으면 `{}` — 서명 없는 자식 헤더는 gate 가 어차피 버린다. */
export function childHeaders(): Record<string, string> {
    const ctx = getContext()
    if (!ctx?.sig) return {}
    return {
        'x-meter-step': ctx.step,
        'x-meter-cap': ctx.cap,
        'x-meter-attempt': `${ctx.attempt}.${ctx.nonce}`,
        // 자식 입구가 hold 키를 만들 접두어. 요청 시점의 헤더 k 와 같은 값이다.
        'x-meter-ns': ctx.ns,
        'x-meter-sig': ctx.sig
    }
}

const METER_HEADER_PREFIX = /^x-meter-/i

/**
 * 자식 요청 헤더에 x-meter-* 5개를 맨 끝에 붙인다. 단 `targetUrl` 이 이 실행을 받은 서버와 같은 origin 일 때만이다. 사용자가 넣은 `x-meter-*` 는 대소문자 변형까지 모두 지운다 —
 * `X-Meter-Cap` 와 `x-meter-cap` 가 따로 남으면 전송 시 "evil, real" 로 합쳐질 수 있다.
 * 문맥이 없으면 입력 객체를 그대로(같은 참조) 돌려준다 — 기존 요청과 같은 바이트.
 */
export function withChildHeaders<T extends Record<string, string>>(headers: T, targetUrl: string): Record<string, string> {
    const ctx = getContext()
    if (!ctx) return headers
    const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => !METER_HEADER_PREFIX.test(name)))
    // cap 은 비밀값이라 다른 서버로 보내지 않는다. 그 자식의 비용은 기록되지 않는다(fail-open).
    const target = originOf(targetUrl)
    if (!ctx.selfOrigin || target !== ctx.selfOrigin) return kept
    return { ...kept, ...childHeaders() }
}

export const generateCap = () => randomBytes(16).toString('hex')
export const generateNonce = () => randomBytes(6).toString('hex')
