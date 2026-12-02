import { z } from 'zod/v3'
import { DynamicStructuredTool } from '@langchain/core/tools'
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages'
import { DecisionToolsRuntime, DecisionToolsOptions, selectDecisionKey } from './runtime'
import { readDecisionToolsConfig, setDecisionToolIdentity } from './config'

const config = { version: 1 as const, enabled: true, modelName: 'provider/decision-model', credentialId: 'credential', revision: 1 }
const tool = (name: string) =>
    new DynamicStructuredTool({
        name,
        description: 'Description of ' + name,
        schema: z.object({ input: z.string() }),
        func: async () => 'result'
    })
const rag = () => {
    const value = tool('renamed_personal_folder')
    setDecisionToolIdentity(value, 'vora_tool_knowledge_base_myfolder', 'db-tool-id')
    return value
}
const messages = [new HumanMessage('Compare the contract and law')]
const fetchMock = jest.fn()
const originalFetch = global.fetch
const reply = (scores: Record<string, any> = {}, complete = 1) => ({
    ok: true,
    json: async () => ({
        answers: { context_complete: { type: 'noul', noul: complete }, ...scores },
        usage: { input_tokens: 10, cost: 0.001 }
    })
})
const scores = (...values: number[]) => Object.fromEntries(values.map((p, i) => ['t' + i, { type: 'noul', noul: p }]))
const options = (extra: Partial<DecisionToolsOptions> = {}): DecisionToolsOptions => ({
    config,
    workflowId: 'main',
    loadApiKeys: jest.fn(async () => 'key-one,key-two'),
    ...extra
})

beforeEach(() => {
    fetchMock.mockReset()
    global.fetch = fetchMock
})
afterAll(() => {
    global.fetch = originalFetch
})

test.each([
    undefined,
    null,
    '{}',
    '{broken',
    { decisionTools: { ...config, enabled: false } },
    { decisionTools: { ...config, enabled: 'true' } }
])('OFF/malformed config %p is a strict bypass', (value) => {
    expect(readDecisionToolsConfig(value)).toBeUndefined()
})

test('allows arbitrary single model IDs, rejects comma lists, and requires supported settings version', () => {
    expect(readDecisionToolsConfig({ decisionTools: config })).toEqual(config)
    expect(readDecisionToolsConfig({ decisionTools: { ...config, modelName: 'one,two' } })).toBeUndefined()
    expect(readDecisionToolsConfig({ decisionTools: { ...config, version: 2 } })).toBeUndefined()
})

test('retains enabled canonical RAG after name override without forcing any execution', async () => {
    const personal = rag()
    const all = [tool('search'), personal, tool('docs')]
    fetchMock.mockResolvedValue(reply(scores(0.9, 0, 0)))
    const runtime = new DecisionToolsRuntime(all, options())
    expect(await runtime.select('find a contract', messages, [])).toEqual([all[0], personal])
    expect(Object.keys(personal)).not.toContain('canonicalIdentity')
    expect(runtime.getSelectedNames().has('vora_tool_knowledge_base_myfolder')).toBe(true)
})

test('zero tools, one mandatory tool and duplicate names bypass the provider', async () => {
    for (const all of [[], [rag()], [tool('search'), tool('SEARCH')]]) {
        const load = jest.fn()
        expect(await new DecisionToolsRuntime(all, options({ loadApiKeys: load })).select('hi', messages, [])).toBe(all)
        expect(load).not.toHaveBeenCalled()
    }
    expect(fetchMock).not.toHaveBeenCalled()
})

test('does not invent disabled or disconnected candidates and has no selection count cap', async () => {
    const all = Array.from({ length: 7 }, (_, i) => tool('connected_' + i))
    fetchMock.mockResolvedValue(reply({ ...scores(...all.map(() => 1)), unknown_tool: { type: 'noul', noul: 1 } }))
    expect(await new DecisionToolsRuntime(all, options()).select('compound task', messages, [])).toEqual(all)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(Object.keys(body.questions)).toHaveLength(8)
    expect(body.questions.t0.instructions).not.toContain('parameters')
    expect(body.state).toEqual({ request: 'compound task' })
})

