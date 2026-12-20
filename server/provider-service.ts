import type {
  CredentialBroker,
  CredentialLeaseIdentity,
  CredentialStore,
  IssuedStructuredLease,
} from './credentials.ts'
import { credentialSecret } from './credentials.ts'
import { ModelCatalog } from './model-catalog.ts'
import type { PlatformPaths } from './platform-paths.ts'
import {
  ProviderAdapterRegistry,
  defaultProviderAdapters,
  type ProviderAdapter,
} from './provider-adapters.ts'
import { ProviderRegistry, normalizeRevision, type StoredProvider } from './provider-registry.ts'
import { ProviderError, normalizeProviderUrl } from './provider-url.ts'
import type {
  AgentModelBinding,
  CredentialStoreInfo,
  ModelDescriptor,
  ProviderCatalog,
  ProviderDiagnostics,
  ProviderProtocol,
  ProviderTestResult,
  ProviderView,
} from '../shared/providers.ts'
import type { ModelCandidate, ModelCapability } from './tokeneater/types.ts'

export interface ProviderCreateInput {
  displayName?: unknown
  protocol?: unknown
  baseUrl?: unknown
  allowInsecureHttp?: unknown
  catalogAdapter?: unknown
}

export type ProviderUpdateInput = ProviderCreateInput

export interface RuntimeProviderSnapshot {
  id: string
  displayName: string
  protocol: ProviderProtocol
  baseUrl: string
  revision: number
  credentialRevision: number
}

export interface RuntimeCredentialLeaseRequest {
  audience: string
  identity: CredentialLeaseIdentity
}

export interface AgentModelBindingRequest {
  providerId: string
  model: string
  reasoningEffort?: string
}

interface ProviderServiceOptions {
  now?: () => Date
  catalogTtlMs?: number
  adapters?: ProviderAdapterRegistry
  catalog?: ModelCatalog
  registry?: ProviderRegistry
}

function displayName(value: unknown) {
  if (typeof value !== 'string') throw new ProviderError('invalid_request', '请填写供应商名称')
  const normalized = value.trim()
  if (!normalized || normalized.length > 80 || /[\x00-\x1f\x7f]/.test(normalized))
    throw new ProviderError('invalid_request', '供应商名称必须为 1–80 个可显示字符')
  return normalized
}

function protocol(value: unknown): ProviderProtocol {
  if (value !== 'openai-compatible' && value !== 'anthropic-compatible')
    throw new ProviderError('invalid_request', '请选择受支持的供应商协议')
  return value
}

function insecureFlag(value: unknown, fallback = false) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ProviderError('invalid_request', 'HTTP 风险确认字段无效')
  return value
}

function modelId(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 300 ||
    /[\x00-\x1f\x7f]/.test(value) ||
    /\s/.test(value)
  )
    throw new ProviderError('invalid_request', '模型 ID 必须为 1–300 个不含空白的字符')
  return value
}

function optionalReasoningEffort(value: unknown) {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 30 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new ProviderError('invalid_request', '推理强度必须为 1–30 个可显示字符')
  return value
}

function normalizeError(error: unknown) {
  if (error instanceof ProviderError) return error
  return new ProviderError('upstream_failed', '供应商操作失败，详细信息未返回以避免泄露密钥', 502)
}

const plannerCapabilities = new Set<ModelCapability>([
  'reasoning',
  'coding',
  'vision',
  'tool-use',
  'long-context',
  'fast',
])

