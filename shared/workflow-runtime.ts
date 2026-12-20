import type { NodeCondition, WorkflowDefinition } from './configuration.ts'
import type { AgentModelBinding } from './providers.ts'

/**
 * A Seat is resolved from the immutable Agent identity, never from a prompt or
 * task body. OpenRigWeb persists this resolution with the attempt so recovery
 * cannot silently move a retry to a different Agent.
 */
export interface WorkflowSeatSnapshot {
  rigId: string
  nodeId: string
  seat: string
  session: string
}

/** The normalized part of an OpenRig queue receipt that affects scheduling. */
export interface NativeAttemptReceipt {
  id: string
  destination: string
  state: string
  claimedAt?: string
  result?: string
  closure?: string
  evidence?: string
  blocker?: string
}

/** A controller verdict is separate from the Agent's own completion report. */
export type AttemptVerification =
  | { verdict: 'accepted'; checkedAt: string; checks: string[]; message: string }
  | { verdict: 'rejected'; checkedAt: string; checks: string[]; message: string }

/**
 * Native execution and controller acceptance have deliberately different
 * terminal states. A native `done` receipt moves to `completed`; only the
 * controller can produce `accepted` or `rejected`.
 */
export type AttemptLifecycle =
  | { stage: 'dispatching' }
  | { stage: 'submitted'; receipt: NativeAttemptReceipt }
  | { stage: 'working'; receipt: NativeAttemptReceipt }
  | { stage: 'completed'; receipt: NativeAttemptReceipt }
  | {
      stage: 'accepted'
      receipt: NativeAttemptReceipt
      verification: Extract<AttemptVerification, { verdict: 'accepted' }>
    }
  | {
      stage: 'rejected'
      receipt: NativeAttemptReceipt
      verification: Extract<AttemptVerification, { verdict: 'rejected' }>
    }
  | { stage: 'failed'; receipt?: NativeAttemptReceipt; failure: string }
  | { stage: 'blocked'; source?: 'native'; receipt: NativeAttemptReceipt; blocker: string }
  | { stage: 'blocked'; source: 'controller'; blocker: string; conflicts?: string[] }
  | { stage: 'cancelled'; reason: string; receipt?: NativeAttemptReceipt }

export interface WorkflowNodeAttempt {
  id: string
  qitemId: string
  nodeId: string
  agentId: string
  ordinal: number
  createdAt: string
  updatedAt: string
  model: AgentModelBinding
  seat?: WorkflowSeatSnapshot
  lifecycle: AttemptLifecycle
}

export interface WorkflowApproval {
  id: string
  state: 'pending' | 'approved' | 'rejected'
  requestedAt: string
  decidedAt?: string
  note?: string
}

/** Only durable orchestration facts live here. Node status and waiting sets are derived. */
export interface WorkflowNodeRuntime {
  nodeId: string
  attempts: WorkflowNodeAttempt[]
  approvals: WorkflowApproval[]
}

export interface WorkflowCancellation {
  at: string
  reason: string
}

export interface WorkflowPause {
  at: string
  reason?: string
}

export interface WorkflowRunRuntime {
  version: 3
  runId: string
  workflow: WorkflowDefinition
  concurrency: number
  nodes: Record<string, WorkflowNodeRuntime>
  pause?: WorkflowPause
  cancellation?: WorkflowCancellation
}

export type WorkflowNodeStatus =
  | 'pending'
  | 'awaiting-approval'
  | 'ready'
  | 'running'
  | 'passed'
  | 'failed'
  | 'rejected'
  | 'blocked'
  | 'skipped'

export interface WorkflowNodeState {
  nodeId: string
  status: WorkflowNodeStatus
  waitingFor: string[]
  activeAttemptId?: string
  latestAttemptId?: string
  reason?: string
}

export type WorkflowRunStatus =
  | 'ready'
  | 'running'
  | 'paused'
  | 'awaiting-approval'
  | 'blocked'
  | 'failed'
  | 'completed'
  | 'cancelled'

