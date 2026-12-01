import { summarizeDecisionToolDescription } from './description'

test('keeps a short purpose and trigger conditions intact', () => {
    const description = 'Create an image from text. Use only when a new image is requested; an existing image requires the editing tool.'
    expect(summarizeDecisionToolDescription(description)).toBe(description)
})

test('removes code, examples and table example columns while retaining routing conditions', () => {
    const description = `# Utility hub
Use for reading files and creating images.
| Utility | When to use | Example user request |
| --- | --- | --- |
| Document reader | Use when a document URL is supplied; not for translation. | example-must-not-leak |
| Image creator | Requires an explicit new-image request. | another-example |
\`\`\`javascript
const CODE_MUST_NOT_LEAK = fetch('private-endpoint')
\`\`\`
## Examples
EXAMPLE_MUST_NOT_LEAK
## Conditions
Never use document reading for format conversion.`
    const summary = summarizeDecisionToolDescription(description)
    expect(summary).toContain('not for translation')
    expect(summary).toContain('Requires an explicit new-image request')
    expect(summary).toContain('Never use document reading for format conversion')
    expect(summary).not.toMatch(/MUST_NOT_LEAK|private-endpoint|another-example|example-must-not-leak/)
})

test('bounds long manuals and retains a capability index beyond the opening paragraphs', () => {
    const description = `Search external information.\n${Array.from({ length: 100 }, (_, i) => `Implementation detail ${i}.`).join('\n')}
| Domain | Requests covered | Example user request |
| --- | --- | --- |
| Flights | Flight routes and dates. | Example flight |
| Patents | Published patent lookups. | Example patent |
Only use SEC structured data when a valid U.S. ticker is supplied.`
    const summary = summarizeDecisionToolDescription(description)
    expect(summary.length).toBeLessThanOrEqual(800)
    expect(summary).toContain('Flights; Patents')
    expect(summary).toContain('Only use SEC structured data when a valid U.S. ticker is supplied')
    expect(summary).not.toContain('Example flight')
})

test('a code-only or empty description does not invent a capability', () => {
    expect(summarizeDecisionToolDescription('```js\nreturn execute()\n```')).toBe('')
    expect(summarizeDecisionToolDescription('')).toBe('')
})

test('retains bracketed conditions and ordinary prose starting with programming keywords', () => {
    const description = `[필수 조건] 원본 파일이 있을 때만 사용합니다.
export the result as PDF when requested.
import CSV files for analysis.
class schedules can be looked up with this tool.
const internalValue = execute()
return execute()
{}`
    const summary = summarizeDecisionToolDescription(description)
    expect(summary).toContain('[필수 조건] 원본 파일이 있을 때만 사용합니다.')
    expect(summary).toContain('export the result as PDF when requested.')
    expect(summary).toContain('import CSV files for analysis.')
    expect(summary).toContain('class schedules can be looked up with this tool.')
    expect(summary).not.toMatch(/internalValue|execute\(\)|\{\}/)
})

test('keeps capability and condition sections whose headings start with procedural words', () => {
    const description = `# Utility
## Send email
Use only when the user explicitly requests sending an email.
## Code interpreter
Run calculations when the user needs computed results.
## Results analysis
Analyze supplied experiment data.
## 실행 조건
첨부한 파일이 필요합니다.
## 결과 분석 요청 시
통계 분석이 필요할 때 사용합니다.
## Code
SHOULD_NOT_APPEAR`
    const summary = summarizeDecisionToolDescription(description)
    expect(summary).toContain('explicitly requests sending an email')
    expect(summary).toContain('Run calculations')
    expect(summary).toContain('Analyze supplied experiment data')
    expect(summary).toContain('첨부한 파일이 필요합니다.')
    expect(summary).toContain('통계 분석이 필요할 때 사용합니다.')
    expect(summary).not.toContain('SHOULD_NOT_APPEAR')
})