test('an empty selection restores the effective tools once without executing them', async () => {
    const all = [tool('search'), tool('docs')]
    const calls = all.map((value) => jest.spyOn(value, 'call'))
    const metric = jest.fn()
    fetchMock.mockResolvedValue(reply(scores(0, 0)))
    const runtime = new DecisionToolsRuntime(all, options({ onMetric: metric }))
    expect(await runtime.select('hi', messages, [])).toBe(all)
    expect(await runtime.select('hi', messages, [])).toBe(all)
    expect(runtime.getSelectedNames()).toEqual(runtime.getAllowedNames())
    expect(metric).toHaveBeenCalledWith(expect.objectContaining({ fallback: 'empty-selection' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    calls.forEach((call) => expect(call).not.toHaveBeenCalled())
})

test('keeps explicit editor markers and server-required routing candidates despite low scores', async () => {
    const docs = tool('docs_hub')
    docs.description = 'Use @vword or @voraword to create a document'
    const all = [docs, tool('other_required'), tool('unrelated')]
    fetchMock.mockResolvedValue(reply(scores(0, 0, 0)))
    const runtime = new DecisionToolsRuntime(all, options({ requiredToolNames: ['other_required'] }))
    expect(await runtime.select('@voraword 문서 생성', messages, [])).toEqual([all[0], all[1]])
})

test.each([undefined, NaN, Infinity, -1, 2, '0', null])(
    'invalid/missing individual probability %p restores all effective tools',
    async (value) => {
        fetchMock.mockResolvedValue(reply({ t0: { type: 'noul', noul: value }, t1: { type: 'noul', noul: 0 } }))
        const all = [tool('search'), tool('docs')]
        expect(await new DecisionToolsRuntime(all, options()).select('hi', messages, [])).toBe(all)
    }
)

test.each([undefined, null, [], {}, { type: 'bool', noul: 0 }, { type: 'noul', noul: 0, refusal: 'cannot classify' }])(
    'a malformed or refused tool answer %p invalidates the selection',
    async (answer) => {
        const all = [tool('search'), tool('docs'), tool('calendar')]
        fetchMock.mockResolvedValue(reply({ ...scores(1, 0, 0), t1: answer }))
        const runtime = new DecisionToolsRuntime(all, options())
        expect(await runtime.select('query', messages, [])).toBe(all)
        expect(await runtime.select('query', messages, [{ action: { tool: 'search' } }])).toBe(all)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    }
)

test('a refused context answer restores all tools even if it contains a numeric score', async () => {
    const all = [tool('search'), tool('docs')]
    fetchMock.mockResolvedValue(reply({ ...scores(1, 0), context_complete: { type: 'noul', noul: 1, refusal: 'cannot classify' } }))
    expect(await new DecisionToolsRuntime(all, options()).select('query', messages, [])).toBe(all)
})

test('plans reuse the initial selection and retain executed tools without repeating the decision', async () => {
    const all = [tool('search'), tool('docs'), rag()]
    fetchMock.mockResolvedValueOnce(reply(scores(1, 0, 0)))
    const runtime = new DecisionToolsRuntime(all, options())
    expect(await runtime.select('a compound task', messages, [])).toEqual([all[0], all[2]])
    const steps = [{ action: { tool: 'search' }, observation: 'Need a document' }]
    expect(
        await runtime.select('a compound task', [...messages, new ToolMessage({ content: 'Need a document', tool_call_id: 'one' })], steps)
    ).toEqual([all[0], all[2]])
    expect(await runtime.select('a compound task', messages, [...steps, { action: { tool: 'docs' }, observation: 'done' }])).toEqual(all)
    expect(fetchMock).toHaveBeenCalledTimes(1)
})

test.each(['No matching documents', '{"status":"failed"}', 'Success'])(
    'a business observation %s does not trigger full fallback',
    async (observation) => {
        const all = [tool('search'), tool('docs'), tool('calendar')]
        fetchMock.mockResolvedValue(reply(scores(1, 1, 0)))
        const runtime = new DecisionToolsRuntime(all, options())
        expect(await runtime.select('query', messages, [])).toEqual(all.slice(0, 2))
        expect(await runtime.select('query', messages, [{ action: { tool: 'search' }, observation }])).toEqual(all.slice(0, 2))
        expect(fetchMock).toHaveBeenCalledTimes(1)
    }
)

test('same plan reuses selection and parallel predictions never share their selected sets', async () => {
    const all = [tool('search'), tool('docs')]
    fetchMock.mockResolvedValueOnce(reply(scores(1, 0))).mockResolvedValueOnce(reply(scores(0, 1)))
    const a = new DecisionToolsRuntime(all, options({ sessionId: 'same' }))
    const b = new DecisionToolsRuntime(all, options({ sessionId: 'same' }))
    const result = await Promise.all([a.select('one', messages, []), b.select('two', messages, [])])
    expect(result).toEqual([[all[0]], [all[1]]])
    expect(await a.select('one', messages, [])).toEqual([all[0]])
    expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('retains executed names case-insensitively like the executor, without treating canonical metadata as an execution alias', async () => {
    const all = [tool('Actual_Search'), tool('renamed_docs'), tool('selected_tool')]
    setDecisionToolIdentity(all[1], 'canonical_docs', 'docs-id')
    fetchMock.mockResolvedValue(reply(scores(0, 0, 1)))
    const runtime = new DecisionToolsRuntime(all, options())
    expect(await runtime.select('hello', messages, [])).toEqual([all[2]])
    expect(await runtime.select('hello', messages, [{ action: { tool: 'actual_search' } }])).toEqual([all[0], all[2]])
    expect(await runtime.select('hello', messages, [{ action: { tool: 'canonical_docs' } }])).toEqual([all[0], all[2]])
    expect(fetchMock).toHaveBeenCalledTimes(1)
})

test('decision payload excludes the system prompt, history, arguments and results without changing main-model messages', async () => {
    fetchMock.mockResolvedValue(reply(scores(0, 1)))
    const history = [
        new SystemMessage('SYSTEM_MUST_STAY_LOCAL'),
        ...messages,
        new AIMessage({ content: '', tool_calls: [{ id: 'call-one', name: 'search', args: { input: 'contract law' } }] }),
        new ToolMessage({ content: 'Create a comparison document from these results', name: 'search', tool_call_id: 'call-one' })
    ]
    const original = JSON.stringify(history)
    const steps = [{ action: { tool: 'search' }, observation: history[3].content }]
    await new DecisionToolsRuntime([tool('search'), tool('docs')], options()).select('compare', history, steps)
    const body = fetchMock.mock.calls[0][1].body
    expect(JSON.parse(body).state).toEqual({ request: 'compare' })
    expect(body).not.toMatch(/SYSTEM_MUST_STAY_LOCAL|Compare the contract|contract law|Create a comparison|call-one|tool_calls/)
    expect(JSON.stringify(history)).toBe(original)
})

test('sends only name and compact description while leaving original descriptions and schemas intact', async () => {
    const value = new DynamicStructuredTool({
        name: 'writer',
        description: 'Use when writing is requested.\n' + 'A long manual paragraph.\n'.repeat(300) + '\n```js\nCODE_MUST_STAY_LOCAL\n```',
        schema: z.object({ private_parameter: z.string().describe('SCHEMA_MUST_STAY_LOCAL') }),
        func: async () => 'EXECUTION_CODE_MUST_STAY_LOCAL'
    })
    const originalDescription = value.description
    const originalSchema = value.schema
    fetchMock.mockResolvedValue(reply(scores(1)))
    expect(await new DecisionToolsRuntime([value], options()).select('write a report', messages, [])).toEqual([value])
    const body = fetchMock.mock.calls[0][1].body
    const entry = JSON.parse(JSON.parse(body).questions.t0.instructions.split('\n').at(-1))
    expect(Object.keys(entry)).toEqual(['name', 'description'])
    expect(entry.description.length).toBeLessThanOrEqual(800)
    expect(body).not.toMatch(/private_parameter|SCHEMA_MUST_STAY_LOCAL|CODE_MUST_STAY_LOCAL|returnDirect|parameters/)
    expect(value.description).toBe(originalDescription)
    expect(value.schema).toBe(originalSchema)
})

test('retains a tool with no routing prose and updates summaries from changed descriptions on the next request', async () => {
    const codeOnly = tool('code_only')
    codeOnly.description = '```js\nexecute()\n```'
    const changed = tool('changed')
    fetchMock.mockResolvedValue(reply(scores(0, 0)))
    expect(await new DecisionToolsRuntime([codeOnly, changed], options()).select('hello', messages, [])).toEqual([codeOnly])
    changed.description = 'Use for the newly added video capability.'
    await new DecisionToolsRuntime([codeOnly, changed], options()).select('hello', messages, [])
    expect(fetchMock.mock.calls[1][1].body).toContain('newly added video capability')
})

test('a newly connected tool is automatically present in the next request catalog', async () => {
    fetchMock.mockResolvedValue(reply(scores(0, 1)))
    const all = [tool('old'), tool('newly_connected')]
    expect(await new DecisionToolsRuntime(all, options()).select('new task', messages, [])).toEqual([all[1]])
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).questions.t1.instructions).toContain('newly_connected')
})

test.each(['revision', 'invalid-json', 'missing-answers', 'insufficient-context', 'multimodal'])(
    'falls back to all allowed tools on %s without retrying business tools',
    async (mode) => {
        const all = [tool('search'), tool('docs')]
        const opts = options()
        let context: any[] = messages
        if (mode === 'revision') opts.loadApiKeys = async () => undefined
        if (mode === 'invalid-json') fetchMock.mockRejectedValue(new Error('bad response'))
        if (mode === 'missing-answers') fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
        if (mode === 'insufficient-context') fetchMock.mockResolvedValue(reply(scores(0, 0), 0.3))
        if (mode === 'multimodal') context = [{ content: [{ type: 'image_url', image_url: 'image' }] }]
        const runtime = new DecisionToolsRuntime(all, opts)
        expect(await runtime.select('query', context, [])).toBe(all)
        const calls = fetchMock.mock.calls.length
        expect(await runtime.select('query', context, [{ action: { tool: 'search' } }])).toBe(all)
        expect(fetchMock.mock.calls.length).toBe(calls)
    }
)

test('abort cancels provider work and never resumes with fallback', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(
        (_url, init) =>
            new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(new Error('cancelled')))
                controller.abort()
            })
    )
    const runtime = new DecisionToolsRuntime([tool('search')], options({ signal: controller.signal }))
    await expect(runtime.select('query', messages, [])).rejects.toMatchObject({ name: 'AbortError' })
})