export interface WorkflowRunView {
  status: WorkflowRunStatus
  nodes: WorkflowNodeState[]
  dispatchable: string[]
  inFlight: number
}

export interface StartAttemptInput {
  attemptId: string
  qitemId: string
  agentId: string
  model: AgentModelBinding
  at: string
  seat?: WorkflowSeatSnapshot
  /** Required to replace a failed, rejected, blocked or cancelled prior attempt. */
  retry?: boolean
}

export type AttemptObservation =
  | { kind: 'submitted' | 'working' | 'completed'; receipt: NativeAttemptReceipt }
  | { kind: 'failed'; receipt?: NativeAttemptReceipt; failure: string }
  | { kind: 'blocked'; receipt: NativeAttemptReceipt; blocker: string }
  | { kind: 'cancelled'; reason: string; receipt?: NativeAttemptReceipt }

export class WorkflowTransitionError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'unknown-node'
      | 'unknown-attempt'
      | 'duplicate-attempt'
      | 'duplicate-qitem'
      | 'not-ready'
      | 'not-dispatchable'
      | 'invalid-transition'
      | 'invalid-approval',
  ) {
    super(message)
    this.name = 'WorkflowTransitionError'
  }
}

const terminal = (status: WorkflowNodeStatus) => status === 'passed' || status === 'skipped'
const settled = (status: WorkflowNodeStatus) =>
  terminal(status) || status === 'failed' || status === 'rejected'

const activeStage = (attempt: WorkflowNodeAttempt) =>
  ['dispatching', 'submitted', 'working', 'completed'].includes(attempt.lifecycle.stage)

/** Native observations are monotonic. Replays may repeat a state, never rewind it. */
const nativeTransitions: Readonly<
  Record<AttemptLifecycle['stage'], ReadonlySet<AttemptObservation['kind']>>
> = {
  dispatching: new Set(['submitted', 'working', 'completed', 'failed', 'blocked', 'cancelled']),
  submitted: new Set(['submitted', 'working', 'completed', 'failed', 'blocked', 'cancelled']),
  working: new Set(['working', 'completed', 'failed', 'blocked', 'cancelled']),
  completed: new Set(['completed']),
  accepted: new Set(),
  rejected: new Set(),
  failed: new Set(['failed']),
  blocked: new Set(['blocked']),
  cancelled: new Set(['cancelled']),
}

function assertNativeTransition(attempt: WorkflowNodeAttempt, observation: AttemptObservation) {
  if (!nativeTransitions[attempt.lifecycle.stage].has(observation.kind))
    throw new WorkflowTransitionError(
      `尝试 ${attempt.id} 不能从 ${attempt.lifecycle.stage} 变成 ${observation.kind}`,
      'invalid-transition',
    )
}

function nodeRuntime(runtime: WorkflowRunRuntime, nodeId: string) {
  const node = runtime.nodes[nodeId]
  if (!node) throw new WorkflowTransitionError(`未知工作流节点：${nodeId}`, 'unknown-node')
  return node
}

function nodeDefinition(runtime: WorkflowRunRuntime, nodeId: string) {
  const node = runtime.workflow.nodes.find((item) => item.id === nodeId)
  if (!node) throw new WorkflowTransitionError(`未知工作流节点：${nodeId}`, 'unknown-node')
  return node
}

function replaceNode(runtime: WorkflowRunRuntime, nodeId: string, next: WorkflowNodeRuntime): WorkflowRunRuntime {
  return { ...runtime, nodes: { ...runtime.nodes, [nodeId]: next } }
}

function replaceAttempt(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  attemptId: string,
  update: (attempt: WorkflowNodeAttempt) => WorkflowNodeAttempt,
): WorkflowRunRuntime {
  const node = nodeRuntime(runtime, nodeId)
  const index = node.attempts.findIndex((item) => item.id === attemptId)
  if (index < 0) throw new WorkflowTransitionError(`未知尝试：${attemptId}`, 'unknown-attempt')
  const attempts = node.attempts.slice()
  attempts[index] = update(attempts[index])
  return replaceNode(runtime, nodeId, { ...node, attempts })
}

