import {
  compressionTagPattern,
  type CompressionInstruction,
  type CompressionResult,
  type ResponsesCompressionResult,
} from './types.ts'

export const maximumInstructions = 64
export const maximumRegexLength = 1024
export const maximumDictionaryEntries = 512
export const maximumSavedValueBytes = 32 * 1024
export const maximumTagCount = 4096

/** Fields and roles that compression must never rewrite. */
const protectedRoles = new Set(['system', 'developer', 'tool', 'function'])
const protectedContentKeys = new Set([
  'tool_calls',
  'tool_call_id',
  'name',
  'refusal',
  'audio',
  'image',
  'images',
  'media',
  'reasoning_content',
])

function parseInstruction(value: unknown, label: string): CompressionInstruction {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label}必须是 JSON 对象`)
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) throw new Error(`${label}不能为空`)
  if (keys.some((key) => !['regex', 'load', 'save'].includes(key)))
    throw new Error(`${label}只支持 regex、load、save 字段`)
  const instruction: CompressionInstruction = {}
  if (record.regex !== undefined) {
    if (!Array.isArray(record.regex) || record.regex.length === 0 || record.regex.length > 64)
      throw new Error(`${label}.regex 必须包含 1–64 个正则表达式`)
    instruction.regex = record.regex.map((pattern, index) => {
      if (typeof pattern !== 'string' || !pattern || pattern.length > maximumRegexLength || pattern.includes('\0'))
        throw new Error(`${label}.regex[${index}] 无效`)
      try {
        new RegExp(pattern, 'g')
      } catch {
        throw new Error(`${label}.regex[${index}] 不是合法正则表达式`)
      }
      return pattern
    })
  }
  if (record.load !== undefined) {
    if (!Array.isArray(record.load) || record.load.length > 128)
      throw new Error(`${label}.load 必须是最多 128 项的数组`)
    instruction.load = record.load.map((tag, index) => {
      if (typeof tag !== 'string' || !compressionTagPattern.test(tag))
        throw new Error(`${label}.load[${index}] 不是合法压缩标签`)
      return tag
    })
  }
  if (record.save !== undefined) {
    if (!record.save || typeof record.save !== 'object' || Array.isArray(record.save))
      throw new Error(`${label}.save 必须是对象`)
    if (Object.keys(record.save as Record<string, unknown>).length > maximumDictionaryEntries)
      throw new Error('压缩字典条目超出上限')
    instruction.save = {}
    for (const [tag, text] of Object.entries(record.save as Record<string, unknown>)) {
      if (!compressionTagPattern.test(tag))
        throw new Error(`${label}.save 的标签 ${JSON.stringify(tag)} 不合法`)
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maximumSavedValueBytes || text.includes('\0'))
        throw new Error(`${label}.save 的 ${tag} 值无效`)
      instruction.save[tag] = text
    }
  }
  return instruction
}

function parseInstructions(value: unknown): CompressionInstruction[] {
  if (!Array.isArray(value)) throw new Error('压缩指令必须是数组')
  if (value.length === 0 || value.length > maximumInstructions)
    throw new Error(`压缩指令必须包含 1–${maximumInstructions} 项`)
  return value.map((item, index) => parseInstruction(item, `指令[${index}]`))
}

function fencedSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  const fence = /^```/gm
  let open: number | undefined
  let match: RegExpExecArray | null
  while ((match = fence.exec(text))) {
    if (open === undefined) open = match.index
    else {
      spans.push({ start: open, end: match.index + 3 })
      open = undefined
    }
  }
  if (open !== undefined) spans.push({ start: open, end: text.length })
  return spans
}

function protectedAt(spans: Array<{ start: number; end: number }>, index: number) {
  return spans.some((span) => index >= span.start && index < span.end)
}

/**
 * Apply one instruction over an eligible text field. The dictionary travels
 * across instructions so a later load can restore an earlier regex match.
 */
function applyInstruction(
  text: string,
  instruction: CompressionInstruction,
  dictionary: Map<string, string>,
  nextTag: { value: number },
): string {
  let result = text
  if (instruction.save) {
    for (const [tag, value] of Object.entries(instruction.save)) {
      if (dictionary.size >= maximumDictionaryEntries && !dictionary.has(tag))
        throw new Error('压缩字典条目超出上限')
      dictionary.set(tag, value)
    }
  }
  if (instruction.regex) {
    for (const pattern of instruction.regex) {
      const regex = new RegExp(pattern, 'g')
      const spans = fencedSpans(result)
      const pieces: string[] = []
      let cursor = 0
      let match: RegExpExecArray | null
      while ((match = regex.exec(result))) {
        if (match[0] === '') {
          regex.lastIndex += 1
          continue
        }
        if (protectedAt(spans, match.index)) {
          const matched = match[0]
          pieces.push(result.slice(cursor, match.index + matched.length))
          cursor = match.index + matched.length
          continue
        }
        const matched = match[0]
        const existing = [...dictionary.entries()].find(([, value]) => value === matched)?.[0]
        const tag = existing ?? `TAG_${nextTag.value++}_`
        if (!existing) {
          if (dictionary.size >= maximumDictionaryEntries)
            throw new Error('压缩字典条目超出上限')
          dictionary.set(tag, matched)
        }
        pieces.push(result.slice(cursor, match.index), tag)
        cursor = match.index + matched.length
      }
      pieces.push(result.slice(cursor))
      result = pieces.join('')
    }
  }
  if (instruction.load) {
    for (const tag of instruction.load) {
      const value = dictionary.get(tag)
      if (value !== undefined) result = result.replaceAll(tag, value)
    }
  }
  return result
}

