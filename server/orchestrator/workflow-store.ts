import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isAbsolute } from 'node:path'
import type {
  AgentDefinition,
  RunConfigurationSnapshot,
} from '../../shared/configuration.ts'
import type { AgentModelBinding } from '../../shared/providers.ts'
import type {
  AttemptLifecycle,
  NativeAttemptReceipt,
  WorkflowRunRuntime,
  WorkflowRunStatus,
} from '../../shared/workflow-runtime.ts'
import { inspectWorkflowRun } from '../../shared/workflow-runtime.ts'
import { validateAgentDefinition, validateWorkflowDefinition, compileWorkflow } from '../configuration/validation.ts'
import {
  validateNativeAttemptDescriptor,
  type NativeAttemptDescriptor,
} from './native-attempt.ts'
import {
  validateArtifactManifest,
  type ArtifactManifest,
  type ArtifactVerification,
  type VerifiedArtifactCommand,
} from './artifact-verifier.ts'
import {
  deriveAttemptWorkspace,
  validateAttemptWorkspace,
  validateWorkspacePlan,
  type AttemptWorkspace,
  type IntegrationResult,
  type WorkspacePlan,
} from './git-workspace.ts'

export type WorkflowStoreErrorCode =
  | 'run_not_found'
  | 'attempt_not_found'
  | 'revision_conflict'
  | 'idempotency_conflict'
  | 'invalid_stored_data'
  | 'invalid_request'

/** Durable orchestration failures are intentionally distinct from HTTP errors. */
export class WorkflowStoreError extends Error {
  constructor(message: string, readonly code: WorkflowStoreErrorCode) {
    super(message)
    this.name = 'WorkflowStoreError'
  }
}

export interface WorkflowNodeBinding {
  nodeId: string
  agentId: string
  definitionRevision: string
  promptPath: string
  promptRevision: string
  promptSource: string
  promptBody: string
  promptDigest: string
  model: AgentModelBinding
  inputs: Record<string, string>
  requestDigest: string
}

export interface WorkflowRunRecord {
  id: string
  projectId: string
  projectPath: string
  rigId: string
  rigName: string
  runtime: string
  revision: number
  createdAt: string
  updatedAt: string
  snapshot: RunConfigurationSnapshot
  bindings: WorkflowNodeBinding[]
  runtimeState: WorkflowRunRuntime
  workspacePlan?: WorkspacePlan
  recoveryError?: string
}

export interface NewWorkflowRun {
  id: string
  projectId: string
  projectPath: string
  rigId: string
  rigName: string
  runtime: string
  createdAt: string
  snapshot: RunConfigurationSnapshot
  bindings: WorkflowNodeBinding[]
  runtimeState: WorkflowRunRuntime
  workspacePlan?: WorkspacePlan
}

export interface WorkflowAttemptRecord {
  runId: string
  attemptId: string
  nodeId: string
  descriptor: NativeAttemptDescriptor
  workspace?: AttemptWorkspace
  workspaceLease?: WorkspaceLeaseRecord
  recoveryError?: string
  createdAt: string
  updatedAt: string
}

export interface ArtifactManifestRecord {
  runId: string
  attemptId: string
  nodeId: string
  head: string
  path: string
  digest: string
  manifest: ArtifactManifest
  recordedAt: string
}

export interface VerificationRecord {
  runId: string
  attemptId: string
  verification: ArtifactVerification['verification']
  manifestDigest?: string
  commands: VerifiedArtifactCommand[]
  recordedAt: string
}

export interface IntegrationRecord {
  runId: string
  attemptId: string
  result: IntegrationResult
  recordedAt: string
}

export interface WorkspaceLeaseRecord {
  runId: string
  attemptId: string
  path: string
  branch?: string
  state: 'active' | 'released'
  acquiredAt: string
  releasedAt?: string
}

export interface WorkflowActionRecord {
  id: string
  runId: string
  kind: string
  payload: unknown
  at: string
  consumedAt?: string
}

export interface IdempotencyInput<T> {
  scope: string
  key: string
  requestDigest: string
  statusCode: number
  response: (record: WorkflowRunRecord) => T
}

export interface RunCommit<T = unknown> {
  runId: string
  expectedRevision: number
  runtimeState?: WorkflowRunRuntime
  recoveryError?: string | null
  attemptRecovery?: { attemptId: string; error?: string }
  verification?: {
    attemptId: string
    result: ArtifactVerification
  }
  integration?: {
    attemptId: string
    result: IntegrationResult
    at: string
  }
  action?: { id?: string; kind: string; payload: unknown; at: string }
  idempotency?: IdempotencyInput<T>
}

