import assert from 'node:assert/strict'
import { rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  CredentialBroker,
  FileCredentialStore,
  type CredentialStore,
} from '../server/credentials.ts'
import { ProviderAdapterRegistry } from '../server/provider-adapters.ts'
import { ProviderService } from '../server/provider-service.ts'
import { RuntimeBridge, type RuntimeBridgeGrant } from '../server/runtime-bridge.ts'
import {
  RuntimeLaunchPlanRegistry,
  type RuntimeLaunchPlan,
  type RuntimeLaunchPlanInput,
} from '../server/runtime-launch-plan.ts'
import { adapterHarness, createProviderPaths } from './provider-fixture.ts'

const secret = 'sk-runtime-bridge-test-only'
const runtimeGeneration = 'codex-0.172.0-test-generation'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function fixture(
  context: TestContext,
  options: {
    store?: CredentialStore
    now?: () => number
    grantTtlMs?: number
    requestTimeoutMs?: number
  } = {},
) {
  const { paths } = createProviderPaths(context)
  const fileStore = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const store = options.store ?? fileStore
  const harness = adapterHarness('openai-compatible')
  const providers = new ProviderService(paths, store, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  const provider = await providers.create({
    displayName: '桥接供应商',
    protocol: 'openai-compatible',
    baseUrl: 'https://bridge.example.test/v1',
  })
  const configured = await providers.setCredential(provider.id, provider.revision, secret)
  const registry = new RuntimeLaunchPlanRegistry(paths)
  const input: RuntimeLaunchPlanInput = {
    runtime: 'codex',
    rigId: 'bridge-rig',
    nodeId: 'main.frontend',
    seat: 'main.frontend',
    session: 'main-frontend@bridge-rig',
    agentId: 'frontend',
    providerId: provider.id,
    providerRevision: Number(configured.revision),
    credentialRevision: 1,
    model: 'bridge-model',
    reasoningEffort: 'high',
    attempt: 1,
    generation: 7,
  }
  const broker = new CredentialBroker(store)
  const bridge = new RuntimeBridge(
    paths,
    providers,
    broker,
    options.now,
    options.grantTtlMs,
    options.requestTimeoutMs,
  )
  context.after(async () => {
    await bridge.close()
    rmSync(bridge.directory, { recursive: true, force: true })
  })
  return { paths, providers, registry, input, broker, bridge }
}

function grantAndClaim(
  bridge: RuntimeBridge,
  plan: RuntimeLaunchPlan,
) {
  const grant = bridge.register({ plan, credentialEnv: 'OPENRIGWEB_PROVIDER_KEY' })
  return {
    grant,
    request: {
      planId: plan.id,
      grantToken: grant.token,
      runtime: plan.runtime,
      nodeId: plan.nodeId,
      session: plan.session,
      generation: plan.generation,
      runtimeGeneration,
    },
  }
}

function exchange(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let response = ''
    let opened = false
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      opened = true
      socket.end(payload)
    })
    socket.on('data', (chunk: string) => {
      response += chunk
    })
    socket.on('error', (error) => {
      if (!opened) reject(error)
    })
    socket.on('close', () => resolve(response))
  })
}

function stall(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let response = ''
    let opened = false
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      opened = true
    })
    socket.on('data', (chunk: string) => {
      response += chunk
    })
    socket.on('error', (error) => {
      if (!opened) reject(error)
    })
    socket.on('close', () => resolve(response))
  })
}

test('bridge grants have one TTL sample and only one exact claim can redeem them', async (context) => {
  let reads = 0
  const f = await fixture(context, { now: () => 1_000_000 + 1_000 * reads++ })
  const plan = f.registry.create(f.input)
  const { grant, request } = grantAndClaim(f.bridge, plan)
  assert.equal(Date.parse(grant.expiresAt), 1_000_000 + 120_000)
  assert.equal(reads, 1)

  const results = await Promise.allSettled([
    f.bridge.claim(request),
    f.bridge.claim(request),
  ])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  const fulfilled = results.find((result) => result.status === 'fulfilled')
  assert.deepEqual(fulfilled?.value, {
    ok: true,
    credentialEnv: 'OPENRIGWEB_PROVIDER_KEY',
    secret,
  })
  const rejected = results.find((result) => result.status === 'rejected')
  assert.equal(String(rejected?.reason), 'Error: credential_unavailable')

  await assert.rejects(f.bridge.claim(request), /credential_unavailable/)
})

test('any mismatched or extra claim field consumes the grant and collapses errors', async (context) => {
  const f = await fixture(context)
  const plan = f.registry.create(f.input)
  for (const mutation of [
    { session: 'other@rig' },
    { runtimeGeneration: '' },
    { extra: 'must-be-rejected' },
  ]) {
    const { request } = grantAndClaim(f.bridge, plan)
    await assert.rejects(f.bridge.claim({ ...request, ...mutation }), /credential_unavailable/)
    await assert.rejects(f.bridge.claim(request), /credential_unavailable/)
  }
})

test('closing during a pending credential read revokes the lease and returns no secret', async (context) => {
  let stored = secret
  let blockReads = false
  const started = deferred<void>()
  const release = deferred<string>()
  const store: CredentialStore = {
    info: { backend: 'file', secure: false, available: true, message: 'test' },
    async get() {
      if (!blockReads) return stored
      started.resolve()
      return release.promise
    },
    async set(_ref, value) {
      stored = value
    },
    async delete() {
      stored = ''
    },
  }
  const f = await fixture(context, { store })
  blockReads = true
  const plan = f.registry.create(f.input)
  const { request } = grantAndClaim(f.bridge, plan)
  const claim = f.bridge.claim(request)
  await started.promise
  const closing = f.bridge.close()
  release.resolve(stored)
  await assert.rejects(claim, /credential_unavailable/)
  await closing
  assert.throws(
    () => f.bridge.register({ plan, credentialEnv: 'OPENRIGWEB_PROVIDER_KEY' }),
    /已关闭/,
  )
})

test('socket bridge enforces private permissions, strict JSON and bounded requests', async (context) => {
  const f = await fixture(context, { requestTimeoutMs: 40 })
  const plan = f.registry.create(f.input)
  const { request } = grantAndClaim(f.bridge, plan)
  await f.bridge.start()
  assert.equal(statSync(f.bridge.directory).mode & 0o777, 0o700)
  assert.equal(statSync(f.bridge.socketPath).mode & 0o777, 0o600)
  assert.ok(Buffer.byteLength(f.bridge.socketPath) <= 96)

  const invalid = await exchange(f.bridge.socketPath, '{not-json')
  assert.deepEqual(JSON.parse(invalid), { ok: false, error: 'credential_unavailable' })
  const oversized = await exchange(f.bridge.socketPath, 'x'.repeat(9000))
  assert.deepEqual(JSON.parse(oversized), { ok: false, error: 'credential_unavailable' })
  const success = await exchange(f.bridge.socketPath, JSON.stringify(request))
  assert.deepEqual(JSON.parse(success), {
    ok: true,
    credentialEnv: 'OPENRIGWEB_PROVIDER_KEY',
    secret,
  })

  const stalled = await stall(f.bridge.socketPath)
  assert.deepEqual(JSON.parse(stalled), { ok: false, error: 'credential_unavailable' })
})
