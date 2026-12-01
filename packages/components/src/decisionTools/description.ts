const MAX_DESCRIPTION_CHARACTERS = 800

/** Extract routing prose locally. Never execute code or call another model to build the catalog. */
export function summarizeDecisionToolDescription(description: string): string {
    const prose = description
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, '')
        .replace(/```[\s\S]*?(?:```|$)/g, '')
        .replace(/~~~[\s\S]*?(?:~~~|$)/g, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\*\*|__/g, '')
    const candidates: { text: string; priority: number; index: number }[] = []
    const domains: string[] = []
    let skipSection = false
    let hasPurpose = false
    const lines = prose.split(/\r?\n/)
    for (const [lineIndex, line] of lines.entries()) {
        const heading = line.match(/^\s*#{1,6}\s+(.+)/)
        if (heading) {
            skipSection =
                /^(?:(?:examples?|usage examples?|parameters?|arguments?|input schema|output schema|implementation details|source code)\b|(?:code|implementation|handoff|results?|outputs?|returns?)\s*:?\s*$|(?:예시|예제|매개변수|구현 코드)(?:\s|$)|(?:구현|실행 코드|반환 값|출력 형식)\s*$)/i.test(
                    heading[1]
                )
            continue
        }
        if (skipSection) continue
        let text = line
            .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '')
            .replace(/\s+/g, ' ')
            .trim()
        if (
            !text ||
            /^(?:\/\/|[{}[\]]+[,;]?$|(?:const|let|var)\s+\w+\s*=|import\s.+\sfrom\s|export\s+(?:default|const|function|class|interface|type)\b|return\s+\w+\s*\(|def\s+\w+\s*\(|class\s+\w+\s*[{(:])/.test(
                text
            )
        )
            continue
        if (/^\|/.test(text)) {
            if (/^\s*\|[\s:|-]+\|\s*$/.test(lines[lineIndex + 1] ?? '')) continue
            const cells = text
                .split('|')
                .slice(1, -1)
                .map((cell) => cell.trim())
            if (cells.length < 2 || cells.every((cell) => /^[-: ]*$/.test(cell))) continue
            if (/^(?:domain|collection|utility|tool|category|도구|분류)$/i.test(cells[0])) continue
            domains.push(cells[0])
            // Tables often have an example column: keep the scope/conditions, never the example.
            text = cells.slice(0, 2).join(': ')
        }
        if (/^(?:(?:the )?examples?\b|e\.g\.|예시|예제)/i.test(text)) continue
        const condition = /\b(?:when|only|requires?|must|unless|trigger|do not|don't|never|not for)\b|필요|경우|조건|때|금지|트리거/i.test(
            text
        )
        const procedural = /^(?:with use question from chat|preserve |delegate |the child |the examples )/i.test(text)
        const priority = !hasPurpose ? 3 : procedural ? 0 : condition ? 2 : 1
        hasPurpose = true
        candidates.push({ text, priority, index: candidates.length })
    }
    const seen = new Set<string>()
    const unique = candidates.filter((item) => {
        if (seen.has(item.text)) return false
        seen.add(item.text)
        return true
    })
    const whole = unique.map((item) => item.text).join('\n')
    if (whole.length <= MAX_DESCRIPTION_CHARACTERS) return whole

    // Keep a broad capability index before selecting purpose/trigger clauses from long hub manuals.
    const domainIndex = [...new Set(domains)].join('; ')
    const prefix = domainIndex ? 'Capabilities: ' + shorten(domainIndex, 700) + '\n' : ''
    // A broad hub may need a few more labels than a single-purpose tool. Keep those labels
    // rather than dropping a whole route merely because it occurs at the end of a table.
    let remaining = Math.max(MAX_DESCRIPTION_CHARACTERS, Math.min(1200, prefix.length + 400)) - prefix.length
    const selected: { text: string; index: number }[] = []
    for (const item of [...unique].sort((a, b) => b.priority - a.priority || a.index - b.index)) {
        if (remaining < 80) break
        const text = shorten(item.text, Math.min(item.priority === 3 ? 150 : 300, remaining - 1))
        selected.push({ text, index: item.index })
        remaining -= text.length + 1
    }
    return (
        prefix +
        selected
            .sort((a, b) => a.index - b.index)
            .map((item) => item.text)
            .join('\n')
    )
}

function shorten(text: string, limit: number): string {
    if (text.length <= limit) return text
    const prefix = text.slice(0, limit - 1)
    const boundary = Math.max(prefix.lastIndexOf('. '), prefix.lastIndexOf('; '), prefix.lastIndexOf(' '))
    const end = boundary > limit * 0.65 ? boundary : prefix.length
    return (
        prefix
            .slice(0, end)
            .replace(/[\uD800-\uDBFF]$/, '')
            .trimEnd() + '…'
    )
}
