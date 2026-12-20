import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join as joinPath, resolve } from 'node:path'
import { promisify } from 'node:util'
import { test, type TestContext } from 'node:test'
import { stringify } from 'yaml'
import type { WorkflowNode } from '../shared/configuration.ts'
import type { Monitor, RunJson } from '../shared/types.ts'
import {
  pauseWorkflowRun,
  resumeWorkflowRun,
  type WorkflowRunRuntime,
} from '../shared/workflow-runtime.ts'
import type { RuntimeSeatLaunchRequest } from '../server/runtime-seat-launcher.ts'
import { seatIdentity } from '../server/seat-identity.ts'
import {
  GitWorkspaceError,
  GitWorkspaceManager,
  type AttemptWorkspace,
  type IntegrationResult,
  type WorkspacePlan,
} from '../server/orchestrator/git-workspace.ts'
import {
  WorkflowScheduler,
  type WorkflowSeatLauncher,
} from '../server/orchestrator/workflow-scheduler.ts'
import {
  WorkflowStore,
  type WorkflowRunRecord,
} from '../server/orchestrator/workflow-store.ts'
import {
  createWorkflowFixture,
  queueDouble,
  queueRow,
  workflowNow,
  workflowRunInput,
  type QueueRow,
  type WorkflowFixture,
} from './workflow-fixture.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]) {
  const result = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  })
  return String(result.stdout).trim()
}

async function createRepository(root: string) {
  const repository = joinPath(root, 'repo')
  await mkdir(repository, { recursive: true })
  await git(repository, ['init', '-b', 'main'])
  await git(repository, ['config', 'user.name', 'test'])
  await git(repository, ['config', 'user.email', 'test@example.invalid'])
  await git(repository, ['config', 'commit.gpgsign', 'false'])
  await writeFile(joinPath(repository, '.gitignore'), '.openrigweb\n')
  await git(repository, ['add', '.gitignore'])
  await git(repository, ['commit', '--no-gpg-sign', '-m', 'baseline'])
  return { repository, baseline: await git(repository, ['rev-parse', 'HEAD']) }
}

function installWorkflow(
  fixture: WorkflowFixture,
  id: string,
  nodes: WorkflowNode[],
) {
  fixture.registry.writeWorkflow(fixture.root, id, {
    content: stringify({
      apiVersion: 'openrigweb/v1',
      kind: 'Workflow',
      id,
      displayName: id,
      nodes,
    }, { lineWidth: 0 }),
  })
  return id
}

async function createRun(
  fixture: WorkflowFixture,
  manager: GitWorkspaceManager,
  repository: string,
  workflowId: string,
  options: { id?: string; concurrency?: number } = {},
) {
  const input = workflowRunInput(fixture, { workflowId, ...options })
  const plan = await manager.createPlan(
    input.id,
    repository,
    input.snapshot.workflow.definition.nodes.map((node) => ({
      id: node.id,
      workspace: node.workspace,
    })),
  )
  return fixture.store.createRun({
    ...input,
    projectPath: plan.repositoryRoot,
    workspacePlan: plan,
  }).record
}

function latestAttempt(store: WorkflowStore, runId: string, nodeId: string) {
  const attempt = store.getRun(runId).runtimeState.nodes[nodeId]?.attempts.at(-1)
  assert.ok(attempt, `node ${nodeId} has no attempt`)
  return attempt
}

function nodeDefinition(store: WorkflowStore, runId: string, nodeId: string) {
  const node = store.getRun(runId).runtimeState.workflow.nodes.find((item) => item.id === nodeId)
  assert.ok(node, `workflow has no node ${nodeId}`)
  return node
}

interface EvidenceOptions {
  manifest?: boolean
  commitOverride?: string
  orphan?: boolean
}

