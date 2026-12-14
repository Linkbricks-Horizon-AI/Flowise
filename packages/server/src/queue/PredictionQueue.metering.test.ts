import { createMeteringMock } from '../metering/testSupport'

const mockMetering = createMeteringMock()
const mockGenerate = jest.fn(async () => ({ generated: true }))
jest.mock('flowise-components', () => ({ metering: mockMetering, generateAgentflowv2: (...a: any[]) => (mockGenerate as any)(...a) }))
jest.mock('./BaseQueue', () => ({ BaseQueue: class {} }))
jest.mock('./RedisEventPublisher', () => ({
    RedisEventPublisher: class {
        connect = jest.fn()
    }
}))
jest.mock('../utils/logger', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}))
jest.mock('../utils', () => ({ databaseEntities: {} }))
const mockCustomFn = jest.fn(async () => ({ custom: true }))
jest.mock('../utils/executeCustomNodeFunction', () => ({ executeCustomNodeFunction: (...a: any[]) => (mockCustomFn as any)(...a) }))
const mockExecuteFlow = jest.fn()
jest.mock('../utils/buildChatflow', () => ({ executeFlow: (...a: any[]) => mockExecuteFlow(...a) }))

import { PredictionQueue } from './PredictionQueue'

const NS = 'm:stg'
const metering = {
    v: 1,
    client: 'vora',
    step: 'chat:abc',
    attempt: 'att-1',
    user: 'u1',
    date: '2026-12-14',
    feature: 'CHAT',
    mode: 'CHG',
    cap: 'a'.repeat(32),
    child: false,
    ns: NS
}
const saved = { ...process.env }
const makeQueue = () => new PredictionQueue('prediction', {} as any, { componentNodes: {}, abortControllerPool: undefined } as any)
const flowData = (extra: object = {}) => ({ chatflow: { id: 'cf' }, chatId: 'c1', ...extra } as any)

beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.ENABLE_METERING
})
afterAll(() => {
    process.env = { ...saved }
})

describe('FK-R08 PredictionQueue 분기', () => {
    it('metering 칸 없음: executeFlow 가 같은 data 로 불리고 결과 그대로 (기록기 범위 없음)', async () => {
        mockExecuteFlow.mockResolvedValue({ ok: 1 })
        const data = flowData()
        const out = await makeQueue().processJob(data)
        expect(out).toEqual({ ok: 1 })
        expect(mockExecuteFlow).toHaveBeenCalledTimes(1)
        expect(mockExecuteFlow.mock.calls[0][0]).toBe(data)
        expect(mockMetering.runWithContext).not.toHaveBeenCalled()
        expect(mockMetering.getConfig).not.toHaveBeenCalled()
    })

    it('metering 칸 있음 + 켜짐: 실행 안에서 문맥(nonce 포함)이 보인다', async () => {
        process.env.ENABLE_METERING = 'true'
        process.env.METERING_STAGE = 'HOLD'
        process.env.METERING_REDIS_URL_STG = 'redis://127.0.0.1:1'
        process.env.METERING_REDIS_URL_PRD = process.env.METERING_REDIS_URL_STG
        process.env.METERING_VORA_KEY_HASH_STG = `sha256:${'a'.repeat(64)}`
        process.env.METERING_VORA_KEY_HASH_PRD = `sha256:${'a'.repeat(64)}`
        let seen: any
        mockExecuteFlow.mockImplementation(async () => {
            seen = mockMetering.getContext()
            return { ok: 1 }
        })
        await makeQueue().processJob(flowData({ metering }))
        expect(seen).toMatchObject({ step: 'chat:abc', ns: NS })
        expect(seen.nonce).toMatch(/^[0-9a-f]{12}$/)
    })

    it('metering 칸이 있어도 꺼짐이면 문맥 없이 실행', async () => {
        let seen: any = 'unset'
        mockExecuteFlow.mockImplementation(async () => {
            seen = mockMetering.getContext()
        })
        await makeQueue().processJob(flowData({ metering }))
        expect(seen).toBeUndefined()
    })

    it('agentflow generator job 은 executeFlow·미터링을 거치지 않는다', async () => {
        const out = await makeQueue().processJob({ isAgentFlowGenerator: true, metering, question: 'q' } as any)
        expect(out).toEqual({ generated: true })
        expect(mockExecuteFlow).not.toHaveBeenCalled()
        expect(mockMetering.runWithContext).not.toHaveBeenCalled()
    })

    it('custom function job 도 마찬가지', async () => {
        const out = await makeQueue().processJob({ isExecuteCustomFunction: true, metering, data: {} } as any)
        expect(out).toEqual({ custom: true })
        expect(mockExecuteFlow).not.toHaveBeenCalled()
        expect(mockMetering.runWithContext).not.toHaveBeenCalled()
    })
})
