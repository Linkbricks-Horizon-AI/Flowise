import { factInput, grounded, type Fact } from './factPolicy'
import {
    bankKey,
    openFacts,
    readBankLua,
    drainRetired,
    memberKey,
    personalEdit,
    updateBank,
    type VectorChange,
    vectorTask,
    authenticateRecord,
    revisionMember
} from './knowledge'
import { Queue } from 'bullmq'
import { observationTask, queueObservation } from './observations'
import { createHmac, randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import { readIntelligentMemory } from 'flowise-components'
import type { DataSource, EntityManager } from 'typeorm'
import { ChatFlow } from '../../database/entities/ChatFlow'
import { Credential } from '../../database/entities/Credential'
import { decryptCredentialData } from '../../utils'
import logger from '../../utils/logger'
import { mac, matches, mergeEvidence, reviewSentence, type Source, type Evidence } from './adaptive'
import { memoryBinding, memorySecret } from './index'

const prefix = 'vora-memory-production'
const queueName = 'memory-learning-v1'
const skip = { status: 'skip' }
const hex = /^[0-9a-f]{64}$/
const uuid = /^[0-9a-f-]{36}$/i
const ackPattern = /^v4\.([0-9a-f]{64})\.(\d{1,15})\.([01])\.([0-9a-f]{64})$/
let queue: Queue | undefined
let vectorQueue: Queue | undefined
const indexQueue = 'memory-vectors-v1'
export function vectorSignature(key: string, op: VectorChange) {
    return sign(key, [indexQueue, prefix, op.op, op.scope, op.revision, op.id, op.until])
}
async function dispatchVectors(queue: Queue, key: string, changes: VectorChange[]) {
    if (!changes.length) return
    if (!vectorQueue) {
        vectorQueue = new Queue(indexQueue, { prefix, connection: queue.opts.connection })
        vectorQueue.on('error', () => logger.warn('[AdaptiveMemory] index queue unavailable'))
    }
    await vectorQueue.addBulk(
        changes.map((change) => {
            const signature = vectorSignature(key, change)
            return {
                name: 'vector-v1',
                data: { ...change, signature },
                opts: {
                    jobId: signature,
                    attempts: change.op === 'remove' ? 12 : 4,
                    backoff: { type: 'exponential', delay: 4000 },
                    removeOnComplete: true,
                    removeOnFail: { age: 86400, count: 200 }
                }
            }
        })
    )
}

function jobs() {
    if (!queue) {
        const url = new URL(process.env.REDIS_URL || '')
        if (!['redis:', 'rediss:'].includes(url.protocol)) throw Error('queue')
        queue = new Queue(queueName, {
            prefix,
            connection: {
                host: url.hostname,
                port: Number(url.port || 6379),
                username: decodeURIComponent(url.username) || undefined,
                password: decodeURIComponent(url.password) || undefined,
                db: Number(url.pathname.slice(1) || 0),
                tls: url.protocol === 'rediss:' ? {} : undefined,
                maxRetriesPerRequest: 1,
                connectTimeout: 2000
            }
        })
        queue.on('error', () => logger.warn('[AdaptiveMemory] queue unavailable'))
    }
    return queue
}
export function sign(key: string, fields: (string | number)[]) {
    return createHmac('sha256', key).update(fields.join('\n')).digest('hex')
}
type Store = (...command: (string | number)[]) => Promise<any>
type Policy = {
    publish?: (change: VectorChange) => void
    flow: ChatFlow
    revision: number
    styleRevision: number
    stage3: boolean
    quickRecallLimit?: number
    binding: string
    origin: string
    store: Store
    secret: string
}
type Task = {
    member?: string
    registry?: string
    outbox?: string
    mode?: 'facts'
    scope: string
    revision: number
    session: string
    position: number
    tag: string
    source: Source
    expiresAt: number
}
type Profile = { version: string; clearedAt: number; candidates: Evidence[] }
type Lease = { lease: string; ref: string; generation: string; version?: string }
const jobKey = (ref: string) => 'im:v4:job:' + ref
const dataKey = (job: Task) => 'im:v4:data:' + job.scope + ':' + job.revision
const viewKey = (job: Task) => 'im:v4:view:' + job.scope + ':' + job.revision
const lockKey = (job: Task) => 'im:v4:lock:' + job.scope + ':' + job.revision

async function current(db: EntityManager, lock: boolean, cleanupOnly = false): Promise<Policy | undefined> {
    const id = process.env.VORA_MEMORY_MAIN_FLOW_ID
    const secret = memorySecret()
    if (!id || !secret) return
    const flow = await db
        .getRepository(ChatFlow)
        .findOne({ where: { id }, ...(lock ? { lock: { mode: 'pessimistic_read' as const } } : {}) })
    const c = readIntelligentMemory(flow?.apiConfig)
    if (!flow?.workspaceId || (!cleanupOnly && (!c?.stage4 || c.observe || /smart/i.test(flow.name)))) return
    const target = memoryBinding(flow.flowData)
    if (!target || (!cleanupOnly && c?.binding !== target.binding) || !/^https:\/\/[a-z0-9-]+\.upstash\.io$/i.test(target.origin)) return
    const credentialId = JSON.parse(flow.flowData).nodes.find((n: any) => n.id === target.nodeId)?.data?.credential
    if (!credentialId) return
    const credential = await db
        .getRepository(Credential)
        .findOneBy({ id: credentialId, workspaceId: flow.workspaceId, credentialName: 'upstashRedisMemoryApi' })
    if (!credential) return
    const token = (await decryptCredentialData(credential.encryptedData)).upstashRestToken
    if (typeof token !== 'string' || !token) return
    const store: Store = async (...command) => {
        const res = await fetch(target.origin, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            redirect: 'error',
            body: JSON.stringify(command),
            signal: AbortSignal.timeout(1600)
        })
        if (!res.ok) throw Error('memory')
        const parsed: any = await res.json()
        if (parsed.error) throw Error('memory')
        return parsed.result
    }
    return {
        flow,
        secret,
        revision: c?.revision ?? 0,
        quickRecallLimit: c?.quickRecallLimit,
        styleRevision: c?.styleRevision ?? c?.revision ?? 0,
        stage3: !!c?.stage3,
        origin: target.origin,
        binding: target.binding,
        store
    }
}
function sourceContent(raw: unknown) {
    if (typeof raw !== 'string' || raw.length > 4096) return
    const m = JSON.parse(raw)
    if (m?.type === 'human' && typeof m.data?.content === 'string') return m.data.content as string
}
const sourceScript = `
local n=redis.call('LLEN',KEYS[1])
local ttl=redis.call('PTTL',KEYS[1])
if n<2 or ttl==-2 then return {} end
if ttl==-1 then ttl=2592000000 end
local out={n,math.min(ttl,2592000000)}
for i=1,math.min(n-1,9),2 do
 local row=redis.call('LINDEX',KEYS[1],i)
 if row and #row<4096 then table.insert(out,row) else table.insert(out,'') end
end
return out`
const clearScript = `
local old=redis.call('GET',KEYS[1])
if old and tonumber(cjson.decode(old).clearedAt or 0)>=tonumber(ARGV[1]) then return 0 end
redis.call('SET',KEYS[1],ARGV[2],'EX',1800)
redis.call('DEL',KEYS[2],KEYS[3])
return 1`
export async function complete(
    p: Policy,
    b: any,
    enqueue: (ref: string, expiresAt: number) => Promise<void>,
    locked: (commit: () => Promise<boolean>) => Promise<boolean> = (commit) => commit()
) {
    const { flow, secret, revision, origin, binding, store } = p
    if (
        b?.flow !== flow.id ||
        typeof b.session !== 'string' ||
        !uuid.test(b.session) ||
        typeof b.proof !== 'string' ||
        !/^\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(b.proof)
    )
        return skip
    const ack = ackPattern.exec(b.ack)
    if (
        !ack ||
        ack[2] !== String(revision) ||
        ack[3] !== String(+p.stage3) ||
        !matches(ack[4], mac(secret, ['ack-v4', b.proof, ...ack.slice(1, 4)]))
    )
        return skip
    const [time, owner, tag] = b.proof.split('.')
    const scope = mac(secret, ['scope-v1', owner, flow.workspaceId, flow.id, binding, p.styleRevision])
    const now = Date.now()
    if (!matches(ack[1], scope) || Number(time) > now + 30000 || now - Number(time) > 600000) return skip
    const [n, ttl, ...rows] = await store('EVAL', sourceScript, 1, b.session)
    if (!n || !ttl || ttl < 15000) return skip
    for (const [index, raw] of rows.entries()) {
        if (!raw) continue
        const text = sourceContent(raw)
        if (
            !text ||
            /@vmemory/i.test(text.normalize('NFKC')) ||
            !matches(tag, mac(secret, ['request-v1', time, owner, flow.id, b.session, origin, text]))
        )
            continue
        const position = n - 1 - 2 * index
        const fingerprint = mac(secret, [
            'content-v4',
            scope,
            text
                .normalize('NFC')
                .replace(/[\s.!。]/g, '')
                .toLowerCase()
        ])
        const session = mac(secret, ['session-v4', scope, b.session])
        const ref = mac(secret, ['event-v4', scope, revision, session, position, fingerprint])
        const source = { event: ref, session, at: Number(time), expiresAt: now + ttl - 5000, fingerprint }
        const expiresAt = Math.min(now + 600000, source.expiresAt)
        const registry = 'im:v4:registry:' + mac(secret, ['eraser-v1', owner, flow.workspaceId, flow.id, binding])
        const task: Task = {
            registry,
            member: memberKey(secret, owner),
            outbox: outboxKey(secret, flow.id),
            scope,
            revision,
            session: b.session,
            position,
            tag: mac(secret, [ref, raw]),
            source,
            expiresAt
        }
        if (
            /^(?:내 )?(?:답변|응답) (?:스타일|선호|선호도)(?:를|를 모두)? (?:잊어줘|지워줘|초기화해줘)$|^forget my response style$/i.test(
                text.trim().replace(/[.!。]$/, '')
            )
        ) {
            await store(
                'EVAL',
                clearScript,
                3,
                dataKey(task),
                viewKey(task),
                lockKey(task),
                time,
                JSON.stringify({ version: ref, clearedAt: Number(time), candidates: [] })
            )
            return { status: 'cleared' }
        }
        const edit = personalEdit(text)
        if (edit) {
            const ok = await locked(async () => {
                if (edit.forget === '*') {
                    const prior = await store('ZRANGEBYSCORE', registry, Date.now(), '+inf')
                    const member = task.member!
                    const durable = await store('ZRANGE', member, 0, -1)
                    for (const item of durable) {
                        const [s, r] = JSON.parse(item)
                        if (!hex.test(s) || !Number.isSafeInteger(r) || r <= 0 || item !== revisionMember(secret, member, s, r))
                            return false
                        const entry = revisionMember(secret, registry, s, r)
                        if (!prior.includes(entry)) prior.push(entry)
                    }
                    for (const rawVersion of prior) {
                        const [oldScope, oldRevision] = JSON.parse(rawVersion)
                        if (
                            !hex.test(oldScope) ||
                            !Number.isSafeInteger(oldRevision) ||
                            rawVersion !== revisionMember(secret, registry, oldScope, oldRevision)
                        )
                            return false
                        if (oldScope === scope && oldRevision === revision) continue
                        if (
                            !(await updateBank(
                                store,
                                secret,
                                { ...task, scope: oldScope, revision: oldRevision },
                                raw,
                                edit,
                                undefined,
                                p.publish
                            ))
                        )
                            return false
                    }
                }
                return updateBank(store, secret, task, raw, edit, undefined, p.publish)
            })
            return ok ? { status: edit.forget ? 'forgotten' : 'retained' } : skip
        }
        if (!reviewSentence(text)) {
            if (!factInput(text)) return skip
            task.mode = 'facts'
        }
        const pointer = JSON.stringify({ task, signature: mac(secret, [ref, task]) })
        if (!(await store('SET', jobKey(ref), pointer, 'NX', 'PXAT', expiresAt))) return { status: 'duplicate' }
        try {
            await enqueue(ref, expiresAt)
        } catch (e) {
            await store('DEL', jobKey(ref))
            throw e
        }
        return { status: 'queued' }
    }
    return skip
}

