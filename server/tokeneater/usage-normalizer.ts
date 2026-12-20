import type { NormalizedUsage } from './types.ts'

function nonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined
  return value
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = nonNegativeInteger(value)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * Normalize an upstream usage object. Unknown fields stay absent, estimated
 * values are labeled estimated, and real upstream counts are labeled real.
 */
export function normalizeUsage(value: unknown, source: 'chat' | 'responses' = 'chat'): NormalizedUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { confidence: 'unknown' }
  }
  const usage = value as Record<string, unknown>
  const input = source === 'responses'
    ? firstNumber(usage.input_tokens, usage.prompt_tokens)
    : firstNumber(usage.prompt_tokens, usage.input_tokens)
  const output = source === 'responses'
    ? firstNumber(usage.output_tokens, usage.completion_tokens)
    : firstNumber(usage.completion_tokens, usage.output_tokens)
  const total = firstNumber(usage.total_tokens)
  const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined
  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined
  const cacheReadTokens = firstNumber(details?.cached_tokens)
  const cacheWriteTokens = firstNumber(details?.cache_creation_input_tokens)
  const reasoningTokens = firstNumber(outputDetails?.reasoning_tokens)

  if (input !== undefined && output !== undefined) {
    return {
      inputTokens: input,
      outputTokens: output,
      totalTokens: total ?? input + output,
      ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
      ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      confidence: 'real',
    }
  }
  if (total !== undefined && (input !== undefined || output !== undefined)) {
    return {
      ...(input === undefined ? {} : { inputTokens: input }),
      ...(output === undefined ? {} : { outputTokens: output }),
      totalTokens: total,
      confidence: 'estimated',
    }
  }
  if (input !== undefined || output !== undefined || total !== undefined) {
    return {
      ...(input === undefined ? {} : { inputTokens: input }),
      ...(output === undefined ? {} : { outputTokens: output }),
      ...(total === undefined ? {} : { totalTokens: total }),
      confidence: 'estimated',
    }
  }
  return { confidence: 'unknown' }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function extractChatUsage(body: unknown): NormalizedUsage {
  if (!isRecord(body)) return { confidence: 'unknown' }
  return normalizeUsage(body.usage, 'chat')
}

export function extractResponsesUsage(body: unknown): NormalizedUsage {
  if (!isRecord(body)) return { confidence: 'unknown' }
  return normalizeUsage(body.usage ?? body, 'responses')
}

function sseData(chunk: string): string[] {
  return chunk
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .filter((line) => line && line !== '[DONE]')
}

/**
 * Extract the last concrete usage object from an SSE stream. Streaming
 * providers usually put authoritative totals only in the final chunk.
 */
export function extractSseUsage(chunks: string[]): NormalizedUsage {
  if (!Array.isArray(chunks)) return { confidence: 'unknown' }
  let last: unknown
  for (const chunk of chunks) {
    if (typeof chunk !== 'string') continue
    for (const data of sseData(chunk)) {
      try {
        const parsed = JSON.parse(data) as unknown
        if (!isRecord(parsed)) continue
        if (parsed.usage !== undefined) last = parsed.usage
        else if (parsed.usage === undefined && last === undefined && isRecord(parsed) &&
          ['input_tokens', 'prompt_tokens', 'output_tokens', 'completion_tokens', 'total_tokens']
            .some((key) => key in parsed)) last = parsed
      } catch {
        continue
      }
    }
  }
  if (last === undefined) return { confidence: 'unknown' }
  return normalizeUsage(last, 'chat')
}

export function mergeUsage(base: NormalizedUsage, next: NormalizedUsage): NormalizedUsage {
  if (next.confidence === 'unknown') return base
  if (base.confidence === 'unknown') return next
  return {
    inputTokens: next.inputTokens ?? base.inputTokens,
    outputTokens: next.outputTokens ?? base.outputTokens,
    totalTokens: next.totalTokens ?? base.totalTokens,
    cacheReadTokens: next.cacheReadTokens ?? base.cacheReadTokens,
    cacheWriteTokens: next.cacheWriteTokens ?? base.cacheWriteTokens,
    reasoningTokens: next.reasoningTokens ?? base.reasoningTokens,
    confidence: next.confidence === 'real' ? 'real' : base.confidence,
  }
}

