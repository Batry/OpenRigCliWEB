import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { CredentialStore } from '../server/credentials.ts'
import type { DiscoveredModel } from '../server/model-catalog.ts'
import { resolvePlatformPaths } from '../server/platform-paths.ts'
import type { ProviderAdapter } from '../server/provider-adapters.ts'
import type { StoredProvider } from '../server/provider-registry.ts'
import type { ProviderProtocol } from '../shared/providers.ts'

export function createProviderPaths(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'openrig-provider-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = resolvePlatformPaths({
    platform: process.platform,
    arch: process.arch,
    home: root,
    env: {},
  })
  return { root, paths }
}

export function storedProvider(
  overrides: Partial<StoredProvider> = {},
): StoredProvider {
  return {
    id: 'provider-test',
    displayName: 'Test Provider',
    protocol: 'openai-compatible',
    baseUrl: 'https://provider.test/v1',
    catalogAdapter: 'openai-models-v1',
    allowInsecureHttp: false,
    revision: 1,
    credentialRevision: 0,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  }
}

export function memoryCredentialStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  const store: CredentialStore = {
    info: {
      backend: 'file',
      secure: false,
      available: true,
      message: '仅用于自动化测试的内存凭据库',
    },
    async get(ref) {
      return values.get(ref)
    },
    async set(ref, secret) {
      values.set(ref, secret)
    },
    async delete(ref) {
      values.delete(ref)
    },
  }
  return { store, values }
}

type ListModels = (provider: StoredProvider, apiKey: string) => Promise<DiscoveredModel[]>
type TestModel = (provider: StoredProvider, apiKey: string, modelId: string) => Promise<void>

export function adapterHarness(protocol: ProviderProtocol) {
  const catalogAdapter =
    protocol === 'openai-compatible' ? 'openai-models-v1' : 'anthropic-models-v1'
  const calls: {
    list: { provider: StoredProvider; apiKey: string }[]
    model: { provider: StoredProvider; apiKey: string; modelId: string }[]
  } = { list: [], model: [] }
  let listHandler: ListModels = async () => [{ id: `${protocol}-default-model` }]
  let modelHandler: TestModel = async () => {}
  const adapter: ProviderAdapter = {
    protocol,
    catalogAdapter,
    version: 1,
    async listModels(provider, apiKey) {
      calls.list.push({ provider: { ...provider }, apiKey })
      return listHandler(provider, apiKey)
    },
    async testModel(provider, apiKey, modelId) {
      calls.model.push({ provider: { ...provider }, apiKey, modelId })
      await modelHandler(provider, apiKey, modelId)
    },
  }
  return {
    adapter,
    calls,
    onList(handler: ListModels) {
      listHandler = handler
    },
    onModel(handler: TestModel) {
      modelHandler = handler
    },
  }
}
