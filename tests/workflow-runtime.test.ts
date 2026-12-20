import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WorkflowDefinition } from '../shared/configuration.ts'
import type { AgentModelBinding } from '../shared/providers.ts'
import {
  cancelWorkflowRun,
  createWorkflowRun,
  decideWorkflowApproval,
  evaluateWorkflowNode,
  inspectWorkflowRun,
  observeWorkflowAttempt,
  pauseWorkflowRun,
  requestWorkflowApproval,
  resumeWorkflowRun,
  startWorkflowAttempt,
  verifyWorkflowAttempt,
  WorkflowTransitionError,
  type NativeAttemptReceipt,
  type WorkflowRunRuntime,
} from '../shared/workflow-runtime.ts'

const model: AgentModelBinding = {
  providerId: 'provider',
  providerRevision: 1,
  credentialRevision: 1,
  model: 'model',
}

function workflow(
  nodes: Array<Omit<WorkflowDefinition['nodes'][number], 'workspace'> & {
    workspace?: WorkflowDefinition['nodes'][number]['workspace']
  }>,
): WorkflowDefinition {
  return {
    apiVersion: 'openrigweb/v1',
    kind: 'Workflow',
    id: 'test',
    displayName: 'Test',
    nodes: nodes.map((node) => ({ ...node, workspace: node.workspace ?? 'read-only' })),
  }
}

let sequence = 0
function begin(runtime: WorkflowRunRuntime, nodeId: string, retry = false) {
  const ordinal = ++sequence
  return startWorkflowAttempt(runtime, nodeId, {
    attemptId: `attempt-${ordinal}`,
    qitemId: `qitem-${ordinal}`,
    agentId: runtime.workflow.nodes.find((node) => node.id === nodeId)!.agent,
    model,
    at: `2026-01-01T00:00:${String(ordinal).padStart(2, '0')}Z`,
    retry,
  })
}

function receipt(runtime: WorkflowRunRuntime, nodeId: string, state = 'pending'): NativeAttemptReceipt {
  const attempt = runtime.nodes[nodeId].attempts.at(-1)!
  return { id: attempt.qitemId, destination: 'main.test@rig', state }
}

function observe(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  kind: 'submitted' | 'working' | 'completed',
) {
  const attempt = runtime.nodes[nodeId].attempts.at(-1)!
  return observeWorkflowAttempt(
    runtime,
    nodeId,
    attempt.id,
    { kind, receipt: receipt(runtime, nodeId, kind === 'completed' ? 'done' : kind) },
    new Date().toISOString(),
  )
}

function accept(runtime: WorkflowRunRuntime, nodeId: string) {
  const attempt = runtime.nodes[nodeId].attempts.at(-1)!
  return verifyWorkflowAttempt(runtime, nodeId, attempt.id, {
    verdict: 'accepted',
    checkedAt: new Date().toISOString(),
    checks: ['test'],
    message: 'ok',
  })
}

test('fork and join are driven by dependencies and the concurrency budget', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 3,
    workflow: workflow([
      { id: 'start', title: 'Start', agent: 'a', dependsOn: [] },
      { id: 'left', title: 'Left', agent: 'b', dependsOn: ['start'] },
      { id: 'right', title: 'Right', agent: 'c', dependsOn: ['start'] },
      { id: 'join', title: 'Join', agent: 'd', dependsOn: ['left', 'right'] },
    ]),
  })
  assert.deepEqual(inspectWorkflowRun(runtime).dispatchable, ['start'])
  runtime = begin(runtime, 'start')
  runtime = observe(runtime, 'start', 'completed')
  runtime = accept(runtime, 'start')
  assert.deepEqual(inspectWorkflowRun(runtime).dispatchable, ['left', 'right'])

  runtime = begin(runtime, 'left')
  runtime = begin(runtime, 'right')
  assert.equal(inspectWorkflowRun(runtime).inFlight, 2)
  assert.deepEqual(evaluateWorkflowNode(runtime, 'join').waitingFor, ['left', 'right'])
})

