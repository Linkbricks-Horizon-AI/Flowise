import { currentTurnTools } from '../../../src/intelligentMemory/legacyTools'
import { createMemoryProjection, privateAnswerOnly, waitForDirectRecall } from '../../../src/intelligentMemory/projection'
import { flatten } from 'lodash'
import { BaseMessage } from '@langchain/core/messages'
import { ChatPromptValue } from '@langchain/core/prompt_values'
import { ChainValues } from '@langchain/core/utils/types'
import { Runnable, RunnableLambda, RunnableSequence } from '@langchain/core/runnables'
import { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { ChatPromptTemplate, MessagesPlaceholder, HumanMessagePromptTemplate, PromptTemplate } from '@langchain/core/prompts'
import { formatToOpenAIToolMessages } from '@langchain/classic/agents/format_scratchpad/openai_tools'
import { type ToolsAgentStep } from '@langchain/classic/agents/openai/output_parser'
import {
    extractOutputFromArray,
    getBaseClasses,
    handleEscapeCharacters,
    removeInvalidImageMarkdown,
    transformBracesWithColon
} from '../../../src/utils'
import { FlowiseMemory, ICommonObject, INode, INodeData, INodeParams, IServerSideEventStreamer, IUsedTool } from '../../../src/Interface'
import { ConsoleCallbackHandler, CustomChainHandler, CustomStreamingHandler, additionalCallbacks } from '../../../src/handler'
import { AgentExecutor, ToolCallingAgentOutputParser, withToolAvailabilityMessage } from '../../../src/agents'
import { streamDirectToolReturn } from '../../../src/directToolReturn'
import { Moderation, checkInputs, streamResponse } from '../../moderation/Moderation'
import { formatResponse } from '../../outputparsers/OutputParserHelpers'
import { addImagesToMessages, llmSupportsVision } from '../../../src/multiModalUtils'
import { DecisionToolsRuntime, DecisionToolsOptions } from '../../../src/decisionTools/runtime'
import { projectDecisionToolContext, validateDecisionToolContext } from '../../../src/decisionTools/manifest'
import { getDecisionToolName } from '../../../src/decisionTools/config'

class ToolAgent_Agents implements INode {
    label: string
    name: string
    version: number
    description: string
    type: string
    icon: string
    category: string
    baseClasses: string[]
    inputs: INodeParams[]
    sessionId?: string

    constructor(fields?: { sessionId?: string }) {
        this.label = 'Tool Agent'
        this.name = 'toolAgent'
        this.version = 2.0
        this.type = 'AgentExecutor'
        this.category = 'Agents'
        this.icon = 'toolAgent.png'
        this.description = `Agent that uses Function Calling to pick the tools and args to call`
        this.baseClasses = [this.type, ...getBaseClasses(AgentExecutor)]
        this.inputs = [
            {
                label: 'Tools',
                name: 'tools',
                type: 'Tool',
                list: true
            },
            {
                label: 'Memory',
                name: 'memory',
                type: 'BaseChatMemory'
            },
            {
                label: 'Tool Calling Chat Model',
                name: 'model',
                type: 'BaseChatModel',
                description:
                    'Only compatible with models that are capable of function calling: ChatOpenAI, ChatMistral, ChatAnthropic, ChatGoogleGenerativeAI, ChatVertexAI, GroqChat'
            },
            {
                label: 'Chat Prompt Template',
                name: 'chatPromptTemplate',
                type: 'ChatPromptTemplate',
                description: 'Override existing prompt with Chat Prompt Template. Human Message must includes {input} variable',
                optional: true
            },
            {
                label: 'System Message',
                name: 'systemMessage',
                type: 'string',
                default: `You are a helpful AI assistant.`,
                description: 'If Chat Prompt Template is provided, this will be ignored',
                rows: 4,
                optional: true,
                additionalParams: true
            },
            {
                label: 'Input Moderation',
                description: 'Detect text that could generate harmful output and prevent it from being sent to the language model',
                name: 'inputModeration',
                type: 'Moderation',
                optional: true,
                list: true
            },
            {
                label: 'Max Iterations',
                name: 'maxIterations',
                type: 'number',
                optional: true,
                additionalParams: true
            },
            {
                label: 'Enable Detailed Streaming',
                name: 'enableDetailedStreaming',
                type: 'boolean',
                default: false,
                description: 'Stream detailed intermediate steps during agent execution',
                optional: true,
                additionalParams: true
            }
        ]
        this.sessionId = fields?.sessionId
    }

    async init(nodeData: INodeData, input: string, options: ICommonObject): Promise<any> {
        return prepareAgent(nodeData, options, { sessionId: this.sessionId, chatId: options.chatId, input })
    }

    async run(nodeData: INodeData, input: string, options: ICommonObject): Promise<string | ICommonObject> {
        const memory = nodeData.inputs?.memory as FlowiseMemory
        const moderations = nodeData.inputs?.inputModeration as Moderation[]
        const enableDetailedStreaming = nodeData.inputs?.enableDetailedStreaming as boolean

        const shouldStreamResponse = options.shouldStreamResponse
        const sseStreamer: IServerSideEventStreamer = options.sseStreamer as IServerSideEventStreamer
        const chatId = options.chatId

        if (moderations && moderations.length > 0) {
            try {
                // Use the output of the moderation chain as input for the OpenAI Function Agent
                input = await checkInputs(moderations, input)
            } catch (e) {
                await new Promise((resolve) => setTimeout(resolve, 500))
                if (shouldStreamResponse) {
                    streamResponse(sseStreamer, chatId, e.message)
                }
                return formatResponse(e.message)
            }
        }

        const executor = await prepareAgent(nodeData, options, {
            sessionId: this.sessionId,
            chatId: options.chatId,
            input,
            decisionTools: options.decisionTools
        })

        const loggerHandler = new ConsoleCallbackHandler(options.logger, options?.orgId)
        const callbacks = await additionalCallbacks(nodeData, options)

        // Add custom streaming handler if detailed streaming is enabled
        let customStreamingHandler = null

        if (enableDetailedStreaming && shouldStreamResponse) {
            customStreamingHandler = new CustomStreamingHandler(sseStreamer, chatId)
        }

        let res: ChainValues = {}
        let sourceDocuments: ICommonObject[] = []
        let usedTools: IUsedTool[] = []
        let artifacts = []

        if (shouldStreamResponse) {
            const handler = new CustomChainHandler(sseStreamer, chatId)
            const allCallbacks = [loggerHandler, handler, ...callbacks]

            // Add detailed streaming handler if enabled
            if (enableDetailedStreaming && customStreamingHandler) {
                allCallbacks.push(customStreamingHandler)
            }

            res = await executor.invoke(
                { input },
                { callbacks: allCallbacks, ...(options.decisionTools && { signal: options.decisionTools.signal }) }
            )
            if (res.sourceDocuments) {
                if (sseStreamer) {
                    sseStreamer.streamSourceDocumentsEvent(chatId, flatten(res.sourceDocuments))
                }
                sourceDocuments = res.sourceDocuments
            }
            if (res.usedTools) {
                if (sseStreamer) {
                    sseStreamer.streamUsedToolsEvent(chatId, flatten(res.usedTools))
                }
                usedTools = res.usedTools
            }
            if (res.artifacts) {
                if (sseStreamer) {
                    sseStreamer.streamArtifactsEvent(chatId, flatten(res.artifacts))
                }
                artifacts = res.artifacts
            }
            streamDirectToolReturn(res, sseStreamer, chatId)
        } else {
            const allCallbacks = [loggerHandler, ...callbacks]

            // Add detailed streaming handler if enabled
            if (enableDetailedStreaming && customStreamingHandler) {
                allCallbacks.push(customStreamingHandler)
            }

            res = await executor.invoke(
                { input },
                { callbacks: allCallbacks, ...(options.decisionTools && { signal: options.decisionTools.signal }) }
            )
            if (res.sourceDocuments) {
                sourceDocuments = res.sourceDocuments
            }
            if (res.usedTools) {
                usedTools = res.usedTools
            }
            if (res.artifacts) {
                artifacts = res.artifacts
            }
        }

        let output = res?.output
        output = extractOutputFromArray(res?.output)
        output = removeInvalidImageMarkdown(output)

        // Claude 3 Opus tends to spit out <thinking>..</thinking> as well, discard that in final output
        // https://docs.anthropic.com/en/docs/build-with-claude/tool-use#chain-of-thought
        const regexPattern: RegExp = /<thinking>[\s\S]*?<\/thinking>/
        const matches: RegExpMatchArray | null = output.match(regexPattern)
        if (matches) {
            for (const match of matches) {
                output = output.replace(match, '')
            }
        }

        await memory.addChatMessages(
            [
                {
                    text: input,
                    type: 'userMessage'
                },
                {
                    text: output,
                    type: 'apiMessage'
                }
            ],
            this.sessionId
        )

        let finalRes = output

        if (sourceDocuments.length || usedTools.length || artifacts.length) {
            const finalRes: ICommonObject = { text: output }
            if (sourceDocuments.length) {
                finalRes.sourceDocuments = flatten(sourceDocuments)
            }
            if (usedTools.length) {
                finalRes.usedTools = usedTools
            }
            if (artifacts.length) {
                finalRes.artifacts = artifacts
            }
            return finalRes
        }

        return finalRes
    }
}

const prepareAgent = async (
    nodeData: INodeData,
    options: ICommonObject,
    flowObj: { sessionId?: string; chatId?: string; input?: string; decisionTools?: DecisionToolsOptions }
) => {
    const model = nodeData.inputs?.model as BaseChatModel
    const maxIterations = nodeData.inputs?.maxIterations as string
    const memory = nodeData.inputs?.memory as FlowiseMemory
    let systemMessage = nodeData.inputs?.systemMessage as string
    const originalSystemMessage = systemMessage
    let tools = nodeData.inputs?.tools
    const registered = flatten<{ name: string }>(tools).filter((t) => t != null)
    // Authorize against both the original user request and the current moderated
    // turn. An attachment, a prior turn or a model-generated tag is insufficient.
    tools = currentTurnTools(registered, options?.manualMemoryCommand === true && !options?.intelligentMemory ? flowObj.input : undefined)
    const memoryKey = memory.memoryKey ? memory.memoryKey : 'chat_history'
    const inputKey = memory.inputKey ? memory.inputKey : 'input'
    const prependMessages = options?.prependMessages

    systemMessage = transformBracesWithColon(systemMessage)

    let prompt = ChatPromptTemplate.fromMessages([
        ['system', systemMessage],
        new MessagesPlaceholder(memoryKey),
        ['human', `{${inputKey}}`],
        new MessagesPlaceholder('agent_scratchpad')
    ])

    let promptVariables = {}
    const chatPromptTemplate = nodeData.inputs?.chatPromptTemplate as ChatPromptTemplate
    if (chatPromptTemplate && chatPromptTemplate.promptMessages.length) {
        const humanPrompt = chatPromptTemplate.promptMessages[chatPromptTemplate.promptMessages.length - 1]
        const messages = [
            ...chatPromptTemplate.promptMessages.slice(0, -1),
            new MessagesPlaceholder(memoryKey),
            humanPrompt,
            new MessagesPlaceholder('agent_scratchpad')
        ]
        prompt = ChatPromptTemplate.fromMessages(messages)
        if ((chatPromptTemplate as any).promptValues) {
            const promptValuesRaw = (chatPromptTemplate as any).promptValues
            const promptValues = handleEscapeCharacters(promptValuesRaw, true)
            for (const val in promptValues) {
                promptVariables = {
                    ...promptVariables,
                    [val]: () => {
                        return promptValues[val]
                    }
                }
            }
        }
    }

    if (llmSupportsVision(model)) {
        const messageContent = await addImagesToMessages(nodeData, options, model.multiModalOption)

        if (messageContent?.length) {
            // Pop the `agent_scratchpad` MessagePlaceHolder
            let messagePlaceholder = prompt.promptMessages.pop() as MessagesPlaceholder
            if (prompt.promptMessages.at(-1) instanceof HumanMessagePromptTemplate) {
                const lastMessage = prompt.promptMessages.pop() as HumanMessagePromptTemplate
                const template = (lastMessage.prompt as PromptTemplate).template as string
                const msg = HumanMessagePromptTemplate.fromTemplate([
                    ...messageContent,
                    {
                        text: template
                    }
                ])
                msg.inputVariables = lastMessage.inputVariables
                prompt.promptMessages.push(msg)
            }

            // Add the `agent_scratchpad` MessagePlaceHolder back
            prompt.promptMessages.push(messagePlaceholder)
        }
    }

    let modelWithTools: Runnable = model
    if (tools.length > 0) {
        if (model.bindTools === undefined) {
            throw new Error(`This agent requires that the "bindTools()" method be implemented on the input model.`)
        }
        modelWithTools = model.bindTools(tools)
    }

    const project =
        options?.intelligentMemory &&
        !prependMessages?.length &&
        !chatPromptTemplate &&
        flowObj.sessionId === options.intelligentMemory.sessionId &&
        flowObj.input === options.intelligentMemory.question
            ? createMemoryProjection(options.intelligentMemory)
            : undefined
    const toolSafeProject =
        project && options.intelligentMemory?.personal
            ? createMemoryProjection({ ...options.intelligentMemory, personal: () => options.intelligentMemory?.notice })
            : project
    const defaultProject = tools.length > 0 ? toolSafeProject : project
    let runnableAgent = RunnableSequence.from([
        {
            [inputKey]: (i: { input: string; steps: ToolsAgentStep[] }) => i.input,
            agent_scratchpad: (i: { input: string; steps: ToolsAgentStep[] }) => formatToOpenAIToolMessages(i.steps),
            [memoryKey]: async (_: { input: string; steps: ToolsAgentStep[] }) => {
                const messages = (await memory.getChatMessages(flowObj?.sessionId, true, prependMessages)) as BaseMessage[]
                return messages ?? []
            },
            ...promptVariables
        },
        prompt,
        (promptValue: ChatPromptValue) =>
            withToolAvailabilityMessage(
                defaultProject ? defaultProject(promptValue.toChatMessages()) : promptValue.toChatMessages(),
                tools.length > 0
            ),
        modelWithTools,
        new ToolCallingAgentOutputParser()
    ])

    // Only run() opts in, after moderation. init() and OFF keep the original runnable and registry.
    if (flowObj.decisionTools) {
        const decisionOptions = flowObj.decisionTools
        const validManifest =
            typeof originalSystemMessage === 'string' && !chatPromptTemplate?.promptMessages?.length
                ? validateDecisionToolContext(
                      originalSystemMessage,
                      decisionOptions.manifest,
                      new Set(registered.flatMap((t: any) => [t.name, getDecisionToolName(t)]))
                  )
                : undefined
        const runtime = new DecisionToolsRuntime(tools, {
            ...decisionOptions,
            requiredToolNames: validManifest?.ranges.filter((r) => r.required === true).flatMap((r) => r.toolNames)
        })
        runnableAgent = RunnableSequence.from([
            {
                [inputKey]: (i: { input: string; steps: ToolsAgentStep[] }) => i.input,
                agent_scratchpad: (i: { input: string; steps: ToolsAgentStep[] }) => formatToOpenAIToolMessages(i.steps),
                [memoryKey]: async () => (await memory.getChatMessages(flowObj.sessionId, true, prependMessages)) ?? [],
                ...promptVariables,
                decisionInput: (i: { input: string; steps: ToolsAgentStep[] }) => i.input,
                decisionSteps: (i: { input: string; steps: ToolsAgentStep[] }) => i.steps
            },
            RunnableLambda.from(async (values, config) => {
                const originalValue = await prompt.invoke(values, config)
                const visibleTools = await runtime.select(values.decisionInput, originalValue.toChatMessages(), values.decisionSteps)
                let selectedValue = originalValue
                if (!chatPromptTemplate?.promptMessages?.length && typeof originalSystemMessage === 'string') {
                    const projected = projectDecisionToolContext(
                        originalSystemMessage,
                        decisionOptions.manifest,
                        runtime.getSelectedNames(),
                        runtime.getAllowedNames()
                    )
                    if (projected !== originalSystemMessage) {
                        const selectedPrompt = ChatPromptTemplate.fromMessages([
                            ['system', transformBracesWithColon(projected)],
                            ...prompt.promptMessages.slice(1)
                        ])
                        selectedValue = await selectedPrompt.invoke(values, config)
                    }
                }
                const afterTool = !!values.decisionSteps?.length
                const fallbackMemory = project && runtime.didFallback && !afterTool ? options.intelligentMemory : undefined
                if (fallbackMemory?.archiveLookup) {
                    const waiting = waitForDirectRecall(fallbackMemory, config?.signal)
                    if (waiting) await waiting
                }
                const privateOnly = privateAnswerOnly(fallbackMemory)
                const allowTools = visibleTools.length > 0 && !privateOnly
                const activeProject = allowTools || afterTool ? toolSafeProject : project
                const bound = allowTools ? model.bindTools!(visibleTools) : model
                // Returning a runnable preserves LangChain's stream traversal. Calling invoke() here
                // would buffer the final model's tokens and break the existing SSE callbacks.
                return RunnableSequence.from([
                    () =>
                        withToolAvailabilityMessage(
                            activeProject
                                ? activeProject(selectedValue.toChatMessages(), runtime.didFallback)
                                : selectedValue.toChatMessages(),
                            allowTools
                        ),
                    bound
                ])
            }),
            new ToolCallingAgentOutputParser()
        ])
    }

    const executor = AgentExecutor.fromAgentAndTools({
        agent: runnableAgent,
        tools,
        sessionId: flowObj?.sessionId,
        chatId: flowObj?.chatId,
        input: flowObj?.input,
        // Pass the live parent SSE streamer so tools (e.g. ChatflowTool with returnDirect)
        // can forward a child chatflow's tokens to the parent stream in real time. Only set
        // when the parent flow is streaming (otherwise undefined -> tools use blocking path).
        sseStreamer: options.sseStreamer,
        verbose: process.env.DEBUG === 'true' ? true : false,
        maxIterations: maxIterations ? parseFloat(maxIterations) : undefined
    })

    return executor
}

module.exports = { nodeClass: ToolAgent_Agents }