async function load(p: Policy, ref: string) {
    if (typeof ref !== 'string' || !hex.test(ref)) return
    const raw = await p.store('GET', jobKey(ref))
    if (!raw) return
    const { task, signature } = JSON.parse(raw)
    if (
        !matches(signature, mac(p.secret, [ref, task])) ||
        task.revision !== p.revision ||
        task.expiresAt <= Date.now() ||
        task.source.event !== ref
    )
        return
    return task as Task
}

const claimScript = `
local text=redis.call('LINDEX',KEYS[1],-tonumber(ARGV[1]))
if not text or #text>4096 then return {} end
local state=redis.call('GET',KEYS[2]) or ''
if redis.call('EXISTS',KEYS[3])==1 then return {'busy'} end
if tonumber(redis.call('GET',KEYS[4]) or '0')>=500 or tonumber(redis.call('GET',KEYS[5]) or '0')>=20 then return {} end
for i=4,5 do if redis.call('INCR',KEYS[i])==1 then redis.call('EXPIRE',KEYS[i],86400) end end
redis.call('SET',KEYS[3],ARGV[2],'PX',25000)
return {text,state}`
export async function claimTask(p: Policy, b: any, key: string) {
    if (b?.v !== 1 || !matches(b.signature, sign(key, [queueName, prefix, 'learn-v1', b.ref, b.expiresAt]))) return skip
    const t = await load(p, b.ref)
    if (!t || t.expiresAt !== b.expiresAt) return skip
    const lease = randomUUID()
    const generation = mac(p.secret, ['lease', b.ref, lease, t.revision])
    const leaseUntil = Math.min(t.expiresAt, Date.now() + 25000)
    const budget = 'im:v4:budget:' + p.flow.id
    const [raw, state] = await p.store(
        'EVAL',
        claimScript,
        5,
        t.session,
        dataKey(t),
        lockKey(t),
        budget,
        budget + ':' + t.scope,
        t.position,
        JSON.stringify({ lease, ref: b.ref, generation })
    )
    if (raw === 'busy') return { status: 'busy' }
    if (!raw || !matches(t.tag, mac(p.secret, [b.ref, raw]))) return skip
    const text = t.mode === 'facts' ? factInput(sourceContent(raw)) : reviewSentence(sourceContent(raw))
    const profile: Profile = state ? JSON.parse(state) : { version: '', clearedAt: 0, candidates: [] }
    if (!text || profile.clearedAt >= t.source.at) return skip
    return {
        status: 'ready',
        ref: b.ref,
        lease,
        generation,
        leaseUntil,
        policy: {
            enabled: true,
            stage4: true,
            observeOnly: false,
            verifiedPrivate: true,
            scope: 'MAIN_NORMAL',
            budgetAllowed: true,
            privacyReviewed: true
        },
        ...(t.mode && { mode: t.mode }),
        turns: [{ ...t.source, text }],
        candidates: t.mode ? [] : profile.candidates
    }
}

