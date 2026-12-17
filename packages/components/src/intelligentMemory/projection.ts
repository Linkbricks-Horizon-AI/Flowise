import { AIMessage, BaseMessage } from '@langchain/core/messages'
import { IntelligentMemoryConfig } from './config'

export interface MemoryRuntime {
    config: IntelligentMemoryConfig
    question: string
    sessionId: string
    preference?: () => string | undefined
    adaptive?: () => string | undefined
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

/** One projection per execution, never shared with the memory object, selector, scratchpad or history writer. */
export function createMemoryProjection(runtime: MemoryRuntime) {
    let previous: BaseMessage[] | undefined
    let selected: BaseMessage[] | undefined
    let bypass = false
    return (raw: BaseMessage[]): BaseMessage[] => {
        try {
            const skip = (guard: number) => {
                runtime.metric?.({ guard })
                return raw
            }
            if (bypass || raw.length > 96) return skip(1)
            const { config: c, question } = runtime
            if (
                !c.enabled ||
                question.length > 2048 ||
                question.trim().length < 5 ||
                dependsOnHistory.test(question) ||
                /Attached Files|https?:|`|[<>{}[\]@#]/i.test(question) ||
                raw.length < 2 ||
                raw[0]._getType() !== 'system'
            )
                return skip(2)
            const end = raw.findIndex(
                (m, i) => i > 0 && ((m._getType() !== 'human' && m._getType() !== 'ai') || (m as AIMessage).tool_calls?.length)
            )
            const boundary = (end === -1 ? raw.length : end) - 1
            if (
                boundary < 1 ||
                boundary > 65 ||
                boundary % 2 !== 1 ||
                raw[boundary]._getType() !== 'human' ||
                raw[boundary].content !== question
            )
                return skip(3)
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
            if (preference) candidate.push(new AIMessage(preference))
            const delta = size - candidate.reduce((n, m) => n + (m.content as string).length, 0)
            if (performance.now() - start > 3) return skip(5)
            runtime.metric?.({
                observe: c.observe,
                styleBlocked,
                repeats,
                summaries,
                preference: !!preference,
                estimatedTokensSaved: Math.trunc(delta / 3),
                cpuMicros: Math.round((performance.now() - start) * 1000)
            })
            if (c.observe || (!preference && delta < 96)) return raw
            selected = candidate
            return [raw[0], ...candidate, ...raw.slice(boundary)]
        } catch {
            bypass = true
            return raw
        }
    }
}
