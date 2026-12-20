import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { format } from 'node:util'
import { test } from 'node:test'
import { stringify } from 'yaml'
import type { AgentModelBinding, AgentModelSelection } from '../shared/providers.ts'
import type { AutoModelPolicy, ModelDeclaration, WorkflowNode } from '../shared/configuration.ts'
import type { Project } from '../shared/types.ts'
import type { ModelCandidate } from '../server/tokeneater/types.ts'
import { observeWorkflowAttempt, requestWorkflowApproval, WorkflowTransitionError } from '../shared/workflow-runtime.ts'
import { WorkflowRequestError, WorkflowService } from '../server/orchestrator/workflow-service.ts'
import { WorkflowStoreError } from '../server/orchestrator/workflow-store.ts'
import {
  beginRecordedAttempt,
  createWorkflowFixture,
  fixtureWorkspacePlan,
  workflowNow,
  type WorkflowFixture,
} from './workflow-fixture.ts'

const failureAt = '2026-12-20T00:01:00.000Z'

function declaration(providerId: string, modelId: string, effort = 'medium'): ModelDeclaration {
  return { providerId, modelId, effort }
}

function selection(providerId: string, model: string, reasoningEffort?: string): AgentModelSelection {
  return { providerId, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function binding(value: AgentModelSelection, providerRevision = 7): AgentModelBinding {
  return {
    providerId: value.providerId,
    providerRevision,
    credentialRevision: 3,
    model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
  }
}

function writeAgent(
  fixture: WorkflowFixture,
  id: string,
  options: {
    model?: ModelDeclaration
    runtime?: string
    prompt?: string
    maxAttempts?: number
    autoModel?: AutoModelPolicy
  } = {},
) {
  const view = fixture.registry.read(fixture.root)
  const promptPath = `prompts/${id}.md`
  const agentPath = `agents/${id}.yaml`
  const promptRevision = view.prompts.find((item) => item.path === promptPath)?.revision
  const agentRevision = view.agents.find((item) => item.path === agentPath)?.revision
  fixture.registry.writePrompt(fixture.root, `${id}.md`, {
    content: options.prompt ?? `# ${id}\n\n{{ task.title }}\n`,
    ...(promptRevision === undefined ? {} : { revision: promptRevision }),
  })
  fixture.registry.writeAgent(fixture.root, id, {
    ...(agentRevision === undefined ? {} : { revision: agentRevision }),
    content: stringify({
      apiVersion: 'openrigweb/v1',
      kind: 'Agent',
      id,
      displayName: id,
      runtime: { id: options.runtime ?? 'codex' },
      model: options.model ?? declaration('provider-default', `${id}-default`),
      ...(options.autoModel === undefined ? {} : { modelPolicy: 'auto', autoModel: options.autoModel }),
      prompt: { file: `prompts/${id}.md` },
      permissions: { workspace: 'isolated-write', tools: ['git-read', 'workspace-write'] },
      ...(options.maxAttempts === undefined ? {} : { limits: { maxAttempts: options.maxAttempts } }),
    }, { lineWidth: 0 }),
  })
}

function writeWorkflow(
  fixture: WorkflowFixture,
  id: string,
  nodes: Array<Omit<WorkflowNode, 'workspace'> & { workspace?: WorkflowNode['workspace'] }>,
) {
  const existing = fixture.registry.read(fixture.root).workflows.find((item) => item.path === `workflows/${id}.yaml`)
  fixture.registry.writeWorkflow(fixture.root, id, {
    ...(existing === undefined ? {} : { revision: existing.revision }),
    content: stringify({
      apiVersion: 'openrigweb/v1',
      kind: 'Workflow',
      id,
      displayName: id,
      nodes: nodes.map((node) => ({ ...node, workspace: node.workspace ?? 'read-only' })),
    }, { lineWidth: 0 }),
  })
}

interface HarnessOptions {
  project?: Partial<Project>
  resolve?: (choice: AgentModelSelection, call: number) => AgentModelBinding
  plannerCandidates?: ModelCandidate[]
}

function createHarness(
  t: { after(callback: () => void): void },
  options: HarnessOptions = {},
) {
  const fixture = createWorkflowFixture(t)
  const canonicalPath = realpathSync(fixture.root)
  let project: Project = { ...fixture.project, path: fixture.root, ...options.project }
  let nextId = 0
  const wakes: string[] = []
  const selections: AgentModelSelection[] = []
  const service = new WorkflowService({
    workflowStore: fixture.store,
    scheduler: { wake(runId) { if (runId !== undefined) wakes.push(runId) } },
    configuration: fixture.registry,
    providers: {
      async resolveAgentModelBinding(choice) {
        selections.push(structuredClone(choice))
        return options.resolve?.(choice, selections.length) ?? binding(choice)
      },
      async listPlannerCandidates() { return options.plannerCandidates ?? [] },
    },
    projects: {
      get(id) {
        if (id !== project.id) throw new Error('project not found')
        return project
      },
    },
    workspaces: {
      require(input) {
        if (input !== project.path) throw new Error('unexpected workspace')
        return canonicalPath
      },
    },
    gitWorkspace: {
      async createPlan(runId, projectPath, nodes) {
        return fixtureWorkspacePlan(runId, projectPath, nodes)
      },
    },
    now: () => workflowNow,
    id: () => `run-${++nextId}`,
  })
  return {
    canonicalPath,
    fixture,
    service,
    selections,
    wakes,
    setProject(next: Project) { project = next },
  }
}

test('creates, reads, and graphs a run with frozen agent defaults and node models', async (t) => {
  const h = createHarness(t)
  const created = await h.service.createRun(h.fixture.project.id, { workflowId: 'compact-delivery' })

  assert.equal(created.id, 'run-1')
  assert.equal(created.status, 'ready')
  assert.equal(created.concurrency, 2)
  assert.equal(created.snapshot.workflow.nodeCount, 6)
  assert.deepEqual(h.wakes, ['run-1'])
  assert.equal(h.fixture.store.getRun(created.id).projectPath, h.canonicalPath)

  const lead = created.snapshot.agents.find((agent) => agent.id === 'lead')
  assert.deepEqual(lead?.defaultModel, selection('configure-provider', 'configure-lead-model', 'medium'))
  assert.ok(created.models.length > 0)
  assert.ok(created.models.every((item) => item.model.providerRevision === 7 && item.model.credentialRevision === 3))

  const graph = h.service.getGraph(created.id)
  assert.equal(graph.runId, created.id)
  assert.equal(graph.nodes.length, 6)
  assert.deepEqual(graph.edges.map((edge) => `${edge.from}->${edge.to}`), [
    'plan->build-builder',
    'build-builder->integrate',
    'integrate->qa',
    'integrate->review',
    'qa->deliver',
    'review->deliver',
  ])
  assert.deepEqual(h.service.getRun(created.id), created)
})

test('uses header idempotency before body and replays without current state', async (t) => {
  const h = createHarness(t)
  const body = { workflowId: 'compact-delivery', idempotencyKey: 'body-key' }
  const created = await h.service.createRun(h.fixture.project.id, body, 'header-key')
  assert.deepEqual(h.wakes, [created.id])

  const replayService = new WorkflowService({
    workflowStore: h.fixture.store,
    scheduler: { wake() { throw new Error('replay must not wake the scheduler') } },
    configuration: {
      ensureDefaults() { throw new Error('replay must not read current configuration') },
      captureRun() { throw new Error('replay must not capture current configuration') },
    },
    providers: {
      resolveAgentModelBinding() { throw new Error('replay must not resolve current providers') },
      listPlannerCandidates() { throw new Error('replay must not enumerate current providers') },
    },
    projects: { get() { throw new Error('replay must not read the current project') } },
    workspaces: { require() { throw new Error('replay must not inspect the current workspace') } },
    gitWorkspace: { createPlan() { throw new Error('replay must not inspect the Git repository') } },
  })
  const replayed = await replayService.createRun(
    h.fixture.project.id,
    { workflowId: 'compact-delivery', idempotencyKey: 'different-body-key' },
    'header-key',
  )
  assert.deepEqual(replayed, created)
  assert.deepEqual(h.wakes, [created.id])

  await assert.rejects(
    h.service.createRun(h.fixture.project.id, { workflowId: 'fullstack-delivery' }, 'header-key'),
    (error: unknown) => error instanceof WorkflowStoreError && error.code === 'idempotency_conflict',
  )
})

test('applies node model, request override, agent override, then agent default in order', async (t) => {
  const h = createHarness(t)
  for (const id of ['exact', 'node-choice', 'agent-choice', 'fallback']) {
    writeAgent(h.fixture, id, { model: declaration(`default-${id}`, `default-${id}`) })
  }
  writeWorkflow(h.fixture, 'model-priority', [
    {
      id: 'exact',
      title: 'exact',
      agent: 'exact',
      dependsOn: [],
      model: declaration('provider-exact', 'exact', 'low'),
    },
    { id: 'node-choice', title: 'node', agent: 'node-choice', dependsOn: [] },
    { id: 'agent-choice', title: 'agent', agent: 'agent-choice', dependsOn: [] },
    { id: 'fallback', title: 'fallback', agent: 'fallback', dependsOn: [] },
  ])

  const created = await h.service.createRun(h.fixture.project.id, {
    workflowId: 'model-priority',
    nodeModels: {
      exact: selection('ignored-node', 'ignored-node'),
      'node-choice': selection('provider-node', 'node-model', 'high'),
    },
    agentModels: {
      exact: selection('ignored-agent', 'ignored-agent'),
      'node-choice': selection('ignored-agent', 'ignored-agent'),
      'agent-choice': selection('provider-agent', 'agent-model', 'medium'),
    },
  })

  assert.deepEqual(h.selections, [
    selection('provider-exact', 'exact', 'low'),
    selection('provider-node', 'node-model', 'high'),
    selection('provider-agent', 'agent-model', 'medium'),
    selection('default-fallback', 'default-fallback', 'medium'),
  ])
  assert.deepEqual(created.models.map((item) => [item.nodeId, item.model.providerId, item.model.model]), [
    ['exact', 'provider-exact', 'exact'],
    ['node-choice', 'provider-node', 'node-model'],
    ['agent-choice', 'provider-agent', 'agent-model'],
    ['fallback', 'default-fallback', 'default-fallback'],
  ])
  assert.deepEqual(
    created.snapshot.agents.find((agent) => agent.id === 'agent-choice')?.defaultModel,
    selection('default-agent-choice', 'default-agent-choice', 'medium'),
  )
})

test('an auto-model Agent plans deterministically while explicit overrides still win', async (t) => {
  const candidates: ModelCandidate[] = [
    {
      providerId: 'provider-main',
      model: 'planner-model',
      capabilities: ['coding'],
      quality: 5,
      speed: 2,
    },
    {
      providerId: 'provider-main',
      model: 'fast-model',
      capabilities: ['coding'],
      quality: 3,
      speed: 9,
    },
  ]
  const h = createHarness(t, {
    plannerCandidates: candidates,
    resolve(choice, call) { return binding(choice, 20 + call) },
  })
  writeAgent(h.fixture, 'lead', {
    model: declaration('provider-default', 'lead-default'),
    autoModel: { capabilities: ['coding'], preferFast: true },
  })

  const created = await h.service.createRun(h.fixture.project.id, {
    workflowId: 'compact-delivery',
  })
  const plan = created.models.find((item) => item.nodeId === 'plan')
  assert.equal(plan?.model.providerId, 'provider-main')
  assert.equal(plan?.model.model, 'fast-model')
})

test('renders and freezes prompts and provider bindings; edits only affect new runs', async (t) => {
  const h = createHarness(t, {
    resolve(choice, call) { return binding(choice, 9 + call) },
  })
  const template = (heading: string) =>
    `# ${heading}\n\n{{ task.title }}|{{ project.path }}|{{ run.id }}|{{ node.id }}|{{ task.tone }}\n`
  writeAgent(h.fixture, 'scribe', {
    model: declaration('provider-old', 'model-old'),
    prompt: template('old'),
  })
  writeWorkflow(h.fixture, 'single', [
    { id: 'write', title: '写文档', agent: 'scribe', dependsOn: [] },
  ])

  const first = await h.service.createRun(h.fixture.project.id, {
    workflowId: 'single',
    variables: { 'task.tone': 'calm' },
  })
  const firstRecord = h.fixture.store.getRun(first.id)
  assert.equal(
    firstRecord.bindings[0].promptBody,
    `# old\n\n写文档|${h.canonicalPath}|run-1|write|calm\n`,
  )
  assert.equal(firstRecord.bindings[0].model.providerRevision, 10)

  writeAgent(h.fixture, 'scribe', {
    model: declaration('provider-old', 'model-old'),
    prompt: template('new'),
  })
  const second = await h.service.createRun(h.fixture.project.id, {
    workflowId: 'single',
    variables: { 'task.tone': 'direct' },
  })
  const secondRecord = h.fixture.store.getRun(second.id)
  assert.equal(
    secondRecord.bindings[0].promptBody,
    `# new\n\n写文档|${h.canonicalPath}|run-2|write|direct\n`,
  )
  assert.equal(secondRecord.bindings[0].model.providerRevision, 11)

  writeAgent(h.fixture, 'scribe', {
    model: declaration('provider-new', 'model-new'),
    prompt: template('new'),
  })
  const third = await h.service.createRun(h.fixture.project.id, {
    workflowId: 'single',
    variables: { 'task.tone': 'direct' },
  })
  assert.equal(h.fixture.store.getRun(third.id).bindings[0].model.providerId, 'provider-new')
  assert.equal(h.fixture.store.getRun(third.id).bindings[0].model.providerRevision, 12)

  assert.equal(h.fixture.store.getRun(first.id).bindings[0].promptBody, firstRecord.bindings[0].promptBody)
  assert.deepEqual(h.fixture.store.getRun(first.id).bindings[0].model, firstRecord.bindings[0].model)
  assert.equal(h.fixture.store.getRun(second.id).bindings[0].model.providerId, 'provider-old')
})

test('keeps API credentials out of responses, prompts, descriptors, SQLite, and logs', async (t) => {
  const secret = 'sk-live-NEVER-PERSIST-7f43a9'
  const h = createHarness(t, {
    project: { apiKey: secret } as Partial<Project>,
    resolve(choice) {
      const credential = secret
      assert.equal(credential, process.env.OPENRIGWEB_TEST_CREDENTIAL ?? secret)
      return binding(choice)
    },
  })
  writeAgent(h.fixture, 'secure', { prompt: '# safe\n\n{{ task.title }}\n' })
  writeWorkflow(h.fixture, 'secure-flow', [
    { id: 'only', title: '安全执行', agent: 'secure', dependsOn: [] },
  ])

  const logs: string[] = []
  const methods = ['log', 'info', 'warn', 'error'] as const
  const original = Object.fromEntries(methods.map((method) => [method, console[method]]))
  for (const method of methods) console[method] = (...args: unknown[]) => { logs.push(format(...args)) }
  try {
    const created = await h.service.createRun(h.fixture.project.id, { workflowId: 'secure-flow' })
    const record = h.fixture.store.getRun(created.id)
    const { descriptor } = beginRecordedAttempt(h.fixture, record, 'only')
    const serialized = JSON.stringify({
      created,
      record,
      descriptor,
      selections: h.selections,
      logs,
    })
    assert.equal(serialized.includes(secret), false)
    assert.equal(Buffer.from(readFileSync(h.fixture.database)).includes(secret), false)
    assert.equal(record.bindings[0].promptSource.includes(secret), false)
    assert.equal(record.bindings[0].promptBody.includes(secret), false)
    assert.equal(descriptor.body.includes(secret), false)
  } finally {
    for (const method of methods) console[method] = original[method]
  }
})

test('rejects invalid request scopes and platform-variable overrides before scheduling', async (t) => {
  const h = createHarness(t)
  const invalid = [
    { workflowId: 'compact-delivery', concurrency: 0 },
    { workflowId: 'compact-delivery', concurrency: 21 },
    { workflowId: 'compact-delivery', concurrency: 1.5 },
    { workflowId: 'compact-delivery', extra: true },
    { workflowId: 'compact-delivery', variables: { 'project.path': '/tmp/elsewhere' } },
    { workflowId: 'compact-delivery', nodeModels: { missing: selection('p', 'm') } },
    { workflowId: 'compact-delivery', agentModels: { missing: selection('p', 'm') } },
    { workflowId: 'compact-delivery', nodeModels: { plan: { providerId: 'p', model: 'm', secret: 'no' } } },
  ]
  for (const body of invalid) {
    await assert.rejects(
      h.service.createRun(h.fixture.project.id, body),
      (error: unknown) => error instanceof WorkflowRequestError && error.statusCode === 400,
      JSON.stringify(body),
    )
  }
  assert.deepEqual(h.wakes, [])
})

test('rejects projects that are not ready or whose agent runtime differs', async (t) => {
  const h = createHarness(t, { project: { ready: false } })
  await assert.rejects(
    h.service.createRun(h.fixture.project.id, { workflowId: 'compact-delivery' }),
    (error: unknown) => error instanceof WorkflowRequestError && error.statusCode === 400,
  )

  h.setProject({ ...h.fixture.project, ready: true })
  writeAgent(h.fixture, 'foreign', { runtime: 'claude-code' })
  writeWorkflow(h.fixture, 'foreign-flow', [
    { id: 'foreign', title: 'foreign', agent: 'foreign', dependsOn: [] },
  ])
  await assert.rejects(
    h.service.createRun(h.fixture.project.id, { workflowId: 'foreign-flow' }),
    (error: unknown) => error instanceof WorkflowRequestError && error.statusCode === 400,
  )
  assert.deepEqual(h.wakes, [])
})

test('provider resolution failure creates no partial run, wake, or credential leak', async (t) => {
  const secret = 'sk-live-NEVER-ECHO-4b1d'
  const h = createHarness(t, {
    project: { apiKey: secret } as Partial<Project>,
    resolve(choice, call) {
      if (call === 2) throw new Error('供应商拒绝了第 2 个节点的模型请求')
      return binding(choice)
    },
  })
  await assert.rejects(
    h.service.createRun(h.fixture.project.id, { workflowId: 'compact-delivery' }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, '供应商拒绝了第 2 个节点的模型请求')
      assert.equal(format(error).includes(secret), false)
      return true
    },
  )
  assert.equal(h.fixture.store.listRuns().length, 0)
  assert.deepEqual(h.wakes, [])
  assert.equal(JSON.stringify(h.selections).includes(secret), false)
})

test('no-op actions preserve revision while keyed no-ops return the frozen answer', async (t) => {
  const h = createHarness(t)
  const created = await h.service.createRun(h.fixture.project.id, { workflowId: 'compact-delivery' })
  const paused = await h.service.action(created.id, { action: 'pause', reason: 'pause once' })
  assert.equal(paused.status, 'paused')

  const noOp = await h.service.action(created.id, { action: 'pause', reason: 'pause once' })
  assert.equal(noOp.revision, paused.revision)

  const keyedRequest = { action: 'pause', reason: 'freeze this answer', idempotencyKey: 'no-op-key' }
  const keyedNoOp = await h.service.action(created.id, keyedRequest)
  assert.equal(keyedNoOp.revision, paused.revision)

  const resumed = await h.service.action(created.id, { action: 'resume' })
  assert.equal(resumed.status, 'ready')
  assert.ok(resumed.revision > keyedNoOp.revision)

  const replayed = await h.service.action(created.id, keyedRequest)
  assert.deepEqual(replayed, keyedNoOp)
  assert.equal(h.service.getRun(created.id).status, 'ready')
})

test('approves and rejects the newest pending approval by default', async (t) => {
  const h = createHarness(t)
  writeAgent(h.fixture, 'gate')
  writeWorkflow(h.fixture, 'gates', [
    { id: 'first', title: 'first', agent: 'gate', dependsOn: [], requiresApproval: true },
    { id: 'latest', title: 'latest', agent: 'gate', dependsOn: [], requiresApproval: true },
  ])
  const created = await h.service.createRun(h.fixture.project.id, { workflowId: 'gates' })
  const record = h.fixture.store.getRun(created.id)
  let runtime = requestWorkflowApproval(record.runtimeState, 'first', {
    id: 'request-first',
    at: '2026-12-20T00:00:01.000Z',
  })
  runtime = requestWorkflowApproval(runtime, 'latest', {
    id: 'request-latest',
    at: '2026-12-20T00:00:02.000Z',
  })
  h.fixture.store.commitRun({ runId: created.id, expectedRevision: record.revision, runtimeState: runtime })

  const approved = await h.service.action(created.id, { action: 'approve', note: 'newest first' })
  assert.equal(approved.approvals.find((item) => item.nodeId === 'latest')?.state, 'approved')
  assert.equal(approved.approvals.find((item) => item.nodeId === 'first')?.state, 'pending')

  const rejected = await h.service.action(created.id, { action: 'reject' })
  assert.equal(rejected.approvals.find((item) => item.nodeId === 'first')?.state, 'rejected')
  await assert.rejects(
    h.service.action(created.id, { action: 'approve' }),
    (error: unknown) => error instanceof WorkflowTransitionError && error.code === 'invalid-approval',
  )
})

test('records retry intent for a failed attempt and exposes the attempt descriptor', async (t) => {
  const h = createHarness(t)
  writeAgent(h.fixture, 'retryable', { maxAttempts: 2 })
  writeWorkflow(h.fixture, 'retry-flow', [
    { id: 'work', title: 'work', agent: 'retryable', dependsOn: [] },
  ])
  const created = await h.service.createRun(h.fixture.project.id, { workflowId: 'retry-flow' })
  const begun = beginRecordedAttempt(h.fixture, h.fixture.store.getRun(created.id), 'work')
  const failedRuntime = observeWorkflowAttempt(
    begun.record.runtimeState,
    'work',
    begun.descriptor.attemptId,
    { kind: 'failed', failure: 'fixture failure' },
    failureAt,
  )
  const failed = h.fixture.store.commitRun({
    runId: created.id,
    expectedRevision: begun.record.revision,
    runtimeState: failedRuntime,
  }).record

  const attempt = h.service.getAttempt(created.id, begun.descriptor.attemptId)
  assert.equal(attempt.descriptor.attemptId, begun.descriptor.attemptId)
  assert.equal(attempt.attempt?.lifecycle.stage, 'failed')

  const retried = await h.service.action(created.id, { action: 'retry', nodeId: 'work' })
  assert.equal(retried.revision, failed.revision + 1)
  assert.ok(h.wakes.includes(created.id))
  const action = h.fixture.store.listActions(created.id).at(-1)
  assert.equal(action?.kind, 'retry')
  assert.deepEqual(action?.payload, { nodeId: 'work' })
  assert.equal(action?.consumedAt, undefined)

  await assert.rejects(
    h.service.action(created.id, { action: 'retry', nodeId: 'missing' }),
    (error: unknown) => error instanceof WorkflowTransitionError && error.code === 'unknown-node',
  )
})

test('surfaces request, not-found, transition, and idempotency errors with stable codes', async (t) => {
  const h = createHarness(t)
  await assert.rejects(
    h.service.action('missing', { action: 'not-real' }),
    (error: unknown) => error instanceof WorkflowRequestError && error.statusCode === 400,
  )
  assert.throws(
    () => h.service.getRun('missing'),
    (error: unknown) => error instanceof WorkflowStoreError && error.code === 'run_not_found',
  )

  const created = await h.service.createRun(h.fixture.project.id, { workflowId: 'compact-delivery' }, 'same-key')
  await h.service.action(created.id, { action: 'pause', reason: 'one' }, 'action-key')
  await assert.rejects(
    h.service.action(created.id, { action: 'pause', reason: 'two' }, 'action-key'),
    (error: unknown) => error instanceof WorkflowStoreError && error.code === 'idempotency_conflict',
  )
  assert.throws(
    () => h.service.getAttempt(created.id, 'missing'),
    (error: unknown) => error instanceof WorkflowStoreError && error.code === 'attempt_not_found',
  )
})