function required(value: string, field: string) {
  if (!value || value.length > 512) throw new WorkflowTransitionError(`${field} 无效`, 'invalid-transition')
}

function latestApproval(node: WorkflowNodeRuntime) {
  return node.approvals.at(-1)
}

function approvalAllows(node: WorkflowNodeRuntime) {
  return latestApproval(node)?.state === 'approved'
}

function checkedReceipt(attempt: WorkflowNodeAttempt, receipt: NativeAttemptReceipt) {
  required(receipt.id, '回执编号')
  required(receipt.destination, '回执目标')
  required(receipt.state, '原生命令状态')
  if (receipt.id !== attempt.qitemId)
    throw new WorkflowTransitionError('OpenRig 回执编号与尝试不一致', 'invalid-transition')
  if (attempt.seat && receipt.destination !== attempt.seat.session)
    throw new WorkflowTransitionError('OpenRig 回执目标与 Seat 快照不一致', 'invalid-transition')
  const previous = attempt.lifecycle
  if ('receipt' in previous && previous.receipt && previous.receipt.destination !== receipt.destination)
    throw new WorkflowTransitionError('同一尝试的回执目标不能改变', 'invalid-transition')
  return receipt
}

/**
 * Derive one node from dependency outcomes, explicit approvals and durable
 * attempts. Nothing in this function depends on UI wording or Agent claims.
 */
export function evaluateWorkflowNode(runtime: WorkflowRunRuntime, nodeId: string): WorkflowNodeState {
  const definition = nodeDefinition(runtime, nodeId)
  const node = nodeRuntime(runtime, nodeId)
  if (runtime.cancellation) return { nodeId, status: 'pending', waitingFor: [] }

  const dependencies = definition.dependsOn.map((id) => ({ id, status: evaluateWorkflowNode(runtime, id).status }))
  const active = node.attempts.find(activeStage)
  if (active) {
    return {
      nodeId,
      status: 'running',
      waitingFor: [],
      activeAttemptId: active.id,
      latestAttemptId: active.id,
    }
  }

  const latest = node.attempts.at(-1)
  if (latest) {
    const common = { nodeId, waitingFor: [], latestAttemptId: latest.id }
    switch (latest.lifecycle.stage) {
      case 'accepted':
        return { ...common, status: 'passed' }
      case 'rejected':
        return { ...common, status: 'rejected', reason: latest.lifecycle.verification.message }
      case 'failed':
        return { ...common, status: 'failed', reason: latest.lifecycle.failure }
      case 'blocked':
        return { ...common, status: 'blocked', reason: latest.lifecycle.blocker }
      case 'cancelled':
        return { ...common, status: 'failed', reason: latest.lifecycle.reason }
      default:
        break
    }
  }

  const condition: NodeCondition = definition.condition ?? 'success'
  if (condition === 'always') {
    const waitingFor = dependencies.filter((dependency) => !settled(dependency.status)).map(({ id }) => id)
    if (waitingFor.length) return { nodeId, status: 'pending', waitingFor }
  } else {
    const waitingFor = dependencies
      .filter((dependency) => !terminal(dependency.status) && !settled(dependency.status))
      .map(({ id }) => id)
    if (waitingFor.length) return { nodeId, status: 'pending', waitingFor }
    if (dependencies.some((dependency) => dependency.status !== 'passed'))
      return { nodeId, status: 'skipped', waitingFor: [] }
  }

  if (definition.requiresApproval || condition === 'approved') {
    const approval = latestApproval(node)
    if (approval?.state === 'rejected')
      return { nodeId, status: 'rejected', waitingFor: [], reason: approval.note ?? '人工审批已拒绝' }
    if (!approvalAllows(node)) return { nodeId, status: 'awaiting-approval', waitingFor: [] }
  }
  return { nodeId, status: 'ready', waitingFor: [] }
}

