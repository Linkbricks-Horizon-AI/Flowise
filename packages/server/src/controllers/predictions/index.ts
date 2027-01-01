import { admitMemory } from '../../services/intelligent-memory/runtime'
import { Request, Response, NextFunction } from 'express'
import { RateLimiterManager } from '../../utils/rateLimit'
import chatflowsService from '../../services/chatflows'
import logger from '../../utils/logger'
import predictionsServices from '../../services/predictions'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { StatusCodes } from 'http-status-codes'
import { getRunningExpressApp } from '../../utils/getRunningExpressApp'
import { v4 as uuidv4 } from 'uuid'
import { getErrorMessage } from '../../errors/utils'
import { MODE } from '../../Interface'
import chatMessagesService from '../../services/chat-messages'
import { resolveTransportKey } from '../../utils/relayConfig'
import { finalizeSseResponse } from '../../queue/finalizeSseResponse'
import { assertSafePredictionKeys } from '../../utils/predictionSafety'

// Send input message and get prediction result (External)
const createPrediction = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (typeof req.params === 'undefined' || !req.params.id) {
            throw new InternalFlowiseError(
                StatusCodes.PRECONDITION_FAILED,
                `Error: predictionsController.createPrediction - id not provided!`
            )
        }
        if (!req.body) {
            throw new InternalFlowiseError(
                StatusCodes.PRECONDITION_FAILED,
                `Error: predictionsController.createPrediction - body not provided!`
            )
        }
        assertSafePredictionKeys(req.body)
        const workspaceId = req.user?.activeWorkspaceId

        const chatflow = await chatflowsService.getChatflowById(req.params.id, workspaceId)
        if (!chatflow) {
            throw new InternalFlowiseError(StatusCodes.NOT_FOUND, `Chatflow ${req.params.id} not found`)
        }
        let isDomainAllowed = true
        let unauthorizedOriginError = 'This site is not allowed to access this chatbot'
        logger.info(`[server]: Request originated from ${req.headers.origin || 'UNKNOWN ORIGIN'}`)
        if (chatflow.chatbotConfig) {
            const parsedConfig = JSON.parse(chatflow.chatbotConfig)
            // check whether the first one is not empty. if it is empty that means the user set a value and then removed it.
            const isValidAllowedOrigins = parsedConfig.allowedOrigins?.length && parsedConfig.allowedOrigins[0] !== ''
            unauthorizedOriginError = parsedConfig.allowedOriginsError || 'This site is not allowed to access this chatbot'
            if (isValidAllowedOrigins && req.headers.origin) {
                const originHeader = req.headers.origin
                const origin = new URL(originHeader).host
                isDomainAllowed =
                    parsedConfig.allowedOrigins.filter((domain: string) => {
                        try {
                            const allowedOrigin = new URL(domain).host
                            return origin === allowedOrigin
                        } catch (e) {
                            return false
                        }
                    }).length > 0
            }
        }
        if (isDomainAllowed) {
            const streamable = await chatflowsService.checkIfChatflowIsValidForStreaming(req.params.id, chatflow)
            const isStreamingRequested = req.body.streaming === 'true' || req.body.streaming === true
            if (streamable?.isStreaming && isStreamingRequested) {
                const sseStreamer = getRunningExpressApp().sseStreamer

                let chatId = req.body.chatId
                if (!req.body.chatId) {
                    chatId = req.body.chatId ?? req.body.overrideConfig?.sessionId ?? uuidv4()
                    req.body.chatId = chatId
                }
                // Transport key (channel/SSE-slot/abort). relayExecutionId when the feature is on —
                // per-execution isolation so overlapping calls of the same chatId don't share transport;
                // else the chatId itself (legacy). The semantic chatId (below, in metadata/persistence)
                // is never the transport key.
                const { transportKey, relayExecutionId } = resolveTransportKey(chatId)
                const isQueueMode = process.env.MODE === MODE.QUEUE
                try {
                    sseStreamer.addExternalClient(transportKey, res)
                    // If the API client disconnects before the stream finishes, abort the in-flight
                    // job so the worker stops instead of running to completion (wasted compute/LLM
                    // spend) and this request stops awaiting. When relay-scoped, abort ONLY this
                    // execution (relayExecutionId) so a superseded fetch / closed tab doesn't kill a
                    // concurrent execution of the same conversation; else fall back to chat-scope abort.
                    // The writableEnded guard means a normal completion — which also emits 'close' after
                    // res.end() in the finally below — never triggers an abort.
                    res.on('close', () => {
                        if (res.writableEnded || !chatId) return
                        const abortPromise = relayExecutionId
                            ? chatMessagesService.abortExecution(relayExecutionId)
                            : chatMessagesService.abortChatMessage(chatId, req.params.id)
                        abortPromise.catch((err) => {
                            logger.warn(`[server]: abort on client disconnect failed for ${transportKey}: ${getErrorMessage(err)}`)
                        })
                    })
                    res.setHeader('Content-Type', 'text/event-stream')
                    res.setHeader('Cache-Control', 'no-cache')
                    res.setHeader('Connection', 'keep-alive')
                    res.setHeader('X-Accel-Buffering', 'no') //nginx config: https://serverfault.com/a/801629
                    const memoryAck = admitMemory(req, chatflow)
                    if (memoryAck) res.setHeader('X-Vora-Memory-Ack', memoryAck)
                    res.flushHeaders()

                    if (isQueueMode) {
                        await getRunningExpressApp().redisSubscriber.subscribe(transportKey)
                    }

                    const apiResponse = await predictionsServices.buildChatflow(req, undefined, relayExecutionId, chatflow)
                    // Metadata slot key MUST be the transport key (not apiResponse.chatId) or the final
                    // metadata frame (chatMessageId/followUpPrompts/action) lands in the wrong slot and
                    // is silently dropped. The payload still carries the semantic apiResponse.chatId.
                    sseStreamer.streamMetadataEvent(transportKey, apiResponse)
                } catch (error) {
                    if (transportKey) {
                        sseStreamer.streamErrorEvent(transportKey, getErrorMessage(error))
                    }
                    next(error)
                } finally {
                    finalizeSseResponse({
                        transportKey,
                        sseStreamer,
                        redisSubscriber: isQueueMode ? getRunningExpressApp().redisSubscriber : undefined
                    })
                }
            } else {
                const apiResponse = await predictionsServices.buildChatflow(req, undefined, undefined, chatflow)
                return res.json(apiResponse)
            }
        } else {
            const isStreamingRequested = req.body.streaming === 'true' || req.body.streaming === true
            if (isStreamingRequested) {
                return res.status(StatusCodes.FORBIDDEN).send(unauthorizedOriginError)
            }
            throw new InternalFlowiseError(StatusCodes.FORBIDDEN, unauthorizedOriginError)
        }
    } catch (error) {
        next(error)
    }
}

const getRateLimiterMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
        return RateLimiterManager.getInstance().getRateLimiter()(req, res, next)
    } catch (error) {
        next(error)
    }
}

export default {
    createPrediction,
    getRateLimiterMiddleware
}
