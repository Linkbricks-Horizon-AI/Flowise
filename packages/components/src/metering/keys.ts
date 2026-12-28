/**
 * 차감 Redis 키 템플릿 — VORA 계약(meter-contract.v1.json)의 거울이다.
 * 접두어(ns)는 요청 헤더 `k` 에서 온 `m:{env}` 뿐이다. 환경을 판단하지 않고 받은 값을 붙이기만 한다.
 * 날짜: 헤더·ARGV 는 `YYYY-MM-DD`, 키 조각은 `YYYYMMDD`.
 */
export const METER_NS = 'm'
/** 외부 호출자 스텝 id 접두어 — Flowise 만 발급한다. VORA 경로는 이 접두어를 쓸 수 없다. */
export const EXTERNAL_STEP_PREFIX = 'ext:'

const NS_PATTERN = /^m:[a-z]{2,8}$/

export function isValidNs(ns: unknown): ns is string {
    return typeof ns === 'string' && NS_PATTERN.test(ns)
}

const compactDate = (date: string) => date.replaceAll('-', '')

export function meterKeys(ns: string) {
    if (!isValidNs(ns)) throw new Error('invalid metering ns')
    return {
        bal: (userId: string, date: string) => `${ns}:bal:${userId}:${compactDate(date)}`,
        hold: (stepId: string) => `${ns}:hold:${stepId}`,
        holds: () => `${ns}:holds`,
        bufCall: () => `${ns}:buf:call`,
        bufEnd: () => `${ns}:buf:end`,
        bufBlock: () => `${ns}:buf:block`,
        metrics: (kstHour: string) => `${ns}:metrics:${kstHour}`
    }
}

/** `{ns}:metrics:{YYYYMMDDHH}` 의 시간 조각(KST = UTC+9). */
export function kstHourKey(at: Date): string {
    const kst = new Date(at.getTime() + 9 * 3600 * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${kst.getUTCFullYear()}${pad(kst.getUTCMonth() + 1)}${pad(kst.getUTCDate())}${pad(kst.getUTCHours())}`
}

/** 오늘 잔량 키를 찾을 때 쓰는 KST 날짜(`YYYY-MM-DD`). 장부 날짜는 VORA 가 정한다. */
export function kstDate(at: Date): string {
    const kst = new Date(at.getTime() + 9 * 3600 * 1000)
    return kst.toISOString().slice(0, 10)
}
