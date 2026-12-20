import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CredentialBroker, FileCredentialStore } from '../server/credentials.ts'
import { ProviderAdapterRegistry } from '../server/provider-adapters.ts'
import { ProviderService } from '../server/provider-service.ts'
import { RuntimeBridge } from '../server/runtime-bridge.ts'
import {
  RuntimeLaunchPlanRegistry,
  type RuntimeLaunchPlanInput,
} from '../server/runtime-launch-plan.ts'
import { adapterHarness, createProviderPaths } from './provider-fixture.ts'

const secret = 'sk-runtime-wrapper-test-only'
const wrapper = join(process.cwd(), 'scripts', 'runtime-wrapper.ts')
const tsxLoader = import.meta.resolve('tsx')

function command(
  socketPath: string,
  tokenFile: string,
  planId: string,
  target: string[],
) {
  return [
    '--import',
    tsxLoader,
    wrapper,
    '--socket',
    socketPath,
    '--token-file',
    tokenFile,
    '--plan',
    planId,
    '--runtime',
    'codex',
    '--runtime-version',
    process.versions.node,
    '--node',
    'main.frontend',
    '--session',
    'main-frontend@wrapper-rig',
    '--generation',
    '7',
    '--runtime-generation',
    'codex-0.172.0-test',
    '--',
    ...target,
  ]
}

function runWrapper(args: string[], cwd: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

async function fixture(context: TestContext) {
  const { root, paths } = createProviderPaths(context)
  const store = new FileCredentialStore(join(paths.config, 'credentials.json'))
  const harness = adapterHarness('openai-compatible')
  const providers = new ProviderService(paths, store, {
    adapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  const provider = await providers.create({
    displayName: '包装器供应商',
    protocol: 'openai-compatible',
    baseUrl: 'https://wrapper.example.test/v1',
  })
  const configured = await providers.setCredential(provider.id, provider.revision, secret)
  const input: RuntimeLaunchPlanInput = {
    runtime: 'codex',
    rigId: 'wrapper-rig',
    nodeId: 'main.frontend',
    seat: 'main.frontend',
    session: 'main-frontend@wrapper-rig',
    agentId: 'frontend',
    providerId: provider.id,
    providerRevision: Number(configured.revision),
    credentialRevision: 1,
    model: 'wrapper-model',
    attempt: 1,
    generation: 7,
  }
  const plans = new RuntimeLaunchPlanRegistry(paths)
  const broker = new CredentialBroker(store)
  const bridge = new RuntimeBridge(paths, providers, broker)
  await bridge.start()
  context.after(async () => {
    await bridge.close()
    rmSync(bridge.directory, { recursive: true, force: true })
  })
  const grantDirectory = join(root, 'grants')
  const plan = plans.create(input)
  const grant = bridge.register({ plan, credentialEnv: 'OPENRIGWEB_PROVIDER_KEY' })
  const tokenFile = join(grantDirectory, 'grant-token')
  const prepareGrant = (mode = 0o600) => {
    mkdirSync(grantDirectory, { mode: 0o700, recursive: true })
    writeFileSync(tokenFile, grant.token, { mode })
    chmodSync(tokenFile, mode)
  }
  return { root, bridge, plan, grant, tokenFile, prepareGrant }
}

test('wrapper injects one scoped credential and execs the original command in place', async (context) => {
  const f = await fixture(context)
  f.prepareGrant()
  const target = [
    process.execPath,
    '-e',
    'process.stdout.write(JSON.stringify({key:process.env.OPENRIGWEB_PROVIDER_KEY,argv:process.argv.slice(1),cwd:process.cwd()}))',
    'alpha',
    'two words',
  ]
  const result = await runWrapper(command(f.bridge.socketPath, f.tokenFile, f.plan.id, target), f.root)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, '')
  const observed = JSON.parse(result.stdout)
  assert.equal(observed.key, secret)
  assert.deepEqual(observed.argv, ['alpha', 'two words'])
  assert.equal(observed.cwd, realpathSync(f.root))
  assert.equal(existsSync(f.tokenFile), false)
})

test('wrapper fails closed without running the runtime when the bridge is unavailable', async (context) => {
  const f = await fixture(context)
  f.prepareGrant()
  const marker = join(f.root, 'must-not-run')
  const target = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`]
  await f.bridge.close()
  const result = await runWrapper(command(f.bridge.socketPath, f.tokenFile, f.plan.id, target), f.root)
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'OpenRigWeb runtime credential unavailable\n')
  assert.equal(result.stderr.includes(f.grant.token), false)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(f.tokenFile), false)
})

test('wrapper refuses symlinked token files and malformed bridge responses', async (context) => {
  const f = await fixture(context)
  f.prepareGrant()
  const victim = join(f.root, 'victim-token')
  writeFileSync(victim, f.grant.token, { mode: 0o600 })
  rmSync(f.tokenFile)
  symlinkSync(victim, f.tokenFile)
  const marker = join(f.root, 'symlink-must-not-run')
  const target = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'ran')`]
  let result = await runWrapper(command(f.bridge.socketPath, f.tokenFile, f.plan.id, target), f.root)
  assert.equal(result.code, 1)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(victim), true)

  const directory = mkdtempSync('/private/tmp/openrig-wrapper-')
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const socketPath = join(directory, 's.sock')
  const tokenFile = join(directory, 'token')
  writeFileSync(tokenFile, f.grant.token, { mode: 0o600 })
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.end(JSON.stringify({
        ok: true,
        credentialEnv: 'OPENRIGWEB_PROVIDER_KEY',
        secret,
        unexpected: true,
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  result = await runWrapper(command(socketPath, tokenFile, f.plan.id, target), f.root)
  assert.equal(result.code, 1)
  assert.equal(existsSync(marker), false)
})

test('wrapper verifies the appended runtime before consuming its credential grant', async (context) => {
  const f = await fixture(context)
  f.prepareGrant()
  const runtime = join(f.root, 'wrong-runtime')
  const marker = join(f.root, 'wrong-runtime-ran')
  writeFileSync(
    runtime,
    `#!/bin/sh\nprintf '%s\\n' 'codex-cli 0.171.0'\nif [ \"$1\" != '--version' ]; then touch '${marker}'; fi\n`,
    { mode: 0o700 },
  )
  const original = command(f.bridge.socketPath, f.tokenFile, f.plan.id, [runtime, 'run'])
  const result = await runWrapper(original, f.root)
  assert.equal(result.code, 1)
  assert.equal(result.stderr, 'OpenRigWeb runtime credential unavailable\n')
  assert.equal(existsSync(f.tokenFile), true)
  assert.equal(existsSync(marker), false)

  const token = await import('node:fs').then(({ readFileSync }) => readFileSync(f.tokenFile, 'utf8'))
  assert.equal(token, f.grant.token)
  const target = [process.execPath, '-e', 'process.stdout.write(process.env.OPENRIGWEB_PROVIDER_KEY)']
  const verified = await runWrapper(
    command(f.bridge.socketPath, f.tokenFile, f.plan.id, target),
    f.root,
  )
  assert.equal(verified.code, 0, verified.stderr)
  assert.equal(verified.stdout, secret)
})
