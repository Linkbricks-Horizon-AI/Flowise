import { getDecisionToolName } from '../decisionTools/config'

// These four VORA tools operate a separate user-managed store. Never authorize
// them from a previous message, a model decision, tool output, or a usual "remember" request.
const manualMemory = /^vora_tool_operation_(?:assign|retrieve|delete|reset)_personal_memory$/i
export const hasManualMemoryCommand = (input?: string) =>
    typeof input === 'string' && /(?:^|\s)@vmemory(?:(?:를|로|에|에서|로만|는|가|의|만))?(?=$|[\s,:，：。！？!?]|\.(?=\s|$))/u.test(input)

export function currentTurnTools<T extends { name: string }>(tools: T[], input?: string): T[] {
    if (hasManualMemoryCommand(input)) return tools
    return tools.filter((tool) => !manualMemory.test(tool.name) && !manualMemory.test(getDecisionToolName(tool)))
}
