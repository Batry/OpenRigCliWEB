import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  compressMessages,
  compressResponsesInput,
  expandMessages,
} from '../server/tokeneater/context-compressor.ts'
import {
  planModel,
  type ModelPlannerInput,
} from '../server/tokeneater/model-planner.ts'
import {
  repairChatCompletions,
  repairResponsesJson,
} from '../server/tokeneater/request-repair.ts'
import type { ModelCandidate } from '../server/tokeneater/types.ts'
import {
  extractChatUsage,
  extractResponsesUsage,
  extractSseUsage,
  mergeUsage,
} from '../server/tokeneater/usage-normalizer.ts'

function candidate(overrides: Partial<ModelCandidate> = {}): ModelCandidate {
  return {
    providerId: 'p1',
    model: 'm1',
    capabilities: ['coding', 'tool-use'],
    quality: 1,
    speed: 1,
    ...overrides,
  }
}

type MessageRecord = Record<string, unknown>

function content(messages: unknown[], index: number): string {
  return (messages[index] as MessageRecord).content as string
}

test('context compressor compresses matches, restores loaded tags, and keeps protected fields byte exact', () => {
  const messages = [
    { role: 'system', content: 'SYSTEM_PELICAN_鹈鹕 must stay' },
    { role: 'user', content: 'prefix PELICAN_鹈鹕 suffix\n```\nPELICAN_鹈鹕 in code\n```' },
    {
      role: 'assistant',
      content: 'answer PELICAN_鹈鹕',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"x":"PELICAN_鹈鹕"}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'result PELICAN_鹈鹕' },
    { role: 'user', content: 'FINAL_PELICAN_鹈鹕' },
  ]
  const instructions = [{ regex: ['PELICAN_鹈鹕'] }]
  const result = compressMessages(messages, instructions)

  assert.equal(content(result.messages, 0), 'SYSTEM_PELICAN_鹈鹕 must stay')
  assert.equal(content(result.messages, 1), 'prefix TAG_1_ suffix\n```\nPELICAN_鹈鹕 in code\n```')
  assert.equal(content(result.messages, 2), 'answer TAG_1_')
  assert.equal(
    ((result.messages[2] as MessageRecord).tool_calls as Array<{ function: { arguments: string } }>)[0].function.arguments,
    '{"x":"PELICAN_鹈鹕"}',
  )
  assert.equal(content(result.messages, 3), 'result PELICAN_鹈鹕')
  assert.equal(content(result.messages, 4), 'FINAL_PELICAN_鹈鹕')
  assert.equal(result.dictionary.TAG_1_, 'PELICAN_鹈鹕')
  assert.equal(result.compressedBytes < result.eligibleBytes, true)

  const expanded = expandMessages(result.messages, result.dictionary) as Array<{ content?: string }>
  assert.equal(expanded[1].content, messages[1].content)
  assert.equal(expanded[2].content, messages[2].content)
})

test('context compressor supports load and save instructions across messages', () => {
  const messages = [
    { role: 'user', content: 'AAA and BBB' },
    { role: 'user', content: 'use BBB again' },
  ]
  const result = compressMessages(messages, [
    { regex: ['AAA'] },
    { save: { TAG_9_: 'BBB' }, load: [] },
    { regex: ['BBB'], load: ['TAG_1_'] },
  ])
  assert.equal(content(result.messages, 0), 'AAA and TAG_9_')
  assert.equal(content(result.messages, 1), 'use BBB again')
  assert.equal(result.dictionary.TAG_1_, 'AAA')
  assert.equal(result.dictionary.TAG_9_, 'BBB')
})

