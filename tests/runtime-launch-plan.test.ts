import assert from 'node:assert/strict'
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { FileCredentialStore } from '../server/credentials.ts'
import { ProviderService } from '../server/provider-service.ts'
import { ProviderAdapterRegistry } from '../server/provider-adapters.ts'
import { RuntimeLaunchPlanRegistry, type RuntimeLaunchPlanInput } from '../server/runtime-launch-plan.ts'
import { adapterHarness, createProviderPaths } from './provider-fixture.ts'

const input: RuntimeLaunchPlanInput = {
  runtime: 'codex',
  profile: 'fullstack',
  rigId: 'rig-one',
  nodeId: 'node-one',
  seat: 'main.frontend',
  session: 'main-frontend@rig-one',
  agentId: 'frontend',
  providerId: 'provider-one',
  providerRevision: 4,
  credentialRevision: 2,
  model: 'model-one',
  reasoningEffort: 'high',
  attempt: 3,
  generation: 8,
}

test('launch plans persist only non-secret identity with private permissions and stable homes', (context) => {
  const { root, paths } = createProviderPaths(context)
  const registry = new RuntimeLaunchPlanRegistry(paths)
  const first = registry.create(input)
  const second = registry.create({ ...input, session: 'main-backend@rig-one', seat: 'main.backend' })
  assert.notEqual(first.id, second.id)
  assert.notEqual(first.runtimeHome, second.runtimeHome)
  assert.deepEqual(registry.require(first.id), first)
  assert.equal(statSync(join(registry.directory, `${first.id}.json`)).mode & 0o777, 0o600)
  assert.equal(statSync(first.runtimeHome).mode & 0o777, 0o700)

  const file = join(registry.directory, `${first.id}.json`)
  const raw = readFileSync(file, 'utf8')
  assert.equal(raw.includes('sk-'), false)
  assert.equal(raw.includes('credentialRef'), false)
  const stored = JSON.parse(raw)
  stored.extraSecret = 'sk-must-never-be-accepted'
  writeFileSync(file, JSON.stringify(stored), { mode: 0o600 })
  assert.throws(() => registry.require(first.id), /格式无效/)

  writeFileSync(file, JSON.stringify(first), { mode: 0o644 })
  chmodSync(file, 0o644)
  assert.throws(() => registry.require(first.id), /权限/)
  assert.ok(root)
})

test('verified launch plans bind the provider and reject stale revisions without reading a key', async (context) => {
  const { paths } = createProviderPaths(context)
  const credentials = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const harness = adapterHarness('openai-compatible')
  const providers = new ProviderService(paths, credentials, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  const provider = await providers.create({
    displayName: '计划供应商',
    protocol: 'openai-compatible',
    baseUrl: 'https://plan.example.test/v1',
  })
  const configured = await providers.setCredential(provider.id, provider.revision, 'sk-plan-test-only')
  const registry = new RuntimeLaunchPlanRegistry(paths)
  const target = await registry.createVerified(providers, {
    ...input,
    providerId: provider.id,
    providerRevision: Number(configured.revision),
    credentialRevision: 1,
  })
  assert.equal(target.provider.credentialRevision, 1)
  assert.equal(JSON.stringify({ plan: target.plan, provider: target.provider }).includes('sk-plan'), false)

  await providers.setCredential(provider.id, configured.revision, 'sk-plan-rotated')
  await assert.rejects(
    registry.resolveVerified(providers, target.plan.id),
    (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 'credential_revision_changed',
  )
})

test('launch plans reject traversal, control characters and non-runtime models', (context) => {
  const { paths } = createProviderPaths(context)
  const registry = new RuntimeLaunchPlanRegistry(paths)
  assert.throws(() => registry.require('../outside'))
  assert.throws(() => registry.create({ ...input, seat: 'frontend\nsecret' }))
  assert.throws(() => registry.create({ ...input, model: 'model with space' }))
  assert.throws(() => registry.create({ ...input, runtime: 'shell' as 'codex' }))
})

test('launch plans write Agent identities and migrate legacy role plans on read', (context) => {
  const { paths } = createProviderPaths(context)
  const registry = new RuntimeLaunchPlanRegistry(paths)
  const plan = registry.create(input)
  const file = join(registry.directory, `${plan.id}.json`)
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(stored.version, 2)
  assert.equal(stored.agentId, 'frontend')
  assert.equal('role' in stored, false)

  const legacy = { ...stored, version: 1, role: stored.agentId }
  delete legacy.agentId
  writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 })
  const migrated = registry.require(plan.id)
  assert.equal(migrated.version, 2)
  assert.equal(migrated.agentId, 'frontend')
  assert.equal('role' in migrated, false)
})
