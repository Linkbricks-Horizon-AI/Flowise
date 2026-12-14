import { metering } from 'flowise-components'
import type { IExecuteFlowParams } from '../Interface'

/** executeFlow 를 감싼다. metering 칸이 없거나 설정이 꺼져 있으면 `fn()` 그대로 — 기존과 같은 동작. */
export function withMetering<T>(data: Pick<IExecuteFlowParams, 'metering' | 'baseURL'>, fn: () => Promise<T>): Promise<T> {
    const m = data.metering
    if (!m) return fn()
    const config = metering.getConfig()
    if (!config.enabled || !metering.isValidNs(m.ns)) return fn()
    // 최상위는 실행마다 새 nonce(BullMQ 재실행 포함), 자식은 부모 nonce 를 쓴다.
    // selfOrigin: 자식 헤더(cap)를 이 서버로 가는 요청에만 붙이는 기준. baseURL 은 이 요청을 받은 주소다(queue 모드면 web 이 받은 주소).
    // sig: 자식 요청 서명. 이 환경의 key 해시가 없으면 만들지 않는다 — 그 환경은 원래 기록하지 않는다.
    const keyHash = Object.prototype.hasOwnProperty.call(config.keyHashes, m.ns) ? config.keyHashes[m.ns] : undefined
    return metering.runWithRecorder(
        {
            ...m,
            nonce: m.nonce ?? metering.generateNonce(),
            selfOrigin: metering.originOf(data.baseURL),
            sig: keyHash ? metering.childSig(keyHash, m.ns, m.step, m.cap) : undefined
        },
        fn
    )
}
