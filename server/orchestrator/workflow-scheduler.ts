import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { WorkflowNode } from '../../shared/configuration.ts'
import type { Monitor, RunJson } from '../../shared/types.ts'
import type {
  AttemptObservation,
  NativeAttemptReceipt,
  WorkflowNodeAttempt,
  WorkflowRunRuntime,
} from '../../shared/workflow-runtime.ts'
import {
  blockWorkflowAttempt,
  canRetryWorkflowNode,
  inspectWorkflowRun,
  observeWorkflowAttempt,
  requestWorkflowApproval,
  startWorkflowAttempt,
  verifyWorkflowAttempt,
  WorkflowTransitionError,
  type AttemptVerification,
} from '../../shared/workflow-runtime.ts'
import type { RuntimeId } from '../runtime-launch-plan.ts'
import type {
  RuntimeSeatLaunchRequest,
  RuntimeSeatLaunchResult,
} from '../runtime-seat-launcher.ts'
import { seatIdentity } from '../seat-identity.ts'
import {
  ensureNativeAttempt,
  lookupNativeAttempt,
  nativeAttemptTag,
  verifyNativeAttemptSeat,
  type NativeAttemptDescriptor,
} from './native-attempt.ts'
import {
  ArtifactInfrastructureError,
  verifyArtifactAttempt,
  type ArtifactVerification,
} from './artifact-verifier.ts'
import {
  deriveAttemptWorkspace,
  GitWorkspaceError,
  type AttemptWorkspace,
  type IntegrationResult,
  type GitWorkspaceManager,
  type WorkspacePlan,
} from './git-workspace.ts'
import {
  WorkflowStoreError,
  type WorkflowRunRecord,
  type WorkflowStore,
} from './workflow-store.ts'

const activeStages = new Set(['dispatching', 'submitted', 'working', 'completed'])
const observedStages = new Set(['dispatching', 'submitted', 'working'])
const maximumCasAttempts = 5

export interface WorkflowSeatLauncher {
  launch(request: RuntimeSeatLaunchRequest): Promise<RuntimeSeatLaunchResult>
  expectedRuntimeVersion(runtime: RuntimeId): string
}

export interface WorkflowSchedulerOptions {
  workflowStore: WorkflowStore
  gitWorkspace?: GitWorkspaceManager
  run: RunJson
  readMonitor: (force?: boolean) => Promise<Monitor>
  launcher: WorkflowSeatLauncher
  now?: () => string
  pollInterval?: number
}

interface SyncResult {
  /** A recovery observation was inconclusive; do not widen this run's dispatch. */
  haltDispatch: boolean
}

const unchanged: SyncResult = { haltDispatch: false }

type DispatchResult =
  | { kind: 'receipt'; receipt: NativeAttemptReceipt }
  | { kind: 'uncertain' }
  | { kind: 'blocked' }

const uncertain: DispatchResult = { kind: 'uncertain' }
const blocked: DispatchResult = { kind: 'blocked' }

function messageOf(error: unknown) {
  const raw = error instanceof Error ? error.message : '外部操作失败'
  return raw
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|key|token)-[\w.-]+/gi, '[redacted]')
    .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 1000)
}

function lifecycleEqual(left: WorkflowNodeAttempt, right: WorkflowNodeAttempt) {
  return JSON.stringify(left.lifecycle) === JSON.stringify(right.lifecycle)
}

/**
 * Observations deliberately translate native states before they enter the
 * durable workflow state machine. An unfamiliar state never becomes a guess.
 */
function observationFor(receipt: NativeAttemptReceipt): AttemptObservation {
  switch (receipt.state) {
    case 'pending':
      return { kind: 'submitted', receipt }
    case 'in-progress':
      return { kind: 'working', receipt }
    case 'done':
      return { kind: 'completed', receipt }
    case 'blocked':
      return {
        kind: 'blocked',
        receipt,
        blocker: receipt.blocker || receipt.closure || receipt.evidence || 'OpenRig 报告执行阻塞',
      }
    case 'denied':
    case 'failed':
    case 'canceled':
    case 'cancelled':
    case 'handed-off':
      return {
        kind: 'failed',
        receipt,
        failure:
          receipt.blocker || receipt.result || receipt.closure || receipt.evidence || `OpenRig 报告 ${receipt.state}`,
      }
    default:
      throw new Error(`OpenRig 返回了无法识别的任务状态：${receipt.state}`)
  }
}

