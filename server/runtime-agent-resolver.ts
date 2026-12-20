import { lstatSync } from 'node:fs'
import type { Role } from '../shared/development.ts'
import type { RunJson } from '../shared/types.ts'
import { resolvePlatformPaths, type PlatformPaths } from './platform-paths.ts'
import { isAgentId } from './seat-identity.ts'

export const roleAgentNames: Readonly<Record<Role, string>> = {
  lead: 'orchestrator',
  frontend: 'implementer',
  backend: 'implementer',
  builder: 'implementer',
  qa: 'qa',
  reviewer: 'independent-reviewer',
}

interface AgentSpec {
  id: string
  kind: 'agent'
  name: string
  resolvedSourcePath: string
}

function requiredText(value: unknown, name: string, maximum: number) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > maximum ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new Error(`OpenRig Agent 目录字段无效：${name}`)
  return value
}

function parseAgentSpecs(value: unknown): AgentSpec[] {
  if (!Array.isArray(value))
    throw new Error('OpenRig Agent 目录格式无效')
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('OpenRig Agent 目录条目无效')
    const row = entry as Record<string, unknown>
    const id = requiredText(row.id, 'id', 200)
    const name = requiredText(row.name, 'name', 128)
    const resolvedSourcePath = requiredText(
      row.resolvedSourcePath,
      'resolvedSourcePath',
      4096,
    )
    if (row.kind !== 'agent') throw new Error('OpenRig Agent 目录条目无效')
    return { id, kind: 'agent', name, resolvedSourcePath }
  })
}

function selectedOpenRigAgentId(agentId: string, explicit: string | undefined) {
  if (!isAgentId(agentId)) throw new Error('无效的 Agent 编号')
  if (explicit !== undefined) {
    if (
      typeof explicit !== 'string' ||
      !explicit ||
      explicit.length > 200 ||
      /[\x00-\x1f\x7f]/.test(explicit)
    )
      throw new Error('OpenRig Agent 编号无效')
    return explicit
  }
  if (Object.hasOwn(roleAgentNames, agentId)) return roleAgentNames[agentId as Role]
  throw new Error(`Agent ${agentId} 未配置 runtime.openRigAgentId`)
}

export function agentRefForAgent(
  agentId: string,
  specs: readonly AgentSpec[],
  explicitOpenRigAgentId?: string,
) {
  const selected = selectedOpenRigAgentId(agentId, explicitOpenRigAgentId)
  const matches = explicitOpenRigAgentId === undefined
    ? specs.filter((spec) => spec.name === selected)
    : specs.filter((spec) => spec.id === selected)
  if (matches.length !== 1)
    throw new Error(`无法唯一解析 Agent ${agentId} 的 OpenRig Agent：${selected}`)
  return `path:${matches[0].resolvedSourcePath}`
}

export class RuntimeAgentResolver {
  constructor(
    private readonly run: RunJson,
    private readonly paths: PlatformPaths = resolvePlatformPaths(),
  ) {}

  async resolve(agentId: string, openRigAgentId?: string): Promise<string> {
    const selected = selectedOpenRigAgentId(agentId, openRigAgentId)
    const raw = await this.run(
      ['specs', 'ls', '--kind', 'agent', '--include-builtins', '--json'],
      this.paths.home,
      30_000,
    )
    const specs = parseAgentSpecs(raw)
    const matches = openRigAgentId === undefined
      ? specs.filter((spec) => spec.name === selected)
      : specs.filter((spec) => spec.id === selected)
    if (matches.length !== 1)
      throw new Error(`无法唯一解析 Agent ${agentId} 的 OpenRig Agent：${selected}`)
    const path = matches[0].resolvedSourcePath
    if (!this.paths.pathApi.isAbsolute(path))
      throw new Error('OpenRig Agent 路径不是绝对路径')
    let entry
    try {
      entry = lstatSync(path)
    } catch {
      throw new Error('OpenRig Agent 文件不存在或无法读取')
    }
    if (!entry.isFile() || entry.isSymbolicLink())
      throw new Error('OpenRig Agent 路径必须是普通文件且不能是符号链接')
    return agentRefForAgent(agentId, specs, openRigAgentId)
  }
}
