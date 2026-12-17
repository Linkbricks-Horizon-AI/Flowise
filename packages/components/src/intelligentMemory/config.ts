export interface IntelligentMemoryConfig {
    version: 1
    revision: number
    enabled: boolean
    stage1: boolean
    stage2: boolean
    stage3: boolean
    observe: boolean
    recentTurns: number
    minTokens: number
    binding: string
}

export type MemoryChoices = Omit<IntelligentMemoryConfig, 'revision' | 'binding' | 'version'>

export function validMemoryChoices(c: any): c is MemoryChoices {
    return (
        !!c &&
        ['enabled', 'stage1', 'stage2', 'stage3', 'observe'].every((k) => typeof c[k] === 'boolean') &&
        (!c.enabled || c.stage1 || c.stage2 || c.stage3) &&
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
            typeof c.binding === 'string' &&
            /^[a-f0-9]{64}$/.test(c.binding) &&
            validMemoryChoices(c)
        )
            return c as IntelligentMemoryConfig
    } catch {
        return
    }
}
