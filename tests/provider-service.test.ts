import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import { FileCredentialStore, type CredentialStore } from '../server/credentials.ts'
import { ProviderAdapterRegistry } from '../server/provider-adapters.ts'
import { ProviderService } from '../server/provider-service.ts'
import { ProviderError } from '../server/provider-url.ts'
import { adapterHarness, createProviderPaths } from './provider-fixture.ts'

function expectProviderError(
  code: string,
  verify: (error: ProviderError) => void = () => {},
) {
  return (error: unknown) => {
    assert.ok(error instanceof ProviderError)
    assert.equal(error.code, code)
    verify(error)
    return true
  }
}

function filesUnder(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(path))
    else files.push(path)
  }
  return files
}

test('provider service creates both protocols and keeps credentials out of configuration and catalogs', async (context) => {
  const { root, paths } = createProviderPaths(context)
  const credentialFile = join(paths.config, 'credentials.json')
  const credentials = new FileCredentialStore(credentialFile)
  const openai = adapterHarness('openai-compatible')
  const anthropic = adapterHarness('anthropic-compatible')
  const adapters = new ProviderAdapterRegistry([openai.adapter, anthropic.adapter])
  let tick = Date.parse('2026-12-19T00:00:00.000Z')
  const service = new ProviderService(paths, credentials, {
    adapters,
    now: () => new Date(tick++),
  })

  const open = await service.create({
    displayName: '  OpenAI 中转站  ',
    protocol: 'openai-compatible',
    baseUrl: 'https://gateway.example.test/v1/',
  })
  const anthropicProvider = await service.create({
    displayName: 'Anthropic 中转站',
    protocol: 'anthropic-compatible',
    baseUrl: 'https://claude.example.test/v1',
  })
  assert.equal(open.displayName, 'OpenAI 中转站')
  assert.equal(open.baseUrl, 'https://gateway.example.test/v1')
  assert.equal(open.catalogAdapter, 'openai-models-v1')
  assert.equal(open.credential.configured, false)
  assert.equal(anthropicProvider.protocol, 'anthropic-compatible')
  assert.equal(anthropicProvider.catalogAdapter, 'anthropic-models-v1')
  assert.deepEqual(
    (await service.list()).providers.map((provider) => provider.id),
    [open.id, anthropicProvider.id],
  )

  const firstKey = 'sk-test-only-service-first'
  const replacementKey = 'sk-test-only-service-replacement'
  const saved = await service.setCredential(open.id, open.revision, firstKey)
  assert.equal(saved.credential.configured, true)
  assert.equal(saved.credential.revision, 1)
  assert.equal(saved.credential.mask, '••••••••')
  assert.equal(await credentials.get(`provider/${open.id}`), firstKey)

  const catalog = await service.refresh(open.id)
  assert.deepEqual(catalog.models.map((model) => model.id), ['openai-compatible-default-model'])
  assert.equal(openai.calls.list.at(-1)?.apiKey, firstKey)
  assert.equal(anthropic.calls.list.length, 0)

  const replaced = await service.setCredential(open.id, saved.revision, replacementKey)
  assert.equal(replaced.credential.revision, 2)
  assert.equal(await credentials.get(`provider/${open.id}`), replacementKey)
  assert.equal(existsSync(join(paths.cache, 'providers', `${open.id}.json`)), false)

  await assert.rejects(
    service.update(open.id, saved.revision, { displayName: '过期写入' }),
    expectProviderError('conflict', (error) => {
      assert.equal(error.statusCode, 409)
      assert.equal(error.revision, replaced.revision)
    }),
  )
  assert.equal((await service.get(open.id)).displayName, 'OpenAI 中转站')

  const visible = JSON.stringify({
    list: await service.list(),
    get: await service.get(open.id),
    catalog: await service.refresh(open.id),
    diagnostics: await service.diagnose(),
  })
  assert.equal(visible.includes(firstKey), false)
  assert.equal(visible.includes(replacementKey), false)
  for (const file of filesUnder(root).filter((file) => file !== credentialFile)) {
    const contents = readFileSync(file)
    assert.equal(contents.includes(Buffer.from(firstKey)), false, relative(root, file))
    assert.equal(contents.includes(Buffer.from(replacementKey)), false, relative(root, file))
  }

  const removed = await service.remove(open.id, replaced.revision)
  assert.deepEqual(removed, { ok: true })
  assert.equal(await credentials.get(`provider/${open.id}`), undefined)
  assert.equal(existsSync(join(paths.cache, 'providers', `${open.id}.json`)), false)
  await assert.rejects(service.get(open.id), expectProviderError('not_found'))
})

