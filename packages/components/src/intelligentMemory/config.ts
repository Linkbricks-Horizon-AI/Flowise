export interface IntelligentMemoryConfig {
    version: 1
    revision: number
    enabled: boolean
    stage1: boolean
    stage2: boolean
    stage3: boolean
    stage4?: boolean
    styleRevision?: number
    memoryRevision?: number
    quickRecallLimit?: number
    observe: boolean
    recentTurns: number
    minTokens: number
    binding: string
}

export type MemoryChoices = Omit<IntelligentMemoryConfig, 'revision' | 'binding' | 'version' | 'memoryRevision'>

export function validMemoryChoices(c: any): c is MemoryChoices {
    return (
        !!c &&
        ['enabled', 'stage1', 'stage2', 'stage3', 'observe'].every((k) => typeof c[k] === 'boolean') &&
        (!c.enabled || c.stage1 || c.stage2 || c.stage3 || c.stage4) &&
        (c.stage4 === undefined || typeof c.stage4 === 'boolean') &&
        (c.styleRevision === undefined || (Number.isSafeInteger(c.styleRevision) && c.styleRevision > 0)) &&
        (c.quickRecallLimit === undefined ||
            (Number.isSafeInteger(c.quickRecallLimit) && c.quickRecallLimit >= 8 && c.quickRecallLimit <= 128)) &&
        Number.isSafeInteger(c.recentTurns) &&
        c.recentTurns >= 2 &&
        c.recentTurns <= 24 &&
        Number.isSafeInteger(c.minTokens) &&
        c.minTokens >= 512 &&
        c.minTokens <= 65536
    )
}

export function readIntelligentMemory(raw: unknown): IntelligentMemoryConfig | undefined {
    // Fast negative check. Most chatflows have never saved these settings.
    if (!raw || (typeof raw === 'string' && !raw.includes('"intelligentMemory"'))) return
    try {
        const c = (typeof raw === 'string' ? JSON.parse(raw) : raw)?.intelligentMemory
        if (
            c?.enabled === true &&
            c.version === 1 &&
            Number.isSafeInteger(c.revision) &&
            c.revision > 0 &&
            (c.memoryRevision === undefined ||
                (Number.isSafeInteger(c.memoryRevision) && c.memoryRevision > 0 && c.memoryRevision <= c.revision)) &&
            typeof c.binding === 'string' &&
            /^[a-f0-9]{64}$/.test(c.binding) &&
            validMemoryChoices(c)
        ) {
            // Runtime signatures, queues and memory keys use the bank generation. The editor uses the raw
            // revision for optimistic concurrency even when a size-only save keeps the current bank.
            const stored = c as IntelligentMemoryConfig
            if (!stored.stage4) return stored
            return { ...stored, revision: stored.memoryRevision ?? stored.revision, quickRecallLimit: stored.quickRecallLimit ?? 48 }
        }
    } catch {
        return
    }
}
