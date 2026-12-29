import { createHash } from 'crypto'
import { resetConfigState } from './config'
import {
    buildBlockEvent,
    buildEndEvent,
    EXTERNAL_CALLER_FEATURES,
    getExternalConfig,
    matchExternalCaller,
    resetExternalConfigState,
    type EndEventInput
} from './external'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const VORA_STG = sha('vora-stg-key')
const VORA_PRD = sha('vora-prd-key')
const N8N_STG = sha('n8n-stg-key')
const N8N_STG_OLD = sha('n8n-stg-key-old')
const N8N_PRD = sha('n8n-prd-key')

const base: Record<string, string> = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://dev-kv:6379',
    METERING_REDIS_URL_PRD: 'redis://prod-kv:6379',
    METERING_VORA_KEY_HASH_STG: VORA_STG,
    METERING_VORA_KEY_HASH_PRD: VORA_PRD
}
const external: Record<string, string> = {
    METERING_EXTERNAL_CALLERS_ENABLED: 'true',
    METERING_N8N_KEY_HASHES_STG: `${N8N_STG},sha256:${N8N_STG_OLD}`,
    METERING_N8N_CHATFLOWS_STG: 'flow-stg-1, flow-stg-2',
    METERING_N8N_KEY_HASHES_PRD: N8N_PRD,
    METERING_N8N_CHATFLOWS_PRD: 'flow-prd-1'
}

