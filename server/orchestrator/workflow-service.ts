import { createHash, randomUUID } from 'node:crypto'
import type {
  RunAgentSnapshot,
  RunConfigurationSnapshot,
  WorkflowNode,
} from '../../shared/configuration.ts'
import type { AgentModelBinding, AgentModelSelection } from '../../shared/providers.ts'
import type { WorkflowNodeAttempt, WorkflowNodeState } from '../../shared/workflow-runtime.ts'
import {
  canRetryWorkflowNode,
  createWorkflowRun,
  decideWorkflowApproval,
  inspectWorkflowRun,
  pauseWorkflowRun,
  resumeWorkflowRun,
  cancelWorkflowRun,
  WorkflowTransitionError,
  type WorkflowApproval,
  type WorkflowRunRuntime,
} from '../../shared/workflow-runtime.ts'
import type { ConfigurationRegistry } from '../configuration/registry.ts'
import { renderPrompt, validateVariableName } from '../configuration/template.ts'
import type { ProviderService } from '../provider-service.ts'
import type { Projects } from '../projects.ts'
import type { RuntimeId } from '../runtime-launch-plan.ts'
import { planModel } from '../tokeneater/model-planner.ts'
import type { ModelCandidate, ModelCapability } from '../tokeneater/types.ts'
import type { Workspaces } from '../workspaces.ts'
import type { NativeAttemptDescriptor } from './native-attempt.ts'
import type { WorkflowScheduler } from './workflow-scheduler.ts'
import { GitWorkspaceError, type GitWorkspaceManager } from './git-workspace.ts'
import {
  workflowRequestDigest,
  WorkflowStoreError,
  type IdempotencyInput,
  type WorkflowNodeBinding,
  type WorkflowRunRecord,
  type WorkflowStore,
} from './workflow-store.ts'

export const defaultWorkflowConcurrency = 2
export const minimumConcurrency = 1
export const maximumConcurrency = 20

const workflowRuntimes = new Set<RuntimeId>(['codex', 'claude-code', 'pi'])
const maximumVariables = 64
const maximumVariableBytes = 16 * 1024
const maximumVariableTotalBytes = 32 * 1024
const maximumCasAttempts = 5

/** Invalid client input at the workflow HTTP boundary. Durable corruption remains a store error. */
export class WorkflowRequestError extends Error {
  readonly statusCode = 400

  constructor(message: string) {
    super(message)
    this.name = 'WorkflowRequestError'
  }
}

export interface WorkflowRunResponse {
  id: string
  projectId: string
  workflowId: string
  runtime: string
  revision: number
  status: ReturnType<typeof inspectWorkflowRun>['status']
  concurrency: number
  createdAt: string
  updatedAt: string
  recoveryError?: string
  nodes: WorkflowNodeState[]
  dispatchable: string[]
  inFlight: number
  approvals: Array<WorkflowApproval & { nodeId: string }>
  attempts: Array<{
    id: string
    nodeId: string
    ordinal: number
    stage: WorkflowNodeAttempt['lifecycle']['stage']
    createdAt: string
    updatedAt: string
  }>
  snapshot: {
    capturedAt: string
    revision: string
    workflow: {
      id: string
      displayName: string
      revision: string
      nodeCount: number
    }
    agents: Array<{
      id: string
      displayName: string
      definitionRevision: string
      runtime: string
      /** The Agent definition's default; each frozen node binding may override it. */
      defaultModel: AgentModelSelection
      prompt: { path: string; revision: string }
    }>
  }
  /** The exact per-node model frozen when the run was created. */
  models: Array<{ nodeId: string; agentId: string; model: AgentModelBinding }>
}

export interface WorkflowGraphResponse {
  runId: string
  status: WorkflowRunResponse['status']
  nodes: Array<WorkflowNodeState & {
    title: string
    agent: string
    dependsOn: string[]
    condition?: WorkflowNode['condition']
    requiresApproval?: boolean
  }>
  edges: Array<{ from: string; to: string }>
}

