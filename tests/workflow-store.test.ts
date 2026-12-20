import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { observeWorkflowAttempt } from '../shared/workflow-runtime.ts'
import {
  beginRecordedAttempt,
  createWorkflowFixture,
  insertWorkflowRun,
  workflowNow,
  workflowRunInput,
} from './workflow-fixture.ts'
import { WorkflowStore, WorkflowStoreError } from '../server/orchestrator/workflow-store.ts'

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof WorkflowStoreError)
  assert.equal(error.code, expected)
  return true
}

test('run creation freezes binding order and round-trips through SQLite', (t) => {
  const fixture = createWorkflowFixture(t)
  const input = workflowRunInput(fixture)
  const created = fixture.store.createRun(input)
  const loaded = fixture.store.getRun(input.id)

  assert.equal(created.record.revision, 1)
  assert.equal(loaded.id, input.id)
  assert.deepEqual(loaded.bindings.map((binding) => binding.nodeId), loaded.runtimeState.workflow.nodes.map((node) => node.id))
  assert.deepEqual(loaded.bindings.map((binding) => binding.model), input.bindings.map((binding) => binding.model))
  assert.deepEqual(loaded.snapshot, input.snapshot)
  assert.equal(loaded.runtimeState.runId, input.id)
  assert.equal(fixture.store.projectHasOpenRuns(fixture.project.id), true)
  assert.deepEqual(fixture.store.listActiveRuns().map((run) => run.id), [input.id])
  assert.throws(() => fixture.store.getAttempt(input.id, 'missing'), code('attempt_not_found'))
})

test('run creation rejects a tampered request digest without leaving a row', (t) => {
  const fixture = createWorkflowFixture(t)
  const input = workflowRunInput(fixture)
  input.bindings[0].promptBody += 'tampered'
  assert.throws(() => fixture.store.createRun(input), code('invalid_stored_data'))
  assert.equal(fixture.store.listRuns().length, 0)
  assert.equal(fixture.store.projectHasOpenRuns(fixture.project.id), false)
})

test('revision compare-and-swap refuses stale commits', (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const next = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: record.revision,
    recoveryError: 'first writer',
  }).record
  assert.equal(next.revision, 2)
  assert.equal(next.recoveryError, 'first writer')
  assert.throws(() => fixture.store.commitRun({
    runId: record.id,
    expectedRevision: 1,
    recoveryError: 'stale writer',
  }), code('revision_conflict'))
  assert.equal(fixture.store.getRun(record.id).recoveryError, 'first writer')
})

test('a failed multi-table commit rolls back run revision, action and recovery state', (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  assert.throws(() => fixture.store.commitRun({
    runId: record.id,
    expectedRevision: record.revision,
    recoveryError: 'must roll back',
    attemptRecovery: { attemptId: 'missing', error: 'must roll back' },
    action: { id: 'rollback-action', kind: 'note', payload: { message: 'no' }, at: workflowNow },
  }), code('attempt_not_found'))

  const loaded = fixture.store.getRun(record.id)
  assert.equal(loaded.revision, record.revision)
  assert.equal(loaded.recoveryError, undefined)
  assert.deepEqual(fixture.store.listActions(record.id), [])
})

test('create idempotency replays the original response after later run changes', (t) => {
  const fixture = createWorkflowFixture(t)
  const input = workflowRunInput(fixture)
  const idempotency = {
    scope: 'test:create',
    key: 'create-1',
    requestDigest: 'a'.repeat(64),
    statusCode: 201,
    response: (record: { revision: number }) => ({ createdAtRevision: record.revision }),
  }
  const first = fixture.store.createRun(input, idempotency)
  assert.deepEqual(first.response, { createdAtRevision: 1 })

  fixture.store.commitRun({ runId: input.id, expectedRevision: 1, recoveryError: 'later' })
  const replay = fixture.store.createRun(input, idempotency)
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.response, { createdAtRevision: 1 })
  assert.equal(replay.record.revision, 2)
  assert.throws(() => fixture.store.createRun(input, {
    ...idempotency,
    requestDigest: 'b'.repeat(64),
  }), code('idempotency_conflict'))
})

test('no-op idempotency remembers a frozen response without inventing a revision', (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const input = {
    scope: 'test:noop',
    key: 'noop-1',
    requestDigest: 'c'.repeat(64),
    statusCode: 200,
    response: (current: { revision: number }) => ({ revision: current.revision }),
  }
  assert.deepEqual(fixture.store.rememberIdempotency(record.id, input, workflowNow), { revision: 1 })
  assert.equal(fixture.store.getRun(record.id).revision, 1)
  fixture.store.commitRun({ runId: record.id, expectedRevision: 1, recoveryError: 'changed' })
  assert.deepEqual(fixture.store.rememberIdempotency(record.id, input, workflowNow), { revision: 1 })
  assert.equal(fixture.store.getRun(record.id).revision, 2)
})

