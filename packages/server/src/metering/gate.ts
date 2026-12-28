import { createHash, timingSafeEqual } from 'crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { metering } from 'flowise-components'
import { externalCallerOf, handleExternal } from './externalGate'
import { setRequestContext } from './requestContext'

const CAP_PATTERN = /^[0-9a-f]{32}$/
const STEP_FORBIDDEN = 'METER_STEP_FORBIDDEN'
const ADMIT_OK: string[] = ['PASS', 'ADMITTED', 'NOKEY']

const headerValue = (req: Request, name: string): string | undefined => {
    const v = req.headers[name]
    return typeof v === 'string' ? v : undefined
}

// validateKey.ts 와 같은 방식으로 Bearer 를 뽑는다.
const bearerOf = (req: Request): string => {
    const auth = headerValue(req, 'authorization') ?? ''
    return auth.split('Bearer ').pop() ?? ''
}

/** 이 환경(ns) 의 VORA key 로 온 요청인가. 다른 환경의 key 는 이 환경 장부에 기록하지 않는다. */
const isVoraKeyFor = (req: Request, config: metering.MeteringConfig, ns: string): boolean => {
    const expected = Object.prototype.hasOwnProperty.call(config.keyHashes, ns) ? config.keyHashes[ns] : undefined
    const bearer = bearerOf(req)
    if (!expected || !bearer) return false
    return createHash('sha256').update(bearer).digest('hex') === expected
}

type Decision =
    | { kind: 'pass' }
    | { kind: 'context'; ctx: metering.MeteringJobContext }
    | { kind: 'block' }
    // 외부 호출자 스텝(`ext:`)을 VORA 경로·서명 없는 자식 헤더로 보냈다 — Flowise 만 발급할 수 있는 스텝이다.
    | { kind: 'forged' }
const PASS: Decision = { kind: 'pass' }
const isExternalStep = (step: string) => step.startsWith(metering.EXTERNAL_STEP_PREFIX)

async function decideTop(req: Request, raw: string): Promise<Decision> {
    const config = metering.getConfig()
    const h = metering.parseMeterHeader(raw)
    if (!h) {
        metering.incrCounter('skip_invalid_header')
        return PASS
    }
    if (!isVoraKeyFor(req, config, h.ns)) {
        metering.incrCounter('skip_foreign_key')
        return PASS
    }
    if (isExternalStep(h.s)) {
        metering.incrCounter('ext_step_forged')
        return { kind: 'forged' }
    }
    const mode = h.p === 'SYSTEM' ? 'SYS' : 'CHG'
    // retry=true 면 Lua 가 막음(③)만 건너뛰고 hold 는 만든다. HOLD 단계와 시스템 경로(SYS, 무차감)는 잔량으로 막지 않는다.
    const retry = config.stage === 'HOLD' || mode === 'SYS' ? true : h.r === 1
    const result = await metering.admit({
        ns: h.ns,
        step: h.s,
        user: h.u,
        date: h.d,
        client: 'vora',
        metered: true,
        mode,
        fx: h.fx,
        mult: h.m,
        feature: h.f,
        retry,
        cap: metering.generateCap()
    })
    if (!result) return PASS
    if (result.code === 'BLOCKED') return config.stage === 'GATE' && mode === 'CHG' ? { kind: 'block' } : PASS
    if (result.code === 'PASS' && !result.cap) return PASS
    if (!ADMIT_OK.includes(result.code) || !CAP_PATTERN.test(result.cap)) return PASS
    return {
        kind: 'context',
        ctx: {
            v: 1,
            client: 'vora',
            step: h.s,
            attempt: h.a,
            user: h.u,
            date: h.d,
            feature: h.f,
            mode,
            cap: result.cap,
            child: false,
            ns: h.ns
        }
    }
}

/** 부모가 이 환경 key 해시로 만든 서명인가. Redis 에 가기 전에 본다 — 틀리면 미터링 Redis 0회. */
const isSignedChild = (config: metering.MeteringConfig, child: metering.ParsedChildHeaders): boolean => {
    const keyHash = Object.prototype.hasOwnProperty.call(config.keyHashes, child.ns) ? config.keyHashes[child.ns] : undefined
    if (!keyHash) return false
    const expected = Buffer.from(metering.childSig(keyHash, child.ns, child.step, child.cap))
    const actual = Buffer.from(child.sig)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
}

async function decideChild(req: Request): Promise<Decision> {
    const child = metering.parseChildHeaders(req.headers)
    if (!child) {
        metering.incrCounter('child_header_invalid')
        return PASS
    }
    if (!isSignedChild(metering.getConfig(), child)) {
        metering.incrCounter('child_sig_invalid')
        if (isExternalStep(child.step)) {
            metering.incrCounter('ext_step_forged')
            return { kind: 'forged' }
        }
        return PASS
    }
    // hold 가 없거나 cap 이 다르면 lookupChild 가 child_cap_mismatch, Redis 실패는 lookup_fail 로 센다.
    const parent = await metering.lookupChild(child.ns, child.step, child.cap)
    if (!parent) return PASS
    return { kind: 'context', ctx: { ...parent, attempt: child.attempt, nonce: child.nonce, child: true } }
}

/**
 * 예측 API 입구. 헤더가 없으면 동기 next() 한 번으로 끝난다(I/O·await·해시 없음).
 * 모든 실패는 통과(fail-open)이고, 403 은 GATE 단계의 BLOCKED 일 때만 나가며 controller(SSE 헤더) 앞이다.
 */
export function createGate(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        const external = externalCallerOf(req)
        if (external) {
            void handleExternal(req, res, next, external)
            return
        }
        const raw = headerValue(req, metering.METER_HEADER_NAME)
        const step = headerValue(req, 'x-meter-step')
        if (raw === undefined && step === undefined) return next()
        void decide(req, raw).then((decision) => {
            // admit 를 기다리는 사이 클라이언트가 끊겼으면 아무것도 하지 않는다(요청은 이미 소켓과 함께 끝났다).
            if (res.destroyed || res.socket?.destroyed || res.writableEnded) return
            if (decision.kind === 'block') {
                res.status(403).json({ error: 'DAILY_USAGE_EXHAUSTED', code: 'DAILY_USAGE_EXHAUSTED' })
                return
            }
            if (decision.kind === 'forged') {
                res.status(400).json({ error: STEP_FORBIDDEN, code: STEP_FORBIDDEN })
                return
            }
            if (decision.kind === 'context') setRequestContext(req, decision.ctx)
            next()
        })
    }
}

async function decide(req: Request, raw: string | undefined): Promise<Decision> {
    try {
        if (!metering.getConfig().enabled) return PASS
        if (raw !== undefined) return await decideTop(req, raw)
        return await decideChild(req)
    } catch {
        metering.incrCounter('gate_error')
        return PASS
    }
}