test('context compressor enforces instruction and dictionary limits', () => {
  assert.throws(() => compressMessages([{ role: 'user', content: 'x' }], []), /压缩指令必须包含/)
  assert.throws(
    () => compressMessages([{ role: 'user', content: 'x' }], [{ regex: ['['] }]),
    /不是合法正则表达式/,
  )
  const many = Array.from({ length: 513 }, (_, index) => `TAG_${index + 1}_`)
  const save: Record<string, string> = {}
  for (const tag of many) save[tag] = 'x'
  assert.throws(
    () => compressMessages(
      [{ role: 'user', content: 'first' }, { role: 'user', content: 'second' }],
      [{ save }],
    ),
    /压缩字典条目超出上限/,
  )
})

test('responses compressor keeps tool args, outputs, reasoning and the last message intact', () => {
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old PELICAN_鹈鹕 context' }] },
    {
      type: 'function_call',
      call_id: 'c1',
      name: 'f',
      arguments: '{"x":"PELICAN_鹈鹕"}',
    },
    { type: 'function_call_output', call_id: 'c1', output: 'PELICAN_鹈鹕 shell output' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'PELICAN_鹈鹕 reasoning' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'latest PELICAN_鹈鹕' }] },
  ]
  const result = compressResponsesInput(input, [{ regex: ['PELICAN_鹈鹕'] }])
  const out = result.input as Array<Record<string, unknown>>
  assert.equal((out[0].content as Array<Record<string, unknown>>)[0].text, 'old TAG_1_ context')
  assert.equal(out[1].arguments, '{"x":"PELICAN_鹈鹕"}')
  assert.equal(out[2].output, 'PELICAN_鹈鹕 shell output')
  assert.equal(
    (out[3].summary as Array<Record<string, unknown>>)[0].text,
    'PELICAN_鹈鹕 reasoning',
  )
  assert.equal((out[4].content as Array<Record<string, unknown>>)[0].text, 'latest PELICAN_鹈鹕')
  assert.equal(result.dictionary.TAG_1_, 'PELICAN_鹈鹕')
})

test('chat repair pairs tool calls, drops orphans and duplicates, and preserves valid bytes', () => {
  const valid = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant', content: 'done' },
    ],
  })
  const validResult = repairChatCompletions(valid)
  assert.equal(validResult.repaired, valid)
  assert.equal(validResult.changed, false)

  const broken = JSON.stringify({
    model: 'm',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'g', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: 'first' },
      { role: 'tool', tool_call_id: 'c1', content: 'duplicate' },
      { role: 'tool', tool_call_id: 'orphan', content: 'no call' },
    ],
  })
  const brokenResult = repairChatCompletions(broken)
  const repaired = brokenResult.repaired as { messages: Array<Record<string, unknown>> }
  assert.equal(brokenResult.changed, true)
  assert.deepEqual(
    repaired.messages.filter((message) => message.role === 'tool'),
    [{ role: 'tool', tool_call_id: 'c1', content: 'first' }],
  )
  const assistant = repaired.messages.find((message) => message.role === 'assistant') as { tool_calls?: Array<{ id: string }> }
  assert.deepEqual(assistant.tool_calls?.map((call) => call.id), ['c1'])
})

