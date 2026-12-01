import { decisionTextHash, projectDecisionToolContext } from './manifest'

const core = '공통 정책 😀\r\n'
const routing = '검색 안내 🔎\n\n'
const original = core + routing + '문서 상태와 페르소나'
const range = {
    start: core.length,
    end: core.length + routing.length,
    textSha256: decisionTextHash(routing),
    toolNames: ['search'],
    kind: 'tool-routing'
}
const manifest = { version: 1, systemMessageSha256: decisionTextHash(original), ranges: [range] }
const allowed = new Set(['search', 'rag'])

test('projects only declared ranges and restores from immutable original on expansion', () => {
    expect(projectDecisionToolContext(original, manifest, new Set(['rag']), allowed)).toBe(core + '문서 상태와 페르소나')
    expect(projectDecisionToolContext(original, manifest, new Set(['search', 'rag']), allowed)).toBe(original)
})

test.each([
    undefined,
    { ...manifest, systemMessageSha256: 'stale' },
    { ...manifest, ranges: [{ ...range, textSha256: 'stale' }] },
    { ...manifest, ranges: [range, range] },
    { ...manifest, ranges: [{ ...range, toolNames: ['unregistered'] }] },
    { ...manifest, ranges: [{ ...range, start: 0.1 }] },
    { ...manifest, ranges: [{ ...range, end: original.length + 1 }] },
    { ...manifest, ranges: [{ ...range, toolNames: [] }] }
])('invalid boundary metadata preserves the entire original: %p', (value) => {
    expect(projectDecisionToolContext(original, value, new Set(), allowed)).toBe(original)
})

test('rejects a UTF-16 boundary that cuts an emoji even with a matching slice hash', () => {
    const start = original.indexOf('😀') + 1
    const end = start + 1
    const value = { ...manifest, ranges: [{ ...range, start, end, textSha256: decisionTextHash(original.slice(start, end)) }] }
    expect(projectDecisionToolContext(original, value, new Set(), allowed)).toBe(original)
})
