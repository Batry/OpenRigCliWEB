import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CredentialBroker } from '../server/credentials.ts'
import type { InstallManager } from '../server/install-manager.ts'
import { ProviderAdapterRegistry } from '../server/provider-adapters.ts'
import { ProviderService } from '../server/provider-service.ts'
import {
  RuntimeAdapterRegistry,
  type RuntimeAdapter,
} from '../server/runtime-adapters.ts'
import { RuntimeBridge } from '../server/runtime-bridge.ts'
import { RuntimeLaunchPlanRegistry } from '../server/runtime-launch-plan.ts'
import {
  RuntimeSeatLauncher,
  type RuntimeSeatLauncherOptions,
  type RuntimeSeatLaunchRequest,
  type RuntimeWrapperCommand,
} from '../server/runtime-seat-launcher.ts'
import { adapterHarness, memoryCredentialStore } from './provider-fixture.ts'
import { createRuntimeFixture } from './runtime-fixture.ts'

const apiKey = 'sk-runtime-seat-launcher-test-only'
const runtimeVersion = '0.172.0'

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('等待运行时资源清理超时')
    await delay(5)
  }
}

function launchReceipt(role = 'frontend') {
  return {
    ok: true,
    result: {
      podNamespace: 'main',
      node: { logicalId: `main.${role}`, status: 'launched' },
    },
  }
}

