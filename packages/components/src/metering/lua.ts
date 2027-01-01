import type { MeterClient } from './external'
import { generateCap } from './context'
import { kstHourKey, meterKeys } from './keys'

// Flowise 가 소유하는 두 Lua. KEYS·ARGV 순서와 반환 코드는 VORA 계약(meter-contract.v1.json)을 그대로 따른다.
// 바꾸면 계약 테스트(FK-C09)가 깨진다 — 계획서와 계약 검토가 필요하다는 신호다.

export const ADMIT_CODES = ['PASS', 'ADMITTED', 'BLOCKED', 'NOKEY'] as const
export const CALL_CODES = ['OK', 'DUP', 'ORPHAN'] as const
export const HOLD_FIELDS = ['u', 'd', 'g', 'cl', 'f', 'mode', 'fx', 'm', 'cap', 'nokey'] as const
/** call Lua 가 올리는 지표. 계약 `metrics` 의 부분집합이어야 한다. */
export const METER_METRICS_USED = ['nocost', 'orphan', 'dup', 'buf_drop'] as const

export const METER_ARGV_ORDER = {
    admit: {
        keys: ['hold', 'bal', 'holds'],
        argv: ['step', 'u', 'd', 'client', 'metered', 'mode', 'fx', 'm', 'f', 'cap', 'retry', 'holdTtl']
    },
    call: {
        keys: ['hold', 'bufCall', 'metrics'],
        argv: ['step', 'attempt', 'callId', 'costNano', 'status', 'model', 'tokens', 'ts']
    }
} as const

export const HOLD_TTL_SEC = { CHG: 86400, SYS: 7200 } as const

export const ADMIT_LUA = `
local hold, bal, holds = KEYS[1], KEYS[2], KEYS[3]
local step, u, d, client, metered, mode = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6]
local fx, m, f, cap, retry, holdTtl = ARGV[7], ARGV[8], ARGV[9], ARGV[10], ARGV[11], ARGV[12]

if redis.call('EXISTS', hold) == 1 then
  return {'PASS', redis.call('HGET', hold, 'cap') or ''}
end

local function createHold(g, nokey)
  redis.call('HSET', hold, 'u', u, 'd', d, 'g', g, 'cl', client, 'f', f, 'mode', mode, 'fx', fx, 'm', m, 'cap', cap, 'nokey', nokey)
  redis.call('EXPIRE', hold, tonumber(holdTtl))
  if mode == 'CHG' then
    local t = redis.call('TIME')
    local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
    redis.call('ZADD', holds, string.format('%.0f', nowMs + tonumber(holdTtl) * 1000), step)
  end
end

if redis.call('EXISTS', bal) == 0 then
  createHold('0', '1')
  return {'NOKEY', cap}
end

local r = tonumber(redis.call('HGET', bal, 'r')) or 0
-- SYS(무차감 시스템 호출)는 잔량이 0%여도 막지 않는다. 게이트도 SYS 에는 retry=1 을 보내지만 Lua 에서도 한 번 더 지킨다.
if r <= 0 and metered == '1' and retry ~= '1' and mode ~= 'SYS' then
  return {'BLOCKED', ''}
end
if metered ~= '1' then
  return {'PASS', ''}
end

createHold(redis.call('HGET', bal, 'g') or '0', '0')
return {'ADMITTED', cap}
`

