import { directTopic } from './nativeMemory'
import { readModel } from './models'
import { reflectionIntent, relevant } from './reflection'
import type { Observation } from './knowledge'
import { Queue } from 'bullmq'
import { safeStatement } from './factPolicy'
import { embedding, terms } from './hybrid'
import {
    readPreviewLua,
    cacheVectorLua,
    cacheRows,
    openPreview,
    resolveArchive,
    sparseTerms,
    bankKey,
    openFacts,
    readBankLua,
    recallFacts,
    personalEdit
} from './knowledge'
import { randomBytes, createHmac, timingSafeEqual } from 'crypto'
import { MemoryRuntime, readIntelligentMemory } from 'flowise-components'
import type { IChatFlow, IncomingInput } from '../../Interface'
import { readAdaptive } from './adaptive'
import { memoryBinding, memorySecret } from './index'

const admitted = new WeakMap<object, string>()
export const getMemoryAdmission = (req: object) => admitted.get(req)

const styles: Record<string, string> = {
    concise: 'Prefer concise answers.',
    detailed: 'Prefer detailed explanations.',
    polite: 'Prefer polite language.',
    table: 'Prefer tables for comparisons.'
}

function mac(key: string, fields: unknown[]) {
    return createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex')
}

// The server computes an opaque, policy-specific scope. Never accept an owner, policy or key via overrideConfig.
export function admitMemory(req: { body: IncomingInput; headers?: Record<string, unknown> }, flow: IChatFlow): string | undefined {
    try {
        const proof = req.headers?.['x-vora-memory']
        if (typeof proof !== 'string' || !/^\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(proof)) return
        const c = readIntelligentMemory(flow.apiConfig)
        if (!c || c.observe || !flow.workspaceId || /smart/i.test(flow.name)) return
        const secret = memorySecret()
        const target = memoryBinding(flow.flowData)
        const { question, chatId, overrideConfig } = req.body
        if (
            !secret ||
            target?.binding !== c.binding ||
            !chatId ||
            chatId !== overrideConfig?.sessionId ||
            typeof question !== 'string' ||
            /@vmemory/i.test(question.normalize('NFKC')) ||
            question.length > 2048 ||
            !/^[a-f0-9-]{36}$/i.test(chatId)
        )
            return
        const [time, owner, tag] = proof.split('.')
        if (Math.abs(Date.now() - Number(time)) > 120000) return
        const expected = mac(secret, ['request-v1', time, owner, flow.id, chatId, target.origin, question])
        if (!timingSafeEqual(Buffer.from(expected), Buffer.from(tag))) return
        const scope = mac(secret, ['scope-v1', owner, flow.workspaceId, flow.id, c.binding, c.styleRevision ?? c.revision])
        admitted.set(req, scope)
        if (c.stage4 && flow.id === process.env.VORA_MEMORY_MAIN_FLOW_ID) {
            const fields = [scope, String(c.revision), c.stage3 ? '1' : '0']
            return ['v4', ...fields, mac(secret, ['ack-v4', proof, ...fields])].join('.')
        }
        if (c.stage3) return scope + '.' + mac(secret, ['ack-v1', proof, scope])
    } catch {
        return
    }
}

// One non-blocking lookup, on the actual memory client. A DEL, changed list or expired receipt means a miss.
// The source is indexed from the tail so that LPUSH on later turns does not change its position.
export const READ_STYLE = `
local record=redis.call('GET',KEYS[1])
if not record or #record>512 then return nil end
local r=cjson.decode(record)
if not r.source or type(r.source)~='string' or #r.source~=36 or r.source==ARGV[1] or not string.match(r.source,'^[%x%-]+$') then return nil end
if type(r.signature)~='string' or #r.signature~=64 or not string.match(r.signature,'^%x+$') then return nil end
local receipt=redis.call('GET','im:v1:source:'..r.source)
local source=r.source
if receipt=='retained:'..r.signature then
  source='im:v1:retained:'..r.signature
elseif receipt~=r.signature then
  return nil
end
if type(r.position)~='number' or r.position<1 or r.position>4096 or redis.call('LLEN',source)>8192 then return nil end
local entry=redis.call('LINDEX',source,-r.position)
if not entry or #entry>2048 or redis.sha1hex(entry)~=r.digest then return nil end
return record
`
const READ_RECENT =
    readBankLua +
    readPreviewLua +
    `
local cap=math.max(8,math.min(128,tonumber(ARGV[2]) or 48))
local hot=readBank(KEYS[3],cap)
local archived=preview(KEYS[3],hot,cap)
`
const modelField =
    "if ARGV[3]=='model' then local model=redis.call('HGET',KEYS[3]..':preview','model:v1') if model then return 'm'..model end end return false"
