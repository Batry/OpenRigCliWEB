import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { PlatformPaths } from './platform-paths.ts'
import type { ProviderProtocol } from '../shared/providers.ts'
import { ProviderError } from './provider-url.ts'

export interface StoredProvider {
  id: string
  displayName: string
  protocol: ProviderProtocol
  baseUrl: string
  catalogAdapter: string
  allowInsecureHttp: boolean
  revision: number
  credentialRevision: number
  lastVerifiedAt?: string
  createdAt: string
  updatedAt: string
}

export interface ProviderChange {
  displayName: string
  protocol: ProviderProtocol
  baseUrl: string
  catalogAdapter: string
  allowInsecureHttp: boolean
}

interface ProviderFile {
  version: 1
  providers: StoredProvider[]
}

export function normalizeRevision(value: unknown) {
  const text = Array.isArray(value) ? value[0] : value
  if (typeof text !== 'string') throw new ProviderError('invalid_request', '缺少供应商配置修订号')
  const normalized = text.trim().replace(/^W\//, '').replace(/^"|"$/g, '')
  if (!/^[1-9]\d{0,14}$/.test(normalized))
    throw new ProviderError('invalid_request', '供应商配置修订号无效')
  return Number(normalized)
}

export class ProviderRegistry {
  constructor(
    private readonly paths: PlatformPaths,
    private readonly file = paths.pathApi.join(paths.config, 'providers.json'),
    private readonly now: () => Date = () => new Date(),
  ) {}

  list(): StoredProvider[] {
    if (!existsSync(this.file)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as ProviderFile
      if (parsed?.version !== 1 || !Array.isArray(parsed.providers)) throw new Error()
      for (const provider of parsed.providers) this.assertStored(provider)
      return parsed.providers.map((provider) => ({ ...provider }))
    } catch (error) {
      if (error instanceof ProviderError) throw error
      throw new ProviderError('credential_store_unavailable', '供应商配置文件格式无效')
    }
  }

  get(id: string) {
    return this.list().find((provider) => provider.id === id)
  }

  require(id: string) {
    const provider = this.get(id)
    if (!provider) throw new ProviderError('not_found', '未找到供应商配置', 404)
    return provider
  }

  create(change: ProviderChange) {
    const providers = this.list()
    const timestamp = this.now().toISOString()
    const provider: StoredProvider = {
      ...change,
      id: randomBytes(12).toString('base64url'),
      revision: 1,
      credentialRevision: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    providers.push(provider)
    this.write(providers)
    return { ...provider }
  }

  update(id: string, expected: unknown, change: ProviderChange) {
    const providers = this.list()
    const index = providers.findIndex((provider) => provider.id === id)
    if (index < 0) throw new ProviderError('not_found', '未找到供应商配置', 404)
    const current = providers[index]
    this.assertRevision(current, expected)
    const unchanged = (Object.keys(change) as (keyof ProviderChange)[]).every(
      (key) => current[key] === change[key],
    )
    if (unchanged) return { ...current }
    const updated: StoredProvider = {
      ...current,
      ...change,
      revision: current.revision + 1,
      lastVerifiedAt: undefined,
      updatedAt: this.now().toISOString(),
    }
    providers[index] = updated
    this.write(providers)
    return { ...updated }
  }

  changeCredential(id: string, expected: unknown, configured: boolean) {
    const providers = this.list()
    const index = providers.findIndex((provider) => provider.id === id)
    if (index < 0) throw new ProviderError('not_found', '未找到供应商配置', 404)
    const current = providers[index]
    this.assertRevision(current, expected)
    if (!configured && current.credentialRevision === 0)
      throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
    const updated: StoredProvider = {
      ...current,
      revision: current.revision + 1,
      credentialRevision: current.credentialRevision + 1,
      lastVerifiedAt: undefined,
      updatedAt: this.now().toISOString(),
    }
    providers[index] = updated
    this.write(providers)
    return { ...updated }
  }

  markVerified(id: string, at: string) {
    const providers = this.list()
    const index = providers.findIndex((provider) => provider.id === id)
    if (index < 0) throw new ProviderError('not_found', '未找到供应商配置', 404)
    providers[index] = { ...providers[index], lastVerifiedAt: at }
    this.write(providers)
    return { ...providers[index] }
  }

  remove(id: string, expected: unknown) {
    const providers = this.list()
    const index = providers.findIndex((provider) => provider.id === id)
    if (index < 0) throw new ProviderError('not_found', '未找到供应商配置', 404)
    this.assertRevision(providers[index], expected)
    const [removed] = providers.splice(index, 1)
    this.write(providers)
    return { ...removed }
  }

  private assertRevision(provider: StoredProvider, expected: unknown) {
    if (normalizeRevision(expected) !== provider.revision)
      throw new ProviderError(
        'conflict',
        `供应商配置已被修改，当前修订为 ${provider.revision}`,
        409,
        undefined,
        String(provider.revision),
      )
  }

  private assertStored(provider: StoredProvider) {
    if (
      !provider ||
      typeof provider.id !== 'string' ||
      !provider.id ||
      typeof provider.displayName !== 'string' ||
      !provider.displayName ||
      !['openai-compatible', 'anthropic-compatible'].includes(provider.protocol) ||
      typeof provider.baseUrl !== 'string' ||
      typeof provider.catalogAdapter !== 'string' ||
      typeof provider.allowInsecureHttp !== 'boolean' ||
      !Number.isSafeInteger(provider.revision) ||
      provider.revision < 1 ||
      !Number.isSafeInteger(provider.credentialRevision) ||
      provider.credentialRevision < 0 ||
      typeof provider.createdAt !== 'string' ||
      typeof provider.updatedAt !== 'string'
    )
      throw new Error()
  }

  private write(providers: StoredProvider[]) {
    const pathApi = this.paths.pathApi
    const directory = pathApi.dirname(this.file)
    const temporary = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(temporary, JSON.stringify({ version: 1, providers } satisfies ProviderFile), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      chmodSync(temporary, 0o600)
      renameSync(temporary, this.file)
      chmodSync(this.file, 0o600)
    } catch {
      throw new ProviderError('credential_store_unavailable', '无法保存供应商配置')
    }
  }
}