async function writeEvidence(
  store: WorkflowStore,
  runId: string,
  nodeId: string,
  attemptId: string,
  options: EvidenceOptions & { change?: { path: string; content: string } } = {},
) {
  const stored = store.getAttempt(runId, attemptId)
  assert.ok(stored.workspace, 'attempt workspace must be persisted')
  const worktree = stored.workspace.path
  let head = await git(worktree, ['rev-parse', 'HEAD'])
  if (options.change) {
    const target = joinPath(worktree, options.change.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, options.change.content)
    await git(worktree, ['add', '--', options.change.path])
    await git(worktree, ['commit', '--no-gpg-sign', '-m', `change ${nodeId}`])
    head = await git(worktree, ['rev-parse', 'HEAD'])
  }
  if (options.orphan) {
    const orphan = await git(worktree, ['commit-tree', `${head}^{tree}`, '-m', 'orphan'])
    const branch = stored.workspace.branch
    assert.ok(branch, 'write attempt must have a branch')
    await git(worktree, ['update-ref', `refs/heads/${branch}`, orphan])
    head = orphan
  }
  if (options.manifest !== false) {
    const node = nodeDefinition(store, runId, nodeId)
    const manifest = {
      schemaVersion: 1,
      runId,
      nodeId,
      attemptId,
      commit: options.commitOverride ?? head,
      outputs: (node.outputs ?? []).map((name) => ({
        name,
        kind: 'commit',
        commit: options.commitOverride ?? head,
      })),
      commands: [],
    }
    const path = joinPath(
      worktree,
      '.openrigweb', 'runs', runId, nodeId, attemptId, 'manifest.json',
    )
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(manifest, null, 2))
  }
  return { head, worktree }
}

function completeQueueItem(queue: ReturnType<typeof queueDouble>, qitemId: string) {
  const row = queue.rows.get(qitemId)
  assert.ok(row, `queue item ${qitemId} must exist`)
  row.state = 'done'
}

interface IntegrationHarnessOptions {
  store?: WorkflowStore
  queue?: ReturnType<typeof queueDouble>
  queueRun?: RunJson
  onLaunch?: (
    request: RuntimeSeatLaunchRequest,
    record: WorkflowRunRecord,
    descriptor: ReturnType<WorkflowStore['getAttempt']>['descriptor'],
  ) => Promise<void> | void
}

