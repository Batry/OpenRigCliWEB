import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { NativeTeam } from '../server/orchestrator/native.ts'
import type {
  RuntimeSeatLaunchRequest,
  RuntimeSeatLaunchResult,
} from '../server/runtime-seat-launcher.ts'
import type { RuntimeId } from '../server/runtime-launch-plan.ts'
import type { Role, Step } from '../shared/development.ts'
import type { Monitor, Project, Rig, RunJson, Seat } from '../shared/types.ts'

const project: Project = {
  id: 'P1',
  name: 'Demo',
  path: '/mock/project dir',
  rigId: 'R1',
  rigName: 'demo',
  runtime: 'codex',
  stage: 'running',
  ready: true,
  opId: 'op',
  created: '',
  message: '',
}
const step: Step = {
  id: `qitem-${randomUUID()}`,
  phase: 'plan',
  role: 'lead',
  round: 1,
  state: 'sending',
  title: 'PRIVATE title',
  session: 'main-lead@demo',
  mission: 'OPR.1',
  slice: 'OPR.1.2',
}
const brief = 'PRIVATE goal `$(echo 1)`\n验收条件\n'

function seat(role: Role, runtime = 'codex', pod = 'main'): Seat {
  return {
    id: `${pod}-${role}`,
    name: `${pod}.${role}`,
    session: `${pod}-${role}@demo`,
    status: 'running',
    cwd: project.path,
    runtime,
  }
}

const versions: Record<RuntimeId, string> = { codex: '0.172.0', 'claude-code': '0.172.0', pi: '0.172.0' }

function launchInput(role: Role, overrides: Partial<RuntimeSeatLaunchRequest> = {}) {
  return {
    agentId: role,
    runtime: 'codex' as RuntimeId,
    providerId: 'provider-1',
    providerRevision: 1,
    credentialRevision: 2,
    model: 'gpt-fixture',
    attempt: 1,
    generation: 0,
    ...overrides,
  }
}

