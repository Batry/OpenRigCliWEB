import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { stringify } from 'yaml'
import type { Monitor, RunJson } from '../shared/types.ts'
import type { WorkflowNode } from '../shared/configuration.ts'
import {
  decideWorkflowApproval,
  inspectWorkflowRun,
  observeWorkflowAttempt,
  verifyWorkflowAttempt,
} from '../shared/workflow-runtime.ts'
import type { RuntimeSeatLaunchRequest } from '../server/runtime-seat-launcher.ts'
import { seatIdentity } from '../server/seat-identity.ts'
import {
  WorkflowScheduler,
  type WorkflowSeatLauncher,
} from '../server/orchestrator/workflow-scheduler.ts'
import { WorkflowStoreError, type WorkflowRunRecord } from '../server/orchestrator/workflow-store.ts'
import { WorkflowService } from '../server/orchestrator/workflow-service.ts'
import {
  beginRecordedAttempt,
  createWorkflowFixture,
  expectedMonitor,
  fixtureWorkspacePlan,
  insertWorkflowRun,
  queueDouble,
  queueRow,
  workflowMonitor,
  workflowModel,
  workflowNow,
  type WorkflowFixture,
} from './workflow-fixture.ts'

function installWorkflow(
  fixture: WorkflowFixture,
  id: string,
  nodes: Array<Omit<WorkflowNode, 'workspace'> & { workspace?: WorkflowNode['workspace'] }>,
) {
  const definition = nodes.map((node) => ({ ...node, workspace: node.workspace ?? 'read-only' }))
  fixture.registry.writeWorkflow(fixture.root, id, {
    content: stringify({
      apiVersion: 'openrigweb/v1',
      kind: 'Workflow',
      id,
      displayName: id,
      nodes: definition,
    }, { lineWidth: 0 }),
  })
  return id
}

function latestAttempt(fixture: WorkflowFixture, runId: string, nodeId: string) {
  const attempt = fixture.store.getRun(runId).runtimeState.nodes[nodeId]?.attempts.at(-1)
  assert.ok(attempt, `node ${nodeId} has no attempt`)
  return attempt
}

function acceptCompletedAttempt(fixture: WorkflowFixture, runId: string, nodeId: string) {
  const record = fixture.store.getRun(runId)
  const attempt = latestAttempt(fixture, runId, nodeId)
  assert.equal(attempt.lifecycle.stage, 'completed')
  const runtimeState = verifyWorkflowAttempt(record.runtimeState, nodeId, attempt.id, {
    verdict: 'accepted',
    checkedAt: workflowNow,
    checks: ['fixture verification'],
    message: 'fixture accepted',
  })
  return fixture.store.commitRun({
    runId,
    expectedRevision: record.revision,
    runtimeState,
  }).record
}

interface HarnessOptions {
  queue?: ReturnType<typeof queueDouble>
  queueRun?: RunJson
  monitor?: (agentId: string) => Monitor
  seatStatus?: (descriptor: ReturnType<WorkflowFixture['store']['getAttempt']>['descriptor']) => Record<string, unknown>
  onLaunch?: (request: RuntimeSeatLaunchRequest, record: WorkflowRunRecord) => Promise<void> | void
  store?: WorkflowFixture['store']
  now?: () => string
}