function integrationHarness(
  t: TestContext,
  fixture: WorkflowFixture,
  runId: string,
  manager: GitWorkspaceManager,
  options: IntegrationHarnessOptions = {},
) {
  const store = options.store ?? fixture.store
  const queue = options.queue ?? queueDouble(fixture)
  const launches: RuntimeSeatLaunchRequest[] = []
  let lastDescriptor: ReturnType<WorkflowStore['getAttempt']>['descriptor'] | undefined
  const descriptorsForSession = (session: string) => store.listAttempts(runId)
    .map((stored) => stored.descriptor)
    .filter((descriptor) => descriptor.seat.session === session)
  const run: RunJson = async (args, cwd) => {
    if (args[0] === 'seat' && args[1] === 'status') {
      const matches = descriptorsForSession(args[2])
      const descriptor = matches.at(-1) ?? lastDescriptor
      if (!descriptor) throw new Error('seat status requested before descriptor persistence')
      return {
        rig_id: descriptor.rigId,
        rig_name: descriptor.rigName,
        logical_id: descriptor.seat.nodeId,
        current_occupant: descriptor.seat.session,
        runtime: descriptor.runtime,
        launch_cwd: descriptor.workspacePath ?? descriptor.projectPath,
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
      launches.push(request)
      const identity = seatIdentity(request.agentId, request.rigName)
      const descriptor = store.listAttempts(runId)
        .map((stored) => stored.descriptor)
        .filter((candidate) =>
          candidate.agentId === request.agentId &&
          candidate.seat.session === identity.session &&
          (candidate.workspacePath ?? candidate.projectPath) === request.cwd)
        .at(-1)
      assert.ok(descriptor, 'launch request must match a persisted Attempt')
      lastDescriptor = descriptor
      await options.onLaunch?.(request, store.getRun(runId), descriptor)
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
    workflowStore: store,
    gitWorkspace: manager,
    run,
    readMonitor: async (): Promise<Monitor> => {
      assert.ok(lastDescriptor, 'a Seat must have been launched before reading the monitor')
      const cwd = lastDescriptor.workspacePath ?? lastDescriptor.projectPath
      return {
        state: 'running',
        message: 'running',
        rigs: [{
          id: lastDescriptor.rigId,
          name: lastDescriptor.rigName,
          status: 'running',
          cwd: lastDescriptor.projectPath,
          seats: [{
            id: lastDescriptor.seat.nodeId,
            name: lastDescriptor.seat.seat,
            session: lastDescriptor.seat.session,
            status: 'running',
            runtime: lastDescriptor.runtime,
            cwd,
          }],
        }],
        tasks: [],
      }
    },
    launcher,
    now: () => new Date().toISOString(),
    pollInterval: 60_000,
  })
  t.after(() => scheduler.close())
  return { scheduler, queue, launches }
}

function pauseRun(store: WorkflowStore, runId: string) {
  const record = store.getRun(runId)
  return store.commitRun({
    runId,
    expectedRevision: record.revision,
    runtimeState: pauseWorkflowRun(record.runtimeState, { at: workflowNow, reason: 'test pause' }),
  }).record
}

function resumeRun(store: WorkflowStore, runId: string) {
  const record = store.getRun(runId)
  return store.commitRun({
    runId,
    expectedRevision: record.revision,
    runtimeState: resumeWorkflowRun(record.runtimeState, { at: workflowNow }),
  }).record
}

class CountingWorkspaceManager extends GitWorkspaceManager {
  integrations = 0

  override async integrate(
    plan: WorkspacePlan,
    workspace: AttemptWorkspace,
    commits: string[],
  ): Promise<IntegrationResult> {
    this.integrations += 1
    return super.integrate(plan, workspace, commits)
  }
}

test('real Git workflow isolates parallel writes, verifies integration, and resumes from SQLite', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository, baseline } = await createRepository(fixture.root)
  const worktrees = joinPath(fixture.root, 'worktrees')
  const manager = new GitWorkspaceManager(worktrees)
  const workflowId = installWorkflow(fixture, 'parallel-integration', [
    { id: 'left', title: 'Left', agent: 'builder', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    { id: 'right', title: 'Right', agent: 'frontend', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    { id: 'join', title: 'Join', agent: 'lead', dependsOn: ['left', 'right'], workspace: 'integrate', outputs: ['integrated-commit'] },
    { id: 'after', title: 'After', agent: 'qa', dependsOn: ['join'], workspace: 'read-only', outputs: [] },
  ])
  const record = await createRun(fixture, manager, repository, workflowId, { concurrency: 2 })
  const first = integrationHarness(t, fixture, record.id, manager)

  await first.scheduler.reconcile(record.id)
  await first.scheduler.reconcile(record.id)
  const left = latestAttempt(fixture.store, record.id, 'left')
  const right = latestAttempt(fixture.store, record.id, 'right')
  const leftStored = fixture.store.getAttempt(record.id, left.id)
  const rightStored = fixture.store.getAttempt(record.id, right.id)
  assert.ok(leftStored.workspace && rightStored.workspace)
  assert.notEqual(leftStored.descriptor.agentId, rightStored.descriptor.agentId)
  assert.notEqual(leftStored.workspace.path, rightStored.workspace.path)
  assert.notEqual(leftStored.workspace.branch, rightStored.workspace.branch)
  assert.equal(first.launches.length, 2)
  assert.deepEqual(
    first.launches.map((request) => request.cwd).sort(),
    [leftStored.workspace.path, rightStored.workspace.path].sort(),
  )

  const leftEvidence = await writeEvidence(fixture.store, record.id, 'left', left.id, {
    change: { path: 'left.txt', content: 'left\n' },
  })
  const rightEvidence = await writeEvidence(fixture.store, record.id, 'right', right.id, {
    change: { path: 'right.txt', content: 'right\n' },
  })
  assert.notEqual(leftEvidence.head, rightEvidence.head)
  await git(repository, ['merge-base', '--is-ancestor', baseline, leftEvidence.head])
  await git(repository, ['merge-base', '--is-ancestor', baseline, rightEvidence.head])
  completeQueueItem(first.queue, left.qitemId)
  completeQueueItem(first.queue, right.qitemId)
  await first.scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture.store, record.id, 'left').lifecycle.stage, 'completed')
  assert.equal(latestAttempt(fixture.store, record.id, 'right').lifecycle.stage, 'completed')
  await first.scheduler.reconcile(record.id)

  const join = latestAttempt(fixture.store, record.id, 'join')
  const joinStored = fixture.store.getAttempt(record.id, join.id)
  const integration = fixture.store.getIntegration(record.id, join.id)
  assert.ok(joinStored.workspace && integration)
  assert.equal(integration.result.ok, true)
  assert.ok(integration.result.commit)
  assert.equal(await manager.head(joinStored.workspace.path), integration.result.commit)
  assert.equal(await git(joinStored.workspace.path, ['show', 'HEAD:left.txt']), 'left')
  assert.equal(await git(joinStored.workspace.path, ['show', 'HEAD:right.txt']), 'right')
  assert.deepEqual(
    (await git(joinStored.workspace.path, ['show', '-s', '--format=%P', 'HEAD'])).split(' ').length,
    2,
  )

  await writeEvidence(fixture.store, record.id, 'join', join.id)
  completeQueueItem(first.queue, join.qitemId)
  await first.scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture.store, record.id, 'join').lifecycle.stage, 'completed')
  pauseRun(fixture.store, record.id)
  await first.scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture.store, record.id, 'join').lifecycle.stage, 'accepted')
  assert.equal(fixture.store.getRun(record.id).runtimeState.nodes.after?.attempts.length ?? 0, 0)

  const beforeClose = fixture.store.getRun(record.id)
  const joinManifest = fixture.store.getArtifactManifest(record.id, join.id)
  const joinVerification = fixture.store.getVerification(record.id, join.id)
  assert.ok(joinManifest && joinVerification)
  assert.equal(joinVerification.verification.verdict, 'accepted')
  await first.scheduler.close()
  fixture.store.close()

  const reopened = new WorkflowStore(fixture.database)
  t.after(() => reopened.close())
  const restored = reopened.getRun(record.id)
  assert.deepEqual(restored.workspacePlan, beforeClose.workspacePlan)
  assert.deepEqual(reopened.getAttempt(record.id, join.id).workspace, joinStored.workspace)
  assert.deepEqual(reopened.getArtifactManifest(record.id, join.id), joinManifest)
  assert.deepEqual(reopened.getVerification(record.id, join.id), joinVerification)
  assert.deepEqual(reopened.getIntegration(record.id, join.id), integration)
  resumeRun(reopened, record.id)

  const resumedManager = new GitWorkspaceManager(worktrees)
  const second = integrationHarness(t, fixture, record.id, resumedManager, { store: reopened })
  await second.scheduler.reconcile(record.id)
  const after = latestAttempt(reopened, record.id, 'after')
  const afterStored = reopened.getAttempt(record.id, after.id)
  assert.ok(afterStored.workspace)
  assert.equal(after.lifecycle.stage, 'submitted')
  assert.equal(second.launches.length, 1)
  assert.equal(second.launches[0].cwd, afterStored.workspace.path)
  assert.equal(reopened.getIntegration(record.id, join.id)?.result.commit, integration.result.commit)
})

