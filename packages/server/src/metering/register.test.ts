import express from 'express'
import request from 'supertest'
import { createHash } from 'crypto'
import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ metering: mockMetering }))
jest.mock('../utils/logger', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}))

import { registerMeteringGate } from './register'
import logger from '../utils/logger'
import { meteringJobField } from './requestContext'

const KEY = 'vora-secret-key'
const KEY_HASH = `sha256:${createHash('sha256').update(KEY).digest('hex')}`
const config = (enabled: boolean) =>
    mockMetering.getConfig.mockReturnValue({
        enabled,
        stage: 'HOLD',
        keyHashes: { 'm:stg': KEY_HASH.slice('sha256:'.length), 'm:prd': KEY_HASH.slice('sha256:'.length) },
        redisUrl: 'redis://127.0.0.1:1'
    })

beforeEach(() => jest.clearAllMocks())

describe('FK-R01 꺼짐이면 아무것도 등록하지 않는다', () => {
    it('app.post 가 불리지 않는다', () => {
        config(false)
        const app: any = { post: jest.fn(), use: jest.fn(), get: jest.fn() }
        registerMeteringGate(app)
        expect(app.post).not.toHaveBeenCalled()
        expect(app.use).not.toHaveBeenCalled()
        expect(mockMetering.warmUp).not.toHaveBeenCalled()
    })

    it('켜짐이면 prediction 두 경로에만 등록', () => {
        config(true)
        const app: any = { post: jest.fn(), use: jest.fn() }
        registerMeteringGate(app)
        expect(app.post).toHaveBeenCalledTimes(1)
        expect(app.post.mock.calls[0][0]).toEqual(['/api/v1/prediction', '/api/v1/prediction/:id'])
        expect(app.use).not.toHaveBeenCalled()
    })

    it('켜짐이면 시작할 때 Redis 연결을 한 번 미리 맺는다', () => {
        config(true)
        registerMeteringGate({ post: jest.fn(), use: jest.fn() } as any)
        expect(mockMetering.warmUp).toHaveBeenCalledTimes(1)
    })
})

describe('FK-R02 켜짐 + 헤더 없음 = 지금과 같다', () => {
    const run = async (headers: Record<string, string>) => {
        config(true)
        const app = express()
        app.use(express.json())
        const inputs: any[] = []
        registerMeteringGate(app)
        app.post('/api/v1/prediction/:id', (req, res) => {
            // controller → buildChatflow 의 executeData / job 데이터에 해당하는 입력
            inputs.push({ body: req.body, headers: { ...req.headers }, executeData: { a: 1, b: 2, ...meteringJobField(req) } })
            res.json({ ok: true })
        })
        const r = request(app).post('/api/v1/prediction/x')
        for (const [k, v] of Object.entries(headers)) r.set(k, v)
        await r.send({ question: 'hi' })
        return inputs[0]
    }

    it('헤더 없음: 입력이 그대로, executeData 키 불변, Redis 호출 0, 카운터 0', async () => {
        const seen = await run({ Authorization: `Bearer ${KEY}` })
        expect(Object.keys(seen.executeData)).toEqual(['a', 'b'])
        expect(seen.body).toEqual({ question: 'hi' })
        expect(mockMetering.admit).not.toHaveBeenCalled()
        expect(mockMetering.lookupChild).not.toHaveBeenCalled()
        expect(mockMetering.recordCall).not.toHaveBeenCalled()
        expect(mockMetering.incrCounter).not.toHaveBeenCalled()
        expect(mockMetering.runWithContext).not.toHaveBeenCalled()
    })

    it('게이트 첫 줄은 동기: 헤더 없으면 getConfig 도 부르지 않는다', async () => {
        await run({})
        expect(mockMetering.getConfig).toHaveBeenCalledTimes(1) // register 시점 1회뿐
    })
})

describe('W3 카운터 로그 줄', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('1분마다 늘어난 카운터만 warn 1줄, 늘어난 게 없으면 0줄, 프로세스당 한 번만 시작', () => {
        config(true)
        let counters: Record<string, number> = { saturated: 2 }
        mockMetering.getCounters = jest.fn(() => ({ ...counters }))
        // 위 테스트의 registerMeteringGate 가 이미 이 모듈에서 로그를 시작했으므로 새 모듈로 본다.
        let start!: (role: 'web' | 'worker', ms: number) => void
        jest.isolateModules(() => {
            start = require('./register').startMeteringCounterLog
        })
        start('worker', 60_000)
        start('worker', 60_000)
        jest.advanceTimersByTime(60_000)
        expect(logger.warn).not.toHaveBeenCalled()
        counters = { saturated: 5, cooldown_skip: 1 }
        jest.advanceTimersByTime(60_000)
        expect(logger.warn).toHaveBeenCalledTimes(1)
        expect((logger.warn as jest.Mock).mock.calls[0][0]).toBe('[metering] counters (worker, 60s) {"saturated":3,"cooldown_skip":1}')
    })

    const fresh = () => {
        let mod!: typeof import('./register')
        jest.isolateModules(() => {
            mod = require('./register')
        })
        return mod
    }

    it('켜짐이면 registerMeteringGate 가 web 로그 줄을 시작한다', () => {
        config(true)
        let counters: Record<string, number> = {}
        mockMetering.getCounters = jest.fn(() => ({ ...counters }))
        fresh().registerMeteringGate({ post: jest.fn(), use: jest.fn() } as any)
        counters = { admit_fail: 1 }
        jest.advanceTimersByTime(60_000)
        expect((logger.warn as jest.Mock).mock.calls[0][0]).toBe('[metering] counters (web, 60s) {"admit_fail":1}')
    })

    it('꺼짐이면 타이머도 로그 줄도 없다', () => {
        config(false)
        let counters: Record<string, number> = {}
        mockMetering.getCounters = jest.fn(() => ({ ...counters }))
        fresh().startMeteringCounterLog('worker', 60_000)
        counters = { admit_fail: 9 }
        jest.advanceTimersByTime(120_000)
        expect(logger.warn).not.toHaveBeenCalled()
        expect(jest.getTimerCount()).toBe(0)
    })

    it('worker 는 warmUp 바로 뒤에 worker 로그 줄을 시작한다', () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '../commands/worker.ts'), 'utf8')
        expect(src).toMatch(/metering\.warmUp\(\)\s*\n\s*startMeteringCounterLog\('worker'\)/)
    })
})
