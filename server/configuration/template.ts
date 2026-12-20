const variableRoots = new Set(['task', 'project', 'run', 'node', 'inputs', 'artifacts'])
const pathPattern = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/i
const tokenPattern = /\{\{\s*([^{}]+?)\s*\}\}/g
const maximumPromptBytes = 256 * 1024

export class PromptTemplateError extends Error {}

export interface RenderedTemplate {
  rendered: string
  variables: string[]
}

export function validateVariableName(name: string) {
  const normalized = name.trim()
  if (!pathPattern.test(normalized)) throw new PromptTemplateError(`无效的 Prompt 变量：${name}`)
  if (normalized.split('.').some((part) => ['__proto__', 'prototype', 'constructor'].includes(part)))
    throw new PromptTemplateError(`禁止访问 Prompt 变量：${name}`)
  if (!variableRoots.has(normalized.split('.')[0]))
    throw new PromptTemplateError(`Prompt 不允许读取变量：${name}`)
  return normalized
}

export function promptVariables(source: string): string[] {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > maximumPromptBytes)
    throw new PromptTemplateError('Prompt 必须是小于 256 KiB 的 UTF-8 Markdown')
  if (source.includes('\0')) throw new PromptTemplateError('Prompt 不能包含空字节')

  const names = new Set<string>()
  for (const match of source.matchAll(tokenPattern)) names.add(validateVariableName(match[1]))
  const outsideTokens = source.replace(tokenPattern, '')
  if (outsideTokens.includes('{{') || outsideTokens.includes('}}'))
    throw new PromptTemplateError('Prompt 模板语法无效；只支持 {{ variable.name }} 形式')
  return [...names].sort()
}

export function renderPrompt(source: string, values: Record<string, string>): RenderedTemplate {
  if (typeof source !== 'string' || Buffer.byteLength(source, 'utf8') > maximumPromptBytes)
    throw new PromptTemplateError('Prompt 必须是小于 256 KiB 的 UTF-8 Markdown')
  if (source.includes('\0')) throw new PromptTemplateError('Prompt 不能包含空字节')

  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== 'string' || value.length > 64 * 1024 || value.includes('\0'))
      throw new PromptTemplateError(`Prompt 变量 ${key} 必须是小于 64 KiB 的文本`)
    normalized[validateVariableName(key)] = value
  }

  const outsideTokens = source.replace(tokenPattern, '')
  if (outsideTokens.includes('{{') || outsideTokens.includes('}}'))
    throw new PromptTemplateError('Prompt 模板语法无效；只支持 {{ variable.name }} 形式')

  const used = new Set<string>()
  const missing: string[] = []
  const rendered = source.replace(tokenPattern, (_, raw: string) => {
    const name = validateVariableName(raw)
    used.add(name)
    if (!Object.hasOwn(normalized, name)) {
      missing.push(name)
      return ''
    }
    return normalized[name]
  })
  if (missing.length)
    throw new PromptTemplateError(`缺少 Prompt 变量：${[...new Set(missing)].sort().join('、')}`)
  return { rendered, variables: [...used].sort() }
}