export interface WorkflowAttemptResponse {
  runId: string
  attemptId: string
  nodeId: string
  descriptor: NativeAttemptDescriptor
  recoveryError?: string
  createdAt: string
  updatedAt: string
  attempt?: WorkflowNodeAttempt
}

export interface WorkflowServiceOptions {
  workflowStore: WorkflowStore
  scheduler: Pick<WorkflowScheduler, 'wake'>
  configuration: Pick<ConfigurationRegistry, 'ensureDefaults' | 'captureRun'>
  providers: Pick<ProviderService, 'resolveAgentModelBinding' | 'listPlannerCandidates'>
  projects: Pick<Projects, 'get'>
  workspaces: Pick<Workspaces, 'require'>
  gitWorkspace: Pick<GitWorkspaceManager, 'createPlan'>
  now?: () => string
  id?: () => string
}

interface NormalizedCreateRun {
  workflowId: string
  concurrency: number
  variables: Record<string, string>
  nodeModels: Record<string, AgentModelSelection>
  agentModels: Record<string, AgentModelSelection>
  idempotencyKey?: string
}

type ActionInput =
  | { action: 'approve'; nodeId?: string; requestId?: string; note?: string; idempotencyKey?: string }
  | { action: 'reject'; nodeId?: string; requestId?: string; note?: string; idempotencyKey?: string }
  | { action: 'pause'; reason?: string; idempotencyKey?: string }
  | { action: 'cancel'; reason?: string; idempotencyKey?: string }
  | { action: 'resume'; idempotencyKey?: string }
  | { action: 'retry'; nodeId: string; idempotencyKey?: string }
  | { action: 'note'; message: string; nodeId?: string; idempotencyKey?: string }

const platformVariables = new Set(['task.title', 'project.path', 'run.id', 'node.id'])
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (!value || typeof value !== 'object') return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new WorkflowRequestError(`${label}必须是对象`)
  return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  const accepted = new Set(allowed)
  const unknown = Object.keys(value).find((key) => !accepted.has(key))
  if (unknown) throw new WorkflowRequestError(`${label}不支持字段：${unknown}`)
}

function text(
  value: unknown,
  label: string,
  options: { maximum?: number; allowEmpty?: boolean } = {},
) {
  const maximum = options.maximum ?? 512
  if (
    typeof value !== 'string' ||
    (!options.allowEmpty && value.length === 0) ||
    value.length > maximum ||
    value.includes('\0')
  )
    throw new WorkflowRequestError(`${label}必须是不超过 ${maximum} 个字符的文本`)
  return value
}

function optionalText(
  value: unknown,
  label: string,
  options: { maximum?: number; allowEmpty?: boolean } = {},
) {
  return value === undefined ? undefined : text(value, label, options)
}

function validIdempotencyKey(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const key = text(value, 'Idempotency-Key', { maximum: 160 })
  if (!/^[A-Za-z0-9._:-]+$/.test(key))
    throw new WorkflowRequestError('Idempotency-Key 只能包含字母、数字、点、下划线、冒号和连字符')
  return key
}

function selectedKey(header: string | undefined, body: unknown) {
  const bodyKey = body === undefined ? undefined : validIdempotencyKey(body)
  if (header === undefined) return bodyKey
  return validIdempotencyKey(header)
}

function selections(value: unknown, label: string): Record<string, AgentModelSelection> {
  if (value === undefined) return {}
  const input = object(value, label)
  if (Object.keys(input).length > 256)
    throw new WorkflowRequestError(`${label}最多包含 256 项`)
  const result: Record<string, AgentModelSelection> = {}
  for (const [key, raw] of Object.entries(input)) {
    text(key, `${label}的键`, { maximum: 128 })
    const entry = object(raw, `${label}.${key}`)
    onlyKeys(entry, ['providerId', 'model', 'reasoningEffort'], `${label}.${key}`)
    result[key] = {
      providerId: text(entry.providerId, `${label}.${key}.providerId`, { maximum: 128 }),
      model: text(entry.model, `${label}.${key}.model`, { maximum: 256 }),
      ...(entry.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: text(entry.reasoningEffort, `${label}.${key}.reasoningEffort`, { maximum: 64 }) }),
    }
  }
  return result
}

