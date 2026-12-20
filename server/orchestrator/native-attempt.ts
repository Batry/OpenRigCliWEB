import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Monitor, RunJson } from '../../shared/types.ts'
import type { NativeAttemptReceipt, WorkflowSeatSnapshot } from '../../shared/workflow-runtime.ts'
import { isAgentId, seatIdentity } from '../seat-identity.ts'

const qitemPattern = /^qitem-[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}$/
const digestPattern = /^[\da-fA-F]{64}$/
const supportedRuntimes = new Set(['codex', 'claude-code', 'pi'])

export interface NativeQueueBinding {
  qitemId: string
  destinationSession: string
  body: string
  summary: string
  tag: string
  mission?: string
  slice?: string
}

/**
 * The durable identity of one dispatch attempt. It contains no Role or Phase:
 * the generic scheduler supplies workflow identities and an immutable request
 * digest, while the legacy team adapter supplies its historical identities.
 */
export interface NativeAttemptDescriptor extends NativeQueueBinding {
  projectId: string
  /** Original project used for OpenRig identity and queue operations. */
  projectPath: string
  /** Isolated attempt checkout used as the Agent and Seat working directory. */
  workspacePath?: string
  rigId: string
  rigName: string
  runId: string
  nodeId: string
  attemptId: string
  agentId: string
  openRigAgentId?: string
  requestDigest: string
  seat: WorkflowSeatSnapshot
  runtime: string
}

const nonEmpty = (value: unknown, maximum = 512) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value)

function validScope(value: string | undefined) {
  return value === undefined || (value.length > 0 && !/^-|[\s,\x00-\x1f\x7f]/.test(value))
}

export function validateNativeQueueBinding(binding: NativeQueueBinding) {
  if (!qitemPattern.test(binding.qitemId)) throw new Error('步骤需要固定的 qitem-UUID 标识')
  if (!nonEmpty(binding.destinationSession)) throw new Error('队列目标会话无效')
  if (typeof binding.body !== 'string') throw new Error('队列正文无效')
  if (!nonEmpty(binding.summary)) throw new Error('队列摘要无效')
  if (!nonEmpty(binding.tag, 1024)) throw new Error('队列回执标识无效')
  if (!validScope(binding.mission) || !validScope(binding.slice))
    throw new Error('步骤的 Mission 或 Slice 标识无效')
}

export function validateNativeAttemptDescriptor(descriptor: NativeAttemptDescriptor) {
  validateNativeQueueBinding(descriptor)
  if (
    !nonEmpty(descriptor.projectId) ||
    !isAbsolute(descriptor.projectPath) ||
    (descriptor.workspacePath !== undefined && !isAbsolute(descriptor.workspacePath))
  )
    throw new Error('原生任务的项目绑定无效')
  if (
    !nonEmpty(descriptor.rigId, 256) ||
    descriptor.rigId.startsWith('-') ||
    !nonEmpty(descriptor.rigName, 256) ||
    descriptor.rigName.startsWith('-') ||
    !/^[\w.-]+$/.test(descriptor.rigName)
  )
    throw new Error('原生任务的 Rig 绑定无效')
  for (const value of [descriptor.runId, descriptor.nodeId, descriptor.attemptId])
    if (!nonEmpty(value)) throw new Error('原生运行、节点或尝试编号无效')
  if (!isAgentId(descriptor.agentId)) throw new Error('原生任务的 Agent 编号无效')
  if (
    descriptor.openRigAgentId !== undefined &&
    !nonEmpty(descriptor.openRigAgentId, 200)
  )
    throw new Error('OpenRig Agent 编号无效')
  if (!digestPattern.test(descriptor.requestDigest))
    throw new Error('原生任务缺少有效的不可变请求摘要')
  if (!supportedRuntimes.has(descriptor.runtime))
    throw new Error('原生任务需要受支持的 AI 运行时')
  const expected = seatIdentity(descriptor.agentId, descriptor.rigName)
  if (
    descriptor.seat.rigId !== descriptor.rigId ||
    descriptor.seat.nodeId !== expected.nodeId ||
    descriptor.seat.seat !== expected.seat ||
    descriptor.seat.session !== expected.session
  )
    throw new Error('尝试未绑定到项目 main 下唯一且稳定的 Agent 会话')
}