function isEligibleText(role: unknown, key: string) {
  return key === 'content' && typeof role === 'string' && role !== 'system' && role !== 'developer'
}

/**
 * Compress a Chat Completions messages array. Every non-eligible field is
 * copied without touching its bytes, including tool arguments, reasoning
 * content, tool results, media, and the final message.
 */
export function compressMessages(messages: unknown, instructions: unknown): CompressionResult {
  if (!Array.isArray(messages)) throw new Error('消息列表必须是数组')
  if (messages.length === 0) throw new Error('消息列表不能为空')
  const parsed = parseInstructions(instructions)
  const dictionary = new Map<string, string>()
  const nextTag = { value: 1 }
  let eligibleBytes = 0
  let compressedBytes = 0
  const output: unknown[] = []

  messages.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error(`消息[${index}]必须是对象`)
    const message = raw as Record<string, unknown>
    const isLast = index === messages.length - 1
    const rewritten = { ...message }
    if (typeof message.role === 'string' && protectedRoles.has(message.role)) {
      output.push(message)
      return
    }
    for (const [key, value] of Object.entries(message)) {
      if (protectedContentKeys.has(key)) continue
      if (!isEligibleText(message.role, key) || typeof value !== 'string' || isLast) continue
      const before = Buffer.byteLength(value, 'utf8')
      let transformed = value
      for (const instruction of parsed) {
        transformed = applyInstruction(transformed, instruction, dictionary, nextTag)
      }
      rewritten[key] = transformed
      eligibleBytes += before
      compressedBytes += Buffer.byteLength(transformed, 'utf8')
    }
    output.push(rewritten)
  })

  if (nextTag.value - 1 > maximumTagCount)
    throw new Error('压缩标签数量超出上限')
  const compactDictionary: Record<string, string> = {}
  for (const [tag, value] of dictionary) compactDictionary[tag] = value
  const compressedTags = Object.keys(compactDictionary)
    .filter((tag) => output.some((message) => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) return false
      const record = message as Record<string, unknown>
      return Object.values(record).some((value) => typeof value === 'string' && value.includes(tag))
    }))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
  return {
    messages: output,
    dictionary: compactDictionary,
    compressedTags,
    eligibleBytes,
    compressedBytes,
  }
}

/** Restore a previously compressed messages array from its dictionary. */
export function expandMessages(messages: unknown, dictionary: Record<string, string>): unknown[] {
  if (!Array.isArray(messages)) throw new Error('消息列表必须是数组')
  if (!dictionary || typeof dictionary !== 'object' || Array.isArray(dictionary))
    throw new Error('压缩字典必须是对象')
  return messages.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error(`消息[${index}]必须是对象`)
    const message = raw as Record<string, unknown>
    const expanded = { ...message }
    for (const [key, value] of Object.entries(message)) {
      if (typeof value !== 'string') continue
      let text = value
      for (const [tag, replacement] of Object.entries(dictionary)) {
        if (compressionTagPattern.test(tag)) text = text.replaceAll(tag, replacement)
      }
      expanded[key] = text
    }
    return expanded
  })
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label}必须是对象`)
  return value as Record<string, unknown>
}

/**
 * Compress Responses API input text while keeping system/developer messages,
 * tool calls, tool outputs, reasoning, media and the latest message intact.
 */
export function compressResponsesInput(
  input: unknown,
  instructions: unknown,
): ResponsesCompressionResult {
  if (!Array.isArray(input)) throw new Error('Responses input 必须是数组')
  if (input.length === 0) throw new Error('Responses input 不能为空')
  const parsed = parseInstructions(instructions)
  const dictionary = new Map<string, string>()
  const nextTag = { value: 1 }
  let eligibleBytes = 0
  let compressedBytes = 0
  let lastMessageIndex = -1
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = record(input[index], `input[${index}]`)
    if (item.type === 'message') {
      lastMessageIndex = index
      break
    }
  }

  const output = input.map((raw, index) => {
    const item = record(raw, `input[${index}]`)
    if (
      item.type !== 'message' ||
      index === lastMessageIndex ||
      (item.role !== 'user' && item.role !== 'assistant') ||
      !Array.isArray(item.content)
    )
      return item
    const content = item.content.map((rawEntry, entryIndex) => {
      const entry = record(rawEntry, `input[${index}].content[${entryIndex}]`)
      if (entry.type !== 'input_text' || typeof entry.text !== 'string') return entry
      let transformed = entry.text
      for (const instruction of parsed) {
        transformed = applyInstruction(transformed, instruction, dictionary, nextTag)
      }
      eligibleBytes += Buffer.byteLength(entry.text, 'utf8')
      compressedBytes += Buffer.byteLength(transformed, 'utf8')
      return { ...entry, text: transformed }
    })
    return { ...item, content }
  })

  if (nextTag.value - 1 > maximumTagCount)
    throw new Error('压缩标签数量超出上限')
  const compactDictionary: Record<string, string> = {}
  for (const [tag, value] of dictionary) compactDictionary[tag] = value
  const compressedTags = Object.keys(compactDictionary).sort(
    (a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0),
  )
  return {
    input: output,
    dictionary: compactDictionary,
    compressedTags,
    eligibleBytes,
    compressedBytes,
  }
}

