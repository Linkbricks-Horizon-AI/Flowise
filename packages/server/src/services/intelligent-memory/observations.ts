import { Queue } from 'bullmq'
import { createHmac } from 'crypto'
import { mac, matches } from './adaptive'
import { safeField } from './factPolicy'
import { bankKey, openFacts, openPreview, readBankLua, readPreviewLua } from './knowledge'
import { sealModel } from './models'

const name = 'memory-observations-v1'
const prefix = 'vora-memory-production'
type Store = (...args: (string | number)[]) => Promise<any>
type Policy = { secret: string; revision: number; flow: { id: string }; store: Store }
const skip = { status: 'skip' }
let queue: Queue | undefined

export function observationTicket(secret: string, key: string, scope: string, revision: number, now: number) {
    // Coalesce bursts from the same bank. The worker claims the latest state after the burst.
    const until = Math.ceil(now / 5000) * 5000 + 90000
    const grant = mac(secret, ['observe-v1', scope, revision, until])
    const signature = createHmac('sha256', key).update([name, prefix, 'observe', scope, revision, until, grant].join('\n')).digest('hex')
    return { op: 'observe', scope, revision, until, grant, signature }
}
// One consumer, 10 jobs/minute, short-lived grants. Reserve before add so a
// burst across web replicas cannot bury newer work under expired grants.
// Reservations expire even if the producer dies between admission and add.
const admit = `
local now=tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000)
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now-15000)
if redis.call('ZCARD',KEYS[1])>=8 or redis.call('ZSCORE',KEYS[1],ARGV[2]) then return 0 end
local depth=redis.call('ZCARD',KEYS[2])+redis.call('LLEN',KEYS[3])+redis.call('LLEN',KEYS[4])+redis.call('LLEN',KEYS[5])+redis.call('ZCARD',KEYS[6])
if depth>=3 then return 0 end
for i=1,2 do redis.call('ZADD',KEYS[i],now,ARGV[2]) redis.call('EXPIRE',KEYS[i],61) end
return 1`

export async function queueObservation(parent: Queue, secret: string, key: string, scope: string, revision: number) {
    if (!queue) {
        queue = new Queue(name, { prefix, connection: parent.opts.connection })
        queue.on('error', () => undefined)
    }
    const client = await queue.client
    const now = Date.now()
    const t = observationTicket(secret, key, scope, revision, now)
    const keys = ['admission', 'reservations', 'wait', 'active', 'paused', 'delayed'].map(queue.toKey)
    if ((await client.eval(admit, keys.length, ...keys, now, t.signature)) !== 1) return
    try {
        if (Date.now() > now + 10000) return
        await queue.add('observe-v1', t, {
            jobId: t.signature,
            lifo: true,
            delay: Math.max(0, t.until - 88000 - Date.now()),
            attempts: 1,
            removeOnComplete: true,
            removeOnFail: true
        })
    } finally {
        await client.zrem(keys[1], t.signature)
    }
}

const snapshot =
    readBankLua +
    readPreviewLua +
    `
local base=KEYS[1]
if redis.call('HEXISTS',base..':preview','model:v1')==1 or redis.call('HLEN',base..':directory')<2 then return {} end
local hot=readBank(base,48)
local cold=preview(base,hot,48)
return {redis.call('GET',base..':version') or '',hot,cold[2]}`
const budget = `
local previous=redis.call('GET',KEYS[3]) or ''
if tonumber(previous:match('^(%d+)/') or '0')>=tonumber(ARGV[3]) then return 0 end
if redis.call('GET',KEYS[4]..':version')~=ARGV[2] or redis.call('HEXISTS',KEYS[4]..':preview','model:v1')==1 then return 0 end
if tonumber(redis.call('GET',KEYS[1]) or '0')>=500 or tonumber(redis.call('GET',KEYS[2]) or '0')>=20 then return 0 end
for i=1,2 do if redis.call('INCR',KEYS[i])==1 then redis.call('EXPIRE',KEYS[i],86400) end end
redis.call('SET',KEYS[3],ARGV[1],'PX',25000)
return 1`
const publish = `
if redis.call('GET',KEYS[2])~=ARGV[1] or redis.call('GET',KEYS[1]..':version')~=ARGV[2] then return 0 end
if redis.call('HLEN',KEYS[1]..':directory')<2 then return 0 end
redis.call('HSET',KEYS[1]..':preview','model:v1',ARGV[3])
redis.call('DEL',KEYS[2])
return 1`

// Both claim and publish run under the current MAIN policy. The independent grant
// is minted only by the server after a successful index commit, never by the worker.
export async function observationTask(p: Policy, b: any, commit: boolean) {
    const { scope, revision, until, grant } = b
    const now = Date.now()
    if (
        typeof scope !== 'string' ||
        !/^[a-f0-9]{64}$/.test(scope) ||
        revision !== p.revision ||
        !Number.isSafeInteger(until) ||
        until <= now ||
        until > now + 120000 ||
        !matches(grant, mac(p.secret, ['observe-v1', scope, revision, until]))
    )
        return skip
    const base = bankKey(scope, revision)
    const [version, blobs, pairs] = await p.store('EVAL', snapshot, 1, base)
    if (!version) return skip
    const recent = openFacts(blobs, p.secret, base).filter((r) => r.until > now)
    const rows = [...recent, ...openPreview(p.secret, base, pairs, now, recent, 48)]
        .filter(
            (r) => r.at <= now && r.vectorId && [r.value, r.subject, r.label, r.when, r.cause].every((v) => v === undefined || safeField(v))
        )
        .sort((a, b) => b.at - a.at || a.vectorId!.localeCompare(b.vectorId!))
        .slice(0, 24)
    if (rows.length < 2) return skip
    const leaseUntil = commit ? b.leaseUntil : Math.min(until, now + 20000)
    if (!Number.isSafeInteger(leaseUntil) || leaseUntil <= now || leaseUntil > until) return skip
    const generation = mac(p.secret, ['review-v1', grant, leaseUntil, version, rows.map((r) => r.vectorId)])
    const lease = base + ':review'
    // A newer grant may supersede a failed one without waiting for its TTL.
    // Only the current holder can publish, including after an out-of-order retry.
    const holder = until + '/' + generation
    if (commit) {
        if (!matches(b.generation, generation)) return skip
        const page = sealModel(p.secret, base, rows, b)
        if (!page || Date.now() >= leaseUntil) return skip
        const ok = await p.store('EVAL', publish, 2, base, lease, holder, version, page)
        return ok === 1 ? { status: 'committed' } : skip
    }
    const limit = 'im:v4:observations:' + p.flow.id
    if ((await p.store('EVAL', budget, 4, limit, limit + ':' + scope, lease, base, holder, version, until)) !== 1) return skip
    return {
        status: 'ready',
        generation,
        leaseUntil,
        items: rows.map(({ kind, subject, label, value, cause, when, history, supportAtIndex, proofs }) => ({
            kind,
            subject,
            label,
            value,
            cause,
            when,
            support: Math.max(1, Math.min(8, history?.support ?? supportAtIndex ?? proofs.length)),
            changed: !!history?.revisedAt
        }))
    }
}
