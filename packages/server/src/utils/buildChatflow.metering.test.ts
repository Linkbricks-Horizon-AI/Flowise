import { createMeteringMock } from '../metering/testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ ...jest.requireActual('flowise-components'), metering: mockMetering }))

// withMetering 은 fn 을 실행하지 않고 넘겨받은 인자만 기록한다 — executeFlow 가 같은 모듈 안에 있어 직접 mock 할 수 없다.
const mockWithMetering = jest.fn(async (_data: any, _fn: () => Promise<unknown>) => ({ done: true }))
jest.mock('../metering/withMetering', () => ({ withMetering: (d: any, f: any) => mockWithMetering(d, f) }))

const mockAddJob = jest.fn(async (_data: any) => ({ id: 'job-1' }))
jest.mock('../queue/waitUtils', () => ({ resilientWaitUntilFinished: jest.fn(async () => ({ done: true })) }))
jest.mock('./quotaUsage', () => ({
    checkPredictions: jest.fn(),
    checkStorage: jest.fn(),
    updatePredictionsUsageWithTimeout: jest.fn(),
    updateStorageUsage: jest.fn()
}))
jest.mock('./logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }))

const appServer: any = {
    AppDataSource: {
        getRepository: (entity: { name: string }) => ({
            findOneBy: async () =>
                ({
                    ChatFlow: { id: 'cf1', type: 'CHATFLOW', workspaceId: 'ws1' },
                    Workspace: { id: 'ws1', organizationId: 'org1' },
                    Organization: { id: 'org1', subscriptionId: 'sub1' }
                }[entity.name])
        })
    },
    identityManager: { getProductIdFromSubscription: async () => 'prod1' },
    abortControllerPool: { add: jest.fn(), remove: jest.fn() },
    queueManager: {
        getQueue: () => ({ addJob: mockAddJob, getQueueEvents: () => ({}), getQueue: () => ({}) })
    },
    usageCacheManager: {},
    sseStreamer: {},
    telemetry: {},
    cachePool: {},
    nodesPool: { componentNodes: {} }
}
jest.mock('../utils/getRunningExpressApp', () => ({ getRunningExpressApp: () => appServer }))

import { utilBuildChatflow } from './buildChatflow'
import { setRequestContext } from '../metering/requestContext'

const makeReq = (): any => ({
    params: { id: 'cf1' },
    body: { question: 'hi', chatId: 'chat1' },
    headers: {},
    files: [],
    protocol: 'http',
    get: (h: string) => (h === 'host' ? 'localhost' : undefined)
})
const ctx: any = { v: 1, step: 'chat:abc', ns: 'm:stg' }
const saved = process.env.MODE

beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.MODE
})
afterAll(() => {
    if (saved === undefined) delete process.env.MODE
    else process.env.MODE = saved
})

describe('buildChatflow 호출 지점 (FK-R03 / 연결)', () => {
    it('비큐: withMetering 으로 executeFlow 를 감싸고, executeData 에 metering 문맥이 실린다', async () => {
        const req = makeReq()
        setRequestContext(req, ctx)
        await utilBuildChatflow(req, true)
        expect(mockWithMetering).toHaveBeenCalledTimes(1)
        expect(mockWithMetering.mock.calls[0][0].metering).toBe(ctx)
        expect(typeof mockWithMetering.mock.calls[0][1]).toBe('function')
    })

    it('비큐 + 문맥 없음: executeData 에 metering 키 자체가 없다', async () => {
        await utilBuildChatflow(makeReq(), true)
        expect(mockWithMetering).toHaveBeenCalledTimes(1)
        expect('metering' in mockWithMetering.mock.calls[0][0]).toBe(false)
    })

    it('큐: job 데이터에 metering 이 실리고, 문맥이 없으면 키가 없다', async () => {
        process.env.MODE = 'queue'
        const req = makeReq()
        setRequestContext(req, ctx)
        await utilBuildChatflow(req, true)
        expect(mockAddJob.mock.calls[0][0].metering).toBe(ctx)
        expect(mockWithMetering).not.toHaveBeenCalled()

        await utilBuildChatflow(makeReq(), true)
        expect('metering' in mockAddJob.mock.calls[1][0]).toBe(false)
    })
})