function variables(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  const input = object(value, 'variables')
  if (Object.keys(input).length > maximumVariables)
    throw new WorkflowRequestError(`variables 最多包含 ${maximumVariables} 项`)
  const result: Record<string, string> = {}
  let totalBytes = 0
  for (const [rawName, rawValue] of Object.entries(input)) {
    let name: string
    try {
      name = validateVariableName(rawName)
    } catch {
      throw new WorkflowRequestError(`无效的 Prompt 变量名：${rawName}`)
    }
    if (platformVariables.has(name))
      throw new WorkflowRequestError(`请求变量不能覆盖平台变量：${name}`)
    const item = text(rawValue, `variables.${name}`, {
      maximum: maximumVariableBytes,
      allowEmpty: true,
    })
    totalBytes += Buffer.byteLength(item, 'utf8')
    if (totalBytes > maximumVariableTotalBytes)
      throw new WorkflowRequestError(`variables 文本总量不能超过 ${maximumVariableTotalBytes} 字节`)
    result[name] = item
  }
  return result
}

function parseCreateRun(raw: unknown): NormalizedCreateRun {
  const body = object(raw, '请求正文')
  onlyKeys(
    body,
    ['workflowId', 'concurrency', 'variables', 'nodeModels', 'agentModels', 'idempotencyKey'],
    '创建运行请求',
  )
  const concurrency = body.concurrency === undefined
    ? defaultWorkflowConcurrency
    : Number(body.concurrency)
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < minimumConcurrency ||
    concurrency > maximumConcurrency
  )
    throw new WorkflowRequestError(`concurrency 必须是 ${minimumConcurrency} 至 ${maximumConcurrency} 的整数`)
  const idempotencyKey = validIdempotencyKey(body.idempotencyKey)
  return {
    workflowId: text(body.workflowId, 'workflowId', { maximum: 128 }),
    concurrency,
    variables: variables(body.variables),
    nodeModels: selections(body.nodeModels, 'nodeModels'),
    agentModels: selections(body.agentModels, 'agentModels'),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  }
}

function selection(value: {
  providerId: string
  model: string
  reasoningEffort?: string
}): AgentModelSelection {
  return {
    providerId: value.providerId,
    model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
  }
}

function reference(runId: string, nodeId: string, selector: string) {
  return `openrigweb://runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/artifacts/${encodeURIComponent(selector)}`
}

function agentModel(agent: RunAgentSnapshot) {
  return selection({
    providerId: agent.definition.model.providerId,
    model: agent.definition.model.modelId,
    ...(agent.definition.model.effort === undefined ? {} : { reasoningEffort: agent.definition.model.effort }),
  })
}

function nodeModel(node: WorkflowNode) {
  return node.model
    ? selection({
        providerId: node.model.providerId,
        model: node.model.modelId,
        ...(node.model.effort === undefined ? {} : { reasoningEffort: node.model.effort }),
      })
    : undefined
}

function autoCapabilities(value: unknown): ModelCapability[] {
  if (!Array.isArray(value)) return []
  const allowed = new Set<ModelCapability>([
    'reasoning', 'coding', 'vision', 'tool-use', 'long-context', 'fast',
  ])
  return value.filter((item): item is ModelCapability =>
    typeof item === 'string' && allowed.has(item as ModelCapability),
  )
}