test('responses repair fixes pairing and only rewrites invalid JSON escapes', () => {
  const valid = JSON.stringify({ model: 'm', input: [
    { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
  ] })
  const validResult = repairResponsesJson(valid)
  assert.equal(validResult.repaired, valid)
  assert.equal(validResult.changed, false)

  const broken = JSON.stringify({ model: 'm', input: [
    { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
    { type: 'function_call', call_id: 'c2', name: 'g', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    { type: 'function_call_output', call_id: 'c1', output: 'dup' },
    { type: 'function_call_output', call_id: 'orphan', output: 'no call' },
  ] })
  const brokenResult = repairResponsesJson(broken)
  assert.equal(brokenResult.changed, true)
  const repaired = brokenResult.repaired as string
  const parsed = JSON.parse(repaired) as { input: Array<Record<string, unknown>> }
  assert.deepEqual(parsed.input.map((item) => item.type), ['function_call', 'function_call_output'])
  assert.equal(parsed.input[0].call_id, 'c1')

  const escaped = '{"prompt":"bad\ncontrol\x07"}'
  const escapedResult = repairResponsesJson(escaped)
  assert.equal(escapedResult.changed, true)
  assert.doesNotThrow(() => JSON.parse(escapedResult.repaired as string))
})

test('usage normalization never renders unknown as zero and labels estimates', () => {
  assert.deepEqual(extractChatUsage({}), { confidence: 'unknown' })
  assert.deepEqual(extractChatUsage({ usage: { prompt_tokens: 10, completion_tokens: 5 } }), {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    confidence: 'real',
  })
  assert.deepEqual(extractChatUsage({ usage: { total_tokens: 12, prompt_tokens: 9 } }), {
    inputTokens: 9,
    totalTokens: 12,
    confidence: 'estimated',
  })
  assert.deepEqual(
    extractResponsesUsage({ usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } }),
    { inputTokens: 7, outputTokens: 3, totalTokens: 10, confidence: 'real' },
  )
})

test('usage normalization extracts the last concrete SSE usage object', () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
    'data: {"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
    'data: [DONE]\n\n',
  ]
  assert.deepEqual(extractSseUsage(chunks), {
    inputTokens: 4,
    outputTokens: 2,
    totalTokens: 6,
    confidence: 'real',
  })
  assert.deepEqual(mergeUsage({ confidence: 'unknown' }, { inputTokens: 1, outputTokens: 2, confidence: 'real' }), {
    inputTokens: 1,
    outputTokens: 2,
    confidence: 'real',
  })
})

test('model planner honors explicit and fallback overrides with structured rejections', () => {
  const candidates = [
    candidate({ model: 'a', quality: 1 }),
    candidate({ model: 'b', quality: 3, capabilities: ['coding', 'tool-use', 'long-context'] }),
  ]
  const input: ModelPlannerInput = {
    candidates,
    context: { agentId: 'agent', requiredCapabilities: ['coding'], maxOutputTokens: 2048 },
    explicit: { providerId: 'p1', model: 'a' },
  }
  const explicit = planModel(input)
  assert.equal(explicit.selected.model, 'a')
  assert.equal(explicit.candidates.find((entry) => entry.candidate.model === 'b')?.rejection?.code, 'explicit_override')

  const fallback = planModel({ ...input, explicit: undefined, fallback: { providerId: 'p1', model: 'a' } })
  assert.equal(fallback.selected.model, 'a')
  assert.equal(fallback.candidates.find((entry) => entry.candidate.model === 'b')?.rejection?.code, 'fallback_disallowed')
})

test('model planner filters by capability, context, and budget before ranking by quality', () => {
  const candidates = [
    candidate({ model: 'cheap', quality: 2, capabilities: ['coding'] }),
    candidate({
      model: 'vision',
      quality: 9,
      capabilities: ['coding', 'vision'],
      contextWindow: 1000,
    }),
    candidate({ model: 'expensive', quality: 8, capabilities: ['coding'], costPerMInput: 30, costPerMOutput: 60 }),
  ]
  const result = planModel({
    candidates,
    context: {
      agentId: 'agent',
      requiredCapabilities: ['vision'],
      contextLengthTokens: 500,
      maxOutputTokens: 1024,
      maxUsdPerRequest: 0.01,
    },
  })
  assert.equal(result.selected.model, 'vision')
  const byModel = Object.fromEntries(result.candidates.map((entry) => [entry.candidate.model, entry.rejection?.code]))
  assert.equal(byModel.cheap, 'missing_capability')
  assert.equal(byModel.expensive, 'missing_capability')

  const quality = planModel({
    candidates: [
      candidate({ model: 'low', quality: 1 }),
      candidate({ model: 'high', quality: 5 }),
      candidate({ model: 'mid', quality: 3 }),
    ],
    context: { agentId: 'agent', requiredCapabilities: [] },
  })
  assert.equal(quality.selected.model, 'high')
})