test('caller cancellation wins over a late successful provider response', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(async () => {
        controller.abort()
        return reply(scores(0, 0))
    })
    const runtime = new DecisionToolsRuntime([tool('search'), tool('docs')], options({ signal: controller.signal }))
    await expect(runtime.select('query', messages, [])).rejects.toMatchObject({ name: 'AbortError' })
})

test('a timeout consumes one prediction budget then permanently falls back', async () => {
    jest.useFakeTimers()
    try {
        fetchMock.mockImplementation(
            (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('timeout'))))
        )
        const all = [tool('search')]
        const metric = jest.fn()
        const runtime = new DecisionToolsRuntime(all, options({ onMetric: metric }))
        const pending = runtime.select('query', messages, [])
        await jest.advanceTimersByTimeAsync(2001)
        expect(await pending).toBe(all)
        await runtime.select('query', messages, [{ action: { tool: 'search' } }])
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(metric).toHaveBeenCalledWith(expect.objectContaining({ fallback: 'timeout' }))
    } finally {
        jest.useRealTimers()
    }
})

test('a response arriving after the deadline is discarded even if the provider ignored abort', async () => {
    jest.useFakeTimers()
    try {
        fetchMock.mockImplementation(async () => {
            jest.setSystemTime(Date.now() + 2001)
            return reply(scores(1, 0))
        })
        const all = [tool('search'), tool('docs')]
        expect(await new DecisionToolsRuntime(all, options()).select('query', messages, [])).toBe(all)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
        jest.useRealTimers()
    }
})