export const CALL_LUA = `
local hold, bufCall, metrics = KEYS[1], KEYS[2], KEYS[3]
local step, attempt, callId, costNano, status, model, tokens, ts = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6], ARGV[7], ARGV[8]
local BUF_MAX = 300000
local TTL3D = 259200

local function metric(field)
  redis.pcall('HINCRBY', metrics, field, 1)
  redis.pcall('EXPIRE', metrics, TTL3D)
end
local function orNull(v)
  if v == nil or v == false or v == '' then return cjson.null end
  return v
end

local h = redis.call('HMGET', hold, 'mode', 'u', 'd', 'cl', 'f')
local mode = h[1]
local a, nonce = string.match(attempt, '^(.*)%.([^.]*)$')
if a == nil then a = attempt; nonce = '' end

local cost = nil
if costNano ~= '' and #costNano <= 16 and string.match(costNano, '^%d+$') then cost = costNano end
local ti, to = string.match(tokens, '^(%d+),(%d+)$')

local function pushEvent(orphan)
  local len = redis.call('LLEN', bufCall)
  if len >= BUF_MAX then
    metric('buf_drop')
    return len
  end
  local event = {
    v = 1, step = step, a = a, n = nonce, call = callId,
    cost = cost and tonumber(cost) or cjson.null, st = status, model = model,
    ti = ti and tonumber(ti) or cjson.null, to = to and tonumber(to) or cjson.null, ts = tonumber(ts),
    u = orNull(h[2]), d = orNull(h[3]), cl = orNull(h[4]), f = orNull(h[5]), mode = orNull(h[1]), orphan = orphan
  }
  return redis.call('RPUSH', bufCall, cjson.encode(event))
end

if not mode then
  metric('orphan')
  return {'ORPHAN', pushEvent(1)}
end

if cost == nil then metric('nocost') end

if mode == 'CHG' then
  if redis.call('HSETNX', hold, 'k:' .. callId, '1') == 0 then
    metric('dup')
    return {'DUP', redis.call('LLEN', bufCall)}
  end
  redis.call('HINCRBY', hold, 'c:' .. attempt, cost or '0')
  redis.call('HSET', hold, 'n:' .. a, nonce)
end

return {'OK', pushEvent(0)}
`

export interface AdmitArgs {
    ns: string
    step: string
    user: string
    date: string
    client: MeterClient
    metered: boolean
    mode: 'CHG' | 'SYS'
    fx: string
    mult: number
    feature: string
    retry: boolean
    cap?: string
}

export interface CallArgs {
    ns: string
    step: string
    /** `{attemptId}.{nonce}` */
    attempt: string
    callId: string
    /** `^\d{1,16}$` 또는 '' */
    costNano: string
    status: 'OK' | 'ERROR'
    model: string
    /** `"{in},{out}"` 또는 '' */
    tokens: string
    ts: number
}

export interface Invocation {
    keys: string[]
    argv: string[]
}

const byOrder = (order: readonly string[], values: Record<string, string>) => order.map((name) => values[name])

/** ns 가 틀리면 meterKeys 가 던진다 — 호출자(redis.ts)는 그 전에 isValidNs 로 걸러 Redis 에 닿지 않게 한다. */
export function admitInvocation(a: AdmitArgs): Invocation {
    const keys = meterKeys(a.ns)
    const named: Record<string, string> = {
        step: a.step,
        u: a.user,
        d: a.date,
        client: a.client,
        metered: a.metered ? '1' : '0',
        mode: a.mode,
        fx: a.fx,
        m: String(a.mult),
        f: a.feature,
        cap: a.cap ?? generateCap(),
        retry: a.retry ? '1' : '0',
        holdTtl: String(HOLD_TTL_SEC[a.mode])
    }
    const keyNames: Record<string, string> = { hold: keys.hold(a.step), bal: keys.bal(a.user, a.date), holds: keys.holds() }
    return { keys: byOrder(METER_ARGV_ORDER.admit.keys, keyNames), argv: byOrder(METER_ARGV_ORDER.admit.argv, named) }
}

export function callInvocation(c: CallArgs): Invocation {
    const keys = meterKeys(c.ns)
    const named: Record<string, string> = {
        step: c.step,
        attempt: c.attempt,
        callId: c.callId,
        costNano: c.costNano,
        status: c.status,
        model: c.model,
        tokens: c.tokens,
        ts: String(c.ts)
    }
    const keyNames: Record<string, string> = {
        hold: keys.hold(c.step),
        bufCall: keys.bufCall(),
        metrics: keys.metrics(kstHourKey(new Date(c.ts)))
    }
    return { keys: byOrder(METER_ARGV_ORDER.call.keys, keyNames), argv: byOrder(METER_ARGV_ORDER.call.argv, named) }
}
