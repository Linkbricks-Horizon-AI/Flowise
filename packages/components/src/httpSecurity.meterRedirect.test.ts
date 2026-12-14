import { AxiosHeaders } from 'axios'
import http from 'http'
import net from 'net'
import { Headers } from 'node-fetch'
import { secureAxiosRequest, secureFetch } from './httpSecurity'

// 미터링 자식 헤더(cap 포함)는 같은 origin 리다이렉트에는 따라가고, 다른 origin 리다이렉트에는 따라가지 않는다.
describe('x-meter-* headers across redirects', () => {
    const seen: { server: 'a' | 'b'; path: string; headers: http.IncomingHttpHeaders }[] = []
    let a: http.Server
    let b: http.Server
    let aUrl: string
    let bUrl: string
    const saved = { check: process.env.HTTP_SECURITY_CHECK, deny: process.env.HTTP_DENY_LIST }

    const listen = (name: 'a' | 'b') =>
        http.createServer((req, res) => {
            seen.push({ server: name, path: req.url ?? '', headers: req.headers })
            if (req.url === '/cross') return res.writeHead(307, { location: `${bUrl}/final` }).end()
            if (req.url === '/same') return res.writeHead(307, { location: '/final' }).end()
            res.end('ok')
        })
    const start = (server: http.Server) =>
        new Promise<string>((resolve) =>
            server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`))
        )
    const stop = (server: http.Server) => {
        server.closeAllConnections()
        return new Promise<void>((resolve) => server.close(() => resolve()))
    }

    beforeAll(async () => {
        a = listen('a')
        b = listen('b')
        aUrl = await start(a)
        bUrl = await start(b)
    })
    beforeEach(() => {
        seen.length = 0
        // 테스트 서버가 loopback 이라 기본 deny list 를 끈다.
        process.env.HTTP_SECURITY_CHECK = 'false'
        process.env.HTTP_DENY_LIST = ''
    })
    afterAll(async () => {
        for (const [k, v] of [
            ['HTTP_SECURITY_CHECK', saved.check],
            ['HTTP_DENY_LIST', saved.deny]
        ] as const)
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        await Promise.all([stop(a), stop(b)])
    })

    const META = { 'x-meter-cap': 'c'.repeat(32), 'X-Meter-Step': 'chat:s1', 'x-meter-attempt': 'a.n', 'x-meter-ns': 'm:stg' }
    const meterKeys = (h: http.IncomingHttpHeaders) => Object.keys(h).filter((k) => k.startsWith('x-meter-'))
    const send = (client: string, path: string, headers: unknown) =>
        client === 'fetch'
            ? secureFetch(`${aUrl}${path}`, { method: 'POST', headers: headers as any, body: '{}' })
            : secureAxiosRequest({ url: `${aUrl}${path}`, method: 'POST', headers: headers as any, data: '{}', proxy: false })

    it.each(['fetch', 'axios'])('%s: cross-origin redirect drops every x-meter-* header and keeps the others', async (client) => {
        await send(client, '/cross', { Authorization: 'Bearer k', ...META })
        expect(seen.map((s) => s.server)).toEqual(['a', 'b'])
        expect(meterKeys(seen[0].headers)).toHaveLength(4)
        expect(meterKeys(seen[1].headers)).toEqual([])
        expect(seen[1].headers.authorization).toBe('Bearer k')
    })

    it.each(['fetch', 'axios'])('%s: same-origin redirect keeps the x-meter-* headers', async (client) => {
        await send(client, '/same', { ...META })
        expect(seen.map((s) => `${s.server}${s.path}`)).toEqual(['a/same', 'a/final'])
        expect(seen[1].headers['x-meter-cap']).toBe('c'.repeat(32))
    })

    it('fetch with a Headers instance: cross-origin redirect drops x-meter-*', async () => {
        await send('fetch', '/cross', new Headers({ Authorization: 'Bearer k', ...META }))
        expect(meterKeys(seen[1].headers)).toEqual([])
        expect(seen[1].headers.authorization).toBe('Bearer k')
    })

    it('fetch with header pairs: cross-origin redirect drops x-meter-*', async () => {
        await send('fetch', '/cross', [['Authorization', 'Bearer k'], ...Object.entries(META)])
        expect(meterKeys(seen[1].headers)).toEqual([])
        expect(seen[1].headers.authorization).toBe('Bearer k')
    })

    it.each(['fetch', 'axios'])('%s: no redirect, no change', async (client) => {
        await send(client, '/final', { ...META })
        expect(meterKeys(seen[0].headers)).toHaveLength(4)
    })
    it('axios: x-meter-* in common / method buckets and padded names are dropped on a cross-origin redirect', async () => {
        await secureAxiosRequest({
            url: `${aUrl}/cross`,
            method: 'POST',
            data: '{}',
            proxy: false,
            headers: {
                Authorization: 'Bearer k',
                common: { 'x-meter-cap': 'c'.repeat(32), 'X-Keep': '1' },
                post: { 'X-Meter-Step': 'chat:s1' },
                ' x-meter-ns ': 'm:stg'
            } as any
        })
        expect(meterKeys(seen[0].headers).length).toBeGreaterThan(0)
        expect(meterKeys(seen[1].headers)).toEqual([])
        expect(seen[1].headers.authorization).toBe('Bearer k')
        expect(seen[1].headers['x-keep']).toBe('1')
    })

    it.each([
        ['a Set of pairs', () => new Set([['Authorization', 'Bearer k'], ...Object.entries(META)])],
        [
            'a reusable custom iterable',
            () => ({
                *[Symbol.iterator]() {
                    yield ['Authorization', 'Bearer k']
                    for (const pair of Object.entries(META)) yield pair
                }
            })
        ]
    ])('fetch with %s: no throw, x-meter-* dropped, other headers kept', async (_, make) => {
        await send('fetch', '/cross', make())
        expect(meterKeys(seen[1].headers)).toEqual([])
        expect(seen[1].headers.authorization).toBe('Bearer k')
    })

    it('fetch without x-meter-* headers: a cross-origin redirect keeps every header', async () => {
        await send('fetch', '/cross', { Authorization: 'Bearer k', 'X-Custom': 'v' })
        expect(seen[1].headers.authorization).toBe('Bearer k')
        expect(seen[1].headers['x-custom']).toBe('v')
    })
    it('axios without x-meter-*: headers turned off with false (incl. inside an AxiosHeaders bucket) stay off after a cross-origin redirect', async () => {
        await secureAxiosRequest({
            url: `${aUrl}/cross`,
            method: 'POST',
            data: '{}',
            proxy: false,
            headers: { Accept: false, common: new AxiosHeaders({ 'User-Agent': false, 'X-Keep': 'v' }) } as any
        })
        for (const s of seen) {
            expect(s.headers.accept).toBeUndefined()
            expect(s.headers['user-agent']).toBeUndefined()
            expect(s.headers['x-keep']).toBe('v')
        }
    })

    it('axios with x-meter-* inside an AxiosHeaders bucket: dropped, while false-disabled headers stay off', async () => {
        await secureAxiosRequest({
            url: `${aUrl}/cross`,
            method: 'POST',
            data: '{}',
            proxy: false,
            headers: { Accept: false, common: new AxiosHeaders({ 'x-meter-cap': 'c'.repeat(32), 'User-Agent': false }) } as any
        })
        expect(meterKeys(seen[1].headers)).toEqual([])
        expect(seen[1].headers.accept).toBeUndefined()
        expect(seen[1].headers['user-agent']).toBeUndefined()
    })
})
