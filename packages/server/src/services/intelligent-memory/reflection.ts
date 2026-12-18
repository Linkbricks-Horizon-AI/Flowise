import type { Observation } from './knowledge'
import type { KnowledgeView, Topic } from './models'
import { directProfile } from './nativeMemory'

type Match = { r: Observation; score: number }
type Goal = Topic | 'revisions' | 'decisions'
const intents: [Goal, RegExp][] = [
    [
        'profile',
        /^(?:나에 (?:대해|관해|대해서) (?:뭐|뭘|무엇을|어떤 것들을) (?:알아|알고 있(?:어|니|나요)|기억하니|기억하고 (?:있어|있니|있나요))|나에 대해 (?:알고 있는 것|기억하는 것|기억하는 내용)(?:을|들을)? (?:말해 ?줘|알려 ?줘|정리해 ?줘)|내가 어떤 사람인지 알려 ?줘|what can you tell me about myself|tell me what you know about me|summarize what you know about me|私について覚えていることを教えて|你知道我什么|was erinnerst du über mich)$/u
    ],
    [
        'decisions',
        /^(?:내(?:가|가 내린|가 맡은)? (?:프로젝트(?:와 관련된|와 관련|의|에서 내린)? )?결정(?:과| 및)? 이유(?:를|는|가)?(?: 뭐야| 뭐였지| 알려줘| 설명해 줘| 정리해 줘)?|내가 왜 그런 결정을 했지|why did i make (?:that|my|this) decision|what were my project decisions and why|what did i decide and why|私の決定の理由は何ですか|私のプロジェクトの決定と理由を教えて|我为什么做出这个决定|我的项目决策和原因是什么|was habe ich entschieden und warum|qu’ai-je décidé et pourquoi|qué decidí y por qué|cosa ho deciso e perché|o que decidi e por quê|что я решил и почему|ماذا قررت ولماذا|मैंने क्या फैसला किया और क्यों)$/u
    ],
    [
        'work',
        /^(?:내 (?:프로젝트와 업무|업무 스타일|업무 특성|업무와 프로젝트|프로젝트와 관련 결정)(?:을|를|에 대해)?(?: 알려줘| 정리해 줘| 정리해줘| 뭐야)?|what do you know about my (?:work|projects)|summarize my work and projects|私の仕事について何を知っていますか|你对我的工作了解多少|was weißt du über meine arbeit|que sais-tu de mon travail|qué sabes de mi trabajo|cosa sai del mio lavoro|o que você sabe sobre o meu trabalho|что ты знаешь о моей работе|ماذا تعرف عن عملي|आप मेरे काम के बारे में क्या जानते हैं)$/u
    ],
    [
        'preferences',
        /^(?:내 (?:취향|성향|취미와 취향|선호도)(?:은|는|이|가|을|를)?(?: 뭐야| 어때| 알려줘| 정리해 줘| 정리해줘)?|what are my preferences|what do i like|私の好みは何ですか|我有什么偏好|was sind meine vorlieben|quelles sont mes préférences|cuáles son mis preferencias|quali sono le mie preferenze|quais são minhas preferências|какие у меня предпочтения|ما هي تفضيلاتي|मेरी पसंद क्या है)$/u
    ],
    [
        'plans',
        /^(?:내 (?:목표와 계획|목표와 습관)(?:을|은)?(?: 알려줘| 정리해 줘| 뭐야)?|what are my goals and plans|私の目標と計画は何ですか|我的目标和计划是什么|was sind meine ziele und pläne)$/u
    ],
    [
        'people',
        /^(?:내 인간관계(?:를 알려줘|는 어때)|who are the people in my life|qui sont mes proches|私の家族について教えて|我的家人有哪些)$/u
    ],
    ['experiences', /^(?:내 경험을 정리해 줘|what experiences have i shared|私の経験を教えて|我分享过哪些经历)$/u],
    [
        'revisions',
        /^(?:내 기억이 어떻게 바뀌었어|내가 정정한 내용은 뭐야|what have you updated about me|私の記憶はどう変わりましたか|我的记忆有什么变化)$/u
    ]
]

