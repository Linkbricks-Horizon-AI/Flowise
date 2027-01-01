import { assertSafePredictionKeys, protectObjectPrototype } from './predictionSafety'

describe('prediction input checks', () => {
    it('checks queued jobs before accessing the workflow or its credentials', async () => {
        const { executeFlow } = await import('./buildChatflow')
        const incomingInput = { overrideConfig: { vars: { constructor: 'invalid' } } }
        await expect(executeFlow({ incomingInput } as any)).rejects.toMatchObject({ statusCode: 400 })
    })

    it.each(['__proto__', 'constructor', 'prototype', 'field.prototype', 'field[constructor]'])('rejects reserved key %s', (key) => {
        const input = { overrideConfig: { vars: [{ [key]: 'private data' }] } }
        expect(() => assertSafePredictionKeys(input)).toThrow('Invalid prediction property name')
    })

    it('leaves ordinary values, tool inputs and opaque text intact', () => {
        const vars = Object.freeze({ prototypeName: 'constructor', locale: 'ko' })
        const input = { question: 'Explain Object.prototype', overrideConfig: { vars, toolEnabled: { customTool_0: false } } }
        expect(() => assertSafePredictionKeys(input)).not.toThrow()
        expect(input.overrideConfig.vars).toBe(vars)
    })

    it('checks deeply nested data without recursive calls', () => {
        let item: unknown = { prototype: null }
        for (let i = 0; i < 10000; i++) item = [item]
        expect(() => assertSafePredictionKeys(item)).toThrow('Invalid prediction property name')
    })
})

// Jest gives this suite its own VM realm. Leave the host process untouched.
describe('server and worker startup', () => {
    it('prevents new properties on the shared prototype without locking request objects', () => {
        protectObjectPrototype()
        protectObjectPrototype()
        expect(Object.isExtensible(Object.prototype)).toBe(false)
        expect(Object.isExtensible({})).toBe(true)
        expect(Object.assign({}, { sessionId: 'local' })).toEqual({ sessionId: 'local' })
    })
})
