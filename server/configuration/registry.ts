import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  type AgentDefinition,
  type AgentDocument,
  type CompiledWorkflow,
  type ConfigurationDiagnostic,
  type ConfigurationWrite,
  type MarkdownDocument,
  type ProjectConfigurationView,
  type RenderResult,
  type RunConfigurationSnapshot,
  type SchemaDocument,
  type WorkflowDefinition,
  type WorkflowDocument,
} from '../../shared/configuration.ts'
import { runtimeIds, type RuntimeId } from '../runtime-launch-plan.ts'
import { defaultConfiguration } from './defaults.ts'
import { PromptTemplateError, promptVariables, renderPrompt } from './template.ts'
import { DefinitionError, compileWorkflow, validateAgentDefinition, validateWorkflowDefinition } from './validation.ts'
import { YamlConfigurationError, maximumConfigurationBytes, parseYaml } from './yaml.ts'

const configDirectory = '.openrigweb'
const identifier = /^[a-z][a-z0-9-]{0,62}$/
const segment = /^[a-z0-9][a-z0-9._-]*$/i
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export class ConfigurationError extends Error {
  readonly statusCode = 400
}
export class ConfigurationConflictError extends Error {
  readonly statusCode = 409
  readonly code = 'configuration_conflict'
  constructor(readonly revision?: string) {
    super('配置已被其他编辑修改，请重新载入后再保存')
  }
}
function diagnostic(path: string, error: unknown): ConfigurationDiagnostic {
  if (error instanceof DefinitionError || error instanceof YamlConfigurationError) {
    const first = error.diagnostics[0]
    return { path: `${path}#${first?.path ?? '/'}`, message: first?.message ?? '配置无效' }
  }
  if (error instanceof PromptTemplateError) return { path: `${path}#template`, message: error.message }
  if (error instanceof ConfigurationError) return { path, message: error.message }
  return { path, message: '配置无法读取' }
}
function safeRelative(value: string) {
  return (
    value.length > 0 &&
    value.length <= 300 &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    value.split('/').every((part) => part !== '.' && part !== '..' && segment.test(part))
  )
}

function agentPath(id: string) {
  if (!identifier.test(id)) throw new ConfigurationError('无效的 Agent 编号')
  return `agents/${id}.yaml`
}

function workflowPath(id: string) {
  if (!identifier.test(id)) throw new ConfigurationError('无效的工作流编号')
  return `workflows/${id}.yaml`
}

function promptPath(value: string) {
  if (!safeRelative(value) || !value.toLowerCase().endsWith('.md'))
    throw new ConfigurationError('Prompt 路径必须是 prompts 内的 Markdown 相对路径')
  return `prompts/${value}`
}

function target(root: string, relative: string, createParents = false, finalDirectory = false) {
  if (!safeRelative(relative)) throw new ConfigurationError('配置路径无效')
  const parts = [configDirectory, ...relative.split('/')]
  let current = root
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    const directory = index < parts.length - 1 || finalDirectory
    if (!entry) {
      if (!createParents || !directory) return current
      try {
        mkdirSync(current, { mode: 0o700 })
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error
        const raced = lstatSync(current, { throwIfNoEntry: false })
        if (!raced || raced.isSymbolicLink() || !raced.isDirectory())
          throw new ConfigurationError('配置目录创建冲突')
      }
      continue
    }
    if (entry.isSymbolicLink()) throw new ConfigurationError('配置目录不能包含符号链接')
    if (directory && !entry.isDirectory()) throw new ConfigurationError('配置目录层级不是文件夹')
    if (!directory && entry.isDirectory()) throw new ConfigurationError('配置目标不能是文件夹')
  }
  return current
}

