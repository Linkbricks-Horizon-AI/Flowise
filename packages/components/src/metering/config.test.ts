import { getConfig, resetConfigState } from './config'

const STG_HEX = 'a'.repeat(64)
const PRD_HEX = 'b'.repeat(64)
const good = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://dev-kv:6379',
    METERING_REDIS_URL_PRD: 'redis://prod-kv:6379',
    METERING_VORA_KEY_HASH_STG: STG_HEX,
    METERING_VORA_KEY_HASH_PRD: PRD_HEX
}

describe('metering config (FK-U01)', () => {
    let warn: jest.SpyInstance
    beforeEach(() => {
        resetConfigState()
        warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    })
    afterEach(() => warn.mockRestore())

    it('is off by default (no env at all) and warns nothing', () => {
        expect(getConfig({}).enabled).toBe(false)
        expect(warn).not.toHaveBeenCalled()
    })

    it('is on for a complete HOLD / GATE configuration', () => {
        const hold = getConfig(good)
        expect(hold).toMatchObject({ enabled: true, stage: 'HOLD' })
        expect(hold.redisUrls).toEqual({ 'm:stg': 'redis://dev-kv:6379', 'm:prd': 'redis://prod-kv:6379' })
        expect(hold.keyHashes).toEqual({ 'm:stg': STG_HEX, 'm:prd': PRD_HEX })
        expect(getConfig({ ...good, METERING_STAGE: 'GATE' })).toMatchObject({ enabled: true, stage: 'GATE' })
    })

    it.each([
        ['ENABLE_METERING not exactly true', { ENABLE_METERING: '1' }],
        ['ENABLE_METERING uppercase', { ENABLE_METERING: 'TRUE' }],
        ['ENABLE_METERING false', { ENABLE_METERING: 'false' }],
        ['both URLs missing', { METERING_REDIS_URL_STG: undefined, METERING_REDIS_URL_PRD: undefined }],
        ['both URLs blank', { METERING_REDIS_URL_STG: '  ', METERING_REDIS_URL_PRD: '' }],
        [
            'only the old single-URL name',
            { METERING_REDIS_URL_STG: undefined, METERING_REDIS_URL_PRD: undefined, METERING_REDIS_URL: 'redis://x:6379' }
        ],
        ['stage unknown', { METERING_STAGE: 'EVENTS' }],
        ['stage lowercase', { METERING_STAGE: 'hold' }],
        ['stage missing', { METERING_STAGE: undefined }],
        ['both key hashes missing', { METERING_VORA_KEY_HASH_STG: undefined, METERING_VORA_KEY_HASH_PRD: undefined }],
        [
            'only the old JSON METERING_CLIENTS',
            {
                METERING_VORA_KEY_HASH_STG: undefined,
                METERING_VORA_KEY_HASH_PRD: undefined,
                METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [`sha256:${STG_HEX}`], metered: true } })
            }
        ],
        ['both key hashes malformed', { METERING_VORA_KEY_HASH_STG: 'abc', METERING_VORA_KEY_HASH_PRD: `sha1:${PRD_HEX}` }],
        ['STG has only a URL and PRD only a hash', { METERING_VORA_KEY_HASH_STG: undefined, METERING_REDIS_URL_PRD: undefined }]
    ])('is off: %s', (_name, override) => {
        expect(getConfig({ ...good, ...override } as NodeJS.ProcessEnv).enabled).toBe(false)
    })

    it('never falls back to REDIS_URL / REDIS_HOST for the metering connection', () => {
        const env = {
            ...good,
            METERING_REDIS_URL_STG: undefined,
            METERING_REDIS_URL_PRD: undefined,
            REDIS_URL: 'redis://queue:6379',
            REDIS_HOST: 'queue'
        }
        const cfg = getConfig(env as NodeJS.ProcessEnv)
        expect(cfg.enabled).toBe(false)
        expect(cfg.redisUrls).toEqual({})
        const only = getConfig({ REDIS_URL: 'redis://queue:6379', ENABLE_METERING: 'true' })
        expect(only.enabled).toBe(false)
    })

    it('pairs each environment with its own Redis and key; an environment missing either is left out', () => {
        const noPrdHash = getConfig({ ...good, METERING_VORA_KEY_HASH_PRD: undefined })
        expect(noPrdHash).toMatchObject({ enabled: true, redisUrls: { 'm:stg': 'redis://dev-kv:6379' }, keyHashes: { 'm:stg': STG_HEX } })
        expect(noPrdHash.redisUrls['m:prd']).toBeUndefined()
        expect(noPrdHash.keyHashes['m:prd']).toBeUndefined()
        const noStgUrl = getConfig({ ...good, METERING_REDIS_URL_STG: ' ', METERING_REDIS_URL_PRD: ' redis://prod-kv:6379 ' })
        expect(noStgUrl.redisUrls).toEqual({ 'm:prd': 'redis://prod-kv:6379' })
        expect(noStgUrl.keyHashes).toEqual({ 'm:prd': PRD_HEX })
    })

    it('a malformed hash leaves only that environment out', () => {
        const cfg = getConfig({ ...good, METERING_VORA_KEY_HASH_STG: 'not-a-hash' })
        expect(cfg.enabled).toBe(true)
        expect(cfg.keyHashes).toEqual({ 'm:prd': PRD_HEX })
        expect(cfg.redisUrls).toEqual({ 'm:prd': 'redis://prod-kv:6379' })
    })

    it('accepts the hash with or without a sha256: prefix, in any case, and stores lowercase hex', () => {
        const cfg = getConfig({
            ...good,
            METERING_VORA_KEY_HASH_STG: ` sha256:${'A'.repeat(64)} `,
            METERING_VORA_KEY_HASH_PRD: 'B'.repeat(64)
        })
        expect(cfg.keyHashes).toEqual({ 'm:stg': STG_HEX, 'm:prd': PRD_HEX })
    })

    it('warns once about an incomplete environment, naming the env vars but not their values', () => {
        getConfig({ ...good, METERING_VORA_KEY_HASH_PRD: undefined })
        getConfig({ ...good, METERING_VORA_KEY_HASH_PRD: undefined })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0][0])).toContain('METERING_VORA_KEY_HASH_PRD')
        expect(JSON.stringify(warn.mock.calls)).not.toContain(STG_HEX)
        expect(JSON.stringify(warn.mock.calls)).not.toContain('kv')
    })

    it.each([
        ['METERING_REDIS_URL_STG', 'redis://dev-kv-2:6379', (c: ReturnType<typeof getConfig>) => c.redisUrls['m:stg']],
        ['METERING_REDIS_URL_PRD', 'redis://prod-kv-2:6379', (c: ReturnType<typeof getConfig>) => c.redisUrls['m:prd']],
        ['METERING_VORA_KEY_HASH_STG', 'c'.repeat(64), (c: ReturnType<typeof getConfig>) => c.keyHashes['m:stg']],
        ['METERING_VORA_KEY_HASH_PRD', 'd'.repeat(64), (c: ReturnType<typeof getConfig>) => c.keyHashes['m:prd']]
    ])('re-reads when only %s changes', (name, value, pick) => {
        getConfig(good)
        expect(pick(getConfig({ ...good, [name]: value }))).toBe(value)
    })

    it('warns once per distinct misconfiguration when explicitly enabled, never with secrets', () => {
        const bad = { ...good, METERING_VORA_KEY_HASH_STG: undefined, METERING_VORA_KEY_HASH_PRD: undefined }
        getConfig(bad)
        const first = warn.mock.calls.length
        // 두 환경 각각 「해시 없음」 + 전체 꺼짐 = 3줄
        expect(first).toBe(3)
        getConfig(bad)
        expect(warn).toHaveBeenCalledTimes(first)
        expect(JSON.stringify(warn.mock.calls)).not.toContain('kv')
        getConfig({ ...good, METERING_STAGE: 'X' })
        expect(warn).toHaveBeenCalledTimes(first + 1)
    })
})
