import { runtimeIds } from '../runtime-launch-plan.ts'
import {
  configurationApiVersion,
  type AgentDefinition,
  type CompiledWorkflow,
  type ConfigurationDiagnostic,
  type NodeCondition,
  type WorkflowDefinition,
  type WorkflowNode,
} from '../../shared/configuration.ts'

const idPattern = /^[a-z][a-z0-9-]{0,62}$/
const toolNames = new Set(['git-read', 'test-read', 'workspace-write', 'command-run'])
const conditions = new Set<NodeCondition>(['success', 'always', 'approved'])
const workspaces = new Set(['read-only', 'isolated-write', 'integrate'])
const safeRelative = /^(?:agents|prompts|schemas)\/(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*$/i

export class DefinitionError extends Error {
  constructor(readonly diagnostics: ConfigurationDiagnostic[]) {
    super(diagnostics.map((item) => `${item.path || '/'}: ${item.message}`).join('；'))
  }
}

function object(value: unknown, path: string, errors: ConfigurationDiagnostic[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push({ path, message: '必须是对象' })
    return false
  }
  return true
}

function keys(value: Record<string, unknown>, allowed: readonly string[], path: string, errors: ConfigurationDiagnostic[]) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) errors.push({ path: path ? `${path}.${key}` : key, message: '未知字段' })
}

function text(value: unknown, path: string, errors: ConfigurationDiagnostic[], maximum = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) {
    errors.push({ path, message: `必须是 1 至 ${maximum} 个字符的文本` })
    return ''
  }
  return value.trim()
}

function identifier(value: unknown, path: string, errors: ConfigurationDiagnostic[]) {
  const result = text(value, path, errors, 63)
  if (result && !idPattern.test(result)) errors.push({ path, message: '只能使用小写字母、数字和连字符，且以字母开头' })
  return result
}

function relativeFile(value: unknown, path: string, errors: ConfigurationDiagnostic[]) {
  const result = text(value, path, errors, 240)
  if (result && (!safeRelative.test(result) || result.split('/').some((part) => part === '.' || part === '..')))
    errors.push({ path, message: '必须是 .openrigweb 内的相对路径' })
  return result
}

function promptFile(value: unknown, path: string, errors: ConfigurationDiagnostic[]) {
  const result = relativeFile(value, path, errors)
  if (result && (!result.startsWith('prompts/') || !result.toLowerCase().endsWith('.md')))
    errors.push({ path, message: '必须是 prompts/ 目录内的 Markdown 相对路径' })
  return result
}

function schemaFile(value: unknown, path: string, errors: ConfigurationDiagnostic[]) {
  const result = relativeFile(value, path, errors)
  if (
    result &&
    (!result.startsWith('schemas/') || !result.toLowerCase().endsWith('.json'))
  )
    errors.push({ path, message: '必须是 schemas/ 目录内的 JSON 相对路径' })
  return result
}

function array(value: unknown, path: string, errors: ConfigurationDiagnostic[], maximum = 100) {
  if (!Array.isArray(value) || value.length > maximum) {
    errors.push({ path, message: `必须是数组，最多 ${maximum} 项` })
    return []
  }
  return value
}

function optionalInteger(
  value: unknown,
  path: string,
  errors: ConfigurationDiagnostic[],
  minimum: number,
  maximum: number,
) {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum)
    errors.push({ path, message: `必须是 ${minimum} 至 ${maximum} 的整数` })
}

function optionalNumber(value: unknown, path: string, errors: ConfigurationDiagnostic[]) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    errors.push({ path, message: '必须是非负数字' })
}

function modelDeclaration(value: unknown, path: string, errors: ConfigurationDiagnostic[]) {
  if (!object(value, path, errors)) return
  keys(value, ['providerId', 'modelId', 'effort'], path, errors)
  text(value.providerId, `${path}.providerId`, errors)
  text(value.modelId, `${path}.modelId`, errors, 300)
  if (value.effort !== undefined) text(value.effort, `${path}.effort`, errors, 30)
}