test('runtime provider boundary enforces both revisions and returns no key in snapshots', async (context) => {
  const { paths } = createProviderPaths(context)
  const credentials = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const harness = adapterHarness('openai-compatible')
  const service = new ProviderService(paths, credentials, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  const created = await service.create({
    displayName: '运行时边界',
    protocol: 'openai-compatible',
    baseUrl: 'https://runtime.example.test/v1',
  })
  await assert.rejects(
    service.runtimeSnapshot(created.id, Number(created.revision), 0),
    expectProviderError('credential_missing'),
  )
  const configured = await service.setCredential(created.id, created.revision, 'sk-test-runtime-only')
  const revision = Number(configured.revision)
  const snapshot = await service.runtimeSnapshot(created.id, revision, 1)
  assert.deepEqual(snapshot, {
    id: created.id,
    displayName: '运行时边界',
    protocol: 'openai-compatible',
    baseUrl: 'https://runtime.example.test/v1',
    revision,
    credentialRevision: 1,
  })
  assert.equal(JSON.stringify(snapshot).includes('sk-test-runtime-only'), false)
  assert.equal(
    await service.runtimeSecret(created.id, revision, 1),
    'sk-test-runtime-only',
  )
  await assert.rejects(
    service.runtimeSnapshot(created.id, revision - 1, 1),
    expectProviderError('credential_revision_changed'),
  )
  await assert.rejects(
    service.runtimeSecret(created.id, revision, 0),
    expectProviderError('credential_revision_changed'),
  )
  const rotated = await service.setCredential(created.id, configured.revision, 'sk-test-runtime-rotated')
  await assert.rejects(
    service.runtimeSecret(created.id, revision, 1),
    expectProviderError('credential_revision_changed'),
  )
  assert.equal(
    await service.runtimeSecret(created.id, Number(rotated.revision), 2),
    'sk-test-runtime-rotated',
  )
})

test('agent model bindings are server-resolved, immutable by revision and never contain credentials', async (context) => {
  const { paths } = createProviderPaths(context)
  const credentials = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const harness = adapterHarness('openai-compatible')
  let nowMs = Date.parse('2026-12-19T00:00:00.000Z')
  const service = new ProviderService(paths, credentials, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
    catalogTtlMs: 1_000,
    now: () => new Date(nowMs),
  })
  harness.onList(async () => [{ id: 'discovered-model' }])
  const created = await service.create({
    displayName: 'Agent 模型绑定',
    protocol: 'openai-compatible',
    baseUrl: 'https://binding.example.test/v1',
  })

  await assert.rejects(
    service.resolveAgentModelBinding({
      providerId: created.id,
      model: 'discovered-model',
    }),
    expectProviderError('credential_missing'),
  )
  const secret = 'sk-test-only-agent-binding'
  const configured = await service.setCredential(created.id, created.revision, secret)
  await service.refresh(created.id)
  const manual = await service.addManualModel(
    created.id,
    configured.revision,
    'manual-agent-model',
  )
  assert.equal(manual.models.some((model) => model.id === 'manual-agent-model'), true)
  assert.equal(harness.calls.model.length, 0)

  const discoveredBinding = await service.resolveAgentModelBinding({
    providerId: created.id,
    model: 'discovered-model',
    reasoningEffort: 'high',
  })
  assert.deepEqual(discoveredBinding, {
    providerId: created.id,
    providerRevision: Number(configured.revision),
    credentialRevision: 1,
    model: 'discovered-model',
    reasoningEffort: 'high',
  })
  const manualBinding = await service.resolveAgentModelBinding({
    providerId: created.id,
    model: 'manual-agent-model',
  })
  assert.equal(manualBinding.model, 'manual-agent-model')
  assert.equal(JSON.stringify(discoveredBinding).includes(secret), false)
  assert.equal(harness.calls.model.length, 0, 'resolving a binding must not execute a paid model test')

  nowMs += 1_001
  const staleBinding = await service.resolveAgentModelBinding({
    providerId: created.id,
    model: 'discovered-model',
  })
  assert.equal(staleBinding.model, 'discovered-model')
  assert.equal((await service.models(created.id)).stale, true)
  await assert.rejects(
    service.resolveAgentModelBinding({
      providerId: created.id,
      model: 'missing-model',
    }),
    expectProviderError('model_not_found'),
  )

  const rotated = await service.setCredential(created.id, configured.revision, `${secret}-rotated`)
  await assert.rejects(
    service.runtimeSnapshot(
      discoveredBinding.providerId,
      discoveredBinding.providerRevision,
      discoveredBinding.credentialRevision,
    ),
    expectProviderError('credential_revision_changed'),
  )
  assert.equal((await service.get(created.id)).credential.revision, 2)
  const moved = await service.update(created.id, rotated.revision, {
    baseUrl: 'https://next-binding.example.test/v1',
  })
  assert.equal((await service.models(created.id)).models.some((model) => model.id === 'discovered-model'), false)
  assert.equal(manualBinding.model, 'manual-agent-model')
  assert.equal(Number(moved.revision), Number(rotated.revision) + 1)
  await assert.rejects(
    service.runtimeSnapshot(
      discoveredBinding.providerId,
      discoveredBinding.providerRevision,
      discoveredBinding.credentialRevision,
    ),
    expectProviderError('credential_revision_changed'),
  )
})

