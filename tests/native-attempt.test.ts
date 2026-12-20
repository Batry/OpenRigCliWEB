import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  ensureNativeAttempt,
  lookupNativeAttempt,
  nativeAttemptTag,
  verifyNativeAttemptSeat,
  verifiedNativeReceipt,
  type NativeAttemptDescriptor,
} from '../server/orchestrator/native-attempt.ts'
import { seatIdentity } from '../server/seat-identity.ts'
import type { Monitor, RunJson } from '../shared/types.ts'

const qitemId = `qitem-${randomUUID()}`
const identity = seatIdentity('researcher', 'demo')
const seat = { rigId: 'R1', ...identity }
const descriptor: NativeAttemptDescriptor = {
  projectId: 'P1',
  projectPath: '/mock/project dir',
  rigId: 'R1',
  rigName: 'demo',
  runId: 'run-1',
  nodeId: 'investigate',
  attemptId: 'attempt-1',
  agentId: 'researcher',
  openRigAgentId: 'spec-researcher',
  requestDigest: 'a'.repeat(64),
  runtime: 'codex',
  qitemId,
  destinationSession: identity.session,
  body: 'Investigate the repository.\n',
  summary: 'Research task',
  tag: '',
  mission: 'OPR.6',
  slice: 'OPR.6.1',
  seat,
}
descriptor.tag = nativeAttemptTag(descriptor)

function row(overrides: Record<string, unknown> = {}) {
  return {
    qitemId,
    sourceSession: 'operator',
    destinationSession: seat.session,
    body: descriptor.body,
    tags: [descriptor.tag, `mission:${descriptor.mission}`, `slice:${descriptor.slice}`],
    state: 'pending',
    persisted: true,
    ...overrides,
  }
}

test('custom agents receive a generic, stable attempt identity', () => {
  assert.deepEqual(descriptor.seat, {
    rigId: 'R1',
    nodeId: 'main.researcher',
    seat: 'main.researcher',
    session: 'main-researcher@demo',
  })
  assert.match(descriptor.tag, new RegExp(`^rigweb-attempt:${qitemId}:[\\da-f]{64}$`))
  assert.equal(descriptor.tag, nativeAttemptTag(descriptor))
  assert.notEqual(descriptor.tag, nativeAttemptTag(descriptor, 'different body'))
})

test('reconcile queries the fixed qitem before creating an attempt', async () => {
  const calls: string[][] = []
  const run: RunJson = async (args) => {
    calls.push(args)
    assert.deepEqual(args.slice(0, 3), ['queue', 'show', qitemId])
    return row()
  }
  const result = await ensureNativeAttempt(run, descriptor)
  assert.equal(result.created, false)
  assert.equal(result.receipt.id, qitemId)
  assert.equal(calls.length, 1)
})

test('a missing attempt is created with its private file and fixed ID', async () => {
  const calls: string[][] = []
  const run: RunJson = async (args) => {
    calls.push(args)
    if (args[1] === 'show') throw new Error('qitem_not_found')
    assert.deepEqual(args.slice(0, 4), ['queue', 'create', '--id', qitemId])
    assert.equal(args.includes('--body'), false)
    assert.equal(args[args.indexOf('--source') + 1], 'operator')
    assert.equal(args[args.indexOf('--destination') + 1], identity.session)
    assert.equal(args[args.indexOf('--body-file') + 1] !== undefined, true)
    return row()
  }
  const result = await ensureNativeAttempt(run, descriptor)
  assert.equal(result.created, true)
  assert.deepEqual(calls.map((args) => args[1]), ['show', 'create'])
})

test('a lost create response recovers the original attempt without a duplicate write', async () => {
  let stored = false
  let creates = 0
  const run: RunJson = async (args) => {
    if (args[1] === 'show') {
      if (!stored) throw new Error('qitem_not_found')
      return row({ state: 'working' })
    }
    creates += 1
    stored = true
    throw new Error('socket closed')
  }
  await assert.rejects(ensureNativeAttempt(run, descriptor), /未确认队列写入结果/)
  const recovered = await ensureNativeAttempt(run, descriptor)
  assert.equal(creates, 1)
  assert.equal(recovered.created, false)
  assert.equal(recovered.receipt.id, qitemId)
  assert.equal(recovered.receipt.state, 'working')
})

