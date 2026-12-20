import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RunJson, ScopeItem, WorkTree } from '../shared/types.ts'

type Kind = 'mission' | 'slice'
type Row = {
  name: string
  id: string | null
  mission?: string
  status?: string
  proof?: string
  path?: string
}
const missionName = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/
const sliceSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function checkNode(path: string) {
  const node = lstatSync(path, { throwIfNoEntry: false })
  if (node?.isSymbolicLink()) throw new Error('工作树路径包含符号链接')
  return node
}

function canonicalReportedPath(path: string) {
  let current = resolve(path)
  const remaining: string[] = []
  while (true) {
    try {
      return join(realpathSync(current), ...remaining.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return current
      const parent = dirname(current)
      if (parent === current) return current
      remaining.push(basename(current))
      current = parent
    }
  }
}

// Only accept a literal missions.root. Never let an unchecked YAML override redirect rig.
function missionsRoot(path: string) {
  const manifest = join(path, 'project.yaml')
  const file = checkNode(manifest)
  if (!file) return 'missions'
  if (!file.isFile()) throw new Error('project.yaml 不是普通文件')
  const text = readFileSync(manifest, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
    .join('\n')
  const root =
    /^missions: *(?:#.*)?\n +root: *(['"]?)([\w.-]+(?:\/[\w.-]+)*)\1(?: +#.*)? *$(?!\n[ \t])/m.exec(text)
  if (
    /\\|\broot\b/.test(text.replace(root?.[0] ?? '', '')) ||
    root?.[2].split('/').some((part) => part === '..' || part === '.')
  ) {
    throw new Error('无法安全解析 project.yaml 的 missions.root，请使用工作区内的相对目录')
  }
  return root?.[2] ?? 'missions'
}

// Both ls commands open mission and slice metadata, including closed/ and legacy README.md.
function checkTree(dir: string, depth = 0) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('工作树路径包含符号链接')
    if (!entry.isDirectory() || depth === 3) continue
    if (depth === 1 && entry.name !== 'slices' && entry.name !== 'closed') continue
    checkTree(join(dir, entry.name), depth + 1)
  }
}

function inspect(path: string) {
  const node = checkNode(path)
  if (!node?.isDirectory()) throw new Error('工作区路径不是目录')
  path = realpathSync(path)
  const conventional = checkNode(join(path, 'missions'))
  if (basename(path) === 'missions' && !conventional?.isDirectory())
    throw new Error('工作区缺少 missions 子目录')
  let root = path
  for (const part of missionsRoot(path).split('/')) {
    root = join(root, part)
    const node = checkNode(root)
    if (!node) {
      if (conventional) throw new Error('project.yaml 指定的工作树不存在')
      return
    }
    if (!node.isDirectory()) throw new Error('工作树路径不是目录')
    checkNode(join(root, 'project.yaml'))
  }
  checkTree(root)
  return root
}

function items(rows: Row[], root: string, parents?: Map<string, string>): ScopeItem[] {
  if (!Array.isArray(rows)) throw new Error('OpenRig 工作树列表无效')
  const ids = new Set<string>()
  return rows.map((row) => {
    if (
      !row ||
      typeof row.name !== 'string' ||
      !row.name ||
      /[/\\]/.test(row.name) ||
      ['.', '..'].includes(row.name) ||
      (row.id != null && (typeof row.id !== 'string' || !row.id))
    )
      throw new Error('OpenRig 工作树条目无效')
    const mission = row.mission && parents?.get(row.mission)
    if (parents && !mission) throw new Error('无法核实 Slice 所属的 Mission，请刷新工作树')
    const paths = parents
      ? ['slices', 'closed'].map((dir) => join(root, row.mission!, dir, row.name))
      : [join(root, row.name)]
    if (row.path !== undefined) {
      const reported = canonicalReportedPath(row.path)
      if (!paths.includes(reported)) throw new Error('OpenRig 返回的路径不属于当前工作树')
    }
    // Older README-backed nodes may not yet have a dot-ID.
    const id = row.id ?? (mission ? `legacy:${mission}/${row.name}` : `legacy:${row.name}`)
    if (ids.has(id)) throw new Error('工作树存在重复 ID，无法核实目标')
    ids.add(id)
    const item: ScopeItem = { id, name: row.name }
    if (mission) item.mission = mission
    if (typeof row.status === 'string') item.status = row.status
    if (typeof row.proof === 'string') item.proof = row.proof
    return item
  })
}

export class Scopes {
  private pending = new Map<string, { key: string; job: Promise<WorkTree> }>()
  constructor(private run: RunJson) {}

  async read(path: string): Promise<WorkTree> {
    const root = inspect(path)
    // With no local tree, `scope ls` can fall back to the user's configured workspace.
    if (!root) return { missions: [], slices: [] }
    const args = ['scope', '--workspace', path]
    const [m, s] = await Promise.all([
      this.run([...args, 'mission', 'ls', '--json'], path),
      this.run([...args, 'slice', 'ls', '--state', 'all', '--json'], path),
    ])
    const missions = items(m?.missions, root)
    const parents = new Map(missions.map((m) => [m.name, m.id]))
    if (parents.size !== missions.length) throw new Error('工作树存在同名 Mission')
    return { missions, slices: items(s?.slices, root, parents) }
  }

  async create(path: string, kind: Kind, name: string, mission?: string): Promise<WorkTree> {
    if (kind !== 'mission' && kind !== 'slice') throw new Error('无效的工作树类型')
    if (
      typeof name !== 'string' ||
      name.length > 64 ||
      !(kind === 'mission' ? missionName : sliceSlug).test(name)
    ) {
      throw new Error(
        kind === 'mission'
          ? 'Mission 名称限 1 至 64 个英文字母或数字，单词间可用 . _ - 分隔'
          : 'Slice 名称限 1 至 64 个小写英文字母或数字，单词间可用 - 分隔',
      )
    }
    if (
      kind === 'slice' &&
      (typeof mission !== 'string' || !mission || /[\s/\\]/.test(mission) || mission.startsWith('-'))
    ) {
      throw new Error('请选择所属 Mission')
    }
    // rig allocates IDs from peer scopes. Serialize the whole read/create/verify per workspace.
    const prior = this.pending.get(path)
    const key = JSON.stringify([kind, name, mission])
    if (prior?.key === key) return prior.job
    const start = () => this.createAndVerify(path, kind, name, mission)
    const job = prior ? prior.job.then(start, start) : start()
    this.pending.set(path, { key, job })
    try {
      return await job
    } finally {
      if (this.pending.get(path)?.job === job) this.pending.delete(path)
    }
  }

  private async createAndVerify(path: string, kind: Kind, name: string, mission?: string) {
    const before = await this.read(path)
    const parent =
      kind === 'slice'
        ? (before.missions.find((m) => m.id === mission) ??
          before.missions.find((m) => m.name === mission || `legacy:${m.name}` === mission))
        : undefined
    if (kind === 'slice' && (!parent || !missionName.test(parent.name)))
      throw new Error('所属 Mission 不存在或名称无效')
    const find = (tree: WorkTree) => {
      let found: ScopeItem | undefined
      if (parent) {
        // Creating the first child of a legacy mission also mints its native ID.
        const current = tree.missions.find((m) => m.name === parent.name)
        if (!current || (current.id !== parent.id && !parent.id.startsWith('legacy:')))
          throw new Error('所属 Mission 已改变')
        const matches = tree.slices.filter(
          (s) => s.mission === current.id && s.name.replace(/^\d+-/, '') === name,
        )
        if (matches.length > 1) throw new Error('该 Mission 下有多个同名 Slice，无法确认目标')
        found = matches[0]
      } else {
        found = tree.missions.find((m) => m.name === name)
      }
      if (found?.id.startsWith('legacy:')) throw new Error('同名条目缺少 OpenRig ID，无法核实创建结果')
      return found
    }
    if (find(before)) return before
    const root = inspect(path)
    if (parent && !root) throw new Error('所属 Mission 已改变')
    if (!parent && root && checkNode(join(root, name))) throw new Error('同名目录或文件已存在')
    const target = parent ? [parent.name, name] : [name]
    let result
    try {
      result = await this.run(['scope', '--workspace', path, kind, 'create', ...target, '--json'], path)
    } catch (error) {
      // A timeout may arrive after the CLI has persisted the new scope.
      const after = await this.read(path)
      if (find(after)) return after
      throw error
    }
    const after = await this.read(path)
    const created = result?.[kind]
    const found = find(after)
    if (
      !found ||
      !created?.id ||
      found.id !== created.id ||
      found.name !== created.name ||
      (parent && created.mission !== parent.name)
    )
      throw new Error('未能从工作树核实创建结果，请刷新后核对')
    return after
  }
}