export function validateAgentDefinition(value: unknown): AgentDefinition {
  const errors: ConfigurationDiagnostic[] = []
  if (object(value, '/', errors)) {
    keys(value, ['apiVersion', 'kind', 'id', 'displayName', 'runtime', 'model', 'modelPolicy', 'autoModel', 'prompt', 'permissions', 'io', 'limits'], '', errors)
    if (value.apiVersion !== configurationApiVersion) errors.push({ path: 'apiVersion', message: `必须为 ${configurationApiVersion}` })
    if (value.kind !== 'Agent') errors.push({ path: 'kind', message: '必须为 Agent' })
    identifier(value.id, 'id', errors)
    text(value.displayName, 'displayName', errors)

    const runtimePath = 'runtime'
    if (object(value.runtime, runtimePath, errors)) {
      keys(value.runtime, ['id', 'profile', 'openRigAgentId'], runtimePath, errors)
      const runtime = text(value.runtime.id, `${runtimePath}.id`, errors, 40)
      if (runtime && !runtimeIds.includes(runtime as (typeof runtimeIds)[number]))
        errors.push({ path: `${runtimePath}.id`, message: '运行时不受支持' })
      if (value.runtime.profile !== undefined) text(value.runtime.profile, `${runtimePath}.profile`, errors, 80)
      if (value.runtime.openRigAgentId !== undefined)
        text(value.runtime.openRigAgentId, `${runtimePath}.openRigAgentId`, errors, 200)
    }

    modelDeclaration(value.model, 'model', errors)
    if (value.modelPolicy !== undefined && value.modelPolicy !== 'auto')
      errors.push({ path: 'modelPolicy', message: '仅支持 auto' })
    if (value.autoModel !== undefined && object(value.autoModel, 'autoModel', errors)) {
      keys(value.autoModel, ['capabilities', 'contextLengthTokens', 'maxOutputTokens', 'budgetUsdPerRun', 'maxUsdPerRequest', 'preferFast'], 'autoModel', errors)
      const capabilities = array(value.autoModel.capabilities, 'autoModel.capabilities', errors, 16)
      for (const [index, item] of capabilities.entries())
        text(item, `autoModel.capabilities[${index}]`, errors, 80)
      if (value.autoModel.contextLengthTokens !== undefined)
        optionalInteger(value.autoModel.contextLengthTokens, 'autoModel.contextLengthTokens', errors, 1, 10_000_000_000)
      if (value.autoModel.maxOutputTokens !== undefined)
        optionalInteger(value.autoModel.maxOutputTokens, 'autoModel.maxOutputTokens', errors, 1, 10_000_000_000)
      if (value.autoModel.budgetUsdPerRun !== undefined)
        optionalNumber(value.autoModel.budgetUsdPerRun, 'autoModel.budgetUsdPerRun', errors)
      if (value.autoModel.maxUsdPerRequest !== undefined)
        optionalNumber(value.autoModel.maxUsdPerRequest, 'autoModel.maxUsdPerRequest', errors)
      if (value.autoModel.preferFast !== undefined && typeof value.autoModel.preferFast !== 'boolean')
        errors.push({ path: 'autoModel.preferFast', message: '必须是布尔值' })
    }

    if (object(value.prompt, 'prompt', errors)) {
      keys(value.prompt, ['file'], 'prompt', errors)
      promptFile(value.prompt.file, 'prompt.file', errors)
    }

    if (object(value.permissions, 'permissions', errors)) {
      keys(value.permissions, ['workspace', 'tools'], 'permissions', errors)
      if (value.permissions.workspace === 'shared-write')
        errors.push({ path: 'permissions.workspace', message: 'shared-write 已禁用；请使用 isolated-write' })
      else if (!['read-only', 'isolated-write'].includes(String(value.permissions.workspace)))
        errors.push({ path: 'permissions.workspace', message: '必须是 read-only 或 isolated-write' })
      const tools = array(value.permissions.tools, 'permissions.tools', errors, 16)
      const seen = new Set<string>()
      for (const [index, item] of tools.entries()) {
        const tool = text(item, `permissions.tools[${index}]`, errors, 40)
        if (tool && !toolNames.has(tool)) errors.push({ path: `permissions.tools[${index}]`, message: `未知工具：${tool}` })
        if (seen.has(tool)) errors.push({ path: `permissions.tools[${index}]`, message: '工具不能重复' })
        seen.add(tool)
      }
      if (value.permissions.workspace === 'read-only' && seen.has('workspace-write'))
        errors.push({ path: 'permissions.tools', message: '只读 Agent 不能授予 workspace-write' })
    }

    if (value.io !== undefined && object(value.io, 'io', errors)) {
      keys(value.io, ['inputSchema', 'outputSchema'], 'io', errors)
      if (value.io.inputSchema !== undefined) schemaFile(value.io.inputSchema, 'io.inputSchema', errors)
      if (value.io.outputSchema !== undefined) schemaFile(value.io.outputSchema, 'io.outputSchema', errors)
    }

    if (value.limits !== undefined && object(value.limits, 'limits', errors)) {
      keys(value.limits, ['timeoutSeconds', 'maxAttempts'], 'limits', errors)
      if (value.limits.timeoutSeconds !== undefined)
        optionalInteger(value.limits.timeoutSeconds, 'limits.timeoutSeconds', errors, 10, 86_400)
      if (value.limits.maxAttempts !== undefined)
        optionalInteger(value.limits.maxAttempts, 'limits.maxAttempts', errors, 1, 10)
    }
  }
  if (errors.length) throw new DefinitionError(errors)
  return value as AgentDefinition
}

