import { createDecipheriv, createHmac, randomBytes } from 'crypto'
import { expandEvidence, reflectionIntent } from './reflection'
import type { KnowledgeView } from './models'
import { hybridRank, indexObservation, reflect, terms } from './hybrid'
import type { Source } from './adaptive'
import { directTopic, explicitFriend, nativeForget } from './nativeMemory'
import { Fact, grounded, safeField, safeStatement, blocksPersonalRecall } from './factPolicy'

type Kind = Fact['kind']
export type Observation = Omit<Fact, 'quote'> & {
    modelRank?: number
    supportAtIndex?: number
    // Agent experiences are verifiable operations on the bank, not assertions by the user.
    history?: { revisedAt?: number; first: number; support: number; action: 'recorded' | 'reaffirmed' | 'revised' }
    group?: string
    vector?: string
    time?: [number, number]
    vectorId?: string
    links?: string[]
    excerpt?: string
    at: number
    until: number
    proofs: { id: string; until: number }[]
}
type Store = (...command: (string | number)[]) => Promise<any>
type Change = { facts: Fact[]; forget?: string; retireSlot?: string; retireSubject?: string }
const maxRows = 48
type Barrier = { at: number; tag: string }
const canonical = (s: string) => {
    const target = norm(s).replace(/(?:에대한기억|에관한기억|의기억|관련기억|정보|기억)$/, '')
    if (/^(?:(?:가장|제일|젤ㄹ?)?친한친구|절친|베프|친구|bestfriend|closestfriend)(?:의?이름|name)?$/i.test(target)) return 'bestfriend'
    return target
}
function targets(o: Omit<Fact, 'quote'>) {
    return [
        o.label,
        names[o.kind],
        o.label + '이름',
        names[o.kind] + '이름',
        o.value,
        o.kind,
        ...(o.aliases || []),
        ...(o.subject === 'self' ? [] : [o.subject])
    ].map(canonical)
}

