import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { metering } from 'flowise-components'
import { setRequestContext } from './requestContext'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CAP_PATTERN = /^[0-9a-f]{32}$/
const ADMIT_OK: string[] = ['PASS', 'ADMITTED', 'NOKEY']
// 외부 호출자 실행은 재시도 개념이 없다 — 시도 id 는 고정이고, 구분은 실행마다 새로 만드는 nonce 가 한다.
const EXTERNAL_ATTEMPT = 'x1'

// 이 프로세스에서 진행 중인 외부 호출자 요청 수. VORA 경로와 따로 센다.
let inflight = 0

const headerValue = (req: Request, name: string): string | undefined => {
    const v = req.headers[name]
    return typeof v === 'string' ? v : undefined
}

// validateKey.ts 와 같은 방식으로 Bearer 를 뽑는다.
const bearerOf = (req: Request): string => (headerValue(req, 'authorization') ?? '').split('Bearer ').pop() ?? ''

/**
 * 등록된 외부 호출자 key 로 온 요청인가. 스위치가 꺼져 있으면 해시를 계산하지 않고 undefined 다 —
 * 그 경우 gate 는 기존과 똑같이 동기 통과한다.
 */
export function externalCallerOf(req: Request): metering.ExternalCallerEntry | undefined {
    if (process.env.METERING_EXTERNAL_CALLERS_ENABLED !== 'true') return undefined
    const bearer = bearerOf(req)
    return bearer ? metering.matchExternalCaller(bearer) : undefined
}

const reject = (res: Response, status: number, code: string) => {
    res.status(status).json({ error: code, code })
}

const isGone = (res: Response) => res.destroyed || res.socket?.destroyed || res.writableEnded

function acquireSlot(res: Response): boolean {
    if (inflight >= metering.getExternalConfig().maxConcurrent) return false
    inflight++
    let released = false
    res.once('close', () => {
        if (released) return
        released = true
        inflight--
    })
    return true
}

async function blockedEvent(entry: metering.ExternalCallerEntry, user: string, chatflowId: string, title: string | undefined) {
    const event = metering.buildBlockEvent({ u: user, caller: entry.caller, chatflowId, ts: Date.now(), title })
    try {
        await metering.pushExternalEvent(entry.ns, 'block', event)
    } catch {
        metering.incrCounter('ext_block_event_error')
    }
}

async function admitExternal(entry: metering.ExternalCallerEntry, user: string, chatflowId: string) {
    const mode = entry.charge ? 'CHG' : 'SYS'
    const step = `${metering.EXTERNAL_STEP_PREFIX}${entry.caller}:${randomUUID()}`
    const date = metering.kstDate(new Date())
    const feature = metering.EXTERNAL_CALLER_FEATURES[entry.caller]
    // fx·mult 는 자리표시자다 — 환율·배율은 정산 때 VORA 가 정한다. 차감 끔(SYS)은 retry=true 로 잔량으로 막지 않는다.
    const result = await metering.admit({
        ns: entry.ns,
        step,
        user,
        date,
        client: entry.client,
        metered: true,
        mode,
        fx: '1',
        mult: 1000,
        feature,
        retry: !entry.charge,
        cap: metering.generateCap()
    })
    const context: metering.MeteringJobContext = {
        v: 1,
        client: entry.client,
        step,
        attempt: EXTERNAL_ATTEMPT,
        user,
        date,
        feature,
        mode,
        cap: result?.cap ?? '',
        child: false,
        ns: entry.ns,
        external: { caller: entry.caller, chatflowId }
    }
    return { result, context }
}

/** 외부 호출자 key 로 온 요청의 입구. 이 요청의 `x-vora-meter`·`x-meter-*` 헤더는 읽지 않는다 — 호출자는 key 로만 정해진다. */
export async function handleExternal(req: Request, res: Response, next: NextFunction, entry: metering.ExternalCallerEntry) {
    const chatflowId = typeof req.params?.id === 'string' ? req.params.id : ''
    if (!entry.chatflows.includes(chatflowId)) {
        metering.incrCounter('ext_chatflow_forbidden')
        return reject(res, 403, 'EXTERNAL_CHATFLOW_FORBIDDEN')
    }
    // 본문 파싱 중 이미 끊긴 요청은 'close' 가 지나갔다 — 슬롯을 잡으면 영구히 새므로 잡지 않는다.
    if (isGone(res)) return
    if (!acquireSlot(res)) {
        metering.incrCounter('ext_concurrency_exceeded')
        return reject(res, 429, 'EXTERNAL_CONCURRENCY_EXCEEDED')
    }
    const rawUser = headerValue(req, 'x-vora-user')
    if (rawUser === undefined || !UUID_PATTERN.test(rawUser)) {
        if (entry.charge) {
            metering.incrCounter('ext_user_invalid')
            return reject(res, 400, 'METER_USER_REQUIRED')
        }
        metering.incrCounter('ext_user_missing')
        return next()
    }
    const user = rawUser.toLowerCase()
    try {
        const { result, context } = await admitExternal(entry, user, chatflowId)
        if (isGone(res)) return
        if (!result) {
            metering.incrCounter('ext_admit_unavailable')
        } else if (result.code === 'BLOCKED' && entry.charge) {
            await blockedEvent(entry, user, chatflowId, headerValue(req, 'x-vora-title'))
            metering.incrCounter('ext_blocked')
            if (isGone(res)) return
            return reject(res, 403, 'DAILY_USAGE_EXHAUSTED')
        } else if (ADMIT_OK.includes(result.code) && CAP_PATTERN.test(result.cap)) {
            setRequestContext(req, context)
        }
    } catch {
        metering.incrCounter('gate_error')
    }
    if (!isGone(res)) next()
}
