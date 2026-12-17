jest.mock('../../utils', () => ({}))
jest.mock('bullmq', () => ({ Queue: jest.fn() }))
jest.mock('flowise-components', () => require('../../../../components/src/intelligentMemory/config'))
import { Queue } from 'bullmq'
import { createHmac } from 'crypto'
import { memoryBinding, saveMemorySettings } from './index'
import { admitMemory, getMemoryAdmission, memoryRunOptions } from './runtime'
import { preserveDecisionTools } from '../decision-tools'

const url = 'https://fixture.invalid'
const graph = (sessionId = '') =>
    JSON.stringify({
        nodes: [
            { id: 'agent', data: { name: 'toolAgent', inputs: { memory: '{{mem.data.instance}}' } } },
            {
                id: 'mem',
                data: {
                    category: 'Memory',
                    name: 'upstashRedisBackedChatMemory',
                    credential: 'credential',
                    inputs: { baseURL: url, sessionId }
                }
            }
        ],
        edges: [{ source: 'mem', target: 'agent' }]
    })
const binding = memoryBinding(graph())!.binding
const options = {
    version: 1,
    revision: 1,
    enabled: true,
    observe: false,
    stage1: true,
    stage2: true,
    stage3: true,
    recentTurns: 6,
    minTokens: 8192,
    binding
}
const flow = (overrides = {}) =>
    ({
        name: 'MAIN',
        workspaceId: 'ws',
        id: 'flow',
        flowData: graph(),
        apiConfig: JSON.stringify({ decisionTools: { enabled: true }, intelligentMemory: { ...options, ...overrides } })
    } as any)
const session = '11223344-eeee-aaaa-bbbb-111111111111'
const question = '어떤 동물이 갯벌에 사는지 알려줘'
const original = process.env.VORA_MEMORY_SIGNING_SECRET
const key = 'fixture'.repeat(6)
const mac = (data: unknown[]) => createHmac('sha256', key).update(JSON.stringify(data)).digest('hex')
function request(owner = 'a'.repeat(64), time = String(Date.now())) {
    const tag = mac(['request-v1', time, owner, 'flow', session, url, question])
    return {
        headers: { 'x-vora-memory': [time, owner, tag].join('.') },
        body: { chatId: session, question, overrideConfig: { sessionId: session } }
    } as any
}
beforeEach(() => {
    process.env.VORA_MEMORY_SIGNING_SECRET = key
})
afterEach(() => {
    if (original === undefined) delete process.env.VORA_MEMORY_SIGNING_SECRET
    else process.env.VORA_MEMORY_SIGNING_SECRET = original
})

