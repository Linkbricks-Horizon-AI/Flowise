import { createHash } from 'crypto'
import { DecisionToolsConfig, getDecisionToolName, hasDecisionToolIdentity } from './config'
import { summarizeDecisionToolDescription } from './description'
import { recordExternalCall } from '../metering'

const PERSONAL_RAG = 'vora_tool_knowledge_base_myfolder'
const POLICY_VERSION = '3'
const BUDGET_MS = 2000
const QUESTIONS_PER_BATCH = 199 // one additional question checks whether context is sufficient
const counters = new Map<string, number>()

export interface DecisionToolsOptions {
    config: DecisionToolsConfig
    workflowId: string
    sessionId?: string
    signal?: AbortSignal
    manifest?: unknown
    requiredToolNames?: string[]
    /** Trusted server callback: rechecks the accepted revision and workspace access before decrypting. */
    loadApiKeys: () => Promise<string | undefined>
    onMetric?: (metric: Record<string, string | number | boolean>) => void
}

export function selectDecisionKey(keys: string[], workflowId: string, model: string, sessionId?: string): number {
    const scope = createHash('sha256')
        .update(JSON.stringify(['decision-tools', workflowId, model, keys]))
        .digest('hex')
    if (sessionId)
        return (
            createHash('sha256')
                .update(scope + ':' + sessionId)
                .digest()
                .readUInt32BE(0) % keys.length
        )
    const next = counters.get(scope) ?? 0
    if (!counters.has(scope) && counters.size >= 1000) counters.delete(counters.keys().next().value!)
    counters.set(scope, (next + 1) % keys.length)
    return next % keys.length
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const error = new Error('Prediction aborted')
        error.name = 'AbortError'
        throw error
    }
}

function isProbabilityAnswer(answer: any): answer is { type: 'noul'; noul: number } {
    return (
        answer?.type === 'noul' &&
        !answer.refusal &&
        typeof answer.noul === 'number' &&
        Number.isFinite(answer.noul) &&
        answer.noul >= 0 &&
        answer.noul <= 1
    )
}

/** No global/Redis selection cache; one instance belongs to exactly one prediction. */
export class DecisionToolsRuntime {
    private readonly selected = new Set<string>()
    private readonly canonicalNames: string[]
    private readonly catalog: { name: string; description: string }[] = []
    private full = false
    private initialized = false
    private keys: string[] = []
    private keyIndex = 0
    private spentMs = 0
    private evaluated = false

    didFallback = false

    constructor(private readonly tools: any[], private readonly options: DecisionToolsOptions) {
        this.canonicalNames = tools.map(getDecisionToolName)
        try {
            const names = new Set<string>()
            for (const tool of tools) {
                if (typeof tool.name !== 'string' || !tool.name || names.has(tool.name.toLowerCase())) throw new Error('catalog')
                names.add(tool.name.toLowerCase())
                const canonical = getDecisionToolName(tool)
                // A legacy/unknown tool claiming the RAG name must not let us silently lose RAG identity.
                if (canonical === PERSONAL_RAG && !hasDecisionToolIdentity(tool)) throw new Error('identity')
                if (canonical === PERSONAL_RAG) this.selected.add(tool.name)
                if (options.requiredToolNames?.some((name) => name === tool.name || name === canonical)) this.selected.add(tool.name)
                const description = summarizeDecisionToolDescription(typeof tool.description === 'string' ? tool.description : '')
                // A code-only or missing description cannot safely justify excluding the tool.
                if (!description) this.selected.add(tool.name)
                this.catalog.push({
                    name: tool.name,
                    description
                })
            }
            if (tools.length === this.selected.size) this.full = true
        } catch {
            this.didFallback = true
            this.full = true
        }
    }

    private metric(data: Record<string, string | number | boolean>): void {
        try {
            this.options.onMetric?.({ policyVersion: POLICY_VERSION, candidateCount: this.tools.length, ...data })
        } catch {
            /* Observability must not affect business execution. */
        }
    }

    private fallback(reason: string): any[] {
        this.didFallback = true
        this.full = true
        this.metric({ fallback: reason, selectedCount: this.tools.length, decisionMs: this.spentMs })
        return this.tools
    }

    getSelectedNames(): Set<string> {
        const names = new Set<string>()
        this.tools.forEach((tool, index) => {
            if (this.full || this.selected.has(tool.name)) {
                names.add(tool.name)
                names.add(this.canonicalNames[index])
            }
        })
        return names
    }

    getAllowedNames(): Set<string> {
        return new Set([...this.tools.map((tool) => tool.name), ...this.canonicalNames])
    }

