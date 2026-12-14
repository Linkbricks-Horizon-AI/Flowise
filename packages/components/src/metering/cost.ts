// 원가 읽기 규칙(계획 5-5)의 순수 함수들. LangChain 에 의존하지 않는다.

const MAX_NANO = 1e13
const MAX_MODEL_LENGTH = 100

/** usd → nano-USD 정수 문자열. 유한하지 않거나 0 미만이거나 1e13(호출 1번에 $10,000) 초과면 '' (nocost). */
export function usdToNano(usd: unknown): string {
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return ''
    const nano = Math.round(usd * 1e9)
    return nano > MAX_NANO ? '' : String(nano)
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'

/** `response_metadata.usage.cost` (usd). 모양이 다르면 undefined. */
export function costFromMessageMetadata(responseMetadata: unknown): number | undefined {
    if (!isRecord(responseMetadata) || !isRecord(responseMetadata.usage)) return undefined
    const cost = responseMetadata.usage.cost
    return typeof cost === 'number' ? cost : undefined
}

/** handleLLMEnd 출력의 `generations[0][0].message.response_metadata.usage.cost`. */
export function costFromEnd(output: unknown): number | undefined {
    if (!isRecord(output) || !Array.isArray(output.generations)) return undefined
    const first = output.generations[0]
    const generation: unknown = Array.isArray(first) ? first[0] : undefined
    if (!isRecord(generation) || !isRecord(generation.message)) return undefined
    return costFromMessageMetadata(generation.message.response_metadata)
}

/**
 * 토큰 이벤트의 값이 우선이다 — LangChain 이 스트리밍 끝 값을 2배로 합친다(계획 5-5).
 * 토큰 이벤트에 usage 가 없는 규격 모양에서만 끝 값을 쓴다.
 */
export function chooseCostUsd(tokenEventCost: number | undefined, endCost: number | undefined): number | undefined {
    return tokenEventCost ?? endCost
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0

/** `usage_metadata` → "{in},{out}" 또는 ''. */
export function tokensOf(usage: unknown): string {
    if (!isRecord(usage) || !isCount(usage.input_tokens) || !isCount(usage.output_tokens)) return ''
    return `${usage.input_tokens},${usage.output_tokens}`
}

/** invocation_params.model → model_name → metadata.ls_model_name 순. 100자에서 자른다. */
export function modelOf(invocationParams: unknown, metadata: unknown): string {
    const pick = (o: unknown, key: string) => (isRecord(o) && typeof o[key] === 'string' && o[key] ? (o[key] as string) : undefined)
    const model = pick(invocationParams, 'model') ?? pick(invocationParams, 'model_name') ?? pick(metadata, 'ls_model_name') ?? ''
    return model.slice(0, MAX_MODEL_LENGTH)
}
