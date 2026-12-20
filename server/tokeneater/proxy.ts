import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { compressMessages, compressResponsesInput } from './context-compressor.ts'
import { repairChatCompletions, repairResponsesJson } from './request-repair.ts'
import type { NormalizedUsage } from './types.ts'
import type { UsageLedger } from './usage-ledger.ts'
import { extractChatUsage, extractResponsesUsage, extractSseUsage } from './usage-normalizer.ts'

const defaultMaximumRequestBodyBytes = 8 * 1024 * 1024
const defaultMaximumResponseBodyBytes = 32 * 1024 * 1024

type RuntimeSnapshot = {
  id: string
  protocol: 'openai-compatible' | 'anthropic-compatible'
  baseUrl: string
}

export interface TokenProxyProviders {
  runtimeSnapshot(
    id: string,
    providerRevision: number,
    credentialRevision: number,
  ): Promise<RuntimeSnapshot>
  runtimeSecret(
    id: string,
    providerRevision: number,
    credentialRevision: number,
  ): Promise<string>
}

export interface TokenProxyServerOptions {
  providers: TokenProxyProviders
  ledger?: UsageLedger
  fetchImpl?: typeof fetch
  host?: string
  port?: number
  now?: () => Date
  compression?: {
    enabled?: boolean
    instructions?: unknown
  }
  maximumRequestBodyBytes?: number
  maximumResponseBodyBytes?: number
}

export interface TokenProxyInfo {
  host: string
  port: number
  baseUrlFor(providerId: string, providerRevision: number, credentialRevision: number): string
}

const requestIdPattern = /^[A-Za-z0-9._:-]{1,200}$/

function statusText(status: number) {
  return `${status}`
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.end(JSON.stringify(value))
}

function upstreamAuth(protocol: RuntimeSnapshot['protocol'], secret: string): Record<string, string> {
  return protocol === 'openai-compatible'
    ? { authorization: `Bearer ${secret}` }
    : { 'x-api-key': secret, 'anthropic-version': '2023-06-01' }
}

function safeHeaderValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value
}

function requestType(path: string) {
  const normalized = path.replace(/\/+$/, '').toLowerCase()
  if (normalized.endsWith('/chat/completions')) return 'chat' as const
  if (normalized.endsWith('/responses')) return 'responses' as const
  if (normalized.endsWith('/models')) return 'models' as const
  return 'other' as const
}

function parseInteger(value: string) {
  if (!/^[1-9]\d{0,14}$/.test(value)) return undefined
  return Number(value)
}