function planAutoModel(
  candidates: ModelCandidate[],
  agent: RunAgentSnapshot,
  node: WorkflowNode,
): AgentModelSelection {
  const policy = agent.definition.autoModel ?? {}
  const planned = planModel({
    candidates,
    context: {
      agentId: agent.definition.id,
      nodeId: node.id,
      ...(node.title ? { phase: node.title } : {}),
      requiredCapabilities: autoCapabilities(policy.capabilities),
      ...(policy.contextLengthTokens === undefined ? {} : { contextLengthTokens: policy.contextLengthTokens }),
      ...(policy.maxOutputTokens === undefined ? {} : { maxOutputTokens: policy.maxOutputTokens }),
      ...(policy.budgetUsdPerRun === undefined ? {} : { budgetUsdPerRun: policy.budgetUsdPerRun }),
      ...(policy.maxUsdPerRequest === undefined ? {} : { maxUsdPerRequest: policy.maxUsdPerRequest }),
      ...(policy.preferFast === undefined ? {} : { preferFast: policy.preferFast }),
    },
  })
  return {
    providerId: planned.selected.providerId,
    model: planned.selected.model,
  }
}

function cloneModel(model: AgentModelBinding): AgentModelBinding {
  return { ...model }
}

export class WorkflowService {
  private readonly workflowStore: WorkflowStore
  private readonly scheduler: Pick<WorkflowScheduler, 'wake'>
  private readonly configuration: Pick<ConfigurationRegistry, 'ensureDefaults' | 'captureRun'>
  private readonly providers: Pick<ProviderService, 'resolveAgentModelBinding' | 'listPlannerCandidates'>
  private readonly projects: Pick<Projects, 'get'>
  private readonly workspaces: Pick<Workspaces, 'require'>
  private readonly gitWorkspace: Pick<GitWorkspaceManager, 'createPlan'>
  private readonly now: () => string
  private readonly id: () => string

  constructor(options: WorkflowServiceOptions) {
    this.workflowStore = options.workflowStore
    this.scheduler = options.scheduler
    this.configuration = options.configuration
    this.providers = options.providers
    this.projects = options.projects
    this.workspaces = options.workspaces
    this.gitWorkspace = options.gitWorkspace
    this.now = options.now ?? (() => new Date().toISOString())
    this.id = options.id ?? (() => `run-${randomUUID()}`)
  }

