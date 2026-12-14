import { METER_HEADER_MAX_BYTES, childSig, parseChildHeaders, parseMeterHeader } from './header'
import { childHeaders, runWithContext } from './context'

const base = {
    v: 1,
    u: 'u-1',
    s: 'chat:abc_1.2-3',
    a: 'att-1',
    d: '2026-12-14',
    f: 'CHAT',
    p: 'USER',
    fx: '1380.5',
    m: 1000,
    r: 0,
    k: 'm:stg'
}
const parse = (override: Record<string, unknown>) => parseMeterHeader(JSON.stringify({ ...base, ...override }))

describe('x-vora-meter parser (FK-U02)', () => {
    it('accepts a full valid header and maps k to ns', () => {
        expect(parseMeterHeader(JSON.stringify(base))).toEqual({
            v: 1,
            u: 'u-1',
            s: 'chat:abc_1.2-3',
            a: 'att-1',
            d: '2026-12-14',
            f: 'CHAT',
            p: 'USER',
            fx: '1380.5',
            m: 1000,
            r: 0,
            ns: 'm:stg'
        })
    })

    it('ignores unknown extra fields (forward compatible)', () => {
        expect(parse({ zzz: 'future', x: { y: 1 } })).not.toBeNull()
    })

    it('rejects non-string input, bad JSON, non-objects and arrays', () => {
        for (const raw of [undefined, null, 5, '', 'not json', '[]', 'null', '"x"', '5', ['{}'], [JSON.stringify(base)]]) {
            expect(parseMeterHeader(raw)).toBeNull()
        }
    })

    it('enforces the 1024 byte limit on the raw header', () => {
        const pad = (n: number) => JSON.stringify({ ...base, pad: 'x'.repeat(n) })
        const exactly = pad(METER_HEADER_MAX_BYTES - Buffer.byteLength(pad(0)))
        expect(Buffer.byteLength(exactly)).toBe(METER_HEADER_MAX_BYTES)
        expect(parseMeterHeader(exactly)).not.toBeNull()
        expect(parseMeterHeader(pad(METER_HEADER_MAX_BYTES - Buffer.byteLength(pad(0)) + 1))).toBeNull()
    })

    it('v must be the number 1', () => {
        for (const v of [0, 2, '1', null, true]) expect(parse({ v })).toBeNull()
    })

    it('u: 1..64 of [0-9A-Za-z-]', () => {
        expect(parse({ u: 'a'.repeat(64) })).not.toBeNull()
        for (const u of ['', 'a'.repeat(65), 'a b', 'a:b', 'a_b', 5, null]) expect(parse({ u })).toBeNull()
    })

    it('s: 1..160 of [A-Za-z0-9:_.-]', () => {
        expect(parse({ s: 's'.repeat(160) })).not.toBeNull()
        expect(parse({ s: 'sys:a_b.c-d' })).not.toBeNull()
        for (const s of ['', 's'.repeat(161), 'a b', 'a/b', 'a\n', 5]) expect(parse({ s })).toBeNull()
    })

    it('a: 1..64 of [0-9A-Za-z-], dot forbidden (dot separates the nonce)', () => {
        expect(parse({ a: 'a'.repeat(64) })).not.toBeNull()
        for (const a of ['', 'a'.repeat(65), 'a.b', 'a_b', 5]) expect(parse({ a })).toBeNull()
    })

    it('d: YYYY-MM-DD only', () => {
        for (const d of ['20261214', '2026-1-4', '2026-12-14T00', '2026/12/14', '', 20261214]) expect(parse({ d })).toBeNull()
    })

    it('f: 1..64 of [A-Za-z0-9_:-]', () => {
        expect(parse({ f: 'ALT_IMAGE' })).not.toBeNull()
        expect(parse({ f: 'f'.repeat(64) })).not.toBeNull()
        for (const f of ['', 'f'.repeat(65), 'a b', 'a.b', 5]) expect(parse({ f })).toBeNull()
    })

    it('p: USER or SYSTEM', () => {
        expect(parse({ p: 'SYSTEM' })).not.toBeNull()
        for (const p of ['user', 'ADMIN', '', 1]) expect(parse({ p })).toBeNull()
    })

    it('fx: string, integer part <=10 digits, fraction <=6 digits', () => {
        for (const fx of ['1', '1380', '1380.5', '1234567890', '1234567890.123456', '5.']) expect(parse({ fx })).not.toBeNull()
        for (const fx of ['', '.5', '12345678901', '1.1234567', '-1', '1e3', ' 1', 1380.5, null]) expect(parse({ fx })).toBeNull()
    })

    it('m: positive safe integer <= 999999999999999 (number only)', () => {
        for (const m of [1, 1000, 999999999999999]) expect(parse({ m })).not.toBeNull()
        for (const m of [0, -1, 1.5, 1e15, 1000000000000000, 2 ** 53, '1000', null, NaN]) expect(parse({ m })).toBeNull()
    })

    it('r: 0 or 1', () => {
        expect(parse({ r: 1 })).not.toBeNull()
        for (const r of [2, -1, '0', true, null]) expect(parse({ r })).toBeNull()
    })

    it('k: ^m:[a-z]{2,8}$ — missing or invalid is rejected (fail-open upstream, zero Redis commands)', () => {
        for (const k of ['m:ab', 'm:stg', 'm:prd', 'm:abcdefgh']) expect(parse({ k })).not.toBeNull()
        for (const k of ['m:a', 'm:abcdefghi', 'm:STG', 'm:st-g', 'm:', 'm', 'stg', ':stg', 'm:stg:', 'x:stg', 'm:stg\n', '', 5, null]) {
            expect(parse({ k })).toBeNull()
        }
        const { k: _omit, ...withoutK } = base
        expect(parseMeterHeader(JSON.stringify(withoutK))).toBeNull()
    })
})