function readRaw(root: string, relative: string): string | undefined {
  const file = target(root, relative)
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (!entry) return undefined
  if (!entry.isFile() || entry.isSymbolicLink()) throw new ConfigurationError('配置文件类型无效')
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maximumConfigurationBytes) throw new ConfigurationError('配置文件必须小于 256 KiB')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function writeRaw(root: string, relative: string, content: string, write: ConfigurationWrite) {
  if (typeof write.content !== 'string' || Buffer.byteLength(write.content, 'utf8') > maximumConfigurationBytes)
    throw new ConfigurationError('配置正文必须小于 256 KiB')
  if (write.content.includes('\0')) throw new ConfigurationError('配置正文不能包含空字节')
  if (write.revision !== undefined && (typeof write.revision !== 'string' || !/^[0-9a-f]{64}$/.test(write.revision)))
    throw new ConfigurationError('配置修订格式无效')
  const file = target(root, relative, true)
  const existing = readRaw(root, relative)
  const revision = existing === undefined ? undefined : sha256(existing)
  if (existing !== undefined && write.revision !== revision) throw new ConfigurationConflictError(revision)
  if (existing === undefined && write.revision !== undefined) throw new ConfigurationConflictError(undefined)
  const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    writeFileSync(fd, write.content, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    // A synchronous second check catches another editor that wrote while this request was in flight.
    const current = readRaw(root, relative)
    if ((current === undefined ? undefined : sha256(current)) !== revision)
      throw new ConfigurationConflictError(current === undefined ? undefined : sha256(current))
    renameSync(temp, file)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    rmSync(temp, { force: true })
    if (error instanceof ConfigurationConflictError) throw error
    if (error instanceof ConfigurationError) throw error
    throw new ConfigurationError('配置文件写入失败')
  }
  return sha256(content)
}

function markdown(path: string, source: string): MarkdownDocument {
  const variables = promptVariables(source)
  return { path, source, revision: sha256(source), variables }
}

function walk(root: string, relative: string, diagnostics: ConfigurationDiagnostic[], files: string[]) {
  const directory = target(root, relative, false, true)
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    diagnostics.push({ path: relative, message: '配置目录不能是符号链接或文件' })
    return
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = `${relative}/${entry.name}`
    if (entry.isSymbolicLink()) {
      diagnostics.push({ path: child, message: '配置不能包含符号链接' })
    } else if (entry.isDirectory()) {
      walk(root, child, diagnostics, files)
    } else if (entry.isFile()) {
      files.push(child)
    }
  }
}

function documentRevision(contents: ReadonlyMap<string, string>) {
  const hash = createHash('sha256')
  for (const [path, content] of [...contents].sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(path).update('\0').update(content).update('\0')
  }
  return hash.digest('hex')
}

export class ConfigurationRegistry {
  read(root: string): ProjectConfigurationView {
    const diagnostics: ConfigurationDiagnostic[] = []
    const paths: string[] = []
    let initialized = false
    const directory = join(root, configDirectory)
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ConfigurationError('.openrigweb 必须是普通目录')
      initialized = true
      for (const folder of ['agents', 'prompts', 'workflows', 'schemas']) walk(root, folder, diagnostics, paths)
      const project = target(root, 'project.yaml')
      if (lstatSync(project, { throwIfNoEntry: false })) paths.push('project.yaml')
    }

    const supported = (path: string) =>
      path === 'project.yaml' || /^(?:agents|workflows)\/[^/]+\.yaml$/.test(path) ||
      /^prompts\/(?:.+\/)?[^/]+\.md$/.test(path) || /^schemas\/(?:.+\/)?[^/]+\.json$/.test(path)
    const contents = new Map<string, string>()
    for (const path of [...new Set(paths)].filter(supported).sort()) {
      try {
        const value = readRaw(root, path)
        if (value !== undefined) contents.set(path, value)
      } catch (error) {
        diagnostics.push(diagnostic(path, error))
      }
    }

    const prompts = new Map<string, MarkdownDocument>()
    for (const [path, source] of contents) {
      if (!path.startsWith('prompts/')) continue
      try {
        prompts.set(path, markdown(path, source))
      } catch (error) {
        diagnostics.push(diagnostic(path, error))
      }
    }

    const schemaDocuments: SchemaDocument[] = []
    for (const [path, source] of contents) {
      if (!path.startsWith('schemas/')) continue
      try {
        schemaDocuments.push({ path, source, revision: sha256(source), value: JSON.parse(source) })
      } catch {
        diagnostics.push({ path, message: 'Schema 必须是合法 JSON' })
      }
    }
    const schemas = new Set(schemaDocuments.map((schema) => schema.path))

