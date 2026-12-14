import { getGlobalVariable } from './index'

const runtime = (name: string) => ({ id: name, name, type: 'runtime', value: '' } as any)
const saved = { ...process.env }

beforeEach(() => {
    process.env.METERING_REDIS_URL_STG = 'redis://secret-stg:6379'
    process.env.METERING_REDIS_URL_PRD = 'redis://secret-prd:6379'
    process.env.METERING_VORA_KEY_HASH_STG = '{"vora":{}}'
    process.env.SOME_OTHER_VAR = 'visible'
    process.env.metering_lower = 'lower-secret'
    process.env.NOT_METERING_X = 'n'
    process.env.METERINGX = 'm'
})
afterAll(() => {
    process.env = { ...saved }
})

describe('FK-U14 대소문자·경계', () => {
    it('소문자 metering_ 도 숨기고, NOT_METERING_X·METERINGX 는 그대로', async () => {
        const vars: any = await getGlobalVariable(undefined, [runtime('metering_lower'), runtime('NOT_METERING_X'), runtime('METERINGX')])
        expect(vars.metering_lower).toBe('')
        expect(vars.NOT_METERING_X).toBe('n')
        expect(vars.METERINGX).toBe('m')
    })
})

describe('FK-U14 METERING_ runtime 변수는 흐름 작성자에게 숨긴다', () => {
    it('METERING_* 는 값이 있어도 빈 문자열, 다른 이름은 그대로', async () => {
        const vars: any = await getGlobalVariable(undefined, [
            runtime('METERING_REDIS_URL_STG'),
            runtime('METERING_REDIS_URL_PRD'),
            runtime('METERING_VORA_KEY_HASH_STG'),
            runtime('SOME_OTHER_VAR')
        ])
        expect(vars.METERING_REDIS_URL_STG).toBe('')
        expect(vars.METERING_REDIS_URL_PRD).toBe('')
        expect(vars.METERING_VORA_KEY_HASH_STG).toBe('')
        expect(vars.SOME_OTHER_VAR).toBe('visible')
    })

    it('static 변수는 영향 없음', async () => {
        const vars: any = await getGlobalVariable(undefined, [{ id: 'x', name: 'METERING_X', type: 'static', value: 'v' } as any])
        expect(vars.METERING_X).toBe('v')
    })
})
