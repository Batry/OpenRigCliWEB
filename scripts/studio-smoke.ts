// Run in WSL against a dedicated temporary daemon, never an existing project.
// The responders below emulate an AI runtime with real, isolated Terminal seats.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { cli, findCLI } from '../server/cli.ts'
import { resolvePlatformPaths } from '../server/platform-paths.ts'
import { OpenRigMonitor } from '../server/monitor.ts'
import { NativeTeam } from '../server/orchestrator/native.ts'
import { Scheduler } from '../server/orchestrator/scheduler.ts'
import { proofPath } from '../server/orchestrator/workflow.ts'
import { Scopes } from '../server/scopes.ts'
import type {
  RuntimeSeatLaunchRequest,
  RuntimeSeatLaunchResult,
} from '../server/runtime-seat-launcher.ts'
import type { Project, RunJson } from '../shared/types.ts'
import { roles, type Role, type Step } from '../shared/development.ts'
import type { AgentModelBinding } from '../shared/providers.ts'

const home = process.env.OPENRIG_HOME || ''
assert.match(home, /^\/tmp\/rigcliweb-test-[a-zA-Z0-9]+(?:\/instance)?$/)
assert.equal(realpathSync(home), home)
const port = Number(process.env.RIGWEB_DAEMON_PORT)
assert.ok(Number.isInteger(port) && port > 1024 && port !== 7433)
const paths = resolvePlatformPaths({ env: { ...process.env, OPENRIG_HOME: home } })
const { run } = cli(findCLI(paths), home, paths)
const monitor = new OpenRigMonitor(run, home)
const state = await monitor.read(true)
assert.equal(state.endpoint, `http://127.0.0.1:${port}`)
assert.equal(state.state, 'running')
const name = 'studio-' + randomUUID().slice(0, 8),
  path = join(home, name)
await run(['config', 'init-workspace', '--root', path, '--json'])
const result = await run(['create', name, '--runtime', 'terminal', '--cwd', path, '--json'], path)
const p: Project = {
  id: randomUUID(),
  name,
  rigId: result.rigId,
  rigName: name,
  runtime: 'codex',
  path,
  ready: true,
  stage: 'running',
  created: new Date().toISOString(),
  message: '',
  opId: randomUUID(),
}
assert.ok(p.rigId)
// The lead is an operator-owned prerequisite. Workers are added by the real
// RuntimeSeatLauncher in production and by the terminal-backed stub below.
await run(
  ['grow', p.rigId, 'lead', '--pod', 'main', '--runtime', 'terminal', '--cwd', path, '--json'],
  path,
)
const simulate: RunJson = async (args, cwd, ms) => {
  const command = [...args]
  const row = await run(command, cwd, ms)
  if (args[0] === 'seat') {
    assert.equal(row.rig_id, p.rigId)
    assert.equal(row.runtime, 'terminal')
    return { ...row, runtime: 'codex' }
  }
  return row
}
const launcher = {
  launch: async (request: RuntimeSeatLaunchRequest): Promise<RuntimeSeatLaunchResult> => {
    assert.equal(request.rigId, p.rigId)
    await run(
      [
        'grow',
        request.rigId,
        request.agentId,
        '--pod',
        'main',
        '--runtime',
        'terminal',
        '--cwd',
        path,
        '--json',
      ],
      path,
    )
    return {
      planId: `smoke-${request.agentId}-${request.attempt}-${request.generation}`,
      nodeId: `main.${request.agentId}`,
      seat: `main.${request.agentId}`,
      session: `main-${request.agentId}@${name}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
  },
  expectedRuntimeVersion: () => '0.172.0',
}
const team = new NativeTeam(
  simulate,
  async () => {
    const snapshot = await monitor.read(true)
    assert.equal(snapshot.endpoint, state.endpoint)
    const rig = snapshot.rigs.find((r) => r.id === p.rigId)
    assert.ok(rig && rig.seats.every((s) => s.runtime === 'terminal' && s.cwd === path))
    return {
      ...snapshot,
      rigs: [{ ...rig, seats: rig.seats.map((s) => ({ ...s, runtime: 'codex' })) }],
    }
  },
  launcher,
)
function respond(s: Step) {
  assert.equal(s.session, `main-${s.role}@${name}`)
  const ref = proofPath(s)
  const proof =
    s.phase === 'plan'
      ? { plan: { builder: 'write example.md' } }
      : s.role === 'qa'
        ? {
            checks: [
              { kind: 'build', command: 'test -s SPEC.md', exitCode: 0, output: 'SPEC.md exists' },
              { kind: 'test', command: 'test -s example.md', exitCode: 0, output: 'example.md exists' },
            ],
          }
        : s.role === 'reviewer'
          ? { verdict: 'PASS', review: 'Simulated review of the fixture' }
          : undefined
  if (s.phase === 'build') writeFileSync(join(path, 'example.md'), 'example')
  if (s.role === 'qa')
    for (const f of ['SPEC.md', 'example.md']) execFileSync('test', ['-s', join(path, f)])
  if (proof) writeFileSync(join(path, ref), JSON.stringify({ ...proof, stepId: s.id }))
  const cmd = `rig queue claim ${s.id} --json && rig queue update ${s.id} --state done --closure-reason no-follow-on --resolution 'PASS simulated ${s.role}' ${proof ? '--evidence-ref ' + ref : ''} --json`
  execFileSync('tmux', ['send-keys', '-t', s.session, cmd, 'Enter'])
}
const scheduler = new Scheduler(
  join(home, name + '.sqlite'),
  () => p,
  team,
  new Scopes(run),
  async (_role: Role, selection): Promise<AgentModelBinding> => ({
    providerId: selection.providerId,
    providerRevision: 1,
    credentialRevision: 1,
    model: selection.model,
  }),
)
try {
  const settings = {
    id: randomUUID(),
    brief: '创建示例文档。',
    criteria: '文件存在且非空。',
    mode: 'auto',
    minutes: 10,
    concurrency: 2,
    team: 'compact',
    repairs: 0,
    start: true,
    agentModels: Object.fromEntries(
      roles('compact').map((role) => [
        role,
        { providerId: 'smoke-provider', model: 'smoke-model' },
      ]),
    ),
  } as const
  const r = await scheduler.submit(p.id, settings)
  mkdirSync(join(path, '.rigweb'))
  const sent = new Set<string>()
  for (let i = 0; i < 30; i++) {
    await scheduler.tick()
    console.log(r.phase, r.state, r.message)
    if (r.state !== 'running') break
    for (const s of r.steps.filter((s) => s.state === 'pending' && !sent.has(s.id))) {
      respond(s)
      sent.add(s.id)
    }
    if (r.steps.some((s) => s.state === 'pending' || s.state === 'working')) await wait(1200)
  }
  assert.equal(r.state, 'completed')
  assert.equal(sent.size, 6)
  assert.match(r.report!, /simulated reviewer/)
  assert.ok(r.steps.every((s) => s.claimedAt && s.slice && s.state === 'passed'))
} finally {
  await scheduler.close()
  await run(['down', name, '--json'], path)
}