/** Recompute the immutable dispatch identity from data that survives a crash. */
export function nativeAttemptTag(descriptor: NativeAttemptDescriptor, body = descriptor.body) {
  const identity = descriptor.workspacePath === undefined ? [
    'rigweb-attempt-v1',
    descriptor.projectId,
    descriptor.rigId,
    descriptor.rigName,
    descriptor.projectPath,
    descriptor.runId,
    descriptor.nodeId,
    descriptor.attemptId,
    descriptor.agentId,
    descriptor.openRigAgentId ?? '',
    descriptor.qitemId,
    descriptor.seat.nodeId,
    descriptor.seat.seat,
    descriptor.seat.session,
    descriptor.runtime,
    descriptor.requestDigest,
    descriptor.mission ?? '',
    descriptor.slice ?? '',
  ] : [
    'rigweb-attempt-v2',
    descriptor.projectId,
    descriptor.rigId,
    descriptor.rigName,
    descriptor.projectPath,
    descriptor.workspacePath,
    descriptor.runId,
    descriptor.nodeId,
    descriptor.attemptId,
    descriptor.agentId,
    descriptor.openRigAgentId ?? '',
    descriptor.qitemId,
    descriptor.seat.nodeId,
    descriptor.seat.seat,
    descriptor.seat.session,
    descriptor.runtime,
    descriptor.requestDigest,
    descriptor.mission ?? '',
    descriptor.slice ?? '',
  ]
  const digest = createHash('sha256').update(JSON.stringify(identity)).update(body).digest('hex')
  return `rigweb-attempt:${descriptor.qitemId}:${digest}`
}

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : undefined

/** Parse an untrusted daemon row and retain only normalized scheduling facts. */
export function verifiedNativeReceipt(
  row: Record<string, unknown>,
  binding: NativeQueueBinding,
  sentBody?: string,
): NativeAttemptReceipt {
  validateNativeQueueBinding(binding)
  if (
    !row ||
    row.qitemId !== binding.qitemId ||
    row.sourceSession !== 'operator' ||
    row.destinationSession !== binding.destinationSession ||
    row.createWarning ||
    row.persisted === false ||
    row.error ||
    typeof row.body !== 'string' ||
    (sentBody !== undefined && row.body !== sentBody) ||
    !Array.isArray(row.tags) ||
    !row.tags.includes(binding.tag) ||
    (binding.mission !== undefined && !row.tags.includes(`mission:${binding.mission}`)) ||
    (binding.slice !== undefined && !row.tags.includes(`slice:${binding.slice}`)) ||
    typeof row.state !== 'string' ||
    !row.state.trim()
  )
    throw new Error('OpenRig 队列回执与步骤不一致，请按原 ID 核对任务')
  return {
    id: binding.qitemId,
    destination: binding.destinationSession,
    state: row.state,
    claimedAt: text(row.claimedAt),
    result: text(row.resolution),
    closure: text(row.closureReason),
    evidence: text(row.evidenceRef),
    blocker: text(row.blockedOn),
  }
}

function queueBinding(descriptor: NativeAttemptDescriptor, body: string): NativeQueueBinding {
  return {
    qitemId: descriptor.qitemId,
    destinationSession: descriptor.seat.session,
    body,
    summary: descriptor.summary,
    tag: nativeAttemptTag(descriptor, body),
    ...(descriptor.mission === undefined ? {} : { mission: descriptor.mission }),
    ...(descriptor.slice === undefined ? {} : { slice: descriptor.slice }),
  }
}

function createdReceipt(
  descriptor: NativeAttemptDescriptor,
  row: Record<string, unknown>,
) {
  return verifiedNativeReceipt(row, queueBinding(descriptor, descriptor.body), descriptor.body)
}

function lookedUpReceipt(
  descriptor: NativeAttemptDescriptor,
  row: Record<string, unknown>,
) {
  if (!row || typeof row.body !== 'string')
    throw new Error('OpenRig 队列回执与步骤不一致，请按原 ID 核对任务')
  return verifiedNativeReceipt(row, queueBinding(descriptor, row.body))
}

