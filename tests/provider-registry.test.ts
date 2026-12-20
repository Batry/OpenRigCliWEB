import assert from 'node:assert/strict'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ProviderRegistry, normalizeRevision } from '../server/provider-registry.ts'
import { ProviderError } from '../server/provider-url.ts'
import { createProviderPaths } from './provider-fixture.ts'

const change = {
  displayName: 'Relay',
  protocol: 'openai-compatible' as const,
  baseUrl: 'https://relay.example.test/v1',
  catalogAdapter: 'openai-models-v1',
  allowInsecureHttp: false,
}

test('provider registry persists versions and rejects stale revisions with the current revision', (context) => {
  const { paths } = createProviderPaths(context)
  const registry = new ProviderRegistry(paths)
  const created = registry.create(change)
  assert.equal(created.revision, 1)
  assert.equal(created.credentialRevision, 0)

  const updated = registry.update(created.id, `"${created.revision}"`, {
    ...change,
    baseUrl: 'https://relay.example.test/v2',
  })
  assert.equal(updated.revision, 2)
  assert.throws(
    () => registry.update(created.id, String(created.revision), change),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.code === 'conflict' &&
      error.statusCode === 409 &&
      error.revision === '2',
  )

  const file = registry.list()
  assert.equal(file.length, 1)
  assert.equal(file[0].revision, 2)
  assert.equal(readFileSync(join(paths.config, 'providers.json'), 'utf8').includes('apiKey'), false)
  if (process.platform !== 'win32') assert.equal(statSync(join(paths.config, 'providers.json')).mode & 0o777, 0o600)
})

test('credential changes advance provider and credential revisions without changing configuration', (context) => {
  const { paths } = createProviderPaths(context)
  const registry = new ProviderRegistry(paths)
  const created = registry.create(change)
  const configured = registry.changeCredential(created.id, String(created.revision), true)
  assert.equal(configured.revision, 2)
  assert.equal(configured.credentialRevision, 1)
  assert.equal(configured.baseUrl, created.baseUrl)

  assert.throws(
    () => registry.changeCredential(created.id, String(created.revision), true),
    (error: unknown) => error instanceof ProviderError && error.revision === '2',
  )
  const deleted = registry.changeCredential(created.id, String(configured.revision), false)
  assert.equal(deleted.revision, 3)
  assert.equal(deleted.credentialRevision, 2)
})

test('provider revisions accept quoted and weak ETags but reject missing or malformed values', () => {
  assert.equal(normalizeRevision('7'), 7)
  assert.equal(normalizeRevision('"7"'), 7)
  assert.equal(normalizeRevision('W/"7"'), 7)
  for (const value of [undefined, '', '0', '-1', '1.5', 'revision-one']) {
    assert.throws(
      () => normalizeRevision(value),
      (error: unknown) => error instanceof ProviderError && error.code === 'invalid_request',
      String(value),
    )
  }
})

test('corrupt provider configuration fails closed', (context) => {
  const { paths } = createProviderPaths(context)
  const registry = new ProviderRegistry(paths)
  registry.create(change)
  const file = join(paths.config, 'providers.json')
  writeFileSync(file, '{"version":1,"providers":[{"id":"broken"}]}')
  assert.throws(
    () => registry.list(),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_store_unavailable',
  )
})
