import type { ProviderErrorCode } from '../shared/providers.ts'

export class ProviderError extends Error {
  readonly revision?: string

  constructor(
    readonly code: ProviderErrorCode,
    message: string,
    readonly statusCode = 400,
    readonly retryAfter?: number,
    revision?: string,
  ) {
    super(message)
    this.name = 'ProviderError'
    this.revision = revision
  }
}

function isLoopback(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return true
  if (!/^127(?:\.\d{1,3}){3}$/.test(host)) return false
  return host.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255)
}

export function normalizeProviderUrl(value: string, allowInsecureHttp = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || value.includes('\0'))
    throw new ProviderError('invalid_url', '请填写有效的供应商 Base URL')
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new ProviderError('invalid_url', 'Base URL 格式无效')
  }
  if (url.username || url.password)
    throw new ProviderError('invalid_url', 'Base URL 不能包含用户名或密码')
  if (url.search || url.hash)
    throw new ProviderError('invalid_url', 'Base URL 不能包含查询参数或片段')
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new ProviderError('invalid_url', 'Base URL 仅支持 HTTPS 或明确允许的 HTTP')
  if (url.protocol === 'http:' && !isLoopback(url.hostname) && !allowInsecureHttp)
    throw new ProviderError('insecure_http', '明文 HTTP 只允许本机地址；远程地址必须显式确认风险')
  if (!url.hostname) throw new ProviderError('invalid_url', 'Base URL 缺少主机名')

  url.hostname = url.hostname.toLowerCase()
  if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80'))
    url.port = ''
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname === '/' ? '' : pathname}`
}

export function providerEndpoint(
  baseUrl: string,
  path: 'models' | 'responses' | 'messages' | 'chat/completions',
) {
  const url = new URL(baseUrl)
  const basePath = url.pathname.replace(/\/+$/, '')
  url.pathname = `${basePath}/${path}`
  return url
}