test.each([
    [401, 1],
    [429, 2],
    [503, 2]
])('HTTP %s restores all effective tools after at most %s bounded provider attempts', async (status, attempts) => {
    const all = [tool('search'), tool('docs')]
    fetchMock.mockResolvedValue({ ok: false, status, body: { cancel: jest.fn() } })
    const runtime = new DecisionToolsRuntime(all, options())
    expect(await runtime.select('query', messages, [])).toBe(all)
    expect(await runtime.select('query', messages, [])).toBe(all)
    expect(fetchMock).toHaveBeenCalledTimes(attempts)
})

test('invalid JSON in a successful HTTP response restores all effective tools', async () => {
    const all = [tool('search'), tool('docs')]
    fetchMock.mockResolvedValue({
        ok: true,
        json: async () => {
            throw new SyntaxError('Invalid JSON')
        }
    })
    expect(await new DecisionToolsRuntime(all, options()).select('query', messages, [])).toBe(all)
    expect(fetchMock).toHaveBeenCalledTimes(1)
})

test('199-tool batches evaluate every candidate with no top-K truncation', async () => {
    const all = Array.from({ length: 205 }, (_, i) => tool('tool_' + i))
    fetchMock.mockImplementation(async (_url, init) => {
        const body = JSON.parse(init.body)
        return reply(
            Object.fromEntries(
                Object.keys(body.questions)
                    .filter((k) => k !== 'context_complete')
                    .map((k) => [k, { type: 'noul', noul: 1 }])
            )
        )
    })
    expect(await new DecisionToolsRuntime(all, options()).select('whole task', messages, [])).toEqual(all)
    expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('an invalid later batch restores the whole effective registry, not only that batch', async () => {
    const all = Array.from({ length: 200 }, (_, i) => tool('tool_' + i))
    fetchMock.mockResolvedValueOnce(reply(scores(1, ...Array(198).fill(0)))).mockResolvedValueOnce(reply())
    const runtime = new DecisionToolsRuntime(all, options())
    expect(await runtime.select('query', messages, [])).toBe(all)
    expect(await runtime.select('query', messages, [])).toBe(all)
    expect(fetchMock).toHaveBeenCalledTimes(2)
})

test('session key assignment is stable; sessionless requests rotate', () => {
    const keys = ['a', 'b', 'c']
    expect(selectDecisionKey(keys, 'workflow', 'model', 'session')).toBe(selectDecisionKey(keys, 'workflow', 'model', 'session'))
    const choices = Array.from({ length: 4 }, () => selectDecisionKey(keys, 'workflow-round-robin', 'model'))
    expect(choices).toEqual([0, 1, 2, 0])
})

test('429 switches key once within the budget; diagnostics contain no keys or content', async () => {
    const metric = jest.fn()
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, body: { cancel: jest.fn() } }).mockResolvedValueOnce(reply(scores(1)))
    await new DecisionToolsRuntime([tool('search')], options({ onMetric: metric, sessionId: 'fixed' })).select(
        'private request',
        messages,
        []
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][1].headers.Authorization).not.toEqual(fetchMock.mock.calls[1][1].headers.Authorization)
    expect(JSON.stringify(metric.mock.calls)).not.toMatch(/key-one|key-two|private request|contract/)
})
