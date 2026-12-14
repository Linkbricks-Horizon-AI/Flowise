/**
 * 차감 Redis 키 템플릿 — VORA 계약(meter-contract.v1.json)의 거울이다.
 * 접두어(ns)는 요청 헤더 `k` 에서 온 `m:{env}` 뿐이다. 환경을 판단하지 않고 받은 값을 붙이기만 한다.
 * 날짜: 헤더·ARGV 는 `YYYY-MM-DD`, 키 조각은 `YYYYMMDD`.
 */
export const METER_NS = 'm'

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
        metrics: (kstHour: string) => `${ns}:metrics:${kstHour}`
    }
}

/** `{ns}:metrics:{YYYYMMDDHH}` 의 시간 조각(KST = UTC+9). */
export function kstHourKey(at: Date): string {
    const kst = new Date(at.getTime() + 9 * 3600 * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${kst.getUTCFullYear()}${pad(kst.getUTCMonth() + 1)}${pad(kst.getUTCDate())}${pad(kst.getUTCHours())}`
}
