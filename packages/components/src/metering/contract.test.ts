import { createHash } from 'crypto'
import contract from './__fixtures__/meter-contract.v1.json'
import {
    ADMIT_CODES,
    ADMIT_LUA,
    CALL_CODES,
    CALL_LUA,
    HOLD_FIELDS,
    METER_ARGV_ORDER,
    METER_METRICS_USED,
    admitInvocation,
    callInvocation
} from './lua'
import { EXTERNAL_STEP_PREFIX, METER_NS, kstDate, kstHourKey, meterKeys } from './keys'
import {
    END_EVENT_FIELDS,
    BLOCK_EVENT_FIELDS,
    END_STATUSES,
    EXTERNAL_CALLER_CLIENTS,
    EXTERNAL_CALLER_FEATURES,
    buildEndEvent
} from './external'
import { generateNonce } from './context'
import { METER_HEADER_FIELDS, METER_HEADER_NAME, parseMeterHeader } from './header'

// 이 사본은 VORA 계약(meter-contract.v1.json)의 복사본이다. 어느 쪽이든 바뀌면 FK-C01 이 깨져 양쪽 검토를 강제한다.
// 고정값은 VORA 계약에 externalEvents(끝남·막힘)가 더해진 판의 canonical sha256 이다.
const CONTRACT_CANONICAL_SHA256 = '7fed0c23321fd71fe562408414389f29df6b65aa43fb5ec05e8656ade0d9cdfb'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const canonicalize = (value: unknown): unknown =>
    Array.isArray(value)
        ? value.map(canonicalize)
        : value && typeof value === 'object'
        ? Object.fromEntries(
              Object.keys(value as Record<string, unknown>)
                  .sort()
                  .map((k) => [k, canonicalize((value as Record<string, unknown>)[k])])
          )
        : value
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name])