function fixture(...seats: Seat[]) {
  const rig: Rig = { id: 'R1', name: 'demo', status: 'running', seats }
  const monitor: Monitor = { state: 'running', message: '', rigs: [rig], tasks: [] }
  const calls: string[][] = []
  const launches: RuntimeSeatLaunchRequest[] = []
  const f = {
    calls,
    launches,
    rig,
    monitor,
    status: {} as Record<string, unknown>,
    command: (async () => {
      throw new Error('unexpected command')
    }) as RunJson,
    launch: async (request: RuntimeSeatLaunchRequest): Promise<RuntimeSeatLaunchResult> => ({
      planId: 'plan-1',
      nodeId: `main.${request.agentId}`,
      seat: `main.${request.agentId}`,
      session: `main-${request.agentId}@demo`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  }
  const run: RunJson = async (args, cwd, timeout) => {
    calls.push(args)
    assert.equal(cwd, project.path)
    if (args[0] !== 'seat') return f.command(args, cwd, timeout)
    const current = seats.find((s) => s.session === args[2])!
    assert.deepEqual(args, ['seat', 'status', current.session, '--json'])
    return {
      rig_id: rig.id,
      rig_name: rig.name,
      pod_namespace: 'main',
      logical_id: current.name,
      current_occupant: current.session,
      launch_cwd: current.cwd,
      runtime: current.runtime,
      session_status: 'running',
      lifecycle_state: 'running',
      startup_status: 'ready',
      occupant_lifecycle: 'active',
      activityState: { display: 'idle', activity: 'idle-at-prompt', needsInput: { count: 0 } },
      ...f.status,
    }
  }
  const team = new NativeTeam(
    run,
    async (force) => {
      assert.equal(force, true)
      return monitor
    },
    {
      launch: (request) => {
        launches.push(request)
        return f.launch(request)
      },
      expectedRuntimeVersion: (runtime) => versions[runtime],
    },
  )
  return { f, team }
}

test('inspection reads existing main seats and lists only missing workers for the selected team', async () => {
  const { f, team } = fixture(seat('lead'), seat('qa'), seat('builder'), seat('frontend', 'pi', 'other'))
  const result = await team.inspect(project, 'fullstack')
  assert.equal(result.ok, true)
  assert.deepEqual(
    result.agents.map((a) => [a.role, a.status, a.session]),
    [
      ['lead', 'ready', step.session],
      ['frontend', 'missing', undefined],
      ['backend', 'missing', undefined],
      ['qa', 'ready', 'main-qa@demo'],
      ['reviewer', 'missing', undefined],
    ],
  )
  assert.deepEqual(f.calls.map((c) => c[2]).sort(), [step.session, 'main-qa@demo'])
  const compact = await team.inspect(project, 'compact')
  assert.deepEqual(
    compact.agents.map((a) => a.role),
    ['lead', 'builder', 'qa', 'reviewer'],
  )
  f.rig.seats.shift()
  const noLead = await team.inspect(project, 'compact')
  assert.equal(noLead.ok, false)
  assert.match(noLead.message, /缺少 main.lead/)
  assert.equal(noLead.agents[0].status, 'offline')
  await assert.rejects(team.addMissing(project, launchInput('builder')), /lead/)
})

test('stale snapshots, ambiguous rigs, mismatched seats and unknown directories cannot authorize writes', async () => {
  for (const mutate of [
    (m: Monitor) => {
      m.state = 'unverified'
    },
    (m: Monitor) => {
      m.rigs[0].id = 'R2'
    },
    (m: Monitor) => {
      m.rigs[0].name = 'different'
    },
    (m: Monitor) => {
      m.rigs.push({ ...m.rigs[0], id: 'R2' })
    },
    (m: Monitor) => {
      m.rigs[0].status = 'stopped'
    },
    (m: Monitor) => {
      m.rigs[0].cwd = '/other'
    },
    (m: Monitor) => {
      m.rigs[0].seats[0].cwd = undefined
    },
    (m: Monitor) => {
      m.rigs[0].seats[0].cwd = '/other'
    },
    (m: Monitor) => {
      m.rigs[0].seats[0].session = 'main-lead@different'
    },
    (m: Monitor) => {
      m.rigs[0].seats[0].status = 'exited'
    },
  ]) {
    const { f, team } = fixture(seat('lead'))
    mutate(f.monitor)
    assert.equal((await team.inspect(project, 'compact')).ok, false)
    await assert.rejects(team.addMissing(project, launchInput('builder')))
    await assert.rejects(team.submit(project, step, brief))
    assert.equal(f.calls.length, 0)
  }
  const { team } = fixture(seat('lead'))
  assert.equal((await team.inspect({ ...project, rigId: undefined }, 'compact')).ok, false)
})

test('a running session alone cannot establish agent identity, launch readiness or lack of prompts', async () => {
  const { f, team } = fixture(seat('lead'), seat('builder'))
  for (const status of [
    { rig_id: 'different' },
    { rig_name: 'different' },
    { logical_id: 'other.lead' },
    { pod_namespace: 'other' },
    { current_occupant: 'main-lead@other' },
    { runtime: 'terminal' },
    { launch_cwd: '/elsewhere' },
    { session_status: 'detached' },
    { lifecycle_state: 'attention_required' },
    { startup_status: 'attention_required' },
    { startup_status: 'pending' },
    { startup_status: null },
    { occupant_lifecycle: 'retiring' },
    { agent_liveness: { state: 'not_verified' } },
    { conversation_unverified: { detail: 'PRIVATE' } },
    { runtimeSwitch: { attention: 'PRIVATE' } },
    { activityState: { needsInput: { count: 1, reason: 'PRIVATE' }, display: 'working' } },
    { activityState: { display: 'needs-input' } },
    { activityState: { usageLimit: {} } },
  ]) {
    f.status = status
    const result = await team.inspect(project, 'compact')
    assert.equal(result.ok, false, JSON.stringify(status))
    assert.match(result.message, /main.lead/)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
  }
  f.status = { activityState: { display: 'working', needsInput: { count: 0 } } }
  const busy = await team.inspect(project, 'compact')
  assert.equal(busy.ok, true)
  assert.equal(busy.agents[0].status, 'busy')
  f.status = {}
  f.monitor.tasks.push({
    id: step.id,
    rigId: 'R1',
    title: '',
    owner: step.session,
    status: 'in-progress',
  })
  assert.equal((await team.inspect(project, 'compact')).agents[0].status, 'busy')
})

test('custom Codex providers use native seat readiness without account login; real prompts still block writes', async () => {
  const { f, team } = fixture(seat('lead'))
  assert.equal((await team.inspect(project, 'compact')).ok, true)
  assert.deepEqual(f.calls, [['seat', 'status', step.session, '--json']])
  f.status = { startup_status: 'attention_required' }
  assert.equal((await team.inspect(project, 'compact')).ok, false)
  await assert.rejects(team.addMissing(project, launchInput('qa')), /未就绪/)
  await assert.rejects(team.submit(project, step, brief), /未就绪/)
  assert.ok(f.calls.every((args) => args[0] === 'seat'))
})

test('Claude Code and Pi use native launch state, terminal is ineligible', async () => {
  for (const runtime of ['claude-code', 'pi', 'terminal']) {
    const { team } = fixture(seat('lead', runtime))
    const result = await team.inspect({ ...project, runtime }, 'compact')
    assert.equal(result.ok, runtime !== 'terminal')
    if (runtime === 'terminal') assert.match(result.message, /Terminal/)
  }
})

test('addMissing launches one missing worker with pinned identity and refuses any other state', async () => {
  const { f, team } = fixture(seat('lead'), seat('qa'), seat('backend', 'pi', 'other'))
  for (const role of ['lead', 'other.lead', '--new-pod'] as Role[])
    await assert.rejects(team.addMissing(project, launchInput(role)))
  assert.equal(f.launches.length, 0)
  await team.addMissing(project, launchInput('frontend'))
  assert.equal(f.launches.length, 1)
  assert.deepEqual(
    { ...f.launches[0], expiresAt: undefined },
    {
      rigId: 'R1',
      rigName: 'demo',
      agentId: 'frontend',
      runtime: 'codex',
      cwd: project.path,
      providerId: 'provider-1',
      providerRevision: 1,
      credentialRevision: 2,
      model: 'gpt-fixture',
      attempt: 1,
      generation: 0,
      expectedRuntimeVersion: '0.172.0',
      expiresAt: undefined,
    },
  )
  await assert.rejects(team.addMissing(project, launchInput('qa')), /已存在/)
  await assert.rejects(
    team.addMissing(project, launchInput('builder', { runtime: 'claude-code' })),
    /运行时/,
  )
  f.launch = async (request) => ({
    planId: 'plan-1',
    nodeId: `main.${request.agentId}`,
    seat: `main.${request.agentId}`,
    session: `main-${request.agentId}@other`,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  })
  await assert.rejects(team.addMissing(project, launchInput('builder')), /不匹配/)
  f.launch = async () => {
    throw new Error('运行时启动失败')
  }
  await assert.rejects(team.addMissing(project, launchInput('builder')), /运行时启动失败/)
})

function option(args: string[], flag: string) {
  assert.ok(args.includes(flag), flag)
  return args[args.indexOf(flag) + 1]
}

function createdRow(args: string[]) {
  const tags = option(args, '--tags').split(',')
  for (const scope of ['mission', 'slice']) {
    if (args.includes(`--${scope}`)) tags.push(`${scope}:${option(args, `--${scope}`)}`)
  }
  return {
    qitemId: option(args, '--id'),
    sourceSession: option(args, '--source'),
    destinationSession: option(args, '--destination'),
    tags,
    state: 'pending',
    body: readFileSync(option(args, '--body-file'), 'utf8'),
  }
}

test('create uses a private file and a fixed ID, and returns only the receipt', async () => {
  const { f, team } = fixture(seat('lead'))
  let file = ''
  f.command = async (args) => {
    assert.deepEqual(args.slice(0, 2), ['queue', 'create'])
    assert.ok(args.includes('--full') && args.includes('--json'))
    assert.ok(option(args, '--summary').trim())
    assert.equal(option(args, '--mission'), step.mission)
    assert.equal(option(args, '--slice'), step.slice)
    assert.equal(option(args, '--source'), 'operator')
    assert.equal(option(args, '--destination'), step.session)
    assert.equal(option(args, '--id'), step.id)
    assert.ok(!args.includes('--body'))
    assert.doesNotMatch(args.join(' '), /PRIVATE|验收条件/)
    file = option(args, '--body-file')
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600)
      assert.equal(statSync(dirname(file)).mode & 0o077, 0)
    }
    const row = createdRow(args)
    assert.equal(row.body, brief)
    return row
  }
  const receipt = await team.submit(project, step, brief)
  assert.equal(receipt.id, step.id)
  assert.equal(receipt.state, 'pending')
  assert.equal(receipt.destination, step.session)
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE/)
  assert.ok(file && !existsSync(dirname(file)))
})

