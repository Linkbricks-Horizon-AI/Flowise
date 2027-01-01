import { Worker } from 'bullmq'
import logger from '../utils/logger'

// Only raised before model/tool execution. Never infer retryability from
// provider messages, generic database failures or text in a streamed error.
export class PredictionWorkerFault extends Error {}

export function checkHistoryFailure(error: unknown): never {
    if (
        error instanceof Error &&
        error.name === 'EntityPropertyNotFoundError' &&
        error.message.startsWith('Property "overrideConfig" was not found in "Credential".')
    ) {
        throw new PredictionWorkerFault(error.message)
    }
    throw error
}

function scheduleRecovery(worker: Worker): void {
    const timer = setTimeout(() => {
        if (worker.closing || !worker.isPaused()) return
        try {
            if (!worker.isRunning() && !Object.prototype.propertyIsEnumerable.call(Object.prototype, 'overrideConfig')) {
                worker.resume()
                if (!worker.isPaused()) {
                    logger.info('[PredictionQueue] Local prediction worker resumed')
                    return
                }
            }
        } catch {
            logger.error('[PredictionQueue] Unable to resume local prediction worker')
        }
        logger.warn('[PredictionQueue] Local prediction worker still paused, checking again in 10 seconds')
        scheduleRecovery(worker)
    }, 10_000)
    timer.unref()
}

export function transferPrediction(worker: Worker, jobId?: string): never {
    if (!worker.isPaused() && !worker.closing) {
        // pause() immediately stops local fetching, including a pending blocking
        // read. Its promise waits for active jobs (including this one) to drain,
        // so awaiting it in the processor would deadlock.
        void worker
            .pause()
            .catch(() => logger.error('[PredictionQueue] Unable to pause local worker after credential lookup failure'))
            .then(() => scheduleRecovery(worker))
    }

    // The BullMQ 5 processor returns the same locked job to waiting. No
    // queue-wide rate limit, second job, new channel or failure event.
    logger.warn(`[PredictionQueue] Returning job ${jobId} to waiting after a local pre-execution fault`)
    throw Worker.RateLimitError()
}
