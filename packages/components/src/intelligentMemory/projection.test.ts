import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages'
import { waitForDirectRecall, privateAnswerOnly, createMemoryProjection, MemoryRuntime } from './projection'
import { readIntelligentMemory } from './config'

const question = 'Explain coastal wetlands'
const config = {
    version: 1 as const,
    binding: 'a'.repeat(64),
    enabled: true,
    revision: 1,
    stage1: true,
    stage2: false,
    stage3: false,
    observe: false,
    minTokens: 512,
    recentTurns: 2
}
const runtime: MemoryRuntime = { config, question, sessionId: 'room' }
const pair = () => [new HumanMessage('Explain coastal habitats'), new AIMessage('Salt marshes shelter small birds. '.repeat(12))]
const raw = () => [new SystemMessage('system'), ...Array.from({ length: 6 }, pair).flat(), new HumanMessage(question)]
const projection = (flags: Partial<typeof config> = {}) => createMemoryProjection({ ...runtime, config: { ...config, ...flags } })

describe('request-local memory projection', () => {
    it('defaults to OFF for malformed, disabled, missing, unknown or unbound config', () => {
        for (const v of [
            undefined,
            '{',
            {},
            ...[
                { enabled: false },
                { enabled: 'false' },
                { version: 2 },
                { binding: null },
                { recentTurns: 0 },
                { minTokens: 1 },
                { revision: 0 },
                { stage1: false }
            ].map((x) => ({ intelligentMemory: { ...config, ...x } }))
        ])
            expect(readIntelligentMemory(v)).toBeUndefined()
        expect(readIntelligentMemory(JSON.stringify({ intelligentMemory: config }))).toEqual(config)
    })
    it('reduces old exact repeats only, preserving all recent turns, system and current prompt', () => {
        const messages = raw()
        const copy = JSON.stringify(messages)
        const selected = projection()(messages)
        expect(selected).toEqual([...messages.slice(0, 3), ...messages.slice(9)])
        expect(JSON.stringify(messages)).toBe(copy)
        expect(projection({ stage1: false })(messages)).toBe(messages)
        expect(projection({ minTokens: 8192 })(messages)).toBe(messages)
        expect(projection({ observe: true })(messages)).toBe(messages)
    })
    it('keeps the original for protected, malformed, multi-modal, incomplete or dependent turns', () => {
        for (const prompt of ['앞에서 한 답변을 다시 말해줘', 'Continue previous response', '@vhwp']) {
            const messages = [...raw().slice(0, -1), new HumanMessage(prompt)]
            expect(createMemoryProjection({ ...runtime, question: prompt })(messages)).toBe(messages)
        }
        for (const message of [
            new HumanMessage('Do not cancel my reservation'),
            new HumanMessage('https://example.org'),
            new HumanMessage('Protected 12345')
        ]) {
            const messages = raw().map((m, i) => (i % 2 === 1 && i < 10 ? message : m))
            expect(projection()(messages)).toBe(messages)
        }
        const messages = raw()
        messages[1] = new HumanMessage({ content: [{ type: 'text', text: 'attached' }] })
        expect(projection()(messages)).toBe(messages)
        expect(projection()(messages.slice(1))).toEqual(messages.slice(1))
    })
    it('extracts complete, relevant original sentences only and preserves the recent answers', () => {
        const answer = [
            'The marsh is beautiful.',
            ...Array(8).fill('A migrating bird can spend its entire summer here among the reeds and tall grasses close to the water.'),
            'These wetlands shelter fish.',
            'The estuary is quiet.'
        ].join(' ')
        const messages = raw()
        messages[2] = new AIMessage(answer)
        const out = projection({ stage1: false, stage2: true })(messages)
        expect(out[1]).toBe(messages[1])
        expect(out[2].content).toBe(
            '[Excerpts from an earlier reply] The marsh is beautiful. … These wetlands shelter fish. … The estuary is quiet.'
        )
        expect(out.slice(3)).toEqual(messages.slice(3))
        messages[2] = new AIMessage(answer + ' Keep 50% of the budget.')
        expect(projection({ stage1: false, stage2: true })(messages)).toBe(messages)
    })
    it('uses one snapshot even if a preference arrives late, and stops on changed history', () => {
        let pref: string | undefined
        const project = createMemoryProjection({ ...runtime, config: { ...config, stage3: true }, preference: () => pref })
        const messages = raw()
        const candidate = project(messages)
        pref = 'late'
        const scratch = [
            new AIMessage({ content: '', tool_calls: [{ name: 'lookup', args: {}, id: 'x' }] }),
            new ToolMessage({ content: 'value', tool_call_id: 'x' })
        ]
        expect(project([...messages, ...scratch])).toEqual([...candidate, ...scratch])
        const changed = raw()
        changed[1] = new HumanMessage('a different message')
        expect(project(changed)).toBe(changed)
        expect(project(messages)).toBe(messages)
    })
    it('can use a preference alone without replacing the current instruction', () => {
        const preference = jest.fn(() => 'Prefer concise answers.')
        const project = (q: string) =>
            createMemoryProjection({ ...runtime, question: q, config: { ...config, stage1: false, stage3: true }, preference })
        const short = [new SystemMessage('prompt'), new HumanMessage(question)]
        expect(project(question)(short).map((m) => m.content)).toEqual(['prompt', 'Prefer concise answers.', question])
        const q = 'Explain in detail please'
        const override = [short[0], new HumanMessage(q)]
        expect(project(q)(override)).toBe(override)
        expect(preference).toHaveBeenCalledTimes(1)
    })
})

