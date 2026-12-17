import { createHash } from 'crypto'
import { DataSource } from 'typeorm'
import { StatusCodes } from 'http-status-codes'
import { validMemoryChoices, IntelligentMemoryConfig } from 'flowise-components'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { mutateApiConfig } from '../decision-tools'

export function memoryBinding(flowData: string) {
    try {
        const graph = JSON.parse(flowData)
        const agents = graph.nodes.filter((n: any) => n.data.name === 'toolAgent')
        const memories = graph.nodes.filter((n: any) => n.data.category === 'Memory')
        const m = memories[0]
        const agent = agents[0]
        if (
            agents.length !== 1 ||
            memories.length !== 1 ||
            graph.nodes.some((node: any) => node.data.category === 'Agents' && node.id !== agent.id) ||
            m.data.name !== 'upstashRedisBackedChatMemory' ||
            !m.data.inputs.baseURL ||
            m.data.inputs.sessionId ||
            agent.data.inputs.chatPromptTemplate ||
            agent.data.inputs.memory !== '{{' + m.id + '.data.instance}}' ||
            !graph.edges.some((e: any) => e.source === m.id && e.target === agent.id)
        )
            return
        const url = new URL(m.data.inputs.baseURL)
        if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return
        const binding = createHash('sha256')
            .update(JSON.stringify([agent.id, m.id, url.origin, m.data.credential, m.data.inputs.memoryKey]))
            .digest('hex')
        return { binding, origin: url.origin, nodeId: m.id }
    } catch {
        return
    }
}

export async function saveMemorySettings(dataSource: DataSource, id: string, workspaceId: string, body: any) {
    if (!validMemoryChoices(body) || !Number.isSafeInteger((body as any).expectedRevision) || (body as any).expectedRevision < 0)
        throw new InternalFlowiseError(
            StatusCodes.BAD_REQUEST,
            'Check memory stages, history threshold, recent turns and fast recall limit'
        )
    return mutateApiConfig(dataSource, id, workspaceId, (current, row) => {
        const prev = current.intelligentMemory
        const revision = Number.isSafeInteger(prev?.revision) ? prev.revision : 0
        if (revision !== (body as any).expectedRevision)
            throw new InternalFlowiseError(StatusCodes.CONFLICT, 'Memory settings have changed. Reload and try again.')
        const target = memoryBinding(row.flowData)
        if (body.enabled && (!target || /smart/i.test(row.name)))
            throw new InternalFlowiseError(
                StatusCodes.BAD_REQUEST,
                'Requires one Tool Agent connected to a single Upstash memory with a dynamic session. Smart workflows are excluded.'
            )
        if (body.enabled && !body.observe && !memorySecret())
            throw new InternalFlowiseError(
                StatusCodes.BAD_REQUEST,
                'Active stages require a shared VORA memory signing secret on the service, Web and Worker.'
            )
        const { enabled, stage1, stage2, stage3, observe, recentTurns, minTokens } = body
        const stage4 = body.stage4 ?? prev?.stage4 ?? false
        if (enabled && stage4 && id !== process.env.VORA_MEMORY_MAIN_FLOW_ID)
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Adaptive memory is available only on the configured MAIN workflow')
        const quickRecallLimit = body.quickRecallLimit ?? prev?.quickRecallLimit ?? 48
        const samePolicy =
            prev?.version === 1 &&
            prev?.enabled &&
            enabled &&
            prev?.stage4 &&
            stage4 &&
            revision > 0 &&
            prev.binding === target?.binding &&
            prev.stage1 === stage1 &&
            prev.stage2 === stage2 &&
            prev.stage3 === stage3 &&
            prev.observe === observe &&
            prev.recentTurns === recentTurns &&
            prev.minTokens === minTokens
        const preserveStyle =
            prev?.enabled &&
            enabled &&
            prev?.stage3 &&
            stage3 &&
            prev?.binding === target?.binding &&
            prev?.stage1 === stage1 &&
            prev?.stage2 === stage2 &&
            prev?.observe === observe &&
            prev?.recentTurns === recentTurns &&
            prev?.minTokens === minTokens &&
            !!prev?.stage4 !== stage4
        const config: IntelligentMemoryConfig = {
            version: 1,
            revision: revision + 1,
            enabled,
            stage1,
            stage2,
            stage3,
            ...(stage4 || body.stage4 === false ? { stage4 } : {}),
            ...(preserveStyle ? { styleRevision: prev.styleRevision ?? prev.memoryRevision ?? revision } : {}),
            ...(samePolicy
                ? { memoryRevision: prev.memoryRevision ?? revision, ...(prev.styleRevision ? { styleRevision: prev.styleRevision } : {}) }
                : {}),
            ...(stage4 || body.quickRecallLimit !== undefined || prev?.quickRecallLimit !== undefined ? { quickRecallLimit } : {}),
            observe,
            recentTurns,
            minTokens,
            binding: target?.binding ?? ''
        }
        return { ...current, intelligentMemory: config }
    })
}

export function memorySecret() {
    const v = process.env.VORA_MEMORY_SIGNING_SECRET
    return v && v.length >= 32 ? v : undefined
}
