import { DataSource, IsNull } from 'typeorm'
import { StatusCodes } from 'http-status-codes'
import { DEFAULT_DECISION_MODEL, readDecisionToolsConfig, DecisionToolsOptions } from 'flowise-components'
import { ChatFlow } from '../../database/entities/ChatFlow'
import { Credential } from '../../database/entities/Credential'
import { WorkspaceShared } from '../../enterprise/database/entities/EnterpriseEntities'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { decryptCredentialData } from '../../utils'

export function parseApiConfig(value: string | null | undefined): Record<string, any> {
    const parsed = value ? JSON.parse(value) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid apiConfig')
    return parsed
}

/** Atomic compare-and-swap also protects the setting from stale Rate Limit / Override Config saves. */
export async function mutateApiConfig(
    dataSource: DataSource,
    id: string,
    workspaceId: string,
    change: (current: Record<string, any>, row: ChatFlow) => Record<string, any>
): Promise<ChatFlow> {
    const repo = dataSource.getRepository(ChatFlow)
    for (let attempt = 0; attempt < 5; attempt++) {
        const row = await repo.findOneBy({ id, workspaceId })
        if (!row) throw new InternalFlowiseError(StatusCodes.NOT_FOUND, 'Chatflow not found')
        const apiConfig = JSON.stringify(change(parseApiConfig(row.apiConfig), row))
        const query = repo
            .createQueryBuilder()
            .update(ChatFlow)
            .set({ apiConfig })
            .where({ id, workspaceId, apiConfig: row.apiConfig == null ? IsNull() : row.apiConfig })
        const result = await query.execute()
        if (result.affected === 1) return (await repo.findOneBy({ id, workspaceId }))!
    }
    throw new InternalFlowiseError(StatusCodes.CONFLICT, 'Configuration changed. Reload and try again.')
}

export async function getDecisionCredential(
    dataSource: DataSource,
    credentialId: string,
    workspaceId: string
): Promise<Credential | undefined> {
    if (!workspaceId || !credentialId) return undefined
    const repo = dataSource.getRepository(Credential)
    let credential = await repo.findOneBy({ id: credentialId, workspaceId })
    if (!credential) {
        const share = await dataSource
            .getRepository(WorkspaceShared)
            .findOneBy({ workspaceId, sharedItemId: credentialId, itemType: 'credential' })
        if (share) credential = await repo.findOneBy({ id: credentialId })
    }
    return credential?.credentialName === 'openRouterApi' ? credential : undefined
}

export async function updateDecisionTools(dataSource: DataSource, id: string, workspaceId: string, body: any): Promise<ChatFlow> {
    if (typeof body?.enabled !== 'boolean' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'enabled and expectedRevision are required')
    }
    let modelName: string | undefined
    let credentialId: string | undefined
    if (body.enabled) {
        modelName = typeof body.modelName === 'string' ? body.modelName.trim() : ''
        credentialId = typeof body.credentialId === 'string' ? body.credentialId.trim() : ''
        if (!modelName || modelName.length > 256 || /[,\s]/.test(modelName) || !credentialId || credentialId.length > 256) {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Enter one OpenRouter model name and select a credential')
        }
        if (!(await getDecisionCredential(dataSource, credentialId, workspaceId))) {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'An accessible OpenRouter API Key credential is required')
        }
    }
    return mutateApiConfig(dataSource, id, workspaceId, (current) => {
        const previous = current.decisionTools
        const revision = Number.isSafeInteger(previous?.revision) ? previous.revision : 0
        if (revision !== body.expectedRevision)
            throw new InternalFlowiseError(StatusCodes.CONFLICT, 'Decision Tools changed. Reload and try again.')
        return {
            ...current,
            decisionTools: {
                version: 1,
                enabled: body.enabled,
                modelName: modelName ?? (typeof previous?.modelName === 'string' ? previous.modelName : DEFAULT_DECISION_MODEL),
                credentialId: credentialId ?? (typeof previous?.credentialId === 'string' ? previous.credentialId : ''),
                revision: revision + 1
            }
        }
    })
}

export function preserveDecisionTools(current: Record<string, any>, incoming: Record<string, any>): Record<string, any> {
    const next = { ...incoming }
    delete next.intelligentMemory
    if (Object.prototype.hasOwnProperty.call(current, 'intelligentMemory')) next.intelligentMemory = current.intelligentMemory
    delete next.decisionTools
    if (Object.prototype.hasOwnProperty.call(current, 'decisionTools')) next.decisionTools = current.decisionTools
    return next
}

/** OFF has no extra DB/credential lookup. The closure is created only for an accepted ON request. */
export function decisionToolsRunOptions(
    dataSource: DataSource,
    accepted: ChatFlow,
    input: { chatId?: string; overrideConfig?: Record<string, any> },
    controller?: AbortController,
    onMetric?: DecisionToolsOptions['onMetric']
): { decisionTools?: DecisionToolsOptions } {
    const config = readDecisionToolsConfig(accepted.apiConfig)
    if (!config) return {}
    const workflowId = accepted.id
    const workspaceId = accepted.workspaceId
    return {
        decisionTools: {
            config,
            workflowId,
            sessionId: input.overrideConfig?.sessionId || input.chatId || undefined,
            signal: controller?.signal,
            manifest: input.overrideConfig?.decisionToolContext,
            onMetric,
            loadApiKeys: async () => {
                const current = await dataSource.getRepository(ChatFlow).findOneBy({ id: workflowId, workspaceId })
                const active = readDecisionToolsConfig(current?.apiConfig)
                if (
                    !active ||
                    active.revision !== config.revision ||
                    active.modelName !== config.modelName ||
                    active.credentialId !== config.credentialId
                )
                    return undefined
                const credential = await getDecisionCredential(dataSource, config.credentialId, workspaceId)
                if (!credential) return undefined
                const data = await decryptCredentialData(credential.encryptedData)
                return typeof data.openRouterApiKey === 'string' ? data.openRouterApiKey : undefined
            }
        }
    }
}