export function countInFlight(runtime: WorkflowRunRuntime) {
  let count = 0
  for (const node of Object.values(runtime.nodes)) count += node.attempts.filter(activeStage).length
  return count
}

/** Produce the scheduler-facing view. The concurrency budget is the run snapshot's value. */
export function inspectWorkflowRun(runtime: WorkflowRunRuntime): WorkflowRunView {
  const nodes = runtime.workflow.nodes.map((node) => evaluateWorkflowNode(runtime, node.id))
  const inFlight = countInFlight(runtime)
  const slots = Math.max(0, runtime.concurrency - inFlight)
  const dispatchable = runtime.cancellation || runtime.pause
    ? []
    : nodes
        .filter((node) => node.status === 'ready')
        .slice(0, slots)
        .map((node) => node.nodeId)

  let status: WorkflowRunStatus
  if (runtime.cancellation) status = 'cancelled'
  else if (runtime.pause) status = 'paused'
  else if (nodes.every((node) => terminal(node.status))) status = 'completed'
  else if (nodes.some((node) => node.status === 'blocked')) status = 'blocked'
  else if (inFlight === 0 && nodes.some((node) => node.status === 'failed' || node.status === 'rejected'))
    status = 'failed'
  else if (nodes.some((node) => node.status === 'awaiting-approval')) status = 'awaiting-approval'
  else if (inFlight > 0 || nodes.some((node) => node.status === 'passed')) status = 'running'
  else status = 'ready'

  return { status, nodes, dispatchable, inFlight }
}

export function createWorkflowRun(input: {
  runId: string
  workflow: WorkflowDefinition
  concurrency: number
}): WorkflowRunRuntime {
  required(input.runId, '运行编号')
  if (!Number.isSafeInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 20)
    throw new WorkflowTransitionError('并发上限必须是 1 至 20 的整数', 'invalid-transition')
  const nodes = Object.fromEntries(
    input.workflow.nodes.map((node) => [node.id, { nodeId: node.id, attempts: [], approvals: [] }]),
  )
  return { version: 3, runId: input.runId, workflow: input.workflow, concurrency: input.concurrency, nodes }
}

export function startWorkflowAttempt(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  input: StartAttemptInput,
): WorkflowRunRuntime {
  required(input.attemptId, '尝试编号')
  required(input.qitemId, '队列任务编号')
  required(input.agentId, 'Agent 编号')
  const definition = nodeDefinition(runtime, nodeId)
  if (input.agentId !== definition.agent)
    throw new WorkflowTransitionError('尝试的 Agent 与节点定义不一致', 'invalid-transition')
  if (runtime.cancellation) throw new WorkflowTransitionError('运行已取消，不能派发新尝试', 'not-dispatchable')
  if (runtime.pause) throw new WorkflowTransitionError('运行已暂停，不能派发新尝试', 'not-dispatchable')
  const allAttempts = Object.values(runtime.nodes).flatMap((node) => node.attempts)
  if (allAttempts.some((attempt) => attempt.id === input.attemptId))
    throw new WorkflowTransitionError('尝试编号已存在', 'duplicate-attempt')
  if (allAttempts.some((attempt) => attempt.qitemId === input.qitemId))
    throw new WorkflowTransitionError('队列任务编号已存在', 'duplicate-qitem')

  const node = nodeRuntime(runtime, nodeId)
  const state = evaluateWorkflowNode(runtime, nodeId)
  const retrying = ['failed', 'rejected', 'blocked'].includes(state.status)
  if (state.status !== 'ready' && !(input.retry && retrying))
    throw new WorkflowTransitionError(`节点当前不可派发：${state.status}`, 'not-dispatchable')
  if (input.retry && node.attempts.length === 0)
    throw new WorkflowTransitionError('没有可重试的旧尝试', 'invalid-transition')

  const attempt: WorkflowNodeAttempt = {
    id: input.attemptId,
    qitemId: input.qitemId,
    nodeId,
    agentId: input.agentId,
    ordinal: node.attempts.length + 1,
    createdAt: input.at,
    updatedAt: input.at,
    model: { ...input.model },
    ...(input.seat === undefined ? {} : { seat: { ...input.seat } }),
    lifecycle: { stage: 'dispatching' },
  }
  return replaceNode(runtime, nodeId, { ...node, attempts: [...node.attempts, attempt] })
}

