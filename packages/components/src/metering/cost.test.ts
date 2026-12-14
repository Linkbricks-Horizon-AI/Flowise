import { chooseCostUsd, costFromEnd, costFromMessageMetadata, modelOf, tokensOf, usdToNano } from './cost'

describe('metering cost rules (FK-U06)', () => {
    describe('usdToNano', () => {
        it('rounds usd * 1e9 half-up to an integer string', () => {
            expect(usdToNano(0.000019992)).toBe('19992')
            expect(usdToNano(0.0001)).toBe('100000')
            expect(usdToNano(1)).toBe('1000000000')
            expect(usdToNano(0)).toBe('0')
            expect(usdToNano(0.0000000004)).toBe('0')
            expect(usdToNano(0.0000000005)).toBe('1')
        })

        it('upper bound: 1e13 nano ($10,000) is allowed, above is blank', () => {
            expect(usdToNano(10000)).toBe('10000000000000')
            expect(usdToNano(10000.000000001)).toBe('')
            expect(usdToNano(1e9)).toBe('')
        })

        it('blank for anything that is not a finite non-negative number', () => {
            for (const bad of [-0.0001, NaN, Infinity, -Infinity, '0.0001', null, undefined, {}, [], true]) {
                expect(usdToNano(bad)).toBe('')
            }
        })
    })

    describe('costFromMessageMetadata (token event / end value)', () => {
        it('reads response_metadata.usage.cost', () => {
            expect(costFromMessageMetadata({ usage: { cost: 0.0001, total_tokens: 3 } })).toBe(0.0001)
        })
        it('undefined when the shape is absent (no fingerprint → nocost)', () => {
            for (const m of [undefined, null, {}, { usage: {} }, { usage: { cost: null } }, { usage: { cost: '1' } }, 'x']) {
                expect(costFromMessageMetadata(m)).toBeUndefined()
            }
        })
    })

    describe('costFromEnd (handleLLMEnd output)', () => {
        const output = (rm: unknown) => ({ generations: [[{ message: { response_metadata: rm } }]] })
        it('non-streaming with system_fingerprint: usage.cost from generations[0][0]', () => {
            expect(costFromEnd(output({ system_fingerprint: 'fp', usage: { cost: 0.5 } }))).toBe(0.5)
        })
        it('non-streaming without fingerprint (usage absent): undefined', () => {
            expect(costFromEnd(output({}))).toBeUndefined()
        })
        it('empty / malformed output: undefined, never throws', () => {
            for (const o of [undefined, null, {}, { generations: [] }, { generations: [[]] }, { generations: [[{}]] }, 5]) {
                expect(costFromEnd(o)).toBeUndefined()
            }
        })
    })

    describe('chooseCostUsd (plan 5-5)', () => {
        it('token event value wins over the end value (end value is doubled by LangChain)', () => {
            expect(chooseCostUsd(0.0001, 0.0002)).toBe(0.0001)
        })
        it('spec-shaped stream (no usage on token events): end value', () => {
            expect(chooseCostUsd(undefined, 0.0001)).toBe(0.0001)
        })
        it('neither: undefined (nocost)', () => {
            expect(chooseCostUsd(undefined, undefined)).toBeUndefined()
        })
        it('token event of 0 still wins (a free call is a real zero, not a missing value)', () => {
            expect(chooseCostUsd(0, 0.5)).toBe(0)
        })
    })

    describe('tokensOf', () => {
        it('"in,out" from usage_metadata', () => {
            expect(tokensOf({ input_tokens: 10, output_tokens: 20 })).toBe('10,20')
        })
        it('blank when either side is not a non-negative integer', () => {
            for (const u of [
                undefined,
                null,
                {},
                { input_tokens: 1 },
                { input_tokens: -1, output_tokens: 2 },
                { input_tokens: 1.5, output_tokens: 2 }
            ]) {
                expect(tokensOf(u)).toBe('')
            }
        })
    })

    describe('modelOf', () => {
        it('invocation_params.model first, then model_name, then metadata.ls_model_name', () => {
            expect(modelOf({ model: 'a', model_name: 'b' }, { ls_model_name: 'c' })).toBe('a')
            expect(modelOf({ model_name: 'b' }, { ls_model_name: 'c' })).toBe('b')
            expect(modelOf({}, { ls_model_name: 'c' })).toBe('c')
            expect(modelOf(undefined, undefined)).toBe('')
        })
        it('truncates to 100 chars', () => {
            expect(modelOf({ model: 'x'.repeat(150) }, undefined)).toHaveLength(100)
        })
    })
})
