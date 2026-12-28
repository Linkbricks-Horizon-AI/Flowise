import { createHmac, timingSafeEqual } from 'crypto'

export type Source = { event: string; session: string; fingerprint: string; at: number; expiresAt: number }
export type Evidence = { context: string; value: string; evidence: Source[]; correctedAt?: number }
type View = { context: string; value: string; until: number }

const contexts: Record<string, RegExp> = {
    email: /메일|\be-?mail\b/i,
    report: /보고서|\breports?\b/i,
    presentation: /발표|슬라이드|프레젠테이션|presentation|slides/i,
    translation: /번역|translat/i,
    meeting: /회의|미팅|\bmeeting/i,
    general: /./
}
const hints: Record<string, string> = {
    concise: 'Prefer concise wording.',
    detailed: 'Prefer detailed explanations.',
    formal: 'Prefer formal language.',
    friendly: 'Prefer a friendly tone.',
    bullets: 'Prefer bullet points.',
    table: 'Prefer tables.',
    paragraphs: 'Prefer paragraphs.',
    writes_reports: 'The user regularly prepares reports.',
    prepares_presentations: 'The user regularly prepares presentations.',
    translates_documents: 'The user regularly translates documents.',
    handles_client_email: 'The user regularly handles client email.'
}
const work: Record<string, string> = {
    writes_reports: 'report',
    prepares_presentations: 'presentation',
    translates_documents: 'translation',
    handles_client_email: 'email'
}