const READ_BOTH =
    READ_RECENT +
    'local function style()\n' +
    READ_STYLE +
    '\nend\nreturn {style() or false,redis.call("GET",KEYS[2]),hot,archived[1],archived[2],(function() ' +
    modelField +
    ' end)()}'
const READ_ADAPTIVE =
    READ_RECENT + 'return {false,redis.call("GET",KEYS[2]),hot,archived[1],archived[2],(function() ' + modelField + ' end)()}'
export function memoryRunOptions(
    flow: IChatFlow,
    sessionId: string,
    question: string,
    memory: any,
    scope: string | undefined,
    metric: MemoryRuntime['metric']
): { intelligentMemory?: MemoryRuntime } {
    try {
        if (!flow.apiConfig?.includes('"intelligentMemory"')) return {}
        const c = readIntelligentMemory(flow.apiConfig)
        if (
            !c ||
            ((!scope || !memorySecret()) && !c.observe) ||
            /smart/i.test(flow.name) ||
            typeof question !== 'string' ||
            /@vmemory/i.test(question.normalize('NFKC')) ||
            question.length > 2048
        )
            return {}
        const target = memoryBinding(flow.flowData)
        if (!target || c.binding !== target.binding || !memory?.redisClient || new URL(memory.upstashBaseURL).origin !== target.origin)
            return {}
        let lookupReady = false
        let lookupFailed = false
        const runtime: MemoryRuntime = {
            config: c,
            sessionId,
            question,
            metric: metric && ((values) => metric({ ...values, lookupReady, lookupFailed }))
        }
        const secret = memorySecret()
        if ((c.stage3 || c.stage4) && !c.observe && scope && secret && /^[a-f0-9]{64}$/.test(scope)) {
            let preference: string | undefined
            runtime.preference = () => preference
            const adaptiveKey = 'im:v4:view:' + scope + ':' + c.revision
            let adaptive: unknown
            const base = bankKey(scope, c.revision)
            let hint: string | undefined
            let validBefore = 0
            let refreshRecent: ((now: number) => void) | undefined
            const goal = c.stage4 ? reflectionIntent(question) : undefined
            if (c.stage4) {
                runtime.adaptive = () => readAdaptive(secret, adaptiveKey, adaptive, question)
                const edit = personalEdit(question)
                runtime.directRecall = !!directTopic(question) || !!goal
                if (
                    edit ||
                    (!runtime.directRecall &&
                        /기억해|잊어줘|지워줘|\b(?:remember that|forget|merke dir|merk dir|bitte merken|recuerda|lembre|retiens)\b|(?<!\p{L})запомни(?!\p{L})|记住|記住|覚えて/iu.test(
                            question
                        ) &&
                        !/[?？]/.test(question))
                ) {
                    runtime.notice = edit?.forget
                        ? '[The verified user has requested erasure from private conversation memory. This request is processed separately after the reply. Acknowledge the request only, without claiming completion, requesting a second confirmation, mentioning another memory system or suggesting commands. Reply in the user’s current language. No tag is required.]'
                        : '[Private memory is enabled. A separate service checks user statements after the answer. Acknowledge naturally in the user’s current language. Never request a special tag or claim storage or deletion has already succeeded.]'
                }
                runtime.personal = () => {
                    if (runtime.notice) return runtime.notice
                    const now = Date.now()
                    if (now >= validBefore) refreshRecent?.(now)
                    return now < validBefore ? hint : undefined
                }
            }
            const script = c.stage4 && c.stage3 ? READ_BOTH : c.stage4 ? READ_ADAPTIVE : READ_STYLE
            const keys = ['im:v1:pref:' + scope]
            if (c.stage4) keys.push(adaptiveKey, base)
            const limit = c.quickRecallLimit ?? 48
            void memory.redisClient
                .eval(script, keys, c.stage4 ? [sessionId, String(limit), ...(goal ? ['model'] : [])] : [sessionId])
                .then((value: any) => {
                    lookupReady = true
                    if (c.stage4 && Array.isArray(value)) {
                        adaptive = value[1]
                        const now = Date.now()
                        const facts = openFacts(value[2], secret, base).filter((row) => row.until > now)
                        // Both tiers were read in the same Redis snapshot. Rank once so a recent
                        // match cannot hide a complementary fact from an earlier conversation.
                        const preview = runtime.notice ? [] : openPreview(secret, base, value[4], now, facts, limit)
                        const available = [...facts, ...preview]
                        const rawModel = goal && typeof value[5] === 'string' && value[5].startsWith('m') ? value[5].slice(1) : undefined
                        if (available.length && !runtime.notice) {
                            hint = recallFacts(
                                available,
                                question,
                                now,
                                rawModel ? readModel(secret, base, rawModel, available, now) : undefined
                            )
                            validBefore = Math.min(...available.map((row) => row.until))
                            // A queue or tool delay can outlive the five-second preview. Drop it
                            // and re-rank the still valid local facts once without another read.
                            if (hint && facts.length && preview.length)
                                refreshRecent = (at) => {
                                    refreshRecent = undefined
                                    const live = facts.filter((row) => row.until > at)
                                    hint = live.length ? recallFacts(live, question, at) : undefined
                                    validBefore = live.length ? Math.min(...live.map((row) => row.until)) : 0
                                }
                        }
                        if (
                            (!hint || (goal && available.length < limit)) &&
                            !runtime.notice &&
                            Number(value[3]) > available.length &&
                            flow.id
                        ) {
                            const started = performance.now()
                            const hadAnswer = !!hint
                            let wake: (() => void) | undefined
                            const first =
                                runtime.directRecall && !hadAnswer
                                    ? new Promise<void>((resolve) => {
                                          wake = resolve
                                      })
                                    : undefined
                            const ready = searchArchive(
                                memory.redisClient,
                                secret,
                                flow.id,
                                scope,
                                c.revision,
                                base,
                                question,
                                limit,
                                goal ? available : [],
                                Number(value[3]),
                                rawModel,
                                (result, rows) => {
                                    const at = Date.now()
                                    if (result) {
                                        hint = result
                                        wake?.()
                                        validBefore = Math.min(at + 3000, ...rows.map((r) => r.until))
                                        refreshRecent = (time) => {
                                            refreshRecent = undefined
                                            const recent = rows.filter((r) => r.proofs.length && r.until > time)
                                            hint = recent.length ? recallFacts(recent, question, time) : undefined
                                            validBefore = recent.length ? Math.min(...recent.map((r) => r.until)) : 0
                                        }
                                    } else if (goal) {
                                        hint = undefined
                                        validBefore = 0
                                        refreshRecent = undefined
                                    }
                                }
                            ).catch(() => {
                                lookupFailed = true
                            })
                            // Expose only the in-flight work, never a fact, to the post-selection fallback.
                            // No ordinary question, empty directory, hot hit or edit waits on this path.
                            if (runtime.directRecall && !hadAnswer) {
                                runtime.archiveLookup = { ready: first ? Promise.race([first, ready]) : ready, deadline: started + 950 }
                                void runtime.archiveLookup.ready.then(() => {
                                    delete runtime.archiveLookup
                                })
                            }
                        }
                        value = value[0]
                    }
                    if (!c.stage3) return
                    const r = typeof value === 'string' ? JSON.parse(value) : value
                    if (!r || typeof r.signature !== 'string' || typeof r.source !== 'string' || r.source === sessionId) return
                    const style = Object.keys(styles).find(
                        (code) => r.signature === mac(secret, ['style-v1', scope, r.time, r.source, code])
                    )
                    if (style) preference = '[Saved writing preference. Current instructions take precedence.] ' + styles[style]
                })
                .catch(() => {
                    lookupFailed = true
                })
        }
        return { intelligentMemory: runtime }
    } catch {
        return {}
    }
}