describe('metering contract (FK-C)', () => {
    it('FK-C01: canonical sha256 of the contract copy is pinned', () => {
        expect(sha256(JSON.stringify(canonicalize(contract)))).toBe(CONTRACT_CANONICAL_SHA256)
    })

    it('FK-C02: key templates for bal/hold/holds/bufCall/metrics match the JSON for any ns', () => {
        for (const ns of ['m:stg', 'm:prd', 'm:abcdefgh']) {
            const keys = meterKeys(ns)
            const fx = (k: keyof typeof contract.keys, values: Record<string, string>) => fill(contract.keys[k], { ns, ...values })
            expect(keys.bal('u-1', '2026-12-14')).toBe(fx('bal', { userId: 'u-1', YYYYMMDD: '20261214' }))
            expect(keys.hold('chat:s1')).toBe(fx('hold', { stepId: 'chat:s1' }))
            expect(keys.holds()).toBe(fx('holds', {}))
            expect(keys.bufCall()).toBe(fx('bufCall', {}))
            expect(keys.metrics('2026121409')).toBe(fx('metrics', { YYYYMMDDHH: '2026121409' }))
        }
        expect(contract.ns).toBe(METER_NS)
    })

    it('FK-C02: ns must come from the header k — invalid ns can never build a key', () => {
        for (const bad of ['m', 'stg', 'm:', 'm:a', 'm:abcdefghi', 'm:STG', 'm:st-g', 'm:stg:', '', undefined, null, 5]) {
            expect(() => meterKeys(bad as string)).toThrow()
        }
    })

    it('FK-C02: envNs pattern in the contract = Flowise ns pattern', () => {
        const pattern = new RegExp(contract.envNs.envPattern)
        expect(contract.envNs.headerField).toBe('k')
        expect(contract.envNs.format).toBe('{ns}:{env}')
        for (const env of ['stg', 'prd', 'ab', 'abcdefgh'])
            expect(() => meterKeys(fill(contract.envNs.format, { ns: METER_NS, env }))).not.toThrow()
        for (const env of ['a', 'abcdefghi', 'STG', 'st-g', '1ab']) {
            expect(pattern.test(env)).toBe(false)
            expect(() => meterKeys(`${METER_NS}:${env}`)).toThrow()
        }
    })

    it('FK-C03: hold fields = contract fields.hold (same order)', () => {
        expect([...HOLD_FIELDS]).toEqual(contract.fields.hold)
        const hset = /redis\.call\('HSET', hold, ([^)]*)\)/.exec(ADMIT_LUA)
        const luaFields = [...(hset?.[1] ?? '').matchAll(/'(\w+)',/g)].map((m) => m[1])
        expect(luaFields).toEqual(contract.fields.hold)
    })

    it('FK-C04: Lua return codes = contract codes.admit / codes.call', () => {
        expect([...ADMIT_CODES]).toEqual(contract.codes.admit)
        expect([...CALL_CODES]).toEqual(contract.codes.call)
        const codesIn = (lua: string) => new Set([...lua.matchAll(/return \{'(\w+)'/g)].map((m) => m[1]))
        expect(codesIn(ADMIT_LUA)).toEqual(new Set(contract.codes.admit))
        expect(codesIn(CALL_LUA)).toEqual(new Set(contract.codes.call))
    })

    it('FK-C05: ARGV/KEYS builders take values by name in the contract order', () => {
        expect(METER_ARGV_ORDER.admit).toEqual(contract.argvOrder.admit)
        expect(METER_ARGV_ORDER.call).toEqual(contract.argvOrder.call)

        const admit = admitInvocation({
            ns: 'm:stg',
            step: 'STEP',
            user: 'USER',
            date: '2026-12-14',
            client: 'vora',
            metered: true,
            mode: 'CHG',
            fx: 'FX',
            mult: 7,
            feature: 'FEAT',
            retry: true,
            cap: 'CAP'
        })
        const byName: Record<string, string> = {
            step: 'STEP',
            u: 'USER',
            d: '2026-12-14',
            client: 'vora',
            metered: '1',
            mode: 'CHG',
            fx: 'FX',
            m: '7',
            f: 'FEAT',
            cap: 'CAP',
            retry: '1',
            holdTtl: '86400'
        }
        expect(admit.argv).toEqual(contract.argvOrder.admit.argv.map((name) => byName[name]))
        expect(admit.keys).toEqual(['m:stg:hold:STEP', 'm:stg:bal:USER:20261214', 'm:stg:holds'])
        expect(contract.argvOrder.admit.keys).toEqual(['hold', 'bal', 'holds'])

        const ts = Date.UTC(2026, 11, 14, 1, 2, 3)
        const call = callInvocation({
            ns: 'm:stg',
            step: 'STEP',
            attempt: 'A.N',
            callId: 'CALL',
            costNano: '123',
            status: 'ERROR',
            model: 'MODEL',
            tokens: '1,2',
            ts
        })
        const callByName: Record<string, string> = {
            step: 'STEP',
            attempt: 'A.N',
            callId: 'CALL',
            costNano: '123',
            status: 'ERROR',
            model: 'MODEL',
            tokens: '1,2',
            ts: String(ts)
        }
        expect(call.argv).toEqual(contract.argvOrder.call.argv.map((name) => callByName[name]))
        expect(call.keys).toEqual(['m:stg:hold:STEP', 'm:stg:buf:call', `m:stg:metrics:${kstHourKey(new Date(ts))}`])
        expect(contract.argvOrder.call.keys).toEqual(['hold', 'bufCall', 'metrics'])
    })

    it('FK-C06: header name and fields = fields the parser accepts', () => {
        expect(METER_HEADER_NAME).toBe(contract.header.name)
        expect([...METER_HEADER_FIELDS]).toEqual(contract.header.fields)
        const full = {
            v: 1,
            u: 'u-1',
            s: 'chat:s',
            a: 'a1',
            d: '2026-12-14',
            f: 'CHAT',
            p: 'USER',
            fx: '1380.5',
            m: 1000,
            r: 0,
            k: 'm:stg'
        }
        expect(Object.keys(full)).toEqual(contract.header.fields)
        expect(parseMeterHeader(JSON.stringify(full))).not.toBeNull()
        for (const field of contract.header.fields) {
            const without: Record<string, unknown> = { ...full }
            delete without[field]
            expect(parseMeterHeader(JSON.stringify(without))).toBeNull()
        }
    })

    it('FK-C07: every metric the Flowise Lua raises exists in contract metrics', () => {
        const raised = new Set([...CALL_LUA.matchAll(/metric\('(\w+)'\)/g)].map((m) => m[1]))
        expect(raised).toEqual(new Set(['orphan', 'dup', 'nocost', 'buf_drop']))
        expect([...METER_METRICS_USED].sort()).toEqual([...raised].sort())
        for (const name of raised) expect(contract.metrics).toContain(name)
    })

    it('FK-C08: kstHourKey matches the VORA rule (KST = UTC+9, YYYYMMDDHH)', () => {
        expect(kstHourKey(new Date('2026-10-06T14:59:59.999Z'))).toBe('2026100623')
        expect(kstHourKey(new Date('2026-10-06T15:00:00.000Z'))).toBe('2026100700')
        expect(kstHourKey(new Date('2026-12-31T15:30:00.000Z'))).toBe('2027010100')
        expect(kstHourKey(new Date('2026-12-14T00:00:00.000Z'))).toBe('2026121409')
    })

    it('FK-C09: Flowise Lua sha256 is pinned (change = plan + contract review)', () => {
        expect({ admit: sha256(ADMIT_LUA), call: sha256(CALL_LUA) }).toEqual({
            admit: '93865d92a2ca04ff6c5500b51bf5dfb46a51745ba38da7adb29e927826347cc8',
            call: '102f6db4587bcfdf105835c9445781f9147b2234a5fcbb89b91392592266e73a'
        })
    })

    it('FK-C10: external event contract (keys, step prefix, fields, statuses, caller features)', () => {
        const ev = contract.externalEvents
        expect(EXTERNAL_STEP_PREFIX).toBe(ev.stepPrefix)
        expect(meterKeys('m:stg').bufEnd()).toBe(fill(contract.keys[ev.end.list as 'bufEnd'], { ns: 'm:stg' }))
        expect(meterKeys('m:stg').bufBlock()).toBe(fill(contract.keys[ev.block.list as 'bufBlock'], { ns: 'm:stg' }))
        expect([...END_EVENT_FIELDS]).toEqual(ev.end.fields)
        expect([...BLOCK_EVENT_FIELDS]).toEqual(ev.block.fields)
        expect([...END_STATUSES]).toEqual(ev.end.statuses)
        expect(EXTERNAL_CALLER_FEATURES).toEqual(ev.callerFeatures)
        expect(EXTERNAL_CALLER_CLIENTS).toEqual(ev.callerClients)
    })

    it('K-1: Flowise 가 실제로 만드는 끝남 이벤트·nonce 가 계약 샘플과 같다(hold 는 external.integration 의 K-1)', () => {
        const { end, noncePattern } = contract.externalEvents.samples
        const nonce = end.attempt.split('.')[1]
        expect(buildEndEvent({ ...end, caller: 'n8n', status: 'OK' })).toEqual(end)
        expect(Object.keys(buildEndEvent({ ...end, caller: 'n8n', status: 'OK' }))).toEqual([...END_EVENT_FIELDS])
        expect(nonce).toMatch(new RegExp(noncePattern))
        for (let i = 0; i < 50; i++) expect(generateNonce()).toMatch(new RegExp(noncePattern))
    })

    it('FK-C11: kstDate rolls over at 00:00 KST', () => {
        expect(kstDate(new Date('2026-12-14T14:59:59.999Z'))).toBe('2026-12-14')
        expect(kstDate(new Date('2026-12-14T15:00:00.000Z'))).toBe('2026-12-15')
    })
})
