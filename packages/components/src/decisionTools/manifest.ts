import { createHash } from 'crypto'

export interface DecisionToolContextManifest {
    version: 1
    systemMessageSha256: string
    ranges: { start: number; end: number; textSha256: string; toolNames: string[]; kind: 'tool-routing'; required?: boolean }[]
}

export const decisionTextHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** Never infer section boundaries from prompt text. Invalid metadata preserves the entire original. */
export function validateDecisionToolContext(
    original: string,
    manifest: unknown,
    allowed: Set<string>
): DecisionToolContextManifest | undefined {
    try {
        const m = manifest as DecisionToolContextManifest
        if (m?.version !== 1 || m.systemMessageSha256 !== decisionTextHash(original) || !Array.isArray(m.ranges)) return undefined
        let end = 0
        for (const range of m.ranges) {
            if (!range || range.kind !== 'tool-routing') return undefined
            if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) return undefined
            if (range.start < end || range.end <= range.start || range.end > original.length) return undefined
            // UTF-16 offsets must not split a surrogate pair.
            for (const position of [range.start, range.end]) {
                if (position > 0 && /[\uD800-\uDBFF]/.test(original[position - 1]) && /[\uDC00-\uDFFF]/.test(original[position] ?? ''))
                    return undefined
            }
            if (decisionTextHash(original.slice(range.start, range.end)) !== range.textSha256) return undefined
            if (!Array.isArray(range.toolNames) || !range.toolNames.length || range.toolNames.some((name) => !allowed.has(name)))
                return undefined
            end = range.end
        }
        return m
    } catch {
        return undefined
    }
}

export function projectDecisionToolContext(original: string, manifest: unknown, selected: Set<string>, allowed: Set<string>): string {
    const m = validateDecisionToolContext(original, manifest, allowed)
    if (!m) return original
    let result = ''
    let position = 0
    for (const range of m.ranges) {
        if (range.required === true || range.toolNames.some((name) => selected.has(name))) continue
        result += original.slice(position, range.start)
        position = range.end
    }
    return result + original.slice(position)
}
