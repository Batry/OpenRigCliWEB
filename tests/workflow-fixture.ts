import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stringify } from 'yaml'
import type { AgentModelBinding } from '../shared/providers.ts'
import type { WorkflowWorkspace } from '../shared/configuration.ts'
import type { Monitor, Project, RunJson } from '../shared/types.ts'
import {
  createWorkflowRun,
  startWorkflowAttempt,
  type WorkflowRunRuntime,
} from '../shared/workflow-runtime.ts'
import { ConfigurationRegistry } from '../server/configuration/registry.ts'
import { renderPrompt } from '../server/configuration/template.ts'
import {
  nativeAttemptTag,
  type NativeAttemptDescriptor,
} from '../server/orchestrator/native-attempt.ts'
import {
  workflowRequestDigest,
  WorkflowStore,
  type NewWorkflowRun,
  type WorkflowNodeBinding,
  type WorkflowRunRecord,
} from '../server/orchestrator/workflow-store.ts'
import { seatIdentity } from '../server/seat-identity.ts'
import { deriveAttemptWorkspace, type WorkspacePlan } from '../server/orchestrator/git-workspace.ts'

export const workflowNow = '2026-12-20T00:00:00.000Z'

export const workflowModel: AgentModelBinding = {
  providerId: 'provider-main',
  providerRevision: 7,
  credentialRevision: 3,
  model: 'model-main',
  reasoningEffort: 'high',
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

export interface WorkflowFixture {
  root: string
  database: string
  registry: ConfigurationRegistry
  store: WorkflowStore
  project: Project
}

export function fixtureWorkspacePlan(
  runId: string,
  projectPath: string,
  nodes: ReadonlyArray<{ id: string; workspace: WorkflowWorkspace }>,
): WorkspacePlan {
  const storageRoot = resolve(projectPath, '.openrigweb', 'test-worktrees')
  return {
    version: 1,
    runId,
    storageRoot,
    repositoryRoot: projectPath,
    baseCommit: 'a'.repeat(40),
    dirtyPaths: [],
    nodes: Object.fromEntries(nodes.map((node) => [
      node.id,
      {
        mode: node.workspace,
        worktreeRoot: resolve(storageRoot, runId, node.id),
      },
    ])),
  }
}

export function createWorkflowFixture(
  t: { after(callback: () => void): void },
  options: { workflowId?: string; concurrency?: number; model?: AgentModelBinding } = {},
): WorkflowFixture {
  const root = mkdtempSync(join(tmpdir(), 'openrigweb-workflow-'))
  const database = join(root, 'workflow.sqlite')
  const registry = new ConfigurationRegistry()
  registry.ensureDefaults(root, 'codex')
  const store = new WorkflowStore(database)
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    database,
    registry,
    store,
    project: {
      id: 'project-one',
      name: 'Workflow fixture',
      path: root,
      rigName: 'demo',
      rigId: 'R1',
      runtime: 'codex',
      stage: 'running',
      message: '',
      opId: 'fixture',
      created: workflowNow,
      ready: true,
    },
  }
}

export function workflowRunInput(
  fixture: WorkflowFixture,
  options: {
    id?: string
    createdAt?: string
    workflowId?: string
    concurrency?: number
    model?: AgentModelBinding
  } = {},
): NewWorkflowRun {
  const id = options.id ?? 'run-1'
  const createdAt = options.createdAt ?? workflowNow
  const workflowId = options.workflowId ?? 'compact-delivery'
  const snapshot = fixture.registry.captureRun(fixture.root, workflowId, createdAt)
  const agentById = new Map(snapshot.agents.map((agent) => [agent.definition.id, agent]))
  const bindings: WorkflowNodeBinding[] = snapshot.workflow.definition.nodes.map((node) => {
    const agent = agentById.get(node.agent)!
    const promptBody = renderPrompt(agent.prompt.source, {
      'task.title': node.title,
      'project.path': fixture.root,
      'run.id': id,
      'node.id': node.id,
    }).rendered
    const binding = {
      nodeId: node.id,
      agentId: node.agent,
      definitionRevision: agent.definitionRevision,
      promptPath: agent.prompt.path,
      promptRevision: agent.prompt.revision,
      promptSource: agent.prompt.source,
      promptBody,
      promptDigest: sha256(promptBody),
      model: options.model ?? workflowModel,
      inputs: {},
    }
    return { ...binding, requestDigest: workflowRequestDigest(binding) }
  })
  return {
    id,
    projectId: fixture.project.id,
    projectPath: fixture.root,
    rigId: fixture.project.rigId!,
    rigName: fixture.project.rigName,
    runtime: fixture.project.runtime,
    createdAt,
    snapshot,
    bindings,
    runtimeState: createWorkflowRun({
      runId: id,
      workflow: snapshot.workflow.definition,
      concurrency: options.concurrency ?? 2,
    }),
  }
}

export function insertWorkflowRun(
  fixture: WorkflowFixture,
  options: Parameters<typeof workflowRunInput>[1] = {},
) {
  return fixture.store.createRun(workflowRunInput(fixture, options)).record
}

