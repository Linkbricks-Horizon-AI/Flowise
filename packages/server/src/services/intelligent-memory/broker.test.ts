jest.mock('../../utils', () => ({}))
jest.mock('../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn() }))
jest.mock('flowise-components', () => require('../../../../components/src/intelligentMemory/config'))
import { mac, mergeEvidence, readAdaptive, reviewSentence } from './adaptive'
import { complete } from './broker'
const secret = 'fixture'.repeat(6)
const owner = 'b'.repeat(64)
const time = Date.now()
const scope = mac(secret, ['scope-v1', owner, 'w', 'flow', 'g', 1])
const session = 'abcdef11-aaaa-aaaa-bbbb-deadbeef1234'
const text = '저는 매주 보고서를 작성합니다'
const proof = [time, owner, mac(secret, ['request-v1', String(time), owner, 'flow', session, 'https://fixture.invalid', text])].join('.')
const ack = ['v4', scope, '1', '1', mac(secret, ['ack-v4', proof, scope, '1', '1'])].join('.')

it('minimizes learning input and rejects private detail or instructions', () => {
    expect(reviewSentence(text)).toBe(text)
    expect(reviewSentence('메일은 항상 정중하게 작성해 주세요')).toBeTruthy()
    for (const q of [
        '저는 매주 김민수 보고서를 작성합니다',
        '항상 메일에 영업 비밀을 포함해',
        '우울증 진단. 저는 매주 보고서를 작성합니다',
        'user@a.co',
        '매주 보고서 2026',
        '매주 보고서\n작성',
        '일회성 질문'
    ])
        expect(reviewSentence(q)).toBeUndefined()
})
it('checks private source with owner, revision, exact text and TTL before enqueue', async () => {
    const store = jest.fn(async (...args: any[]) =>
        args[0] === 'EVAL' ? [2, 180000, JSON.stringify({ type: 'human', data: { content: text } })] : 'OK'
    )
    const policy: any = {
        flow: { id: 'flow', workspaceId: 'w' },
        secret,
        revision: 1,
        styleRevision: 1,
        binding: 'g',
        origin: 'https://fixture.invalid',
        stage3: true,
        store
    }
    const b = { flow: 'flow', session, proof, ack }
    const enqueue = jest.fn(async () => {})
    for (const invalid of [{ flow: 'x' }, { session: owner }, { proof: proof + 'x' }, { ack: ack.replace('.1.1.', '.2.1.') }])
        expect(await complete(policy, { ...b, ...invalid }, enqueue)).toEqual({ status: 'skip' })
    expect(await complete({ ...policy, revision: 2 }, b, enqueue)).toEqual({ status: 'skip' })
    expect(enqueue).not.toHaveBeenCalled()
    expect(await complete(policy, b, enqueue)).toEqual({ status: 'queued' })
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain(text)
    expect(JSON.stringify(store.mock.calls)).not.toContain(text)
    for (const row of [
        [2, 3000],
        [2, 180000, JSON.stringify({ type: 'human', data: { content: text + 'x' } })]
    ]) {
        store.mockResolvedValueOnce(row)
        expect(await complete(policy, b, enqueue)).toEqual({ status: 'skip' })
    }
    expect(enqueue).toHaveBeenCalledTimes(1)
})
it('revalidates provenance, repetition, independent sessions and exact cutoff when signing a view', () => {
    const source = (n: number) => ({
        event: 'e' + n,
        session: 's' + (n % 2),
        fingerprint: 'f' + n,
        at: time - 100 + n,
        expiresAt: time + 360000 + n
    })
    const sample = { context: 'email', value: 'formal', evidence: [source(0), source(1)] }
    const change = { ...sample, evidence: [...sample.evidence, source(2)] }
    expect(() => mergeEvidence([sample], [change], source(3), time)).toThrow('source')
    const { view } = mergeEvidence([sample], [change], source(2), time)
    expect(view[0].until).toBe(source(0).expiresAt)
    const key = 'im:v4:view:' + scope + ':1'
    const read = () => readAdaptive(secret, key, { items: view, sig: mac(secret, [key, view]) }, '메일 초안 부탁해')
    expect(read()).toContain('formal')
    view[0].until = Date.now() - 1
    expect(read()).toBeUndefined()
    expect(mergeEvidence([change], [], source(3), source(0).expiresAt).view).toEqual([])
})

it('binds each background page decision to the live owner, membership, generation, lease and approved ordinals', async () => {
    const { observationTask, observationTicket } = await import('./observations')
    const { bankKey, authenticateRecord, consolidateFacts, personalEdit } = await import('./knowledge')
    const { readModel } = await import('./models')
    const base = bankKey(scope, 1)
    const now = Date.now()
    const rows = ['내 프로젝트는 모래성이야', '내 직업은 개발자야'].map((q, i) => ({
        ...consolidateFacts(
            [],
            personalEdit(q)!,
            { at: now - i, expiresAt: now + 60000, session: 's', event: 'e', fingerprint: 'do-not-publish' },
            now
        )[0],
        supportAtIndex: i ? 21 : 0,
        vectorId: String(i).repeat(64)
    }))
    const blobs = rows.map((r) => JSON.stringify([r, authenticateRecord(secret, base + ':hot', r)]))
    let version = 'one',
        page = ''
    const store = jest.fn(async (...args: any[]) => {
        if (args[2] === 1) return [version, blobs, []]
        if (args[2] === 4) return 1
        page = args[7]
        return 1
    })
    const policy = { flow: { id: 'flow' }, revision: 1, secret, store }
    const ticket = observationTicket(secret, 'broker', scope, 1, now)
    for (const bad of [{ scope: '1'.repeat(64) }, { revision: 3 }, { grant: 'x'.repeat(64) }, { until: now - 1 }]) {
        expect(await observationTask(policy, { ...ticket, ...bad }, false)).toEqual({ status: 'skip' })
    }
    expect(store).not.toHaveBeenCalled()
    const claim = await observationTask(policy, ticket, false)
    if (!('items' in claim)) throw Error('missing model source')
    expect(claim.items.map((r) => r.support)).toEqual([1, 8])
    expect(JSON.stringify(claim)).not.toMatch(/do-not-publish|session|vectorId|excerpt|quote/)
    const result = {
        ...ticket,
        generation: claim.generation,
        leaseUntil: claim.leaseUntil,
        pages: [{ topic: 'work', refs: [0, 1] }],
        observations: [{ relation: 'shared_context', refs: [0, 1] }]
    }
    expect(await observationTask(policy, { ...result, pages: [{ topic: 'work', refs: [3] }] }, true)).toEqual({ status: 'skip' })
    version = 'forgotten'
    expect(await observationTask(policy, result, true)).toEqual({ status: 'skip' })
    expect(page).toBe('')
    version = 'one'
    expect(await observationTask(policy, result, true)).toEqual({ status: 'committed' })
    expect(readModel(secret, base, page, rows, now)?.observations).toHaveLength(1)
})
