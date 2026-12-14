import net from 'net'
import { resetConfigState } from './config'
import { admit, closeRedis, getCounters, resetCounters } from './redis'

// 연결은 받아주지만 명령에는 답하지 않는 가짜 Redis — 멈춘(stalled) 연결을 재현한다.
const HASH = `sha256:${'a'.repeat(64)}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const CAP = 'c'.repeat(32)

interface FakeState {
    stall: boolean
    infoDelayMs: number
    evalCount: number
    connections: number
    closed: number
}

function parseCommand(buf: string): { args: string[]; rest: string } | null {
    if (!buf.startsWith('*')) return null
    let pos = buf.indexOf('\r\n')
    if (pos < 0) return null
    const n = Number(buf.slice(1, pos))
    pos += 2
    const args: string[] = []
    for (let i = 0; i < n; i++) {
        if (buf[pos] !== '$') return null
        const lineEnd = buf.indexOf('\r\n', pos)
        if (lineEnd < 0) return null
        const len = Number(buf.slice(pos + 1, lineEnd))
        const start = lineEnd + 2
        if (buf.length < start + len + 2) return null
        args.push(buf.slice(start, start + len))
        pos = start + len + 2
    }
    return { args, rest: buf.slice(pos) }
}

async function startFakeRedis(): Promise<{ port: number; state: FakeState; close: () => Promise<void> }> {
    const state: FakeState = { stall: true, infoDelayMs: 0, evalCount: 0, connections: 0, closed: 0 }
    const sockets = new Set<net.Socket>()
    const server = net.createServer((sock) => {
        state.connections++
        sockets.add(sock)
        let buf = ''
        let chain: Promise<void> = Promise.resolve()
        const reply = (text: string, delay = 0) => {
            chain = chain.then(() => sleep(delay)).then(() => void (sock.destroyed || sock.write(text)))
        }
        sock.on('data', (d) => {
            buf += d.toString('latin1')
            for (;;) {
                const parsed = parseCommand(buf)
                if (!parsed) break
                buf = parsed.rest
                const name = parsed.args[0].toUpperCase()
                if (name === 'INFO') {
                    const body = '# Server\r\nredis_version:7.0.0\r\nloading:0\r\n'
                    reply(`$${body.length}\r\n${body}\r\n`, state.infoDelayMs)
                } else if (name === 'EVALSHA' || name === 'EVAL') {
                    state.evalCount++
                    if (!state.stall) reply(`*2\r\n$8\r\nADMITTED\r\n$32\r\n${CAP}\r\n`)
                } else {
                    reply('+OK\r\n')
                }
            }
        })
        sock.on('close', () => {
            state.closed++
            sockets.delete(sock)
        })
        sock.on('error', () => undefined)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return {
        port: (server.address() as net.AddressInfo).port,
        state,
        close: () =>
            new Promise<void>((r) => {
                sockets.forEach((s) => s.destroy())
                server.close(() => r())
            })
    }
}

const args = (i = 0) => ({
    ns: 'm:stg',
    step: `chat:s${i}`,
    user: 'u-1',
    date: '2026-12-14',
    client: 'vora' as const,
    metered: true,
    mode: 'CHG' as const,
    fx: '1380',
    mult: 1000,
    feature: 'CHAT',
    retry: true
})

describe('stalled Redis (connection open, no replies)', () => {
    let fake: Awaited<ReturnType<typeof startFakeRedis>>
    let nowOffset = 0
    let nowSpy: jest.SpyInstance
    const realNow = Date.now.bind(Date)

    beforeEach(async () => {
        fake = await startFakeRedis()
        Object.assign(process.env, {
            ENABLE_METERING: 'true',
            METERING_STAGE: 'HOLD',
            METERING_REDIS_URL_STG: `redis://127.0.0.1:${fake.port}`,
            METERING_REDIS_URL_PRD: `redis://127.0.0.1:${fake.port}`,
            METERING_VORA_KEY_HASH_STG: HASH,
            METERING_VORA_KEY_HASH_PRD: HASH
        })
        resetConfigState()
        closeRedis()
        resetCounters()
        nowOffset = 0
        nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + nowOffset)
        jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    })
    afterEach(async () => {
        nowSpy.mockRestore()
        closeRedis()
        await fake.close()
        for (const k of [
            'ENABLE_METERING',
            'METERING_STAGE',
            'METERING_REDIS_URL_STG',
            'METERING_REDIS_URL_PRD',
            'METERING_VORA_KEY_HASH_STG',
            'METERING_VORA_KEY_HASH_PRD'
        ])
            delete process.env[k]
    })

    it('1000 calls: the outstanding command queue is bounded, the client is retired, then calls fail open immediately (cooldown), then it recovers', async () => {
        const started = realNow()
        const results = await Promise.all(Array.from({ length: 1000 }, (_, i) => admit(args(i))))
        const elapsed = realNow() - started

        expect(results.every((r) => r === null)).toBe(true)
        expect(elapsed).toBeLessThan(600)
        // 멈춘 연결에 쌓이는 명령은 상한 이내
        expect(fake.state.evalCount).toBeGreaterThan(0)
        expect(fake.state.evalCount).toBeLessThanOrEqual(64)
        expect(getCounters().saturated).toBeGreaterThanOrEqual(900)
        // 타임아웃 난 클라이언트는 폐기(연결 종료)됐고, 쿨다운 동안 쓸 새 연결 하나만 미리 열려 있다
        await sleep(50)
        expect(fake.state.closed).toBe(fake.state.connections - 1)

        // 쿨다운 중: 새 연결도 새 명령도 없이 즉시 null
        const connectionsBefore = fake.state.connections
        const evalsBefore = fake.state.evalCount
        const t0 = realNow()
        expect(await admit(args(5000))).toBeNull()
        expect(realNow() - t0).toBeLessThan(30)
        await sleep(30)
        expect(fake.state.connections).toBe(connectionsBefore)
        expect(fake.state.evalCount).toBe(evalsBefore)

        // 쿨다운 이후 복구: 서버가 다시 답하면 정상 동작
        fake.state.stall = false
        nowOffset = 60_000
        expect(await admit(args(5001))).toEqual({ code: 'ADMITTED', cap: CAP })
        // 미리 맺어 둔 연결을 그대로 쓴다 — 복구 첫 요청이 연결 시간을 기다리지 않는다
        expect(fake.state.connections).toBe(connectionsBefore)
    })

    it('one end-to-end deadline: readiness at ~190ms plus a stalled command still returns within the overall deadline', async () => {
        fake.state.infoDelayMs = 190
        const t0 = realNow()
        expect(await admit(args(1))).toBeNull()
        const elapsed = realNow() - t0
        expect(elapsed).toBeLessThan(330)
        expect(elapsed).toBeGreaterThanOrEqual(230)
    })

    it('readiness alone stalls beyond the total deadline: returns null within the deadline plus a small margin, sends no command', async () => {
        fake.state.infoDelayMs = 2000
        const t0 = realNow()
        expect(await admit(args(10))).toBeNull()
        const elapsed = realNow() - t0
        expect(elapsed).toBeLessThan(290)
        expect(fake.state.evalCount).toBe(0)
    })

    it('readiness takes ~240ms then the command stalls: the total is still capped near 250ms', async () => {
        fake.state.infoDelayMs = 240
        const t0 = realNow()
        expect(await admit(args(11))).toBeNull()
        const elapsed = realNow() - t0
        expect(elapsed).toBeLessThan(290)
    })

    it('a healthy server is unaffected', async () => {
        fake.state.stall = false
        expect(await admit(args(2))).toEqual({ code: 'ADMITTED', cap: CAP })
        expect(await admit(args(3))).toEqual({ code: 'ADMITTED', cap: CAP })
        expect(fake.state.connections).toBe(1)
    })
})