describe('external caller config (FK-X01)', () => {
    let warn: jest.SpyInstance
    beforeEach(() => {
        resetConfigState()
        resetExternalConfigState()
        warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    })
    afterEach(() => warn.mockRestore())

    it('is off unless the switch is "true" — even with every other env set', () => {
        for (const value of [undefined, '', 'false', '1', 'TRUE']) {
            const env = { ...base, ...external, METERING_EXTERNAL_CALLERS_ENABLED: value as string }
            expect(getExternalConfig(env).enabled).toBe(false)
            expect(matchExternalCaller('n8n-stg-key', env)).toBeUndefined()
        }
        expect(warn).not.toHaveBeenCalled()
    })

    it('is off when metering itself is off', () => {
        expect(getExternalConfig({ ...external, ...base, ENABLE_METERING: 'false' }).enabled).toBe(false)
    })

    it('keeps staging and production keys apart: a key only maps to its own environment ledger', () => {
        const env = { ...base, ...external }
        expect(matchExternalCaller('n8n-stg-key', env)).toMatchObject({ caller: 'n8n', ns: 'm:stg' })
        expect(matchExternalCaller('n8n-stg-key-old', env)).toMatchObject({ ns: 'm:stg' })
        expect(matchExternalCaller('n8n-prd-key', env)).toMatchObject({ caller: 'n8n', ns: 'm:prd' })
        expect(matchExternalCaller('n8n-stg-key', env)?.chatflows).toEqual(['flow-stg-1', 'flow-stg-2'])
        expect(matchExternalCaller('n8n-prd-key', env)?.chatflows).toEqual(['flow-prd-1'])
    })

    it('a hash configured for both environments is dropped from both (warned, other hashes survive)', () => {
        const env = { ...base, ...external, METERING_N8N_KEY_HASHES_PRD: `${N8N_PRD},${N8N_STG}` }
        expect(matchExternalCaller('n8n-stg-key', env)).toBeUndefined()
        expect(matchExternalCaller('n8n-stg-key-old', env)).toMatchObject({ ns: 'm:stg' })
        expect(matchExternalCaller('n8n-prd-key', env)).toMatchObject({ ns: 'm:prd' })
        expect(warn).toHaveBeenCalled()
    })

    it('a hash equal to a VORA key hash is dropped (VORA key can never act as an external caller)', () => {
        const env = { ...base, ...external, METERING_N8N_KEY_HASHES_STG: `${VORA_STG},${N8N_STG}` }
        expect(matchExternalCaller('vora-stg-key', env)).toBeUndefined()
        expect(matchExternalCaller('n8n-stg-key', env)).toMatchObject({ ns: 'm:stg' })
    })

    it('invalid hash entries are ignored; an environment with no valid hash or no chatflow is not registered', () => {
        let env: Record<string, string> = { ...base, ...external, METERING_N8N_KEY_HASHES_STG: 'not-hex,abc' }
        expect(matchExternalCaller('n8n-stg-key', env)).toBeUndefined()
        resetExternalConfigState()
        env = { ...base, ...external, METERING_N8N_CHATFLOWS_STG: '' }
        expect(matchExternalCaller('n8n-stg-key', env)).toBeUndefined()
        expect(matchExternalCaller('n8n-prd-key', env)).toMatchObject({ ns: 'm:prd' })
    })

    it('an environment whose metering Redis is not configured is not registered', () => {
        const env = { ...base, ...external }
        delete (env as Record<string, string | undefined>).METERING_REDIS_URL_PRD
        expect(matchExternalCaller('n8n-prd-key', env)).toBeUndefined()
        expect(matchExternalCaller('n8n-stg-key', env)).toMatchObject({ ns: 'm:stg' })
    })

    it('charge is per environment and off by default', () => {
        const env = { ...base, ...external, METERING_N8N_CHARGE_PRD: 'true' }
        expect(matchExternalCaller('n8n-stg-key', env)?.charge).toBe(false)
        expect(matchExternalCaller('n8n-prd-key', env)?.charge).toBe(true)
    })

    describe('vivi · docs 호출자 (계획 83)', () => {
        const VIVI_STG = 'vivi-stg-key'
        const DOCS_PRD = 'docs-prd-key'
        const more: Record<string, string> = {
            METERING_VIVI_KEY_HASHES_STG: sha(VIVI_STG),
            METERING_VIVI_CHATFLOWS_STG: 'vivi-flow',
            METERING_DOCS_KEY_HASHES_PRD: sha(DOCS_PRD),
            METERING_DOCS_CHATFLOWS_PRD: 'docs-flow-1,docs-flow-2'
        }
        const env = { ...base, ...external, ...more }

        it('key 로 호출자·장부 client·feature 가 정해진다', () => {
            expect(matchExternalCaller(VIVI_STG, env)).toMatchObject({
                caller: 'vivi',
                client: 'vivi',
                ns: 'm:stg',
                chatflows: ['vivi-flow']
            })
            expect(matchExternalCaller(DOCS_PRD, env)).toMatchObject({ caller: 'docs', client: 'docs', ns: 'm:prd' })
            expect(matchExternalCaller('n8n-stg-key', env)).toMatchObject({ caller: 'n8n', client: 'vora' })
        })

        it('차감은 기본 꺼짐(기록만)이고 호출자·환경별 env 로만 켠다', () => {
            expect(matchExternalCaller(VIVI_STG, env)?.charge).toBe(false)
            expect(matchExternalCaller(DOCS_PRD, env)?.charge).toBe(false)
            const on = { ...env, METERING_DOCS_CHARGE_PRD: 'true' }
            expect(matchExternalCaller(DOCS_PRD, on)?.charge).toBe(true)
            expect(matchExternalCaller(VIVI_STG, on)?.charge).toBe(false)
        })

        it('호출자끼리 key 해시가 겹치면 겹친 해시는 둘 다 무효다(서버별 key 분리 강제)', () => {
            const shared = { ...env, METERING_DOCS_KEY_HASHES_STG: sha(VIVI_STG), METERING_DOCS_CHATFLOWS_STG: 'docs-flow' }
            expect(matchExternalCaller(VIVI_STG, shared)).toBeUndefined()
        })

        it('장부 feature 는 호출자별로 정해진다', () => {
            expect(EXTERNAL_CALLER_FEATURES).toEqual({ n8n: 'AUTOMATION', vivi: 'VIVI', docs: 'DOCS' })
        })
    })

    it('unknown / empty / near-miss bearers never match', () => {
        const env = { ...base, ...external }
        for (const bearer of ['', 'n8n-stg-key ', 'N8N-STG-KEY', sha('n8n-stg-key'), 'vora-prd-key']) {
            expect(matchExternalCaller(bearer, env)).toBeUndefined()
        }
    })

    it('max concurrency has a safe default and is bounded', () => {
        const env = { ...base, ...external }
        expect(getExternalConfig(env).maxConcurrent).toBe(10)
        resetExternalConfigState()
        expect(getExternalConfig({ ...env, METERING_EXTERNAL_MAX_CONCURRENT: '3' }).maxConcurrent).toBe(3)
        for (const bad of ['0', '-1', 'x', '100000']) {
            resetExternalConfigState()
            expect(getExternalConfig({ ...env, METERING_EXTERNAL_MAX_CONCURRENT: bad }).maxConcurrent).toBe(10)
        }
    })

    it('never logs a key or a hash', () => {
        const env = { ...base, ...external, METERING_N8N_KEY_HASHES_PRD: `${N8N_PRD},${N8N_STG},zzz` }
        matchExternalCaller('n8n-stg-key', env)
        const logged = JSON.stringify(warn.mock.calls)
        for (const secret of [N8N_STG, N8N_PRD, N8N_STG_OLD, VORA_STG, 'n8n-stg-key']) expect(logged).not.toContain(secret)
    })
})