test('a lost write reply can be reconciled by ID after reload even if the seat has stopped', async () => {
  const { f, team } = fixture(seat('lead'))
  let stored!: ReturnType<typeof createdRow>
  f.command = async (args) => {
    stored = createdRow(args)
    throw new Error(`lost reply ${brief}`)
  }
  await assert.rejects(team.submit(project, step, brief), (e: Error) => !e.message.includes('PRIVATE'))
  assert.ok(!existsSync(option(f.calls.at(-1)!, '--body-file')))
  const at = '2026-12-17T00:00:00Z'
  const reloaded = new NativeTeam(
    async (args) => {
      assert.deepEqual(args, ['queue', 'show', step.id, '--full', '--json'])
      return {
        ...stored,
        state: 'done',
        claimedAt: at,
        resolution: 'PASS verified',
        evidenceRef: 'report.json',
        closureReason: 'no-follow-on',
        blockedOn: null,
      }
    },
    async () => {
      throw new Error('offline')
    },
    {
      launch: async () => {
        throw new Error('unexpected launch')
      },
      expectedRuntimeVersion: (runtime) => versions[runtime],
    },
  )
  const saved: Step = { ...step, state: 'pending', sentAt: at }
  assert.deepEqual(await reloaded.lookup(project, saved), {
    id: step.id,
    destination: step.session,
    state: 'done',
    claimedAt: at,
    result: 'PASS verified',
    evidence: 'report.json',
    closure: 'no-follow-on',
    blocker: undefined,
  })
  await assert.rejects(reloaded.lookup({ ...project, rigId: 'other' }, saved), /不一致/)
  await assert.rejects(reloaded.lookup(project, { ...saved, round: 2 }), /不一致/)
  await assert.rejects(reloaded.lookup(project, { ...saved, slice: undefined }), /不一致/)
})