export function validateWorkflowDefinition(value: unknown): WorkflowDefinition {
  const errors: ConfigurationDiagnostic[] = []
  if (object(value, '/', errors)) {
    keys(value, ['apiVersion', 'kind', 'id', 'displayName', 'nodes'], '', errors)
    if (value.apiVersion !== configurationApiVersion) errors.push({ path: 'apiVersion', message: `必须为 ${configurationApiVersion}` })
    if (value.kind !== 'Workflow') errors.push({ path: 'kind', message: '必须为 Workflow' })
    identifier(value.id, 'id', errors)
    text(value.displayName, 'displayName', errors)
    const nodes = array(value.nodes, 'nodes', errors, 100)
    const seen = new Set<string>()
    for (const [index, raw] of nodes.entries()) {
      const path = `nodes[${index}]`
      if (!object(raw, path, errors)) continue
      keys(raw, ['id', 'title', 'agent', 'dependsOn', 'condition', 'requiresApproval', 'inputs', 'outputSchema', 'workspace', 'outputs', 'model'], path, errors)
      const id = identifier(raw.id, `${path}.id`, errors)
      if (seen.has(id)) errors.push({ path: `${path}.id`, message: `节点编号重复：${id}` })
      seen.add(id)
      text(raw.title, `${path}.title`, errors)
      identifier(raw.agent, `${path}.agent`, errors)
      const dependencies = array(raw.dependsOn, `${path}.dependsOn`, errors, 50)
      const uniqueDependencies = new Set<string>()
      for (const [depIndex, dependency] of dependencies.entries()) {
        const dep = identifier(dependency, `${path}.dependsOn[${depIndex}]`, errors)
        if (dep === id) errors.push({ path: `${path}.dependsOn[${depIndex}]`, message: '节点不能依赖自身' })
        if (uniqueDependencies.has(dep)) errors.push({ path: `${path}.dependsOn[${depIndex}]`, message: '依赖不能重复' })
        uniqueDependencies.add(dep)
      }
      if (raw.condition !== undefined && !conditions.has(raw.condition as NodeCondition))
        errors.push({ path: `${path}.condition`, message: '必须是 success、always 或 approved' })
      if (raw.requiresApproval !== undefined && typeof raw.requiresApproval !== 'boolean')
        errors.push({ path: `${path}.requiresApproval`, message: '必须是布尔值' })
      if (raw.inputs !== undefined) {
        for (const [inputIndex, input] of array(raw.inputs, `${path}.inputs`, errors, 50).entries()) {
          const selector = text(input, `${path}.inputs[${inputIndex}]`, errors, 140)
          if (selector && !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/i.test(selector))
            errors.push({ path: `${path}.inputs[${inputIndex}]`, message: '输入必须为 nodeId.artifact 形式' })
        }
      }
      if (raw.outputSchema !== undefined) schemaFile(raw.outputSchema, `${path}.outputSchema`, errors)
      if (!workspaces.has(String(raw.workspace)))
        errors.push({ path: `${path}.workspace`, message: '必须是 read-only、isolated-write 或 integrate' })
      if (raw.outputs !== undefined) {
        const names = new Set<string>()
        for (const [outputIndex, output] of array(raw.outputs, `${path}.outputs`, errors, 32).entries()) {
          const name = identifier(output, `${path}.outputs[${outputIndex}]`, errors)
          if (name && names.has(name))
            errors.push({ path: `${path}.outputs[${outputIndex}]`, message: '产物名称不能重复' })
          names.add(name)
        }
      }
      if (raw.model !== undefined) modelDeclaration(raw.model, `${path}.model`, errors)
    }
  }
  if (errors.length) throw new DefinitionError(errors)
  return value as WorkflowDefinition
}