describe('child header set parser (x-meter-step / cap / attempt / ns)', () => {
    const good = {
        'x-meter-step': 'chat:abc_1.2-3',
        'x-meter-cap': 'c'.repeat(32),
        'x-meter-attempt': 'att-1.abcdef012345',
        'x-meter-ns': 'm:stg',
        'x-meter-sig': 'd'.repeat(64)
    }

    it('accepts a full valid set and splits attempt into attempt + nonce', () => {
        expect(parseChildHeaders(good)).toEqual({
            step: 'chat:abc_1.2-3',
            cap: 'c'.repeat(32),
            attempt: 'att-1',
            nonce: 'abcdef012345',
            ns: 'm:stg',
            sig: 'd'.repeat(64)
        })
    })

    it('round-trips what childHeaders() emits', () => {
        const ctx = {
            v: 1 as const,
            client: 'vora' as const,
            step: 'chat:s1',
            attempt: 'att-1',
            nonce: 'abcdef012345',
            user: 'u',
            date: '2026-12-14',
            feature: 'CHAT',
            mode: 'CHG' as const,
            cap: 'a'.repeat(32),
            child: false,
            ns: 'm:prd',
            sig: 'f'.repeat(64)
        }
        const emitted = runWithContext(ctx, () => childHeaders())
        expect(parseChildHeaders(emitted)).toEqual({
            step: 'chat:s1',
            cap: 'a'.repeat(32),
            attempt: 'att-1',
            nonce: 'abcdef012345',
            ns: 'm:prd',
            sig: 'f'.repeat(64)
        })
    })

    it('any missing header → null (fail-open, no Redis)', () => {
        for (const name of Object.keys(good)) {
            const partial: Record<string, string> = { ...good }
            delete partial[name]
            expect(parseChildHeaders(partial)).toBeNull()
        }
        expect(parseChildHeaders({})).toBeNull()
    })

    it('invalid ns → null (never builds an unprefixed key)', () => {
        for (const ns of ['', 'm', 'stg', 'm:', 'm:a', 'm:abcdefghi', 'm:STG', 'm:st-g', 'm:stg:x']) {
            expect(parseChildHeaders({ ...good, 'x-meter-ns': ns })).toBeNull()
        }
    })

    it('rejects malformed step / cap / attempt and array (duplicated) headers', () => {
        const bad: Record<string, unknown>[] = [
            { 'x-meter-step': '' },
            { 'x-meter-step': 's'.repeat(161) },
            { 'x-meter-step': 'a b' },
            { 'x-meter-cap': 'C'.repeat(32) },
            { 'x-meter-cap': 'c'.repeat(31) },
            { 'x-meter-cap': 'c'.repeat(33) },
            { 'x-meter-attempt': 'att-1' },
            { 'x-meter-attempt': 'att-1.' },
            { 'x-meter-attempt': '.nonce' },
            { 'x-meter-attempt': 'a.b.c' },
            { 'x-meter-attempt': 'a_b.nonce' },
            { 'x-meter-step': ['chat:s1', 'chat:s2'] },
            { 'x-meter-ns': ['m:stg', 'm:prd'] },
            { 'x-meter-sig': 'D'.repeat(64) },
            { 'x-meter-sig': 'd'.repeat(63) },
            { 'x-meter-sig': ['d'.repeat(64), 'd'.repeat(64)] }
        ]
        for (const override of bad) expect(parseChildHeaders({ ...good, ...override } as Record<string, string>)).toBeNull()
    })
})

describe('childSig (자식 요청 서명)', () => {
    const KH = 'a'.repeat(64)
    it('64 hex, deterministic for the same (ns, step, cap)', () => {
        expect(childSig(KH, 'm:stg', 'chat:s1', 'c'.repeat(32))).toMatch(/^[0-9a-f]{64}$/)
        expect(childSig(KH, 'm:stg', 'chat:s1', 'c'.repeat(32))).toBe(childSig(KH, 'm:stg', 'chat:s1', 'c'.repeat(32)))
    })
    it('changes with ns, step, cap and the key hash — the same hash still separates environments', () => {
        const sig = childSig(KH, 'm:stg', 'chat:s1', 'c'.repeat(32))
        expect(childSig(KH, 'm:prd', 'chat:s1', 'c'.repeat(32))).not.toBe(sig)
        expect(childSig(KH, 'm:stg', 'chat:s2', 'c'.repeat(32))).not.toBe(sig)
        expect(childSig(KH, 'm:stg', 'chat:s1', 'd'.repeat(32))).not.toBe(sig)
        expect(childSig('b'.repeat(64), 'm:stg', 'chat:s1', 'c'.repeat(32))).not.toBe(sig)
    })
})
