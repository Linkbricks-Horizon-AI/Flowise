jest.mock('../../utils', () => ({}))
jest.mock('bullmq', () => ({ Queue: jest.fn() }))
jest.mock('flowise-components', () => require('../../../../components/src/intelligentMemory/config'))
import { Queue } from 'bullmq'
import { authenticateRecord, bankKey, cacheRows, consolidateFacts, openPreview, personalEdit, recallFacts } from './knowledge'
import { createHmac } from 'crypto'
import { interval, terms } from './hybrid'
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
        expect((await lookup('내 친한 친구 이름 알려주고 연락해 줘')).archiveLookup).toBeUndefined()
        expect((await lookup('그의 친한 친구 이름 알려줘')).archiveLookup).toBeUndefined()
        expect(add).not.toHaveBeenCalled()
        const rt = await lookup(direct)
        const inFlight = rt.archiveLookup!
        expect(rt.directRecall).toBe(true)
        expect(inFlight.deadline - performance.now()).toBeGreaterThan(0)
        expect(inFlight.deadline - performance.now()).toBeLessThanOrEqual(950)
        expect(rt.personal?.()).toBeUndefined()
        expect(add).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(add.mock.calls)).not.toContain(direct)
        const friend = '내 친한 친구 이름 알려줘'
        const other = await lookup(friend)
        expect(other.question).toBe(friend)
        expect(other.archiveLookup).toBeDefined()
        expect(add).toHaveBeenCalledTimes(2)
        expect(JSON.stringify(add.mock.calls)).not.toContain(friend)
        release()
        await Promise.all([inFlight.ready, other.archiveLookup!.ready])
        expect(other.archiveLookup).toBeUndefined()
        expect(rt.archiveLookup).toBeUndefined()
        expect(rt.personal?.()).toBeUndefined()
    } finally {
        if (previous === undefined) delete process.env.REDIS_URL
        else process.env.REDIS_URL = previous
        if (old === undefined) delete process.env.VORA_MEMORY_MAIN_FLOW_ID
        else process.env.VORA_MEMORY_MAIN_FLOW_ID = old
    }
})

it('ranks recent and archived evidence together without an extra lookup or stale version', async () => {
    const scope = 'c'.repeat(64)
    const base = bankKey(scope, 1)
    const now = Date.now()
    const sign = (suffix: string, row: object) => JSON.stringify([row, authenticateRecord(key, base + suffix, row)])
    const source = { at: now - 1000, expiresAt: now + 30000, fingerprint: 'f', event: 'e', session: 's' }
    const job = consolidateFacts([], personalEdit('제 직업은 개발자입니다')!, source, now)[0]
    const hot = [sign(':hot', { ...job, vectorId: 'b'.repeat(64) })]
    const old = consolidateFacts([], personalEdit('내 절친은 가람이야')!, source, now)[0]
    const pair = (row: typeof old, token: string) => {
        const [slot, id, archive] = cacheRows(key, base, [{ ...row, vectorId: token.repeat(64) }])[0]
        return ['v' + archive, 'e' + sign(':directory', { slot, id })]
    }
    const pairs = [...pair(old, 'a'), ...pair({ ...job, value: '과거직업' }, 'd')]
    const redisClient = { eval: jest.fn(async () => [null, null, hot, 2, pairs]) }
    const runtime = memoryRunOptions(flow({ stage4: true }), session, '내 프로필', { upstashBaseURL: url, redisClient }, scope, undefined)
        .intelligentMemory!
    await Promise.resolve()
    const hint = runtime.personal?.()
    expect(hint).toContain('개발자')
    expect(hint).toContain('가람')
    expect(hint).not.toContain('과거직업')
    expect(hint).toContain('"supportAtIndex":1')
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 6000)
    try {
        expect(runtime.personal?.()).toContain('개발자')
        expect(runtime.personal?.()).not.toContain('가람')
        clock.mockReturnValue(now + 31000)
        expect(runtime.personal?.()).toBeUndefined()
    } finally {
        clock.mockRestore()
    }
    expect(redisClient.eval).toHaveBeenCalledTimes(1)
    expect(runtime.archiveLookup).toBeUndefined()
})

it('preserves the occurrence date and evidence count after the source and fast cache expire', () => {
    const base = bankKey('a'.repeat(64), 1)
    const now = Date.parse('2026-12-17T05:00:00+09:00')
    const fact = {
        subject: 'self',
        kind: 'decision' as const,
        label: '결정',
        value: '한울',
        cause: '비용',
        quote: '어제 나는 비용 때문에 한울을 골랐다'
    }
    const source = { at: now - 1000, expiresAt: now + 30000, fingerprint: 'source-one', event: 'e', session: 's' }
    const first = consolidateFacts([], { facts: [fact] }, source, now)
    const rows = consolidateFacts(first, { facts: [fact] }, { ...source, fingerprint: 'source-two', at: now }, now)
    const [slot, id, archive] = cacheRows(key, base, [{ ...rows[0], vectorId: 'f'.repeat(64) }])[0]
    const entry = { slot, id }
    const pairs = ['v' + archive, 'e' + JSON.stringify([entry, authenticateRecord(key, base + ':directory', entry)])]
    const later = now + 90000
    const archived = openPreview(key, base, pairs, later, [])
    const result = recallFacts(archived, '어제 내가 결정한 이유는?', later)
    expect(result).toContain('2026-12-16')
    expect(result).toContain('비용')
    expect(result).toContain('"supportAtIndex":2')
    expect(recallFacts(archived, '오늘 내가 결정한 이유는?', later)).toBeUndefined()
    expect(archive).not.toContain('source-')
    expect(archive).not.toContain(fact.quote)
    expect(cacheRows(key, base, archived)[0][2]).toBe(archive)
})