test('integration conflict is blocked, persisted, and leaves a clean worktree', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository } = await createRepository(fixture.root)
  const manager = new GitWorkspaceManager(joinPath(fixture.root, 'worktrees'))
  const workflowId = installWorkflow(fixture, 'conflicting-integration', [
    { id: 'left', title: 'Left', agent: 'builder', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    { id: 'right', title: 'Right', agent: 'frontend', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    { id: 'join', title: 'Join', agent: 'lead', dependsOn: ['left', 'right'], workspace: 'integrate', outputs: ['integrated-commit'] },
    { id: 'after', title: 'After', agent: 'qa', dependsOn: ['join'], workspace: 'read-only', outputs: [] },
  ])
  const record = await createRun(fixture, manager, repository, workflowId, { concurrency: 2 })
  const { scheduler, queue, launches } = integrationHarness(t, fixture, record.id, manager)
  await scheduler.reconcile(record.id)
  await scheduler.reconcile(record.id)
  const left = latestAttempt(fixture.store, record.id, 'left')
  const right = latestAttempt(fixture.store, record.id, 'right')
  await writeEvidence(fixture.store, record.id, 'left', left.id, {
    change: { path: 'shared.txt', content: 'left\n' },
  })
  await writeEvidence(fixture.store, record.id, 'right', right.id, {
    change: { path: 'shared.txt', content: 'right\n' },
  })
  completeQueueItem(queue, left.qitemId)
  completeQueueItem(queue, right.qitemId)
  await scheduler.reconcile(record.id)
  await scheduler.reconcile(record.id)

  const join = latestAttempt(fixture.store, record.id, 'join')
  const storedJoin = fixture.store.getAttempt(record.id, join.id)
  assert.ok(storedJoin.workspace)
  assert.equal(join.lifecycle.stage, 'blocked')
  assert.deepEqual(fixture.store.getIntegration(record.id, join.id)?.result, {
    ok: false,
    conflicts: ['shared.txt'],
  })
  assert.equal(await git(storedJoin.workspace.path, ['status', '--porcelain=v1']), '')
  const mergeHead = await git(storedJoin.workspace.path, ['rev-parse', '--git-path', 'MERGE_HEAD'])
  const mergeHeadPath = isAbsolute(mergeHead) ? mergeHead : resolve(storedJoin.workspace.path, mergeHead)
  await assert.rejects(access(mergeHeadPath))
  assert.equal(fixture.store.getRun(record.id).runtimeState.nodes.after?.attempts.length ?? 0, 0)
  assert.equal(queue.rows.has(join.qitemId), false)
  assert.equal(launches.some((request) => request.agentId === 'lead'), false)

  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture.store, record.id, 'join').lifecycle.stage, 'blocked')
  assert.equal(queue.rows.has(join.qitemId), false)
})

