import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ModelCatalog } from '../server/model-catalog.ts'
import { createProviderPaths, storedProvider } from './provider-fixture.ts'

test('model catalog invalidates cached provider models when the provider revision changes', (context) => {
  const { paths } = createProviderPaths(context)
  let now = new Date('2026-12-19T00:00:00.000Z')
  const catalog = new ModelCatalog(paths, () => now, 60_000)
  const provider = storedProvider()
  catalog.saveSuccess(provider, 1, [{ id: 'model-a', displayName: 'Model A' }])
  assert.deepEqual(catalog.get(provider, 1).models.map((model) => model.id), ['model-a'])

  const revised = { ...provider, baseUrl: 'https://changed.example.test/v1', revision: 2 }
  assert.deepEqual(catalog.get(revised, 1).models, [])
  assert.equal(catalog.get(revised, 1).stale, true)
  catalog.invalidate(provider.id)
  now = new Date('2026-12-19T00:01:00.000Z')
  assert.deepEqual(catalog.get(provider, 1).models, [])
})

test('model catalog merges manual models, keeps provider provenance and supports query filtering', (context) => {
  const { paths } = createProviderPaths(context)
  const catalog = new ModelCatalog(paths)
  const provider = storedProvider({ revision: 3 })
  catalog.saveSuccess(provider, 1, [
    { id: 'shared-model', displayName: 'Provider Name', contextWindow: 128000 },
    { id: 'provider-only', displayName: 'Coding Model' },
  ])
  catalog.addManual(provider, 'manual-model')
  catalog.addManual(provider, 'shared-model')

  const all = catalog.get(provider, 1)
  assert.equal(all.models.length, 3)
  assert.equal(all.models.find((model) => model.id === 'shared-model')?.source, 'provider')
  assert.equal(all.models.find((model) => model.id === 'manual-model')?.providerRevision, '3')
  assert.deepEqual(catalog.get(provider, 1, 'CODING').models.map((model) => model.id), ['provider-only'])
  assert.deepEqual(catalog.get(provider, 1, 'manual').models.map((model) => model.id), ['manual-model'])
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(paths.cache, 'providers', `${provider.id}.json`)).mode & 0o777, 0o600)
    assert.equal(statSync(join(paths.config, 'manual-models.json')).mode & 0o777, 0o600)
  }
})

test('model catalog marks old entries stale and preserves them after a refresh failure', (context) => {
  const { paths } = createProviderPaths(context)
  let now = new Date('2026-12-19T00:00:00.000Z')
  const catalog = new ModelCatalog(paths, () => now, 60_000)
  const provider = storedProvider()
  catalog.saveSuccess(provider, 1, [{ id: 'preserved-model' }])
  now = new Date('2026-12-19T00:01:00.000Z')
  assert.equal(catalog.get(provider, 1).stale, true)
  catalog.saveFailure(provider, 1, {
    code: 'rate_limited',
    message: '供应商请求过于频繁',
    retryAfter: 30,
  })

  const result = catalog.get(provider, 1)
  assert.deepEqual(result.models.map((model) => model.id), ['preserved-model'])
  assert.equal(result.refreshedAt, '2026-12-19T00:00:00.000Z')
  assert.deepEqual(result.lastError, {
    code: 'rate_limited',
    message: '供应商请求过于频繁',
    at: '2026-12-19T00:01:00.000Z',
    retryAfter: 30,
  })
})

test('removing a provider clears its cached and manual models', (context) => {
  const { paths } = createProviderPaths(context)
  const catalog = new ModelCatalog(paths)
  const provider = storedProvider()
  catalog.saveSuccess(provider, 1, [{ id: 'model-a' }])
  catalog.addManual(provider, 'manual-a')
  catalog.removeProvider(provider.id)
  assert.deepEqual(catalog.get(provider, 1).models, [])
  assert.equal(catalog.get(provider, 1).stale, true)
})