export function mac(key: string, data: unknown[]) {
    return createHmac('sha256', key).update(JSON.stringify(data)).digest('hex')
}
export function matches(a: unknown, b: string) {
    return typeof a === 'string' && /^[0-9a-f]{64}$/.test(a) && b.length === 64 && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

// Positive vocabulary, not a sensitive word blacklist. Only allow simple standalone work/style statements.
const terms =
    /^(?:저는|제가|나는|내가|제|내|업무|고객|거래처|클라이언트|문서|기본적으로|보통|항상|주로|정기적으로|자주|매일|매주|평소|앞으로|모든|일반적으로|언제나|업무상|이메일|메일|보고서|발표|슬라이드|프레젠테이션|회의|번역|답변|응답|결과|자료|작성|담당|처리|준비|합니다|작성합니다|담당합니다|준비합니다|처리합니다|번역합니다|씁니다|만듭니다|작성해|작성하는|해주세요|해줘|해|주세요|부탁합니다|부탁해요|부탁해|선호해요|선호합니다|좋아합니다|좋아요|기본|자세히|자세하게|상세히|상세하게|간결하게|간단하게|짧게|핵심만|정중하게|친근하게|편안하게|존댓말|격식|있게|표|목록|문단|개조식|불릿|서술형|형식|글머리|방식|스타일|정리해|것|걸|더|이상|취소|그만|삭제|잊어줘|않습니다|마세요|하지|쓰지|지워줘|않아요)(?:은|는|을|를|에|이|가|으로|로|만|에서|도|의|에는|에서는|대로|로는)?$/
const english =
    /^(?:i|my|we|always|usually|regularly|weekly|daily|prefer|by|default|in|general|formal|friendly|polite|brief|concise|detailed|bullets?|paragraphs?|tables?|all|the|a|an|responses|answers|replies|write|prepare|handle|translate|translation|documents?|e-?mails?|reports?|presentations?|meetings?|clients?|customers?|please|for|use|to|no|longer|forget)$/i
export function reviewSentence(input: unknown) {
    if (typeof input !== 'string' || input.length > 160 || input.length < 5 || !/^([a-zA-Z가-힣 -]+)[.!]?$/.test(input)) return
    const tokens = input.trim().replace(/[.!]$/, '').split(/ +/)
    if (!tokens.every((t) => terms.test(t) || english.test(t))) return
    if (
        !/매일|매주|자주|주로|평소|기본|항상|앞으로|업무|정기적|담당|보통|좋아|선호|더 이상|그만|삭제|취소|usually|always|prefer|by default|weekly|daily|regularly|forget|no longer/i.test(
            input
        )
    )
        return
    if (
        !/메일|보고서|발표|프레젠테이션|슬라이드|회의|번역|모든 (?:답변|응답)|언제나|mail|report|presentation|meeting|translat|all (responses|replies)/i.test(
            input
        )
    )
        return
    return input
}
function group(row: Evidence) {
    return (
        row.context +
        '/' +
        (work[row.value]
            ? 'work'
            : ['formal', 'friendly'].includes(row.value)
            ? 'tone'
            : ['concise', 'detailed'].includes(row.value)
            ? 'length'
            : 'format')
    )
}
function unique(sources: Source[], now: number) {
    const out: Source[] = []
    for (const e of sources)
        if (e.at <= now && e.expiresAt > now && !out.some((x) => x.event === e.event || x.fingerprint === e.fingerprint)) out.push(e)
    return out
}
function active(row: Evidence, now: number) {
    const sources = unique(row.evidence, now)
    return work[row.value] ? sources.length > 0 : sources.length >= 3 && new Set(sources.map((s) => s.session)).size >= 2
}
export function mergeEvidence(previous: Evidence[], changes: Evidence[], source: Source, now: number) {
    if (!Array.isArray(changes) || changes.length > 46) throw Error('invalid')
    const records = new Map(previous.map((x) => [x.context + '/' + x.value, x]))
    const changed = new Set<string>()
    for (const row of changes) {
        const { context, value, evidence, correctedAt } = row
        if (
            typeof context !== 'string' ||
            typeof value !== 'string' ||
            !Object.hasOwnProperty.call(contexts, context) ||
            !Object.hasOwnProperty.call(hints, value) ||
            (work[value] && work[value] !== context) ||
            !Array.isArray(evidence) ||
            evidence.length > 10
        )
            throw Error('invalid')
        const key = context + '/' + value
        if (changed.has(key)) throw Error('duplicate')
        changed.add(key)
        const prior = records.get(key)
        const correction = correctedAt ?? prior?.correctedAt
        if (correction !== prior?.correctedAt && (correction !== source.at || correction <= (prior?.correctedAt ?? 0)))
            throw Error('correction')
        const allowed = [...(prior?.evidence ?? []), source]
        const accepted = evidence.map((e) => {
            const item = allowed.find(
                (x) =>
                    x.event === e.event &&
                    x.session === e.session &&
                    x.fingerprint === e.fingerprint &&
                    x.expiresAt === e.expiresAt &&
                    x.at === e.at
            )
            if (!item) throw Error('source')
            return item
        })
        records.set(key, { context, value, correctedAt: correction, evidence: accepted })
    }
    const candidates: Evidence[] = []
    for (const row of records.values()) {
        const evidence = unique(
            row.evidence.filter((e) => e.at > (row.correctedAt ?? 0)),
            now
        )
        if (evidence.length || (row.correctedAt ?? 0) > now - 1200000) candidates.push({ ...row, evidence })
    }
    const valid = candidates.filter((row) => active(row, now))
    const view: View[] = []
    for (const row of valid) {
        if (valid.some((other) => other !== row && group(other) === group(row))) continue
        const until = row.evidence
            .map((e) => e.expiresAt)
            .sort((a, b) => a - b)
            .find((at) => !active(row, at))
        if (until) view.push({ context: row.context, value: row.value, until })
    }
    const expiresAt = Math.max(
        now + 1,
        ...candidates.flatMap((x) => [...x.evidence.map((e) => e.expiresAt), (x.correctedAt ?? 0) + 1200000])
    )
    return { candidates, view: view.slice(0, 32), expiresAt }
}
export function readAdaptive(secret: string, key: string, raw: unknown, question: string) {
    try {
        if (
            !raw ||
            /잊어|기억|삭제|취소|선호|간결|짧게|자세|상세|존댓말|반말|정중|친근|형식|문단|표로|목록|formal|brief|friendly|forget|prefer/i.test(
                question
            )
        )
            return
        const signed = typeof raw === 'string' ? JSON.parse(raw) : raw
        if (!Array.isArray(signed.items) || signed.items.length > 32 || !matches(signed.sig, mac(secret, [key, signed.items]))) return
        const now = Date.now()
        const items = signed.items
            .filter(
                (r: View) =>
                    r.until > now &&
                    (contexts[r.context]?.test(question) ||
                        (work[r.value] &&
                            /(?:내|나의|제|제가|내가|평소).{0,12}(?:업무|하는 일|직업|담당)|what (?:is my job|do i do)/i.test(question))) &&
                    hints[r.value]
            )
            .sort((a: View, b: View) => Number(a.context === 'general') - Number(b.context === 'general'))
        const choices = new Map<string, string>()
        for (const r of items) {
            const key = group(r).split('/')[1]
            if (!choices.has(key)) choices.set(key, hints[r.value])
        }
        if (choices.size)
            return '[Inferred background only. Current instructions take precedence.] ' + [...choices.values()].slice(0, 3).join(' ')
    } catch {
        return
    }
}