for (const scenario of ['missing-manifest', 'wrong-commit', 'non-descendant', 'no-new-commit'] as const) {
  test(`real verification rejects ${scenario}`, async (t) => {
    const fixture = createWorkflowFixture(t)
    const { repository, baseline } = await createRepository(fixture.root)
    const manager = new GitWorkspaceManager(joinPath(fixture.root, 'worktrees'))
    const workflowId = installWorkflow(fixture, `reject-${scenario}`, [
      { id: 'change', title: 'Change', agent: 'builder', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    ])
    const record = await createRun(fixture, manager, repository, workflowId)
    const { scheduler, queue } = integrationHarness(t, fixture, record.id, manager)
    await scheduler.reconcile(record.id)
    const attempt = latestAttempt(fixture.store, record.id, 'change')
    if (scenario === 'missing-manifest') {
      await writeEvidence(fixture.store, record.id, 'change', attempt.id, {
        manifest: false,
        change: { path: 'change.txt', content: 'changed\n' },
      })
    } else if (scenario === 'wrong-commit') {
      await writeEvidence(fixture.store, record.id, 'change', attempt.id, {
        commitOverride: baseline,
        change: { path: 'change.txt', content: 'changed\n' },
      })
    } else if (scenario === 'non-descendant') {
      await writeEvidence(fixture.store, record.id, 'change', attempt.id, {
        orphan: true,
        change: { path: 'change.txt', content: 'changed\n' },
      })
    } else {
      await writeEvidence(fixture.store, record.id, 'change', attempt.id)
    }
    completeQueueItem(queue, attempt.qitemId)
    await scheduler.reconcile(record.id)
    assert.equal(latestAttempt(fixture.store, record.id, 'change').lifecycle.stage, 'completed')
    await scheduler.reconcile(record.id)
    const rejected = latestAttempt(fixture.store, record.id, 'change')
    assert.equal(rejected.lifecycle.stage, 'rejected')
    const verification = fixture.store.getVerification(record.id, attempt.id)
    assert.ok(verification)
    assert.equal(verification.verification.verdict, 'rejected')
    if (scenario === 'missing-manifest') assert.match(verification.verification.message, /manifest/)
    if (scenario === 'wrong-commit') assert.match(verification.verification.message, /提交/)
    if (scenario === 'non-descendant') assert.match(verification.verification.message, /基线/)
    if (scenario === 'no-new-commit') assert.match(verification.verification.message, /提交/)
  })
}

test('integration is durable before a failed Seat launch and recoverable without merging twice', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository } = await createRepository(fixture.root)
  const worktrees = joinPath(fixture.root, 'worktrees')
  const manager = new CountingWorkspaceManager(worktrees)
  const workflowId = installWorkflow(fixture, 'integration-recovery', [
    { id: 'left', title: 'Left', agent: 'builder', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    { id: 'right', title: 'Right', agent: 'frontend', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
    { id: 'join', title: 'Join', agent: 'lead', dependsOn: ['left', 'right'], workspace: 'integrate', outputs: ['integrated-commit'] },
  ])
  const record = await createRun(fixture, manager, repository, workflowId, { concurrency: 2 })
  const queue = queueDouble(fixture)
  let failIntegrationSeat = true
  const first = integrationHarness(t, fixture, record.id, manager, {
    queue,
    onLaunch(request) {
      if (request.agentId === 'lead' && failIntegrationSeat) {
        failIntegrationSeat = false
        throw new Error('simulated Seat launch failure')
      }
    },
  })
  await first.scheduler.reconcile(record.id)
  await first.scheduler.reconcile(record.id)
  const left = latestAttempt(fixture.store, record.id, 'left')
  const right = latestAttempt(fixture.store, record.id, 'right')
  await writeEvidence(fixture.store, record.id, 'left', left.id, {
    change: { path: 'left.txt', content: 'left\n' },
  })
  await writeEvidence(fixture.store, record.id, 'right', right.id, {
    change: { path: 'right.txt', content: 'right\n' },
  })
  completeQueueItem(queue, left.qitemId)
  completeQueueItem(queue, right.qitemId)
  await first.scheduler.reconcile(record.id)
  await first.scheduler.reconcile(record.id)

  const join = latestAttempt(fixture.store, record.id, 'join')
  const originalJoin = fixture.store.getAttempt(record.id, join.id)
  const integration = fixture.store.getIntegration(record.id, join.id)
  assert.ok(originalJoin.workspace && integration?.result.ok)
  assert.equal(join.lifecycle.stage, 'dispatching')
  assert.equal(queue.rows.has(join.qitemId), false)
  assert.equal(manager.integrations, 1)
  assert.equal(first.launches.filter((request) => request.agentId === 'lead').length, 1)
  await first.scheduler.close()
  fixture.store.close()

  const reopened = new WorkflowStore(fixture.database)
  t.after(() => reopened.close())
  const second = integrationHarness(t, fixture, record.id, manager, {
    store: reopened,
    queue,
  })
  await second.scheduler.reconcile(record.id)
  const recovered = latestAttempt(reopened, record.id, 'join')
  const recoveredStored = reopened.getAttempt(record.id, join.id)
  assert.ok(recoveredStored.workspace)
  assert.equal(recovered.lifecycle.stage, 'submitted')
  assert.deepEqual(recoveredStored.workspace, originalJoin.workspace)
  assert.equal(manager.integrations, 1)
  assert.equal(second.launches.length, 1)
  assert.equal(second.launches[0].cwd, originalJoin.workspace.path)
  assert.ok(queue.rows.has(join.qitemId))
  assert.equal(
    queue.calls.filter((args) => args[1] === 'create' && args.includes(join.qitemId)).length,
    1,
  )
  assert.deepEqual(reopened.getIntegration(record.id, join.id), integration)
})

test('a lost queue response recovers the fixed Attempt, qitem, worktree, and branch without relaunch', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository } = await createRepository(fixture.root)
  const worktrees = joinPath(fixture.root, 'worktrees')
  const manager = new GitWorkspaceManager(worktrees)
  const workflowId = installWorkflow(fixture, 'lost-response', [
    { id: 'change', title: 'Change', agent: 'builder', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
  ])
  const record = await createRun(fixture, manager, repository, workflowId)
  const queue = queueDouble(fixture)
  let loseResponse = true
  const lossyRun: RunJson = async (args, cwd) => {
    const row = await queue.run(args, cwd)
    if (loseResponse && args[0] === 'queue' && args[1] === 'create') {
      loseResponse = false
      throw new Error('response lost after create')
    }
    return row
  }
  const first = integrationHarness(t, fixture, record.id, manager, {
    queue,
    queueRun: lossyRun,
  })
  await first.scheduler.reconcile(record.id)
  const attempt = latestAttempt(fixture.store, record.id, 'change')
  const original = fixture.store.getAttempt(record.id, attempt.id)
  assert.ok(original.workspace)
  assert.equal(attempt.lifecycle.stage, 'dispatching')
  assert.ok(queue.rows.has(attempt.qitemId))
  assert.equal(first.launches.length, 1)
  assert.equal(queue.calls.filter((args) => args[1] === 'create').length, 1)
  await first.scheduler.close()
  fixture.store.close()

  const reopened = new WorkflowStore(fixture.database)
  t.after(() => reopened.close())
  const second = integrationHarness(t, fixture, record.id, manager, {
    store: reopened,
    queue,
  })
  await second.scheduler.reconcile(record.id)
  const recovered = reopened.getAttempt(record.id, attempt.id)
  assert.equal(latestAttempt(reopened, record.id, 'change').lifecycle.stage, 'submitted')
  assert.deepEqual(recovered.workspace, original.workspace)
  assert.deepEqual(recovered.descriptor, original.descriptor)
  assert.deepEqual([...queue.rows.keys()], [attempt.qitemId])
  assert.equal(queue.calls.filter((args) => args[1] === 'create').length, 1)
  assert.equal(second.launches.length, 0)
})

