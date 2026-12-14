import { metering } from 'flowise-components'
import type { IExecuteFlowParams } from '../Interface'

/** executeFlow 를 감싼다. metering 칸이 없거나 설정이 꺼져 있으면 `fn()` 그대로 — 기존과 같은 동작. */
export function withMetering<T>(data: Pick<IExecuteFlowParams, 'metering'>, fn: () => Promise<T>): Promise<T> {
    const m = data.metering
    if (!m) return fn()
    if (!metering.getConfig().enabled || !metering.isValidNs(m.ns)) return fn()
    // 최상위는 실행마다 새 nonce(BullMQ 재실행 포함), 자식은 부모 nonce 를 쓴다.
    return metering.runWithRecorder({ ...m, nonce: m.nonce ?? metering.generateNonce() }, fn)
}