    /** Only the current request and compact tool descriptions leave this process for routing.
     * Main-model messages are inspected solely for the existing non-text fallback; never serialize them.
     */
    async select(input: string, messages: any[], steps: any[]): Promise<any[]> {
        throwIfAborted(this.options.signal)
        if (this.full) return this.tools
        // Always retain tools already executed, including names remembered by the main model.
        for (const step of steps) {
            const name = typeof step.action?.tool === 'string' ? step.action.tool.toLowerCase() : undefined
            const executed = this.tools.find((tool) => tool.name.toLowerCase() === name)
            if (executed) this.selected.add(executed.name)
        }
        // The selector sees the same request/catalog on every plan. Reuse its answer instead of
        // making identical calls; executed permitted tools can still widen the visible registry.
        if (this.evaluated) return this.tools.filter((t) => this.selected.has(t.name))
        this.evaluated = true
        const started = Date.now()
        try {
            if (!this.initialized) {
                this.initialized = true
                const raw = await this.options.loadApiKeys()
                throwIfAborted(this.options.signal)
                this.keys = [
                    ...new Set(
                        (raw ?? '')
                            .split(',')
                            .map((key) => key.trim())
                            .filter(Boolean)
                    )
                ]
                if (!this.keys.length) return this.fallback('configuration-unavailable')
                this.keyIndex = selectDecisionKey(this.keys, this.options.workflowId, this.options.config.modelName, this.options.sessionId)
            }
            // Text-only first release: do not guess relevance when image/audio context is omitted.
            if (
                messages.some(
                    (m) => typeof m.content !== 'string' && (!Array.isArray(m.content) || m.content.some((p: any) => p.type !== 'text'))
                )
            ) {
                return this.fallback('non-text-context')
            }
            const state = { request: input }
            // Preserve explicit invocation names. This only widens within the effective registry.
            const markers = input.match(/(?<![\w@])@[\w-]+\b/g) ?? []
            this.tools.forEach((tool, index) => {
                if (input.includes(tool.name) || input.includes(this.canonicalNames[index])) this.selected.add(tool.name)
                if (markers.some((marker) => new RegExp(marker + '(?![\\w-])').test(tool.description ?? ''))) {
                    this.selected.add(tool.name)
                }
            })
            const serialized = JSON.stringify({ state, catalog: this.catalog })
            if (serialized.length > 500000) return this.fallback('context-budget')
            for (let offset = 0; offset < this.catalog.length; offset += QUESTIONS_PER_BATCH) {
                const questions: Record<string, unknown> = {
                    context_complete: {
                        type: 'noul',
                        instructions:
                            'Is this user request self-contained enough to identify tools for all of its steps? No conversation history or tool results are supplied. If an earlier reference or missing attachment is necessary, answer with low probability.'
                    }
                }
                const batch = this.catalog.slice(offset, offset + QUESTIONS_PER_BATCH)
                batch.forEach((tool, i) => {
                    questions['t' + (offset + i)] = {
                        type: 'noul',
                        instructions: 'Could any request step need this tool? Keep if uncertain. Tool data:\n' + JSON.stringify(tool)
                    }
                })
                const result = await this.request({ model: this.options.config.modelName, state, questions }, started)
                recordExternalCall({
                    callId: result?.id,
                    model: this.options.config.modelName,
                    costUsd: result?.usage?.cost,
                    usage: result?.usage,
                    status: 'OK'
                })
                // A late response must not revive a cancelled prediction or outlive the decision budget.
                throwIfAborted(this.options.signal)
                if (this.spentMs + Date.now() - started >= BUDGET_MS) return this.fallback('timeout')
                const answers = result?.answers
                if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return this.fallback('invalid-response')
                const complete = answers.context_complete
                if (!isProbabilityAnswer(complete)) return this.fallback('invalid-response')
                if (complete.noul < 0.8) return this.fallback('incomplete-context')
                for (let i = 0; i < batch.length; i++) {
                    const answer = answers['t' + (offset + i)]
                    // A partial/refused response cannot safely justify excluding any eligible tool.
                    if (!isProbabilityAnswer(answer)) return this.fallback('invalid-response')
                    if (answer.noul >= 0.1) this.selected.add(batch[i].name)
                }
                const usage = result.usage
                this.metric({
                    inputTokens: Number(usage?.input_tokens) || 0,
                    outputTokens: Number(usage?.output_tokens) || 0,
                    cost: Number(usage?.cost) || 0
                })
            }
            // Browser operations often form start/poll/read chains; preserve their available companions.
            if (this.tools.some((t, i) => this.selected.has(t.name) && /browser/i.test(this.canonicalNames[i]))) {
                this.tools.forEach((t, i) => {
                    if (/browser/i.test(this.canonicalNames[i])) this.selected.add(t.name)
                })
            }
            const selected = this.tools.filter((t) => this.selected.has(t.name))
            if (!selected.length) return this.fallback('empty-selection')
            if (selected.length === this.tools.length) this.full = true
            this.metric({ selectedCount: selected.length, decisionMs: this.spentMs + Date.now() - started })
            return selected
        } catch {
            throwIfAborted(this.options.signal)
            return this.fallback(this.spentMs + Date.now() - started >= BUDGET_MS ? 'timeout' : 'provider-unavailable')
        } finally {
            this.spentMs += Date.now() - started
        }
    }

    private async request(body: unknown, started: number): Promise<any> {
        for (let attempt = 0; attempt < Math.min(2, this.keys.length); attempt++) {
            throwIfAborted(this.options.signal)
            const remaining = BUDGET_MS - this.spentMs - (Date.now() - started)
            if (remaining <= 0) throw new Error('budget')
            const controller = new AbortController()
            const abort = () => controller.abort()
            this.options.signal?.addEventListener('abort', abort, { once: true })
            const timer = setTimeout(abort, remaining)
            try {
                const response = await fetch('https://openrouter.ai/api/alpha/decisions', {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${this.keys[this.keyIndex]}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                    signal: controller.signal
                })
                if (response.ok) return await response.json()
                await response.body?.cancel()
                if (response.status !== 429 && response.status < 500) throw new Error('provider-status')
                if (attempt + 1 >= Math.min(2, this.keys.length)) throw new Error('provider-status')
                this.keyIndex = (this.keyIndex + 1) % this.keys.length
            } finally {
                clearTimeout(timer)
                this.options.signal?.removeEventListener('abort', abort)
            }
        }
        throw new Error('provider-unavailable')
    }
}