function runtimeScript(root: string, output: string) {
  const directory = join(root, 'runtime-bin')
  const executable = join(directory, 'codex')
  mkdirSync(directory, { recursive: true })
  writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`)
  chmodSync(executable, 0o755)
  return executable
}

async function harness(
  context: TestContext,
  options: {
    grantTtlMs?: number
    runtimeOutput?: string
    codexAdapter?: RuntimeAdapter
  } = {},
) {
  const runtime = createRuntimeFixture(context, { env: { PATH: '' } })
  await runtime.manager().installManaged()
  const clock = { value: 1_800_000_000_000 }
  const now = () => clock.value
  const credentials = memoryCredentialStore()
  const providerAdapter = adapterHarness('openai-compatible')
  const providers = new ProviderService(runtime.paths, credentials.store, {
    adapters: new ProviderAdapterRegistry([providerAdapter.adapter]),
  })
  const provider = await providers.create({
    displayName: '运行时 Seat 测试供应商',
    protocol: 'openai-compatible',
    baseUrl: 'https://seat-provider.example.test/v1',
  })
  const configured = await providers.setCredential(provider.id, provider.revision, apiKey)
  const broker = new CredentialBroker(credentials.store)
  const bridge = new RuntimeBridge(
    runtime.paths,
    providers,
    broker,
    now,
    options.grantTtlMs ?? 40,
  )
  const plans = new RuntimeLaunchPlanRegistry(runtime.paths, () => new Date(now()))
  const executable = runtimeScript(runtime.root, options.runtimeOutput ?? runtimeVersion)
  const cwd = realpathSync(runtime.root)
  const agentFile = join(runtime.root, 'implementer.yaml')
  writeFileSync(agentFile, 'name: implementer\n')
  const request: RuntimeSeatLaunchRequest = {
    rigId: 'seat-test-rig',
    rigName: 'seat-test',
    agentId: 'frontend',
    runtime: 'codex',
    cwd,
    providerId: provider.id,
    providerRevision: Number(configured.revision),
    credentialRevision: Number(configured.credential.revision),
    model: 'codex-test-model',
    reasoningEffort: 'high',
    attempt: 1,
    generation: 7,
    expectedRuntimeVersion: runtimeVersion,
  }
  const wrappers: RuntimeWrapperCommand = {
    command: process.execPath,
    args: ['/opt/openrigweb-test/runtime-wrapper.mjs'],
  }
  const adapters = new RuntimeAdapterRegistry(
    options.codexAdapter ? [options.codexAdapter] : undefined,
  )
  const launchers: RuntimeSeatLauncher[] = []
  const createLauncher = (overrides: Partial<RuntimeSeatLauncherOptions> = {}) => {
    const launcher = new RuntimeSeatLauncher({
      manager: runtime.manager(),
      providers,
      plans,
      adapters,
      bridge,
      resolveRuntimeExecutable: async () => executable,
      wrapper: wrappers,
      agents: { resolve: async () => `path:${agentFile}` },
      paths: runtime.paths,
      env: { PATH: '' },
      now,
      ...overrides,
    })
    launchers.push(launcher)
    return launcher
  }
  context.after(async () => {
    await Promise.allSettled(launchers.map((launcher) => launcher.close()))
    await bridge.close()
    rmSync(bridge.directory, { recursive: true, force: true })
  })

  return {
    runtime,
    clock,
    now,
    providers,
    provider,
    configured,
    bridge,
    plans,
    executable,
    cwd,
    agentFile,
    request,
    wrappers,
    createLauncher,
  }
}

interface CapturedAdd {
  executable: string
  args: string[]
  cwd: string
  timeoutMs: number
  fragmentPath: string
  directory: string
  tokenFile: string
  planId: string
  token: string
  rawFragment: string
  fragment: {
    member: {
      agent_ref: string
      launch_wrapper: string[]
      [key: string]: unknown
    }
    edges: unknown[]
  }
  directoryMode: number
  fragmentMode: number
  tokenMode: number
}

function captureAdd(captured: CapturedAdd[], receipt: unknown = launchReceipt()) {
  return async (input: {
    executable: string
    args: string[]
    cwd: string
    timeoutMs: number
  }) => {
    const fragmentPath = input.args[3]
    const rawFragment = readFileSync(fragmentPath, 'utf8')
    const fragment = JSON.parse(rawFragment) as CapturedAdd['fragment']
    const wrapper = fragment.member.launch_wrapper
    assert.ok(Array.isArray(wrapper))
    const tokenIndex = wrapper.indexOf('--token-file')
    assert.ok(tokenIndex >= 0)
    const tokenFile = wrapper[tokenIndex + 1]
    const planIndex = wrapper.indexOf('--plan')
    assert.ok(planIndex >= 0)
    const planId = wrapper[planIndex + 1]
    const directory = join(fragmentPath, '..')
    captured.push({
      ...input,
      fragmentPath,
      directory,
      tokenFile,
      planId,
      token: readFileSync(tokenFile, 'utf8'),
      rawFragment,
      fragment,
      directoryMode: statSync(directory).mode & 0o777,
      fragmentMode: statSync(fragmentPath).mode & 0o777,
      tokenMode: statSync(tokenFile).mode & 0o777,
    })
    return receipt
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function planFiles(f: Awaited<ReturnType<typeof harness>>) {
  if (!existsSync(f.plans.directory)) return []
  return statSync(f.plans.directory).isDirectory()
    ? readdirSync(f.plans.directory).filter((name) => name.endsWith('.json')).sort()
    : []
}

function claimInput(f: Awaited<ReturnType<typeof harness>>, captured: CapturedAdd) {
  return {
    planId: captured.planId,
    grantToken: captured.token,
    runtime: 'codex',
    nodeId: 'main.frontend',
    session: 'main-frontend@seat-test',
    generation: 7,
    runtimeGeneration: runtimeVersion,
  }
}

const unixTest = process.platform === 'win32' ? test.skip : test

unixTest('launcher accepts a custom Agent ID and forwards its explicit OpenRig Agent contract', async (context) => {
  const f = await harness(context)
  const captured: CapturedAdd[] = []
  const resolved: Array<[string, string | undefined]> = []
  const launcher = f.createLauncher({
    agents: {
      resolve: async (agentId, openRigAgentId) => {
        resolved.push([agentId, openRigAgentId])
        return `path:${f.agentFile}`
      },
    },
    executeAdd: captureAdd(captured, launchReceipt('release-manager')),
  })
  await assert.rejects(launcher.launch({ ...f.request, agentId: '--new-pod' }), /无效的 Agent 编号/)
  assert.equal(captured.length, 0)

  const result = await launcher.launch({
    ...f.request,
    agentId: 'release-manager',
    openRigAgentId: 'team-release-agent',
  })
  assert.deepEqual(resolved, [['release-manager', 'team-release-agent']])
  assert.equal(captured[0].fragment.member.id, 'release-manager')
  assert.equal(result.nodeId, 'main.release-manager')
  assert.equal(result.seat, 'main.release-manager')
  assert.equal(result.session, 'main-release-manager@seat-test')
  assert.equal(result.planId, captured[0].planId)
  const plan = JSON.parse(readFileSync(join(f.plans.directory, `${captured[0].planId}.json`), 'utf8'))
  assert.equal(plan.version, 2)
  assert.equal(plan.agentId, 'release-manager')
  assert.equal('role' in plan, false)
})

unixTest('launcher requires a canonical absolute Seat working directory', async (context) => {
  const f = await harness(context)
  const captured: CapturedAdd[] = []
  const launcher = f.createLauncher({ executeAdd: captureAdd(captured) })
  await assert.rejects(launcher.launch({ ...f.request, cwd: 'relative-project' }), /规范化的绝对路径/)
  await assert.rejects(launcher.launch({ ...f.request, cwd: `${f.cwd}/project/..` }), /规范化的绝对路径/)
  assert.equal(captured.length, 0)
})

unixTest('a damaged explicit OpenRig path blocks launch without managed fallback', async (context) => {
  const f = await harness(context)
  const captured: CapturedAdd[] = []
  const missing = join(f.runtime.root, 'missing-rig')
  const launcher = f.createLauncher({
    manager: f.runtime.manager({ env: { PATH: '', RIG_BIN: missing } }),
    executeAdd: captureAdd(captured),
  })
  await assert.rejects(launcher.launch(f.request), /显式配置的 OpenRig CLI 不可用/)
  assert.equal(captured.length, 0)
  assert.equal((await f.runtime.manager().inspect()).managed?.state, 'ready')
})

unixTest('launcher rejects an OpenRig CLI found only through PATH', async (context) => {
  const f = await harness(context)
  const bin = join(f.runtime.root, 'path-bin')
  const rig = join(bin, 'rig')
  mkdirSync(bin, { recursive: true })
  writeFileSync(rig, `#!/bin/sh\nprintf '%s\\n' '1.2.3'\n`)
  chmodSync(rig, 0o755)
  const manager = f.runtime.manager({ env: { PATH: bin } })
  const inspection = await manager.inspect()
  assert.equal(inspection.path[0]?.source, 'path')
  const captured: CapturedAdd[] = []
  const launcher = f.createLauncher({
    manager: {
      inspect: async () => ({
        ...inspection,
        preferred: inspection.path[0],
        explicit: undefined,
        managed: { source: 'managed', state: 'missing', message: '尚未安装管理版本' },
      }),
    } as unknown as InstallManager,
    executeAdd: captureAdd(captured),
  })
  await assert.rejects(launcher.launch(f.request), /未找到已校验的受管 OpenRig CLI/)
  assert.equal(captured.length, 0)
})