export function beginRecordedAttempt(
  fixture: WorkflowFixture,
  record: WorkflowRunRecord,
  nodeId: string,
  options: { ordinal?: number; retry?: boolean; retryActionId?: string; at?: string } = {},
) {
  const ordinal = options.ordinal ?? (record.runtimeState.nodes[nodeId]?.attempts.length ?? 0) + 1
  const attemptId = `attempt-${String(ordinal).padStart(8, '0')}`
  const qitemId = `qitem-00000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`
  const at = options.at ?? workflowNow
  const definition = record.runtimeState.workflow.nodes.find((node) => node.id === nodeId)!
  const seat = { rigId: record.rigId, ...seatIdentity(definition.agent, record.rigName) }
  const runtime = startWorkflowAttempt(record.runtimeState, nodeId, {
    attemptId,
    qitemId,
    agentId: definition.agent,
    model: workflowModel,
    seat,
    at,
    ...(options.retry === undefined ? {} : { retry: options.retry }),
  })
  const binding = record.bindings.find((item) => item.nodeId === nodeId)!
  const agent = record.snapshot.agents.find((item) => item.definition.id === definition.agent)!
  const workspace = record.workspacePlan
    ? deriveAttemptWorkspace(record.workspacePlan, nodeId, attemptId)
    : undefined
  const fields: Omit<NativeAttemptDescriptor, 'tag'> = {
    projectId: record.projectId,
    projectPath: record.projectPath,
    rigId: record.rigId,
    rigName: record.rigName,
    runId: record.id,
    nodeId,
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
    summary: `Workflow test ${nodeId}`,
    seat,
    ...(workspace === undefined ? {} : { workspacePath: workspace.path }),
  }
  const descriptor: NativeAttemptDescriptor = {
    ...fields,
    tag: nativeAttemptTag({ ...fields, tag: '' } as NativeAttemptDescriptor),
  }
  const next = fixture.store.beginAttempt({
    runId: record.id,
    expectedRevision: record.revision,
    runtimeState: runtime,
    descriptor,
    ...(workspace === undefined ? {} : { workspace }),
    ...(options.retryActionId === undefined ? {} : { retryActionId: options.retryActionId }),
    at,
  })
  return { record: next, descriptor }
}

export function workflowMonitor(fixture: WorkflowFixture, agentId = 'lead'): Monitor {
  return {
    state: 'running',
    message: 'running',
    rigs: [{
      id: fixture.project.rigId!,
      name: fixture.project.rigName,
      status: 'running',
      cwd: fixture.root,
      seats: [{
        id: 'seat-1',
        name: seatIdentity(agentId, fixture.project.rigName).seat,
        session: seatIdentity(agentId, fixture.project.rigName).session,
        status: 'running',
        runtime: 'codex',
        cwd: fixture.root,
      }],
    }],
    tasks: [],
  }
}

export interface QueueRow {
  qitemId: string
  sourceSession: string
  destinationSession: string
  body: string
  tags: string[]
  state: string
  claimedAt?: string
  resolution?: string
  closureReason?: string
  evidenceRef?: string
  blockedOn?: string
}

export function queueRow(
  descriptor: NativeAttemptDescriptor,
  state = 'pending',
): QueueRow {
  return {
    qitemId: descriptor.qitemId,
    sourceSession: 'operator',
    destinationSession: descriptor.destinationSession,
    body: descriptor.body,
    tags: [descriptor.tag],
    state,
  }
}

/** A queue CLI double whose rows retain the exact creation arguments. */
export function queueDouble(
  fixture: WorkflowFixture,
  initial: Map<string, QueueRow> = new Map(),
) {
  const rows = new Map(initial)
  const calls: string[][] = []
  const run: RunJson = async (args) => {
    calls.push(args)
    if (args[0] !== 'queue') throw new Error(`unexpected command: ${args.join(' ')}`)
    if (args[1] === 'show') {
      const row = rows.get(args[2])
      if (!row) throw new Error('qitem_not_found')
      return structuredClone(row)
    }
    if (args[1] === 'create') {
      const id = args[args.indexOf('--id') + 1]
      const bodyFile = args[args.indexOf('--body-file') + 1]
      const { readFile } = await import('node:fs/promises')
      const row: QueueRow = {
        qitemId: id,
        sourceSession: args[args.indexOf('--source') + 1],
        destinationSession: args[args.indexOf('--destination') + 1],
        body: await readFile(bodyFile, 'utf8'),
        tags: [args[args.indexOf('--tags') + 1]],
        state: 'pending',
      }
      rows.set(id, row)
      return structuredClone(row)
    }
    throw new Error(`unexpected queue command: ${args[1]}`)
  }
  return { run, rows, calls }
}

export function expectedMonitor(fixture: WorkflowFixture, agentId = 'lead') {
  return workflowMonitor(fixture, agentId)
}

export function writeWorkflowProjectAgent(
  fixture: WorkflowFixture,
  agentId: string,
  source: string,
) {
  fixture.registry.writeAgent(fixture.root, agentId, {
    content: stringify({
      apiVersion: 'openrigweb/v1',
      kind: 'Agent',
      id: agentId,
      displayName: agentId,
      runtime: { id: 'codex' },
      model: { providerId: 'provider-main', modelId: 'model-main' },
      prompt: { file: `prompts/${agentId}.md` },
      permissions: { workspace: 'read-only', tools: ['git-read'] },
    }, { lineWidth: 0 }),
  })
  return source
}
