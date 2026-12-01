export interface DecisionToolsConfig {
    version: 1
    enabled: boolean
    modelName: string
    credentialId: string
    revision: number
}

export const DEFAULT_DECISION_MODEL = 'openai/gpt-6-luna-decisions'

/** Reading absent, disabled or malformed settings must never break an existing prediction. */
export function readDecisionToolsConfig(apiConfig: unknown): DecisionToolsConfig | undefined {
    try {
        const value = typeof apiConfig === 'string' ? JSON.parse(apiConfig) : apiConfig
        const config = (value as any)?.decisionTools
        if (config?.enabled !== true || config.version !== 1) return undefined
        if (!Number.isSafeInteger(config.revision) || config.revision < 1) return undefined
        if (typeof config.modelName !== 'string' || !config.modelName.trim() || /[,\s]/.test(config.modelName.trim())) return undefined
        if (typeof config.credentialId !== 'string' || !config.credentialId.trim()) return undefined
        return {
            version: 1,
            enabled: true,
            modelName: config.modelName.trim(),
            credentialId: config.credentialId,
            revision: config.revision
        }
    } catch {
        return undefined
    }
}

const identityKey = Symbol.for('flowise.decisionTools.canonicalIdentity')

export function setDecisionToolIdentity(tool: object, name: string, id: string): void {
    Object.defineProperty(tool, identityKey, { value: Object.freeze({ name, id }), enumerable: false, writable: false })
}

export function getDecisionToolName(tool: any): string {
    return tool[identityKey]?.name ?? tool.name
}

export function hasDecisionToolIdentity(tool: any): boolean {
    return Boolean(tool[identityKey])
}