unixTest('a managed OpenRig whose manifest no longer matches is rejected', async (context) => {
  const f = await harness(context)
  const manifest = {
    ...f.runtime.manifest,
    openRig: { ...f.runtime.manifest.openRig, version: '9.9.9' },
  }
  const manager = f.runtime.manager({ manifest })
  const inspection = await manager.inspect()
  assert.equal(inspection.managed?.state, 'ready')
  assert.equal(inspection.managed?.manifestMatch, false)
  const captured: CapturedAdd[] = []
  const launcher = f.createLauncher({ manager, executeAdd: captureAdd(captured) })
  await assert.rejects(launcher.launch(f.request), /安装清单不一致/)
  assert.equal(captured.length, 0)
})

unixTest('runtime probing rejects mismatched and multi-line version output', async (context) => {
  for (const output of ['0.171.0', `codex-cli ${runtimeVersion}\nwarning: diagnostic`]) {
    const f = await harness(context, { runtimeOutput: output })
    const captured: CapturedAdd[] = []
    const launcher = f.createLauncher({ executeAdd: captureAdd(captured) })
    await assert.rejects(launcher.launch(f.request), /AI 运行时版本不匹配/)
    assert.equal(captured.length, 0)
  }
})

unixTest('Agent resolution failures do not create plans or launch files', async (context) => {
  const f = await harness(context)
  const launcher = f.createLauncher({
    agents: { resolve: async () => Promise.reject(new Error('Agent 无法唯一解析')) },
  })
  await assert.rejects(launcher.launch(f.request), /Agent 无法唯一解析/)
  assert.deepEqual(planFiles(f), [])
})

unixTest('adapter preparation failure removes the launch plan', async (context) => {
  const failing: RuntimeAdapter = {
    runtime: 'codex',
    status: 'verified',
    verifiedVersions: [runtimeVersion],
    supportedProtocols: ['openai-compatible'],
    exactVersionRequired: true,
    async prepare() {
      throw new Error('adapter preparation failed')
    },
  }
  const f = await harness(context, { codexAdapter: failing })
  const captured: CapturedAdd[] = []
  const launcher = f.createLauncher({ executeAdd: captureAdd(captured) })
  await assert.rejects(launcher.launch(f.request), /adapter preparation failed/)
  assert.equal(captured.length, 0)
  assert.deepEqual(planFiles(f), [])
})