export interface RunCommitResult<T = unknown> {
  record: WorkflowRunRecord
  replayed: boolean
  response?: T
  statusCode?: number
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const text = (value: unknown, maximum = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum && !value.includes('\0')
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const iso = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[\da-f]{64}$/.test(value)
const safeParse = (value: string, label: string): unknown => {
  try {
    return JSON.parse(value)
  } catch {
    throw new WorkflowStoreError(`${label} 已损坏`, 'invalid_stored_data')
  }
}
function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new WorkflowStoreError(message, 'invalid_stored_data')
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (!object(value)) return JSON.stringify(value)
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`
}

/** Hash the frozen execution request, excluding random queue/attempt identities. */
export function workflowRequestDigest(input: {
  nodeId: string
  agentId: string
  definitionRevision: string
  promptRevision: string
  promptDigest: string
  promptBody: string
  model: AgentModelBinding
  inputs: Record<string, string>
}) {
  return sha256(canonical({
    version: 1,
    nodeId: input.nodeId,
    agentId: input.agentId,
    definitionRevision: input.definitionRevision,
    promptRevision: input.promptRevision,
    promptDigest: input.promptDigest,
    promptBody: input.promptBody,
    model: input.model,
    inputs: input.inputs,
  }))
}

function validateModel(value: unknown, label: string): AgentModelBinding {
  invariant(object(value), `${label} 的模型绑定已损坏`)
  invariant(text(value.providerId), `${label} 缺少供应商`)
  invariant(Number.isSafeInteger(value.providerRevision) && Number(value.providerRevision) >= 0, `${label} 的供应商修订无效`)
  invariant(Number.isSafeInteger(value.credentialRevision) && Number(value.credentialRevision) >= 0, `${label} 的凭据修订无效`)
  invariant(text(value.model, 300) && !/\s/.test(value.model), `${label} 的模型编号无效`)
  invariant(value.reasoningEffort === undefined || text(value.reasoningEffort, 30), `${label} 的推理等级无效`)
  invariant(value.promptRevision === undefined || text(value.promptRevision), `${label} 的 Prompt 修订无效`)
  invariant(value.promptDigest === undefined || digest(value.promptDigest), `${label} 的 Prompt 摘要无效`)
  return value as unknown as AgentModelBinding
}

function validateReceipt(value: unknown, label: string): NativeAttemptReceipt {
  invariant(object(value), `${label} 的回执已损坏`)
  invariant(text(value.id) && text(value.destination) && text(value.state), `${label} 的回执字段无效`)
  for (const key of ['claimedAt', 'result', 'closure', 'evidence', 'blocker'] as const)
    invariant(value[key] === undefined || typeof value[key] === 'string', `${label} 的回执字段无效`)
  return value as unknown as NativeAttemptReceipt
}

function validateConflictPaths(value: unknown, label: string): string[] {
  invariant(Array.isArray(value) && value.length <= 256, `${label} 的冲突路径无效`)
  const paths = value.map((item) => {
    invariant(
      text(item, 1024) && !/[\r\n]/.test(item) && !isAbsolute(item) &&
        item.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
      `${label} 的冲突路径无效`,
    )
    return item
  })
  invariant(new Set(paths).size === paths.length, `${label} 的冲突路径重复`)
  return paths
}

function validateLifecycle(value: unknown, label: string): AttemptLifecycle {
  invariant(object(value), `${label} 的尝试状态已损坏`)
  const stages = new Set([
    'dispatching', 'submitted', 'working', 'completed', 'accepted', 'rejected',
    'failed', 'blocked', 'cancelled',
  ])
  invariant(typeof value.stage === 'string' && stages.has(value.stage), `${label} 的尝试阶段无效`)
  if (value.receipt !== undefined) validateReceipt(value.receipt, label)
  if (value.stage === 'accepted' || value.stage === 'rejected') {
    invariant(object(value.verification), `${label} 的验收结果已损坏`)
    invariant(value.verification.verdict === value.stage, `${label} 的验收结论不一致`)
    invariant(iso(value.verification.checkedAt), `${label} 的验收时间无效`)
    invariant(Array.isArray(value.verification.checks) && value.verification.checks.every((item) => typeof item === 'string'), `${label} 的验收检查无效`)
    invariant(typeof value.verification.message === 'string', `${label} 的验收说明无效`)
    invariant(value.receipt !== undefined && value.source === undefined && value.blocker === undefined && value.conflicts === undefined, `${label} 缺少验收对应回执或包含冲突字段`)
  }
  if (value.stage === 'failed') invariant(text(value.failure), `${label} 缺少失败原因`)
  if (value.stage === 'blocked') {
    invariant(text(value.blocker, 4096), `${label} 缺少阻塞信息`)
    if (value.source === 'controller') {
      invariant(value.receipt === undefined, `${label} 的控制器阻塞不能携带原生回执`)
      if (value.conflicts !== undefined) validateConflictPaths(value.conflicts, label)
    } else {
      invariant(value.source === undefined || value.source === 'native', `${label} 的阻塞来源无效`)
      invariant(value.receipt !== undefined && value.conflicts === undefined, `${label} 缺少原生阻塞回执或包含控制器冲突`)
    }
  }
  if (value.stage === 'cancelled') invariant(text(value.reason), `${label} 缺少取消原因`)
  if (['submitted', 'working', 'completed'].includes(String(value.stage)))
    invariant(value.receipt !== undefined, `${label} 缺少原生回执`)
  return value as unknown as AttemptLifecycle
}

function validateVerifiedCommands(value: unknown, label: string): VerifiedArtifactCommand[] {
  invariant(Array.isArray(value) && value.length <= 3, `${label} 的验证命令记录无效`)
  const names = new Set<string>()
  return value.map((raw) => {
    invariant(object(raw), `${label} 的验证命令记录已损坏`)
    invariant(['check', 'test', 'build'].includes(String(raw.name)) && !names.has(String(raw.name)), `${label} 的验证命令名称无效或重复`)
    invariant(Number.isSafeInteger(raw.exitCode), `${label} 的验证命令退出码无效`)
    invariant(digest(raw.stdoutDigest) && digest(raw.stderrDigest), `${label} 的验证命令摘要无效`)
    names.add(String(raw.name))
    return raw as unknown as VerifiedArtifactCommand
  })
}

function validateArtifactVerification(value: unknown, label: string): ArtifactVerification {
  invariant(object(value) && object(value.verification), `${label} 已损坏`)
  const verification = value.verification
  invariant(verification.verdict === 'accepted' || verification.verdict === 'rejected', `${label} 的验收结论无效`)
  invariant(iso(verification.checkedAt), `${label} 的验收时间无效`)
  invariant(Array.isArray(verification.checks) && verification.checks.length <= 64 && verification.checks.every((item) => typeof item === 'string' && item.length <= 1024), `${label} 的验收检查无效`)
  invariant(typeof verification.message === 'string' && verification.message.length <= 4096, `${label} 的验收说明无效`)
  invariant(text(value.manifestPath, 4096) && isAbsolute(value.manifestPath), `${label} 的 manifest 路径无效`)
  const commands = validateVerifiedCommands(value.commands, label)
  let manifest: ArtifactManifest | undefined
  if (value.manifest !== undefined) {
    try { manifest = validateArtifactManifest(value.manifest) }
    catch { throw new WorkflowStoreError(`${label} 的产物 manifest 已损坏`, 'invalid_stored_data') }
    invariant(digest(value.manifestDigest), `${label} 缺少 manifest 摘要`)
    invariant(commands.map((command) => command.name).join(',') === manifest.commands.join(','), `${label} 的验证命令与 manifest 不一致`)
  } else {
    invariant(value.manifestDigest === undefined, `${label} 缺少 manifest 正文但包含摘要`)
  }
  if (verification.verdict === 'accepted') {
    invariant(manifest !== undefined, `${label} 验收通过但没有产物 manifest`)
    invariant(commands.every((command) => command.exitCode === 0), `${label} 验收通过但存在失败的验证命令`)
  }
  return {
    verification: verification as ArtifactVerification['verification'],
    ...(manifest === undefined ? {} : { manifest }),
    manifestPath: String(value.manifestPath),
    ...(value.manifestDigest === undefined ? {} : { manifestDigest: String(value.manifestDigest) }),
    commands,
  }
}

function validateIntegrationResult(value: unknown, label: string): IntegrationResult {
  invariant(object(value) && typeof value.ok === 'boolean', `${label} 已损坏`)
  invariant(value.commit === undefined || /^(?:[\da-f]{40}|[\da-f]{64})$/.test(String(value.commit)), `${label} 的提交无效`)
  const conflicts = validateConflictPaths(value.conflicts, label)
  if (value.ok) invariant(value.commit !== undefined && conflicts.length === 0, `${label} 成功但没有提交或包含冲突`)
  else invariant(conflicts.length > 0, `${label} 失败但没有冲突路径`)
  return { ok: value.ok, ...(value.commit === undefined ? {} : { commit: String(value.commit) }), conflicts }
}

function validateStoredWorkspacePlan(
  value: unknown,
  runId: string,
  runtime: WorkflowRunRuntime,
): WorkspacePlan {
  try {
    return validateWorkspacePlan(value, {
      runId,
      nodes: runtime.workflow.nodes.map((node) => ({ id: node.id, workspace: node.workspace })),
    })
  } catch {
    throw new WorkflowStoreError('运行工作区计划已损坏', 'invalid_stored_data')
  }
}

function validateRuntime(value: unknown, expectedRunId?: string): WorkflowRunRuntime {
  invariant(object(value), '运行状态已损坏')
  invariant(value.version === 3, '运行状态版本不受支持')
  invariant(text(value.runId), '运行状态缺少编号')
  if (expectedRunId !== undefined) invariant(value.runId === expectedRunId, '运行状态与运行编号不一致')
  let workflow
  try {
    workflow = validateWorkflowDefinition(value.workflow)
    compileWorkflow(
      workflow,
      new Set(workflow.nodes.map((node) => node.agent)),
      new Set(workflow.nodes.flatMap((node) => node.outputSchema ? [node.outputSchema] : [])),
    )
  } catch {
    throw new WorkflowStoreError('运行工作流已损坏', 'invalid_stored_data')
  }
  invariant(Number.isSafeInteger(value.concurrency) && Number(value.concurrency) >= 1 && Number(value.concurrency) <= 20, '运行并发上限无效')
  invariant(object(value.nodes), '运行节点状态已损坏')
  invariant(Object.keys(value.nodes).length === workflow.nodes.length, '运行节点数量不一致')
  for (const definition of workflow.nodes) {
    const node = value.nodes[definition.id]
    invariant(object(node) && node.nodeId === definition.id, '运行节点状态已损坏')
    invariant(Array.isArray(node.attempts) && Array.isArray(node.approvals), '运行节点记录已损坏')
    const attemptIds = new Set<string>()
    const qitemIds = new Set<string>()
    for (const raw of node.attempts) {
      invariant(object(raw), '运行尝试已损坏')
      const label = `尝试 ${String(raw.id ?? '')}`
      invariant(text(raw.id) && text(raw.qitemId) && raw.nodeId === definition.id && raw.agentId === definition.agent, `${label} 的身份无效`)
      invariant(!attemptIds.has(raw.id) && !qitemIds.has(raw.qitemId), `${label} 重复`)
      attemptIds.add(raw.id)
      qitemIds.add(raw.qitemId)
      invariant(Number.isSafeInteger(raw.ordinal) && Number(raw.ordinal) >= 1, `${label} 的序号无效`)
      invariant(iso(raw.createdAt) && iso(raw.updatedAt), `${label} 的时间无效`)
      validateModel(raw.model, label)
      invariant(raw.seat === undefined || (object(raw.seat) && text(raw.seat.rigId) && text(raw.seat.nodeId) && text(raw.seat.seat) && text(raw.seat.session)), `${label} 的 Seat 快照无效`)
      validateLifecycle(raw.lifecycle, label)
    }
    for (const raw of node.approvals) {
      invariant(object(raw) && text(raw.id) && ['pending', 'approved', 'rejected'].includes(String(raw.state)) && iso(raw.requestedAt), '审批记录已损坏')
      invariant(raw.decidedAt === undefined || iso(raw.decidedAt), '审批时间已损坏')
      invariant(raw.note === undefined || typeof raw.note === 'string', '审批说明已损坏')
    }
  }
  if (value.pause !== undefined)
    invariant(object(value.pause) && iso(value.pause.at) && (value.pause.reason === undefined || typeof value.pause.reason === 'string'), '暂停记录已损坏')
  if (value.cancellation !== undefined)
    invariant(object(value.cancellation) && iso(value.cancellation.at) && text(value.cancellation.reason), '取消记录已损坏')
  return value as unknown as WorkflowRunRuntime
}

function validateSnapshot(value: unknown): RunConfigurationSnapshot {
  invariant(object(value) && text(value.capturedAt) && iso(value.capturedAt), '运行配置快照已损坏')
  invariant(digest(value.revision) && text(value.workflowId), '运行配置快照缺少修订')
  invariant(object(value.workflow), '运行工作流快照已损坏')
  const rawWorkflow = value.workflow as unknown as Record<string, unknown>
  invariant(text(rawWorkflow.path, 300) && typeof rawWorkflow.source === 'string' && digest(rawWorkflow.revision), '运行工作流快照字段无效')
  invariant(sha256(rawWorkflow.source) === rawWorkflow.revision, '运行工作流快照哈希不匹配')
  let workflow
  try {
    workflow = validateWorkflowDefinition(rawWorkflow.definition)
  } catch {
    throw new WorkflowStoreError('运行工作流快照定义已损坏', 'invalid_stored_data')
  }
  invariant(workflow.id === value.workflowId, '运行工作流快照编号不一致')
  invariant(Array.isArray(value.agents) && value.agents.length > 0, '运行 Agent 快照已损坏')
  const referenced = new Set(workflow.nodes.map((node) => node.agent))
  const seen = new Set<string>()
  for (const raw of value.agents) {
    invariant(object(raw) && typeof raw.source === 'string' && digest(raw.definitionRevision) && object(raw.prompt), '运行 Agent 快照字段无效')
    invariant(sha256(raw.source) === raw.definitionRevision, '运行 Agent 快照哈希不匹配')
    let definition: AgentDefinition
    try {
      definition = validateAgentDefinition(raw.definition)
    } catch {
      throw new WorkflowStoreError('运行 Agent 快照定义已损坏', 'invalid_stored_data')
    }
    invariant(referenced.has(definition.id) && !seen.has(definition.id), '运行 Agent 快照与工作流不一致')
    seen.add(definition.id)
    invariant(text(raw.prompt.path, 300) && typeof raw.prompt.source === 'string' && digest(raw.prompt.revision), '运行 Prompt 快照字段无效')
    invariant(raw.prompt.path === definition.prompt.file, '运行 Prompt 路径不一致')
    invariant(sha256(raw.prompt.source) === raw.prompt.revision, '运行 Prompt 快照哈希不匹配')
  }
  invariant(seen.size === referenced.size, '运行 Agent 快照不完整')
  invariant(Array.isArray(value.schemas), '运行 Schema 快照已损坏')
  for (const schema of value.schemas) {
    invariant(object(schema) && text(schema.path, 300) && typeof schema.source === 'string' && digest(schema.revision), '运行 Schema 快照字段无效')
    invariant(sha256(schema.source) === schema.revision, '运行 Schema 快照哈希不匹配')
    try { JSON.parse(schema.source) } catch { throw new WorkflowStoreError('运行 Schema 快照不是合法 JSON', 'invalid_stored_data') }
  }
  try {
    compileWorkflow(
      workflow,
      seen,
      new Set(value.schemas.map((schema) => String((schema as Record<string, unknown>).path))),
    )
  } catch {
    throw new WorkflowStoreError('运行配置快照工作流无法编译', 'invalid_stored_data')
  }
  return value as unknown as RunConfigurationSnapshot
}

function validateBinding(value: unknown): WorkflowNodeBinding {
  invariant(object(value), '节点绑定已损坏')
  invariant(text(value.nodeId) && text(value.agentId) && digest(value.definitionRevision), '节点绑定身份无效')
  invariant(text(value.promptPath, 300) && digest(value.promptRevision), '节点 Prompt 绑定无效')
  invariant(typeof value.promptSource === 'string' && sha256(value.promptSource) === value.promptRevision, '节点 Prompt 快照哈希不匹配')
  invariant(typeof value.promptBody === 'string' && digest(value.promptDigest) && sha256(value.promptBody) === value.promptDigest, '节点正文摘要不匹配')
  const model = validateModel(value.model, `节点 ${value.nodeId}`)
  invariant(object(value.inputs), '节点输入已损坏')
  const inputs: Record<string, string> = {}
  for (const [key, item] of Object.entries(value.inputs)) {
    invariant(/^[a-z][a-z0-9_-]*$/i.test(key) && typeof item === 'string' && item.length <= 64 * 1024 && !item.includes('\0'), '节点输入无效')
    inputs[key] = item
  }
  invariant(digest(value.requestDigest), '节点请求摘要无效')
  const expected = workflowRequestDigest({
    nodeId: value.nodeId,
    agentId: value.agentId,
    definitionRevision: value.definitionRevision,
    promptRevision: value.promptRevision,
    promptDigest: value.promptDigest,
    promptBody: value.promptBody,
    model,
    inputs,
  })
  invariant(expected === value.requestDigest, '节点请求摘要不匹配')
  return value as unknown as WorkflowNodeBinding
}

function bindingJson(binding: WorkflowNodeBinding) {
  const inputs = Object.fromEntries(Object.entries(binding.inputs).sort(([a], [b]) => a.localeCompare(b)))
  return JSON.stringify({ ...binding, inputs })
}

export class WorkflowStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        rig_id TEXT NOT NULL,
        rig_name TEXT NOT NULL,
        runtime TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        runtime_json TEXT NOT NULL,
        recovery_error TEXT
      );
      CREATE TABLE IF NOT EXISTS node_bindings (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        PRIMARY KEY (run_id, node_id)
      );
      CREATE TABLE IF NOT EXISTS node_attempts (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        qitem_id TEXT NOT NULL,
        descriptor_json TEXT NOT NULL,
        recovery_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, attempt_id),
        UNIQUE (run_id, qitem_id)
      );
      CREATE TABLE IF NOT EXISTS dispatch_records (
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        state TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (run_id, attempt_id),
        FOREIGN KEY (run_id, attempt_id) REFERENCES node_attempts(run_id, attempt_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS run_actions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS run_actions_order ON run_actions(run_id, occurred_at);
      CREATE TABLE IF NOT EXISTS consumed_actions (
        action_id TEXT PRIMARY KEY REFERENCES run_actions(id) ON DELETE CASCADE,
        consumed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        request_digest TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
      CREATE TABLE IF NOT EXISTS run_workspace_plans (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        plan_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attempt_workspaces (
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT,
        base_commit TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, attempt_id),
        FOREIGN KEY (run_id, attempt_id) REFERENCES node_attempts(run_id, attempt_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS workspace_leases (
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT,
        state TEXT NOT NULL CHECK (state IN ('active', 'released')),
        acquired_at TEXT NOT NULL,
        released_at TEXT,
        PRIMARY KEY (run_id, attempt_id),
        FOREIGN KEY (run_id, attempt_id) REFERENCES attempt_workspaces(run_id, attempt_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS artifact_manifests (
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        head TEXT NOT NULL,
        path TEXT NOT NULL,
        digest TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (run_id, attempt_id),
        FOREIGN KEY (run_id, attempt_id) REFERENCES node_attempts(run_id, attempt_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS verification_results (
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (verdict IN ('accepted', 'rejected')),
        checks_json TEXT NOT NULL,
        message TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        manifest_digest TEXT,
        commands_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (run_id, attempt_id),
        FOREIGN KEY (run_id, attempt_id) REFERENCES node_attempts(run_id, attempt_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS integration_results (
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
        commit_id TEXT,
        conflicts_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (run_id, attempt_id),
        FOREIGN KEY (run_id, attempt_id) REFERENCES node_attempts(run_id, attempt_id) ON DELETE CASCADE
      );
    `)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Resolve an idempotent request without mutating the database. Callers use
   * this before reading current configuration or externally resolved values,
   * so a replay always returns the response frozen with the original commit.
   */
  replayIdempotency<T>(idempotency?: IdempotencyInput<T>): RunCommitResult<T> | undefined {
    if (!idempotency) return undefined
    invariant(text(idempotency.scope) && text(idempotency.key, 160) && digest(idempotency.requestDigest), '幂等请求无效')
    const row = this.db.prepare('SELECT * FROM idempotency WHERE scope=? AND key=?').get(idempotency.scope, idempotency.key)
    if (!row) return undefined
    if (row.request_digest !== idempotency.requestDigest)
      throw new WorkflowStoreError('幂等键已用于不同请求', 'idempotency_conflict')
    return {
      record: this.getRun(String(row.run_id)),
      replayed: true,
      response: safeParse(String(row.response_json), '幂等响应') as T,
      statusCode: Number(row.status_code),
    }
  }

