import assert from 'node:assert/strict'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  RuntimeAdapterRegistry,
  defaultRuntimeAdapters,
} from '../server/runtime-adapters.ts'
import {
  RuntimeLaunchPlanRegistry,
  type RuntimeLaunchPlanInput,
} from '../server/runtime-launch-plan.ts'
import type { RuntimeProviderSnapshot } from '../server/provider-service.ts'
import { createProviderPaths } from './provider-fixture.ts'

const input: RuntimeLaunchPlanInput = {
  runtime: 'codex',
  rigId: 'runtime-rig',
  nodeId: 'main.frontend',
  seat: 'main.frontend',
  session: 'main-frontend@runtime-rig',
  agentId: 'frontend',
  providerId: 'runtime-provider',
  providerRevision: 3,
  credentialRevision: 2,
  model: 'runtime-model',
  reasoningEffort: 'high',
  attempt: 1,
  generation: 4,
}

const provider: RuntimeProviderSnapshot = {
  id: 'runtime-provider',
  displayName: 'Runtime Provider',
  protocol: 'openai-compatible',
  baseUrl: 'https://runtime.example.test/v1',
  revision: 3,
  credentialRevision: 2,
}

function fixture(context: Parameters<typeof createProviderPaths>[0]) {
  const { root, paths } = createProviderPaths(context)
  const plans = new RuntimeLaunchPlanRegistry(paths)
  const adapters = new RuntimeAdapterRegistry()
  return { root, paths, plans, adapters }
}

test('only the verified Codex version and compatible protocol may prepare a launch', async (context) => {
  const { plans, adapters } = fixture(context)
  const plan = plans.create(input)

  const prepared = await adapters.prepare({
    plan,
    provider,
    runtimeVersion: 'codex-cli 0.172.0 (build 1)',
  })
  assert.equal(prepared.runtimeVersion, '0.172.0')
  assert.deepEqual(prepared.environment, { CODEX_HOME: plan.runtimeHome })
  assert.equal(prepared.credentialEnv, 'OPENRIGWEB_PROVIDER_KEY')
  assert.equal(JSON.stringify(prepared).includes('sk-'), false)

  await assert.rejects(
    adapters.prepare({ plan, provider, runtimeVersion: '0.173.0' }),
    /尚未通过验证/,
  )
  await assert.rejects(
    adapters.prepare({
      plan,
      provider: { ...provider, protocol: 'anthropic-compatible' },
      runtimeVersion: '0.172.0',
    }),
    /不兼容/,
  )

  for (const runtime of ['claude-code', 'pi'] as const) {
    await assert.rejects(
      adapters.prepare({
        plan: plans.create({ ...input, runtime }),
        provider,
        runtimeVersion: '1.0.0',
      }),
      /启动已拒绝/,
    )
  }
})

test('Codex configuration stays private, contains no API key, and replaces existing symlinks', async (context) => {
  const { root, plans, adapters } = fixture(context)
  const plan = plans.create(input)
  const config = join(plan.runtimeHome, 'config.toml')
  const victim = join(root, 'victim.txt')
  writeFileSync(victim, 'must-not-change', { mode: 0o600 })
  symlinkSync(victim, config)

  await adapters.prepare({ plan, provider, runtimeVersion: '0.172.0' })

  const entry = lstatSync(config)
  assert.equal(entry.isFile(), true)
  assert.equal(entry.isSymbolicLink(), false)
  assert.equal(entry.mode & 0o777, 0o600)
  assert.equal(readFileSync(victim, 'utf8'), 'must-not-change')
  const text = readFileSync(config, 'utf8')
  assert.match(text, /model = "runtime-model"/)
  assert.match(text, /base_url = "https:\/\/runtime\.example\.test\/v1"/)
  assert.match(text, /env_key = "OPENRIGWEB_PROVIDER_KEY"/)
  assert.equal(text.includes('sk-'), false)
})

test('runtime adapter refuses a symlinked or exposed runtime home', async (context) => {
  const { root, plans, adapters } = fixture(context)
  const plan = plans.create(input)
  const target = join(root, 'private-target')
  mkdirSync(target, { mode: 0o700 })
  rmSync(plan.runtimeHome, { recursive: true })
  symlinkSync(target, plan.runtimeHome)

  await assert.rejects(
    adapters.prepare({ plan, provider, runtimeVersion: '0.172.0' }),
    /运行时配置目录已失效/,
  )
  assert.deepEqual(readdirSync(target), [])
})

test('runtime adapters expose one explicit unsupported or experimental default set', () => {
  const registry = new RuntimeAdapterRegistry(defaultRuntimeAdapters())
  assert.equal(registry.status('codex'), 'verified')
  assert.equal(registry.status('claude-code'), 'experimental')
  assert.equal(registry.status('pi'), 'unknown')
  assert.equal(registry.status('terminal' as never), 'unsupported')
})