test('retry allocates a new Attempt, branch, worktree, and qitem while retaining the old one', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository } = await createRepository(fixture.root)
  const manager = new GitWorkspaceManager(joinPath(fixture.root, 'worktrees'))
  const workflowId = installWorkflow(fixture, 'retry-workflow', [
    { id: 'change', title: 'Change', agent: 'builder', dependsOn: [], workspace: 'isolated-write', outputs: ['change-set'] },
  ])
  const record = await createRun(fixture, manager, repository, workflowId)
  const { scheduler, queue, launches } = integrationHarness(t, fixture, record.id, manager)
  await scheduler.reconcile(record.id)
  const first = latestAttempt(fixture.store, record.id, 'change')
  const firstStored = fixture.store.getAttempt(record.id, first.id)
  queue.rows.get(first.qitemId)!.state = 'failed'
  queue.rows.get(first.qitemId)!.closureReason = 'simulated failure'
  await scheduler.reconcile(record.id)
  assert.equal(latestAttempt(fixture.store, record.id, 'change').lifecycle.stage, 'failed')

  const current = fixture.store.getRun(record.id)
  fixture.store.commitRun({
    runId: record.id,
    expectedRevision: current.revision,
    action: {
      id: 'retry-change',
      kind: 'retry',
      payload: { nodeId: 'change' },
      at: workflowNow,
    },
  })
  await scheduler.reconcile(record.id)
  const retried = latestAttempt(fixture.store, record.id, 'change')
  const retriedStored = fixture.store.getAttempt(record.id, retried.id)
  assert.ok(firstStored.workspace && retriedStored.workspace)
  assert.notEqual(retried.id, first.id)
  assert.notEqual(retried.qitemId, first.qitemId)
  assert.notEqual(retriedStored.workspace.path, firstStored.workspace.path)
  assert.notEqual(retriedStored.workspace.branch, firstStored.workspace.branch)
  assert.equal(retried.lifecycle.stage, 'submitted')
  assert.equal(fixture.store.getAttempt(record.id, first.id).descriptor.qitemId, first.qitemId)
  assert.ok(queue.rows.has(first.qitemId))
  assert.ok(queue.rows.has(retried.qitemId))
  assert.equal(queue.calls.filter((args) => args[1] === 'create').length, 2)
  assert.equal(launches.length, 2)
  assert.equal(fixture.store.listActions(record.id).find((action) => action.id === 'retry-change')?.consumedAt !== undefined, true)
})

