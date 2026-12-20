import type { RepairIssue, RepairResult } from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function issue(code: RepairIssue['code'], path: string, message: string): RepairIssue {
  return { code, path, message }
}

function clone(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/**
 * Pair Chat Completions tool_calls with their tool results. The function
 * mutates a copy only. Every tool_call gets at most one result, and results
 * or calls without a partner are removed so the request stays valid.
 */
export function repairChatToolPairing(value: unknown): { messages: unknown[]; issues: RepairIssue[] } {
  if (!isRecord(value) || !Array.isArray(value.messages))
    throw new Error('Chat Completions 请求必须包含 messages 数组')
  const messages = value.messages.map((message, index) => {
    if (!isRecord(message)) throw new Error(`messages[${index}] 必须是对象`)
    return clone(message) as Record<string, unknown>
  })
  const issues: RepairIssue[] = []
  const seenResults = new Set<string>()
  const pending = new Map<string, number>()

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      const calls: ChatToolCall[] = []
      for (let callIndex = 0; callIndex < (message.tool_calls as unknown[]).length; callIndex += 1) {
        const rawCall = (message.tool_calls as unknown[])[callIndex]
        if (!isRecord(rawCall) || typeof rawCall.id !== 'string' || !rawCall.id) {
          issues.push(issue('invalid_tool_call_arguments', `messages[${index}].tool_calls[${callIndex}]`, '工具调用缺少 id'))
          continue
        }
        if (rawCall.type !== 'function' || !isRecord(rawCall.function) || typeof rawCall.function.name !== 'string') {
          issues.push(issue('invalid_tool_call_arguments', `messages[${index}].tool_calls[${callIndex}]`, '工具调用类型无效'))
          continue
        }
        const args = rawCall.function.arguments
        let argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {})
        try {
          JSON.parse(argumentsText)
        } catch {
          argumentsText = '{}'
          issues.push(issue('invalid_tool_call_arguments', `messages[${index}].tool_calls[${callIndex}]`, '工具参数不是合法 JSON'))
        }
        calls.push({
          id: rawCall.id,
          type: 'function',
          function: { name: rawCall.function.name, arguments: argumentsText },
        })
        if (pending.has(rawCall.id))
          issues.push(issue('duplicate_tool_result', `messages[${index}].tool_calls[${callIndex}]`, '同一工具调用出现了多次'))
        pending.set(rawCall.id, index)
      }
      if (calls.length > 0) message.tool_calls = calls
      else {
        delete message.tool_calls
        issues.push(issue('missing_tool_calls', `messages[${index}]`, '助手消息的工具调用为空'))
      }
    }
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
      const owner = pending.get(message.tool_call_id)
      if (owner === undefined) {
        messages.splice(index, 1)
        index -= 1
        issues.push(issue('orphan_tool_result', `messages[${index + 1}]`, '工具结果没有对应的工具调用'))
        continue
      }
      if (seenResults.has(message.tool_call_id)) {
        messages.splice(index, 1)
        index -= 1
        issues.push(issue('duplicate_tool_result', `messages[${index + 1}]`, '工具调用出现了重复结果'))
        continue
      }
      seenResults.add(message.tool_call_id)
      pending.delete(message.tool_call_id)
    }
  }

  // A call without any result makes the request invalid for most providers.
  // Remove it and drop the assistant message when it is otherwise empty.
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue
    const kept = (message.tool_calls as ChatToolCall[]).filter((call) => !pending.has(call.id))
    if (kept.length === (message.tool_calls as ChatToolCall[]).length) continue
    for (const call of (message.tool_calls as ChatToolCall[])) {
      if (pending.has(call.id))
        issues.push(issue('missing_tool_result', `messages[${index}]`, `工具调用 ${call.id} 缺少结果`))
    }
    if (kept.length > 0) message.tool_calls = kept
    else delete message.tool_calls
    if (
      (message.content === undefined || message.content === '') &&
      !Array.isArray(message.tool_calls) &&
      message.reasoning_content === undefined &&
      message.audio === undefined &&
      message.refusal === undefined
    ) {
      messages.splice(index, 1)
      index -= 1
    }
  }
  return { messages, issues }
}