it('keeps Korean two-character nouns and stable interests when an unrelated date is mentioned', () => {
    expect(terms('요가 작가 회의 합의 등산을')).toEqual(['요가', '작가', '회의', '합의', '등산'])
    const at = Date.parse('2026-12-17T05:00:00+09:00')
    const source = { at, expiresAt: at + 90 * 86400000, fingerprint: 'a', event: 'e', session: 's' }
    const rows = consolidateFacts(
        [],
        { facts: [{ kind: 'interest', subject: 'self', label: '취미', value: '요가', quote: '최근 내 취미는 요가야' }] },
        source,
        at
    )
    expect(recallFacts(rows, '이번 주말 내 취미로 뭐 할까?', at + 40 * 86400000)).toContain('요가')
    expect(interval('작년 12월 3일', Date.parse('2027-01-05T05:00:00+09:00'))).toEqual(interval('2026年12月3日', at))
    for (const q of [
        '昨日',
        '昨天',
        'yesterday',
        'gestern',
        'hier',
        "Qu'ai-je fait hier ?",
        'ayer',
        'ieri',
        'ontem',
        'вчера',
        'أمس',
        'بالأمس'
    ])
        expect(interval(q, at)).toEqual(interval('어제', at))
    for (const q of ['Was ist hier passiert?', 'Was macht die AI hier?', 'este mesmo', 'أمسية', 'player', 'questo soggiorno'])
        expect(interval(q, at)).toBeUndefined()
})

it('uses a grounded second search within one original deadline and serves the first verified evidence without waiting for it', async () => {
    const previous = process.env.REDIS_URL
    process.env.REDIS_URL = 'redis://fixture.invalid:6379'
    try {
        const scope = 'f'.repeat(64)
        const base = bankKey(scope, 1)
        const at = Date.now()
        const source = { at: at - 5000, expiresAt: at + 50000, event: 'x', session: 's', fingerprint: 'fp' }
        const rows = consolidateFacts(
            [],
            {
                facts: [
                    ...personalEdit('내 프로젝트는 모래성이야')!.facts,
                    {
                        kind: 'decision',
                        label: '결정',
                        value: '출시',
                        subject: '모래성',
                        quote: '모래성 예산 때문에 출시 결정',
                        cause: '예산'
                    }
                ]
            },
            source,
            at
        )
        const [first, second] = cacheRows(
            key,
            base,
            rows.map((r, i) => ({ ...r, vectorId: String(i).repeat(64) }))
        )
        const entries = new Map(
            [first, second].map(([slot, id]) => {
                const entry = { slot, id }
                return [slot, JSON.stringify([entry, authenticateRecord(key, base + ':directory', entry)])]
            })
        )
        const add = jest.fn(async () => undefined)
        let finish!: () => void
        const finishing = new Promise<void>((resolve) => {
            finish = resolve
        })
        const client = {
            get: jest
                .fn()
                .mockResolvedValueOnce(JSON.stringify([first[2]]))
                .mockImplementationOnce(async () => {
                    await finishing
                    return JSON.stringify([second[2]])
                })
        }
        const redisClient = {
            eval: jest.fn(async (lua: string, _keys: string[], args: string[]) => {
                if (lua.includes('HMGET')) return args.map((k) => entries.get(k))
                if (lua.includes('local function cache')) return 1
                return [null, null, [], 2, []]
            })
        }
        let execute!: typeof memoryRunOptions
        jest.isolateModules(() => {
            const q = require('bullmq').Queue as jest.Mock
            q.mockImplementation(() => ({ on: jest.fn(), add, client }))
            execute = require('./runtime').memoryRunOptions
        })
        const rt = execute(
            flow({ stage4: true }),
            session,
            'What did I decide and why?',
            { upstashBaseURL: url, redisClient },
            scope,
            undefined
        ).intelligentMemory!
        await Promise.resolve()
        const waiting = rt.archiveLookup!
        expect(waiting).toBeDefined()
        await waiting.ready
        expect(rt.personal?.()).toContain('모래성')
        expect(rt.personal?.()).not.toContain('예산')
        expect(add).toHaveBeenCalledTimes(2)
        expect(JSON.stringify(add.mock.calls)).not.toMatch(/모래성|예산|출시|What did I decide/)
        finish()
        for (let n = 0; n < 50 && !rt.personal?.()?.includes('예산'); n++) await new Promise((resolve) => setTimeout(resolve, 10))
        expect(rt.personal?.()).toContain('예산')
        expect(add).toHaveBeenCalledTimes(2)
        expect(rt.archiveLookup).toBeUndefined()
    } finally {
        if (previous === undefined) delete process.env.REDIS_URL
        else process.env.REDIS_URL = previous
    }
})
