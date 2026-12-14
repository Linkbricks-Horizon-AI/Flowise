import {
    childHeaders,
    generateCap,
    generateNonce,
    getContext,
    originOf,
    runWithContext,
    withChildHeaders,
    type MeteringRuntimeContext
} from './context'

const ctx: MeteringRuntimeContext = {
    v: 1,
    client: 'vora',
    step: 'chat:s1',
    attempt: 'att-1',
    nonce: 'abcdef012345',
    user: 'u-1',
    date: '2026-12-14',
    feature: 'CHAT',
    mode: 'CHG',
    cap: 'c'.repeat(32),
    child: false,
    ns: 'm:stg',
    selfOrigin: 'https://flowise.example',
    sig: 'e'.repeat(64)
}

describe('metering context', () => {
    it('no context: getContext undefined and childHeaders is exactly {}', () => {
        expect(getContext()).toBeUndefined()
        expect(childHeaders()).toEqual({})
        expect(Object.keys(childHeaders())).toHaveLength(0)
    })

    it('runWithContext exposes the context across awaits and restores afterwards', async () => {
        const seen = await runWithContext(ctx, async () => {
            await new Promise((r) => setTimeout(r, 5))
            return getContext()
        })
        expect(seen).toBe(ctx)
        expect(getContext()).toBeUndefined()
    })

    it('context without sig: childHeaders is {} and withChildHeaders adds no x-meter-* (gate would drop them anyway)', () => {
        const { sig: _, ...unsigned } = ctx
        expect(runWithContext(unsigned, () => childHeaders())).toEqual({})
        const out = runWithContext(unsigned, () => withChildHeaders({ 'x-meter-cap': 'evil', a: '1' }, 'https://flowise.example/x'))
        expect(out).toEqual({ a: '1' })
    })

    it('childHeaders: step, cap, attempt={attempt}.{nonce}, ns, sig in that order', () => {
        runWithContext(ctx, () => {
            const h = childHeaders()
            expect(Object.entries(h)).toEqual([
                ['x-meter-step', 'chat:s1'],
                ['x-meter-cap', 'c'.repeat(32)],
                ['x-meter-attempt', 'att-1.abcdef012345'],
                ['x-meter-ns', 'm:stg'],
                ['x-meter-sig', 'e'.repeat(64)]
            ])
        })
    })

    it('generators: cap = 32 hex, nonce = 12 hex, different each time', () => {
        expect(generateCap()).toMatch(/^[0-9a-f]{32}$/)
        expect(generateNonce()).toMatch(/^[0-9a-f]{12}$/)
        expect(generateCap()).not.toBe(generateCap())
    })

    describe('withChildHeaders', () => {
        const SELF = 'https://flowise.example/api/v1/prediction/child'
        const user = { 'Content-Type': 'application/json', 'X-Meter-Cap': 'evil', Authorization: 'Bearer k', 'x-meter-step': 'forged' }

        it('no context: returns the very same object (same keys, same order, untouched)', () => {
            expect(withChildHeaders(user, SELF)).toBe(user)
            expect(Object.keys(user)).toEqual(['Content-Type', 'X-Meter-Cap', 'Authorization', 'x-meter-step'])
        })

        it('with context: drops every case variant of x-meter-*, keeps the rest in order, appends the 5 real headers last', () => {
            const out = runWithContext(ctx, () => withChildHeaders(user, SELF))
            expect(Object.keys(out)).toEqual([
                'Content-Type',
                'Authorization',
                'x-meter-step',
                'x-meter-cap',
                'x-meter-attempt',
                'x-meter-ns',
                'x-meter-sig'
            ])
            expect(out['x-meter-cap']).toBe('c'.repeat(32))
            expect(out['x-meter-step']).toBe('chat:s1')
            expect(user['X-Meter-Cap']).toBe('evil') // input is not mutated
        })

        it('only the x-meter- prefix is stripped (look-alikes stay)', () => {
            const out = runWithContext(ctx, () => withChildHeaders({ 'x-meterx': '1', 'my-x-meter-a': '2', 'X-METER-NS': 'bad' }, SELF))
            expect(out).toMatchObject({ 'x-meterx': '1', 'my-x-meter-a': '2', 'x-meter-ns': 'm:stg' })
            expect(Object.keys(out)).not.toContain('X-METER-NS')
        })
        it.each([
            ['another host', 'https://evil.example/api/v1/prediction/child'],
            ['same host, other port', 'https://flowise.example:8443/api/v1/prediction/child'],
            ['same host, other scheme', 'http://flowise.example/api/v1/prediction/child'],
            ['look-alike host', 'https://flowise.example.evil.example/api/v1/prediction/child'],
            ['not a URL', 'flowise.example/api'],
            ['empty', '']
        ])('target on %s: no x-meter-* is added, user x-meter-* is still dropped', (_, url) => {
            const out = runWithContext(ctx, () => withChildHeaders(user, url))
            expect(out).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer k' })
        })

        it('context without selfOrigin: never adds x-meter-*', () => {
            const { selfOrigin: _, ...noSelf } = ctx
            const out = runWithContext(noSelf, () => withChildHeaders(user, SELF))
            expect(Object.keys(out).filter((k) => /^x-meter-/i.test(k))).toEqual([])
        })

        it('same origin with a trailing slash or a different path still matches', () => {
            const out = runWithContext(ctx, () => withChildHeaders({}, 'https://flowise.example/'))
            expect(out['x-meter-cap']).toBe('c'.repeat(32))
        })
    })

    it('originOf: origin of a valid URL, undefined otherwise', () => {
        expect(originOf('https://a.example:443/x?y')).toBe('https://a.example')
        expect(originOf('nope')).toBeUndefined()
        expect(originOf(undefined)).toBeUndefined()
    })
})