// Start concurrently on authenticated cache misses. The tool selector never waits for this search.
let archiveQueue: Queue | undefined
let searching = 0
async function searchArchive(
    client: any,
    secret: string,
    flowId: string,
    scope: string,
    revision: number,
    base: string,
    question: string,
    limit: number,
    seeds: Observation[],
    total: number,
    rawModel: string | undefined,
    publish: (hint: string | undefined, rows: Observation[]) => void
) {
    const goal = reflectionIntent(question)
    const topic = directTopic(question)
    // An exact friend lookup can end in 알려줘. Check only the subject here, keeping the signed query and write policy intact.
    const check = topic === 'bestFriend' ? question.replace(/알려\s*줘\s*[?？!.。]?\s*$/u, '') : question
    if (
        searching >= 24 ||
        !process.env.REDIS_URL ||
        !safeStatement(check.replace(/[?？؟¿]/g, ' ')) ||
        (!topic &&
            !goal &&
            !/(?:내|나의|저의|제 |우리|친구|절친|기억|평소|성향|좋아|취미|업무|담당|직업|프로젝트|\b(?:my|me|our)\b)/i.test(question))
    )
        return
    searching++
    try {
        const prefix = 'vora-memory-production'
        const until = Date.now() + 2400
        const key = mac(secret, ['worker-v4', flowId])
        const explorationDeadline = Date.now() + 950
        if (!archiveQueue) {
            const url = new URL(process.env.REDIS_URL)
            if (!['redis:', 'rediss:'].includes(url.protocol)) return
            archiveQueue = new Queue('memory-vectors-v1', {
                prefix,
                connection: {
                    host: url.hostname,
                    port: Number(url.port || 6379),
                    username: decodeURIComponent(url.username) || undefined,
                    password: decodeURIComponent(url.password) || undefined,
                    db: Number(url.pathname.slice(1) || 0),
                    tls: url.protocol === 'rediss:' ? {} : undefined,
                    maxRetriesPerRequest: 1,
                    connectTimeout: 1500
                }
            })
            archiveQueue.on('error', () => undefined)
        }
        const backend = archiveQueue
        const round = async (query: string, focus: string[], deadline: number) => {
            const nonce = randomBytes(32).toString('hex')
            const vector = embedding(query).toString('base64')
            const sparseVector = sparseTerms(secret, base, [...focus, ...terms(query)].slice(0, 37))
            if (!sparseVector.indices.length) return
            const signature = mac(key, [
                'recall-v1',
                prefix,
                scope,
                revision,
                until,
                nonce,
                vector,
                sparseVector.indices,
                sparseVector.values
            ])
            await backend.add(
                'recall-v1',
                { signature, scope, revision, until, nonce, vector, sparseVector },
                {
                    jobId: signature,
                    attempts: 1,
                    removeOnComplete: true,
                    removeOnFail: true
                }
            )
            const queue = await backend.client
            // Only direct recall polls more closely around the first remote round trip.
            const delays = topic ? [160, 160, 150, 130, 100, 80, 100, 380, 540] : [180, 120, 180, 280, 460, 600]
            for (const delay of delays) {
                const remaining = deadline - Date.now()
                if (remaining <= 0) return
                await new Promise((done) => setTimeout(done, Math.min(delay, remaining)))
                if (Date.now() >= deadline) return
                const payload = await queue.get(prefix + ':recall:' + signature)
                if (!payload) continue
                if (payload.length > 34000) return
                const results = JSON.parse(payload)
                if (!Array.isArray(results) || !results.length) return
                return results as unknown[]
            }
            return
        }
        // All probes share the original deadline. A hit is immediately usable;
        // a second query never blocks a prompt already holding enough evidence.
        const focuses: Record<string, string[]> = {
            decisions: ['decision', 'project'],
            work: ['project', 'occupation', 'responsibility'],
            plans: ['goal', 'routine'],
            preferences: ['interest', 'preference'],
            people: ['relationship', 'bestFriend'],
            experiences: ['event', 'decision']
        }
        let focus = topic ? [topic] : goal ? focuses[goal] || [] : []
        let query = question
        let prior = seeds
        for (let i = 0; i < (goal ? 2 : 1); i++) {
            const results = await round(query, focus, i ? explorationDeadline : until)
            if (!results) return
            const store = async (_command: string | number, k: string | number, ...fields: (string | number)[]) =>
                client.eval("return redis.call('HMGET',KEYS[1],unpack(ARGV))", [k], fields)
            const rows = await resolveArchive(store, secret, base, results, Date.now(), prior)
            const now = Date.now()
            if (now >= until) return
            const result = recallFacts(rows, question, now, rawModel ? readModel(secret, base, rawModel, rows, now) : undefined)
            publish(result, rows)
            if (rows.length) {
                if (result)
                    void client
                        .eval(
                            cacheVectorLua +
                                `
                  for _,r in ipairs(cjson.decode(ARGV[1])) do cache(KEYS[1],r[1],r[2],r[3],tonumber(ARGV[2]),tonumber(ARGV[3])) end
                  return 1`,
                            [base],
                            [JSON.stringify(cacheRows(secret, base, rows)), Date.now(), limit]
                        )
                        .catch(() => undefined)
            }
            if (!goal || i || rows.length >= total || rows.length >= limit || Date.now() + 180 >= explorationDeadline) return
            // Expand only via validated references. No raw query or identity goes into BullMQ.
            const page = readModel(secret, base, rawModel, rows, now)
            const anchor =
                page?.pages.find((p) => p.topic === (goal === 'decisions' ? 'work' : goal))?.rows[0] ||
                rows.find(
                    (r) => r.subject === 'self' && relevant(goal, r) && ['project', 'goal', 'organization', 'interest'].includes(r.kind)
                )
            if (!anchor) return
            const missing = (focuses[goal] || []).filter((k) => !rows.some((r) => r.kind === k))
            if (!missing.length && (goal !== 'decisions' || rows.some((r) => r.kind === 'decision' && r.cause))) return
            query = [anchor.value, ...(anchor.aliases || [])].join(' ')
            focus = missing.length ? missing : [anchor.kind]
            prior = rows
        }
    } finally {
        searching--
    }
}