describe('external event builders (FK-X02)', () => {
    const end: EndEventInput = {
        step: 'ext:n8n:7b0e6a52-1f6b-4d8e-9d52-1d5a0a1b2c3d',
        attempt: 'x1.abcdef012345',
        d: '2026-12-28',
        u: '11111111-2222-3333-4444-555555555555',
        caller: 'n8n',
        chatflowId: 'flow-1',
        status: 'OK',
        tools: ['gmail', 'gmail', ' ', 'search'],
        ts: 1766900000000
    }

    it('end event has exactly the contract fields, deduped non-empty tool names, and no content', () => {
        const event = buildEndEvent(end)
        expect(Object.keys(event)).toEqual(['v', 'step', 'attempt', 'd', 'u', 'caller', 'chatflowId', 'status', 'tools', 'ts'])
        expect(event).toMatchObject({ v: 1, tools: ['gmail', 'search'] })
    })

    it('tool names are capped at 50 names x 100 chars', () => {
        const tools = Array.from({ length: 80 }, (_, i) => `${'t'.repeat(150)}${i}`)
        const event = buildEndEvent({ ...end, tools })
        expect(event.tools.length).toBeLessThanOrEqual(50)
        for (const t of event.tools) expect(t.length).toBeLessThanOrEqual(100)
    })

    it('block event carries the raw title header and omits it when absent or empty', () => {
        const raw = '%EC%A3%BC%EA%B0%84%20%EB%A6%AC%ED%8F%AC%ED%8A%B8'
        const withTitle = buildBlockEvent({ u: end.u, caller: 'n8n', chatflowId: 'flow-1', ts: 1, title: raw })
        expect(withTitle).toEqual({ v: 1, u: end.u, caller: 'n8n', chatflowId: 'flow-1', title: raw, ts: 1 })
        expect(Object.keys(withTitle)).toEqual(['v', 'u', 'caller', 'chatflowId', 'title', 'ts'])
        for (const title of [undefined, '']) {
            const event = buildBlockEvent({ u: end.u, caller: 'n8n', chatflowId: 'flow-1', ts: 1, title })
            expect('title' in event).toBe(false)
        }
    })

    it('block title is cut at 2000 chars (the consumer rejects longer ones)', () => {
        const event = buildBlockEvent({ u: end.u, caller: 'n8n', chatflowId: 'f', ts: 1, title: 'a'.repeat(5000) })
        expect(event.title?.length).toBe(2000)
    })

    describe('F6-1 긴 작업명은 인코딩 중간에서 끊기지 않는다', () => {
        const cut = (title: string) => buildBlockEvent({ u: end.u, caller: 'n8n', chatflowId: 'f', ts: 1, title }).title as string
        it.each([
            ['한글 300자', encodeURIComponent('가'.repeat(300))],
            ['한글 222자 + 영문', encodeURIComponent('가'.repeat(220)) + 'abc'],
            ['이모지 200개', encodeURIComponent('😀'.repeat(200))],
            ['영문 5,000자', 'a'.repeat(5000)]
        ])('%s: 2,000자 이하이고 디코딩된다', (_n, title) => {
            const out = cut(title)
            expect(out.length).toBeLessThanOrEqual(2000)
            expect(() => decodeURIComponent(out)).not.toThrow()
            expect(title.startsWith(out)).toBe(true)
            expect(out.length).toBeGreaterThan(1990 - 3 * 3)
        })
        it('2,000자 이하는 그대로 둔다(깨진 값도)', () => {
            expect(cut('%E0%A4%A')).toBe('%E0%A4%A')
        })
        it('깨진 값이 길어도 던지지 않고 2,000자로 자른다', () => {
            expect(cut('%E0%A4%A'.repeat(400)).length).toBeLessThanOrEqual(2000)
        })
    })
})