it('applies adaptive memory independently after selection, explicit preferences take priority', () => {
    const input = raw()
    const projected = (stage3: boolean, stage4: boolean, observe = false) =>
        createMemoryProjection({
            ...runtime,
            config: { ...config, stage1: false, stage3, stage4, observe },
            preference: () => 'saved',
            adaptive: () => 'inferred'
        })(input)
    expect(projected(false, true).at(-2)?.content).toBe('inferred')
    expect(projected(true, true).at(-2)?.content).toBe('saved')
    expect(projected(false, false)).toBe(input)
    expect(projected(false, true, true)).toBe(input)
})

it('traces only numeric guards and flags, keeping protected turns unchanged', () => {
    const metric = jest.fn()
    const cfg = { ...config, stage1: false, stage3: true }
    for (const q of ['이전 내용을 알려줘', '간결하게 설명해 줘']) {
        const messages = [new SystemMessage('system'), new HumanMessage(q)]
        const project = createMemoryProjection({ ...runtime, config: cfg, question: q, preference: () => 'sensitive', metric })
        expect(project(messages)).toBe(messages)
    }
    expect(metric.mock.calls[0][0]).toEqual({ guard: 2 })
    expect(metric.mock.calls[1][0]).toMatchObject({ styleBlocked: true, preference: false })
    expect(metric.mock.calls.flat().every((m) => Object.values(m).every((v) => ['number', 'boolean'].includes(typeof v)))).toBe(true)
})

it('keeps every original message on selector fallback and only appends relevant signed context after selection', () => {
    const input = raw()
    const options = { ...runtime, config: { ...config, stage4: true }, personal: () => 'private fact' }
    const out = createMemoryProjection(options)(input, true)
    expect(out.slice(0, -2)).toEqual(input.slice(0, -1))
    expect(out.at(-2)?.content).toBe('private fact')
    expect(out.at(-1)).toBe(input.at(-1))
    for (const c of [{ stage4: false }, { observe: true }, { enabled: false }]) {
        const project = createMemoryProjection({ ...options, config: { ...options.config, ...c } })
        expect(project(input, true)).toBe(input)
    }
    const q = '내 친구 이름 기억해?'
    const history = [new SystemMessage('base'), new HumanMessage(q)]
    expect(createMemoryProjection({ ...options, question: q })(history).at(-2)?.content).toBe('private fact')
})

it('isolates plain personal answers from mixed actions and tool requests', () => {
    const opts = { ...runtime, config: { ...config, stage4: true }, personal: () => 'signed fact' }
    expect(privateAnswerOnly({ ...opts, question: '내 가장 친한 친구 이름은?' })).toBe(true)
    for (const question of [
        "What's the weather in my city?",
        '내 주문 어디까지 왔어?',
        '내 친구 이름을 넣은 편지를 써줘',
        'Email my best friend the summary',
        '내 절친한테 메일 발송해줘',
        '내 절친 이름과 함께 파일 만들어줘',
        '내 친구 이름으로 검색해줘',
        '오늘 날씨 알려줘'
    ]) {
        expect(privateAnswerOnly({ ...opts, question })).toBe(false)
    }
    expect(privateAnswerOnly({ ...opts, question: '내 가장 친한 친구 이름은?', personal: () => undefined })).toBe(false)
})

describe('joining remote evidence on a direct question', () => {
    const pending = (): MemoryRuntime => ({
        ...runtime,
        question: '我负责的项目叫什么名字？',
        personal: () => undefined,
        directRecall: true,
        config: { ...config, stage4: true },
        archiveLookup: { ready: new Promise<void>(() => undefined), deadline: performance.now() + 950 }
    })
    afterEach(() => {
        jest.useRealTimers()
    })

    it('does not create a timer for hot, disabled, unrelated, overlong, expired or cancelled requests', () => {
        jest.useFakeTimers()
        const base = pending()
        const abort = new AbortController()
        abort.abort()
        expect(waitForDirectRecall(base, abort.signal)).toBeUndefined()
        for (const change of [{ enabled: false }, { observe: true }, { stage4: false }]) {
            expect(waitForDirectRecall({ ...base, config: { ...base.config, ...change } })).toBeUndefined()
        }
        for (const change of [
            { directRecall: false },
            { personal: undefined },
            { question: 'x'.repeat(151) },
            { notice: 'forget' },
            { archiveLookup: undefined },
            { archiveLookup: { ...base.archiveLookup!, deadline: performance.now() } }
        ]) {
            expect(waitForDirectRecall({ ...base, ...change })).toBeUndefined()
        }
        expect(jest.getTimerCount()).toBe(0)
    })

    it.each([0, 760])('charges elapsed selection time against the deadline (%i ms elapsed)', async (elapsed) => {
        jest.useFakeTimers()
        const opts = pending()
        jest.advanceTimersByTime(elapsed)
        let finished = false
        const joined = waitForDirectRecall(opts)!.then(() => (finished = true))
        jest.advanceTimersByTime(Math.min(850, 950 - elapsed) - 1)
        await Promise.resolve()
        expect(finished).toBe(false)
        jest.advanceTimersByTime(1)
        await joined
        expect(finished).toBe(true)
        expect(privateAnswerOnly(opts)).toBe(false)
        expect(jest.getTimerCount()).toBe(0)
    })

    it('settles immediately on abort, failure or completion without orphaned timers', async () => {
        jest.useFakeTimers()
        const abort = new AbortController()
        const opts = pending()
        const joined = waitForDirectRecall(opts, abort.signal)
        expect(jest.getTimerCount()).toBe(1)
        abort.abort()
        await joined
        expect(jest.getTimerCount()).toBe(0)
        for (const failed of [true, false]) {
            opts.archiveLookup!.ready = failed ? Promise.reject(new Error('offline')) : Promise.resolve()
            await waitForDirectRecall(opts)
            expect(jest.getTimerCount()).toBe(0)
        }
    })
})
