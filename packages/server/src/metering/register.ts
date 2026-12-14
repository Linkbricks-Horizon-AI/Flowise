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
    logger.info(`[metering] enabled (${config.stage})`)
}