test('Git workspace rebuilds an externally deleted checkout and preserves dirty or released state', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository, baseline } = await createRepository(fixture.root)
  const manager = new GitWorkspaceManager(joinPath(fixture.root, 'worktrees'))
  const plan = await manager.createPlan('run-git', repository, [
    { id: 'change', workspace: 'isolated-write' },
  ])
  const prepared = await manager.prepareAttempt({ plan, nodeId: 'change', attemptId: 'attempt-1' })
  assert.ok(prepared.branch)
  await rm(prepared.path, { recursive: true, force: true })

  const rebuilt = await manager.prepareAttempt({ plan, nodeId: 'change', attemptId: 'attempt-1' })
  assert.equal(rebuilt.path, prepared.path)
  assert.equal(rebuilt.branch, prepared.branch)
  assert.equal(await git(rebuilt.path, ['rev-parse', 'HEAD']), baseline)
  await access(rebuilt.path)

  await writeFile(joinPath(rebuilt.path, 'scratch.txt'), 'keep me\n')
  await assert.rejects(
    manager.releaseWorktree(plan.repositoryRoot, rebuilt.path),
    (error: unknown) => error instanceof GitWorkspaceError && error.code === 'dirty',
  )
  await access(rebuilt.path)
  await rm(joinPath(rebuilt.path, 'scratch.txt'))
  assert.deepEqual(await manager.releaseWorktree(plan.repositoryRoot, rebuilt.path), {
    removed: true,
    branchesRetained: true,
  })
  await assert.rejects(lstat(rebuilt.path))
  await git(repository, ['show-ref', '--verify', `refs/heads/${rebuilt.branch}`])
  assert.equal(await git(repository, ['cat-file', '-t', baseline]), 'commit')
})

test('a symlinked checkout is rejected as unsafe before verification', async (t) => {
  const fixture = createWorkflowFixture(t)
  const { repository } = await createRepository(fixture.root)
  const manager = new GitWorkspaceManager(joinPath(fixture.root, 'worktrees'))
  const plan = await manager.createPlan('run-symlink', repository, [
    { id: 'change', workspace: 'isolated-write' },
  ])
  const workspace = await manager.prepareAttempt({ plan, nodeId: 'change', attemptId: 'attempt-1' })
  await rm(workspace.path, { recursive: true, force: true })
  await symlink(repository, workspace.path, 'dir')

  await assert.rejects(
    manager.prepareAttempt({ plan, nodeId: 'change', attemptId: 'attempt-1' }),
    (error: unknown) => error instanceof GitWorkspaceError && error.code === 'unsafe_path',
  )
  await assert.rejects(
    manager.verifyAttempt({
      plan,
      nodeId: 'change',
      attemptId: 'attempt-1',
      workspace,
      requireCommit: true,
    }),
    (error: unknown) => error instanceof GitWorkspaceError && error.code === 'verification_failed',
  )
})
