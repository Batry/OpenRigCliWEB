import type { ProviderProtocol } from '../shared/providers.ts'
import type { DiscoveredModel } from './model-catalog.ts'
import { ProviderError, providerEndpoint } from './provider-url.ts'
import type { StoredProvider } from './provider-registry.ts'

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface ProviderAdapter {
  readonly protocol: ProviderProtocol
  readonly catalogAdapter: string
  readonly version: number
  listModels(provider: StoredProvider, apiKey: string): Promise<DiscoveredModel[]>
  testModel(provider: StoredProvider, apiKey: string, modelId: string): Promise<void>
}

interface AdapterOptions {
  fetch?: FetchLike
  timeoutMs?: number
  maxResponseBytes?: number
  maxPages?: number
}

interface JsonResponse {
  value: unknown
  url: URL
}

function record(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError('protocol_mismatch', message)
  return value as Record<string, unknown>
}

const REDACTED = '[REDACTED]'

function redactSecret(value: unknown, secret: string): unknown {
  if (!secret) return value
  if (typeof value === 'string') return value.includes(secret) ? REDACTED : value
  if (Array.isArray(value)) return value.map((item) => redactSecret(item, secret))
  if (!value || typeof value !== 'object') return value

  const sanitized: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const safeKey = key.includes(secret) ? REDACTED : key
    Object.defineProperty(sanitized, safeKey, {
      value: redactSecret(item, secret),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return sanitized
}

function text(value: unknown, maximum: number) {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= maximum && !/[\x00-\x1f]/.test(normalized)
    ? normalized
    : undefined
}

function positiveInteger(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 10_000_000_000
    ? Number(value)
    : undefined
}

function retryAfter(value: string | null) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 86_400)
  const date = Date.parse(value)
  if (!Number.isFinite(date)) return undefined
  return Math.min(Math.max(Math.ceil((date - Date.now()) / 1000), 0), 86_400)
}

function networkCode(error: unknown) {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const value = current as { code?: unknown; cause?: unknown; name?: unknown }
    if (typeof value.code === 'string') return { code: value.code, name: String(value.name ?? '') }
    if (!value.cause) break
    current = value.cause
  }
  return { code: '', name: error instanceof Error ? error.name : '' }
}

function classifyNetworkError(error: unknown, timedOut: boolean, modelRequest: boolean) {
  if (timedOut)
    return new ProviderError(
      modelRequest ? 'timeout_outcome_unknown' : 'timeout',
      modelRequest
        ? '模型请求超时，结果未知，可能已经计费；请先核实供应商记录'
        : '连接供应商超时，请稍后重试',
      modelRequest ? 504 : 408,
    )
  const { code, name } = networkCode(error)
  if (/^(ENOTFOUND|EAI_AGAIN|EAI_FAIL|ENODATA)$/i.test(code))
    return new ProviderError('dns_failed', '无法解析供应商域名', 502)
  if (
    /(?:CERT|TLS|SSL)/i.test(code) ||
    /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|TLS/i.test(name)
  )
    return new ProviderError('tls_failed', '供应商 HTTPS 证书或 TLS 协商失败', 502)
  if (name === 'AbortError' || /TIMEOUT/i.test(code))
    return new ProviderError(
      modelRequest ? 'timeout_outcome_unknown' : 'timeout',
      modelRequest ? '模型请求超时，结果未知，可能已经计费' : '连接供应商超时',
      modelRequest ? 504 : 408,
    )
  return new ProviderError('upstream_failed', '无法连接到供应商，请检查地址和网络', 502)
}

function statusError(status: number, kind: 'models' | 'model', response: Response) {
  if (status === 401) return new ProviderError('auth_failed', 'API Key 无效或已过期', 401)
  if (status === 403) return new ProviderError('permission_denied', '当前账号没有访问该模型目录或模型的权限', 403)
  if (status === 404)
    return kind === 'models'
      ? new ProviderError('catalog_unavailable', '该供应商未提供兼容的模型列表接口，可添加手工模型 ID')
      : new ProviderError('model_not_found', '供应商中未找到指定模型，请检查模型 ID', 404)
  if (status === 429) {
    const after = retryAfter(response.headers.get('retry-after'))
    return new ProviderError('rate_limited', '供应商请求过于频繁，请稍后重试', 429, after)
  }
  if (status === 400 || status === 422)
    return kind === 'model'
      ? new ProviderError('parameter_unsupported', '该模型不接受当前最小测试请求参数', 422)
      : new ProviderError('protocol_mismatch', '供应商拒绝了模型目录请求，请检查协议和 Base URL', 400)
  return new ProviderError('upstream_failed', `供应商暂时不可用（HTTP ${status}）`, 502)
}

