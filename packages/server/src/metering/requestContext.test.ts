import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ metering: mockMetering }))

import { getRequestContext, meteringJobField, setRequestContext } from './requestContext'

describe('FK-R03 meteringJobField', () => {
    it('문맥이 없으면 {} — 키가 하나도 늘지 않는다', () => {
        const req: any = {}
        expect(meteringJobField(req)).toEqual({})
        const executeData = { a: 1, b: 2, ...meteringJobField(req) }
        expect(Object.keys(executeData)).toEqual(['a', 'b'])
        expect('metering' in executeData).toBe(false)
    })

    it('문맥이 있으면 최상위 metering 칸 하나만 추가', () => {
        const req: any = {}
        const ctx: any = { v: 1, step: 's' }
        setRequestContext(req, ctx)
        expect(getRequestContext(req)).toBe(ctx)
        expect(meteringJobField(req)).toEqual({ metering: ctx })
    })

    it('req 가 없거나 객체가 아니어도 {}', () => {
        expect(meteringJobField(undefined as any)).toEqual({})
        expect(meteringJobField(null as any)).toEqual({})
    })
})