test('native completion never satisfies a dependency before controller acceptance', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 2,
    workflow: workflow([
      { id: 'work', title: 'Work', agent: 'a', dependsOn: [] },
      { id: 'after', title: 'After', agent: 'b', dependsOn: ['work'] },
    ]),
  })
  runtime = begin(runtime, 'work')
  runtime = observe(runtime, 'work', 'working')
  runtime = observe(runtime, 'work', 'completed')
  assert.equal(evaluateWorkflowNode(runtime, 'work').status, 'running')
  assert.equal(evaluateWorkflowNode(runtime, 'after').status, 'pending')
  assert.equal(inspectWorkflowRun(runtime).dispatchable.length, 0)

  runtime = verifyWorkflowAttempt(runtime, 'work', runtime.nodes.work.attempts[0].id, {
    verdict: 'rejected',
    checkedAt: new Date().toISOString(),
    checks: ['schema'],
    message: '产物缺少字段',
  })
  assert.equal(evaluateWorkflowNode(runtime, 'work').status, 'rejected')
  assert.equal(evaluateWorkflowNode(runtime, 'after').status, 'skipped')
})

test('success skips an unsatisfied branch while always proceeds after a settled dependency', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 3,
    workflow: workflow([
      { id: 'source', title: 'Source', agent: 'a', dependsOn: [] },
      { id: 'success', title: 'Success', agent: 'b', dependsOn: ['source'] },
      { id: 'always', title: 'Always', agent: 'c', dependsOn: ['source'], condition: 'always' },
    ]),
  })
  runtime = begin(runtime, 'source')
  runtime = observeWorkflowAttempt(
    runtime,
    'source',
    runtime.nodes.source.attempts[0].id,
    { kind: 'failed', failure: 'native failure' },
    new Date().toISOString(),
  )
  assert.equal(evaluateWorkflowNode(runtime, 'success').status, 'skipped')
  assert.equal(evaluateWorkflowNode(runtime, 'always').status, 'ready')
})

test('approval gates dispatch and a rejection is an explicit node outcome', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 2,
    workflow: workflow([
      { id: 'release', title: 'Release', agent: 'a', dependsOn: [], requiresApproval: true },
    ]),
  })
  assert.equal(evaluateWorkflowNode(runtime, 'release').status, 'awaiting-approval')
  assert.deepEqual(inspectWorkflowRun(runtime).dispatchable, [])
  runtime = requestWorkflowApproval(runtime, 'release', { id: 'approval-1', at: new Date().toISOString() })
  runtime = decideWorkflowApproval(runtime, 'release', 'approval-1', 'rejected', {
    at: new Date().toISOString(),
    note: '风险未处理',
  })
  assert.equal(evaluateWorkflowNode(runtime, 'release').status, 'rejected')
  assert.throws(() => begin(runtime, 'release'), WorkflowTransitionError)

  runtime = requestWorkflowApproval(runtime, 'release', { id: 'approval-2', at: new Date().toISOString() })
  runtime = decideWorkflowApproval(runtime, 'release', 'approval-2', 'approved', { at: new Date().toISOString() })
  assert.equal(evaluateWorkflowNode(runtime, 'release').status, 'ready')
})

test('one attempt keeps its qitem id through replay and a retry preserves the old attempt', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 1,
    workflow: workflow([{ id: 'work', title: 'Work', agent: 'a', dependsOn: [] }]),
  })
  runtime = begin(runtime, 'work')
  const original = runtime.nodes.work.attempts[0]
  runtime = observe(runtime, 'work', 'submitted')
  runtime = observe(runtime, 'work', 'working')
  runtime = observe(runtime, 'work', 'working')
  assert.equal(runtime.nodes.work.attempts[0].qitemId, original.qitemId)
  runtime = observeWorkflowAttempt(runtime, 'work', original.id, { kind: 'failed', failure: 'failed' }, new Date().toISOString())
  assert.equal(inspectWorkflowRun(runtime).inFlight, 0)

  runtime = begin(runtime, 'work', true)
  assert.equal(runtime.nodes.work.attempts.length, 2)
  assert.equal(runtime.nodes.work.attempts[0].id, original.id)
  assert.equal(runtime.nodes.work.attempts[0].qitemId, original.qitemId)
  assert.notEqual(runtime.nodes.work.attempts[1].id, original.id)
  assert.notEqual(runtime.nodes.work.attempts[1].qitemId, original.qitemId)
})