function schedulerHarness(
  t: { after(callback: () => void | Promise<void>): void },
  fixture: WorkflowFixture,
  record: WorkflowRunRecord,
  options: HarnessOptions = {},
) {
  const queue = options.queue ?? queueDouble(fixture)
  const launches: RuntimeSeatLaunchRequest[] = []
  const events: string[] = []
  let lastAgentId = 'lead'
  const run: RunJson = async (args, cwd) => {
    if (args[0] === 'seat' && args[1] === 'status') {
      const descriptor = fixture.store.listAttempts(record.id)
        .map((stored) => fixture.store.getAttempt(record.id, stored.attemptId).descriptor)
        .find((item) => item.seat.session === args[2])
      if (!descriptor) throw new Error('seat status requested before descriptor persistence')
      return options.seatStatus?.(descriptor) ?? {
        rig_id: descriptor.rigId,
        rig_name: descriptor.rigName,
        logical_id: descriptor.seat.nodeId,
        current_occupant: descriptor.seat.session,
        runtime: descriptor.runtime,
        launch_cwd: descriptor.projectPath,
        session_status: 'running',
        startup_status: 'ready',
        lifecycle_state: 'running',
        occupant_lifecycle: 'active',
        activityState: { display: 'idle' },
      }
    }
    return (options.queueRun ?? queue.run)(args, cwd)
  }
  const launcher: WorkflowSeatLauncher = {
    async launch(request) {
      events.push('launch')
      launches.push(request)
      lastAgentId = request.agentId
      await options.onLaunch?.(request, fixture.store.getRun(record.id))
      const identity = seatIdentity(request.agentId, request.rigName)
      return {
        planId: 'fixture-plan',
        nodeId: identity.nodeId,
        seat: identity.seat,
        session: identity.session,
        expiresAt: workflowNow,
      }
    },
    expectedRuntimeVersion(runtime) {
      return `${runtime}-fixture`
    },
  }
  const scheduler = new WorkflowScheduler({
    workflowStore: options.store ?? fixture.store,
    run,
    readMonitor: async () => {
      events.push('monitor')
      return options.monitor?.(lastAgentId) ?? expectedMonitor(fixture, lastAgentId)
    },
    launcher,
    now: options.now ?? (() => workflowNow),
    pollInterval: 60_000,
  })
  t.after(() => scheduler.close())
  return { scheduler, queue, launches, events }
}

async function eventually(check: () => boolean, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition was not met before timeout')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('scheduler respects DAG dependencies, concurrency, and controller acceptance', async (t) => {
  const fixture = createWorkflowFixture(t)
  const workflowId = installWorkflow(fixture, 'two-roots', [
    { id: 'left', title: 'Left', agent: 'lead', dependsOn: [] },
    { id: 'right', title: 'Right', agent: 'builder', dependsOn: [] },
    { id: 'join', title: 'Join', agent: 'qa', dependsOn: ['left', 'right'] },
  ])
  const record = insertWorkflowRun(fixture, { workflowId, concurrency: 2 })
  const { scheduler, queue } = schedulerHarness(t, fixture, record)

  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture, record.id, 'left').lifecycle.stage, 'submitted')
  assert.equal(record.runtimeState.nodes.right.attempts.length, 0)

  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture, record.id, 'left').lifecycle.stage, 'submitted')
  assert.equal(latestAttempt(fixture, record.id, 'right').lifecycle.stage, 'submitted')

  await scheduler.reconcile(record.id)
  assert.equal(fixture.store.listAttempts(record.id).length, 2)

  for (const nodeId of ['left', 'right']) {
    const attempt = latestAttempt(fixture, record.id, nodeId)
    queue.rows.get(attempt.qitemId)!.state = 'done'
  }
  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture, record.id, 'left').lifecycle.stage, 'completed')
  assert.equal(latestAttempt(fixture, record.id, 'right').lifecycle.stage, 'completed')
  assert.equal(inspectWorkflowRun(fixture.store.getRun(record.id).runtimeState).dispatchable.includes('join'), false)
  assert.equal(fixture.store.getRun(record.id).runtimeState.nodes.join.attempts.length, 0)

  acceptCompletedAttempt(fixture, record.id, 'left')
  assert.equal(inspectWorkflowRun(fixture.store.getRun(record.id).runtimeState).dispatchable.includes('join'), false)
  acceptCompletedAttempt(fixture, record.id, 'right')
  assert.equal(inspectWorkflowRun(fixture.store.getRun(record.id).runtimeState).dispatchable.includes('join'), true)

  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture, record.id, 'join').lifecycle.stage, 'submitted')
})

test('a rejected native attempt does not unlock dependants', async (t) => {
  const fixture = createWorkflowFixture(t)
  const workflowId = installWorkflow(fixture, 'rejected-chain', [
    { id: 'first', title: 'First', agent: 'lead', dependsOn: [] },
    { id: 'second', title: 'Second', agent: 'builder', dependsOn: ['first'] },
  ])
  const record = insertWorkflowRun(fixture, { workflowId, concurrency: 2 })
  const { scheduler, queue } = schedulerHarness(t, fixture, record)
  await scheduler.reconcile(record.id)
  const attempt = latestAttempt(fixture, record.id, 'first')
  queue.rows.get(attempt.qitemId)!.state = 'done'
  await scheduler.reconcile(record.id)

  const current = fixture.store.getRun(record.id)
  const runtimeState = verifyWorkflowAttempt(current.runtimeState, 'first', attempt.id, {
    verdict: 'rejected',
    checkedAt: workflowNow,
    checks: ['fixture rejection'],
    message: 'fixture rejected',
  })
  fixture.store.commitRun({ runId: record.id, expectedRevision: current.revision, runtimeState })
  await scheduler.reconcile(record.id)

  const rejected = fixture.store.getRun(record.id)
  assert.equal(inspectWorkflowRun(rejected.runtimeState).nodes.find((node) => node.nodeId === 'second')?.status, 'skipped')
  assert.equal(rejected.runtimeState.nodes.second.attempts.length, 0)
})

