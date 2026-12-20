import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type {
  ModelDescriptor,
  ProviderCatalog,
  ProviderErrorCode,
} from '../shared/providers.ts'
import type { PlatformPaths } from './platform-paths.ts'
import type { StoredProvider } from './provider-registry.ts'
import { ProviderError } from './provider-url.ts'

export interface DiscoveredModel {
  id: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  capabilities?: string[]
  metadata?: { version: 1; value: Record<string, unknown> }
}

interface CachedCatalog {
  version: 1
  providerId: string
  key: string
  models: ModelDescriptor[]
  refreshedAt?: string
  lastError?: ProviderCatalog['lastError']
}

interface ManualFiles {
  version: 1
  providers: Record<string, string[]>
}

function catalogKey(provider: StoredProvider, adapterVersion: number) {
  return JSON.stringify([
    provider.id,
    provider.protocol,
    provider.baseUrl,
    provider.catalogAdapter,
    adapterVersion,
    provider.revision,
  ])
}

function validText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x1f]/.test(value)
}

function validDescriptor(value: ModelDescriptor): boolean {
  return (
    validText(value.id, 300) &&
    (value.source === 'provider' || value.source === 'manual') &&
    validText(value.providerRevision, 32) &&
    (value.displayName === undefined || validText(value.displayName, 300)) &&
    (value.contextWindow === undefined ||
      (Number.isSafeInteger(value.contextWindow) && value.contextWindow > 0)) &&
    (value.maxOutputTokens === undefined ||
      (Number.isSafeInteger(value.maxOutputTokens) && value.maxOutputTokens > 0)) &&
    (value.capabilities === undefined ||
      (Array.isArray(value.capabilities) && value.capabilities.every((item) => validText(item, 80))))
  )
}

export class ModelCatalog {
  constructor(
    private readonly paths: PlatformPaths,
    private readonly now: () => Date = () => new Date(),
    private readonly ttlMs = 15 * 60_000,
    private readonly directory = paths.pathApi.join(paths.cache, 'providers'),
    private readonly manualFile = paths.pathApi.join(paths.config, 'manual-models.json'),
  ) {}

  get(provider: StoredProvider, adapterVersion: number, query = ''): ProviderCatalog {
    const cached = this.readCache(provider, adapterVersion)
    const stale = !cached?.refreshedAt || this.isStale(cached)
    const providerModels = cached?.models ?? []
    const manual = this.readManual(provider.id).map(
      (id): ModelDescriptor => ({
        id,
        source: 'manual',
        providerRevision: String(provider.revision),
      }),
    )
    const merged = new Map<string, ModelDescriptor>()
    for (const model of providerModels) merged.set(model.id, model)
    for (const model of manual) if (!merged.has(model.id)) merged.set(model.id, model)
    const normalizedQuery = query.trim().toLocaleLowerCase()
    const models = [...merged.values()].filter(
      (model) =>
        !normalizedQuery ||
        model.id.toLocaleLowerCase().includes(normalizedQuery) ||
        model.displayName?.toLocaleLowerCase().includes(normalizedQuery),
    )
    return {
      providerId: provider.id,
      providerRevision: String(provider.revision),
      models,
      ...(cached?.refreshedAt ? { refreshedAt: cached.refreshedAt } : {}),
      stale,
      ...(cached?.lastError ? { lastError: cached.lastError } : {}),
    }
  }

  saveSuccess(provider: StoredProvider, adapterVersion: number, discovered: DiscoveredModel[]) {
    const timestamp = this.now().toISOString()
    const unique = new Map<string, ModelDescriptor>()
    for (const model of discovered) {
      const descriptor: ModelDescriptor = {
        ...model,
        source: 'provider',
        fetchedAt: timestamp,
        providerRevision: String(provider.revision),
      }
      if (!validDescriptor(descriptor))
        throw new ProviderError('protocol_mismatch', '供应商返回了无效的模型信息')
      unique.set(descriptor.id, descriptor)
    }
    const cached: CachedCatalog = {
      version: 1,
      providerId: provider.id,
      key: catalogKey(provider, adapterVersion),
      models: [...unique.values()],
      refreshedAt: timestamp,
    }
    this.writeCache(provider.id, cached)
    return cached
  }

