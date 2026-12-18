import { mac, matches } from './adaptive'
import type { Observation } from './knowledge'

export const topics = ['profile', 'work', 'people', 'plans', 'preferences', 'experiences'] as const
export type Topic = (typeof topics)[number]
const relations = [
    'shared_context',
    'goal_and_means',
    'recurring_preference',
    'decision_context',
    'sequence',
    'tension',
    'same_entity'
] as const
type Relation = (typeof relations)[number]
type Model = {
    ids: string[]
    pages: { topic: Topic; refs: number[] }[]
    observations: { relation: Relation; refs: number[] }[]
}
export type KnowledgeView = {
    pages: { topic: Topic; rows: Observation[] }[]
    observations: { relation: Relation; rows: Observation[] }[]
}

function validRefs(refs: unknown, count: number, min: number): refs is number[] {
    return (
        Array.isArray(refs) &&
        refs.length >= min &&
        refs.length <= 8 &&
        new Set(refs).size === refs.length &&
        refs.every((i) => Number.isInteger(i) && i >= 0 && i < count)
    )
}
function valid(model: Model) {
    const { ids, pages, observations } = model
    if (
        !Array.isArray(ids) ||
        ids.length < 2 ||
        ids.length > 24 ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !/^[a-f0-9]{64}$/.test(id))
    )
        return false
    if (!Array.isArray(pages) || !pages.length || pages.length > topics.length || new Set(pages.map((p) => p.topic)).size !== pages.length)
        return false
    return (
        pages.every((page) => topics.includes(page.topic) && validRefs(page.refs, ids.length, 1)) &&
        Array.isArray(observations) &&
        observations.length <= 8 &&
        observations.every((o) => relations.includes(o.relation) && validRefs(o.refs, ids.length, 2))
    )
}

// Store only reference lists and enumerated relationships. User text lives in the
// revocable facts themselves. A model never grants access to another topic or owner.
export function sealModel(secret: string, base: string, rows: Observation[], result: any) {
    if (!Array.isArray(result?.pages) || result.pages.length > 6 || !Array.isArray(result.observations) || result.observations.length > 8)
        return
    const model: Model = {
        ids: rows.map((r) => r.vectorId!),
        pages: result.pages.map((p: any) => ({ topic: p?.topic, refs: p?.refs })),
        observations: result.observations.map((p: any) => ({ relation: p?.relation, refs: p?.refs }))
    }
    if (!valid(model)) return
    return JSON.stringify([model, mac(secret, ['model-v1', base, model])])
}

export function readModel(secret: string, base: string, raw: unknown, rows: Observation[], now: number): KnowledgeView | undefined {
    if (typeof raw !== 'string' || raw.length > 6000) return
    try {
        const [model, signature] = JSON.parse(raw) as [Model, string]
        if (!matches(signature, mac(secret, ['model-v1', base, model])) || !valid(model)) return
        const current = new Map(rows.filter((r) => r.at <= now && now < r.until && r.vectorId).map((r) => [r.vectorId, r]))
        const resolve = (refs: number[]) => refs.map((i) => current.get(model.ids[i])).filter((r): r is Observation => !!r)
        const pages = model.pages.map(({ topic, refs }) => ({ topic, rows: resolve(refs) })).filter((p) => p.rows.length)
        const observations = model.observations.flatMap(({ relation, refs }) => {
            const known = resolve(refs)
            // A relationship is not supported by a subset of its original evidence.
            return known.length === refs.length ? [{ relation, rows: known }] : []
        })
        return { pages, observations }
    } catch {
        return
    }
}