test('approval creates one durable request and blocks dispatch until a human approves it', async (t) => {
  const fixture = createWorkflowFixture(t)
  const workflowId = installWorkflow(fixture, 'approval-gate', [
    { id: 'gate', title: 'Gate', agent: 'lead', dependsOn: [], requiresApproval: true },
  ])
  const record = insertWorkflowRun(fixture, { workflowId })
  const { scheduler } = schedulerHarness(t, fixture, record)

  await scheduler.reconcile(record.id)
  await scheduler.reconcile(record.id)
  let current = fixture.store.getRun(record.id)
  assert.equal(current.runtimeState.nodes.gate.attempts.length, 0)
  assert.equal(current.runtimeState.nodes.gate.approvals.length, 1)
  assert.equal(fixture.store.listActions(record.id).filter((action) => action.kind === 'request-approval').length, 1)

  const approval = current.runtimeState.nodes.gate.approvals[0]
  const approved = decideWorkflowApproval(current.runtimeState, 'gate', approval.id, 'approved', { at: workflowNow })
  current = fixture.store.commitRun({ runId: record.id, expectedRevision: current.revision, runtimeState: approved }).record
  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture, record.id, 'gate').lifecycle.stage, 'submitted')
})

test('a rejected approval keeps the gated node from dispatching', async (t) => {
  const fixture = createWorkflowFixture(t)
  const workflowId = installWorkflow(fixture, 'approval-rejection', [
    { id: 'gate', title: 'Gate', agent: 'lead', dependsOn: [], requiresApproval: true },
  ])
  const record = insertWorkflowRun(fixture, { workflowId })
  const { scheduler } = schedulerHarness(t, fixture, record)
  await scheduler.reconcile(record.id)
  let current = fixture.store.getRun(record.id)
  const approval = current.runtimeState.nodes.gate.approvals[0]
  const rejected = decideWorkflowApproval(current.runtimeState, 'gate', approval.id, 'rejected', {
    at: workflowNow,
    note: 'fixture rejection',
  })
  current = fixture.store.commitRun({ runId: record.id, expectedRevision: current.revision, runtimeState: rejected }).record
  await scheduler.reconcile(record.id)
  assert.equal(current.runtimeState.nodes.gate.attempts.length, 0)
  assert.equal(inspectWorkflowRun(fixture.store.getRun(record.id).runtimeState).nodes[0].status, 'rejected')
})

for (const boundary of ['pause', 'cancellation'] as const) {
  test(`${boundary} still reconciles an in-flight attempt without dispatching another node`, async (t) => {
    const fixture = createWorkflowFixture(t)
    const workflowId = installWorkflow(fixture, `${boundary}-two-roots`, [
      { id: 'left', title: 'Left', agent: 'lead', dependsOn: [] },
      { id: 'right', title: 'Right', agent: 'builder', dependsOn: [] },
    ])
    const record = insertWorkflowRun(fixture, { workflowId, concurrency: 2 })
    const { scheduler, queue } = schedulerHarness(t, fixture, record)
    await scheduler.reconcile(record.id)
    const left = latestAttempt(fixture, record.id, 'left')
    queue.rows.get(left.qitemId)!.state = 'done'
    const current = fixture.store.getRun(record.id)
    const runtimeState = boundary === 'pause'
      ? { ...current.runtimeState, pause: { at: workflowNow, reason: 'fixture pause' } }
      : { ...current.runtimeState, cancellation: { at: workflowNow, reason: 'fixture cancel' } }
    fixture.store.commitRun({ runId: record.id, expectedRevision: current.revision, runtimeState })

    await scheduler.reconcile(record.id)
    const after = fixture.store.getRun(record.id)
    assert.equal(latestAttempt(fixture, record.id, 'left').lifecycle.stage, 'completed')
    assert.equal(after.runtimeState.nodes.right.attempts.length, 0)
  })
}