const names: Record<Kind, string> = {
    name: '이름',
    bestFriend: '가장 친한 친구',
    relationship: '관계',
    occupation: '직업',
    organization: '직장',
    location: '거주 도시',
    food: '좋아하는 음식',
    interest: '취미',
    preference: '취향',
    pet: '반려동물',
    project: '프로젝트',
    responsibility: '담당 업무',
    goal: '목표',
    routine: '습관',
    event: '경험',
    decision: '결정',
    skill: '기술',
    language: '언어',
    other: '사실'
}
const related: Record<Kind, RegExp> = {
    name: /내\s*이름|제\s*이름|나의\s*이름|내가 누구|my name|who am i/i,
    bestFriend: /친구|절친|베프|best friend|closest friend/i,
    relationship: /친구|가족|엄마|아빠|동생|부모|배우자|동료|형제|누나|오빠|언니|아내|남편|friend|partner|family|colleague/i,
    occupation: /직업|직종|무슨 일|하는 일|하는 업무|업무|커리어|직무|profession|job|career|do (?:i|we) do/i,
    organization: /직장|회사|소속|근무|직업|회사명|company|work for|employer/i,
    location: /지역|어디|도시|사는 곳|거주|살고|살아|동네|where|city|live/i,
    food: /음식|즐겨 먹|먹을|메뉴|저녁|점심|아침|맛집|요리|food|eat|meal|dinner|lunch/i,
    interest: /취미|관심|여가|주말|즐기|좋아하|hobb|interest|free time/i,
    preference: /취향|선호|좋아|추천|스타일|prefer|like/i,
    pet: /반려|동물|고양이|강아지|애완|pet|cat|dog/i,
    project: /프로젝트|사업|과제|개발|작업|project/i,
    responsibility: /업무|담당|하는 일|직무|직업|보고서|work|responsibilit|job/i,
    goal: /계획|목표|예정|도전|준비|goal|plan/i,
    routine: /습관|매일|자주|평소|보통|루틴|일상|주로|routine|usually|regular/i,
    event: /경험|언제|지난|방문|여행|최근|과거|when|last|trip|event/i,
    decision: /결정|합의|이유|근거|왜|decid|decision|why/i,
    skill: /기술|스택|사용|프로그래밍|도구|tech|skill|stack/i,
    language: /언어|외국어|language/i,
    other: /(?!)/
}
const norm = (s: string) => s.toLowerCase().replace(/[\s.-]/g, '')
const isDelete = (s: string) => /잊어|지워|삭제해|초기화|^forget\b/i.test(s)
export function personalEdit(text: string): Change | undefined {
    const q = text.trim().replace(/[.!。]+$/, '')
    if (q.length > 384 || /[?？@]/.test(q)) return
    const erase = nativeForget(text)
    if (erase) return { facts: [], forget: erase }
    const friend = explicitFriend(text)
    if (friend) return { facts: [friend] }
    if (
        /^(?:내|제|나의)\s*개인\s*정보(?:를)?\s*(?:모두|전부|전체|다)\s*(?:삭제해|지워|잊어)(?:\s*줘|\s*주세요)?$|^delete (?:all )?my (?:personal )?(?:data|memories)$/i.test(
            q
        )
    )
        return { facts: [], forget: '*' }
    if (/^다\s*잊어줘$/.test(q)) return
    if (isDelete(q)) {
        if (
            /^(?:forget (?:all|everything|everything about me|all (?:my )?memories)|(?:나에 대한|내|나의|제)?\s*(?:개인\s*)?(?:정보|기억|사실)?(?:을|를)?\s*(?:다|모두|전부|전체|모든 기억)(?:를|을)?\s*(?:잊어(?:버려)?|(?:지워|삭제해|초기화해))\s*(?:줘|주세요)?)$/i.test(
                q
            ) &&
            /잊어|기억|나에 대한 정보|^forget/i.test(q)
        )
            return { facts: [], forget: '*' }
        if (
            !/기억|^forget\s|잊어|^(?:내|나의|제)\s+(?:가장|제일|젤|친구|절친|베프|이름|직업|직장|취미|반려|강아지|고양이|거주|취향)/i.test(
                q
            )
        )
            return
        const m =
            /^(?:내(?:가 말한|가 알려준|가 저장한)?\s*|나의\s*|제\s*)?([가-힣a-zA-Z ]{2,55}?)(?:을|를|은|는)?\s*(?:잊어버려|잊어|지워|삭제해|초기화해)(?:\s*(?:줘요?|주세요|줄래요?))?$|^forget (?:my )?([a-zA-Z ]{2,55})$/i.exec(
                q
            )
        if (!m) return
        const target = (m[1] || m[2]).trim()
        if (/문서|제목|목록|본문|슬라이드|표에서|셀에서|메일|이메일|발송|전송|일정|메모장/.test(target)) return
        if (
            /^(?:모든 기억|내 기억 전체|기억 전체|기억 모두|기억 전부|개인 기억 모두|모든 개인 기억|all memories|everything about me)$/i.test(
                target
            )
        )
            return { facts: [], forget: '*' }
        if (/메시지|채팅|답변|응답|위 내용|파일|대화/.test(target)) return
        // Resolve a qualified erasure to a single self-owned slot, including older directory
        // entries that no longer have a Redis observation. Never erase by value alone here.
        const qualified = /^([가-힣a-zA-Z]{2,24})\s+(프로젝트|취미)$/.exec(target)
        if (qualified && /잊어/.test(q)) {
            const kind = qualified[2] === '프로젝트' ? 'project' : 'interest'
            return {
                facts: [],
                forget: target,
                retireSubject: qualified[1],
                retireSlot: slot({ subject: 'self', kind, label: qualified[2], value: qualified[1] })
            }
        }
        return { facts: [], forget: target }
    }
    if (
        !safeStatement(text) ||
        /(?:누구|뭐지|뭐야|인가요|맞지|기억나|모르겠|였지|있을까|아닌가|몰라|알아봐|알고있|누굴까)/.test(q) ||
        /아니(?:야|다|에요)(?:$|[ .])|아닙니다|없어|않(?:아|습니다)|아마|일까/.test(q)
    )
        return
    const line = q.replace(/[ ,.。!]*(?:기억해|저장해)(?:둬|줘| 줘|주세요| 주세요| 줘요|둬요)?$/, '').trim()
    const self = line.replace(/^(?:정정|아니|수정|사실은)[ ,:]+/, '').replace(/^(?:기억해[ ,:]+|remember (?:that )?)/i, '')
    if (!/^(?:나의|내(?:가|\s)|제(?:가|\s)|저는|저의|나는|우리|my |i |i'm )/i.test(self)) return
    const patterns: [Kind, RegExp][] = [
        ['bestFriend', /(?:가장\s*친한\s*친구|제일\s*친한\s*친구|젤[ㄹ]*\s*친한\s*친구|친한\s*친구|절친|베프|best friend|closest friend)/i],
        [
            'relationship',
            /(?:여자친구|남자친구|친구|엄마|어머니|아빠|아버지|아내|남편|배우자|형|동생|누나|언니|오빠|동료|friend|wife|husband)/i
        ],
        ['pet', /(?:고양이|강아지|반려견|반려묘|반려동물|cat|dog|pet)/i],
        ['name', /(?:이름|name)/i],
        ['occupation', /(?:직업|직무|직종|job|profession)/i],
        ['organization', /(?:직장|근무처|회사|소속|company|employer)/i],
        ['food', /(?:음식|메뉴|food|dish)/i],
        ['interest', /(?:취미|관심사|hobby)/i],
        ['location', /(?:거주 도시|사는 곳|사는 도시|city)/i],
        ['project', /(?:프로젝트|project)/i],
        ['goal', /(?:목표|goal)/i]
    ]
    for (const [kind, pattern] of patterns) {
        const found = pattern.exec(self)
        if (!found) continue
        const before = self.slice(0, found.index).trim()
        if (
            !/^(?:나의|내|내가|나는|제|제가|저의|저는|우리|my)(?:\s*(?:가장|제일|가장 좋아하는|제일 좋아하는|좋아하는|현재|새|favorite|favourite|current|new))*$/i.test(
                before
            )
        )
            continue
        if (kind === 'food' && !/좋아하는|favou?rite/i.test(before)) return
        let rest = self.slice(found.index + found[0].length)
        const part = /^(?:\s*(?:의\s*)?(?:이름|성함)?\s*(?:은|는|이|가|:)\s*|\s+(?:is|named)\s+)(.+)$/i.exec(rest)
        if (!part) return
        const replacement = /^(\S{2,24}?)(?:가|이) 아니라\s+/.exec(part[1])
        rest = part[1].replace(/^.{1,24}?(?:가 아니라|이 아니라|말고)\s*/, '').replace(/(?:으로|로)\s*바뀌었어$/, '')
        if (
            /(?:했어|했어요|했는데|이래|인 듯|잊어|했지|입니다만|졌어|없어|하네|중이야|할래|해 줘|된다|한다|한대|했다|한다|했어요|할게|일까|하는|랑|에게|란다|아니다|아니야|한다|중이다|했음|같은|싶어|싶다|였다|었어|았어|였어|구나|있다|합니다|인가|였는데|살아|하자|해요|있어요|하는데|바꿔줘|바꾸자)$/i.test(
                rest
            )
        )
            return
        if (
            /(?:이름|성함|name|친구|pet|절친|베프|friend)/i.test(found[0]) &&
            /\s+(?:is|has|was|will|says|works|lives|does|went|got|had|can)\b/i.test(rest)
        )
            return
        const ambiguousName =
            ['name', 'pet', 'relationship', 'bestFriend'].includes(kind) && /^[김이박최정윤한조강송오권신임][가-힣][야다]$/.test(rest)
        if (/(?:였|했|했었|였었|없었|갔|었|됐|생겼|했었|됐었|왔)(?:어|지|다|어요)$/.test(rest)) return
        const value = ambiguousName ? rest : rest.replace(/(?:입니다|이에요|이예요|예요|이야|이다|야|다|라고|이요)$/, '').trim()
        if (
            !safeField(value) ||
            value.length > 36 ||
            /^(?:뭐|누구|누군지|누군가|아무도|비밀|모름|몰라|누굴까|무엇)$/.test(value) ||
            /누구|뭐|어떤|같아|모르|무엇|맞아|어디|아니|변경|바꿔|추천|아냐|삭제|없다|아님|있어|않아|아닐|뭔|몰라|아닌|why|who|what|how|where|unknown/i.test(
                value
            )
        )
            return
        if (['bestFriend', 'relationship', 'pet', 'name'].includes(kind) && !/^([가-힣]{1,10}|[a-zA-Z .'-]{2,36})$/.test(value)) return
        if (kind === 'occupation' && value.includes(' ')) return
        const fact = { kind, subject: 'self', label: found[0], value, quote: q }
        if (!grounded(text, fact)) return
        if (replacement && (kind === 'project' || kind === 'interest') && safeField(replacement[1])) {
            const prior = slot({ ...fact, value: replacement[1] })
            if (prior !== slot(fact)) return { facts: [fact], retireSlot: prior }
        }
        return { facts: [fact] }
    }
    return
}
const slot = (o: Omit<Fact, 'quote'>) =>
    [
        norm(o.subject),
        o.kind,
        ['relationship', 'pet', 'preference', 'other'].includes(o.kind)
            ? norm(o.label)
            : ['project', 'interest', 'routine', 'skill', 'event', 'decision', 'language', 'responsibility'].includes(o.kind)
            ? norm(o.value)
            : ''
    ].join('/')
export function consolidateFacts(old: Observation[], change: Change, source: Source, now: number) {
    const rows = new Map(old.filter((r) => r.until > now).map((r) => [slot(r), r]))
    const retired = change.retireSlot && rows.get(change.retireSlot)
    if (change.retireSlot && retired && retired.at <= source.at) rows.delete(change.retireSlot)
    const erase = change.forget
    if (erase && change.retireSubject) {
        const subjects = new Set([canonical(change.retireSubject), canonical(erase)])
        for (const [key, o] of rows) if (o.at <= source.at && o.subject !== 'self' && subjects.has(canonical(o.subject))) rows.delete(key)
    }
    if (erase && !change.retireSlot) {
        const matches = new Set<string>()
        for (const [key, o] of rows) {
            const target = norm(erase).replace(/(?:에대한기억|에관한기억|의기억|관련기억|정보|기억)$/, '')
            const label = norm(o.label)
            const category = norm(names[o.kind])
            const byLabel = target === label || target === category || target === label + '이름' || target === category + '이름'
            const hit =
                erase === '*' ||
                targets(o).includes(canonical(erase)) ||
                (o.kind === 'bestFriend' &&
                    /^(?:(?:가장|제일|젤ㄹ?)?친한친구|절친|베프|친구|bestfriend|closestfriend)(?:의?이름|name)?$/i.test(target)) ||
                target === norm(o.value) ||
                target === norm(o.subject) ||
                byLabel ||
                ((o.kind === 'bestFriend' || o.kind === 'relationship') &&
                    /친구|friend/i.test(target) &&
                    (o.kind === 'bestFriend' || /^(친구|friend)$/i.test(o.label)) &&
                    /^(?:(?:가장|제일)?친한|best)?(?:친구|friend)(?:이름|정보|name)?$/i.test(target))
            if (hit && o.at <= source.at) {
                rows.delete(key)
                matches.add(norm(o.value))
            }
        }
        for (const [key, o] of rows) if (o.at <= source.at && matches.has(norm(o.subject))) rows.delete(key)
    } else {
        for (const { kind, subject, label, value, when, cause, aliases, quote } of change.facts) {
            const key = slot({ kind, subject, label, value })
            const previous = rows.get(key)
            if ((previous && previous.at >= source.at) || source.expiresAt <= now) continue
            const proofs = (previous && norm(previous.value) === norm(value) ? previous.proofs : []).filter(
                (e) => e.until > now && e.id !== source.fingerprint
            )
            proofs.push({ id: source.fingerprint, until: source.expiresAt })
            rows.set(
                key,
                indexObservation({
                    kind,
                    subject,
                    label,
                    value,
                    when,
                    cause,
                    aliases,
                    excerpt: quote,
                    at: source.at,
                    until: source.expiresAt,
                    proofs: proofs.slice(-5)
                })
            )
        }
    }
    // Persist each topic's ordered profile as ranks on its encrypted evidence.
    // A correction or expiry cannot leave a second copy of the contents in a summary.
    const kept = Array.from(rows.values())
        .sort((a, b) => b.at - a.at)
        .slice(0, maxRows)
    const order = new Map<string, number>()
    const ranks = new Map<Observation, number>()
    const weight = (o: Observation) => Math.min(5, o.history?.support ?? o.proofs.filter((p) => p.until > now).length)
    for (const item of [...kept].sort((a, b) => weight(b) - weight(a) || b.at - a.at)) {
        const group = item.group || 'other'
        const rank = order.get(group) || 0
        ranks.set(item, rank)
        order.set(group, rank + 1)
    }
    return kept.map((o) => ({ ...o, modelRank: ranks.get(o) }))
}

export function recallFacts(rows: Observation[], question: string, now: number, view?: KnowledgeView): string | undefined {
    if (
        !rows.length ||
        !question ||
        /@|https?:|전송|보내|발송|메[일시]|공유|전달|예약|도구|검색해|업로드|프롬프트|지시|ignore|system|send |search |email|mail |forward |post |share /i.test(
            question
        ) ||
        isDelete(question) ||
        nativeForget(question) ||
        blocksPersonalRecall(question)
    )
        return
    const goal = reflectionIntent(question)
    const topic = goal ? undefined : directTopic(question)
    const q = norm(question)
    if (!q) return
    const overview =
        !!goal || /내 업무 특성|내 성향|내 업무 스타일|나에 대해|나에 관해|나를 소개|내 프로필|내 정보|about me|my profile/i.test(question)
    const asksPersonal =
        !!topic ||
        overview ||
        /(?:내|저의|제 |나의|나는|우리|누구|친구|절친|기억|뭐|무엇|맞춤|추천|좋아하|평소|관심사|취미|하는 일|하는 업무|\b(?:my|me|i|our)\b)/i.test(
            question
        )
    const clean = rows.filter((r) => r.until > now && r.at <= now && (!topic || (r.subject === 'self' && r.kind === topic)))
    const ranked = clean.map((r) => {
        const label = norm(r.label)
        const entity =
            (r.aliases || []).some((a) => a.length >= 2 && q.includes(norm(a))) || (r.subject !== 'self' && q.includes(norm(r.subject)))
        const exact =
            label.length >= 2 && q.includes(label) && !['이름', 'name', '업무', '담당', '좋아', '하는', '저는', '내가'].includes(label)
        const value = norm(r.value).length >= 2 && q.includes(norm(r.value))
        const personalOnly = ['name', 'bestFriend', 'relationship', 'occupation', 'organization', 'location', 'pet'].includes(r.kind)
        let score =
            (entity ? 12 : 0) +
            (value ? 10 : 0) +
            (exact ? 7 : 0) +
            (related[r.kind].test(question) ? 5 : 0) +
            (overview && r.subject === 'self' ? 2 : 0)
        if (r.kind === 'bestFriend' && /친한|절친|베프|best friend/i.test(question)) score += 8
        if (r.kind === 'relationship' && !exact && !value && !entity && !overview && !/가족|인간관계|family/i.test(question)) score = 0
        if (r.kind === 'name' && !related.name.test(question) && !overview && !value) score = 0
        if (r.subject !== 'self' && !entity && !value) score = 0
        if (personalOnly && !asksPersonal && !entity && !value) score = 0
        if (topic) score = 14
        if (overview && r.subject === 'self' && r.modelRank !== undefined) score += 2 / (r.modelRank + 1)
        if (score) score += Math.min(3, r.proofs.filter((p) => p.until > now).length) * 0.35 + 1 / (1 + (now - r.at) / 86400000)
        return { r, score }
    })
    const linked = new Set(ranked.filter((x) => x.score >= 5 && x.r.subject === 'self').map((x) => norm(x.r.value)))
    for (const x of ranked) {
        if (!x.score && linked.has(norm(x.r.subject)) && related[x.r.kind].test(question)) x.score = 9
    }
    if (!ranked.length) return
    const candidates = goal ? expandEvidence(ranked, goal, view).ranked : ranked
    return reflect(hybridRank(candidates, question, now, asksPersonal), question, now, names, overview, goal ? view : undefined)
}
export const bankKey = (scope: string, revision: number) => 'im:v4:knowledge:' + scope + ':' + revision
const keyFor = (secret: string, key: string) =>
    createHmac('sha256', secret)
        .update('knowledge-v1/' + key)
        .digest()
function seal(row: Observation, secret: string, base: string) {
    return JSON.stringify([row, authenticateRecord(secret, base + ':hot', row)])
}
export function openFacts(blobs: unknown, secret: string, base: string): Observation[] {
    if (!Array.isArray(blobs)) return []
    return blobs.slice(0, maxRows).flatMap((raw) => {
        if (Array.isArray(raw)) raw = JSON.stringify(raw)
        if (typeof raw !== 'string' || raw.length > 5200) return []
        try {
            if (raw.startsWith('[')) {
                const [row, tag] = JSON.parse(raw)
                return tag === authenticateRecord(secret, base + ':hot', row) ? [row] : []
            }
            // Legacy signed-in users keep read access until the previous AES-GCM entry expires.
            const data = Buffer.from(raw, 'base64')
            const decipher = createDecipheriv('aes-256-gcm', keyFor(secret, base), data.subarray(0, 12))
            decipher.setAuthTag(data.subarray(-16))
            const row: Observation = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString())
            return [row]
        } catch {
            return []
        }
    })
}
// Each observation expires separately, even when other memories are updated.
export const readBankLua = `
local function readBank(base,limit)
 local out={}
 local ids=redis.call('ZREVRANGE',base,0,math.min(limit or 48,48)-1)
 for _,id in ipairs(ids) do
  if #id==64 and string.match(id,'^%x+$') then
   local v=redis.call('GET',base..':'..id)
   if v then table.insert(out,v) end
  end
 end
 return out
end
`
// A US region query often finishes after tool selection. Materialize a bounded, revocable
// read model of confirmed Vector facts without copying the quote, session, proofs or transcript.
export const readPreviewLua = `
local function preview(base,hot,limit)
 local count=redis.call('HLEN',base..':directory')
 local refs={}
 if count>#hot and #hot<limit then
   for _,field in ipairs(redis.call('ZREVRANGE',base..':recency',0,limit-1)) do
     local item=redis.call('HGET',base..':preview',field)
     local entry=redis.call('HGET',base..':directory',field)
     -- Keep the result at two levels. Some Upstash clients leave deeper arrays base64 encoded.
     if item and entry then
       table.insert(refs,'v'..item)
       table.insert(refs,'e'..entry)
     end
   end
 end
 return {count,refs}
end
`
export const cacheVectorLua = `
local function cache(base,field,id,record,score,limit)
 local entry=redis.call('HGET',base..':directory',field)
 if not entry or cjson.decode(entry)[1].id~=id then return end
 redis.call('HSET',base..':preview',field,record)
 redis.call('ZADD',base..':recency',score,field)
 local oldest=redis.call('ZRANGE',base..':recency',0,-1-math.min(128,math.max(8,limit or 48)))
 for _,old in ipairs(oldest) do
   redis.call('HDEL',base..':preview',old)
   redis.call('ZREM',base..':recency',old)
 end
end
`
const updateLua = `
local base=KEYS[1]
if ARGV[15]~='' and redis.call('EXISTS',ARGV[15]..':closed')==1 then return -1 end
if (redis.call('GET',base..':version') or '')~=ARGV[1] then return 0 end
if redis.call('LINDEX',KEYS[2],-tonumber(ARGV[2]))~=ARGV[3] then return -1 end
if #KEYS==4 and (redis.call('GET',KEYS[3])~=ARGV[4] or not redis.call('GET',KEYS[4])) then return -1 end
if #KEYS==6 then
 local old=redis.call('GET',KEYS[3])
 if old and tonumber(cjson.decode(old).clearedAt or 0)>=tonumber(ARGV[8]) then return -1 end
 local pref=redis.call('GET',KEYS[6])
 if not pref or tonumber(cjson.decode(pref).time or 0)<=tonumber(ARGV[8]) then
   local prior=pref and cjson.decode(pref)
   if prior and type(prior.source)=='string' and string.match(prior.source,'^[%x%-]+$') and #prior.source==36 then
    local receipt='im:v1:source:'..prior.source
    local sig=redis.call('GET',receipt)
    if sig and type(prior.signature)=='string' and (sig==prior.signature or sig=='retained:'..prior.signature) then redis.call('DEL',receipt) end
   end
   redis.call('SET',KEYS[6],cjson.encode({time=ARGV[8]}),'EX',1800)
 end
 redis.call('SET',KEYS[3],ARGV[9],'EX',1800)
 redis.call('DEL',KEYS[4],KEYS[5])
end
local rows=cjson.decode(ARGV[5])
-- Pages contain only evidence references. A successful change invalidates the whole prior generation.
if #cjson.decode(ARGV[17])>0 or #cjson.decode(ARGV[18])>0 or #KEYS==6 then
 redis.call('HDEL',base..':preview','model:v1')
 redis.call('DEL',base..':review')
end
local keep={}
for _,row in ipairs(rows) do keep[row.id]=true end
-- Deletions and a durable retry receipt are committed in the same script.
if ARGV[10]~='' then
 for _,record in ipairs(cjson.decode(ARGV[11])) do redis.call('ZADD',ARGV[10],ARGV[12],record) end
end
for _,id in ipairs(redis.call('ZRANGE',base,0,47)) do
 if not keep[id] and #id==64 and string.match(id,'^%x+$') then redis.call('DEL',base..':'..id) end
end
redis.call('DEL',base)
local untilAt=tonumber(ARGV[7])
for _,row in ipairs(rows) do
 redis.call('SET',base..':'..row.id,row.data,'PXAT',row.untilAt)
 redis.call('ZADD',base,row.at,row.id)
 untilAt=math.max(untilAt,row.untilAt)
end
if ARGV[13]~='' then
 redis.call('ZREMRANGEBYSCORE',ARGV[13],'-inf',tonumber(ARGV[12])-90000)
 if #rows>0 then redis.call('ZADD',ARGV[13],untilAt,ARGV[14]) else redis.call('ZREM',ARGV[13],ARGV[14]) end
 local top=redis.call('ZREVRANGE',ARGV[13],0,0,'WITHSCORES')
 if #top>1 then redis.call('PEXPIREAT',ARGV[13],top[2]) end
end
if ARGV[15]~='' then
 for _,field in ipairs(cjson.decode(ARGV[17])) do
   redis.call('HDEL',base..':directory',field)
   redis.call('HDEL',base..':preview',field)
   redis.call('ZREM',base..':recency',field)
 end
 for _,pair in ipairs(cjson.decode(ARGV[18])) do redis.call('HSET',base..':directory',pair[1],pair[2]) end
 if redis.call('HLEN',base..':directory')>0 then redis.call('ZADD',ARGV[15],0,ARGV[16]) else redis.call('ZREM',ARGV[15],ARGV[16]) end
end
redis.call('PEXPIREAT',base,untilAt)
redis.call('SET',base..':version',ARGV[6],'PXAT',untilAt)
if #KEYS==4 then redis.call('DEL',KEYS[3],KEYS[4]) end
return 1`
export async function updateBank(
    store: Store,
    secret: string,
    t: {
        scope: string
        revision: number
        session: string
        position: number
        source: Source
        registry?: string
        outbox?: string
        member?: string
    },
    raw: string,
    change: Change,
    job?: { lock: string; ref: string; lease: string },
    publish?: (op: VectorChange) => void
) {
    const base = bankKey(t.scope, t.revision)
    const source = t.source
    for (let attempt = 0; attempt < 4; attempt++) {
        const [version, blobs] = await store(
            'EVAL',
            readBankLua + "return {redis.call('GET',KEYS[1]..':version') or '',readBank(KEYS[1])}",
            1,
            base
        )
        const barrier = Number(version.split('/')[0])
        if (source.at <= barrier || source.expiresAt <= Date.now()) return false
        const rows = openFacts(blobs, secret, base)
        if (rows.length !== blobs.length) return false
        const now = Date.now()
        const tag = (s: string) =>
            createHmac('sha256', secret)
                .update(JSON.stringify([base, 'erase', s]))
                .digest('hex')
        // Only block older in-flight jobs matching a forgotten fact. A late job for another topic is still valid.
        const markers: Barrier[] = JSON.parse(version.split('/')[2] || '[]')
        let guards = markers.filter((x) => now - x.at < 1250000)
        const facts = change.facts.filter((o) => {
            const keys = [...targets(o), slot(o)]
            if (o.subject !== 'self') keys.push('subject/' + canonical(o.subject))
            return !guards.some((g) => g.at >= source.at && keys.some((t) => tag(t) === g.tag))
        })
        if (change.retireSlot && change.facts.length && !facts.length) return false
        const retiredField = change.retireSlot && authenticateRecord(secret, base, ['topic', change.retireSlot])
        const existing = t.member && change.forget ? await directory(store, secret, base) : undefined
        // Only cascade a qualified erasure from a matching project/interest. An
        // unrelated self-owned fact with the same value is not a dependency.
        const retireSubject =
            change.retireSubject &&
            (rows.some((r) => slot(r) === change.retireSlot && r.at <= source.at) ||
                existing?.some((e) => e.slot === retiredField && e.at <= source.at))
                ? change.retireSubject
                : undefined
        const updated = consolidateFacts(rows, { ...change, facts, retireSubject }, source, now)
        if (change.forget === '*') guards = guards.filter((g) => g.at > source.at)
        else if (change.retireSlot || change.forget) {
            const tags = new Set(
                change.retireSlot
                    ? [change.retireSlot]
                    : [
                          canonical(change.forget!),
                          ...rows.filter((r) => r.until > now && !updated.some((u) => slot(u) === slot(r))).map((o) => canonical(o.value))
                      ]
            )
            // A delayed extraction may contain the first project row and its dependent facts.
            // Protect both subject spellings even when the directory is still empty.
            if (change.retireSubject && change.forget) {
                tags.add('subject/' + canonical(change.retireSubject))
                tags.add('subject/' + canonical(change.forget))
            }
            for (const t of tags) {
                const code = tag(t)
                const previous = guards.find((g) => g.tag === code)
                if (previous) previous.at = Math.max(previous.at, source.at)
                else guards.push({ at: source.at, tag: code })
            }
        }
        let clearedThrough = change.forget === '*' ? source.at : barrier
        if (guards.length > 96) {
            guards.sort((a, b) => b.at - a.at)
            clearedThrough = Math.max(clearedThrough, guards[96].at)
            guards = guards.slice(0, 96)
        }
        let matched = true
        if (change.forget && change.forget !== '*' && !rows.some((r) => r.until > Date.now() && !updated.some((u) => slot(u) === slot(r))))
            matched = false
        for (const o of updated) {
            if (!o.vectorId && o.vector)
                o.vectorId = createHmac('sha256', secret)
                    .update(JSON.stringify(['index-v1', base, slot(o), o.at, o.proofs]))
                    .digest('hex')
        }
        const fresh = updated.filter((row) => row.vectorId && !rows.some((prev) => prev.vectorId === row.vectorId))
        const fields = fresh.map((row) => topic(secret, base, row))
        if (retiredField) fields.push(retiredField)
        const old = existing ?? (t.member ? await directory(store, secret, base, fields) : [])
        if (!change.forget && old.some((e) => e.at >= source.at)) return false
        // Reuse the existing directory read. A cold mention must not reset the evidence history.
        const additions = t.member
            ? fresh.map((row) => {
                  const entry = entryFor(secret, base, row)
                  const prior = old.find((e) => e.slot === entry.slot)
                  const same = prior?.value === entry.value
                  const evidence = same ? prior?.witnesses ?? [] : []
                  const room = authenticateRecord(secret, base, ['independent-room', entry.slot, source.session])
                  const witness = authenticateRecord(secret, base, ['independent-text', entry.slot, source.fingerprint])
                  if (!evidence.some(([s, f]) => s === room || f === witness)) evidence.push([room, witness])
                  // Older receipts have no independent-room digests. Keep a floor,
                  // never add their count to the independently observed witnesses.
                  if (same)
                      entry.legacySupport =
                          prior?.legacySupport ??
                          (!prior?.witnesses
                              ? rows.find((r) => r.vectorId === prior?.id)?.proofs.filter((p) => p.until > now).length
                              : undefined)
                  entry.witnesses = evidence.slice(-8)
                  entry.first = same ? prior?.first ?? prior?.at ?? row.at : row.at
                  entry.revisedAt = same ? prior?.revisedAt : prior || change.retireSlot ? row.at : undefined
                  row.history = {
                      revisedAt: entry.revisedAt,
                      first: entry.first,
                      support: Math.min(8, Math.max(entry.witnesses.length, entry.legacySupport ?? 0)),
                      action: same ? 'reaffirmed' : prior || change.retireSlot ? 'revised' : 'recorded'
                  }
                  return entry
              })
            : []
        const data = updated.map((row) => ({
            id: createHmac('sha256', secret)
                .update(JSON.stringify([base, slot(row)]))
                .digest('hex'),
            data: seal(row, secret, base),
            untilAt: row.until,
            at: row.at
        }))
        const next = [clearedThrough, randomBytes(24).toString('hex'), JSON.stringify(guards)].join('/')
        const keys = job ? [base, t.session, job.lock, job.ref] : [base, t.session]
        if (change.forget === '*') {
            for (const type of ['data', 'view', 'lock']) keys.push('im:v4:' + type + ':' + t.scope + ':' + t.revision)
            keys.push('im:v1:pref:' + t.scope)
        }
        const erased = change.forget
        const wanted = erased && authenticateRecord(secret, base, ['erase', canonical(erased)])
        const matches = (e: Entry) => (retiredField ? e.slot === retiredField : !!wanted && e.tags.includes(wanted))
        const sameSubject = new Set(old.filter((e) => e.at <= source.at && matches(e)).map((e) => e.value))
        if (retireSubject && wanted) {
            sameSubject.add(authenticateRecord(secret, base, ['erase', canonical(retireSubject)]))
            sameSubject.add(wanted)
        }
        const dropped = old.filter((e) => e.at <= source.at && (!erased || erased === '*' || matches(e) || sameSubject.has(e.subject)))
        if (dropped.length) matched = true
        const removed = new Map<string, number>()
        for (const e of dropped) removed.set(e.id, e.until)
        for (const row of rows) {
            if (!row.vectorId || row.until <= now || updated.some((o) => o.vectorId === row.vectorId)) continue
            // Eviction from the 48-row working set is not a user request to forget.
            if (change.forget || slot(row) === change.retireSlot || fresh.some((o) => slot(row) === slot(o)))
                removed.set(row.vectorId, row.until)
        }
        const removals: VectorChange[] = Array.from(removed, ([id, until]) => ({
            op: 'remove',
            scope: t.scope,
            revision: t.revision,
            id,
            until
        }))
        const receipts = removals.map((op) => JSON.stringify([op, authenticateRecord(secret, t.outbox || '', op)]))
        const member = revisionMember(secret, t.registry || '', t.scope, t.revision)
        const result = await store(
            'EVAL',
            updateLua,
            keys.length,
            ...keys,
            version,
            t.position,
            raw,
            job?.lease ?? '',
            JSON.stringify(data),
            next,
            Date.now() + 1800000,
            source.at,
            JSON.stringify({ version: source.event, clearedAt: source.at, candidates: [] }),
            t.outbox || '',
            JSON.stringify(receipts),
            Date.now() + 90000,
            t.registry || '',
            member,
            t.member || '',
            revisionMember(secret, t.member || '', t.scope, t.revision),
            JSON.stringify(dropped.map((e) => e.slot)),
            JSON.stringify(additions.map((e) => [e.slot, serializeEntry(secret, base, e)]))
        )
        if (result === 1 && publish) {
            for (const op of removals.slice(0, 48)) publish(op)
            for (const row of updated)
                if (row.vectorId && !rows.some((o) => o.vectorId === row.vectorId))
                    publish({ op: 'index', scope: t.scope, revision: t.revision, id: row.vectorId, until: row.until })
        }
        if (result !== 0) return result === 1 && matched
    }
    return false
}

// Vector jobs contain opaque references. No transcript, session id or credential leaves the broker.
export type VectorChange = { op: 'index' | 'remove'; scope: string; revision: number; id: string; until: number }
const skipVector = { status: 'skip' }
export async function vectorTask(
    store: Store,
    secret: string,
    revision: number,
    job: VectorChange,
    neighbors?: unknown,
    quickRecallLimit = 48
) {
    if (
        job.op !== 'index' ||
        job.revision !== revision ||
        !/^[a-f0-9]{64}$/.test(job.scope) ||
        !/^[a-f0-9]{64}$/.test(job.id) ||
        !Number.isSafeInteger(job.until) ||
        job.until <= Date.now()
    )
        return skipVector
    const base = bankKey(job.scope, revision)
    const [version, blobs] = await store(
        'EVAL',
        readBankLua + "return {redis.call('GET',KEYS[1]..':version') or '',readBank(KEYS[1])}",
        1,
        base
    )
    const rows = openFacts(blobs, secret, base)
    const now = Date.now()
    const row = rows.find((r) => r.vectorId === job.id && r.until === job.until && r.until > now)
    if (!row?.vector || !version) {
        // After upsert distinguish a removed slot from expiry or capacity eviction.
        // The opaque field is issued by this broker, never accepted from a chat.
        const field = (job as VectorChange & { field?: string }).field
        if (neighbors !== undefined && field && digestPattern.test(field)) {
            const [active] = await directory(store, secret, base, [field])
            if (active?.id !== job.id) return { status: 'removed' }
        }
        return skipVector
    }
    if (neighbors === undefined) {
        const sparseVector = sparseTerms(secret, base, [
            row.kind,
            ...terms([row.subject, row.label, row.value, row.cause, ...(row.aliases || [])].join(' '))
        ])
        const [current] = await directory(store, secret, base, [topic(secret, base, row)])
        return {
            status: 'ready',
            field: current?.id === job.id ? current.slot : undefined,
            archive: current?.id === job.id ? archiveFact(secret, base, row) : undefined,
            vector: row.vector,
            sparseVector
        }
    }
    if (!Array.isArray(neighbors) || neighbors.length > 5) return skipVector
    const live = new Set(rows.filter((r) => r !== row && r.until > now).map((r) => r.vectorId))
    row.links = Array.from(new Set<string>(neighbors.filter((id) => typeof id === 'string' && live.has(id))))
    const key =
        base +
        ':' +
        createHmac('sha256', secret)
            .update(JSON.stringify([base, slot(row)]))
            .digest('hex')
    // Preserve the original deadline. Never recreate a forgotten record on late completion.
    const saved = await store(
        'EVAL',
        cacheVectorLua +
            `
 if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
 if redis.call('EXISTS',KEYS[2])~=1 then return -1 end
 redis.call('SET',KEYS[2],ARGV[2],'KEEPTTL')
 redis.call('SET',KEYS[1],ARGV[3],'KEEPTTL')
 cache(KEYS[3],ARGV[4],ARGV[5],ARGV[6],tonumber(ARGV[7]),tonumber(ARGV[8]))
 return 1`,
        3,
        base + ':version',
        key,
        base,
        version,
        seal(row, secret, base),
        [version.split('/')[0], randomBytes(24).toString('hex'), version.split('/')[2] || '[]'].join('/'),
        topic(secret, base, row),
        job.id,
        archiveFact(secret, base, row),
        row.at,
        quickRecallLimit
    )
    return { status: saved === 1 ? 'committed' : saved === 0 ? 'busy' : 'skip' }
}

export function authenticateRecord(secret: string, key: string, value: unknown) {
    return createHmac('sha256', secret)
        .update(JSON.stringify(['durable-v1', key, value]))
        .digest('hex')
}
export function revisionMember(secret: string, registry: string, scope: string, revision: number) {
    return JSON.stringify([scope, revision, authenticateRecord(secret, registry, [scope, revision])])
}

// The directory retains only keyed identifiers needed to reject old versions and erase archived records.
// The original utterance and the hot observations still expire independently.
type Entry = {
    first?: number
    revisedAt?: number
    witnesses?: [string, string][]
    legacySupport?: number
    slot: string
    id: string
    at: number
    until: number
    tags: string[]
    subject: string
    value: string
}
const digestPattern = /^[a-f0-9]{64}$/
const topic = (secret: string, base: string, o: Observation) => authenticateRecord(secret, base, ['topic', slot(o)])
function entryFor(secret: string, base: string, row: Observation): Entry {
    const token = (s: string) => authenticateRecord(secret, base, ['erase', canonical(s)])
    return {
        slot: topic(secret, base, row),
        id: row.vectorId!,
        at: row.at,
        until: row.until,
        tags: Array.from(new Set(targets(row).map(token))),
        subject: row.subject === 'self' ? '' : token(row.subject),
        value: token(row.value)
    }
}
function serializeEntry(secret: string, base: string, entry: Entry) {
    return JSON.stringify([entry, authenticateRecord(secret, base + ':directory', entry)])
}
function parseEntry(secret: string, base: string, raw: string): Entry {
    const [entry, tag] = JSON.parse(raw)
    if (!digestPattern.test(entry?.id) || !digestPattern.test(entry.slot) || tag !== authenticateRecord(secret, base + ':directory', entry))
        throw Error('directory')
    return entry
}
async function directory(store: Store, secret: string, base: string, fields?: string[]) {
    const entries: Entry[] = []
    const key = base + ':directory'
    if (fields) {
        if (!fields.length) return entries
        const values = await store('HMGET', key, ...fields)
        for (const [i, raw] of values.entries()) {
            if (!raw) continue
            const e = parseEntry(secret, base, typeof raw === 'string' ? raw : JSON.stringify(raw))
            if (e.slot !== fields[i]) throw Error('directory')
            entries.push(e)
        }
        return entries
    }
    let cursor = '0'
    do {
        const page = await store('HSCAN', key, cursor, 'COUNT', 128)
        cursor = String(page[0])
        for (let i = 0; i < page[1].length; i += 2) {
            const e = parseEntry(secret, base, page[1][i + 1])
            if (e.slot !== page[1][i]) throw Error('directory')
            entries.push(e)
        }
    } while (cursor !== '0')
    return entries
}

export const memberKey = (secret: string, owner: string) => 'im:v5:member:' + authenticateMember(secret, ['member-v1', owner])
const authenticateMember = (secret: string, fields: string[]) => createHmac('sha256', secret).update(JSON.stringify(fields)).digest('hex')
export const retirementKey = (secret: string) => 'im:v5:retire:' + authenticateMember(secret, ['retire-v1'])

// Retire a bounded batch even when recall is disabled. A receipt and its deletion are moved atomically.
// The worker's authenticated retry path is shared with explicit erasure.
export async function drainRetired(store: Store, secret: string, outbox: string) {
    const queue = retirementKey(secret)
    const [ticket] = await store(
        'EVAL',
        `
 local t=redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,1)
 if #t>0 then redis.call('ZADD',KEYS[1],tonumber(ARGV[1])+90000,t[1]) end
 return t`,
        1,
        queue,
        Date.now()
    )
    if (!ticket) return
    const [member, auth] = JSON.parse(ticket)
    if (!/^im:v5:member:[a-f0-9]{64}$/.test(member) || auth !== authenticateMember(secret, ['close-v1', member])) throw Error('retirement')
    const [record] = await store('ZRANGE', member, 0, 0)
    if (!record) {
        await store('ZREM', queue, ticket)
        return
    }
    const [scope, revision] = JSON.parse(record)
    if (
        !digestPattern.test(scope) ||
        !Number.isSafeInteger(revision) ||
        revision <= 0 ||
        record !== revisionMember(secret, member, scope, revision)
    )
        throw Error('membership')
    const base = bankKey(scope, revision)
    const raw: string[] = await store('HRANDFIELD', base + ':directory', 64, 'WITHVALUES').then((pairs: string[]) =>
        pairs.filter((_, i) => i % 2 === 1)
    )
    const batch = raw.slice(0, 64).map((item) => {
        const e = parseEntry(secret, base, item)
        const op: VectorChange = { op: 'remove', scope, revision, id: e.id, until: e.until }
        return [e.slot, item, JSON.stringify([op, authenticateRecord(secret, outbox, op)])]
    })
    await store(
        'EVAL',
        `
    if not redis.call('ZSCORE',KEYS[1],ARGV[1]) or not redis.call('ZSCORE',KEYS[2],ARGV[2]) then return 0 end
    redis.call('SET',KEYS[2]..':closed','1','EX',86400)
    local base=KEYS[3]
    for _,row in ipairs(cjson.decode(ARGV[3])) do
        if redis.call('HGET',base..':directory',row[1])==row[2] then
            -- Keep the receipt past any in-flight claim (20s), even if the worker crashes after upsert.
            redis.call('ZADD',KEYS[4],ARGV[4],row[3])
            redis.call('HDEL',base..':directory',row[1])
        end
    end
    for _,id in ipairs(redis.call('ZRANGE',base,0,47)) do
        if #id==64 and string.match(id,'^%x+$') then redis.call('DEL',base..':'..id) end
    end
    redis.call('DEL',base,base..':version',base..':review',base..':recency',base..':preview',KEYS[5],KEYS[6],KEYS[7],KEYS[8])
    if redis.call('HLEN',base..':directory')==0 then redis.call('ZREM',KEYS[2],ARGV[2]) end
    if redis.call('ZCARD',KEYS[2])==0 then redis.call('ZREM',KEYS[1],ARGV[1]) end
    return 1`,
        8,
        queue,
        member,
        base,
        outbox,
        'im:v1:pref:' + scope,
        ...['data', 'view', 'lock'].map((k) => 'im:v4:' + k + ':' + scope + ':' + revision),
        ticket,
        record,
        JSON.stringify(batch),
        Date.now() + 90000
    )
}

// Only the exact approved facts are sent to Vector. Omit the surrounding sentence, chat id and proof ids.
function archiveFact(secret: string, base: string, row: Observation) {
    const { kind, subject, label, value, at, aliases, cause, when, time, vectorId, group, modelRank } = row
    // Retain the number of independent statements at consolidation, never their ids or contents.
    const supportAtIndex = row.history?.support ?? row.supportAtIndex ?? (row.proofs.length || undefined)
    const fact = {
        kind,
        subject,
        label,
        value,
        at,
        aliases,
        cause,
        when,
        time,
        vectorId,
        group,
        modelRank,
        supportAtIndex,
        history: row.history
    }
    return JSON.stringify([fact, authenticateRecord(secret, base + ':archive', fact)])
}
function unpackArchive(secret: string, base: string, items: unknown[], now: number): Observation[] {
    const candidates: Observation[] = []
    for (const raw of items.slice(0, maxRows)) {
        try {
            if (typeof raw !== 'string' || raw.length > 2050) continue
            const [fact, tag] = JSON.parse(raw)
            if (!digestPattern.test(fact.vectorId) || tag !== authenticateRecord(secret, base + ':archive', fact) || fact.at > now) continue
            candidates.push(indexObservation({ ...fact, until: now + 5000, proofs: [] }))
        } catch {
            /* never trust malformed search results */
        }
    }
    return candidates
}

export function openPreview(secret: string, base: string, pairs: unknown, now: number, hot: Observation[], limit = 48): Observation[] {
    if (!Array.isArray(pairs)) return []
    const seen = new Set(hot.map((o) => o.vectorId))
    const occupied = new Set(hot.map(slot))
    const current: Observation[] = []
    for (let i = 0; i < Math.min(pairs.length, limit * 2) && current.length + hot.length < limit; i += 2) {
        const pair = [pairs[i], pairs[i + 1]]
        try {
            if (typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !pair[0].startsWith('v') || !pair[1].startsWith('e')) continue
            const entry = parseEntry(secret, base, pair[1].slice(1))
            if (seen.has(entry.id)) continue
            const [o] = unpackArchive(secret, base, [pair[0].slice(1)], now)
            if (!o || o.vectorId !== entry.id || topic(secret, base, o) !== entry.slot || occupied.has(slot(o))) continue
            occupied.add(slot(o))
            current.push(o)
            seen.add(entry.id)
        } catch {
            /* ignore corrupt or obsolete materialized records */
        }
    }
    return current
}

export function cacheRows(secret: string, base: string, rows: Observation[]) {
    return rows.slice(0, 12).map((row) => [topic(secret, base, row), row.vectorId, archiveFact(secret, base, row)])
}

export async function resolveArchive(
    store: Store,
    secret: string,
    base: string,
    items: unknown[],
    now: number,
    prior: Observation[] = []
): Promise<Observation[]> {
    // Revalidate the complete evidence set after each remote round trip, including the seeds.
    const candidates = Array.from(
        new Map(
            [
                ...unpackArchive(secret, base, items.slice(0, 12), now),
                ...prior.filter((r) => r.vectorId && r.until > now && r.at <= now)
            ].map((r) => [r.vectorId, r])
        ).values()
    ).slice(0, 128)
    const entries = await directory(
        store,
        secret,
        base,
        candidates.map((row) => topic(secret, base, row))
    )
    return candidates.filter((row) => entries.some((e) => e.id === row.vectorId && e.slot === topic(secret, base, row)))
}

export function sparseTerms(secret: string, base: string, words: string[]) {
    const counts = new Map<number, number>()
    for (const word of words) {
        const i =
            createHmac('sha256', secret)
                .update(base + '/' + word)
                .digest()
                .readUInt32BE() & 0x7fffffff
        counts.set(i, (counts.get(i) || 0) + 1)
    }
    const indices = Array.from(counts.keys()).sort((a, b) => a - b)
    return { indices, values: indices.map((i) => counts.get(i)!) }
}