test('lookup distinguishes the native absence code from transport, authorization and malformed responses', async () => {
  const { f, team } = fixture()
  f.command = async () => {
    throw new Error('qitem_not_found')
  }
  assert.equal(await team.lookup(project, step), undefined)
  for (const error of ['timeout', 'HTTP 404', 'PRIVATE qitem_not_found', 'unauthorized']) {
    f.command = async () => {
      throw new Error(error)
    }
    await assert.rejects(team.lookup(project, step), (e: Error) => !e.message.includes('PRIVATE'))
  }
  f.command = async () => ({})
  await assert.rejects(team.lookup(project, step), /不一致/)
  assert.ok(f.calls.every((args) => args[1] === 'show' && args[2] === step.id))
})

test('create and replay refuse collisions, changed bodies, missing scope and compact receipts', async () => {
  const { f, team } = fixture(seat('lead'))
  for (const override of [
    { qitemId: step.id + '1' },
    { sourceSession: 'other' },
    { destinationSession: 'main-qa@demo' },
    { body: 'PRIVATE different body' },
    { body: undefined },
    { state: '' },
    { persisted: false },
    { tags: [`mission:${step.mission}`, `slice:${step.slice}`] },
    { createWarning: { code: 'qitem_body_not_saved' } },
  ]) {
    let stored: unknown
    f.command = async (args) => {
      if (args[1] === 'create') stored = { ...createdRow(args), ...override }
      return stored
    }
    await assert.rejects(team.submit(project, step, brief), /不一致/)
    assert.ok(!existsSync(option(f.calls.at(-1)!, '--body-file')))
    await assert.rejects(team.lookup(project, step), /不一致/)
  }
  f.command = async (args) => {
    const row = createdRow(args)
    return { ...row, tags: row.tags.filter((t) => !t.startsWith('mission:')) }
  }
  await assert.rejects(team.submit(project, step, brief), /不一致/)
})