test('attempt and dispatch record are durable before Seat launch, monitor verification, or queue I/O', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture, { concurrency: 1 })
  let assertions = 0
  const { scheduler, queue } = schedulerHarness(t, fixture, record, {
    onLaunch(_request, launchedWhileDispatching) {
      assertions += 1
      assert.equal(launchedWhileDispatching.revision, record.revision + 1)
      const attempt = launchedWhileDispatching.runtimeState.nodes.plan.attempts[0]
      assert.equal(attempt.lifecycle.stage, 'dispatching')
      const stored = fixture.store.getAttempt(record.id, attempt.id)
      assert.equal(stored.descriptor.qitemId, attempt.qitemId)
      const database = new DatabaseSync(fixture.database)
      try {
        const attemptRow = database.prepare(
          'SELECT COUNT(*) AS count FROM node_attempts WHERE run_id=? AND attempt_id=?',
        ).get(record.id, attempt.id) as { count: number }
        const dispatchRow = database.prepare(
          'SELECT state FROM dispatch_records WHERE run_id=? AND attempt_id=?',
        ).get(record.id, attempt.id) as { state: string } | undefined
        assert.equal(attemptRow.count, 1)
        assert.equal(dispatchRow?.state, 'dispatching')
      } finally {
        database.close()
      }
      assert.deepEqual(queue.calls, [['queue', 'show', attempt.qitemId, '--full', '--json']])
    },
  })

  await scheduler.reconcile(record.id)
  assert.equal(assertions, 1)
  assert.equal(queue.calls.some((call) => call[1] === 'create'), true)
})

test('dispatching recovery reuses the fixed queue item without relaunching or creating another', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const recorded = beginRecordedAttempt(fixture, record, 'plan')
  const queue = queueDouble(fixture, new Map([[recorded.descriptor.qitemId, queueRow(recorded.descriptor)]]))
  const { scheduler, launches, events } = schedulerHarness(t, fixture, recorded.record, { queue })

  await scheduler.reconcile(record.id)
  assert.equal(launches.length, 0)
  assert.equal(events.includes('monitor'), false)
  assert.deepEqual(queue.calls, [['queue', 'show', recorded.descriptor.qitemId, '--full', '--json']])
  assert.equal(latestAttempt(fixture, record.id, 'plan').lifecycle.stage, 'submitted')
})

test('an inconclusive queue lookup records recovery and never authorizes creation', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const recorded = beginRecordedAttempt(fixture, record, 'plan')
  const queue = queueDouble(fixture)
  const attempted: string[][] = []
  const queueRun: RunJson = async (args, cwd) => {
    attempted.push(args)
    if (args[1] === 'show') throw new Error('permission denied')
    return queue.run(args, cwd)
  }
  const { scheduler, launches } = schedulerHarness(t, fixture, recorded.record, { queue, queueRun })

  await scheduler.reconcile(record.id)
  assert.equal(launches.length, 0)
  assert.deepEqual(attempted.map((call) => call.slice(0, 2)), [['queue', 'show']])
  assert.match(fixture.store.getAttempt(record.id, recorded.descriptor.attemptId).recoveryError ?? '', /无法读取 OpenRig 队列回执/)
  assert.equal(latestAttempt(fixture, record.id, 'plan').lifecycle.stage, 'dispatching')
})

for (const failure of ['rig-cwd', 'seat-identity'] as const) {
  test(`Seat verification rejects ${failure} before queue creation`, async (t) => {
    const fixture = createWorkflowFixture(t)
    const record = insertWorkflowRun(fixture)
    const { scheduler, queue } = schedulerHarness(t, fixture, record, {
      monitor(agentId) {
        const monitor = workflowMonitor(fixture, agentId)
        if (failure === 'rig-cwd') monitor.rigs[0].cwd = `${fixture.root}-other`
        return monitor
      },
      seatStatus(descriptor) {
        return {
          rig_id: descriptor.rigId,
          rig_name: descriptor.rigName,
          logical_id: failure === 'seat-identity' ? 'agent-other' : descriptor.seat.nodeId,
          current_occupant: descriptor.seat.session,
          runtime: descriptor.runtime,
          launch_cwd: descriptor.projectPath,
          session_status: 'running',
          startup_status: 'ready',
          lifecycle_state: 'running',
          occupant_lifecycle: 'active',
          activityState: { display: 'idle' },
        }
      },
    })

    await scheduler.reconcile(record.id)
    assert.equal(queue.calls.some((call) => call[1] === 'create'), false)
    const attempt = latestAttempt(fixture, record.id, 'plan')
    const stored = fixture.store.getAttempt(record.id, attempt.id)
    assert.ok(stored.recoveryError)
    assert.equal(attempt.lifecycle.stage, 'dispatching')
  })
}