abstract class HttpProviderAdapter implements ProviderAdapter {
  abstract readonly protocol: ProviderProtocol
  abstract readonly catalogAdapter: string
  readonly version = 1
  private readonly fetchImpl: FetchLike
  private readonly timeoutMs: number
  private readonly maxResponseBytes: number
  private readonly maxPages: number

  constructor(options: AdapterOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch
    this.timeoutMs = options.timeoutMs ?? 12_000
    this.maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024
    this.maxPages = options.maxPages ?? 20
  }

  protected abstract authHeaders(apiKey: string): Record<string, string>

  async listModels(provider: StoredProvider, apiKey: string): Promise<DiscoveredModel[]> {
    const models = new Map<string, DiscoveredModel>()
    const seenCursors = new Set<string>()
    let url: URL | undefined = providerEndpoint(provider.baseUrl, 'models')
    for (let page = 0; url; page++) {
      if (page >= this.maxPages)
        throw new ProviderError('protocol_mismatch', '模型目录分页超过安全上限')
      const payload = record(
        (
          await this.requestJson(
            url,
            { method: 'GET', headers: this.authHeaders(apiKey) },
            'models',
            apiKey,
          )
        ).value,
        '供应商模型目录不是对象',
      )
      if (!Array.isArray(payload.data))
        throw new ProviderError('protocol_mismatch', '供应商响应不符合模型目录协议')
      for (const raw of payload.data) {
        const model = this.normalizeModel(raw)
        if (!models.has(model.id)) models.set(model.id, model)
      }
      if (payload.has_more !== undefined && typeof payload.has_more !== 'boolean')
        throw new ProviderError('protocol_mismatch', '模型目录分页字段类型无效')
      if (payload.has_more === false) break
      const candidate = payload.has_more === true ? payload.last_id ?? payload.next_cursor : payload.next_cursor
      if (candidate === undefined || candidate === null) {
        if (payload.has_more === true)
          throw new ProviderError('protocol_mismatch', '模型目录声明还有下一页但缺少游标')
        break
      }
      const cursor = text(candidate, 500)
      if (!cursor) throw new ProviderError('protocol_mismatch', '模型目录分页游标无效')
      if (seenCursors.has(cursor))
        throw new ProviderError('protocol_mismatch', '模型目录分页游标重复，已停止读取')
      seenCursors.add(cursor)
      url = new URL(url)
      url.searchParams.set('after', cursor)
    }
    return [...models.values()]
  }

  protected abstract generationRequest(modelId: string): {
    path: 'chat/completions' | 'messages'
    body: Record<string, unknown>
  }

  protected abstract validateGeneration(value: unknown): boolean