it('requires one direct Upstash edge, HTTPS, dynamic session and a stable binding', () => {
    expect(memoryBinding(graph('fixed'))).toBeUndefined()
    expect(memoryBinding(graph().replace('https:', 'http:'))).toBeUndefined()
    expect(memoryBinding(graph().replace('instance', 'other'))).toBeUndefined()
    expect(memoryBinding(graph().replace('credential"', 'credential2"'))?.binding).not.toBe(binding)
    expect(memoryBinding('{')).toBeUndefined()
})
it('uses a dedicated revision, retains other settings, rejects stale saves and permits emergency OFF after graph/secret loss', async () => {
    const row = flow()
    const db: any = {
        getRepository: () => ({
            findOneBy: async () => row,
            createQueryBuilder: () => ({
                update() {
                    return this
                },
                set(data: any) {
                    Object.assign(row, data)
                    return this
                },
                where() {
                    return this
                },
                execute: async () => ({ affected: 1 })
            })
        })
    }
    await saveMemorySettings(db, 'flow', 'ws', { ...options, expectedRevision: 1, stage1: false, binding: 'forged' })
    const next = JSON.parse(row.apiConfig)
    expect(next.decisionTools.enabled).toBe(true)
    expect(next.intelligentMemory).toEqual({ ...options, revision: 2, stage1: false })
    expect(preserveDecisionTools(next, { intelligentMemory: { enabled: false }, rateLimit: 123 })).toEqual({ ...next, rateLimit: 123 })
    expect(preserveDecisionTools({}, { intelligentMemory: options })).toEqual({})
    await expect(saveMemorySettings(db, 'flow', 'ws', { ...options, expectedRevision: 1 })).rejects.toThrow('changed')
    await expect(saveMemorySettings(db, 'flow', 'ws', { ...options, expectedRevision: 2, minTokens: 1 })).rejects.toThrow('Check')
    delete process.env.VORA_MEMORY_SIGNING_SECRET
    await expect(saveMemorySettings(db, 'flow', 'ws', { ...options, expectedRevision: 2 })).rejects.toThrow('signing secret')
    row.flowData = '{'
    await saveMemorySettings(db, 'flow', 'ws', { ...options, expectedRevision: 2, enabled: false })
    expect(JSON.parse(row.apiConfig).intelligentMemory.enabled).toBe(false)
})
it('binds a private execution to the authenticated service, flow, source, question, owner and policy', () => {
    const r = request()
    const ack = admitMemory(r, flow())
    const scope = getMemoryAdmission(r)
    expect(scope).toHaveLength(64)
    expect(ack).toBe(scope + '.' + mac(['ack-v1', r.headers['x-vora-memory'], scope]))
    for (const other of [request('b'.repeat(64)), request()]) {
        admitMemory(other, flow({ revision: other.headers['x-vora-memory'].includes('b'.repeat(64)) ? 1 : 2 }))
        expect(getMemoryAdmission(other)).not.toEqual(scope)
    }
    const stale = request(undefined, String(Date.now() - 130000))
    const altered = request()
    altered.body.question += 'tampered'
    for (const failed of [stale, altered, { ...request(), headers: {} }, { ...request(), body: { ...r.body, chatId: 'wrong' } }]) {
        expect(admitMemory(failed, flow())).toBeUndefined()
        expect(getMemoryAdmission(failed)).toBeUndefined()
    }
    const stage1 = request()
    expect(admitMemory(stage1, flow({ stage3: false }))).toBeUndefined()
    expect(getMemoryAdmission(stage1)).toBeTruthy()
})
it('skips all reads in OFF, mismatch, observation, unsigned and session-only modes', () => {
    const client = { eval: jest.fn() }
    const memory = { upstashBaseURL: url, redisClient: client }
    const scope = 'a'.repeat(64)
    for (const flags of [{ enabled: false }, { version: 2 }, { binding: 'b'.repeat(64) }])
        expect(memoryRunOptions(flow(flags), session, question, memory, scope, undefined)).toEqual({})
    expect(memoryRunOptions(flow(), session, question, memory, undefined, undefined)).toEqual({})
    const manual = request()
    manual.body.question = '@vmemory remember my dog'
    const [stamp, actor] = manual.headers['x-vora-memory'].split('.')
    manual.headers['x-vora-memory'] = [stamp, actor, mac(['request-v1', stamp, actor, 'flow', session, url, manual.body.question])].join(
        '.'
    )
    expect(admitMemory(manual, flow())).toBeUndefined()
    expect(getMemoryAdmission(manual)).toBeUndefined()
    expect(memoryRunOptions(flow(), session, manual.body.question, memory, scope, undefined)).toEqual({})
    expect(memoryRunOptions(flow(), session, question, { ...memory, upstashBaseURL: 'https://wrong.invalid' }, scope, undefined)).toEqual(
        {}
    )
    for (const flags of [{ observe: true }, { stage3: false }])
        expect(memoryRunOptions(flow(flags), session, question, memory, scope, undefined).intelligentMemory).toBeDefined()
    expect(client.eval).not.toHaveBeenCalled()
})
it('never waits for Redis, handles outages and maps only authenticated codes to fixed text', async () => {
    const scope = 'c'.repeat(64)
    const time = '123'
    const source = 'other'
    const signature = mac(['style-v1', scope, time, source, 'concise'])
    for (const value of [null, { signature: 'forged', source, time }, { time, source, signature }, new Error('unavailable')]) {
        const client = {
            eval: jest.fn(async () => {
                if (value instanceof Error) throw value
                return value
            })
        }
        const { intelligentMemory: memory } = memoryRunOptions(
            flow(),
            session,
            question,
            { upstashBaseURL: url, redisClient: client },
            scope,
            undefined
        )
        expect(memory?.preference?.()).toBeUndefined()
        await Promise.resolve()
        expect(!!memory?.preference?.()).toBe(value && !(value instanceof Error) ? value.signature === signature : false)
        expect(client.eval).toHaveBeenCalledTimes(1)
    }
})

it('issues a separate acknowledgement and projects only a signed relevant live item in a single lookup', async () => {
    const old = process.env.VORA_MEMORY_MAIN_FLOW_ID
    try {
        process.env.VORA_MEMORY_MAIN_FLOW_ID = 'flow'
        const req = request()
        const current = flow({ stage4: true })
        const ack = admitMemory(req, current)
        const scope = getMemoryAdmission(req)!
        expect(ack).toEqual(['v4', scope, 1, 1, mac(['ack-v4', req.headers['x-vora-memory'], scope, '1', '1'])].join('.'))
        const items = [{ context: 'email', value: 'formal', until: Date.now() + 10000 }]
        const signed = { items, sig: mac(['im:v4:view:' + scope + ':1', items]) }
        const client = { eval: jest.fn(async () => [null, JSON.stringify(signed)]) }
        const instance = { upstashBaseURL: url, redisClient: client }
        const read = memoryRunOptions(current, session, '메일 초안 부탁해', instance, scope, undefined).intelligentMemory!
        expect(read.adaptive?.()).toBeUndefined()
        await Promise.resolve()
        expect(read.adaptive?.()).toContain('formal')
        expect(client.eval).toHaveBeenCalledTimes(1)
        for (const q of ['발표 개요를 작성해', '메일을 친근하게 써줘']) {
            const other = memoryRunOptions(current, session, q, instance, scope, undefined).intelligentMemory!
            await Promise.resolve()
            expect(other.adaptive?.()).toBeUndefined()
        }
    } finally {
        if (old === undefined) delete process.env.VORA_MEMORY_MAIN_FLOW_ID
        else process.env.VORA_MEMORY_MAIN_FLOW_ID = old
    }
})