export class WorkflowScheduler {
  private readonly workflowStore: WorkflowStore
  private readonly gitWorkspace?: GitWorkspaceManager
  private readonly run: RunJson
  private readonly readMonitor: (force?: boolean) => Promise<Monitor>
  private readonly launcher: WorkflowSeatLauncher
  private readonly now: () => string
  private readonly pollInterval: number
  private readonly active = new Map<string, Promise<void>>()
  private readonly pending = new Set<string>()
  private timer?: ReturnType<typeof setInterval>
  private scanning?: Promise<void>
  private draining?: Promise<void>
  private pendingAll = false
  private started = false
  private closing = false
  private closed = false

  constructor(options: WorkflowSchedulerOptions) {
    this.workflowStore = options.workflowStore
    this.gitWorkspace = options.gitWorkspace
    this.run = options.run
    this.readMonitor = options.readMonitor
    this.launcher = options.launcher
    this.now = options.now ?? (() => new Date().toISOString())
    this.pollInterval = options.pollInterval ?? 4500
    if (!Number.isSafeInteger(this.pollInterval) || this.pollInterval < 25)
      throw new Error('工作流调度轮询间隔无效')
  }

  start() {
    if (this.closing || this.started) return
    this.started = true
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined)
    }, this.pollInterval)
    this.timer.unref()
    void this.drain().catch(() => undefined)
  }

  /**
   * Queue a reconciliation. Before start() this is intentionally only a flag:
   * API tests and callers constructing an app cannot cause real OpenRig I/O.
   */
  wake(runId?: string) {
    if (this.closing) return
    if (runId === undefined) this.pendingAll = true
    else this.pending.add(runId)
    if (!this.started) return
    queueMicrotask(() => {
      void this.drain().catch(() => undefined)
    })
  }

  busy(projectId?: string) {
    if (this.pendingAll || this.scanning || this.draining) return true
    if (projectId === undefined) return this.active.size > 0 || this.pending.size > 0
    const ids = new Set([...this.active.keys(), ...this.pending])
    for (const id of ids) {
      try {
        if (this.workflowStore.getRun(id).projectId === projectId) return true
      } catch {
        // A deleted or already removed run cannot make this project busy.
      }
    }
    return false
  }

  tick(): Promise<void> {
    if (this.scanning) return this.scanning
    if (this.closing) return Promise.resolve()
    const operation = (async () => {
      const active = this.workflowStore.listActiveRuns()
      await Promise.allSettled(active.map((record) => this.reconcile(record.id)))
    })().finally(() => {
      if (this.scanning === operation) this.scanning = undefined
    })
    this.scanning = operation
    return operation
  }

  /** Merge concurrent callers so one Run has only one external reconciliation. */
  reconcile(runId: string): Promise<void> {
    if (this.closing) return Promise.reject(new Error('工作流调度器已关闭'))
    const current = this.active.get(runId)
    if (current) return current
    const operation = this.reconcileRun(runId).finally(() => {
      if (this.active.get(runId) === operation) this.active.delete(runId)
    })
    this.active.set(runId, operation)
    return operation
  }

  async close() {
    if (this.closed) return
    this.closing = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await Promise.allSettled([
      ...this.active.values(),
      ...(this.scanning ? [this.scanning] : []),
      ...(this.draining ? [this.draining] : []),
    ])
    this.pending.clear()
    this.closed = true
  }

  private drain() {
    if (this.draining) return this.draining
    const operation = (async () => {
      while (this.started && !this.closing) {
        if (this.pendingAll) {
          this.pendingAll = false
          await this.tick()
        }
        const ids = [...this.pending]
        if (!ids.length) break
        this.pending.clear()
        await Promise.allSettled(ids.map((id) => this.reconcile(id)))
      }
    })().finally(() => {
      if (this.draining === operation) this.draining = undefined
    })
    this.draining = operation
    return operation
  }

  private async reconcileRun(runId: string) {
    let record = this.workflowStore.getRun(runId)
    const initial = inspectWorkflowRun(record.runtimeState)
    if (initial.status === 'cancelled' && initial.inFlight === 0) return
    if (initial.status === 'completed' && initial.inFlight === 0) return

    let haltDispatch = false
    const attemptIds = Object.values(record.runtimeState.nodes)
      .flatMap((node) => node.attempts)
      .filter((attempt) => activeStages.has(attempt.lifecycle.stage))
      .map((attempt) => attempt.id)

    for (const attemptId of attemptIds) {
      record = this.workflowStore.getRun(runId)
      const attempt = this.attemptIn(record.runtimeState, attemptId)
      if (!attempt || !activeStages.has(attempt.lifecycle.stage)) continue
      const synced = await (attempt.lifecycle.stage === 'completed'
        ? this.reconcileCompletedAttempt(record, attempt)
        : this.syncAttempt(record, attempt)
      ).catch(async (error: unknown) => {
        await this.setAttemptRecovery(runId, attemptId, messageOf(error)).catch(() => undefined)
        return { haltDispatch: true }
      })
      haltDispatch ||= synced.haltDispatch
    }

    if (haltDispatch) return
    record = this.workflowStore.getRun(runId)
    if (record.runtimeState.pause || record.runtimeState.cancellation) return

    await this.requestApproval(record)
    record = this.workflowStore.getRun(runId)
    if (record.runtimeState.pause || record.runtimeState.cancellation) return
    await this.dispatchOne(record)
  }

  private attemptIn(runtime: WorkflowRunRuntime, attemptId: string) {
    for (const node of Object.values(runtime.nodes)) {
      const attempt = node.attempts.find((item) => item.id === attemptId)
      if (attempt) return attempt
    }
    return undefined
  }

  private async syncAttempt(record: WorkflowRunRecord, attempt: WorkflowNodeAttempt): Promise<SyncResult> {
    if (!activeStages.has(attempt.lifecycle.stage) || attempt.lifecycle.stage === 'completed') return unchanged
    const stored = this.workflowStore.getAttempt(record.id, attempt.id)
    const descriptor = stored.descriptor
    if (attempt.lifecycle.stage === 'dispatching')
      return this.syncDispatching(record.id, descriptor)
    const observed = await this.syncWorking(descriptor, attempt.lifecycle.stage)
    if (!observed) return { haltDispatch: true }
    await this.applyObservation(record.id, attempt.id, observed)
    return unchanged
  }

  private async syncWorking(
    descriptor: NativeAttemptDescriptor,
    stage: WorkflowNodeAttempt['lifecycle']['stage'],
  ): Promise<AttemptObservation | undefined> {
    let receipt: NativeAttemptReceipt | undefined
    try {
      receipt = await lookupNativeAttempt(this.run, descriptor)
    } catch (error) {
      await this.setAttemptRecovery(descriptor.runId, descriptor.attemptId, messageOf(error))
      return undefined
    }
    if (!receipt) {
      await this.setAttemptRecovery(
        descriptor.runId,
        descriptor.attemptId,
        stage === 'submitted'
          ? '已提交的 OpenRig 队列任务不存在，不能自动重建'
          : 'OpenRig 队列任务在执行期间消失，不能自动重建',
      )
      return undefined
    }
    try {
      return observationFor(receipt)
    } catch (error) {
      await this.setAttemptRecovery(descriptor.runId, descriptor.attemptId, messageOf(error))
      return undefined
    }
  }

  private async syncDispatching(runId: string, descriptor: NativeAttemptDescriptor): Promise<SyncResult> {
    const dispatched = await this.dispatchDescriptor(runId, descriptor)
    if (dispatched.kind !== 'receipt') return { haltDispatch: dispatched.kind === 'uncertain' }
    let observed: AttemptObservation
    try {
      observed = observationFor(dispatched.receipt)
    } catch (error) {
      await this.setAttemptRecovery(runId, descriptor.attemptId, messageOf(error))
      return { haltDispatch: true }
    }
    await this.applyObservation(runId, descriptor.attemptId, observed)
    return unchanged
  }

  /** Launch the immutable Seat, verify identity, then reconcile the fixed queue ID. */
  private async dispatchDescriptor(runId: string, descriptor: NativeAttemptDescriptor): Promise<DispatchResult> {
    let existing: NativeAttemptReceipt | undefined
    try {
      existing = await lookupNativeAttempt(this.run, descriptor)
    } catch (error) {
      // lookupNativeAttempt already distinguishes absence from failure. Anything
      // thrown here is inconclusive and must never authorize queue creation.
      await this.setAttemptRecovery(runId, descriptor.attemptId, messageOf(error))
      return uncertain
    }
    if (existing) {
      const current = this.workflowStore.getRun(runId)
      const attempt = this.attemptIn(current.runtimeState, descriptor.attemptId)
      if (attempt?.lifecycle.stage === 'dispatching' && current.workspacePlan) {
        // The queue item is already authoritative. Repair only the checkout
        // frozen for this attempt; never create another qitem or relaunch.
        await this.prepareWorkspace(runId, current.workspacePlan, attempt.nodeId, attempt.id)
      }
      return { kind: 'receipt', receipt: existing }
    }

    const current = this.workflowStore.getRun(runId)
    const attempt = this.attemptIn(current.runtimeState, descriptor.attemptId)
    if (!attempt || attempt.lifecycle.stage !== 'dispatching') return blocked
    if (current.runtimeState.pause || current.runtimeState.cancellation) return blocked
    const definition = current.runtimeState.workflow.nodes.find((node) => node.id === descriptor.nodeId)
    if (!definition) throw new Error(`运行快照缺少工作流节点：${descriptor.nodeId}`)
    if (definition.workspace === 'integrate' && !current.workspacePlan)
      return this.blockAttempt(current, descriptor.attemptId, '旧版运行缺少冻结工作区，不能执行自动集成')
    if (current.workspacePlan) {
      if (!this.gitWorkspace) throw new Error('此运行需要 Git 工作区管理器')
      const workspace = await this.prepareWorkspace(
        runId,
        current.workspacePlan,
        descriptor.nodeId,
        descriptor.attemptId,
      )
      if (definition.workspace === 'integrate') {
        const stopped = await this.integrateDependencies(
          current,
          definition,
          descriptor.attemptId,
          current.workspacePlan,
          workspace,
        )
        if (stopped) return stopped
      }
    }

    const agent = current.snapshot.agents.find((item) => item.definition.id === descriptor.agentId)
    if (!agent) throw new Error(`运行快照缺少 Agent：${descriptor.agentId}`)
    const runtime = agent.definition.runtime.id
    if (runtime !== 'codex' && runtime !== 'claude-code' && runtime !== 'pi')
      throw new Error(`不支持的 Agent 运行时：${runtime}`)
    await this.launcher.launch({
      rigId: current.rigId,
      rigName: current.rigName,
      agentId: descriptor.agentId,
      ...(descriptor.openRigAgentId === undefined ? {} : { openRigAgentId: descriptor.openRigAgentId }),
      runtime: runtime as RuntimeId,
      cwd: descriptor.workspacePath ?? current.projectPath,
      ...(agent.definition.runtime.profile === undefined ? {} : { profile: agent.definition.runtime.profile }),
      providerId: attempt.model.providerId,
      providerRevision: attempt.model.providerRevision,
      credentialRevision: attempt.model.credentialRevision,
      model: attempt.model.model,
      ...(attempt.model.reasoningEffort === undefined ? {} : { reasoningEffort: attempt.model.reasoningEffort }),
      attempt: attempt.ordinal,
      generation: Math.max(0, attempt.ordinal - 1),
      expectedRuntimeVersion: this.launcher.expectedRuntimeVersion(runtime as RuntimeId),
    })

    await verifyNativeAttemptSeat(this.run, this.readMonitor, descriptor)
    const result = await ensureNativeAttempt(this.run, descriptor, () => {
      const latest = this.workflowStore.getRun(runId)
      return !this.closing && !latest.runtimeState.pause && !latest.runtimeState.cancellation
    })
    return { kind: 'receipt', receipt: result.receipt }
  }

  /** Recreate only the checkout already frozen for this attempt, and prove its identity. */
  private async prepareWorkspace(
    runId: string,
    plan: WorkspacePlan,
    nodeId: string,
    attemptId: string,
  ): Promise<AttemptWorkspace> {
    if (!this.gitWorkspace) throw new Error('此运行需要 Git 工作区管理器')
    const stored = this.workflowStore.getAttempt(runId, attemptId)
    if (!stored.workspace) throw new Error('阶段 7 尝试缺少持久化工作区')
    const prepared = await this.gitWorkspace.prepareAttempt({ plan, nodeId, attemptId })
    if (
      prepared.path !== stored.workspace.path ||
      prepared.branch !== stored.workspace.branch ||
      prepared.baseCommit !== stored.workspace.baseCommit
    ) throw new GitWorkspaceError('重建后的工作区与尝试记录不一致', 'git_failed')
    return prepared
  }

  private async blockAttempt(
    initial: WorkflowRunRecord,
    attemptId: string,
    blocker: string,
    options: { integration?: { result: IntegrationResult; at: string }; conflicts?: string[] } = {},
  ): Promise<DispatchResult> {
    let record = initial
    const at = options.integration?.at ?? this.now()
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const attempt = this.attemptIn(record.runtimeState, attemptId)
      if (!attempt) return blocked
      if (attempt.lifecycle.stage !== 'dispatching') return blocked
      let runtime: WorkflowRunRuntime
      try {
        runtime = blockWorkflowAttempt(record.runtimeState, attempt.nodeId, attemptId, {
          at,
          blocker: blocker.slice(0, 4096),
          ...(options.conflicts === undefined ? {} : { conflicts: options.conflicts }),
        })
      } catch (error) {
        if (error instanceof WorkflowTransitionError && error.code === 'invalid-transition') return blocked
        throw error
      }
      try {
        this.workflowStore.commitRun({
          runId: record.id,
          expectedRevision: record.revision,
          runtimeState: runtime,
          recoveryError: null,
          attemptRecovery: { attemptId },
          ...(options.integration
            ? { integration: { attemptId, result: options.integration.result, at } }
            : {}),
        })
        return blocked
      } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== 'revision_conflict') throw error
        record = this.workflowStore.getRun(record.id)
      }
    }
    throw new Error('控制器阻塞状态写入发生并发冲突')
  }

  /** Integration is durable before launch, so a crash can never silently merge twice. */
  private async persistIntegration(runId: string, attemptId: string, result: IntegrationResult, at: string) {
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const existing = this.workflowStore.getIntegration(runId, attemptId)
      if (existing) {
        if (
          existing.result.ok === result.ok &&
          existing.result.commit === result.commit &&
          JSON.stringify(existing.result.conflicts) === JSON.stringify(result.conflicts)
        ) return
        throw new Error('同一集成尝试产生了不可变的不同结果')
      }
      const current = this.workflowStore.getRun(runId)
      try {
        this.workflowStore.commitRun({
          runId,
          expectedRevision: current.revision,
          integration: { attemptId, result, at },
          recoveryError: null,
          attemptRecovery: { attemptId },
        })
        return
      } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== 'revision_conflict') throw error
      }
    }
    throw new Error('集成交付记录写入发生并发冲突')
  }

  private async integrateDependencies(
    initial: WorkflowRunRecord,
    definition: WorkflowNode,
    attemptId: string,
    plan: WorkspacePlan,
    workspace: AttemptWorkspace,
  ): Promise<DispatchResult | undefined> {
    if (!this.gitWorkspace) throw new Error('此运行需要 Git 工作区管理器')
    const attempt = this.attemptIn(initial.runtimeState, attemptId)
    if (!attempt) throw new Error('集成节点缺少当前尝试')
    const existing = this.workflowStore.getIntegration(initial.id, attempt.id)
    if (existing) {
      if (existing.result.ok) return undefined
      return this.blockAttempt(
        initial,
        attempt.id,
        `自动集成此前已冲突：${existing.result.conflicts.join('、') || '未报告冲突路径'}`,
        { conflicts: existing.result.conflicts },
      )
    }

    const view = inspectWorkflowRun(initial.runtimeState)
    const commits: string[] = []
    for (const dependencyId of definition.dependsOn) {
      const dependency = view.nodes.find((node) => node.nodeId === dependencyId)
      const accepted = initial.runtimeState.nodes[dependencyId]?.attempts
        .findLast((candidate) => candidate.lifecycle.stage === 'accepted')
      if (dependency?.status !== 'passed' || !accepted) {
        return this.blockAttempt(
          initial,
          attempt.id,
          `集成前置条件未满足：${dependencyId} 尚无已验收尝试`,
        )
      }
      const manifest = this.workflowStore.getArtifactManifest(initial.id, accepted.id)
      if (!manifest) {
        return this.blockAttempt(
          initial,
          attempt.id,
          `集成前置条件未满足：${dependencyId} 缺少已验收产物 manifest`,
        )
      }
      commits.push(manifest.manifest.commit)
    }

    let result: IntegrationResult
    try {
      result = await this.gitWorkspace.integrate(plan, workspace, [...new Set(commits)])
    } catch (error) {
      if (!(error instanceof GitWorkspaceError) || error.code !== 'invalid_commit') throw error
      return this.blockAttempt(initial, attempt.id, `集成前置提交无效：${messageOf(error)}`)
    }
    const at = this.now()
    if (!result.ok) {
      const conflicts = result.conflicts.length ? result.conflicts.join('、') : '未报告冲突路径'
      return this.blockAttempt(initial, attempt.id, `自动集成发生冲突：${conflicts}`, {
        integration: { result, at },
        conflicts: result.conflicts,
      })
    }
    await this.persistIntegration(initial.id, attempt.id, result, at)
    return undefined
  }

  private async applyObservation(runId: string, attemptId: string, observation: AttemptObservation) {
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const current = this.workflowStore.getRun(runId)
      const before = this.attemptIn(current.runtimeState, attemptId)
      if (!before || !observedStages.has(before.lifecycle.stage)) return
      let runtime: WorkflowRunRuntime
      try {
        runtime = observeWorkflowAttempt(current.runtimeState, before.nodeId, attemptId, observation, this.now())
      } catch (error) {
        if (error instanceof WorkflowTransitionError && error.code === 'invalid-transition') return
        throw error
      }
      const after = this.attemptIn(runtime, attemptId)
      if (!after || lifecycleEqual(before, after)) return
      try {
        this.workflowStore.commitRun({
          runId,
          expectedRevision: current.revision,
          runtimeState: runtime,
          recoveryError: null,
          attemptRecovery: { attemptId },
        })
        return
      } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== 'revision_conflict') throw error
      }
    }
  }

  private async setAttemptRecovery(runId: string, attemptId: string, error: string) {
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      let stored
      try {
        stored = this.workflowStore.getAttempt(runId, attemptId)
      } catch (failure) {
        if (failure instanceof WorkflowStoreError && failure.code === 'attempt_not_found') return
        throw failure
      }
      if ((stored.recoveryError ?? '') === error) return
      const current = this.workflowStore.getRun(runId)
      const attempt = this.attemptIn(current.runtimeState, attemptId)
      if (!attempt || !activeStages.has(attempt.lifecycle.stage)) return
      try {
        this.workflowStore.commitRun({
          runId,
          expectedRevision: current.revision,
          attemptRecovery: { attemptId, error },
        })
        return
      } catch (failure) {
        if (!(failure instanceof WorkflowStoreError) || failure.code !== 'revision_conflict') throw failure
      }
    }
  }

  /** A native completion is only a claim until committed artifacts and Git history prove it. */
  private async reconcileCompletedAttempt(
    initial: WorkflowRunRecord,
    initialAttempt: WorkflowNodeAttempt,
  ): Promise<SyncResult> {
    if (initialAttempt.lifecycle.stage !== 'completed') return unchanged
    const node = initial.runtimeState.workflow.nodes.find((candidate) => candidate.id === initialAttempt.nodeId)
    if (!node) throw new Error(`运行快照缺少工作流节点：${initialAttempt.nodeId}`)
    if (!initial.workspacePlan)
      throw new Error('旧版运行缺少冻结工作区，不能验证已完成的尝试')
    if (!this.gitWorkspace) throw new Error('此运行需要 Git 工作区管理器')

    const storedAttempt = this.workflowStore.getAttempt(initial.id, initialAttempt.id)
    if (!storedAttempt.workspace) throw new Error('阶段 7 尝试缺少持久化工作区')
    const workspace = storedAttempt.workspace
    const checkedAt = this.now()
    const controlledManifestPath = resolve(
      workspace.path,
      '.openrigweb', 'runs', initial.id, node.id, initialAttempt.id, 'manifest.json',
    )
    const storedVerification = this.workflowStore.getVerification(initial.id, initialAttempt.id)
    let result: ArtifactVerification

    if (storedVerification) {
      const storedManifest = this.workflowStore.getArtifactManifest(initial.id, initialAttempt.id)
      const invalid = (message: string): never => {
        throw new WorkflowStoreError(message, 'invalid_stored_data')
      }
      if ((storedVerification.manifestDigest === undefined) !== (storedManifest === undefined))
        invalid('持久化验收摘要与产物 manifest 不成对')
      if (storedVerification.manifestDigest !== undefined && storedManifest === undefined)
        invalid('持久化验收摘要缺少对应的产物 manifest')
      if (storedVerification.manifestDigest === undefined && storedManifest !== undefined)
        invalid('持久化产物 manifest 缺少对应的验收摘要')
      if (storedVerification.verification.verdict === 'accepted' && !storedManifest)
        invalid('已通过的持久化验收缺少产物 manifest')
      if (storedManifest) {
        if (storedVerification.manifestDigest !== storedManifest.digest)
          invalid('持久化验收摘要与产物 manifest 摘要不一致')
        if (storedManifest.path !== controlledManifestPath)
          invalid('持久化产物 manifest 路径不在本次尝试的受控位置')
        if (storedManifest.head !== storedManifest.manifest.commit)
          invalid('持久化产物 manifest 提交索引不一致')
        if (
          storedManifest.manifest.runId !== initial.id ||
          storedManifest.manifest.nodeId !== node.id ||
          storedManifest.manifest.attemptId !== initialAttempt.id
        ) invalid('持久化产物 manifest 不属于当前运行尝试')
        if (
          storedVerification.commands.map((command) => command.name).join('\0') !==
          storedManifest.manifest.commands.join('\0')
        ) invalid('持久化验收命令序列与产物 manifest 不一致')
        if (
          storedVerification.verification.verdict === 'accepted' &&
          node.workspace === 'isolated-write' &&
          storedManifest.manifest.commit === initial.workspacePlan.baseCommit
        ) invalid('持久化写入节点验收没有对应的新提交')
      }
      result = {
        verification: storedVerification.verification,
        ...(storedManifest
          ? { manifest: storedManifest.manifest, manifestDigest: storedManifest.digest }
          : {}),
        manifestPath: storedManifest?.path ?? controlledManifestPath,
        commands: storedVerification.commands,
      }
    } else {
      try {
        const verifiedGit = await this.gitWorkspace.verifyAttempt({
          plan: initial.workspacePlan,
          nodeId: node.id,
          attemptId: initialAttempt.id,
          workspace,
          requireCommit: node.workspace === 'isolated-write',
        })
        result = await verifyArtifactAttempt({
          plan: initial.workspacePlan,
          workspace: verifiedGit.workspace,
          node,
          runId: initial.id,
          attemptId: initialAttempt.id,
          head: verifiedGit.head,
          now: checkedAt,
        })
      } catch (error) {
        if (!(error instanceof GitWorkspaceError) || error.code !== 'verification_failed') throw error
        result = {
          verification: {
            verdict: 'rejected',
            checkedAt,
            checks: [],
            message: messageOf(error),
          },
          manifestPath: controlledManifestPath,
          commands: [],
        }
      }
    }

    let record = initial
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const attempt = this.attemptIn(record.runtimeState, initialAttempt.id)
      if (!attempt || attempt.lifecycle.stage !== 'completed') return unchanged
      const runtime = verifyWorkflowAttempt(record.runtimeState, attempt.nodeId, attempt.id, result.verification)
      try {
        this.workflowStore.commitRun({
          runId: record.id,
          expectedRevision: record.revision,
          runtimeState: runtime,
          verification: { attemptId: attempt.id, result },
          attemptRecovery: { attemptId: attempt.id },
          recoveryError: null,
        })
        return unchanged
      } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== 'revision_conflict') throw error
        record = this.workflowStore.getRun(record.id)
      }
    }
    throw new Error('自动验收结论写入发生并发冲突')
  }

  /** Persist a durable approval request once, then let the human action decide it. */
  private async requestApproval(initial: WorkflowRunRecord) {
    let record = initial
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const view = inspectWorkflowRun(record.runtimeState)
      const node = view.nodes.find((candidate) => {
        if (candidate.status !== 'awaiting-approval') return false
        const approvals = record.runtimeState.nodes[candidate.nodeId]?.approvals ?? []
        return approvals.at(-1)?.state !== 'pending'
      })
      if (!node) return
      const approvals = record.runtimeState.nodes[node.nodeId].approvals
      const requestId = `${record.id}:${node.nodeId}:${approvals.length}`
      const runtime = requestWorkflowApproval(record.runtimeState, node.nodeId, {
        id: requestId,
        at: this.now(),
      })
      try {
        this.workflowStore.commitRun({
          runId: record.id,
          expectedRevision: record.revision,
          runtimeState: runtime,
          recoveryError: null,
          action: {
            kind: 'request-approval',
            payload: { nodeId: node.nodeId, requestId },
            at: this.now(),
          },
        })
        return
      } catch (error) {
        if (!(error instanceof WorkflowStoreError) || error.code !== 'revision_conflict') throw error
        record = this.workflowStore.getRun(record.id)
      }
    }
  }

  /** At most one new Attempt can be persisted by a call to reconcile(). */
  private async dispatchOne(initial: WorkflowRunRecord) {
    let record = initial
    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const view = inspectWorkflowRun(record.runtimeState)
      if (record.runtimeState.pause || record.runtimeState.cancellation) return
      if (view.inFlight >= record.runtimeState.concurrency) return
      const actions = this.workflowStore.listActions(record.id)
      const pendingRetries = new Map<string, typeof actions>()
      for (const action of actions) {
        if (action.kind !== 'retry' || action.consumedAt || !action.payload ||
            typeof action.payload !== 'object' || Array.isArray(action.payload)) continue
        const nodeId = (action.payload as Record<string, unknown>).nodeId
        if (typeof nodeId !== 'string') continue
        pendingRetries.set(nodeId, [...(pendingRetries.get(nodeId) ?? []), action])
      }
      // An explicit retry is user intent. Consume it before ordinary DAG work
      // so an unrelated ready node cannot starve a retry forever.
      const definitions = [
        ...record.runtimeState.workflow.nodes.filter((definition) => pendingRetries.has(definition.id)),
        ...record.runtimeState.workflow.nodes.filter((definition) => !pendingRetries.has(definition.id)),
      ]
      for (const definition of definitions) {
        const state = view.nodes.find((candidate) => candidate.nodeId === definition.id)
        if (!state) continue
        const retries = pendingRetries.get(definition.id) ?? []
        if (!retries.length && !view.dispatchable.includes(definition.id)) continue

        const agent = record.snapshot.agents.find((item) => item.definition.id === definition.agent)
        const binding = record.bindings.find((item) => item.nodeId === definition.id)
        if (!agent || !binding) throw new Error(`运行快照缺少节点绑定：${definition.id}`)
        const maxAttempts = agent.definition.limits?.maxAttempts ?? 3
        let retryActionId: string | undefined
        let supersededRetryActionIds: string[] | undefined
        if (retries.length) {
          if (!canRetryWorkflowNode(record.runtimeState, definition.id, maxAttempts)) continue
          retryActionId = retries.at(-1)!.id
          supersededRetryActionIds = retries.slice(0, -1).map((action) => action.id)
        }

        const at = this.now()
        const attemptId = `attempt-${randomUUID()}`
        const qitemId = `qitem-${randomUUID()}`
        const workspace = record.workspacePlan
          ? deriveAttemptWorkspace(record.workspacePlan, definition.id, attemptId)
          : undefined
        const identity = seatIdentity(definition.agent, record.rigName)
        const seat = { rigId: record.rigId, ...identity }
        const runtime = startWorkflowAttempt(record.runtimeState, definition.id, {
          attemptId,
          qitemId,
          agentId: definition.agent,
          model: binding.model,
          at,
          seat,
          ...(retryActionId === undefined ? {} : { retry: true }),
        })
        const attempt = this.attemptIn(runtime, attemptId)!
        const descriptorFields: Omit<NativeAttemptDescriptor, 'tag'> = {
          projectId: record.projectId,
          projectPath: record.projectPath,
          rigId: record.rigId,
          rigName: record.rigName,
          runId: record.id,
          nodeId: definition.id,
          attemptId,
          agentId: definition.agent,
          ...(agent.definition.runtime.openRigAgentId === undefined
            ? {}
            : { openRigAgentId: agent.definition.runtime.openRigAgentId }),
          requestDigest: binding.requestDigest,
          runtime: record.runtime,
          qitemId,
          destinationSession: seat.session,
          body: binding.promptBody,
          summary: `工作流节点 ${definition.id} · 第 ${attempt.ordinal} 次尝试`,
          seat,
          ...(workspace === undefined ? {} : { workspacePath: workspace.path }),
        }
        const descriptorWithEmptyTag = { ...descriptorFields, tag: '' } as NativeAttemptDescriptor
        const descriptor: NativeAttemptDescriptor = {
          ...descriptorFields,
          tag: nativeAttemptTag(descriptorWithEmptyTag),
        }
        try {
          this.workflowStore.beginAttempt({
            runId: record.id,
            expectedRevision: record.revision,
            runtimeState: runtime,
            descriptor,
            ...(workspace === undefined ? {} : { workspace }),
            ...(retryActionId === undefined ? {} : { retryActionId }),
            ...(supersededRetryActionIds?.length ? { supersededRetryActionIds } : {}),
            at,
          })
        } catch (error) {
          if (error instanceof WorkflowStoreError && error.code === 'revision_conflict') {
            record = this.workflowStore.getRun(record.id)
            continue
          }
          throw error
        }

        try {
          const dispatched = await this.dispatchDescriptor(record.id, descriptor)
          if (dispatched.kind === 'receipt') {
            await this.applyObservation(record.id, attemptId, observationFor(dispatched.receipt))
          }
        } catch (error) {
          await this.setAttemptRecovery(record.id, attemptId, messageOf(error))
        }
        return
      }
      // No candidate means the persisted state has no work that can be begun now.
      return
    }
  }
}
