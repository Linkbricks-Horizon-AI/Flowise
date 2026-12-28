import { AIMessage, BaseMessage } from '@langchain/core/messages'
import { IntelligentMemoryConfig } from './config'

export interface MemoryRuntime {
    config: IntelligentMemoryConfig
    question: string
    sessionId: string
    preference?: () => string | undefined
    adaptive?: () => string | undefined
    personal?: () => string | undefined
    directRecall?: boolean
    archiveLookup?: { ready: Promise<void>; deadline: number }
    notice?: string
    metric?: (values: Record<string, number | boolean>) => void
}

const protectedTurn =
    /(?:https?:|www\.|`|[<>{}[\]|@#\\]|\d|(?:파일|첨부|도구|검색|출처|기억|선호|항상|금지|안\s?돼|말아|수정|정정|취소|오류|다시|실패|승인|비밀|비밀번호|예약|결제|삭제|반드시|하지\s?마|중요)|\b(?:not|never|no|tool|file|error|must|always|remember|prefer|password|secret|retry)\b)/i
const dependsOnHistory =
    /이전|앞서|아까|기존|위에|위의|그거|그것|방금|이어서|계속|다시|원문|그대로|같은|대화|기억|요약|정리해|번역|몇\s?번|몇\s?개|(?:previous|earlier|above|repeat|continue|again|last time|summar|history|verbatim|translate|same as)/i
const explicitStyle =
    /간결|짧게|자세|상세|길게|존댓말|반말|문체|표로|형식|스타일|앞으로|선호|답변은|답변을|brief|concise|detail|formal|style|preference|from now|forget/i

function isPlain(message: BaseMessage, index: number) {
    return (
        message._getType() === (index % 2 ? 'ai' : 'human') &&
        typeof message.content === 'string' &&
        message.content.length > 0 &&
        !message.name &&
        !Object.keys(message.additional_kwargs ?? {}).length &&
        !(message as AIMessage).tool_calls?.length &&
        !(message as AIMessage).invalid_tool_calls?.length
    )
}

// Only extract complete sentences. Keep the original order and both end points.
// Recompute from the raw session instead of retaining a second copy beyond its lifetime.
function excerpt(text: string, query: Set<string>): string | undefined {
    if (
        text.length < 720 ||
        text.length > 8192 ||
        /[\n\r]|않|없|아니|금지|제외|예외|하지만|그러나|다만|대신|반면|조건|unless|except|however|without/i.test(text)
    )
        return
    const parts = text.split(/(?<=[.!?。])\s+/u)
    if (parts.length < 6 || parts.length > 64 || parts.some((p) => p.length < 10 || p.length > 512)) return
    const selected = parts.filter(
        (part, i) => i === 0 || i === parts.length - 1 || [...query].some((word) => part.toLowerCase().includes(word))
    )
    if (selected.length < 3) return
    const result = '[Excerpts from an earlier reply] ' + selected.join(' … ')
    return result.length < text.length * 0.65 ? result : undefined
}

function sameHistory(a: BaseMessage[], b: BaseMessage[]) {
    return a.length === b.length && a.every((m, i) => isPlain(b[i], i) && m.content === b[i].content)
}

// Only a verified direct question can join an existing remote lookup after selection.
// The absolute deadline includes time already spent selecting tools. A timeout leaves
// the normal fallback intact and the background search can still warm the next turn.
export function waitForDirectRecall(runtime?: MemoryRuntime, signal?: AbortSignal): Promise<void> | undefined {
    const lookup = runtime?.archiveLookup
    if (
        !lookup ||
        !runtime?.config.enabled ||
        !runtime.config.stage4 ||
        runtime.config.observe ||
        !runtime.directRecall ||
        !runtime.personal ||
        runtime.notice ||
        runtime.question.length > 150 ||
        signal?.aborted
    )
        return
    const remaining = Math.min(850, lookup.deadline - performance.now())
    if (!(remaining > 0)) return
    return new Promise<void>((resolve) => {
        const done = () => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', done)
            resolve()
        }
        const timer = setTimeout(done, remaining)
        signal?.addEventListener('abort', done, { once: true })
        lookup.ready.then(done, done)
    })
}

// This narrow route answers a direct, signed recall request without binding executable tools.
// Mixed requests continue through the original tools with no injected personal facts.
export function privateAnswerOnly(runtime?: MemoryRuntime): boolean {
    if (!runtime?.config.enabled || !runtime.config.stage4 || runtime.config.observe || !runtime.personal) return false
    if (runtime.notice || runtime.question.length > 150) return false
    // A fallback exposes every tool. Only complete, single-purpose recall utterances qualify.
    const q = runtime.question
        .toLowerCase()
        .replace(/[\s?.？!。]/g, '')
        .replace(/(?:이름만말해줘|이름만알려줘|단서가없다면모름이라고해줘|간단히답해줘)$/, '')
    const ko =
        /^(?:나의|내가|내|저의|제가|제|우리)(?:말했던|알려준|담당하는|진행중인|담당중인|현재|가장좋아하는|좋아하는)?(?:가장친한친구|제일친한친구|젤ㄹ?친한친구|친한친구|절친|친구|베프|엄마|아빠|남편|아내|동생|강아지|고양이|반려견|반려묘|이름|직업|직장|하는일|담당업무|회사|사는곳|거주도시|프로젝트|음식|취미|목표|프로필|성향|취향)(?:의?이름)?(?:이|가|은|는)?(?:누구|누구야|누구지|누구였지|뭐야|뭐지|뭐였지|뭐니|무엇인가요|어디야|기억해|기억나|알려줘|말해줘|어떻게돼|어떻게되지)?$/
    const en =
        /^(?:whois|whatis|what's|who's|doyouremember)my(?:bestfriend|closestfriend|friend|wife|husband|dog|cat|name|job|profession|company|hobby|project|favoritefood|profile)(?:'sname|name)?$/
    if (!runtime.directRecall && !ko.test(q) && !en.test(q)) return false
    try {
        return !!runtime.personal()
    } catch {
        return false
    }
}

/** One projection per execution, never shared with the memory object, selector, scratchpad or history writer. */
export function createMemoryProjection(runtime: MemoryRuntime) {
    let previous: BaseMessage[] | undefined
    let selected: BaseMessage[] | undefined
    let bypass = false
    return (raw: BaseMessage[], preserveHistory = false): BaseMessage[] => {
        try {
            const skip = (guard: number) => {
                runtime.metric?.({ guard })
                return raw
            }
            if (bypass) return skip(1)
            const { config: c, question } = runtime
            if (
                !c.enabled ||
                question.length > 2048 ||
                !question.trim() ||
                /Attached Files|https?:|`|[<>{}[\]@#]/i.test(question) ||
                raw.length < 2 ||
                raw[0]._getType() !== 'system'
            )
                return skip(2)
            // On fallback or a history-dependent turn the selector still gets the full, original transcript.
            // Add only signed personal context after selection, without modifying, summarizing or dropping any history.
            const guarded = preserveHistory || raw.length > 96 || question.trim().length < 5 || dependsOnHistory.test(question)
            if (guarded && (!c.stage4 || c.observe)) return skip(2)
            const end = raw.findIndex(
                (m, i) => i > 0 && ((m._getType() !== 'human' && m._getType() !== 'ai') || (m as AIMessage).tool_calls?.length)
            )
            const boundary = (end === -1 ? raw.length : end) - 1
            if (
                boundary < 1 ||
                (!guarded && boundary > 65) ||
                boundary % 2 !== 1 ||
                raw[boundary]._getType() !== 'human' ||
                raw[boundary].content !== question
            )
                return skip(3)
            if (guarded) {
                const personal = runtime.personal?.()
                const inferred =
                    !explicitStyle.test(question) &&
                    !raw
                        .slice(1, boundary)
                        .some((m) => m._getType() === 'human' && typeof m.content === 'string' && explicitStyle.test(m.content))
                        ? runtime.adaptive?.()
                        : undefined
                const hint = personal || inferred
                runtime.metric?.({ preserved: true, personal: !!personal, preference: !!hint })
                return hint ? [...raw.slice(0, boundary), new AIMessage(hint), ...raw.slice(boundary)] : raw
            }
            const history = raw.slice(1, boundary)
            if (previous) {
                if (!sameHistory(previous, history)) bypass = true
                return !bypass && selected ? [raw[0], ...selected, ...raw.slice(boundary)] : raw
            }
            previous = history
            const start = performance.now()
            let size = 0
            for (const [i, m] of history.entries()) {
                if (!isPlain(m, i)) return skip(4)
                size += (m.content as string).length
                if (size > 196608 || /Attached Files|data:image|<iframe|<tool|tool_calls|FILE-STORAGE::/i.test(m.content as string))
                    return skip(4)
            }
            const candidate: BaseMessage[] = []
            const words = new Set(
                question
                    .toLowerCase()
                    .match(/[\p{L}]{3,}/gu)
                    ?.slice(0, 12)
            )
            const limit = Math.floor((history.length - 2 * c.recentTurns) / 8) * 8
            let repeats = 0
            let summaries = 0
            for (let i = 0; i < history.length; i += 2) {
                if (performance.now() - start > 3) return skip(5)
                const [user, answer] = [history[i], history[i + 1]]
                const prompt = user.content as string
                const reply = answer.content as string
                const eligible =
                    i < limit &&
                    size >= c.minTokens * 3 &&
                    prompt.length >= 10 &&
                    !protectedTurn.test(prompt) &&
                    !dependsOnHistory.test(prompt) &&
                    !protectedTurn.test(reply)
                if (eligible && c.stage1 && i % 8 !== 0 && history[i - 2].content === prompt && history[i - 1].content === reply) {
                    repeats++
                    continue
                }
                const shorter = eligible && c.stage2 && words.size ? excerpt(reply, words) : undefined
                if (shorter) summaries++
                candidate.push(user, shorter ? new AIMessage(shorter) : answer)
            }
            const useHints = (c.stage3 || c.stage4) && !c.observe
            const styleBlocked =
                !!useHints &&
                (explicitStyle.test(question) || history.some((m, i) => i % 2 === 0 && explicitStyle.test(m.content as string)))
            const preference =
                useHints && !styleBlocked
                    ? (c.stage3 ? runtime.preference?.() : undefined) || (c.stage4 ? runtime.adaptive?.() : undefined)
                    : undefined
            const personal = c.stage4 && !c.observe ? runtime.personal?.() : undefined
            const hint = [personal, preference].filter(Boolean).join('\n')
            if (hint) candidate.push(new AIMessage(hint))
            const delta = size - candidate.reduce((n, m) => n + (m.content as string).length, 0)
            if (performance.now() - start > 3) return skip(5)
            runtime.metric?.({
                observe: c.observe,
                styleBlocked,
                repeats,
                summaries,
                personal: !!personal,
                preference: !!hint,
                estimatedTokensSaved: Math.trunc(delta / 3),
                cpuMicros: Math.round((performance.now() - start) * 1000)
            })
            if (c.observe || (!hint && delta < 96)) return raw
            selected = candidate
            return [raw[0], ...candidate, ...raw.slice(boundary)]
        } catch {
            bypass = true
            return raw
        }
    }
}