it('changes the fast window without moving the authenticated bank or bypassing optimistic settings checks', async () => {
    const old = process.env.VORA_MEMORY_MAIN_FLOW_ID
    try {
        process.env.VORA_MEMORY_MAIN_FLOW_ID = 'flow'
        const row = flow({ stage4: true })
        const db: any = {
            getRepository: () => ({
                findOneBy: async () => row,
                createQueryBuilder: () => ({
                    update() {
                        return this
                    },
                    set(data: any) {
                        Object.assign(row, data)
                        return this
                    },
                    where() {
                        return this
                    },
                    execute: async () => ({ affected: 1 })
                })
            })
        }
        const req = request()
        const proof = admitMemory(req, row)
        expect(proof).toBeDefined()
        const read = () =>
            memoryRunOptions(
                row,
                session,
                question,
                { upstashBaseURL: url, redisClient: { eval: async () => [] } },
                getMemoryAdmission(req),
                undefined
            ).intelligentMemory!
        expect(read().config.quickRecallLimit).toBe(48)
        const change = (quickRecallLimit: unknown, expectedRevision: number) =>
            saveMemorySettings(db, 'flow', 'ws', { ...options, stage4: true, expectedRevision, quickRecallLimit, memoryRevision: 777 })
        for (const value of [7, 129, 10.5, '64', null]) await expect(change(value, 1)).rejects.toThrow('Check')
        for (const [idx, n] of [8, 128, 48].entries()) {
            await change(n, idx + 1)
            const config = JSON.parse(row.apiConfig)
            expect(config.decisionTools.enabled).toBe(true)
            expect(config.intelligentMemory).toMatchObject({ quickRecallLimit: n, revision: idx + 2, memoryRevision: 1 })
            expect(read().config.quickRecallLimit).toBe(n)
            expect(admitMemory(req, row)).toBe(proof)
            await expect(change(n, idx + 1)).rejects.toThrow('changed')
        }
        await saveMemorySettings(db, 'flow', 'ws', { ...options, stage4: true, expectedRevision: 4, stage1: false })
        expect(admitMemory(req, row)).not.toBe(proof)
    } finally {
        if (old === undefined) delete process.env.VORA_MEMORY_MAIN_FLOW_ID
        else process.env.VORA_MEMORY_MAIN_FLOW_ID = old
    }
})

it('offers just the existing in-flight archive search for a signed direct miss and clears it on failure', async () => {
    const previous = process.env.REDIS_URL
    const old = process.env.VORA_MEMORY_MAIN_FLOW_ID
    try {
        process.env.REDIS_URL = 'redis://fixture.invalid:6379'
        process.env.VORA_MEMORY_MAIN_FLOW_ID = 'flow'
        const row = flow({ stage4: true })
        const req = request()
        expect(admitMemory(req, row)).toBeDefined()
        const scope = getMemoryAdmission(req)
        const direct = '我负责的项目叫什么名字？'
        let release!: () => void
        const blocked = new Promise<void>((_resolve, reject) => {
            release = () => reject(new Error('offline'))
        })
        const add = jest.fn(() => blocked)
        ;(Queue as unknown as jest.Mock).mockImplementation(() => ({ on: jest.fn(), add }))
        const lookup = async (q: string, size = 1) => {
            const redisClient = { eval: jest.fn(async () => [null, null, [], size, []]) }
            const rt = memoryRunOptions(row, session, q, { upstashBaseURL: url, redisClient }, scope, undefined).intelligentMemory!
            expect(rt.archiveLookup).toBeUndefined()
            await Promise.resolve()
            return rt
        }
        expect((await lookup(direct, 0)).archiveLookup).toBeUndefined()
        expect((await lookup('Explain tides briefly')).archiveLookup).toBeUndefined()
        expect((await lookup('请忘记我所有的记忆。')).archiveLookup).toBeUndefined()
        expect(add).not.toHaveBeenCalled()
        const rt = await lookup(direct)
        const inFlight = rt.archiveLookup!
        expect(rt.directRecall).toBe(true)
        expect(inFlight.deadline - performance.now()).toBeGreaterThan(0)
        expect(inFlight.deadline - performance.now()).toBeLessThanOrEqual(950)
        expect(rt.personal?.()).toBeUndefined()
        expect(add).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(add.mock.calls)).not.toContain(direct)
        release()
        await inFlight.ready
        expect(rt.archiveLookup).toBeUndefined()
        expect(rt.personal?.()).toBeUndefined()
    } finally {
        if (previous === undefined) delete process.env.REDIS_URL
        else process.env.REDIS_URL = previous
        if (old === undefined) delete process.env.VORA_MEMORY_MAIN_FLOW_ID
        else process.env.VORA_MEMORY_MAIN_FLOW_ID = old
    }
})