export function compileWorkflow(
  workflow: WorkflowDefinition,
  agents: ReadonlySet<string>,
  schemas: ReadonlySet<string>,
): CompiledWorkflow {
  const errors: ConfigurationDiagnostic[] = []
  const byId = new Map(workflow.nodes.map((node) => [node.id, node]))
  for (const [index, node] of workflow.nodes.entries()) {
    if (!agents.has(node.agent)) errors.push({ path: `nodes[${index}].agent`, message: `Agent 不存在：${node.agent}` })
    for (const [depIndex, dependency] of node.dependsOn.entries())
      if (!byId.has(dependency))
        errors.push({ path: `nodes[${index}].dependsOn[${depIndex}]`, message: `依赖节点不存在：${dependency}` })
    for (const [inputIndex, selector] of (node.inputs ?? []).entries()) {
      const source = selector.split('.')[0]
      if (!byId.has(source)) errors.push({ path: `nodes[${index}].inputs[${inputIndex}]`, message: `输入节点不存在：${source}` })
      if (source === node.id) errors.push({ path: `nodes[${index}].inputs[${inputIndex}]`, message: '节点不能读取自身产物' })
    }
    if (node.outputSchema && !schemas.has(node.outputSchema))
      errors.push({ path: `nodes[${index}].outputSchema`, message: `Schema 不存在：${node.outputSchema}` })
    if (node.workspace === 'integrate' && node.dependsOn.length === 0)
      errors.push({ path: `nodes[${index}].workspace`, message: '集成节点必须依赖至少一个已完成节点' })
    if (node.workspace === 'integrate' && !(node.outputs ?? []).includes('integrated-commit'))
      errors.push({ path: `nodes[${index}].outputs`, message: '集成节点必须声明 integrated-commit 产物' })
    if (node.workspace !== 'read-only' && node.workspace !== 'integrate' && node.workspace !== 'isolated-write')
      errors.push({ path: `nodes[${index}].workspace`, message: '工作区策略无效' })
  }
  const cycle = findCycle(workflow.nodes)
  if (cycle) errors.push({ path: 'nodes', message: `工作流包含循环依赖：${cycle.join(' → ')}` })
  if (errors.length) throw new DefinitionError(errors)

  const depth = new Map<string, number>()
  const visit = (id: string): number => {
    if (depth.has(id)) return depth.get(id)!
    const node = byId.get(id)!
    const value: number = node.dependsOn.length ? 1 + Math.max(...node.dependsOn.map((dep) => visit(dep))) : 0
    depth.set(id, value)
    return value
  }
  for (const node of workflow.nodes) visit(node.id)
  const levels = [...new Set(depth.values())]
    .sort((a, b) => a - b)
    .map((level) => workflow.nodes.filter((node) => depth.get(node.id) === level).map((node) => node.id))
  return {
    id: workflow.id,
    levels,
    nodeCount: workflow.nodes.length,
    edges: workflow.nodes.flatMap((node: WorkflowNode) => node.dependsOn.map((from) => ({ from, to: node.id }))),
  }
}

function findCycle(nodes: WorkflowNode[]): string[] | undefined {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const state = new Map<string, 'visiting' | 'done'>()
  const path: string[] = []
  const visit = (id: string): string[] | undefined => {
    if (state.get(id) === 'visiting') return [...path.slice(path.indexOf(id)), id]
    if (state.get(id) === 'done') return undefined
    state.set(id, 'visiting')
    path.push(id)
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      const found = visit(dependency)
      if (found) return found
    }
    path.pop()
    state.set(id, 'done')
    return undefined
  }
  for (const node of nodes) {
    const found = visit(node.id)
    if (found) return found
  }
  return undefined
}
