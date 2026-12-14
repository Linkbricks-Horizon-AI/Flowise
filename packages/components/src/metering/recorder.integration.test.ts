import '@langchain/core/context' // 전역 LangChain ALS 초기화 (Flowise 에서는 langgraph 등이 이미 해둔다)
import { randomBytes } from 'crypto'
import { ChatOpenAI } from '@langchain/openai'
import Redis from 'ioredis'
import { resetConfigState } from './config'
import type { MeteringRuntimeContext } from './context'
import { runWithRecorder } from './langchainScope'
import { kstHourKey, meterKeys } from './keys'
import { admit, closeRedis } from './redis'

// 로컬 Redis 가 필요하다: METERING_TEST_REDIS_URL=redis://localhost:6379 (없으면 건너뜀, 원격 주소는 즉시 throw)
const TEST_URL = process.env.METERING_TEST_REDIS_URL
if (TEST_URL && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(TEST_URL).hostname)) {
    throw new Error(`METERING_TEST_REDIS_URL must be local, got ${new URL(TEST_URL).hostname}`)
}
const suite = TEST_URL ? describe : describe.skip

const HASH = `sha256:${'a'.repeat(64)}`
const letters = () => Array.from(randomBytes(8), (b) => String.fromCharCode(97 + (b % 26))).join('')
const sse = (chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' }
    })
const base = { id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'openai/x' }
const openRouterStream = (cost: number) =>
    sse([
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] },
        {
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: null }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cost }
        }
    ])

suite('recorder against real Redis + real ChatOpenAI', () => {
    const ns = `m:${letters()}`
    const keys = meterKeys(ns)
    const DATE = '2026-12-14'
    let redis: Redis
    let n = 0

    const open = async () => {
        const step = `chat:r${++n}`
        await redis.hset(keys.bal('u-1', DATE), { r: 1000, g: 3, lim: 5000 })
        const res = await admit({
            ns,
            step,
            user: 'u-1',
            date: DATE,
            client: 'vora',
            metered: true,
            mode: 'CHG',
            fx: '1380.5',
            mult: 1000,
            feature: 'CHAT',
            retry: true
        })
        const ctx: MeteringRuntimeContext = {
            v: 1,
            client: 'vora',
            step,
            attempt: 'att1',
            nonce: 'abcdef012345',
            user: 'u-1',
            date: DATE,
            feature: 'CHAT',
            mode: 'CHG',
            cap: res?.cap as string,
            child: false,
            ns
        }
        return { step, ctx }
    }
    const streamModel = (cost: number) =>
        new ChatOpenAI({
            model: 'openai/x',
            apiKey: 'k',
            streaming: true,
            streamUsage: true,
            configuration: { baseURL: 'http://fake', fetch: (async () => openRouterStream(cost)) as never }
        })

    beforeAll(() => {
        Object.assign(process.env, {
            ENABLE_METERING: 'true',
            METERING_STAGE: 'HOLD',
            METERING_REDIS_URL: TEST_URL,
            METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: true } })
        })
        resetConfigState()
        redis = new Redis(TEST_URL as string)
    })
    afterAll(async () => {
        const found = await redis.keys(`${ns}:*`)
        if (found.length) await redis.del(...found)
        closeRedis()
        redis.disconnect()
        for (const k of ['ENABLE_METERING', 'METERING_STAGE', 'METERING_REDIS_URL', 'METERING_CLIENTS']) delete process.env[k]
    })

    it('FK-I09: a streamed OpenRouter-shaped answer lands in the hold at 1x cost', async () => {
        const { step, ctx } = await open()
        await runWithRecorder(ctx, async () => streamModel(0.0001).invoke('hi'))
        const hold = await redis.hgetall(keys.hold(step))
        expect(hold['c:att1.abcdef012345']).toBe('100000')
        expect(hold['n:att1']).toBe('abcdef012345')
        expect(Object.keys(hold).filter((f) => f.startsWith('k:'))).toHaveLength(1)
        const events = (await redis.lrange(keys.bufCall(), 0, -1)).map((e) => JSON.parse(e)).filter((e) => e.step === step)
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({ cost: 100000, st: 'OK', model: 'openai/x', ti: 3, to: 2, mode: 'CHG' })
    })

    it('FK-I08: when runWithRecorder resolves, every call is already in the hold (two sequential calls)', async () => {
        const { step, ctx } = await open()
        await runWithRecorder(ctx, async () => {
            await streamModel(0.0001).invoke('one')
            await streamModel(0.0002).invoke('two')
        })
        expect(await redis.hget(keys.hold(step), 'c:att1.abcdef012345')).toBe('300000')
        expect(Number((await redis.hgetall(keys.metrics(kstHourKey(new Date())))).nocost ?? 0)).toBe(0)
    })
})