test('unsafe identifiers and redirected sessions fail before dispatch, optional scopes can be omitted', async () => {
  const { f, team } = fixture(seat('lead'))
  for (const changed of [
    { id: '--json' },
    { id: 'qitem-../test' },
    { session: undefined },
    { session: 'other-lead@demo' },
    { session: 'main-lead@demo@remote' },
    { role: 'qa' as const },
    { mission: '--host' },
  ]) {
    await assert.rejects(team.submit(project, { ...step, ...changed }, brief))
    await assert.rejects(team.lookup(project, { ...step, ...changed }))
  }
  assert.equal(f.calls.length, 0)
  f.command = async (args) => ({
    ...createdRow(args),
    state: 'blocked',
    blockedOn: 'external:manual',
  })
  const result = await team.submit(project, { ...step, mission: undefined, slice: undefined }, brief)
  assert.ok(!f.calls.at(-1)!.some((arg) => arg === '--mission' || arg === '--slice'))
  assert.equal(result.blocker, 'external:manual')
  assert.equal(result.state, 'blocked')
})

test('a retry only confirms the same instructions, even if the daemon absorbs the duplicate ID', async () => {
  const { f, team } = fixture(seat('lead'))
  let original: ReturnType<typeof createdRow> | undefined
  f.command = async (args) => (original ??= createdRow(args))
  const first = await team.submit(project, step, brief)
  const retry = { ...step, title: 'renamed', sentAt: '2026-12-17T00:01:00Z' }
  assert.deepEqual(await team.submit(project, retry, brief), first)
  await assert.rejects(team.submit(project, retry, brief + 'changed'), /不一致/)
  assert.equal(
    new Set(f.calls.filter((a) => a[1] === 'create').map((a) => option(a, '--body-file'))).size,
    3,
  )
})

test('an unavailable worker is identified and cannot be silently replaced or receive a task', async () => {
  const { f, team } = fixture(seat('lead'), seat('builder'))
  const worker = { ...step, role: 'builder' as const, session: 'main-builder@demo' }
  f.rig.seats[1].status = 'exited'
  const result = await team.inspect(project, 'compact')
  assert.equal(result.ok, false)
  assert.match(result.message, /main.builder.*未运行/)
  await assert.rejects(team.addMissing(project, launchInput('builder')), /未运行/)
  await assert.rejects(team.submit(project, worker, brief), /未运行/)
  f.rig.seats.pop()
  await assert.rejects(team.submit(project, worker, brief), /main.builder/)
  assert.ok(f.calls.every((args) => args[0] === 'seat'))
})