  async createRun(projectId: string, rawBody: unknown, headerKey?: string): Promise<WorkflowRunResponse> {
    const request = parseCreateRun(rawBody)
    const idempotencyKey = selectedKey(headerKey, request.idempotencyKey)
    const requestDigest = sha256(canonical({
      projectId,
      workflowId: request.workflowId,
      concurrency: request.concurrency,
      variables: request.variables,
      nodeModels: request.nodeModels,
      agentModels: request.agentModels,
    }))
    const frozenResponse = (record: WorkflowRunRecord) => this.response(record)
    const idem = idempotencyKey === undefined
      ? undefined
      : {
          scope: `create-run:${projectId}`,
          key: idempotencyKey,
          requestDigest,
          statusCode: 201,
          response: frozenResponse,
        }

    // A replay must not touch current project/configuration/provider state.
    const replay = this.workflowStore.replayIdempotency(idem)
    if (replay) return replay.response!

    const project = this.projects.get(projectId)
    if (!project.ready || !project.rigId)
      throw new WorkflowRequestError('项目尚未就绪或没有绑定 OpenRig Rig')
    if (!workflowRuntimes.has(project.runtime as RuntimeId))
      throw new WorkflowRequestError('项目运行时不受工作流支持')
    const canonicalProjectPath = this.workspaces.require(project.path)

    const capturedAt = this.now()
    const runtimeId = project.runtime as RuntimeId
    this.configuration.ensureDefaults(canonicalProjectPath, runtimeId)
    const snapshot = this.configuration.captureRun(canonicalProjectPath, request.workflowId, capturedAt)
    const workflow = snapshot.workflow.definition
    const agentById = new Map(snapshot.agents.map((agent) => [agent.definition.id, agent]))
    const nodeById = new Map(workflow.nodes.map((node) => [node.id, node]))

    for (const nodeId of Object.keys(request.nodeModels))
      if (!nodeById.has(nodeId))
        throw new WorkflowRequestError(`nodeModels 引用了冻结工作流中不存在的节点：${nodeId}`)
    for (const agentId of Object.keys(request.agentModels))
      if (!agentById.has(agentId))
        throw new WorkflowRequestError(`agentModels 引用了冻结工作流中不存在的 Agent：${agentId}`)
    for (const node of workflow.nodes) {
      const agent = agentById.get(node.agent)
      if (!agent) throw new WorkflowRequestError(`工作流快照缺少 Agent：${node.agent}`)
      if (!workflowRuntimes.has(agent.definition.runtime.id as RuntimeId))
        throw new WorkflowRequestError(`Agent ${node.agent} 使用了不受支持的运行时`)
      if (agent.definition.runtime.id !== project.runtime)
        throw new WorkflowRequestError(`Agent ${node.agent} 的运行时与项目不一致`)
    }

    const resolved = new Map<string, Promise<AgentModelBinding>>()
    const resolveModel = (choice: AgentModelSelection) => {
      const key = `${choice.providerId}\0${choice.model}\0${choice.reasoningEffort ?? ''}`
      let pending = resolved.get(key)
      if (!pending) {
        pending = this.providers.resolveAgentModelBinding(choice)
        resolved.set(key, pending)
      }
      return pending
    }
    let plannerCandidates: ModelCandidate[] | undefined
    const candidatesFor = async () => {
      if (!plannerCandidates) plannerCandidates = await this.providers.listPlannerCandidates()
      return plannerCandidates
    }

    const bindings: WorkflowNodeBinding[] = []
    const runId = this.id()
    for (const node of workflow.nodes) {
      const agent = agentById.get(node.agent)!
      const explicitChoice =
        nodeModel(node) ?? request.nodeModels[node.id] ?? request.agentModels[node.agent]
      const choice = explicitChoice ??
        (agent.definition.modelPolicy === 'auto'
          ? planAutoModel(await candidatesFor(), agent, node)
          : agentModel(agent))
      const model = cloneModel(await resolveModel(choice))
      const values: Record<string, string> = {
        ...request.variables,
        'task.title': node.title,
        'project.path': canonicalProjectPath,
        'run.id': runId,
        'node.id': node.id,
      }
      const inputs: Record<string, string> = {}
      for (const selector of node.inputs ?? []) {
        let name: string
        try {
          name = validateVariableName(`inputs.${selector}`)
        } catch {
          throw new WorkflowRequestError(`节点 ${node.id} 的输入引用无效：${selector}`)
        }
        if (!name.startsWith('inputs.'))
          throw new WorkflowRequestError(`节点 ${node.id} 的输入引用必须位于 inputs 范围`)
        values[name] = reference(runId, node.id, selector)
        inputs[selector] = values[name]
      }
      const rendered = renderPrompt(agent.prompt.source, values)
      const promptBody = rendered.rendered
      const promptDigest = sha256(promptBody)
      const bindingBase = {
        nodeId: node.id,
        agentId: node.agent,
        definitionRevision: agent.definitionRevision,
        promptPath: agent.prompt.path,
        promptRevision: agent.prompt.revision,
        promptSource: agent.prompt.source,
        promptBody,
        promptDigest,
        model,
        inputs,
      }
      bindings.push({
        ...bindingBase,
        requestDigest: workflowRequestDigest(bindingBase),
      })
    }

    const createdAt = this.now()
    const runtimeState = createWorkflowRun({
      runId,
      workflow,
      concurrency: request.concurrency,
    })
    let workspacePlan
    try {
      workspacePlan = await this.gitWorkspace.createPlan(
        runId,
        canonicalProjectPath,
        workflow.nodes.map((node) => ({ id: node.id, workspace: node.workspace })),
      )
    } catch (error) {
      if (
        error instanceof GitWorkspaceError &&
        (error.code === 'not_repository' || error.code === 'unsafe_path')
      ) throw new WorkflowRequestError(error.message)
      throw error
    }
    const result = this.workflowStore.createRun({
      id: runId,
      projectId: project.id,
      projectPath: canonicalProjectPath,
      rigId: project.rigId,
      rigName: project.rigName,
      runtime: project.runtime,
      createdAt,
      snapshot,
      bindings,
      runtimeState,
      workspacePlan,
    }, idem)
    if (!result.replayed) this.scheduler.wake(runId)
    return result.response ?? this.response(result.record)
  }