function collectBody(request: IncomingMessage, maximumBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    request.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maximumBytes) {
        reject(new Error('请求正文超出上限'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

function upstreamUrl(baseUrl: string, path: string, search: string) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const target = path.startsWith('/') ? path.slice(1) : path
  return new URL(`${target}${search ? `?${search}` : ''}`, base)
}

function prepareBody(
  type: ReturnType<typeof requestType>,
  raw: Buffer,
  compression: TokenProxyServerOptions['compression'],
): Buffer {
  if (type === 'other' || type === 'models') return raw
  if (raw.length === 0) return raw
  const text = raw.toString('utf8')
  if (type === 'chat') {
    const repaired = repairChatCompletions(text)
    if (!compression?.enabled || compression.instructions === undefined || compression.instructions === null) {
      return repaired.changed ? Buffer.from(JSON.stringify(repaired.repaired)) : raw
    }
    const parsed = JSON.parse(typeof repaired.repaired === 'string' ? repaired.repaired : JSON.stringify(repaired.repaired)) as Record<string, unknown>
    const compressed = compressMessages(parsed.messages, compression.instructions)
    return Buffer.from(JSON.stringify({ ...parsed, messages: compressed.messages }))
  }
  const repaired = repairResponsesJson(text)
  if (!compression?.enabled || compression.instructions === undefined || compression.instructions === null)
    return Buffer.from(repaired.repaired as string)
  const parsed = JSON.parse(repaired.repaired as string) as Record<string, unknown>
  const compressed = compressResponsesInput(parsed.input, compression.instructions)
  return Buffer.from(JSON.stringify({ ...parsed, input: compressed.input }))
}

function usageFor(
  type: ReturnType<typeof requestType>,
  contentType: string,
  body: Buffer,
): NormalizedUsage {
  if (body.length === 0) return { confidence: 'unknown' }
  const text = body.toString('utf8')
  if (type === 'chat') {
    try {
      const parsed = JSON.parse(text) as unknown
      const usage = extractChatUsage(parsed)
      if (usage.confidence !== 'unknown') return usage
    } catch {
      // Fall through to SSE extraction for streaming Chat responses.
    }
  }
  if (type === 'responses') {
    try {
      const parsed = JSON.parse(text) as unknown
      return extractResponsesUsage(parsed)
    } catch {
      return { confidence: 'unknown' }
    }
  }
  if (contentType.toLowerCase().includes('text/event-stream') || text.includes('data:')) {
    return extractSseUsage([text])
  }
  return { confidence: 'unknown' }
}

function requestIdFor(request: IncomingMessage, body: Buffer, now: string) {
  const provided = safeHeaderValue(request.headers['x-openrigweb-request-id'])
  if (provided && requestIdPattern.test(provided)) return provided
  return createHash('sha256')
    .update(`${request.method ?? 'GET'}\n${request.url ?? ''}\n${now}\n${body.toString('base64')}`)
    .digest('hex')
}

export class TokenProxyServer {
  private server?: Server
  private started = false
  private closing = false
  private closed = false
  private boundPort?: number
  private readonly maximumRequestBodyBytes: number
  private readonly maximumResponseBodyBytes: number
  private readonly host: string

  constructor(private readonly options: TokenProxyServerOptions) {
    if (!options.providers) throw new Error('缺少供应商服务')
    this.host = options.host ?? '127.0.0.1'
    this.maximumRequestBodyBytes = options.maximumRequestBodyBytes ?? defaultMaximumRequestBodyBytes
    this.maximumResponseBodyBytes = options.maximumResponseBodyBytes ?? defaultMaximumResponseBodyBytes
  }

  async start(): Promise<TokenProxyInfo> {
    if (this.closed) throw new Error('Token 代理已关闭')
    if (this.started) return this.info()
    const server = createServer((request, response) => void this.handle(request, response))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port ?? 0, this.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('Token 代理未能绑定到端口')
    this.boundPort = address.port
    this.started = true
    return this.info()
  }

  info(): TokenProxyInfo {
    if (!this.started || this.boundPort === undefined)
      throw new Error('Token 代理尚未启动')
    return {
      host: this.host,
      port: this.boundPort,
      baseUrlFor: (providerId, providerRevision, credentialRevision) =>
        `http://${this.host}:${this.boundPort}/tokeneater/v1/${providerId}/${providerRevision}/${credentialRevision}`,
    }
  }

  async close() {
    if (this.closed) return
    this.closing = true
    const server = this.server
    this.server = undefined
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    this.closed = true
    this.started = false
  }

  async handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('x-content-type-options', 'nosniff')
    if (this.closing || this.closed) return json(response, 503, { error: '代理正在关闭' })
    const prefix = '/tokeneater/v1/'
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? this.host}`)
    if (!url.pathname.startsWith(prefix))
      return json(response, 404, { error: '未找到' })
    const rest = url.pathname.slice(prefix.length)
    const segments = rest.split('/')
    const [providerId, providerRevisionText, credentialRevisionText] = segments
    const providerRevision = parseInteger(providerRevisionText ?? '')
    const credentialRevision = parseInteger(credentialRevisionText ?? '')
    if (!providerId || !/^[A-Za-z0-9_-]{1,100}$/.test(providerId) || providerRevision === undefined || credentialRevision === undefined)
      return json(response, 400, { error: '无效的供应商身份' })
    const upstreamPath = `/${segments.slice(3).join('/')}` || '/'

    let body: Buffer
    try {
      body = await collectBody(request, this.maximumRequestBodyBytes)
    } catch {
      return json(response, 413, { error: '请求正文超出上限' })
    }

    const snapshot = await this.options.providers
      .runtimeSnapshot(providerId, providerRevision, credentialRevision)
      .catch(() => undefined)
    if (!snapshot) return json(response, 401, { error: '供应商身份无效或已过期' })
    const secret = await this.options.providers
      .runtimeSecret(providerId, providerRevision, credentialRevision)
      .catch(() => undefined)
    if (!secret) return json(response, 401, { error: '供应商凭据不可用' })

    const type = requestType(upstreamPath)
    let prepared: Buffer
    try {
      prepared = prepareBody(type, body, this.options.compression)
    } catch (error) {
      return json(response, 400, { error: `请求修复失败：${error instanceof Error ? error.message : '未知错误'}` })
    }

    const auth = upstreamAuth(snapshot.protocol, secret)
    const headers: Record<string, string> = {
      ...auth,
      'content-type': safeHeaderValue(request.headers['content-type']) ?? 'application/json',
      accept: safeHeaderValue(request.headers.accept) ?? 'application/json',
    }
    const now = (this.options.now ?? (() => new Date()))()
    const requestId = requestIdFor(request, prepared, now.toISOString())
    const model = safeHeaderValue(request.headers['x-openrigweb-model']) ?? 'unknown'
    const upstream = upstreamUrl(snapshot.baseUrl, upstreamPath, url.searchParams.toString())

    let upstreamResponse: Response
    try {
      upstreamResponse = await (this.options.fetchImpl ?? fetch)(upstream, {
        method: request.method ?? 'GET',
        headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : new Uint8Array(prepared),
        redirect: 'manual',
      })
    } catch {
      return json(response, 502, { error: '无法连接供应商' })
    }
    if (upstreamResponse.status >= 300 && upstreamResponse.status < 400)
      return json(response, 502, { error: '供应商返回了不被允许的重定向' })

    const contentType = upstreamResponse.headers.get('content-type') ?? 'application/json'
    if (contentType.toLowerCase().includes('text/event-stream') && upstreamResponse.body) {
      await this.streamUpstream(
        request,
        response,
        upstreamResponse,
        type,
        providerId,
        model,
        requestId,
        now,
      )
      return
    }

    const upstreamBody = Buffer.from(await upstreamResponse.arrayBuffer())
    if (upstreamBody.length > this.maximumResponseBodyBytes)
      return json(response, 502, { error: '供应商响应超出上限' })
    const usage = usageFor(type, contentType, upstreamBody)
    try {
      this.options.ledger?.record({
        subscriptionKey: `provider:${providerId}`,
        requestId,
        providerId,
        model,
        recordedAt: now.toISOString(),
        usage,
      })
    } catch {
      // Ledger failure must not fail a live model request.
    }

    response.statusCode = upstreamResponse.status
    response.setHeader('content-type', contentType)
    response.setHeader('cache-control', 'no-store')
    const retryAfter = upstreamResponse.headers.get('retry-after')
    if (retryAfter) response.setHeader('retry-after', retryAfter)
    response.end(upstreamBody)
  }

  private async streamUpstream(
    request: IncomingMessage,
    response: ServerResponse,
    upstream: Response,
    type: ReturnType<typeof requestType>,
    providerId: string,
    model: string,
    requestId: string,
    now: Date,
  ) {
    response.statusCode = upstream.status
    response.setHeader('content-type', upstream.headers.get('content-type') ?? 'text/event-stream')
    response.setHeader('cache-control', 'no-store')
    const chunks: Buffer[] = []
    let bytes = 0
    const controller = new AbortController()
    const abort = () => controller.abort()
    request.once('aborted', abort)
    request.once('close', abort)
    try {
      const body = upstream.body as AsyncIterable<Uint8Array> | null
      if (!body) {
        response.end()
        return
      }
      for await (const chunk of body) {
        const buffer = Buffer.from(chunk)
        bytes += buffer.length
        if (bytes > this.maximumResponseBodyBytes) {
          response.destroy()
          return
        }
        chunks.push(buffer)
        response.write(buffer)
      }
      response.end()
      const captured = Buffer.concat(chunks)
      const usage = extractSseUsage([captured.toString('utf8')])
      try {
        this.options.ledger?.record({
          subscriptionKey: `provider:${providerId}`,
          requestId,
          providerId,
          model,
          recordedAt: now.toISOString(),
          usage,
        })
      } catch {
        // Ledger failure must not fail a live model request.
      }
    } finally {
      request.off('aborted', abort)
      request.off('close', abort)
      if (!response.writableEnded) response.end()
    }
  }
}

