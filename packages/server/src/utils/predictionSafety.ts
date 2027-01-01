import { StatusCodes } from 'http-status-codes'
import { InternalFlowiseError } from '../errors/internalFlowiseError'

// Run once in each long-lived process, before it accepts work. Do not freeze
// inherited methods: libraries must still be able to shadow them on instances.
export function protectObjectPrototype(): void {
    if (Object.keys(Object.prototype).length) throw new Error('Unexpected enumerable properties on Object.prototype at startup')
    Object.preventExtensions(Object.prototype)
}

const reservedPath = /(?:^|\.|\[)(?:__proto__|constructor|prototype)(?:$|\.|\[|\])/

export function isReservedInputKey(key: string): boolean {
    return reservedPath.test(key)
}

// Inspect data keys only. Prompt text, file contents and other string values
// are not property paths. Use an iterative walk for deeply nested JSON.
export function assertSafePredictionKeys(input: unknown): void {
    const pending: unknown[] = [input]
    const seen = new WeakSet<object>()
    while (pending.length) {
        const item = pending.pop()
        if (!item || typeof item !== 'object' || ArrayBuffer.isView(item) || seen.has(item)) continue
        seen.add(item)
        for (const key of Object.keys(item)) {
            if (isReservedInputKey(key)) {
                throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid prediction property name')
            }
            const value = (item as Record<string, unknown>)[key]
            if (value && typeof value === 'object') pending.push(value)
        }
    }
}
