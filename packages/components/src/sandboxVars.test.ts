import { prepareSandboxVars } from './utils'

const KEYS = [
    'METERING_REDIS_URL_STG',
    'METERING_REDIS_URL_PRD',
    'METERING_VORA_KEY_HASH_STG',
    'METERING_STAGE',
    'metering_lower',
    'MY_VAR',
    'NOT_METERING_X',
    'METERINGX'
]

describe('FK-U14: METERING_ env is hidden from flow authors (runtime variables)', () => {
    beforeEach(() => {
        for (const k of KEYS) process.env[k] = `secret-${k}`
    })
    afterEach(() => {
        for (const k of KEYS) delete process.env[k]
    })

    it('runtime variables named METERING_* resolve to the empty string (case-insensitive)', () => {
        const vars = prepareSandboxVars(
            [
                'METERING_REDIS_URL_STG',
                'METERING_REDIS_URL_PRD',
                'METERING_VORA_KEY_HASH_STG',
                'METERING_STAGE',
                'metering_lower',
                'METERING_UNSET'
            ].map((name) => ({
                name,
                type: 'runtime',
                value: 'ignored'
            })) as any
        ) as Record<string, string>
        expect(vars).toEqual({
            METERING_REDIS_URL_STG: '',
            METERING_REDIS_URL_PRD: '',
            METERING_VORA_KEY_HASH_STG: '',
            METERING_STAGE: '',
            metering_lower: '',
            METERING_UNSET: ''
        })
    })

    it('other runtime names are unchanged, including look-alikes without the METERING_ prefix', () => {
        const vars = prepareSandboxVars(
            ['MY_VAR', 'NOT_METERING_X', 'METERINGX', 'UNSET_VAR'].map((name) => ({ name, type: 'runtime', value: 'ignored' })) as any
        ) as Record<string, string>
        expect(vars).toEqual({
            MY_VAR: 'secret-MY_VAR',
            NOT_METERING_X: 'secret-NOT_METERING_X',
            METERINGX: 'secret-METERINGX',
            UNSET_VAR: ''
        })
    })

    it('static variables are untouched, even if their name starts with METERING_', () => {
        const vars = prepareSandboxVars([{ name: 'METERING_NOTE', type: 'static', value: 'plain' }] as any) as Record<string, string>
        expect(vars.METERING_NOTE).toBe('plain')
    })
})