  saveFailure(
    provider: StoredProvider,
    adapterVersion: number,
    error: { code: ProviderErrorCode; message: string; retryAfter?: number },
  ) {
    const existing = this.readCache(provider, adapterVersion)
    const cached: CachedCatalog = {
      version: 1,
      providerId: provider.id,
      key: catalogKey(provider, adapterVersion),
      models: existing?.models ?? [],
      ...(existing?.refreshedAt ? { refreshedAt: existing.refreshedAt } : {}),
      lastError: {
        code: error.code,
        message: error.message,
        at: this.now().toISOString(),
        ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
      },
    }
    this.writeCache(provider.id, cached)
  }

  addManual(provider: StoredProvider, modelId: string) {
    if (!validText(modelId, 200) || /\s/.test(modelId))
      throw new ProviderError('invalid_request', '模型 ID 必须为 1–200 个不含空白的字符')
    const manuals = this.readManuals()
    const current = manuals.providers[provider.id] ?? []
    if (!current.includes(modelId)) {
      manuals.providers[provider.id] = [...current, modelId]
      this.writeManuals(manuals)
    }
  }

  invalidate(providerId: string) {
    rmSync(this.cacheFile(providerId), { force: true })
  }

  removeProvider(providerId: string) {
    this.invalidate(providerId)
    const manuals = this.readManuals()
    if (!(providerId in manuals.providers)) return
    delete manuals.providers[providerId]
    this.writeManuals(manuals)
  }

  private cacheFile(providerId: string) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(providerId))
      throw new ProviderError('invalid_request', '无效的供应商 ID')
    return this.paths.pathApi.join(this.directory, `${providerId}.json`)
  }

  private readCache(provider: StoredProvider, adapterVersion: number): CachedCatalog | undefined {
    const file = this.cacheFile(provider.id)
    if (!existsSync(file)) return undefined
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as CachedCatalog
      if (
        value?.version !== 1 ||
        value.providerId !== provider.id ||
        value.key !== catalogKey(provider, adapterVersion) ||
        !Array.isArray(value.models) ||
        !value.models.every(validDescriptor)
      )
        return undefined
      return value
    } catch {
      return undefined
    }
  }

  private isStale(cached: CachedCatalog) {
    const fetched = Date.parse(cached.refreshedAt ?? '')
    return !Number.isFinite(fetched) || this.now().getTime() - fetched >= this.ttlMs
  }

  private readManuals(): ManualFiles {
    if (!existsSync(this.manualFile)) return { version: 1, providers: {} }
    try {
      const value = JSON.parse(readFileSync(this.manualFile, 'utf8')) as ManualFiles
      if (value?.version !== 1 || !value.providers || Array.isArray(value.providers)) throw new Error()
      for (const [provider, models] of Object.entries(value.providers))
        if (
          !/^[A-Za-z0-9_-]{1,100}$/.test(provider) ||
          !Array.isArray(models) ||
          !models.every((model) => validText(model, 200) && !/\s/.test(model))
        )
          throw new Error()
      return value
    } catch {
      throw new ProviderError('credential_store_unavailable', '手工模型配置文件格式无效')
    }
  }

  private readManual(providerId: string) {
    return this.readManuals().providers[providerId] ?? []
  }

  private writeCache(providerId: string, value: CachedCatalog) {
    const file = this.cacheFile(providerId)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.atomicJson(file, value)
  }

  private writeManuals(value: ManualFiles) {
    this.atomicJson(this.manualFile, value)
  }

  private atomicJson(file: string, value: unknown) {
    const pathApi = this.paths.pathApi
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      mkdirSync(pathApi.dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      chmodSync(temporary, 0o600)
      renameSync(temporary, file)
      chmodSync(file, 0o600)
    } catch {
      throw new ProviderError('credential_store_unavailable', '无法保存模型目录')
    }
  }
}