test('model catalogs cache discovery, support manual models and invalidate on connection changes', async (context) => {
  const { paths } = createProviderPaths(context)
  const credentials = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const harness = adapterHarness('openai-compatible')
  const service = new ProviderService(paths, credentials, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
    catalogTtlMs: 1_000,
    now: () => new Date(nowMs),
  })
  let nowMs = Date.parse('2026-12-19T00:00:00.000Z')
  harness.onList(async (provider) =>
    provider.baseUrl.includes('next')
      ? [{ id: 'next-model', displayName: 'Next Model' }]
      : [
          { id: 'model-alpha', displayName: 'Alpha Model', contextWindow: 64_000 },
          { id: 'model-beta', displayName: 'Beta Model' },
        ],
  )

  const created = await service.create({
    displayName: 'Catalog Test',
    protocol: 'openai-compatible',
    baseUrl: 'https://first.example.test/v1',
  })
  const saved = await service.setCredential(created.id, created.revision, 'sk-test-only-catalog-one')
  const refreshed = await service.refresh(created.id)
  assert.deepEqual(refreshed.models.map((model) => model.id), ['model-alpha', 'model-beta'])
  assert.equal(refreshed.refreshedAt, '2026-12-19T00:00:00.000Z')
  assert.equal(refreshed.stale, false)
  assert.equal(harness.calls.list.length, 1)

  const cached = await service.models(created.id, 'ALPHA')
  assert.deepEqual(cached.models.map((model) => model.id), ['model-alpha'])
  assert.equal(harness.calls.list.length, 1)

  const manual = await service.addManualModel(created.id, saved.revision, 'manual-private-model')
  assert.deepEqual(manual.models.map((model) => model.id), [
    'model-alpha',
    'model-beta',
    'manual-private-model',
  ])
  assert.equal(manual.models.at(-1)?.source, 'manual')

  const metadata = await service.test(created.id, 'metadata')
  assert.equal(metadata.ok, true)
  assert.equal(metadata.modelCount, 2)
  assert.equal(harness.calls.model.length, 0)

  const modelTest = await service.test(created.id, 'model', 'model-alpha')
  assert.equal(modelTest.ok, true)
  assert.equal(harness.calls.model.length, 1)
  assert.equal(harness.calls.model[0].modelId, 'model-alpha')
  assert.equal(harness.calls.model[0].apiKey, 'sk-test-only-catalog-one')

  const rotated = await service.setCredential(
    created.id,
    saved.revision,
    'sk-test-only-catalog-two',
  )
  const afterRotation = await service.models(created.id)
  assert.deepEqual(afterRotation.models.map((model) => model.id), ['manual-private-model'])
  assert.equal(afterRotation.stale, true)

  await service.refresh(created.id)
  assert.equal(harness.calls.list.at(-1)?.apiKey, 'sk-test-only-catalog-two')
  const moved = await service.update(created.id, rotated.revision, {
    baseUrl: 'https://next.example.test/v1',
  })
  assert.equal((await service.models(created.id)).models.some((model) => model.id === 'model-alpha'), false)
  const movedCatalog = await service.refresh(created.id)
  assert.deepEqual(movedCatalog.models.map((model) => model.id), ['next-model', 'manual-private-model'])
  assert.equal(harness.calls.list.at(-1)?.provider.baseUrl, 'https://next.example.test/v1')

  nowMs += 1_001
  const expired = await service.models(created.id)
  assert.equal(expired.stale, true)
  const diagnostics = await service.diagnose()
  assert.equal(diagnostics.catalogCount, 1)
  assert.equal(diagnostics.staleCatalogCount, 1)
  assert.equal(diagnostics.missingCredentialCount, 0)
  assert.equal((await service.get(created.id)).revision, moved.revision)
})

