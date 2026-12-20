import { createHmac, randomBytes } from 'node:crypto'
import {
  accessSync,
  constants,
  readFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { Preview, RunJson } from '../shared/types.ts'

function checkNode(path: string, directory = true) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw new Error('无法检查目录权限')
  }
  if (stat.isSymbolicLink()) throw new Error('项目路径或初始化目标包含符号链接')
  if (directory && !stat.isDirectory()) throw new Error('路径不是目录')
  return true
}

export class Workspaces {
  private key = randomBytes(32)
  readonly roots: string[]
  private rootEntries: { input: string; canonical: string }[]

  constructor(roots: string[], private run: RunJson) {
    this.rootEntries = roots.map((input) => {
      const root = resolve(input)
      const node = lstatSync(root, { throwIfNoEntry: false })
      if (!node) throw new Error('项目根目录不存在')
      if (node.isSymbolicLink()) throw new Error('项目根目录不能是符号链接')
      if (!node.isDirectory()) throw new Error('项目根目录不是目录')
      return { input: root, canonical: realpathSync(root) }
    })
    this.roots = [...new Set(this.rootEntries.map((root) => root.canonical))]
  }

  inspect(input: string, create = false) {
    if (
      !input ||
      !isAbsolute(input) ||
      input.length > 1024 ||
      /[\x00-\x1f]/.test(input) ||
      input.split(/[\\/]/).includes('..')
    )
      throw new Error('请使用允许目录下的绝对路径')
    const requested = resolve(input)
    const entry = this.rootEntries.find(
      ({ input: root, canonical }) =>
        requested.startsWith(root + sep) || requested.startsWith(canonical + sep),
    )
    if (!entry) throw new Error('请选择允许的项目根目录下的子目录')
    const matched = requested.startsWith(entry.input + sep) ? entry.input : entry.canonical
    const relative = requested.slice(matched.length + 1)
    const parts = relative.split(sep).filter(Boolean)
    if (!parts.length) throw new Error('请选择允许的项目根目录下的子目录')
    let current = entry.canonical
    const path = join(entry.canonical, ...parts)
    for (const part of parts) {
      const next = join(current, part)
      if (!checkNode(next)) {
        accessSync(current, constants.W_OK | constants.X_OK)
        if (!create) return { path, kind: 'new' as const }
        mkdirSync(next, { mode: 0o700 })
      }
      current = realpathSync(next)
    }
    for (const file of [
      'project.yaml',
      'workspace.yaml',
      'SPEC.md',
      '.gitignore',
      'missions',
      'exhaust',
    ])
      checkNode(join(path, file), false)
    const marker = ['project', 'workspace'].some((type) => {
      const file = join(path, type + '.yaml')
      const meta = lstatSync(file, { throwIfNoEntry: false })
      if (!meta?.isFile() || meta.size > 256 * 1024) return false
      const schema = /^schema:\s*['"]?openrig\.(project|workspace)\/v[\w.-]+['"]?\s*(?:#.*)?$/m.exec(
        readFileSync(file, 'utf8'),
      )
      return schema?.[1] === type
    })
    const kind: Preview['kind'] = marker ? 'workspace' : readdirSync(path).length ? 'nonempty' : 'empty'
    return { path, kind }
  }
  async preview(input: string): Promise<Preview> {
    const { path, kind } = this.inspect(input)
    let files: string[] = []
    if (kind !== 'workspace') {
      const plan = await this.run(['config', 'init-workspace', '--root', path, '--dry-run', '--json'])
      files = [
        ...(plan.subdirs ?? []).filter((x: any) => x.created).map((x: any) => x.name + '/'),
        ...(plan.files ?? []).filter((x: any) => x.created).map((x: any) => x.relPath),
      ]
      if (plan.existingProject) throw new Error('已发现其他项目，请核查工作区')
    }
    const token = createHmac('sha256', this.key)
      .update(JSON.stringify({ path, kind, files }))
      .digest('hex')
    return { path, kind, files, token }
  }
  async prepare(input: string, token?: string) {
    const check = this.inspect(input)
    if (check.kind === 'workspace') return
    if (check.kind === 'nonempty' && (!token || (await this.preview(input)).token !== token))
      throw new Error('目录非空，需预览并确认初始化')
    const { path, kind } = this.inspect(input, true)
    if (kind !== check.kind && !(check.kind === 'new' && kind === 'empty'))
      throw new Error('目录状态已改变，请重新确认')
    accessSync(path, constants.W_OK | constants.X_OK)
    await this.run(['config', 'init-workspace', '--root', path, '--json'])
    this.require(path)
  }
  require(input: string) {
    const { path, kind } = this.inspect(input)
    if (kind !== 'workspace') throw new Error('找不到已登记的 OpenRig 工作区')
    return path
  }
}