    const agents: AgentDocument[] = []
    for (const [path, source] of contents) {
      if (!path.startsWith('agents/')) continue
      try {
        const definition = validateAgentDefinition(parseYaml(source, path))
        if (path !== agentPath(definition.id)) {
          diagnostics.push({ path, message: `Agent 编号必须与文件名 ${definition.id}.yaml 一致` })
          continue
        }
        const prompt = prompts.get(definition.prompt.file)
        if (!prompt) {
          diagnostics.push({ path: `${path}#prompt.file`, message: `Prompt 不存在或无效：${definition.prompt.file}` })
          continue
        }
        const schemaFields = ['inputSchema', 'outputSchema'] as const
        const invalidSchema = schemaFields
          .map((field) => [field, definition.io?.[field]] as const)
          .find(([, schema]) => schema !== undefined && !schemas.has(schema))
        if (invalidSchema) {
          diagnostics.push({
            path: `${path}#io.${invalidSchema[0]}`,
            message: `Schema 不存在或不是合法 JSON：${invalidSchema[1]}`,
          })
          continue
        }
        agents.push({ path, source, revision: sha256(source), definition, prompt })
      } catch (error) {
        diagnostics.push(diagnostic(path, error))
      }
    }

    const validAgents = new Set(agents.map((item) => item.definition.id))
    const workflows: WorkflowDocument[] = []
    for (const [path, source] of contents) {
      if (!path.startsWith('workflows/')) continue
      try {
        const definition = validateWorkflowDefinition(parseYaml(source, path))
        if (path !== workflowPath(definition.id)) {
          diagnostics.push({ path, message: `工作流编号必须与文件名 ${definition.id}.yaml 一致` })
          continue
        }
        const compiled = compileWorkflow(definition, validAgents, schemas)
        workflows.push({ path, source, revision: sha256(source), definition, levels: compiled.levels })
      } catch (error) {
        diagnostics.push(diagnostic(path, error))
      }
    }