  getRun(runId: string): WorkflowRunResponse {
    return this.response(this.workflowStore.getRun(runId))
  }

  getGraph(runId: string): WorkflowGraphResponse {
    const record = this.workflowStore.getRun(runId)
    const inspected = inspectWorkflowRun(record.runtimeState)
    const states = new Map(inspected.nodes.map((node) => [node.nodeId, node]))
    return {
      runId,
      status: inspected.status,
      nodes: record.runtimeState.workflow.nodes.map((node) => ({
        ...states.get(node.id)!,
        title: node.title,
        agent: node.agent,
        dependsOn: [...node.dependsOn],
        ...(node.condition === undefined ? {} : { condition: node.condition }),
        ...(node.requiresApproval === undefined ? {} : { requiresApproval: node.requiresApproval }),
      })),
      edges: record.runtimeState.workflow.nodes.flatMap((node) =>
        node.dependsOn.map((from) => ({ from, to: node.id })),
      ),
    }
  }

  getAttempt(runId: string, attemptId: string): WorkflowAttemptResponse {
    const record = this.workflowStore.getRun(runId)
    const stored = this.workflowStore.getAttempt(runId, attemptId)
    const attempt = Object.values(record.runtimeState.nodes)
      .flatMap((node) => node.attempts)
      .find((item) => item.id === attemptId)
    return { ...stored, ...(attempt === undefined ? {} : { attempt }) }
  }

  async action(runId: string, rawBody: unknown, headerKey?: string): Promise<WorkflowRunResponse> {
    const input = this.parseAction(rawBody)
    const idempotencyKey = selectedKey(headerKey, input.idempotencyKey)
    const semantic = { ...input } as Record<string, unknown>
    delete semantic.idempotencyKey
    const requestDigest = sha256(canonical({ runId, action: semantic }))
    const response = (record: WorkflowRunRecord) => this.response(record)
    const idem: IdempotencyInput<WorkflowRunResponse> | undefined = idempotencyKey === undefined
      ? undefined
      : {
          scope: `run-action:${runId}`,
          key: idempotencyKey,
          requestDigest,
          statusCode: 200,
          response,
        }

    const replay = this.workflowStore.replayIdempotency(idem)
    if (replay) return replay.response!

    for (let pass = 0; pass < maximumCasAttempts; pass += 1) {
      const record = this.workflowStore.getRun(runId)
      const applied = this.applyAction(record, input, this.now())
      if (!applied) {
        // A no-op must stay a no-op: remember the frozen answer without a commit.
        if (idem) return this.workflowStore.rememberIdempotency(runId, idem, this.now())
        return response(record)
      }
      try {
        const result = this.workflowStore.commitRun({
          runId,
          expectedRevision: record.revision,
          ...(applied.runtimeState === undefined ? {} : { runtimeState: applied.runtimeState }),
          action: {
            kind: input.action,
            payload: applied.payload,
            at: applied.at,
          },
          ...(idem === undefined ? {} : { idempotency: idem }),
        })
        this.scheduler.wake(runId)
        return result.response ?? response(result.record)
      } catch (error) {
        if (error instanceof WorkflowStoreError && error.code === 'revision_conflict') continue
        throw error
      }
    }
    throw new WorkflowStoreError('运行更新冲突过多，请稍后重试', 'revision_conflict')
  }