test('an unknown OpenRig state is persisted as recovery instead of guessed', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const recorded = beginRecordedAttempt(fixture, record, 'plan')
  const queue = queueDouble(fixture, new Map([
    [recorded.descriptor.qitemId, queueRow(recorded.descriptor, 'mysterious-state')],
  ]))
  const { scheduler, launches } = schedulerHarness(t, fixture, recorded.record, { queue })

  await scheduler.reconcile(record.id)
  assert.equal(launches.length, 0)
  assert.equal(queue.calls.some((call) => call[1] === 'create'), false)
  assert.equal(latestAttempt(fixture, record.id, 'plan').lifecycle.stage, 'dispatching')
  assert.match(fixture.store.getAttempt(record.id, recorded.descriptor.attemptId).recoveryError ?? '', /无法识别的任务状态/)
})

test('an unchanged lifecycle observation does not advance the run revision', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const recorded = beginRecordedAttempt(fixture, record, 'plan')
  const queue = queueDouble(fixture, new Map([[recorded.descriptor.qitemId, queueRow(recorded.descriptor)]]))
  const { scheduler } = schedulerHarness(t, fixture, recorded.record, { queue })

  await scheduler.reconcile(record.id)
  const afterFirst = fixture.store.getRun(record.id)
  assert.equal(latestAttempt(fixture, record.id, 'plan').lifecycle.stage, 'submitted')
  await scheduler.reconcile(record.id)
  assert.equal(fixture.store.getRun(record.id).revision, afterFirst.revision)
})

test('a runtime-state CAS conflict is reread and reconciled again', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const originalCommit = fixture.store.commitRun.bind(fixture.store)
  let conflicts = 1
  let commitCalls = 0
  fixture.store.commitRun = ((input) => {
    commitCalls += 1
    if (conflicts-- > 0) throw new WorkflowStoreError('fixture conflict', 'revision_conflict')
    return originalCommit(input)
  }) as typeof fixture.store.commitRun
  const { scheduler, queue } = schedulerHarness(t, fixture, record)

  await scheduler.reconcile(record.id)
  assert.equal(commitCalls, 2)
  assert.equal(queue.calls.filter((call) => call[1] === 'create').length, 1)
  assert.equal(latestAttempt(fixture, record.id, 'plan').lifecycle.stage, 'submitted')
})

test('close waits for an active reconciliation to settle', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const recorded = beginRecordedAttempt(fixture, record, 'plan')
  const queue = queueDouble(fixture, new Map([[recorded.descriptor.qitemId, queueRow(recorded.descriptor)]]))
  const entered = deferred()
  const release = deferred()
  const queueRun: RunJson = async (args, cwd) => {
    entered.resolve()
    await release.promise
    return queue.run(args, cwd)
  }
  const { scheduler } = schedulerHarness(t, fixture, recorded.record, { queue, queueRun })
  const reconciliation = scheduler.reconcile(record.id)
  await entered.promise
  const closing = scheduler.close()
  let closed = false
  void closing.then(() => { closed = true })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(closed, false)
  release.resolve()
  await Promise.all([reconciliation, closing])
  assert.equal(closed, true)
})

test('wake before start performs no I/O and is replayed once after start', async (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const { scheduler, queue, launches } = schedulerHarness(t, fixture, record)

  scheduler.wake(record.id)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(queue.calls.length, 0)
  assert.equal(launches.length, 0)
  assert.equal(scheduler.busy(), true)
  assert.equal(scheduler.busy(fixture.project.id), true)
  assert.equal(fixture.store.getRun(record.id).revision, record.revision)

  scheduler.start()
  await eventually(() => queue.calls.some((call) => call[1] === 'create'))
  await scheduler.close()
  assert.equal(queue.calls.some((call) => call[1] === 'create'), true)
})