test('transport and authorization failures are not mistaken for an absent item', async () => {
  let creates = 0
  const run: RunJson = async () => {
    creates += 1
    throw new Error('queue forbidden')
  }
  await assert.rejects(ensureNativeAttempt(run, descriptor), /无法读取 OpenRig 队列回执/)
  assert.equal(creates, 1)
})

test('only a complete receipt with the exact body, scope and tag is accepted', () => {
  const binding = {
    qitemId,
    destinationSession: identity.session,
    body: descriptor.body,
    summary: descriptor.summary,
    tag: descriptor.tag,
    mission: descriptor.mission,
    slice: descriptor.slice,
  }
  assert.equal(verifiedNativeReceipt(row(), binding, descriptor.body).state, 'pending')
  for (const overrides of [
    { body: 'changed' },
    { qitemId: `qitem-${randomUUID()}` },
    { sourceSession: 'agent' },
    { destinationSession: 'main-other@demo' },
    { tags: [] },
    { tags: [descriptor.tag, `mission:${descriptor.mission}`] },
    { createWarning: 'duplicate' },
    { persisted: false },
    { error: 'failed' },
  ]) {
    assert.throws(
      () => verifiedNativeReceipt(row(overrides), binding, descriptor.body),
      /队列回执与步骤不一致/,
    )
  }
})

test('unsafe attempt identities are rejected before invoking OpenRig', async () => {
  let calls = 0
  const run: RunJson = async () => {
    calls += 1
    return row()
  }
  for (const changed of [
    { agentId: 'bad agent' },
    { rigId: '-option' },
    { projectPath: 'relative/path' },
    { requestDigest: 'not-a-digest' },
    { runtime: 'shell' },
    { seat: { ...seat, session: 'main-researcher@other' } },
  ]) {
    await assert.rejects(
      ensureNativeAttempt(run, { ...descriptor, ...changed } as NativeAttemptDescriptor),
    )
  }
  assert.equal(calls, 0)
})

function seatStatus(overrides: Record<string, unknown> = {}) {
  return {
    rig_id: descriptor.rigId,
    rig_name: descriptor.rigName,
    logical_id: identity.nodeId,
    current_occupant: identity.session,
    launch_cwd: descriptor.projectPath,
    runtime: descriptor.runtime,
    session_status: 'running',
    startup_status: 'ready',
    lifecycle_state: 'running',
    occupant_lifecycle: 'active',
    activityState: { display: 'idle', activity: 'idle-at-prompt', needsInput: { count: 0 } },
    ...overrides,
  }
}

function monitor(status = 'running'): Monitor {
  return {
    state: 'running',
    message: '',
    tasks: [],
    rigs: [
      {
        id: descriptor.rigId,
        name: descriptor.rigName,
        status: 'running',
        seats: [
          {
            id: 'seat-1',
            name: identity.seat,
            session: identity.session,
            status,
            cwd: descriptor.projectPath,
            runtime: descriptor.runtime,
          },
        ],
      },
    ],
  }
}

test('dispatch verifies the immutable Seat snapshot and current readiness', async () => {
  const check = async (
    current: Monitor = monitor(),
    status: Record<string, unknown> = seatStatus(),
  ) => {
    const run: RunJson = async (args) => {
      assert.deepEqual(args, ['seat', 'status', identity.session, '--json'])
      return status
    }
    return verifyNativeAttemptSeat(run, async () => current, descriptor)
  }
  await check()
  for (const changed of [
    seatStatus({ rig_id: 'other' }),
    seatStatus({ logical_id: 'main.other' }),
    seatStatus({ current_occupant: 'main-other@demo' }),
    seatStatus({ launch_cwd: '/other' }),
    seatStatus({ runtime: 'pi' }),
    seatStatus({ lifecycle_state: 'attention_required' }),
    seatStatus({ startup_status: 'pending' }),
    seatStatus({ activityState: { display: 'working', activity: 'working' } }),
    seatStatus({ activityState: { display: 'needs-input', needsInput: { count: 1 } } }),
  ]) {
    await assert.rejects(check(monitor(), changed))
  }
  await assert.rejects(check(monitor('exited')))
})

test('recovery can read a receipt after its Seat has stopped', async () => {
  const run: RunJson = async (args) => {
    assert.equal(args[1], 'show')
    return row({ state: 'done' })
  }
  const receipt = await lookupNativeAttempt(run, descriptor)
  assert.equal(receipt?.state, 'done')
})