  private response(record: WorkflowRunRecord): WorkflowRunResponse {
    const view = inspectWorkflowRun(record.runtimeState)
    const approvals = Object.values(record.runtimeState.nodes).flatMap((node) =>
      node.approvals.map((approval) => ({ nodeId: node.nodeId, ...approval })),
    )
    const attempts = Object.values(record.runtimeState.nodes)
      .flatMap((node) => node.attempts)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.ordinal - right.ordinal)
      .map((attempt) => ({
        id: attempt.id,
        nodeId: attempt.nodeId,
        ordinal: attempt.ordinal,
        stage: attempt.lifecycle.stage,
        createdAt: attempt.createdAt,
        updatedAt: attempt.updatedAt,
      }))
    return {
      id: record.id,
      projectId: record.projectId,
      workflowId: record.snapshot.workflow.definition.id,
      runtime: record.runtime,
      revision: record.revision,
      status: view.status,
      concurrency: record.runtimeState.concurrency,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.recoveryError === undefined ? {} : { recoveryError: record.recoveryError }),
      nodes: view.nodes,
      dispatchable: view.dispatchable,
      inFlight: view.inFlight,
      approvals,
      attempts,
      snapshot: {
        capturedAt: record.snapshot.capturedAt,
        revision: record.snapshot.revision,
        workflow: {
          id: record.snapshot.workflow.definition.id,
          displayName: record.snapshot.workflow.definition.displayName,
          revision: record.snapshot.workflow.revision,
          nodeCount: record.snapshot.workflow.definition.nodes.length,
        },
        agents: record.snapshot.agents.map((agent) => ({
          id: agent.definition.id,
          displayName: agent.definition.displayName,
          definitionRevision: agent.definitionRevision,
          runtime: agent.definition.runtime.id,
          defaultModel: agentModel(agent),
          prompt: { path: agent.prompt.path, revision: agent.prompt.revision },
        })),
      },
      models: record.bindings.map((binding) => ({
        nodeId: binding.nodeId,
        agentId: binding.agentId,
        model: cloneModel(binding.model),
      })),
    }
  }

  private parseAction(raw: unknown): ActionInput {
    const body = object(raw, '动作请求')
    const action = text(body.action, 'action', { maximum: 32 })
    const idempotencyKey = validIdempotencyKey(body.idempotencyKey)
    const base = idempotencyKey === undefined ? {} : { idempotencyKey }
    if (action === 'approve' || action === 'reject') {
      onlyKeys(body, ['action', 'nodeId', 'requestId', 'note', 'idempotencyKey'], '审批动作')
      const nodeId = optionalText(body.nodeId, 'nodeId', { maximum: 128 })
      const requestId = optionalText(body.requestId, 'requestId', { maximum: 512 })
      const note = optionalText(body.note, 'note', { maximum: 4096 })
      return {
        action,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(requestId === undefined ? {} : { requestId }),
        ...(note === undefined ? {} : { note }),
        ...base,
      }
    }
    if (action === 'pause' || action === 'cancel') {
      onlyKeys(body, ['action', 'reason', 'idempotencyKey'], '运行控制动作')
      const reason = optionalText(body.reason, 'reason', { maximum: 4096 })
      return { action, ...(reason === undefined ? {} : { reason }), ...base }
    }
    if (action === 'resume') {
      onlyKeys(body, ['action', 'idempotencyKey'], '恢复动作')
      return { action, ...base }
    }
    if (action === 'retry') {
      onlyKeys(body, ['action', 'nodeId', 'idempotencyKey'], '重试动作')
      return { action, nodeId: text(body.nodeId, 'nodeId', { maximum: 128 }), ...base }
    }
    if (action === 'note') {
      onlyKeys(body, ['action', 'message', 'nodeId', 'idempotencyKey'], '补充说明动作')
      const nodeId = optionalText(body.nodeId, 'nodeId', { maximum: 128 })
      return {
        action,
        message: text(body.message, 'message', { maximum: 12 * 1024 }),
        ...(nodeId === undefined ? {} : { nodeId }),
        ...base,
      }
    }
    throw new WorkflowRequestError(`不支持的工作流动作：${action}`)
  }

  private applyAction(record: WorkflowRunRecord, input: ActionInput, at: string) {
    const runtime = record.runtimeState
    if (input.action === 'approve' || input.action === 'reject') {
      const target = this.approvalTarget(runtime, input.nodeId, input.requestId)
      const next = decideWorkflowApproval(
        runtime,
        target.nodeId,
        target.requestId,
        input.action === 'approve' ? 'approved' : 'rejected',
        { at, ...(input.note === undefined ? {} : { note: input.note }) },
      )
      return {
        runtimeState: next,
        at,
        payload: {
          nodeId: target.nodeId,
          requestId: target.requestId,
          ...(input.note === undefined ? {} : { note: input.note }),
        },
      }
    }
    if (input.action === 'pause') {
      const next = pauseWorkflowRun(runtime, {
        at,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })
      if (next === runtime) return undefined
      return { runtimeState: next, at, payload: input.reason === undefined ? {} : { reason: input.reason } }
    }
    if (input.action === 'cancel') {
      const next = cancelWorkflowRun(runtime, { at, reason: input.reason ?? '用户取消运行' })
      if (next === runtime) return undefined
      return { runtimeState: next, at, payload: { reason: input.reason ?? '用户取消运行' } }
    }
    if (input.action === 'resume') {
      const next = resumeWorkflowRun(runtime, { at })
      if (next === runtime) return undefined
      return { runtimeState: next, at, payload: {} }
    }
    if (input.action === 'retry') {
      const node = runtime.nodes[input.nodeId]
      if (!node) throw new WorkflowTransitionError('工作流节点不存在', 'unknown-node')
      const agent = record.snapshot.agents.find((candidate) =>
        candidate.definition.id === runtime.workflow.nodes.find((definition) => definition.id === input.nodeId)?.agent,
      )
      const maxAttempts = agent?.definition.limits?.maxAttempts ?? 3
      if (!canRetryWorkflowNode(runtime, input.nodeId, maxAttempts))
        throw new WorkflowTransitionError('节点当前不可重试或已达到最大尝试次数', 'not-dispatchable')
      return { at, payload: { nodeId: input.nodeId } }
    }
    if (runtime.nodes[input.nodeId ?? ''] === undefined && input.nodeId !== undefined)
      throw new WorkflowTransitionError('工作流节点不存在', 'unknown-node')
    return {
      at,
      payload: { message: input.message, ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }) },
    }
  }

  private approvalTarget(runtime: WorkflowRunRuntime, nodeId?: string, requestId?: string) {
    const candidates = Object.values(runtime.nodes).filter((node) =>
      (nodeId === undefined || node.nodeId === nodeId) && node.approvals.some((approval) => approval.state === 'pending'),
    )
    if (requestId !== undefined) {
      for (const node of candidates) {
        const approval = node.approvals.find((item) => item.id === requestId && item.state === 'pending')
        if (approval) return { nodeId: node.nodeId, requestId }
      }
      throw new WorkflowTransitionError('审批请求不存在或已处理', 'invalid-approval')
    }
    const pending = candidates.flatMap((node) =>
      node.approvals
        .filter((approval) => approval.state === 'pending')
        .map((approval) => ({ nodeId: node.nodeId, requestId: approval.id, requestedAt: approval.requestedAt })),
    )
    if (!pending.length) throw new WorkflowTransitionError('当前没有待处理审批', 'invalid-approval')
    pending.sort((left, right) =>
      right.requestedAt.localeCompare(left.requestedAt) || right.requestId.localeCompare(left.requestId),
    )
    return { nodeId: pending[0].nodeId, requestId: pending[0].requestId }
  }
}