export function observeWorkflowAttempt(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  attemptId: string,
  observation: AttemptObservation,
  at: string,
): WorkflowRunRuntime {
  return replaceAttempt(runtime, nodeId, attemptId, (attempt) => {
    const stage = attempt.lifecycle.stage
    assertNativeTransition(attempt, observation)
    if (observation.kind === 'submitted') {
      const receipt = checkedReceipt(attempt, observation.receipt)
      return { ...attempt, updatedAt: at, lifecycle: { stage: 'submitted', receipt } }
    }
    if (observation.kind === 'working') {
      const receipt = checkedReceipt(attempt, observation.receipt)
      return { ...attempt, updatedAt: at, lifecycle: { stage: 'working', receipt } }
    }
    if (observation.kind === 'completed') {
      const receipt = checkedReceipt(attempt, observation.receipt)
      return { ...attempt, updatedAt: at, lifecycle: { stage: 'completed', receipt } }
    }
    if (observation.kind === 'failed') {
      const receipt = observation.receipt ? checkedReceipt(attempt, observation.receipt) : undefined
      return {
        ...attempt,
        updatedAt: at,
        lifecycle: {
          stage: 'failed',
          failure: observation.failure,
          ...(receipt ? { receipt } : {}),
        },
      }
    }
    if (observation.kind === 'blocked') {
      const receipt = checkedReceipt(attempt, observation.receipt)
      return {
        ...attempt,
        updatedAt: at,
        lifecycle: { stage: 'blocked', receipt, blocker: observation.blocker },
      }
    }
    if (observation.kind !== 'cancelled')
      throw new WorkflowTransitionError('无法识别原生执行状态', 'invalid-transition')
    const receipt = observation.receipt ? checkedReceipt(attempt, observation.receipt) : undefined
    return {
      ...attempt,
      updatedAt: at,
      lifecycle: {
        stage: 'cancelled',
        reason: observation.reason,
        ...(receipt ? { receipt } : {}),
      },
    }
  })
}

export function verifyWorkflowAttempt(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  attemptId: string,
  verification: AttemptVerification,
): WorkflowRunRuntime {
  return replaceAttempt(runtime, nodeId, attemptId, (attempt) => {
    if (attempt.lifecycle.stage !== 'completed')
      throw new WorkflowTransitionError('只有执行完成且等待验收的尝试才能写入验收结论', 'invalid-transition')
    if (verification.verdict === 'accepted') {
      const accepted: Extract<AttemptVerification, { verdict: 'accepted' }> = { ...verification, verdict: 'accepted' }
      return {
        ...attempt,
        updatedAt: verification.checkedAt,
        lifecycle: { stage: 'accepted', receipt: attempt.lifecycle.receipt, verification: accepted },
      }
    }
    const rejected: Extract<AttemptVerification, { verdict: 'rejected' }> = { ...verification, verdict: 'rejected' }
    return {
      ...attempt,
      updatedAt: verification.checkedAt,
      lifecycle: { stage: 'rejected', receipt: attempt.lifecycle.receipt, verification: rejected },
    }
  })
}

/**
 * Record a blocker discovered by the controller itself. Integration conflicts
 * happen before a native queue item exists, so representing them with a fake
 * OpenRig receipt would make crash recovery and audit data lie.
 */
