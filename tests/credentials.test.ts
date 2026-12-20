import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CredentialBroker,
  FileCredentialStore,
  createCredentialStore,
  type CredentialStore,
} from '../server/credentials.ts'
import { ProviderError } from '../server/provider-url.ts'
import { createProviderPaths } from './provider-fixture.ts'

function memoryStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  const store: CredentialStore = {
    info: { backend: 'file', secure: false, available: true, message: 'memory' },
    async get(ref) { return values.get(ref) },
    async set(ref, secret) { values.set(ref, secret) },
    async delete(ref) { values.delete(ref) },
  }
  return { store, values }
}

test('file credential store writes atomically with private permissions and supports deletion', async (context) => {
  const { paths } = createProviderPaths(context)
  const file = join(paths.config, 'credentials.json')
  const store = new FileCredentialStore(file)
  await store.set('provider/alpha', 'sk-test-only-file')
  assert.equal(await store.get('provider/alpha'), 'sk-test-only-file')
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  await store.delete('provider/alpha')
  assert.equal(await store.get('provider/alpha'), undefined)
  await assert.rejects(store.set('provider/alpha', 'line\nbreak'), ProviderError)
})

test('credential broker issues single-use audience-bound leases with expiry and revocation', async () => {
  const { store, values } = memoryStore({ 'provider/alpha': 'sk-test-only-lease' })
  let now = 1000
  const broker = new CredentialBroker(store, () => now, 100)
  const first = broker.issue('provider/alpha', 'seat-a')
  assert.equal(await broker.redeem(first.token, 'seat-a'), 'sk-test-only-lease')
  await assert.rejects(
    broker.redeem(first.token, 'seat-a'),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )

  const wrongAudience = broker.issue('provider/alpha', 'seat-a')
  await assert.rejects(
    broker.redeem(wrongAudience.token, 'seat-b'),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )
  await assert.rejects(
    broker.redeem(wrongAudience.token, 'seat-a'),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )

  const expired = broker.issue('provider/alpha', 'seat-a')
  now += 101
  await assert.rejects(
    broker.redeem(expired.token, 'seat-a'),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )

  const revoked = broker.issue('provider/alpha', 'seat-b')
  broker.revoke('provider/alpha')
  values.delete('provider/alpha')
  await assert.rejects(
    broker.redeem(revoked.token, 'seat-b'),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )
})

test('structured credential leases bind the complete runtime identity and are provider-bound', async () => {
  const { store, values } = memoryStore({
    'provider/alpha': 'sk-test-only-structured-a',
    'provider/beta': 'sk-test-only-structured-b',
  })
  let now = 5000
  const broker = new CredentialBroker(store, () => now, 100)
  const identity = {
    planId: 'plan-a',
    providerId: 'alpha',
    providerRevision: 7,
    credentialRevision: 3,
    rigId: 'rig-a',
    nodeId: 'node-a',
    runtime: 'codex',
    session: 'main-frontend@rig-a',
    seat: 'main.frontend',
    agentId: 'frontend',
    attempt: 2,
    generation: 9,
  }
  const lease = broker.issueStructured({
    ...identity,
    ref: 'provider/alpha',
    audience: 'openrig-launch',
  })
  assert.match(lease.leaseId, /^[A-Za-z0-9_-]{24}$/)
  await assert.rejects(
    broker.redeemStructured(lease.token, 'openrig-launch', { ...identity, seat: 'main.backend' }),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )
  // A failed identity attempt consumes the lease; replaying the correct identity is not allowed.
  await assert.rejects(
    broker.redeemStructured(lease.token, 'openrig-launch', identity),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )

  const isolated = broker.issueStructured({
    ...identity,
    providerId: 'beta',
    ref: 'provider/beta',
    audience: 'openrig-launch',
  })
  broker.revokeProvider('alpha')
  assert.equal(
    await broker.redeemStructured(isolated.token, 'openrig-launch', {
      ...identity,
      providerId: 'beta',
    }),
    'sk-test-only-structured-b',
  )

  const byId = broker.issueStructured({
    ...identity,
    ref: 'provider/alpha',
    audience: 'openrig-launch',
  })
  assert.equal(broker.revokeLease(byId.leaseId), true)
  values.delete('provider/alpha')
  await assert.rejects(
    broker.redeemStructured(byId.token, 'openrig-launch', identity),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )

  const expired = broker.issueStructured({
    ...identity,
    ref: 'provider/beta',
    providerId: 'beta',
    audience: 'openrig-launch',
  })
  now += 101
  await assert.rejects(
    broker.redeemStructured(expired.token, 'openrig-launch', {
      ...identity,
      providerId: 'beta',
    }),
    (error: unknown) => error instanceof ProviderError && error.code === 'credential_missing',
  )
})

test('credential store selection never silently uses plaintext files unless explicitly enabled', (context) => {
  const { paths } = createProviderPaths(context)
  const darwin = createCredentialStore({ ...paths, platform: 'darwin' }, {})
  assert.equal(darwin.info.backend, 'macos-keychain')
  const linux = createCredentialStore({ ...paths, platform: 'linux' }, { PATH: '' })
  assert.equal(linux.info.available, false)
  const explicit = createCredentialStore(
    { ...paths, platform: 'linux' },
    { RIGWEB_ALLOW_FILE_CREDENTIALS: '1', RIGWEB_CREDENTIAL_FILE: join(paths.config, 'test-key.json') },
  )
  assert.equal(explicit.info.backend, 'file')
  assert.equal(explicit.info.secure, false)
})