function numberFromMetadata(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function candidateFor(provider: StoredProvider, descriptor: ModelDescriptor): ModelCandidate {
  const metadata = descriptor.metadata?.value ?? {}
  return {
    providerId: provider.id,
    model: descriptor.id,
    ...(descriptor.contextWindow === undefined ? {} : { contextWindow: descriptor.contextWindow }),
    ...(descriptor.maxOutputTokens === undefined ? {} : { maxOutputTokens: descriptor.maxOutputTokens }),
    capabilities: (descriptor.capabilities ?? [])
      .filter((capability): capability is ModelCapability => plannerCapabilities.has(capability as ModelCapability)),
    quality: numberFromMetadata(metadata.quality) ?? 1,
    speed: numberFromMetadata(metadata.speed) ?? 1,
    ...(numberFromMetadata(metadata.costPerMInput) === undefined ? {} : { costPerMInput: numberFromMetadata(metadata.costPerMInput) }),
    ...(numberFromMetadata(metadata.costPerMOutput) === undefined ? {} : { costPerMOutput: numberFromMetadata(metadata.costPerMOutput) }),
  }
}

function testFailure(error: ProviderError, kind: 'metadata' | 'model'): ProviderTestResult {
  return {
    ok: false,
    kind,
    code: error.code,
    message: error.message,
    ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
  }
}

export class ProviderService {
  private readonly registry: ProviderRegistry
  private readonly catalog: ModelCatalog
  private readonly adapters: ProviderAdapterRegistry
  private readonly now: () => Date
  private writes: Promise<void> = Promise.resolve()
  readonly credentialStore: CredentialStore

  constructor(
    paths: PlatformPaths,
    credentialStore: CredentialStore,
    options: ProviderServiceOptions = {},
  ) {
    this.credentialStore = credentialStore
    this.now = options.now ?? (() => new Date())
    this.registry = options.registry ?? new ProviderRegistry(paths, undefined, this.now)
    this.catalog =
      options.catalog ??
      new ModelCatalog(paths, this.now, options.catalogTtlMs ?? 15 * 60_000)
    this.adapters = options.adapters ?? new ProviderAdapterRegistry(defaultProviderAdapters())
  }

  get storeInfo(): CredentialStoreInfo {
    return this.credentialStore.info
  }

  async list(): Promise<{ providers: ProviderView[]; credentialStore: CredentialStoreInfo }> {
    const providers = await Promise.all(this.registry.list().map((provider) => this.view(provider)))
    return { providers, credentialStore: this.storeInfo }
  }

  async get(id: string) {
    return this.view(this.registry.require(id))
  }

  // This is the service-internal boundary for launch planning and the local
  // runtime bridge. It deliberately has no HTTP route and never returns a key.
  runtimeSnapshot(id: string, expectedRevision: number, expectedCredentialRevision: number) {
    return this.exclusive(async () => {
      const provider = this.registry.require(id)
      this.assertRuntimeRevisions(provider, expectedRevision, expectedCredentialRevision)
      if (provider.credentialRevision === 0)
        throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
      return this.runtimeView(provider)
    })
  }

  // Resolve a run's model choice entirely on the server. Model discovery and
  // manual entries are both authoritative; the catalog is never refreshed
  // here, because resolving a binding must not make a paid upstream request.
  resolveAgentModelBinding(request: AgentModelBindingRequest): Promise<AgentModelBinding> {
    return this.exclusive(async () => {
      const provider = this.registry.require(request.providerId)
      const adapter = this.adapter(provider)
      const requestedModel = modelId(request.model)
      const reasoningEffort = optionalReasoningEffort(request.reasoningEffort)
      if (!this.credentialStore.info.available)
        throw new ProviderError(
          'credential_store_unavailable',
          this.credentialStore.info.message,
        )
      if (provider.credentialRevision === 0 || !(await this.hasCredential(provider)))
        throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
      const catalog = this.catalog.get(provider, adapter.version)
      if (!catalog.models.some((model) => model.id === requestedModel))
        throw new ProviderError(
          'model_not_found',
          `模型 ${requestedModel} 不在该供应商的已发现或手工模型列表中`,
        )
      return {
        providerId: provider.id,
        providerRevision: provider.revision,
        credentialRevision: provider.credentialRevision,
        model: requestedModel,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      }
    })
  }

  /**
   * Enumerate planner candidates without making any upstream request. Only
   * providers with a stored credential are considered; cost, quality and speed
   * come from cached or manual model metadata, so missing data stays unknown.
   */
  listPlannerCandidates(): Promise<ModelCandidate[]> {
    return this.exclusive(async () => {
      const candidates: ModelCandidate[] = []
      for (const provider of this.registry.list()) {
        if (provider.credentialRevision === 0 || !(await this.hasCredential(provider))) continue
        const catalog = this.catalog.get(provider, this.adapter(provider).version)
        for (const model of catalog.models) candidates.push(candidateFor(provider, model))
      }
      return candidates
    })
  }

  runtimeSecret(id: string, expectedRevision: number, expectedCredentialRevision: number) {
    return this.exclusive(async () => {
      const provider = this.registry.require(id)
      this.assertRuntimeRevisions(provider, expectedRevision, expectedCredentialRevision)
      const secret = await this.secret(provider)
      // A second check narrows the window in which an external registry edit
      // could pair a key read with stale non-secret provider settings.
      const current = this.registry.require(id)
      this.assertRuntimeRevisions(current, expectedRevision, expectedCredentialRevision)
      return secret
    })
  }

  // The bridge and launcher use this boundary so credential-reference layout
  // stays private to ProviderService. Issuing a lease never reads or exposes
  // the secret; redemption rechecks both revisions around the store read.
  issueRuntimeCredentialLease(
    broker: Pick<CredentialBroker, 'issueStructured'>,
    request: RuntimeCredentialLeaseRequest,
  ): Promise<IssuedStructuredLease> {
    return this.exclusive(async () => {
      const { identity } = request
      const provider = this.registry.require(identity.providerId)
      this.assertRuntimeRevisions(
        provider,
        identity.providerRevision,
        identity.credentialRevision,
      )
      if (provider.credentialRevision === 0)
        throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
      return broker.issueStructured({
        ...identity,
        ref: this.credentialRef(provider.id),
        audience: request.audience,
      })
    })
  }

  redeemRuntimeCredentialLease(
    broker: Pick<CredentialBroker, 'redeemStructured'>,
    request: RuntimeCredentialLeaseRequest & { token: string },
  ): Promise<string> {
    return this.exclusive(async () => {
      const { identity } = request
      const before = this.registry.require(identity.providerId)
      this.assertRuntimeRevisions(
        before,
        identity.providerRevision,
        identity.credentialRevision,
      )
      const secret = await broker.redeemStructured(
        request.token,
        request.audience,
        identity,
      )
      const after = this.registry.require(identity.providerId)
      this.assertRuntimeRevisions(
        after,
        identity.providerRevision,
        identity.credentialRevision,
      )
      return secret
    })
  }

  create(input: ProviderCreateInput) {
    return this.exclusive(async () => {
      const requestedProtocol = protocol(input.protocol)
      const allowInsecureHttp = insecureFlag(input.allowInsecureHttp)
      const adapterName =
        input.catalogAdapter === undefined
          ? this.adapters.forProtocol(requestedProtocol).catalogAdapter
          : typeof input.catalogAdapter === 'string'
            ? input.catalogAdapter
            : ''
      const adapter = this.adapters.byName(requestedProtocol, adapterName)
      const baseUrl = normalizeProviderUrl(
        typeof input.baseUrl === 'string' ? input.baseUrl : '',
        allowInsecureHttp,
      )
      const stored = this.registry.create({
        displayName: displayName(input.displayName),
        protocol: requestedProtocol,
        baseUrl,
        catalogAdapter: adapter.catalogAdapter,
        allowInsecureHttp,
      })
      return this.view(stored)
    })
  }

  update(id: string, expected: unknown, input: ProviderUpdateInput) {
    return this.exclusive(async () => {
      const current = this.registry.require(id)
      normalizeRevision(expected)
      const requestedProtocol =
        input.protocol === undefined ? current.protocol : protocol(input.protocol)
      const allowInsecureHttp = insecureFlag(input.allowInsecureHttp, current.allowInsecureHttp)
      const adapterName =
        input.catalogAdapter === undefined
          ? input.protocol !== undefined && requestedProtocol !== current.protocol
            ? this.adapters.forProtocol(requestedProtocol).catalogAdapter
            : current.catalogAdapter
          : typeof input.catalogAdapter === 'string'
            ? input.catalogAdapter
            : ''
      const adapter = this.adapters.byName(requestedProtocol, adapterName)
      const normalizedUrl = normalizeProviderUrl(
        input.baseUrl === undefined
          ? current.baseUrl
          : typeof input.baseUrl === 'string'
            ? input.baseUrl
            : '',
        allowInsecureHttp,
      )
      const updated = this.registry.update(id, expected, {
        displayName: input.displayName === undefined ? current.displayName : displayName(input.displayName),
        protocol: requestedProtocol,
        baseUrl: normalizedUrl,
        catalogAdapter: adapter.catalogAdapter,
        allowInsecureHttp,
      })
      if (updated.revision !== current.revision) this.catalog.invalidate(id)
      return this.view(updated)
    })
  }

  remove(id: string, expected: unknown) {
    return this.exclusive(async () => {
      const current = this.registry.require(id)
      this.assertExpected(current, expected)
      await this.credentialStore.delete(this.credentialRef(id))
      this.registry.remove(id, expected)
      this.catalog.removeProvider(id)
      return { ok: true as const }
    })
  }

  setCredential(id: string, expected: unknown, secret: unknown) {
    return this.exclusive(async () => {
      const current = this.registry.require(id)
      this.assertExpected(current, expected)
      const validated = credentialSecret(typeof secret === 'string' ? secret : '')
      await this.credentialStore.set(this.credentialRef(id), validated)
      const updated = this.registry.changeCredential(id, expected, true)
      this.catalog.invalidate(id)
      return this.view(updated)
    })
  }

  deleteCredential(id: string, expected: unknown) {
    return this.exclusive(async () => {
      const current = this.registry.require(id)
      this.assertExpected(current, expected)
      if (current.credentialRevision === 0)
        throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
      await this.credentialStore.delete(this.credentialRef(id))
      const updated = this.registry.changeCredential(id, expected, false)
      this.catalog.invalidate(id)
      return this.view(updated)
    })
  }

  async models(id: string, query = ''): Promise<ProviderCatalog> {
    const provider = this.registry.require(id)
    const adapter = this.adapter(provider)
    return this.catalog.get(provider, adapter.version, query)
  }

  addManualModel(id: string, expected: unknown, value: unknown) {
    return this.exclusive(async () => {
      const provider = this.registry.require(id)
      this.assertExpected(provider, expected)
      this.catalog.addManual(provider, modelId(value))
      return this.models(id)
    })
  }

  refresh(id: string): Promise<ProviderCatalog> {
    return this.exclusive(async () => {
      const provider = this.registry.require(id)
      const adapter = this.adapter(provider)
      try {
        const secret = await this.secret(provider)
        const models = await adapter.listModels(provider, secret)
        this.catalog.saveSuccess(provider, adapter.version, models)
        this.registry.markVerified(id, this.now().toISOString())
        return this.catalog.get(provider, adapter.version)
      } catch (error) {
        const failure = normalizeError(error)
        this.catalog.saveFailure(provider, adapter.version, failure)
        throw failure
      }
    })
  }

  async test(id: string, kindValue: unknown, modelValue?: unknown): Promise<ProviderTestResult> {
    const kind = kindValue === 'model' ? 'model' : kindValue === 'metadata' || kindValue === undefined ? 'metadata' : undefined
    if (!kind)
      return testFailure(new ProviderError('invalid_request', '测试类型只能是 metadata 或 model'), 'metadata')
    const provider = this.registry.require(id)
    const adapter = this.adapter(provider)
    try {
      const secret = await this.secret(provider)
      if (kind === 'metadata') {
        const models = await adapter.listModels(provider, secret)
        this.catalog.saveSuccess(provider, adapter.version, models)
        this.registry.markVerified(id, this.now().toISOString())
        return {
          ok: true,
          kind,
          code: 'ok',
          message: `连接成功，发现 ${models.length} 个模型`,
          modelCount: models.length,
        }
      }
      const selected = modelId(modelValue)
      await adapter.testModel(provider, secret, selected)
      this.registry.markVerified(id, this.now().toISOString())
      return { ok: true, kind, code: 'ok', message: `模型 ${selected} 已接受最小请求` }
    } catch (error) {
      const failure = normalizeError(error)
      if (kind === 'metadata') this.catalog.saveFailure(provider, adapter.version, failure)
      return testFailure(failure, kind)
    }
  }

  async diagnose(): Promise<ProviderDiagnostics> {
    const stored = this.registry.list()
    const catalogs = await Promise.all(
      stored.map((provider) => this.catalog.get(provider, this.adapter(provider).version)),
    )
    let missingCredentialCount = 0
    for (const provider of stored) {
      if (!(await this.hasCredential(provider))) missingCredentialCount += 1
    }
    const failures = catalogs
      .map((catalog) => ({ providerId: catalog.providerId, ...catalog.lastError }))
      .filter((failure) => !!failure.code)
      .sort((left, right) => String(right.at).localeCompare(String(left.at)))
    return {
      credentialStore: this.storeInfo,
      providerCount: stored.length,
      missingCredentialCount,
      catalogCount: catalogs.filter((catalog) => !!catalog.refreshedAt).length,
      staleCatalogCount: catalogs.filter((catalog) => catalog.stale).length,
      ...(failures[0]
        ? {
            lastError: {
              providerId: failures[0].providerId,
              code: failures[0].code!,
              message: failures[0].message!,
              at: failures[0].at!,
            },
          }
        : {}),
    }
  }

  private adapter(provider: StoredProvider): ProviderAdapter {
    return this.adapters.byName(provider.protocol, provider.catalogAdapter)
  }

  private credentialRef(id: string) {
    return `provider/${id}`
  }

  private async hasCredential(provider: StoredProvider) {
    if (provider.credentialRevision === 0 || !this.credentialStore.info.available) return false
    try {
      return !!(await this.credentialStore.get(this.credentialRef(provider.id)))
    } catch {
      return false
    }
  }

  private async secret(provider: StoredProvider) {
    if (!this.credentialStore.info.available)
      throw new ProviderError('credential_store_unavailable', this.credentialStore.info.message)
    const secret = await this.credentialStore.get(this.credentialRef(provider.id))
    if (!secret) throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
    return secret
  }

  private async view(provider: StoredProvider): Promise<ProviderView> {
    const configured = await this.hasCredential(provider)
    return {
      id: provider.id,
      displayName: provider.displayName,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      catalogAdapter: provider.catalogAdapter,
      allowInsecureHttp: provider.allowInsecureHttp,
      revision: String(provider.revision),
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
      credential: {
        configured,
        ...(configured ? { mask: '••••••••' } : {}),
        revision: provider.credentialRevision,
        ...(provider.lastVerifiedAt ? { lastVerifiedAt: provider.lastVerifiedAt } : {}),
      },
    }
  }

  private assertExpected(provider: StoredProvider, expected: unknown) {
    if (normalizeRevision(expected) !== provider.revision)
      throw new ProviderError(
        'conflict',
        `供应商配置已被修改，当前修订为 ${provider.revision}`,
        409,
        undefined,
        String(provider.revision),
      )
  }

  private assertRuntimeRevisions(
    provider: StoredProvider,
    expectedRevision: number,
    expectedCredentialRevision: number,
  ) {
    if (
      !Number.isSafeInteger(expectedRevision) ||
      !Number.isSafeInteger(expectedCredentialRevision) ||
      provider.revision !== expectedRevision ||
      provider.credentialRevision !== expectedCredentialRevision
    )
      throw new ProviderError(
        'credential_revision_changed',
        '供应商配置或 API Key 已更新，请为新的运行创建启动计划',
        409,
        undefined,
        String(provider.revision),
      )
  }

  private runtimeView(provider: StoredProvider): RuntimeProviderSnapshot {
    return {
      id: provider.id,
      displayName: provider.displayName,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      revision: provider.revision,
      credentialRevision: provider.credentialRevision,
    }
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation, operation)
    this.writes = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