const commitScript = `
if redis.call('GET',KEYS[1])~=ARGV[1] or not redis.call('GET',KEYS[2]) or (redis.call('GET',KEYS[3]) or '')~=ARGV[2] then return 0 end
if redis.call('LINDEX',KEYS[5],-tonumber(ARGV[6]))~=ARGV[7] then return 0 end
if ARGV[3]~='' then
 redis.call('SET',KEYS[3],ARGV[3],'PXAT',ARGV[5])
 if ARGV[4]=='' then redis.call('DEL',KEYS[4]) else redis.call('SET',KEYS[4],ARGV[4],'PXAT',ARGV[5]) end
end
redis.call('DEL',KEYS[1],KEYS[2])
return 1`
export async function commitTask(p: Policy, b: any) {
    if (
        !b ||
        typeof b.lease !== 'string' ||
        !uuid.test(b.lease) ||
        !matches(b.generation, mac(p.secret, ['lease', b.ref, b.lease, p.revision]))
    )
        return skip
    const t = await load(p, b.ref)
    if (!t) return skip
    const [old, raw] = await p.store(
        'EVAL',
        "return {redis.call('GET',KEYS[1]) or '',redis.call('LINDEX',KEYS[2],-tonumber(ARGV[1])) or ''}",
        2,
        dataKey(t),
        t.session,
        t.position
    )
    if (!raw || !matches(t.tag, mac(p.secret, [b.ref, raw]))) return skip
    const profile: Profile = old ? JSON.parse(old) : { version: '', clearedAt: 0, candidates: [] }
    if (profile.clearedAt >= t.source.at || Date.now() >= t.expiresAt) return skip
    if (t.mode === 'facts') {
        const input = factInput(sourceContent(raw))
        if (!input || !Array.isArray(b.facts) || b.facts.length > 5 || !b.facts.every((r: Fact) => grounded(input, r))) return skip
        const lease = JSON.stringify({ lease: b.lease, ref: b.ref, generation: b.generation })
        if (!b.facts.length) {
            // A rejected statement must not rewrite or extend a user's active memory.
            await p.store(
                'EVAL',
                "if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('DEL',KEYS[1],KEYS[2]) end return 0",
                2,
                lockKey(t),
                jobKey(b.ref),
                lease
            )
            return skip
        }
        const written = await updateBank(
            p.store,
            p.secret,
            t,
            raw,
            { facts: b.facts },
            { lock: lockKey(t), ref: jobKey(b.ref), lease },
            p.publish
        )
        return written ? { status: 'committed' } : skip
    }
    const { view, candidates, expiresAt } = mergeEvidence(profile.candidates, b.changes, t.source, Date.now())
    const state = JSON.stringify({ version: b.ref, clearedAt: profile.clearedAt, candidates })
    const signed = JSON.stringify({ items: view, sig: mac(p.secret, [viewKey(t), view]) })
    const lease: Lease = { lease: b.lease, ref: b.ref, generation: b.generation }
    const ok = await p.store(
        'EVAL',
        commitScript,
        5,
        lockKey(t),
        jobKey(b.ref),
        dataKey(t),
        viewKey(t),
        t.session,
        JSON.stringify(lease),
        old,
        b.changes.length ? state : '',
        view.length ? signed : '',
        expiresAt,
        t.position,
        raw
    )
    return ok ? { status: 'committed' } : skip
}