  private saveIdempotency<T>(idempotency: IdempotencyInput<T>, record: WorkflowRunRecord, response: T, at: string) {
    this.db
      .prepare('INSERT INTO idempotency(scope,key,run_id,request_digest,status_code,response_json,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(idempotency.scope, idempotency.key, record.id, idempotency.requestDigest, idempotency.statusCode, JSON.stringify(response), at)
  }

  /**
   * Freeze the response of a request that changed no run lifecycle state.
   * This never touches the run revision: a no-op must not invent a commit.
   */
  rememberIdempotency<T>(runId: string, idempotency: IdempotencyInput<T>, at: string): T {
    return this.transaction(() => {
      const replay = this.replayIdempotency(idempotency)
      if (replay) return replay.response as T
      invariant(iso(at), '操作时间无效')
      const record = this.getRun(runId)
      const response = idempotency.response(record)
      this.saveIdempotency(idempotency, record, response, at)
      return response
    })
  }

  createRun<T = unknown>(
    input: NewWorkflowRun,
    idempotency?: IdempotencyInput<T>,
  ): RunCommitResult<T> {
    return this.transaction(() => {
      const replay = this.replayIdempotency(idempotency)
      if (replay) return replay
      const snapshot = validateSnapshot(input.snapshot)
      const runtime = validateRuntime(input.runtimeState, input.id)
      invariant(text(input.id, 70) && text(input.projectId) && text(input.projectPath, 4096), '运行身份无效')
      invariant(text(input.rigId) && text(input.rigName) && ['codex', 'claude-code', 'pi'].includes(input.runtime), '运行环境无效')
      invariant(iso(input.createdAt), '运行创建时间无效')
      invariant(runtime.workflow.id === snapshot.workflow.definition.id, '运行状态与配置快照工作流不一致')
      invariant(input.bindings.length === snapshot.workflow.definition.nodes.length, '节点绑定数量无效')
      const byNode = new Map<string, WorkflowNodeBinding>()
      for (const binding of input.bindings) {
        const checked = validateBinding(binding)
        invariant(!byNode.has(checked.nodeId), '节点绑定重复')
        byNode.set(checked.nodeId, checked)
      }
      for (const node of snapshot.workflow.definition.nodes) {
        const binding = byNode.get(node.id)
        invariant(binding?.agentId === node.agent, '节点绑定与工作流不一致')
        const agent = snapshot.agents.find((item) => item.definition.id === node.agent)
        invariant(agent?.definitionRevision === binding.definitionRevision, '节点 Agent 快照不一致')
        invariant(agent.prompt.path === binding.promptPath && agent.prompt.source === binding.promptSource && agent.prompt.revision === binding.promptRevision, '节点 Prompt 快照不一致')
      }
      let workspacePlan: WorkspacePlan | undefined
      if (input.workspacePlan !== undefined) {
        try {
          workspacePlan = validateWorkspacePlan(input.workspacePlan, {
            runId: input.id,
            nodes: snapshot.workflow.definition.nodes.map((node) => ({
              id: node.id,
              workspace: node.workspace,
            })),
          })
        } catch {
          throw new WorkflowStoreError('运行工作区计划与冻结工作流不一致', 'invalid_request')
        }
      }
      this.db.prepare(`INSERT INTO runs(
        id,project_id,project_path,rig_id,rig_name,runtime,revision,created_at,updated_at,snapshot_json,runtime_json,recovery_error
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
        input.id, input.projectId, input.projectPath, input.rigId, input.rigName, input.runtime,
        1, input.createdAt, input.createdAt, JSON.stringify(snapshot), JSON.stringify(runtime),
      )
      const insertBinding = this.db.prepare('INSERT INTO node_bindings(run_id,node_id,binding_json) VALUES(?,?,?)')
      for (const node of snapshot.workflow.definition.nodes)
        insertBinding.run(input.id, node.id, bindingJson(byNode.get(node.id)!))
      if (workspacePlan) {
        this.db.prepare('INSERT INTO run_workspace_plans(run_id,plan_json,created_at) VALUES(?,?,?)').run(
          input.id, JSON.stringify(workspacePlan), input.createdAt,
        )
      }
      const record = this.getRun(input.id)
      let response: T | undefined
      if (idempotency) {
        response = idempotency.response(record)
        this.saveIdempotency(idempotency, record, response, input.createdAt)
      }
      return { record, replayed: false, ...(response === undefined ? {} : { response }), ...(idempotency ? { statusCode: idempotency.statusCode } : {}) }
    })
  }

  getRun(id: string): WorkflowRunRecord {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id)
    if (!row) throw new WorkflowStoreError('运行不存在', 'run_not_found')
    const snapshot = validateSnapshot(safeParse(String(row.snapshot_json), '运行配置快照'))
    const runtimeState = validateRuntime(safeParse(String(row.runtime_json), '运行状态'), id)
    invariant(Number.isSafeInteger(row.revision) && Number(row.revision) >= 1, '运行修订无效')
    invariant(iso(row.created_at) && iso(row.updated_at), '运行时间无效')
    const bindings = this.db
      .prepare('SELECT binding_json FROM node_bindings WHERE run_id=?')
      .all(id)
      .map((binding) => validateBinding(safeParse(String(binding.binding_json), '节点绑定')))
    const order = new Map(snapshot.workflow.definition.nodes.map((node, index) => [node.id, index]))
    bindings.sort((left, right) => (order.get(left.nodeId) ?? 0) - (order.get(right.nodeId) ?? 0))
    const planRow = this.db.prepare('SELECT plan_json FROM run_workspace_plans WHERE run_id=?').get(id)
    const workspacePlan = planRow
      ? validateStoredWorkspacePlan(safeParse(String(planRow.plan_json), '运行工作区计划'), id, runtimeState)
      : undefined
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      projectPath: String(row.project_path),
      rigId: String(row.rig_id),
      rigName: String(row.rig_name),
      runtime: String(row.runtime),
      revision: Number(row.revision),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      snapshot,
      bindings,
      runtimeState,
      ...(workspacePlan === undefined ? {} : { workspacePlan }),
      ...(row.recovery_error == null ? {} : { recoveryError: String(row.recovery_error) }),
    }
  }

  getRuntime(id: string) {
    return this.getRun(id).runtimeState
  }

  listRuns(): WorkflowRunRecord[] {
    return this.db
      .prepare('SELECT id FROM runs ORDER BY updated_at DESC, rowid DESC')
      .all()
      .map((row) => this.getRun(String(row.id)))
  }

  listActiveRuns(): WorkflowRunRecord[] {
    return this.listRuns().filter((record) => isOpenRun(record.runtimeState))
  }

  projectHasOpenRuns(projectId: string): boolean {
    return this.listRuns().some((record) => record.projectId === projectId && isOpenRun(record.runtimeState))
  }

  commitRun<T = unknown>(input: RunCommit<T>): RunCommitResult<T> {
    return this.transaction(() => {
      const replay = this.replayIdempotency(input.idempotency)
      if (replay) return replay
      const current = this.getRun(input.runId)
      if (current.revision !== input.expectedRevision)
        throw new WorkflowStoreError('运行已被其他操作更新，请重新读取后再试', 'revision_conflict')
      const runtime = input.runtimeState === undefined
        ? current.runtimeState
        : validateRuntime(input.runtimeState, input.runId)
      let verified: ReturnType<typeof validateArtifactVerification> | undefined
      if (input.verification) {
        const attempt = this.getAttempt(input.runId, input.verification.attemptId)
        try { verified = validateArtifactVerification(input.verification.result, '待写入的验收结果') }
        catch (error) {
          if (error instanceof WorkflowStoreError && error.code === 'invalid_request') throw error
          throw new WorkflowStoreError('待写入的验收结果无效', 'invalid_request')
        }
        const lifecycle = runtime.nodes[attempt.nodeId]?.attempts
          .find((item) => item.id === input.verification!.attemptId)?.lifecycle
        invariant(
          lifecycle && (lifecycle.stage === 'accepted' || lifecycle.stage === 'rejected') &&
            lifecycle.stage === verified.verification.verdict &&
            canonical(lifecycle.verification) === canonical(verified.verification),
          '运行验收状态与持久化验收结果不一致',
        )
        if (verified.manifest) {
          invariant(
            verified.manifest.runId === input.runId && verified.manifest.nodeId === attempt.nodeId &&
              verified.manifest.attemptId === attempt.attemptId,
            '产物 manifest 不属于当前运行尝试',
          )
          const definition = runtime.workflow.nodes.find((node) => node.id === attempt.nodeId)
          if (verified.verification.verdict === 'accepted' && definition?.workspace === 'isolated-write')
            invariant(verified.manifest.commit !== current.workspacePlan?.baseCommit, '写入节点没有产生可验收的提交')
        }
      }
      let integrated: ReturnType<typeof validateIntegrationResult> | undefined
      if (input.integration) {
        if (!iso(input.integration.at))
          throw new WorkflowStoreError('集成时间无效', 'invalid_request')
        const attempt = this.getAttempt(input.runId, input.integration.attemptId)
        const definition = runtime.workflow.nodes.find((node) => node.id === attempt.nodeId)
        invariant(definition?.workspace === 'integrate', '只有集成节点可以记录集成结果')
        try { integrated = validateIntegrationResult(input.integration.result, '待写入的集成结果') }
        catch (error) {
          if (error instanceof WorkflowStoreError && error.code === 'invalid_request') throw error
          throw new WorkflowStoreError('待写入的集成结果无效', 'invalid_request')
        }
      }
      const at = input.action?.at ?? input.integration?.at ?? input.verification?.result.verification.checkedAt ?? new Date().toISOString()
      if (!iso(at)) throw new WorkflowStoreError('操作时间无效', 'invalid_request')
      const nextRevision = current.revision + 1
      const changed = this.db.prepare(`UPDATE runs SET revision=?, updated_at=?, runtime_json=?, recovery_error=? WHERE id=? AND revision=?`).run(
        nextRevision,
        at,
        JSON.stringify(runtime),
        input.recoveryError === undefined ? current.recoveryError ?? null : input.recoveryError,
        input.runId,
        input.expectedRevision,
      )
      if (Number(changed.changes) !== 1) throw new WorkflowStoreError('运行修订冲突', 'revision_conflict')
      if (input.attemptRecovery) {
        const attempt = this.db.prepare('SELECT descriptor_json FROM node_attempts WHERE run_id=? AND attempt_id=?').get(input.runId, input.attemptRecovery.attemptId)
        if (!attempt) throw new WorkflowStoreError('尝试不存在', 'attempt_not_found')
        const updated = this.db.prepare('UPDATE node_attempts SET recovery_error=?, updated_at=? WHERE run_id=? AND attempt_id=?').run(
          input.attemptRecovery.error ?? null, at, input.runId, input.attemptRecovery.attemptId,
        )
        invariant(Number(updated.changes) === 1, '尝试恢复状态更新失败')
      }
      if (input.verification && verified) {
        const attempt = this.getAttempt(input.runId, input.verification.attemptId)
        if (verified.manifest) {
          if (!verified.manifestDigest)
            throw new WorkflowStoreError('产物 manifest 缺少摘要', 'invalid_request')
          const manifestJson = JSON.stringify(verified.manifest)
          const existing = this.db.prepare(
            'SELECT * FROM artifact_manifests WHERE run_id=? AND attempt_id=?',
          ).get(input.runId, attempt.attemptId)
          if (existing) {
            if (
              existing.node_id !== attempt.nodeId || existing.head !== verified.manifest.commit ||
              existing.path !== verified.manifestPath || existing.digest !== verified.manifestDigest ||
              existing.manifest_json !== manifestJson
            ) throw new WorkflowStoreError('同一尝试的产物 manifest 不可变更', 'invalid_request')
          } else {
            this.db.prepare(`INSERT INTO artifact_manifests(
              run_id,attempt_id,node_id,head,path,digest,manifest_json,recorded_at
            ) VALUES(?,?,?,?,?,?,?,?)`).run(
              input.runId, attempt.attemptId, attempt.nodeId, verified.manifest.commit,
              verified.manifestPath, verified.manifestDigest, manifestJson, at,
            )
          }
        }
        const checksJson = JSON.stringify(verified.verification.checks)
        const commandsJson = JSON.stringify(verified.commands)
        const existing = this.db.prepare(
          'SELECT * FROM verification_results WHERE run_id=? AND attempt_id=?',
        ).get(input.runId, attempt.attemptId)
        if (existing) {
          if (
            existing.verdict !== verified.verification.verdict || existing.checks_json !== checksJson ||
            existing.message !== verified.verification.message || existing.checked_at !== verified.verification.checkedAt ||
            existing.manifest_digest !== (verified.manifestDigest ?? null) || existing.commands_json !== commandsJson
          ) throw new WorkflowStoreError('同一尝试的验收结论不可变更', 'invalid_request')
        } else {
          this.db.prepare(`INSERT INTO verification_results(
            run_id,attempt_id,verdict,checks_json,message,checked_at,manifest_digest,commands_json,recorded_at
          ) VALUES(?,?,?,?,?,?,?,?,?)`).run(
            input.runId, attempt.attemptId, verified.verification.verdict,
            checksJson, verified.verification.message, verified.verification.checkedAt,
            verified.manifestDigest ?? null, commandsJson, at,
          )
        }
      }
      if (input.integration && integrated) {
        const conflictsJson = JSON.stringify(integrated.conflicts)
        const existing = this.db.prepare(
          'SELECT * FROM integration_results WHERE run_id=? AND attempt_id=?',
        ).get(input.runId, input.integration.attemptId)
        if (existing) {
          if (
            existing.ok !== (integrated.ok ? 1 : 0) || existing.commit_id !== (integrated.commit ?? null) ||
            existing.conflicts_json !== conflictsJson
          ) throw new WorkflowStoreError('同一尝试的集成结果不可变更', 'invalid_request')
        } else {
          this.db.prepare(`INSERT INTO integration_results(
            run_id,attempt_id,ok,commit_id,conflicts_json,recorded_at
          ) VALUES(?,?,?,?,?,?)`).run(
            input.runId, input.integration.attemptId, integrated.ok ? 1 : 0,
            integrated.commit ?? null, conflictsJson, input.integration.at,
          )
        }
      }
      if (input.action) {
        invariant(text(input.action.kind, 80), '操作类型无效')
        this.db.prepare('INSERT INTO run_actions(id,run_id,kind,payload_json,occurred_at) VALUES(?,?,?,?,?)').run(
          input.action.id ?? randomUUID(), input.runId, input.action.kind, JSON.stringify(input.action.payload), at,
        )
      }
      const record = this.getRun(input.runId)
      let response: T | undefined
      if (input.idempotency) {
        response = input.idempotency.response(record)
        this.saveIdempotency(input.idempotency, record, response, at)
      }
      return { record, replayed: false, ...(response === undefined ? {} : { response }), ...(input.idempotency ? { statusCode: input.idempotency.statusCode } : {}) }
    })
  }

  /** Persist the attempt and its immutable native descriptor before any external write. */
  beginAttempt(input: {
    runId: string
    expectedRevision: number
    runtimeState: WorkflowRunRuntime
    descriptor: NativeAttemptDescriptor
    workspace?: AttemptWorkspace
    retryActionId?: string
    supersededRetryActionIds?: string[]
    at: string
  }): WorkflowRunRecord {
    const descriptor = input.descriptor
    return this.transaction(() => {
      const current = this.getRun(input.runId)
      if (current.revision !== input.expectedRevision)
        throw new WorkflowStoreError('运行已被其他操作更新，请重新读取后再试', 'revision_conflict')
      const runtime = validateRuntime(input.runtimeState, input.runId)
      try { validateNativeAttemptDescriptor(descriptor) }
      catch { throw new WorkflowStoreError('原生尝试描述无效', 'invalid_request') }
      const attempt = runtime.nodes[descriptor.nodeId]?.attempts.find((item) => item.id === descriptor.attemptId)
      if (!attempt || attempt.qitemId !== descriptor.qitemId || attempt.agentId !== descriptor.agentId || descriptor.runId !== input.runId || descriptor.projectId !== current.projectId || descriptor.projectPath !== current.projectPath || descriptor.rigId !== current.rigId || descriptor.rigName !== current.rigName || descriptor.runtime !== current.runtime)
        throw new WorkflowStoreError('原生描述与运行尝试不一致', 'invalid_request')
      let workspace: AttemptWorkspace | undefined
      if (current.workspacePlan) {
        if (!input.workspace) throw new WorkflowStoreError('阶段 7 运行尝试缺少受控工作区', 'invalid_request')
        try {
          workspace = validateAttemptWorkspace(
            input.workspace,
            current.workspacePlan,
            descriptor.nodeId,
            descriptor.attemptId,
          )
        } catch {
          throw new WorkflowStoreError('尝试工作区与冻结运行计划不一致', 'invalid_request')
        }
        if (descriptor.workspacePath !== workspace.path)
          throw new WorkflowStoreError('原生描述的工作目录与尝试工作区不一致', 'invalid_request')
      } else {
        if (input.workspace !== undefined || descriptor.workspacePath !== undefined)
          throw new WorkflowStoreError('旧版运行不能附加隔离工作区', 'invalid_request')
      }
      if (input.retryActionId !== undefined) {
        const ids = [...new Set([input.retryActionId, ...(input.supersededRetryActionIds ?? [])])]
        for (const actionId of ids) {
          const action = this.db
            .prepare('SELECT kind FROM run_actions WHERE id=? AND run_id=?')
            .get(actionId, input.runId)
          if (!action || action.kind !== 'retry')
            throw new WorkflowStoreError('重试操作不存在或类型无效', 'invalid_request')
          if (this.db.prepare('SELECT 1 FROM consumed_actions WHERE action_id=?').get(actionId))
            throw new WorkflowStoreError('重试操作已被消费', 'idempotency_conflict')
        }
      }
      invariant(iso(input.at), '尝试时间无效')
      const updated = this.db.prepare(`UPDATE runs SET revision=?,updated_at=?,runtime_json=?,recovery_error=NULL WHERE id=? AND revision=?`).run(
        current.revision + 1, input.at, JSON.stringify(runtime), input.runId, input.expectedRevision,
      )
      if (Number(updated.changes) !== 1) throw new WorkflowStoreError('运行修订冲突', 'revision_conflict')
      try {
        this.db.prepare(`INSERT INTO node_attempts(run_id,attempt_id,node_id,qitem_id,descriptor_json,recovery_error,created_at,updated_at)
          VALUES(?,?,?,?,?,NULL,?,?)`).run(
          input.runId, descriptor.attemptId, descriptor.nodeId, descriptor.qitemId, JSON.stringify(descriptor), input.at, input.at,
        )
        this.db.prepare('INSERT INTO dispatch_records(run_id,attempt_id,state,recorded_at) VALUES(?,?,?,?)').run(
          input.runId, descriptor.attemptId, 'dispatching', input.at,
        )
        if (workspace) {
          this.db.prepare(`INSERT INTO attempt_workspaces(
            run_id,attempt_id,path,branch,base_commit,created_at
          ) VALUES(?,?,?,?,?,?)`).run(
            input.runId, descriptor.attemptId, workspace.path, workspace.branch ?? null,
            workspace.baseCommit, input.at,
          )
          this.db.prepare(`INSERT INTO workspace_leases(
            run_id,attempt_id,path,branch,state,acquired_at,released_at
          ) VALUES(?,?,?,?,?,?,NULL)`).run(
            input.runId, descriptor.attemptId, workspace.path, workspace.branch ?? null,
            'active', input.at,
          )
        }
        if (input.retryActionId !== undefined) {
          const insertConsumed = this.db.prepare(
            'INSERT INTO consumed_actions(action_id,consumed_at) VALUES(?,?)',
          )
          for (const actionId of new Set([
            input.retryActionId,
            ...(input.supersededRetryActionIds ?? []),
          ])) insertConsumed.run(actionId, input.at)
        }
      } catch (error) {
        if (String(error).includes('UNIQUE')) throw new WorkflowStoreError('尝试或队列编号已存在', 'invalid_request')
        throw error
      }
      return this.getRun(input.runId)
    })
  }

  getAttempt(runId: string, attemptId: string): WorkflowAttemptRecord {
    const row = this.db.prepare('SELECT * FROM node_attempts WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
    if (!row) throw new WorkflowStoreError('尝试不存在', 'attempt_not_found')
    const run = this.getRun(runId)
    let descriptor: NativeAttemptDescriptor
    try {
      descriptor = safeParse(String(row.descriptor_json), '原生尝试描述') as NativeAttemptDescriptor
      validateNativeAttemptDescriptor(descriptor)
    } catch (error) {
      if (error instanceof WorkflowStoreError) throw error
      throw new WorkflowStoreError('原生尝试描述已损坏', 'invalid_stored_data')
    }
    invariant(row.run_id === runId && row.attempt_id === descriptor.attemptId && row.node_id === descriptor.nodeId && row.qitem_id === descriptor.qitemId, '尝试索引与描述不一致')
    const workspaceRow = this.db.prepare('SELECT * FROM attempt_workspaces WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
    let workspace: AttemptWorkspace | undefined
    if (workspaceRow) {
      if (!run.workspacePlan) invariant(false, '旧版运行包含意外的隔离工作区记录')
      try {
        workspace = validateAttemptWorkspace({
          path: String(workspaceRow.path),
          ...(workspaceRow.branch == null ? {} : { branch: String(workspaceRow.branch) }),
          baseCommit: String(workspaceRow.base_commit),
        }, run.workspacePlan, descriptor.nodeId, attemptId)
      } catch {
        throw new WorkflowStoreError('持久化的尝试工作区已损坏', 'invalid_stored_data')
      }
    } else if (run.workspacePlan) {
      invariant(false, '阶段 7 尝试缺少持久化工作区')
    }
    let workspaceLease: WorkspaceLeaseRecord | undefined
    if (workspace) {
      const lease = this.db.prepare('SELECT * FROM workspace_leases WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
      invariant(lease, '尝试缺少工作区租约')
      invariant(
        lease.run_id === runId && lease.attempt_id === attemptId && lease.path === workspace.path &&
          (lease.branch == null ? undefined : String(lease.branch)) === workspace.branch &&
          (lease.state === 'active' || lease.state === 'released') && iso(lease.acquired_at) &&
          (lease.released_at == null || iso(lease.released_at)),
        '尝试工作区租约已损坏',
      )
      if (lease.state === 'active') invariant(lease.released_at == null, '活动工作区租约包含释放时间')
      if (lease.state === 'released') invariant(iso(lease.released_at), '已释放工作区租约缺少释放时间')
      workspaceLease = {
        runId,
        attemptId,
        path: String(lease.path),
        ...(lease.branch == null ? {} : { branch: String(lease.branch) }),
        state: lease.state,
        acquiredAt: String(lease.acquired_at),
        ...(lease.released_at == null ? {} : { releasedAt: String(lease.released_at) }),
      }
    }
    return {
      runId,
      attemptId,
      nodeId: descriptor.nodeId,
      descriptor,
      ...(workspace === undefined ? {} : { workspace }),
      ...(workspaceLease === undefined ? {} : { workspaceLease }),
      ...(row.recovery_error == null ? {} : { recoveryError: String(row.recovery_error) }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }

  listAttempts(runId: string): WorkflowAttemptRecord[] {
    return this.db
      .prepare('SELECT attempt_id FROM node_attempts WHERE run_id=? ORDER BY created_at, rowid')
      .all(runId)
      .map((row) => this.getAttempt(runId, String(row.attempt_id)))
  }

  getArtifactManifest(runId: string, attemptId: string): ArtifactManifestRecord | undefined {
    this.getAttempt(runId, attemptId)
    const row = this.db.prepare('SELECT * FROM artifact_manifests WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
    if (!row) return undefined
    let manifest: ArtifactManifest
    try { manifest = validateArtifactManifest(safeParse(String(row.manifest_json), '产物 manifest')) }
    catch { throw new WorkflowStoreError('持久化的产物 manifest 已损坏', 'invalid_stored_data') }
    invariant(
      row.run_id === runId && row.attempt_id === attemptId && row.node_id === manifest.nodeId &&
        row.head === manifest.commit && row.path === String(row.path) && digest(row.digest) && iso(row.recorded_at) &&
        manifest.runId === runId && manifest.attemptId === attemptId,
      '产物 manifest 索引已损坏',
    )
    return {
      runId,
      attemptId,
      nodeId: manifest.nodeId,
      head: manifest.commit,
      path: String(row.path),
      digest: String(row.digest),
      manifest,
      recordedAt: String(row.recorded_at),
    }
  }

  getVerification(runId: string, attemptId: string): VerificationRecord | undefined {
    this.getAttempt(runId, attemptId)
    const row = this.db.prepare('SELECT * FROM verification_results WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
    if (!row) return undefined
    invariant(row.verdict === 'accepted' || row.verdict === 'rejected', '持久化验收结论已损坏')
    const checks = safeParse(String(row.checks_json), '验收检查')
    invariant(Array.isArray(checks) && checks.length <= 64 && checks.every((item) => typeof item === 'string' && item.length <= 1024), '持久化验收检查已损坏')
    invariant(iso(row.checked_at) && iso(row.recorded_at), '持久化验收时间已损坏')
    invariant(row.manifest_digest == null || digest(row.manifest_digest), '持久化验收摘要已损坏')
    let commands: VerifiedArtifactCommand[]
    try { commands = validateVerifiedCommands(safeParse(String(row.commands_json), '验收命令'), '持久化验收') }
    catch (error) {
      if (error instanceof WorkflowStoreError) throw error
      throw new WorkflowStoreError('持久化验收命令已损坏', 'invalid_stored_data')
    }
    return {
      runId,
      attemptId,
      verification: {
        verdict: row.verdict,
        checkedAt: String(row.checked_at),
        checks: [...checks],
        message: String(row.message),
      },
      ...(row.manifest_digest == null ? {} : { manifestDigest: String(row.manifest_digest) }),
      commands,
      recordedAt: String(row.recorded_at),
    }
  }

  getIntegration(runId: string, attemptId: string): IntegrationRecord | undefined {
    this.getAttempt(runId, attemptId)
    const row = this.db.prepare('SELECT * FROM integration_results WHERE run_id=? AND attempt_id=?').get(runId, attemptId)
    if (!row) return undefined
    invariant((row.ok === 0 || row.ok === 1) && iso(row.recorded_at), '持久化集成结果已损坏')
    let conflicts: string[]
    try { conflicts = validateConflictPaths(safeParse(String(row.conflicts_json), '集成冲突'), '持久化集成') }
    catch (error) {
      if (error instanceof WorkflowStoreError) throw error
      throw new WorkflowStoreError('持久化集成冲突已损坏', 'invalid_stored_data')
    }
    let result: IntegrationResult
    try {
      result = validateIntegrationResult({
        ok: row.ok === 1,
        ...(row.commit_id == null ? {} : { commit: String(row.commit_id) }),
        conflicts,
      }, '持久化集成')
    } catch (error) {
      if (error instanceof WorkflowStoreError) throw error
      throw new WorkflowStoreError('持久化集成结果已损坏', 'invalid_stored_data')
    }
    return { runId, attemptId, result, recordedAt: String(row.recorded_at) }
  }

  listActions(runId: string): WorkflowActionRecord[] {
    this.getRun(runId)
    return this.db
      .prepare(`SELECT run_actions.*, consumed_actions.consumed_at
        FROM run_actions LEFT JOIN consumed_actions ON consumed_actions.action_id=run_actions.id
        WHERE run_actions.run_id=? ORDER BY run_actions.occurred_at, run_actions.rowid`)
      .all(runId)
      .map((row) => ({
        id: String(row.id), runId, kind: String(row.kind),
        payload: safeParse(String(row.payload_json), '运行操作'),
        at: String(row.occurred_at),
        ...(row.consumed_at == null ? {} : { consumedAt: String(row.consumed_at) }),
      }))
  }
}

export function isOpenRun(runtime: WorkflowRunRuntime) {
  const view = inspectWorkflowRun(runtime)
  return view.inFlight > 0 || !['completed', 'cancelled'].includes(view.status)
}

export function workflowRunStatus(runtime: WorkflowRunRuntime): WorkflowRunStatus {
  return inspectWorkflowRun(runtime).status
}