test('provider tests classify failures and diagnostics without leaking credentials', async (context) => {
  const { root, paths } = createProviderPaths(context)
  const credentials = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const harness = adapterHarness('anthropic-compatible')
  let nowMs = Date.parse('2026-12-19T00:00:00.000Z')
  const service = new ProviderService(paths, credentials, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
    catalogTtlMs: 2_000,
    now: () => new Date(nowMs),
  })
  const provider = await service.create({
    displayName: 'Diagnostics Test',
    protocol: 'anthropic-compatible',
    baseUrl: 'https://diagnostics.example.test/v1',
  })

  await assert.rejects(service.refresh(provider.id), expectProviderError('credential_missing'))
  const missingTest = await service.test(provider.id, 'metadata')
  assert.equal(missingTest.ok, false)
  assert.equal(missingTest.code, 'credential_missing')
  let diagnostics = await service.diagnose()
  assert.equal(diagnostics.providerCount, 1)
  assert.equal(diagnostics.missingCredentialCount, 1)
  assert.equal(diagnostics.catalogCount, 0)
  assert.equal(diagnostics.lastError?.code, 'credential_missing')

  const secret = 'sk-test-only-diagnostics-secret'
  await service.setCredential(provider.id, provider.revision, secret)
  harness.onList(async () => {
    throw new ProviderError('rate_limited', '供应商请求过于频繁', 429, 17)
  })
  await assert.rejects(
    service.refresh(provider.id),
    expectProviderError('rate_limited', (error) => assert.equal(error.retryAfter, 17)),
  )
  diagnostics = await service.diagnose()
  assert.equal(diagnostics.missingCredentialCount, 0)
  assert.equal(diagnostics.lastError?.code, 'rate_limited')
  assert.equal(diagnostics.lastError?.message.includes(secret), false)

  harness.onModel(async () => {
    throw new ProviderError('model_not_found', '供应商中未找到指定模型', 404)
  })
  const rejectedModel = await service.test(provider.id, 'model', 'missing-model')
  assert.equal(rejectedModel.ok, false)
  assert.equal(rejectedModel.kind, 'model')
  assert.equal(rejectedModel.code, 'model_not_found')
  assert.equal(harness.calls.model.length, 1)

  harness.onList(async () => [{ id: 'available-model' }])
  const recovered = await service.refresh(provider.id)
  assert.deepEqual(recovered.models.map((model) => model.id), ['available-model'])
  diagnostics = await service.diagnose()
  assert.equal(diagnostics.lastError, undefined)
  assert.equal(diagnostics.catalogCount, 1)
  assert.equal(diagnostics.staleCatalogCount, 0)
  nowMs += 2_001
  assert.equal((await service.diagnose()).staleCatalogCount, 1)

  const visible = JSON.stringify({ diagnostics, provider: await service.get(provider.id) })
  assert.equal(visible.includes(secret), false)
  for (const file of filesUnder(root).filter((file) => file !== join(paths.config, 'credentials.json'))) {
    assert.equal(readFileSync(file).includes(Buffer.from(secret)), false, relative(root, file))
  }
})

test('provider service reports unavailable credential stores and unsupported adapters', async (context) => {
  const { paths } = createProviderPaths(context)
  const unavailable: CredentialStore = {
    info: {
      backend: 'none',
      secure: false,
      available: false,
      message: '系统凭据库不可用',
    },
    async get() {
      throw new ProviderError('credential_store_unavailable', '系统凭据库不可用')
    },
    async set() {
      throw new ProviderError('credential_store_unavailable', '系统凭据库不可用')
    },
    async delete() {},
  }
  const harness = adapterHarness('openai-compatible')
  const service = new ProviderService(paths, unavailable, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  const provider = await service.create({
    displayName: 'No Store',
    protocol: 'openai-compatible',
    baseUrl: 'https://store.example.test/v1',
  })
  assert.equal((await service.get(provider.id)).credential.configured, false)
  await assert.rejects(
    service.setCredential(provider.id, provider.revision, 'sk-test-only-unavailable'),
    expectProviderError('credential_store_unavailable'),
  )
  await assert.rejects(
    service.refresh(provider.id),
    expectProviderError('credential_store_unavailable'),
  )
  const diagnostics = await service.diagnose()
  assert.equal(diagnostics.credentialStore.available, false)
  assert.equal(diagnostics.missingCredentialCount, 1)
  assert.equal(diagnostics.lastError?.code, 'credential_store_unavailable')

  const unsupported = new ProviderService(paths, unavailable, {
    adapters: new ProviderAdapterRegistry([]),
  })
  await assert.rejects(
    unsupported.create({
      displayName: 'Unsupported',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://unsupported.example.test/v1',
    }),
    expectProviderError('protocol_mismatch'),
  )
  assert.equal((await unsupported.list()).providers.length, 1)
})
