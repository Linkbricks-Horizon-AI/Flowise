import type { Request } from 'express'
import type { metering } from 'flowise-components'

// gate 가 붙인 요청별 미터링 문맥. 요청 객체를 바꾸지 않으려고 WeakMap 에 둔다.
const contexts = new WeakMap<object, metering.MeteringJobContext>()

export function setRequestContext(req: Request, ctx: metering.MeteringJobContext): void {
    contexts.set(req, ctx)
}

export function getRequestContext(req: Request): metering.MeteringJobContext | undefined {
    return req && typeof req === 'object' ? contexts.get(req) : undefined
}

/** executeData 끝에 펼친다. 문맥이 없으면 `{}` — 키가 하나도 늘지 않는다. */
export function meteringJobField(req: Request): { metering?: metering.MeteringJobContext } {
    const ctx = getRequestContext(req)
    return ctx ? { metering: ctx } : {}
}