/** Repair a Chat Completions JSON body. Valid JSON without changes keeps original bytes. */
export function repairChatCompletions(text: string): RepairResult {
  if (typeof text !== 'string') throw new Error('请求正文必须是文本')
  const parsed = JSON.parse(text) as unknown
  const { messages, issues } = repairChatToolPairing(parsed)
  const changed = JSON.stringify({ ...(parsed as Record<string, unknown>), messages }) !== text
  return {
    repaired: changed ? { ...(parsed as Record<string, unknown>), messages } : text,
    changed,
    issues,
  }
}

interface ResponseItem {
  type: 'function_call'
  call_id: string
  name: string
  arguments: string
}

/**
 * Pair Responses API input items. The output is always JSON because Responses
 * providers accept JSON that has only had its invalid escapes repaired.
 */
export function repairResponsesJson(text: string): RepairResult {
  if (typeof text !== 'string') throw new Error('请求正文必须是文本')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    const repairedText = repairInvalidJsonEscapes(text)
    try {
      parsed = JSON.parse(repairedText)
      return {
        repaired: repairedText,
        changed: repairedText !== text,
        issues: [issue('invalid_response_json', '$', 'Responses JSON 的转义或控制字符已修复')],
      }
    } catch {
      return {
        repaired: text,
        changed: false,
        issues: [issue('invalid_response_json', '$', 'Responses JSON 无法解析')],
      }
    }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.input)) {
    return { repaired: text, changed: false, issues: [issue('invalid_response_json', '$', 'Responses 请求缺少 input 数组')] }
  }
  const input = parsed.input.map((item, index) => {
    if (!isRecord(item)) throw new Error(`input[${index}] 必须是对象`)
    return clone(item) as Record<string, unknown>
  })
  const issues: RepairIssue[] = []
  const callIndexes = new Map<string, number>()
  const seenOutputs = new Set<string>()
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index]
    if (item.type === 'function_call') {
      if (typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string') {
        input.splice(index, 1)
        index -= 1
        issues.push(issue('invalid_tool_call_arguments', `input[${index + 1}]`, '函数调用缺少 call_id 或 name'))
        continue
      }
      if (typeof item.arguments !== 'string') item.arguments = JSON.stringify(item.arguments ?? {})
      callIndexes.set(item.call_id, index)
    } else if (item.type === 'function_call_output') {
      if (typeof item.call_id !== 'string' || !callIndexes.has(item.call_id)) {
        input.splice(index, 1)
        index -= 1
        issues.push(issue('orphan_tool_result', `input[${index + 1}]`, '函数输出没有对应的函数调用'))
        continue
      }
      if (seenOutputs.has(item.call_id)) {
        input.splice(index, 1)
        index -= 1
        issues.push(issue('duplicate_tool_result', `input[${index + 1}]`, '函数调用出现了重复输出'))
        continue
      }
      seenOutputs.add(item.call_id)
    }
  }
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index]
    if (item.type === 'function_call' && !seenOutputs.has(String(item.call_id))) {
      input.splice(index, 1)
      index -= 1
      issues.push(issue('missing_tool_result', `input[${index + 1}]`, `函数调用 ${String(item.call_id)} 缺少输出`))
    }
  }
  const repaired = { ...parsed, input }
  const repairedText = JSON.stringify(repaired)
  return { repaired: repairedText, changed: repairedText !== text, issues }
}

/**
 * Repair only invalid escape sequences and stray control characters. Valid
 * Responses JSON is left byte-for-byte unchanged.
 */
export function repairInvalidJsonEscapes(text: string): string {
  const pieces: string[] = []
  let inString = false
  let escaped = false
  for (const char of text) {
    if (!inString) {
      if (char === '"') inString = true
      pieces.push(char)
      continue
    }
    if (escaped) {
      if (char === 'x' || char === 'v' || char === '0' || char === 'a' || char === 'b') {
        pieces.push({ x: 'u0000', v: 'u000b', '0': 'u0000', a: 'u0007', b: 'u0008' }[char] ?? char)
      } else {
        pieces.push(char)
      }
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      pieces.push(char)
      continue
    }
    if (char === '"') {
      inString = false
      pieces.push(char)
      continue
    }
    const code = char.charCodeAt(0)
    if (code < 0x20) {
      pieces.push('\\u' + code.toString(16).padStart(4, '0'))
      continue
    }
    pieces.push(char)
  }
  if (escaped) pieces.push('\\')
  return pieces.join('')
}

export { type ResponseItem }

