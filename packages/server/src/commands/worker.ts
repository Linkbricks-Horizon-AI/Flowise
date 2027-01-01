import logger from '../utils/logger'
import { QueueManager } from '../queue/QueueManager'
import { BaseCommand } from './base'
import { getDataSource } from '../DataSource'
import { Telemetry } from '../utils/telemetry'
import { NodesPool } from '../NodesPool'
import { CachePool } from '../CachePool'
import { QueueEventsListener } from 'bullmq'
import { AbortControllerPool } from '../AbortControllerPool'
import { UsageCacheManager } from '../UsageCacheManager'
import { IdentityManager } from '../IdentityManager'
import { getWorkerConcurrency } from '../queue/workerConcurrency'
import { metering } from 'flowise-components'
import { startMeteringCounterLog } from '../metering/register'
import { protectObjectPrototype } from '../utils/predictionSafety'

interface CustomListener extends QueueEventsListener {
    abort: (args: { id: string }, id: string) => void
}

export default class Worker extends BaseCommand {
    predictionWorkerId: string
    upsertionWorkerId: string
    scheduleWorkerId: string

    async run(): Promise<void> {
        protectObjectPrototype()
        logger.info('Starting Flowise Worker...')

        const { appDataSource, telemetry, componentNodes, cachePool, abortControllerPool, usageCacheManager, identityManager } =
            await this.prepareData()

        const queueManager = QueueManager.getInstance()
        queueManager.setupAllQueues({
            componentNodes,
            telemetry,
            cachePool,
            appDataSource,
            abortControllerPool,
            usageCacheManager,
            identityManager
        })

        /** Prediction */
        const predictionQueue = queueManager.getQueue('prediction')
        const predictionConcurrency = getWorkerConcurrency('prediction')
        const predictionWorker = predictionQueue.createWorker(predictionConcurrency)
        this.predictionWorkerId = predictionWorker.id
        logger.info(`Prediction Worker ${this.predictionWorkerId} created (concurrency=${predictionConcurrency})`)
        // 미터링이 켜져 있으면 첫 job 전에 Redis 연결을 미리 맺는다(꺼져 있으면 아무것도 하지 않는다).
        metering.warmUp()
        startMeteringCounterLog('worker')

        const queueEvents = predictionQueue.getQueueEvents()

        queueEvents.on<CustomListener>('abort', async ({ id }: { id: string }, eventId: string) => {
            abortControllerPool.rememberQueueAbort(id, Number(eventId?.split('-')[0]))
            // Two id namespaces, non-overlapping: a per-execution relayExecutionId (uuid) → exact abort,
            // or a chat-scope key `${chatflowid}_${chatId}` from the public abort API → abort every
            // execution indexed under that scope. Trying both is always safe: abort(id) no-ops for a
            // scope key (nothing registered under it directly), and abortAllForScope(id) falls back to an
            // exact abort for a relay id (no scope set). Covers rolling deploys where either id shape arrives.
            abortControllerPool.abort(id)
            abortControllerPool.abortAllForScope(id)
        })

        /** Upsertion */
        const upsertionQueue = queueManager.getQueue('upsert')
        const upsertConcurrency = getWorkerConcurrency('upsert')
        const upsertionWorker = upsertionQueue.createWorker(upsertConcurrency)
        this.upsertionWorkerId = upsertionWorker.id
        logger.info(`Upsertion Worker ${this.upsertionWorkerId} created (concurrency=${upsertConcurrency})`)

        /** Schedule */
        const scheduleQueue = queueManager.getQueue('schedule')
        const scheduleConcurrency = getWorkerConcurrency('schedule')
        const scheduleWorker = scheduleQueue.createWorker(scheduleConcurrency)
        this.scheduleWorkerId = scheduleWorker.id
        logger.info(`Schedule Worker ${this.scheduleWorkerId} created (concurrency=${scheduleConcurrency})`)

        // Keep the process running
        process.stdin.resume()
    }

    async prepareData() {
        // Init database
        const appDataSource = getDataSource()
        await appDataSource.initialize()
        await appDataSource.runMigrations({ transaction: 'each' })

        // Initialize abortcontroller pool
        const abortControllerPool = new AbortControllerPool()

        // Init telemetry
        const telemetry = new Telemetry()

        // Initialize nodes pool
        const nodesPool = new NodesPool()
        await nodesPool.initialize()

        // Initialize cache pool
        const cachePool = new CachePool()

        // Initialize usage cache manager
        const usageCacheManager = await UsageCacheManager.getInstance()

        // Initialize identity manager
        const identityManager = await IdentityManager.getInstance()

        return {
            appDataSource,
            telemetry,
            componentNodes: nodesPool.componentNodes,
            cachePool,
            abortControllerPool,
            usageCacheManager,
            identityManager
        }
    }

    async catch(error: Error) {
        if (error.stack) logger.error(error.stack)
        await new Promise((resolve) => {
            setTimeout(resolve, 1000)
        })
        await this.failExit()
    }

    async stopProcess() {
        try {
            const queueManager = QueueManager.getInstance()
            const predictionWorker = queueManager.getQueue('prediction').getWorker()
            logger.info(`Shutting down Flowise Prediction Worker ${this.predictionWorkerId}...`)
            const upsertWorker = queueManager.getQueue('upsert').getWorker()
            logger.info(`Shutting down Flowise Upsertion Worker ${this.upsertionWorkerId}...`)
            const scheduleWorker = queueManager.getQueue('schedule').getWorker()
            logger.info(`Shutting down Flowise Schedule Worker ${this.scheduleWorkerId}...`)

            // Stop all workers from fetching new jobs at the same time, then wait for active jobs
            // in parallel. No job/tool timeout is introduced here; the process-level shutdown
            // budget remains the deployment safety net.
            await Promise.all([predictionWorker.close(false), upsertWorker.close(false), scheduleWorker.close(false)])
            await queueManager.close()
            // 끝난 job 이 못 넣은 미터링 이벤트를 마지막으로 한 번 더 보낸다(최대 2초, 던지지 않음).
            await metering.flushExternalRetries()
        } catch (error) {
            logger.error('There was an error shutting down Flowise Worker...', error)
            await this.failExit()
        }

        await this.gracefullyExit()
    }
}