test('native receipts are monotonic and terminal execution cannot be rewritten', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 1,
    workflow: workflow([{ id: 'work', title: 'Work', agent: 'a', dependsOn: [] }]),
  })
  runtime = begin(runtime, 'work')
  const attemptId = runtime.nodes.work.attempts[0].id
  const at = new Date().toISOString()
  runtime = observeWorkflowAttempt(
    runtime,
    'work',
    attemptId,
    { kind: 'completed', receipt: receipt(runtime, 'work', 'done') },
    at,
  )

  assert.equal(runtime.nodes.work.attempts[0].lifecycle.stage, 'completed')
  for (const observation of [
    { kind: 'submitted', receipt: receipt(runtime, 'work', 'pending') },
    { kind: 'working', receipt: receipt(runtime, 'work', 'working') },
    { kind: 'failed', failure: 'late failure' },
    { kind: 'blocked', receipt: receipt(runtime, 'work', 'blocked'), blocker: 'late blocker' },
    { kind: 'cancelled', reason: 'late cancellation' },
  ] as const) {
    assert.throws(
      () => observeWorkflowAttempt(runtime, 'work', attemptId, observation, at),
      (error: unknown) => error instanceof WorkflowTransitionError && error.code === 'invalid-transition',
    )
  }

  const replay = observeWorkflowAttempt(
    runtime,
    'work',
    attemptId,
    { kind: 'completed', receipt: receipt(runtime, 'work', 'done') },
    at,
  )
  assert.deepEqual(replay, runtime)
})

test('a native done receipt stays completed until an explicit controller verdict', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 1,
    workflow: workflow([{ id: 'work', title: 'Work', agent: 'a', dependsOn: [] }]),
  })
  runtime = begin(runtime, 'work')
  runtime = observe(runtime, 'work', 'completed')
  assert.equal(runtime.nodes.work.attempts[0].lifecycle.stage, 'completed')
  assert.equal(evaluateWorkflowNode(runtime, 'work').status, 'running')
  assert.equal(inspectWorkflowRun(runtime).status, 'running')
})

test('cancellation stops new dispatch but does not pretend a submitted process stopped', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 1,
    workflow: workflow([{ id: 'work', title: 'Work', agent: 'a', dependsOn: [] }]),
  })
  runtime = begin(runtime, 'work')
  runtime = observe(runtime, 'work', 'submitted')
  runtime = cancelWorkflowRun(runtime, { at: new Date().toISOString(), reason: '用户取消' })
  assert.equal(inspectWorkflowRun(runtime).status, 'cancelled')
  assert.equal(inspectWorkflowRun(runtime).inFlight, 1)
  assert.equal(runtime.nodes.work.attempts[0].lifecycle.stage, 'submitted')
  assert.throws(() => begin(runtime, 'work', true), WorkflowTransitionError)
})

test('pause blocks new dispatch while native observations still converge', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 2,
    workflow: workflow([
      { id: 'work', title: 'Work', agent: 'a', dependsOn: [] },
      { id: 'after', title: 'After', agent: 'b', dependsOn: [] },
    ]),
  })
  runtime = begin(runtime, 'work')
  runtime = pauseWorkflowRun(runtime, { at: '2026-01-01T00:01:00Z', reason: '检查预算' })
  const paused = inspectWorkflowRun(runtime)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.inFlight, 1)
  assert.deepEqual(paused.dispatchable, [])
  assert.throws(() => begin(runtime, 'after'), WorkflowTransitionError)

  runtime = observe(runtime, 'work', 'completed')
  assert.equal(runtime.nodes.work.attempts[0].lifecycle.stage, 'completed')
  assert.equal(inspectWorkflowRun(runtime).status, 'paused')

  runtime = resumeWorkflowRun(runtime, { at: '2026-01-01T00:02:00Z' })
  assert.equal(inspectWorkflowRun(runtime).inFlight, 1)
  assert.deepEqual(inspectWorkflowRun(runtime).dispatchable, ['after'])
})

test('cancellation wins over pause and a cancelled run cannot resume', () => {
  let runtime = createWorkflowRun({
    runId: 'run',
    concurrency: 1,
    workflow: workflow([{ id: 'work', title: 'Work', agent: 'a', dependsOn: [] }]),
  })
  runtime = pauseWorkflowRun(runtime, { at: '2026-01-01T00:01:00Z' })
  runtime = cancelWorkflowRun(runtime, { at: '2026-01-01T00:02:00Z', reason: '用户取消' })
  assert.equal(inspectWorkflowRun(runtime).status, 'cancelled')
  assert.throws(() => resumeWorkflowRun(runtime, { at: '2026-01-01T00:03:00Z' }), WorkflowTransitionError)
})