const outboxKey = (secret: string, flow: string) => 'im:v4:purge:' + mac(secret, ['deletions', flow])
// Only the authenticated worker can drain receipts. Never return any source content here.
export async function purgeTask(p: Pick<Policy, 'flow' | 'secret' | 'store'>, key: string, ack?: unknown) {
    const outbox = outboxKey(p.secret, p.flow.id)
    if (ack !== undefined) {
        if (typeof ack !== 'string' || ack.length > 640) return skip
        const [op, tag] = JSON.parse(ack)
        if (op?.op !== 'remove' || !matches(tag, authenticateRecord(p.secret, outbox, op))) return skip
        await p.store('ZREM', outbox, ack)
        return { status: 'committed' }
    }
    try {
        await drainRetired(p.store, p.secret, outbox)
    } catch {
        logger.warn('[AdaptiveMemory] membership cleanup retry')
    }
    const rows: string[] = await p.store(
        'EVAL',
        `
 local page=redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,16)
 for _,v in ipairs(page) do redis.call('ZADD',KEYS[1],tonumber(ARGV[1])+90000,v) end
 return page`,
        1,
        outbox,
        Date.now()
    )
    return {
        status: 'purge',
        jobs: rows.flatMap((receipt: string) => {
            try {
                const [op, tag] = JSON.parse(receipt)
                if (
                    op?.op === 'remove' &&
                    Number.isSafeInteger(op.revision) &&
                    op.revision > 0 &&
                    matches(tag, authenticateRecord(p.secret, outbox, op))
                )
                    return [{ receipt, data: { ...op, signature: vectorSignature(key, op) } }]
            } catch {
                /* A malformed item must not block other users' removals. */
            }
            logger.warn('[AdaptiveMemory] invalid cleanup receipt')
            return []
        })
    }
}
// No free-text memory leaves the broker. Only matches for the authenticated member and live revision count.
const normalize = (text: string) =>
    text
        .normalize('NFC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M}]+/gu, '')
async function suggestionSignals(
    policy: Pick<Policy, 'flow' | 'binding' | 'styleRevision' | 'revision' | 'secret' | 'store'>,
    owner: string,
    topic: string,
    now = Date.now()
) {
    if (!/^[0-9a-f]{64}$/.test(owner) || !/^[\p{L}\p{M}\p{N} ’'・.-]{2,36}$/u.test(topic) || !policy.flow.workspaceId) return []
    const { flow, secret, binding, revision, styleRevision } = policy
    const scope = mac(secret, ['scope-v1', owner, flow.workspaceId, flow.id, binding, styleRevision])
    const registry = 'im:v4:registry:' + mac(secret, ['eraser-v1', owner, flow.workspaceId, flow.id, binding])
    const base = bankKey(scope, revision)
    const rows = await policy.store(
        'EVAL',
        readBankLua +
            `local expiry=redis.call('ZSCORE',KEYS[2],ARGV[1])
             if not expiry or tonumber(expiry)<=tonumber(ARGV[2]) then return {} end
             return readBank(KEYS[1])`,
        2,
        base,
        registry,
        revisionMember(secret, registry, scope, revision),
        now
    )
    const needle = normalize(topic)
    if (needle.length < 2) return []
    const kinds = new Set<string>()
    for (const row of openFacts(rows, secret, base)) {
        if (row.subject !== 'self' || !['project', 'preference', 'goal', 'routine', 'decision'].includes(row.kind)) continue
        if (!(row.at <= now && row.until > now && row.proofs?.some((p) => p.until > now))) continue
        if (
            [row.label, row.value, ...(row.aliases ?? [])].some((v) => {
                const term = normalize(v)
                return term.length >= 2 && (term.includes(needle) || needle.includes(term))
            })
        )
            kinds.add(row.kind)
    }
    return [...kinds]
}

export async function memoryBroker(db: DataSource, req: Request, res: Response) {
    const action = req.params.action
    const secret = memorySecret()
    if (
        !secret ||
        !process.env.VORA_MEMORY_MAIN_FLOW_ID ||
        !['claim', 'commit', 'complete', 'suggestion'].includes(action) ||
        !Buffer.isBuffer(req.body)
    )
        return res.sendStatus(404)
    try {
        const key = mac(secret, ['worker-v4', process.env.VORA_MEMORY_MAIN_FLOW_ID])
        const stamp = req.get('x-memory-time') || ''
        const nonce = req.get('x-memory-nonce') || ''
        const body = req.body.toString('utf8')
        const path = '/internal/vora-memory/v1/' + action
        if (
            req.originalUrl !== path ||
            !uuid.test(nonce) ||
            !/^\d{13}$/.test(stamp) ||
            Math.abs(Date.now() - Number(stamp)) > 30000 ||
            !matches(
                req.get('x-memory-signature'),
                sign(action === 'complete' || action === 'suggestion' ? secret : key, ['POST', path, stamp, nonce, body])
            )
        )
            return res.sendStatus(401)
        const data = JSON.parse(body)
        const queue = jobs()
        const client = await queue.client
        if (!(await client.set(prefix + ':nonce:' + nonce, '1', 'EX', 65, 'NX'))) return res.sendStatus(409)
        // Separate service signature and nonce. Worker keys cannot authorize memory lookup.
        if (action === 'suggestion') {
            if (typeof data?.owner !== 'string' || !hex.test(data.owner) || typeof data.topic !== 'string' || data.topic.length > 96)
                return res.sendStatus(400)
            const active = await current(db.manager, false)
            const signals = active ? await suggestionSignals(active, data.owner, data.topic) : []
            return res.set('Cache-Control', 'no-store').json({ signals })
        }
        let result
        const changes: VectorChange[] = []
        const publish = (op: VectorChange) => {
            changes.push(op)
        }
        if (action !== 'complete' && data?.op === 'purge') {
            const active = await current(db.manager, false, true)
            if (!active || (action === 'commit' && typeof data.receipt !== 'string')) return res.json(skip)
            return res.set('Cache-Control', 'no-store').json(await purgeTask(active, key, action === 'commit' ? data.receipt : undefined))
        }
        if ((action === 'claim' || action === 'commit') && data?.op === 'observe') {
            const run = async (manager: EntityManager, lock: boolean) => {
                const p = await current(manager, lock)
                return p ? observationTask(p, data, lock) : skip
            }
            const review = action === 'commit' ? await db.transaction((manager) => run(manager, true)) : await run(db.manager, false)
            logger.info('[AdaptiveMemory] observation_' + action + ' ' + review.status)
            return res.set('Cache-Control', 'no-store').json(review)
        }
        if (action !== 'complete' && data?.op === 'index') {
            if (!matches(data.signature, vectorSignature(key, data)) || (action === 'commit' && !Array.isArray(data.neighbors)))
                return res.sendStatus(401)
            const sync = async (manager: EntityManager, lock: boolean) => {
                const p = await current(manager, lock)
                return p ? vectorTask(p.store, p.secret, p.revision, data, lock ? data.neighbors : undefined, p.quickRecallLimit) : skip
            }
            result = action === 'commit' ? await db.transaction((manager) => sync(manager, true)) : await sync(db.manager, false)
            if (action === 'commit' && result.status === 'committed') {
                void queueObservation(queue, secret, key, data.scope, data.revision).catch(() =>
                    logger.warn('[AdaptiveMemory] observation queue unavailable')
                )
            }
            logger.info('[AdaptiveMemory] index_' + action + ' ' + result.status)
            return res.set('Cache-Control', 'no-store').json(result)
        } else if (action === 'commit') {
            result = await db.transaction(async (manager) => {
                const p = await current(manager, true)
                return p ? commitTask({ ...p, publish }, data) : skip
            })
        } else {
            const p = await current(db.manager, false)
            if (!p) result = skip
            else if (action === 'claim') result = await claimTask(p, data, key)
            else {
                // Direct edits require the same live, locked policy check as asynchronous commits.
                const enqueue = async (ref: string, expiresAt: number) => {
                    const counts = await queue.getJobCounts('waiting', 'delayed')
                    if (counts.waiting + counts.delayed >= 200) throw Error('backlog')
                    const signature = sign(key, [queueName, prefix, 'learn-v1', ref, expiresAt])
                    await queue.add(
                        'learn-v1',
                        { v: 1, ref, expiresAt, signature },
                        {
                            jobId: ref,
                            attempts: 3,
                            backoff: { type: 'exponential', delay: 30000 },
                            removeOnComplete: { age: 3600, count: 100 },
                            removeOnFail: { age: 3600, count: 100 }
                        }
                    )
                }
                result = await complete({ ...p, publish }, data, enqueue, async (commit) =>
                    db.transaction(async (manager) => {
                        const active = await current(manager, true)
                        if (
                            !active ||
                            active.revision !== p.revision ||
                            active.binding !== p.binding ||
                            active.styleRevision !== p.styleRevision
                        )
                            return false
                        return commit()
                    })
                )
            }
        }
        // Dispatch only after the database transaction has completed. Never hold a chat stream open.
        if (changes.length) {
            void dispatchVectors(queue, key, changes).catch(() => logger.warn('[AdaptiveMemory] index enqueue failed'))
            // Deletions invalidate pages atomically. Recompute the remaining bank even without a new index job.
            if (changes.every((op) => op.op === 'remove')) {
                const { scope, revision } = changes[0]
                void queueObservation(queue, secret, key, scope, revision).catch(() =>
                    logger.warn('[AdaptiveMemory] observation queue unavailable')
                )
            }
        }
        logger.info('[AdaptiveMemory] ' + action + ' ' + result.status)
        return res.set('Cache-Control', 'no-store').json(result)
    } catch {
        logger.warn('[AdaptiveMemory] ' + action + ' unavailable')
        return res.sendStatus(503)
    }
}
