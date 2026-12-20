/**
 * TokenEater domain model.
 *
 * All values here are the result of parsing untrusted input at the boundary.
 * Transport shapes (Chat Completions JSON, Responses JSON, SSE) are kept in
 * the boundary modules and never leak into the pure engines.
 */

export type UsageConfidence = 'real' | 'estimated' | 'unknown'

export interface NormalizedUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  confidence: UsageConfidence
}

export interface UsageAccountingRecord {
  subscriptionKey: string
  providerId: string
  model: string
  runId?: string
  nodeId?: string
  attemptId?: string
  recordedAt: string
  usage: NormalizedUsage
  costUsd?: number
}

export const compressionTagPattern = /^TAG_\d{1,6}_$/

export interface CompressionInstruction {
  /** Compress matches of these regular expressions. */
  regex?: string[]
  /** Tags to restore inline instead of leaving compressed. */
  load?: string[]
  /** Explicit tag to text dictionary entries. */
  save?: Record<string, string>
}

export interface CompressionResult {
  /** The transformed Chat Completions messages array. */
  messages: unknown[]
  /** Reversible tag to original text dictionary produced by this run. */
  dictionary: Record<string, string>
  /** Tags left compressed in the output. */
  compressedTags: string[]
  /** Byte count of eligible text before compression. */
  eligibleBytes: number
  /** Byte count of eligible text after compression. */
  compressedBytes: number
}

export interface ResponsesCompressionResult {
  /** The transformed Responses API input array. */
  input: unknown[]
  dictionary: Record<string, string>
  compressedTags: string[]
  eligibleBytes: number
  compressedBytes: number
}

export interface RepairIssue {
  code:
    | 'missing_tool_calls'
    | 'orphan_tool_call'
    | 'orphan_tool_result'
    | 'missing_tool_result'
    | 'duplicate_tool_result'
    | 'invalid_tool_call_arguments'
    | 'invalid_response_json'
  path: string
  message: string
}

export interface RepairResult {
  /** Chat Completions requests stay JSON and keep original bytes when valid. */
  repaired: unknown
  changed: boolean
  issues: RepairIssue[]
}

export type ModelCapability = 'reasoning' | 'coding' | 'vision' | 'tool-use' | 'long-context' | 'fast'

export interface ModelCandidate {
  providerId: string
  model: string
  contextWindow?: number
  maxOutputTokens?: number
  capabilities: ModelCapability[]
  /** Cost in USD per million input tokens. Unknown means unranked, not free. */
  costPerMInput?: number
  costPerMOutput?: number
  /** Higher wins among otherwise equal candidates. */
  quality: number
  /** Higher wins when quality and capability are otherwise equal. */
  speed: number
}

export interface ModelPlanningContext {
  agentId: string
  nodeId?: string
  phase?: string
  requiredCapabilities: ModelCapability[]
  contextLengthTokens?: number
  maxInputTokens?: number
  maxOutputTokens?: number
  budgetUsdPerRun?: number
  maxUsdPerRequest?: number
  preferFast?: boolean
  preferQuality?: boolean
}

export type ModelRejectionCode =
  | 'missing_capability'
  | 'context_too_small'
  | 'output_too_small'
  | 'over_budget'
  | 'explicit_override'
  | 'fallback_disallowed'

export type ModelRejection =
  | { code: 'missing_capability'; missing: ModelCapability[] }
  | { code: 'context_too_small'; contextWindow: number; required: number }
  | { code: 'output_too_small'; maxOutputTokens: number; required: number }
  | { code: 'over_budget'; estimatedUsd: number; budgetUsd: number }
  | { code: 'explicit_override'; reason: string }
  | { code: 'fallback_disallowed'; reason: string }

export interface ModelPlanningResult {
  selected: ModelCandidate
  candidates: Array<{ candidate: ModelCandidate; rejection?: ModelRejection }>
  reason: string
}

