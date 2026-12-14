import { getConfig, resetConfigState } from './config'

const HASH = `sha256:${'a'.repeat(64)}`
const good = {
    ENABLE_METERING: 'true',
    METERING_STAGE: 'HOLD',
    METERING_REDIS_URL_STG: 'redis://dev-kv:6379',
    METERING_REDIS_URL_PRD: 'redis://prod-kv:6379',
    METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: true } })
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
        expect(hold.clients.vora).toEqual({ keyHashes: [HASH], metered: true })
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
        ['clients missing', { METERING_CLIENTS: undefined }],
        ['clients not JSON', { METERING_CLIENTS: '{oops' }],
        ['clients not object', { METERING_CLIENTS: '[]' }],
        ['clients without vora', { METERING_CLIENTS: '{"other":{"keyHashes":[],"metered":true}}' }],
        ['keyHashes empty', { METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [], metered: true } }) }],
        ['keyHash malformed', { METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: ['abc'], metered: true } }) }],
        ['metered not boolean', { METERING_CLIENTS: JSON.stringify({ vora: { keyHashes: [HASH], metered: 'yes' } }) }]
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

    it('maps each environment to its own Redis; one URL alone is enough to turn on', () => {
        expect(getConfig({ ...good, METERING_REDIS_URL_PRD: undefined }).redisUrls).toEqual({ 'm:stg': 'redis://dev-kv:6379' })
        expect(getConfig({ ...good, METERING_REDIS_URL_STG: ' ', METERING_REDIS_URL_PRD: ' redis://prod-kv:6379 ' }).redisUrls).toEqual({
            'm:prd': 'redis://prod-kv:6379'
        })
    })

    it('re-reads the URLs when either env changes', () => {
        expect(getConfig(good).redisUrls['m:prd']).toBe('redis://prod-kv:6379')
        expect(getConfig({ ...good, METERING_REDIS_URL_PRD: 'redis://prod-kv-2:6379' }).redisUrls['m:prd']).toBe('redis://prod-kv-2:6379')
    })

    it('warns once per distinct misconfiguration when explicitly enabled, never with secrets', () => {
        const bad = { ...good, METERING_CLIENTS: '{oops' }
        getConfig(bad)
        getConfig(bad)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(warn.mock.calls)).not.toContain('kv')
        getConfig({ ...good, METERING_STAGE: 'X' })
        expect(warn).toHaveBeenCalledTimes(2)
    })
})