// Only entire lookup questions may enter the tool-free fallback. Stored text or
// generated plans cannot turn an action request into a private profile query.
export function reflectionIntent(question: string): Goal | undefined {
    if (question.length > 150 || /[\p{C}@]/u.test(question)) return
    if (directProfile(question)) return 'profile'
    const normalized = question
        .normalize('NFKC')
        .toLowerCase()
        .trim()
        .replace(/^¿/, '')
        .replace(/[?؟!。.]$/u, '')
        .trim()
        .replace(/ +/g, ' ')
    return intents.find(([, re]) => re.test(normalized))?.[0]
}
const normalize = (v: string) => v.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
const aliases = (o: Observation) => [o.value, ...(o.aliases || [])].map(normalize).filter((x) => x.length >= 2)
const authority = (r: Observation) => r.history?.support ?? r.supportAtIndex ?? r.proofs.length
export const wantsEvidence = (q: string) =>
    /근거|언제|왜|이유|출처|발언|when|why|source|evidence|理由|なぜ|根拠|原因|为什么|何时|warum|wann|pourquoi|quand|por qué|cuándo|perché|quando|por quê|почему|когда|لماذا|متى|क्यों|कब/iu.test(
        q
    )

export function pageTopic(goal: Goal): Topic {
    return goal === 'decisions' ? 'work' : goal === 'revisions' ? 'experiences' : goal
}
export function relevant(goal: Goal, r: Observation) {
    if (goal === 'profile') return true
    if (goal === 'revisions') return !!r.history?.revisedAt
    if (goal === 'decisions') return ['decision', 'project', 'event'].includes(r.kind)
    return r.group === goal || (goal === 'plans' && r.kind === 'project') || (goal === 'experiences' && r.kind === 'decision')
}

export function expandEvidence(ranked: Match[], goal: Goal, view?: KnowledgeView) {
    const page = view?.pages.find((p) => p.topic === pageTopic(goal))
    // Each pass can take a different route. Missing/partial pages are never a
    // negative answer. Start with a page, verify its facts, then follow new anchors.
    const eligible = ranked.filter((x) => relevant(goal, x.r))
    const positions = new Map(eligible.map((x) => [x.r, x]))
    const visited = new Set<Observation>()
    let frontier: Observation[] = []
    function admit(row: Observation, score: number) {
        const candidate = positions.get(row)
        if (!candidate || visited.has(row) || visited.size >= 24) return
        candidate.score = Math.max(candidate.score, score)
        visited.add(row)
        frontier.push(row)
    }
    // A page changes priority only within the already approved user-facing scope.
    for (const [i, r] of (page?.rows ?? []).entries()) if (r.subject === 'self') admit(r, 9 - i / 2)
    for (const { r } of eligible) {
        if (r.subject !== 'self') continue
        if (goal === 'decisions' && r.kind === 'decision') admit(r, r.cause ? 16 : 12)
        else if (goal !== 'profile' || !page) admit(r, 5 + Math.min(3, authority(r)))
    }
    let rounds = 0
    while (frontier.length && rounds < 4 && visited.size <= 24) {
        const seeds = frontier
        frontier = []
        rounds++
        const entities = new Set(seeds.flatMap(aliases))
        const causes = new Set(seeds.flatMap((r) => (r.cause ? [normalize(r.cause)] : [])))
        // Read all supporting facts of a learned observation. A model-only
        // association is insufficient to authorize a third party's details.
        for (const observation of view?.observations ?? []) {
            if (!observation.rows.some((r) => seeds.includes(r))) continue
            for (const row of observation.rows) if (row.subject === 'self') admit(row, 7)
        }
        for (const { r } of eligible) {
            if (visited.has(r)) continue
            const related = r.subject !== 'self' && entities.has(normalize(r.subject))
            const explains = aliases(r).some((a) => causes.has(a)) || !!(r.cause && entities.has(normalize(r.cause)))
            if (related || (r.subject === 'self' && explains)) admit(r, goal === 'decisions' && r.kind === 'decision' ? 16 : 9 - rounds / 2)
        }
    }
    // The hybrid ranker still applies time constraints, then fuses the channels.
    for (const candidate of eligible)
        if (goal === 'decisions' && candidate.r.kind === 'decision' && visited.has(candidate.r)) candidate.score += 5
    return { rounds, visited, ranked: eligible.filter((x) => visited.has(x.r) || x.r.subject === 'self') }
}

export function evidenceRelations(view: KnowledgeView | undefined, included: Observation[]) {
    const refs = new Map(included.map((o, i) => [o, i + 1]))
    const result: unknown[] = []
    for (const o of view?.observations ?? []) {
        const ids = o.rows.map((row) => refs.get(row))
        if (ids.every(Boolean) && !['same_entity', 'sequence'].includes(o.relation)) result.push([o.relation, ids])
        if (result.length >= 3) break
    }
    return result
}