test('a pending retry is dispatched before ordinary ready work and stops at maxAttempts', async (t) => {
  const fixture = createWorkflowFixture(t)
  const workflowId = installWorkflow(fixture, 'retry-priority', [
    { id: 'retry-me', title: 'Retry me', agent: 'lead', dependsOn: [] },
    { id: 'ready', title: 'Ready', agent: 'builder', dependsOn: [] },
  ])
  const record = insertWorkflowRun(fixture, { workflowId, concurrency: 2 })
  const first = beginRecordedAttempt(fixture, record, 'retry-me')
  const failed = observeWorkflowAttempt(
    first.record.runtimeState,
    'retry-me',
    first.descriptor.attemptId,
    { kind: 'failed', failure: 'fixture failure' },
    workflowNow,
  )
  let current = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: first.record.revision,
    runtimeState: failed,
  }).record
  current = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: current.revision,
    action: { id: 'retry-once', kind: 'retry', payload: { nodeId: 'retry-me' }, at: workflowNow },
  }).record
  const { scheduler, queue } = schedulerHarness(t, fixture, current)

  await scheduler.reconcile(record.id)
  assert.equal(fixture.store.getRun(record.id).runtimeState.nodes['retry-me'].attempts.length, 2)
  assert.equal(fixture.store.getRun(record.id).runtimeState.nodes.ready.attempts.length, 0)
  assert.ok(fixture.store.listActions(record.id).find((action) => action.id === 'retry-once')?.consumedAt)

  const retried = latestAttempt(fixture, record.id, 'retry-me')
  queue.rows.get(retried.qitemId)!.state = 'failed'
  await scheduler.reconcile(record.id)
  const after = fixture.store.getRun(record.id)
  assert.equal(after.runtimeState.nodes['retry-me'].attempts.length, 2)
  assert.equal(after.runtimeState.nodes.ready.attempts.length, 1)
})

test('a retry action recorded by WorkflowService is consumed by the real scheduler', async (t) => {
  const fixture = createWorkflowFixture(t)
  const workflowId = installWorkflow(fixture, 'service-retry', [
    { id: 'work', title: 'Work', agent: 'lead', dependsOn: [] },
  ])
  const record = insertWorkflowRun(fixture, { workflowId, concurrency: 1 })
  const first = beginRecordedAttempt(fixture, record, 'work')
  const failed = observeWorkflowAttempt(
    first.record.runtimeState,
    'work',
    first.descriptor.attemptId,
    { kind: 'failed', failure: 'fixture failure' },
    workflowNow,
  )
  fixture.store.commitRun({
    runId: record.id,
    expectedRevision: first.record.revision,
    runtimeState: failed,
  })

  const wakes: string[] = []
  const service = new WorkflowService({
    workflowStore: fixture.store,
    scheduler: { wake(runId) { if (runId !== undefined) wakes.push(runId) } },
    configuration: fixture.registry,
    providers: {
      async resolveAgentModelBinding() { return workflowModel },
      async listPlannerCandidates() { return [] },
    },
    projects: {
      get(id) {
        if (id !== fixture.project.id) throw new Error('project not found')
        return fixture.project
      },
    },
    workspaces: { require() { return realpathSync(fixture.root) } },
    gitWorkspace: {
      async createPlan(runId, projectPath, nodes) {
        return fixtureWorkspacePlan(runId, projectPath, nodes)
      },
    },
    now: () => workflowNow,
  })

  const beforeAction = fixture.store.getRun(record.id)
  const acted = await service.action(record.id, { action: 'retry', nodeId: 'work' })
  assert.deepEqual(wakes, [record.id])
  assert.equal(acted.revision, beforeAction.revision + 1)
  assert.equal(fixture.store.listActions(record.id).at(-1)?.consumedAt, undefined)

  const { scheduler } = schedulerHarness(t, fixture, fixture.store.getRun(record.id))
  await scheduler.reconcile(record.id)
  const after = fixture.store.getRun(record.id)
  assert.equal(after.runtimeState.nodes.work.attempts.length, 2)
  assert.ok(fixture.store.listActions(record.id).find((action) => action.kind === 'retry')?.consumedAt)
})