    const order = (left: { definition: { id: string } }, right: { definition: { id: string } }) =>
      left.definition.id.localeCompare(right.definition.id)
    return {
      initialized,
      revision: documentRevision(contents),
      agents: agents.sort(order),
      prompts: [...prompts.values()].sort((a, b) => a.path.localeCompare(b.path)),
      schemas: [...schemas].sort(),
      schemaDocuments: schemaDocuments.sort((a, b) => a.path.localeCompare(b.path)),
      workflows: workflows.sort(order),
      diagnostics,
    }
  }

  captureRun(root: string, workflowId: string, capturedAt = new Date().toISOString()): RunConfigurationSnapshot {
    const view = this.read(root)
    const workflow = view.workflows.find((item) => item.definition.id === workflowId)
    if (!workflow) throw new ConfigurationError(`找不到有效工作流：${workflowId}`)

    const agentIds = new Set(workflow.definition.nodes.map((node) => node.agent))
    const agents = []
    const schemaPaths = new Set<string>()
    for (const id of agentIds) {
      const agent = view.agents.find((item) => item.definition.id === id)
      if (!agent) throw new ConfigurationError(`工作流引用了不存在的 Agent：${id}`)
      agents.push({
        source: agent.source,
        definition: agent.definition,
        definitionRevision: agent.revision,
        prompt: { path: agent.prompt.path, source: agent.prompt.source, revision: agent.prompt.revision },
      })
      for (const schema of [agent.definition.io?.inputSchema, agent.definition.io?.outputSchema]) {
        if (schema) schemaPaths.add(schema)
      }
    }
    for (const node of workflow.definition.nodes) {
      if (node.outputSchema) schemaPaths.add(node.outputSchema)
    }
    const schemaDocuments = view.schemaDocuments.filter((schema) => schemaPaths.has(schema.path))
    if (schemaDocuments.length !== schemaPaths.size) throw new ConfigurationError('工作流引用了不存在的 Schema')

    return {
      capturedAt,
      revision: view.revision,
      workflowId,
      workflow: {
        path: workflow.path,
        source: workflow.source,
        revision: workflow.revision,
        definition: workflow.definition,
        levels: workflow.levels,
      },
      agents,
      schemas: schemaDocuments,
    }
  }

  ensureDefaults(root: string, runtime: RuntimeId): ProjectConfigurationView {
    if (!runtimeIds.includes(runtime)) throw new ConfigurationError('项目的运行时不受支持')
    const destination = join(root, configDirectory)
    const existing = lstatSync(destination, { throwIfNoEntry: false })
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory())
        throw new ConfigurationError('.openrigweb 必须是普通目录')
      return this.read(root)
    }

    const files = defaultConfiguration(runtime)
    const staging = join(root, `.openrigweb.${randomUUID()}.tmp`)
    try {
      mkdirSync(staging, { mode: 0o700 })
      for (const file of files) writeRaw(staging, file.path, file.content, { content: file.content })
      try {
        // The directory rename publishes the complete starter configuration or nothing at all.
        renameSync(join(staging, configDirectory), destination)
      } catch (error) {
        const raced = lstatSync(destination, { throwIfNoEntry: false })
        if (!raced || raced.isSymbolicLink() || !raced.isDirectory()) throw error
      }
    } catch (error) {
      if (error instanceof ConfigurationError || error instanceof ConfigurationConflictError) throw error
      throw new ConfigurationError('初始化项目配置失败')
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    return this.read(root)
  }

  writeAgent(root: string, id: string, write: ConfigurationWrite): AgentDocument {
    const path = agentPath(id)
    const definition = validateAgentDefinition(parseYaml(write.content, path))
    if (definition.id !== id) throw new DefinitionError([{ path: 'id', message: `必须为 ${id}` }])
    const prompt = this.promptReference(root, definition.prompt.file)
    for (const field of ['inputSchema', 'outputSchema'] as const) {
      const schema = definition.io?.[field]
      if (schema !== undefined) this.schemaReference(root, field, schema)
    }
    writeRaw(root, path, write.content, write)
    return { path, source: write.content, revision: sha256(write.content), definition, prompt }
  }

  writePrompt(root: string, path: string, write: ConfigurationWrite): MarkdownDocument {
    const fullPath = promptPath(path)
    promptVariables(write.content)
    writeRaw(root, fullPath, write.content, write)
    return markdown(fullPath, write.content)
  }

  validateWorkflow(root: string, content: string): CompiledWorkflow {
    const definition = validateWorkflowDefinition(parseYaml(content, 'workflow.yaml'))
    const view = this.read(root)
    return compileWorkflow(
      definition,
      new Set(view.agents.map((agent) => agent.definition.id)),
      new Set(view.schemas),
    )
  }

  writeWorkflow(root: string, id: string, write: ConfigurationWrite): WorkflowDocument {
    const path = workflowPath(id)
    const definition = validateWorkflowDefinition(parseYaml(write.content, path))
    if (definition.id !== id) throw new DefinitionError([{ path: 'id', message: `必须为 ${id}` }])
    const view = this.read(root)
    const compiled = compileWorkflow(
      definition,
      new Set(view.agents.map((agent) => agent.definition.id)),
      new Set(view.schemas),
    )
    writeRaw(root, path, write.content, write)
    return { path, source: write.content, revision: sha256(write.content), definition, levels: compiled.levels }
  }

  render(root: string, agentId: string, variables: Record<string, string>): RenderResult {
    const agent = this.read(root).agents.find((item) => item.definition.id === agentId)
    if (!agent) throw new ConfigurationError('找不到有效的 Agent')
    const result = renderPrompt(agent.prompt.source, variables)
    return {
      agentId,
      promptRevision: agent.prompt.revision,
      source: agent.prompt.source,
      rendered: result.rendered,
      renderedRevision: sha256(result.rendered),
      variables: result.variables,
    }
  }

  private promptReference(root: string, path: string): MarkdownDocument {
    try {
      const source = readRaw(root, path)
      if (source === undefined)
        throw new DefinitionError([{ path: 'prompt.file', message: `Prompt 文件不存在：${path}` }])
      return markdown(path, source)
    } catch (error) {
      if (error instanceof DefinitionError) throw error
      if (error instanceof PromptTemplateError)
        throw new DefinitionError([{ path: 'prompt.file', message: error.message }])
      if (error instanceof ConfigurationError)
        throw new DefinitionError([{ path: 'prompt.file', message: error.message }])
      throw error
    }
  }

  private schemaReference(root: string, field: 'inputSchema' | 'outputSchema', path: string) {
    let source: string | undefined
    try {
      source = readRaw(root, path)
    } catch (error) {
      throw new DefinitionError([{
        path: `io.${field}`,
        message: error instanceof Error ? error.message : 'Schema 无法读取',
      }])
    }
    if (source === undefined)
      throw new DefinitionError([{ path: `io.${field}`, message: `Schema 文件不存在：${path}` }])
    try {
      JSON.parse(source)
    } catch {
      throw new DefinitionError([{ path: `io.${field}`, message: `Schema 不是合法 JSON：${path}` }])
    }
  }
}