test('beginAttempt atomically persists the attempt, dispatch record and retry consumption', (t) => {
  const fixture = createWorkflowFixture(t)
  let record = insertWorkflowRun(fixture)
  const first = beginRecordedAttempt(fixture, record, 'plan')
  const failedRuntime = observeWorkflowAttempt(
    first.record.runtimeState,
    'plan',
    first.descriptor.attemptId,
    { kind: 'failed', failure: 'fixture failed' },
    workflowNow,
  )
  record = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: first.record.revision,
    runtimeState: failedRuntime,
  }).record
  record = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: record.revision,
    action: { id: 'retry-plan', kind: 'retry', payload: { nodeId: 'plan' }, at: workflowNow },
  }).record
  assert.equal(fixture.store.listActions(record.id)[0].consumedAt, undefined)

  const retried = beginRecordedAttempt(fixture, record, 'plan', {
    ordinal: 2,
    retry: true,
    retryActionId: 'retry-plan',
  })
  assert.equal(fixture.store.listAttempts(record.id).length, 2)
  assert.equal(fixture.store.listActions(record.id)[0].consumedAt, workflowNow)
  assert.equal(retried.record.revision, record.revision + 1)
  assert.equal(retried.record.runtimeState.nodes.plan.attempts[1].lifecycle.stage, 'dispatching')

  const database = new DatabaseSync(fixture.database)
  try {
    const dispatch = database.prepare('SELECT state FROM dispatch_records WHERE run_id=? AND attempt_id=?').get(
      record.id,
      retried.descriptor.attemptId,
    ) as { state?: string } | undefined
    assert.equal(dispatch?.state, 'dispatching')
  } finally {
    database.close()
  }
})

test('beginAttempt rejects a mismatched descriptor as one rollback-safe write', (t) => {
  const fixture = createWorkflowFixture(t)
  const record = insertWorkflowRun(fixture)
  const recorded = beginRecordedAttempt(fixture, record, 'plan')
  const descriptor = {
    ...recorded.descriptor,
    qitemId: 'qitem-11111111-1111-4111-8111-111111111111',
  }
  assert.throws(() => fixture.store.beginAttempt({
    runId: record.id,
    expectedRevision: recorded.record.revision,
    runtimeState: recorded.record.runtimeState,
    descriptor,
    at: workflowNow,
  }), code('invalid_request'))
  assert.equal(fixture.store.getRun(record.id).revision, recorded.record.revision)
  assert.equal(fixture.store.listAttempts(record.id).length, 1)
})

test('consumed retry actions stay consumed after reopening the SQLite store', (t) => {
  const fixture = createWorkflowFixture(t)
  let record = insertWorkflowRun(fixture)
  const first = beginRecordedAttempt(fixture, record, 'plan')
  const failedRuntime = observeWorkflowAttempt(
    first.record.runtimeState,
    'plan',
    first.descriptor.attemptId,
    { kind: 'failed', failure: 'fixture failed' },
    workflowNow,
  )
  record = fixture.store.commitRun({ runId: record.id, expectedRevision: first.record.revision, runtimeState: failedRuntime }).record
  record = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: record.revision,
    action: { id: 'retry-once', kind: 'retry', payload: { nodeId: 'plan' }, at: workflowNow },
  }).record
  const retried = beginRecordedAttempt(fixture, record, 'plan', {
    ordinal: 2,
    retry: true,
    retryActionId: 'retry-once',
  })
  const secondFailure = observeWorkflowAttempt(
    retried.record.runtimeState,
    'plan',
    retried.descriptor.attemptId,
    { kind: 'failed', failure: 'second fixture failure' },
    workflowNow,
  )
  const beforeReopen = fixture.store.commitRun({
    runId: record.id,
    expectedRevision: retried.record.revision,
    runtimeState: secondFailure,
  }).record
  const file = fixture.database
  fixture.store.close()
  const reopened = new WorkflowStore(file)
  const previousStore = fixture.store
  fixture.store = reopened
  try {
    assert.throws(() => beginRecordedAttempt(fixture, beforeReopen, 'plan', {
      ordinal: 3,
      retry: true,
      retryActionId: 'retry-once',
    }), code('idempotency_conflict'))
    assert.equal(reopened.getRun(record.id).revision, beforeReopen.revision)
    assert.equal(reopened.listAttempts(record.id).length, 2)
  } finally {
    reopened.close()
    fixture.store = previousStore
  }
})

test('run listings distinguish open and terminal runs by derived workflow status', (t) => {
  const fixture = createWorkflowFixture(t)
  const first = insertWorkflowRun(fixture, { id: 'open-run', createdAt: '2026-12-20T00:00:01.000Z' })
  const secondInput = workflowRunInput(fixture, { id: 'cancel-run', createdAt: '2026-12-20T00:00:02.000Z' })
  secondInput.runtimeState.cancellation = { at: workflowNow, reason: 'done' }
  const second = fixture.store.createRun(secondInput).record
  assert.deepEqual(fixture.store.listActiveRuns().map((run) => run.id), [first.id])
  assert.equal(fixture.store.projectHasOpenRuns(fixture.project.id), true)
  fixture.store.commitRun({
    runId: first.id,
    expectedRevision: first.revision,
    runtimeState: { ...first.runtimeState, cancellation: { at: workflowNow, reason: 'done' } },
  })
  assert.deepEqual(fixture.store.listActiveRuns(), [])
  assert.equal(fixture.store.projectHasOpenRuns(fixture.project.id), false)
  assert.equal(second.id, 'cancel-run')
})
