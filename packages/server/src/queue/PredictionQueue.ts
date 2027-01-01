import { DataSource } from 'typeorm'
import { executeFlow } from '../utils/buildChatflow'
import { withMetering } from '../metering/withMetering'
import { IComponentNodes, IExecuteFlowParams } from '../Interface'
import { Telemetry } from '../utils/telemetry'
import { CachePool } from '../CachePool'
import { RedisEventPublisher } from './RedisEventPublisher'
import { AbortControllerPool } from '../AbortControllerPool'
import { BaseQueue } from './BaseQueue'
import { Job, RedisOptions } from 'bullmq'
import { PredictionWorkerFault, transferPrediction } from './predictionFailover'
import { UsageCacheManager } from '../UsageCacheManager'
import logger from '../utils/logger'
import { generateAgentflowv2 as generateAgentflowv2_json } from 'flowise-components'
import { databaseEntities } from '../utils'
import { executeCustomNodeFunction } from '../utils/executeCustomNodeFunction'

interface PredictionQueueOptions {
    appDataSource: DataSource
    telemetry: Telemetry
    cachePool: CachePool
    componentNodes: IComponentNodes
    abortControllerPool: AbortControllerPool
    usageCacheManager: UsageCacheManager
}

interface IGenerateAgentflowv2Params extends IExecuteFlowParams {
    prompt: string
    componentNodes: IComponentNodes
    toolNodes: IComponentNodes
    selectedChatModel: Record<string, any>
    question: string
    isAgentFlowGenerator: boolean
}

export class PredictionQueue extends BaseQueue {
    private componentNodes: IComponentNodes
    private telemetry: Telemetry
    private cachePool: CachePool
    private appDataSource: DataSource
    private abortControllerPool: AbortControllerPool
    private usageCacheManager: UsageCacheManager
    private redisPublisher: RedisEventPublisher
    private queueName: string

    constructor(name: string, connection: RedisOptions, options: PredictionQueueOptions) {
        super(name, connection)
        this.queueName = name
        this.componentNodes = options.componentNodes || {}
        this.telemetry = options.telemetry
        this.cachePool = options.cachePool
        this.appDataSource = options.appDataSource
        this.abortControllerPool = options.abortControllerPool
        this.usageCacheManager = options.usageCacheManager
        this.redisPublisher = new RedisEventPublisher()
        this.redisPublisher.connect()
    }

    public getQueueName() {
        return this.queueName
    }

    public getQueue() {
        return this.queue
    }

    async processJob(data: IExecuteFlowParams | IGenerateAgentflowv2Params, job?: Pick<Job, 'id' | 'attemptsStarted' | 'timestamp'>) {
        if (this.redisPublisher) {
            await this.redisPublisher.connect()
        }
        if (this.appDataSource) data.appDataSource = this.appDataSource
        if (this.telemetry) data.telemetry = this.telemetry
        if (this.cachePool) data.cachePool = this.cachePool
        if (this.usageCacheManager) data.usageCacheManager = this.usageCacheManager
        if (this.componentNodes) data.componentNodes = this.componentNodes
        if (this.redisPublisher) {
            // Relay-scoped transport: when the job carries a relayExecutionId, publish stream events on
            // that per-execution channel (payload/semantic chatId untouched) so concurrent executions of
            // the same conversation don't share one channel. Data-driven + backward compatible — a job
            // without relayExecutionId (legacy web, or feature off) keeps publishing on the chatId channel.
            data.sseStreamer = data.relayExecutionId ? this.redisPublisher.withChannel(data.relayExecutionId) : this.redisPublisher
        }

        if (Object.prototype.hasOwnProperty.call(data, 'isAgentFlowGenerator')) {
            logger.info(`Generating Agentflow...`)
            const { prompt, componentNodes, toolNodes, selectedChatModel, question } = data as IGenerateAgentflowv2Params
            const options: Record<string, any> = {
                appDataSource: this.appDataSource,
                databaseEntities: databaseEntities,
                logger: logger
            }
            return await generateAgentflowv2_json({ prompt, componentNodes, toolNodes, selectedChatModel }, question, options)
        }

        if (Object.prototype.hasOwnProperty.call(data, 'isExecuteCustomFunction')) {
            const executeCustomFunctionData = data as any
            logger.info(`[${executeCustomFunctionData.orgId}]: Executing Custom Function...`)
            return await executeCustomNodeFunction({
                appDataSource: this.appDataSource,
                componentNodes: this.componentNodes,
                data: executeCustomFunctionData.data,
                workspaceId: executeCustomFunctionData.workspaceId,
                orgId: executeCustomFunctionData.orgId,
                canViewVariables: executeCustomFunctionData.canViewVariables
            })
        }

        let abortControllerId: string | undefined
        if (this.abortControllerPool) {
            // Per-execution abort key (relayExecutionId) when relay-scoped, indexed under the chat-scope
            // key so the public abort API (chatflowid+chatId → abortAllForScope) still reaches it. Legacy
            // jobs (no relayExecutionId) register under the chat-scope key directly, as before.
            const chatScopeAbortId = `${data.chatflow.id}_${data.chatId}`
            abortControllerId = data.relayExecutionId ?? chatScopeAbortId
            if (
                job &&
                job.attemptsStarted > 1 &&
                this.abortControllerPool.wasAbortedDuringHandoff(abortControllerId, chatScopeAbortId, job.timestamp)
            ) {
                throw new Error('Prediction aborted during worker handoff')
            }
            const signal = new AbortController()
            this.abortControllerPool.add(abortControllerId, signal, data.relayExecutionId ? chatScopeAbortId : undefined)
            data.signal = signal
        }

        try {
            if (Object.prototype.propertyIsEnumerable.call(Object.prototype, 'overrideConfig')) {
                throw new PredictionWorkerFault('Unexpected inherited prediction configuration')
            }
            return await withMetering(data, () => executeFlow(data))
        } catch (error) {
            if (error instanceof PredictionWorkerFault && job?.attemptsStarted === 1 && !data.signal?.signal.aborted) {
                transferPrediction(this.getWorker(), job.id)
            }
            throw error
        } finally {
            // Release the AbortController for this job on success, error, or abort. Without this the
            // long-lived worker accumulates one entry per completed job (abort() only fires on an
            // explicit user abort). remove() is idempotent, so this is safe even if abort() already
            // removed it, and it never alters the returned value or a thrown error.
            if (abortControllerId) this.abortControllerPool.remove(abortControllerId)
        }
    }
}
