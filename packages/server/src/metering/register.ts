import type { Application } from 'express'
import { metering } from 'flowise-components'
import logger from '../utils/logger'
import { createGate } from './gate'

/** 켜짐일 때만 gate 를 등록한다. 꺼져 있으면 미들웨어 체인이 지금과 같다. */
export function registerMeteringGate(app: Application): void {
    const config = metering.getConfig()
    if (!config.enabled) return
    app.post(['/api/v1/prediction', '/api/v1/prediction/:id'], createGate())
    metering.warmUp()
    startMeteringCounterLog('web')
    logger.info(`[metering] enabled (${config.stage})`)
}

const COUNTER_LOG_MS = 60_000
let counterLogStarted = false

/**
 * 1분마다 늘어난 미터링 카운터(건너뜀·실패 사유)만 로그 1줄로 남긴다. 늘어난 게 없으면 남기지 않는다.
 * Redis 에 닿지 못해 건너뛴 경우는 Redis 지표에 남을 수 없어서 프로세스 로그로 본다. 이름과 숫자만 남긴다(비밀값 없음).
 * 꺼져 있으면 아무것도 하지 않고, 프로세스당 한 번만 시작한다. 타이머는 종료를 막지 않는다.
 */
export function startMeteringCounterLog(role: 'web' | 'worker', intervalMs = COUNTER_LOG_MS): void {
    if (counterLogStarted || !metering.getConfig().enabled) return
    counterLogStarted = true
    let last: Readonly<Record<string, number>> = metering.getCounters()
    setInterval(() => {
        const now = metering.getCounters()
        const delta = Object.fromEntries(
            Object.entries(now)
                .map(([name, value]) => [name, value - (last[name] ?? 0)] as const)
                .filter(([, diff]) => diff > 0)
        )
        last = now
        if (Object.keys(delta).length > 0) logger.warn(`[metering] counters (${role}, ${intervalMs / 1000}s) ${JSON.stringify(delta)}`)
    }, intervalMs).unref()
}