export function blockWorkflowAttempt(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  attemptId: string,
  input: { at: string; blocker: string; conflicts?: string[] },
): WorkflowRunRuntime {
  if (!input.blocker.trim() || input.blocker.length > 4096)
    throw new WorkflowTransitionError('控制器阻塞原因无效', 'invalid-transition')
  const conflicts = input.conflicts === undefined
    ? undefined
    : [...new Set(input.conflicts.filter((item) => item.length > 0 && !item.includes('\0')))]
  return replaceAttempt(runtime, nodeId, attemptId, (attempt) => {
    if (!activeStage(attempt))
      throw new WorkflowTransitionError('只有活动尝试才能写入控制器阻塞', 'invalid-transition')
    return {
      ...attempt,
      updatedAt: input.at,
      lifecycle: {
        stage: 'blocked',
        source: 'controller',
        blocker: input.blocker,
        ...(conflicts === undefined ? {} : { conflicts }),
      },
    }
  })
}

export function requestWorkflowApproval(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  input: { id: string; at: string },
): WorkflowRunRuntime {
  const definition = nodeDefinition(runtime, nodeId)
  if (!definition.requiresApproval && definition.condition !== 'approved')
    throw new WorkflowTransitionError('该节点不要求审批', 'invalid-approval')
  const node = nodeRuntime(runtime, nodeId)
  if (latestApproval(node)?.state === 'pending') return runtime
  if (node.approvals.some((approval) => approval.id === input.id))
    throw new WorkflowTransitionError('审批请求编号已存在', 'invalid-approval')
  const approval: WorkflowApproval = { id: input.id, state: 'pending', requestedAt: input.at }
  return replaceNode(runtime, nodeId, { ...node, approvals: [...node.approvals, approval] })
}

export function decideWorkflowApproval(
  runtime: WorkflowRunRuntime,
  nodeId: string,
  requestId: string,
  decision: 'approved' | 'rejected',
  input: { at: string; note?: string },
): WorkflowRunRuntime {
  const node = nodeRuntime(runtime, nodeId)
  const index = node.approvals.findIndex((approval) => approval.id === requestId)
  if (index < 0 || node.approvals[index].state !== 'pending')
    throw new WorkflowTransitionError('审批请求不存在或已处理', 'invalid-approval')
  const approvals = node.approvals.slice()
  approvals[index] = {
    ...approvals[index],
    state: decision,
    decidedAt: input.at,
    ...(input.note === undefined ? {} : { note: input.note }),
  }
  return replaceNode(runtime, nodeId, { ...node, approvals })
}

/** Cancel orchestration without claiming that an already dispatched Agent process stopped. */
export function cancelWorkflowRun(
  runtime: WorkflowRunRuntime,
  input: { at: string; reason: string },
): WorkflowRunRuntime {
  if (runtime.cancellation) return runtime
  return { ...runtime, cancellation: { at: input.at, reason: input.reason } }
}

/** Pause orchestration without touching attempts or pretending an Agent stopped. */
export function pauseWorkflowRun(
  runtime: WorkflowRunRuntime,
  input: { at: string; reason?: string },
): WorkflowRunRuntime {
  if (runtime.cancellation || runtime.pause) return runtime
  return {
    ...runtime,
    pause: { at: input.at, ...(input.reason === undefined ? {} : { reason: input.reason }) },
  }
}

export function resumeWorkflowRun(
  runtime: WorkflowRunRuntime,
  input: { at: string },
): WorkflowRunRuntime {
  if (runtime.cancellation)
    throw new WorkflowTransitionError('已取消的运行不能恢复', 'invalid-transition')
  if (!runtime.pause) return runtime
  const { pause: _, ...resumed } = runtime
  void input.at
  return resumed
}

export function canRetryWorkflowNode(runtime: WorkflowRunRuntime, nodeId: string, maxAttempts: number) {
  if (runtime.cancellation || runtime.pause) return false
  const state = evaluateWorkflowNode(runtime, nodeId)
  const node = nodeRuntime(runtime, nodeId)
  return ['failed', 'rejected', 'blocked'].includes(state.status) && node.attempts.length < maxAttempts
}