  async testModel(provider: StoredProvider, apiKey: string, modelId: string) {
    const request = this.generationRequest(modelId)
    const response = await this.requestJson(
      providerEndpoint(provider.baseUrl, request.path),
      {
        method: 'POST',
        headers: { ...this.authHeaders(apiKey), 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
      },
      'model',
      apiKey,
    )
    if (!this.validateGeneration(response.value))
      throw new ProviderError('protocol_mismatch', '供应商成功响应不符合所声明的生成协议')
  }

  private normalizeModel(raw: unknown): DiscoveredModel {
    const value = record(raw, '模型目录包含无效条目')
    const id = text(value.id, 300)
    if (!id) throw new ProviderError('protocol_mismatch', '模型目录条目缺少有效 ID')
    const displayName =
      text(value.display_name, 300) ?? text(value.name, 300) ?? undefined
    const contextWindow =
      positiveInteger(value.context_window) ?? positiveInteger(value.context_length)
    const maxOutputTokens =
      positiveInteger(value.max_output_tokens) ??
      positiveInteger(value.max_completion_tokens)
    const capabilities = Array.isArray(value.capabilities)
      ? [...new Set(value.capabilities.map((item) => text(item, 80)).filter((item): item is string => !!item))]
      : undefined
    const known = new Set([
      'id',
      'name',
      'display_name',
      'context_window',
      'context_length',
      'max_output_tokens',
      'max_completion_tokens',
      'capabilities',
    ])
    const unknown = Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)))
    return {
      id,
      ...(displayName ? { displayName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(capabilities?.length ? { capabilities } : {}),
      ...(Object.keys(unknown).length ? { metadata: { version: 1, value: unknown } } : {}),
    }
  }

  private async requestJson(
    initialUrl: URL,
    init: RequestInit,
    kind: 'models' | 'model',
    apiKey: string,
  ): Promise<JsonResponse> {
    let current = new URL(initialUrl)
    let headers = new Headers(init.headers)
    let redirects = 0
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      while (true) {
        let response: Response
        try {
          response = await this.fetchImpl(current, {
            ...init,
            headers,
            redirect: 'manual',
            signal: controller.signal,
          })
        } catch (error) {
          throw classifyNetworkError(error, controller.signal.aborted, kind === 'model')
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          if (init.method !== 'GET' || redirects >= 3)
            throw new ProviderError('redirect_blocked', '供应商重定向已阻止，请直接填写最终 Base URL')
          const location = response.headers.get('location')
          if (!location) throw new ProviderError('redirect_blocked', '供应商返回了无目标的重定向')
          let next: URL
          try {
            next = new URL(location, current)
          } catch {
            throw new ProviderError('redirect_blocked', '供应商返回了无效重定向地址')
          }
          if (
            !['https:', 'http:'].includes(next.protocol) ||
            next.username ||
            next.password
          )
            throw new ProviderError('redirect_blocked', '供应商重定向目标不安全，已阻止')
          if (next.origin !== current.origin) headers = new Headers({ accept: 'application/json' })
          current = next
          redirects += 1
          continue
        }
        if (!response.ok) throw statusError(response.status, kind, response)
        const bytes = await this.readLimited(response, controller)
        let value: unknown
        try {
          value = JSON.parse(new TextDecoder().decode(bytes))
        } catch {
          throw new ProviderError('protocol_mismatch', '供应商响应不是有效 JSON')
        }
        return { value: redactSecret(value, apiKey), url: current }
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error
      throw classifyNetworkError(error, controller.signal.aborted, kind === 'model')
    } finally {
      clearTimeout(timer)
    }
  }

  private async readLimited(response: Response, controller: AbortController) {
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > this.maxResponseBytes)
      throw new ProviderError('protocol_mismatch', '供应商响应体超过安全上限')
    if (!response.body) return new Uint8Array()
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        total += part.value.byteLength
        if (total > this.maxResponseBytes) {
          controller.abort()
          await reader.cancel()
          throw new ProviderError('protocol_mismatch', '供应商响应体超过安全上限')
        }
        chunks.push(part.value)
      }
    } finally {
      reader.releaseLock()
    }
    const result = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      result.set(chunk, offset)
      offset += chunk.byteLength
    }
    return result
  }
}

export class OpenAICompatibleAdapter extends HttpProviderAdapter {
  readonly protocol = 'openai-compatible' as const
  readonly catalogAdapter = 'openai-models-v1'

  protected authHeaders(apiKey: string) {
    return { accept: 'application/json', authorization: `Bearer ${apiKey}` }
  }

  protected generationRequest(modelId: string) {
    return {
      path: 'chat/completions' as const,
      body: {
        model: modelId,
        max_tokens: 1,
        stream: false,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      },
    }
  }

  protected validateGeneration(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const choices = (value as Record<string, unknown>).choices
    return Array.isArray(choices) && choices.length > 0
  }
}

export class AnthropicCompatibleAdapter extends HttpProviderAdapter {
  readonly protocol = 'anthropic-compatible' as const
  readonly catalogAdapter = 'anthropic-models-v1'

  protected authHeaders(apiKey: string) {
    return {
      accept: 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    }
  }

  protected generationRequest(modelId: string) {
    return {
      path: 'messages' as const,
      body: {
        model: modelId,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      },
    }
  }

  protected validateGeneration(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const message = value as Record<string, unknown>
    return Array.isArray(message.content) && (message.type === 'message' || typeof message.type !== 'string')
  }
}

export class ProviderAdapterRegistry {
  constructor(readonly adapters: ProviderAdapter[] = defaultProviderAdapters()) {}

  forProtocol(protocol: ProviderProtocol) {
    const adapter = this.adapters.find((candidate) => candidate.protocol === protocol)
    if (!adapter) throw new ProviderError('protocol_mismatch', '当前版本不支持该供应商协议')
    return adapter
  }

  byName(protocol: ProviderProtocol, name: string) {
    const adapter = this.adapters.find(
      (candidate) => candidate.protocol === protocol && candidate.catalogAdapter === name,
    )
    if (!adapter) throw new ProviderError('protocol_mismatch', '供应商目录适配器不受支持')
    return adapter
  }
}

export function defaultProviderAdapters(options: AdapterOptions = {}) {
  return [new OpenAICompatibleAdapter(options), new AnthropicCompatibleAdapter(options)]
}