unixTest('a mismatched rig add receipt revokes every launch resource', async (context) => {
  const f = await harness(context)
  const captured: CapturedAdd[] = []
  const launcher = f.createLauncher({
    executeAdd: captureAdd(captured, launchReceipt('backend')),
  })
  await assert.rejects(launcher.launch(f.request), /无法确认 Agent Seat/)
  assert.equal(captured.length, 1)
  assert.equal(existsSync(captured[0].directory), false)
  assert.equal(existsSync(captured[0].tokenFile), false)
  assert.deepEqual(planFiles(f), [])
  await assert.rejects(f.bridge.claim(claimInput(f, captured[0])), /credential_unavailable/)
})

unixTest('a successful launch writes a private fragment, retains only its token, and expires cleanly', async (context) => {
  const f = await harness(context, { grantTtlMs: 250 })
  const captured: CapturedAdd[] = []
  const launcher = f.createLauncher({ executeAdd: captureAdd(captured) })
  const result = await launcher.launch(f.request)
  assert.equal(captured.length, 1)
  const add = captured[0]
  assert.equal(result.planId, add.planId)
  assert.equal(result.nodeId, 'main.frontend')
  assert.equal(add.directoryMode, 0o700)
  assert.equal(add.fragmentMode, 0o600)
  assert.equal(add.tokenMode, 0o600)
  assert.equal(add.fragment.member.agent_ref, `path:${f.agentFile}`)
  assert.deepEqual(add.fragment.edges, [])
  assert.equal(add.rawFragment.includes(apiKey), false)
  assert.equal(add.rawFragment.includes(add.token), false)
  assert.equal(add.args.some((arg) => arg.includes(apiKey) || arg.includes(add.token)), false)

  const wrapper = add.fragment.member.launch_wrapper
  assert.deepEqual(wrapper, [
    f.wrappers.command,
    ...(f.wrappers.args ?? []),
    '--socket', f.bridge.socketPath,
    '--token-file', add.tokenFile,
    '--plan', add.planId,
    '--runtime', 'codex',
    '--runtime-version', runtimeVersion,
    '--node', 'main.frontend',
    '--session', 'main-frontend@seat-test',
    '--generation', '7',
    '--runtime-generation', runtimeVersion,
    '--', realpathSync(f.executable),
  ])
  assert.deepEqual(add.args, ['add', 'seat-test-rig', 'main', add.fragmentPath, '--json'])
  assert.equal(add.executable, realpathSync((await f.runtime.manager().inspect()).managed!.executable!))
  assert.equal(existsSync(add.fragmentPath), false)
  assert.equal(existsSync(add.tokenFile), true)
  assert.equal(f.plans.require(add.planId).model, f.request.model)

  const claimed = await f.bridge.claim(claimInput(f, add))
  assert.deepEqual(claimed, {
    ok: true,
    credentialEnv: 'OPENRIGWEB_PROVIDER_KEY',
    secret: apiKey,
  })
  f.clock.value += 10_000
  await waitFor(() => !existsSync(add.directory))
  assert.equal(existsSync(add.tokenFile), false)
  assert.deepEqual(planFiles(f), [])
  assert.throws(() => f.plans.require(add.planId), /不存在或已经失效/)
  assert.equal(claimed.secret, apiKey)
})

unixTest('close waits for an in-flight launch, cancels it, and cleans its resources', async (context) => {
  const f = await harness(context)
  const entered = deferred<void>()
  const finish = deferred<unknown>()
  let directory: string | undefined
  let planId: string | undefined
  const launcher = f.createLauncher({
    executeAdd: async (input) => {
      const captured: CapturedAdd[] = []
      const capture = captureAdd(captured)
      const pending = capture(input)
      await pending
      directory = captured[0].directory
      planId = captured[0].planId
      entered.resolve()
      return finish.promise
    },
  })
  const launch = launcher.launch(f.request)
  await entered.promise
  const closing = launcher.close()
  finish.resolve(launchReceipt())
  await assert.rejects(launch, /启动器已关闭/)
  await closing
  assert.ok(directory)
  assert.ok(planId)
  assert.equal(existsSync(directory), false)
  assert.deepEqual(planFiles(f), [])
  await assert.rejects(launcher.launch(f.request), /启动器已关闭/)
})