export async function createNativeQueueItem(
  run: RunJson,
  binding: NativeQueueBinding,
  cwd: string,
  canDispatch: () => boolean | Promise<boolean> = () => true,
): Promise<Record<string, unknown>> {
  validateNativeQueueBinding(binding)
  const dir = await mkdtemp(join(tmpdir(), 'rigweb-'))
  try {
    const file = join(dir, 'body')
    await writeFile(file, binding.body, { mode: 0o600, flag: 'wx' })
    if (!(await canDispatch())) throw new Error('已暂停派单')
    const row = await run(
      [
        'queue',
        'create',
        '--id',
        binding.qitemId,
        '--source',
        'operator',
        '--destination',
        binding.destinationSession,
        '--body-file',
        file,
        '--summary',
        binding.summary,
        '--tags',
        binding.tag,
        ...(binding.mission ? ['--mission', binding.mission] : []),
        ...(binding.slice ? ['--slice', binding.slice] : []),
        '--full',
        '--json',
      ],
      cwd,
    ).catch(() => {
      throw new Error('未确认队列写入结果，请按原步骤 ID 核对')
    })
    return row
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function readNativeQueueItem(
  run: RunJson,
  qitemId: string,
  cwd: string,
): Promise<Record<string, unknown> | undefined> {
  if (!qitemPattern.test(qitemId)) throw new Error('步骤需要固定的 qitem-UUID 标识')
  try {
    return await run(['queue', 'show', qitemId, '--full', '--json'], cwd)
  } catch (error) {
    if (error instanceof Error && error.message === 'qitem_not_found') return undefined
    throw new Error('无法读取 OpenRig 队列回执，请保留原步骤 ID 重试查询')
  }
}

export async function createNativeAttempt(
  run: RunJson,
  descriptor: NativeAttemptDescriptor,
  canDispatch: () => boolean | Promise<boolean> = () => true,
): Promise<NativeAttemptReceipt> {
  validateNativeAttemptDescriptor(descriptor)
  const row = await createNativeQueueItem(
    run,
    queueBinding(descriptor, descriptor.body),
    descriptor.projectPath,
    canDispatch,
  )
  return createdReceipt(descriptor, row)
}

export async function lookupNativeAttempt(
  run: RunJson,
  descriptor: NativeAttemptDescriptor,
): Promise<NativeAttemptReceipt | undefined> {
  validateNativeAttemptDescriptor(descriptor)
  const row = await readNativeQueueItem(run, descriptor.qitemId, descriptor.projectPath)
  return row === undefined ? undefined : lookedUpReceipt(descriptor, row)
}

/**
 * Reconcile before writing. A crash after queue creation can only recover the
 * original attempt; a retry is represented by a new descriptor and qitem ID.
 */
export async function ensureNativeAttempt(
  run: RunJson,
  descriptor: NativeAttemptDescriptor,
  canDispatch: () => boolean | Promise<boolean> = () => true,
): Promise<{ receipt: NativeAttemptReceipt; created: boolean }> {
  validateNativeAttemptDescriptor(descriptor)
  const existing = await lookupNativeAttempt(run, descriptor)
  if (existing) return { receipt: existing, created: false }
  const receipt = await createNativeAttempt(run, descriptor, canDispatch)
  return { receipt, created: true }
}

/** Verify both the immutable Seat snapshot and the currently running occupant. */
export async function verifyNativeAttemptSeat(
  run: RunJson,
  read: (force?: boolean) => Promise<Monitor>,
  descriptor: NativeAttemptDescriptor,
) {
  validateNativeAttemptDescriptor(descriptor)
  const monitor = await read(true).catch(() => {
    throw new Error('无法读取本机 OpenRig 状态')
  })
  if (monitor.state !== 'running') throw new Error('无法确认本机 OpenRig 服务正在运行')
  const rigs = monitor.rigs.filter(
    (rig) => rig.id === descriptor.rigId || rig.name === descriptor.rigName,
  )
  if (
    rigs.length !== 1 ||
    rigs[0].id !== descriptor.rigId ||
    rigs[0].name !== descriptor.rigName ||
    rigs[0].status !== 'running' ||
    (rigs[0].cwd !== undefined && rigs[0].cwd !== descriptor.projectPath)
  )
    throw new Error('无法核实尝试绑定的 Rig 与项目目录')
  const rig = rigs[0]
  const workspacePath = descriptor.workspacePath ?? descriptor.projectPath
  const seats = rig.seats.filter(
    (seat) =>
      seat.name === descriptor.seat.seat || seat.session === descriptor.seat.session,
  )
  const seat = seats[0]
  if (
    seats.length !== 1 ||
    seat.name !== descriptor.seat.seat ||
    seat.session !== descriptor.seat.session ||
    seat.cwd !== workspacePath ||
    seat.runtime !== descriptor.runtime ||
    (seat.status !== 'running' && seat.status !== 'launched')
  )
    throw new Error('尝试绑定的 Seat 身份、目录或运行环境已改变')
  const status = await run(
    ['seat', 'status', descriptor.seat.session, '--json'],
    descriptor.projectPath,
  ).catch(() => undefined)
  if (
    !status ||
    status.rig_id !== descriptor.rigId ||
    status.rig_name !== descriptor.rigName ||
    status.logical_id !== descriptor.seat.nodeId ||
    status.current_occupant !== descriptor.seat.session ||
    status.runtime !== descriptor.runtime ||
    status.launch_cwd !== workspacePath ||
    status.session_status !== 'running' ||
    status.startup_status !== 'ready' ||
    status.lifecycle_state !== 'running' ||
    status.agent_liveness ||
    status.runtimeSwitch?.attention ||
    (status.occupant_lifecycle !== undefined && status.occupant_lifecycle !== 'active') ||
    status.conversation_unverified ||
    status.activityState?.usageLimit ||
    status.activityState?.needsInput?.count > 0 ||
    status.activityState?.display === 'needs-input'
  )
    throw new Error('Seat 尚未就绪或无法确认其身份、会话和生命周期')
  if (
    status.activityState?.display === 'working' ||
    status.activityState?.activity === 'working' ||
    monitor.tasks.some(
      (task) =>
        task.rigId === rig.id && task.owner === descriptor.seat.session && task.status === 'in-progress',
    )
  )
    throw new Error('Agent 正在执行其他任务，请稍后重试')
}
