import { execFile } from 'node:child_process'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { WorkflowWorkspace } from '../../shared/configuration.ts'

const exec = promisify(execFile)
const segment = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function porcelainPaths(output: string) {
  const records = output.split('\0')
  const paths: string[] = []
  for (let index = 0; index < records.length; index += 1) {
    const entry = records[index]
    if (!entry) continue
    const status = entry.slice(0, 2)
    const path = entry.slice(3)
    if (path) paths.push(path)
    // With -z, rename and copy entries carry the original path in the next NUL field.
    if (status.includes('R') || status.includes('C')) {
      const original = records[index + 1]
      if (original) paths.push(original)
      index += 1
    }
  }
  return [...new Set(paths)].sort()
}

export interface WorkspacePlan {
  version: 1
  runId: string
  storageRoot: string
  repositoryRoot: string
  baseCommit: string
  dirtyPaths: string[]
  nodes: Record<string, { mode: WorkflowWorkspace; worktreeRoot: string }>
}

export interface AttemptWorkspace {
  path: string
  branch?: string
  baseCommit: string
}

export interface IntegrationResult {
  ok: boolean
  commit?: string
  conflicts: string[]
}

export interface WorkspacePlanNode {
  id: string
  workspace: WorkflowWorkspace
}

export class GitWorkspaceError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_repository'
      | 'unsafe_path'
      | 'git_failed'
      | 'invalid_commit'
      | 'verification_failed'
      | 'conflict'
      | 'dirty',
  ) {
    super(message)
    this.name = 'GitWorkspaceError'
  }
}

function checkedSegment(value: string, label: string) {
  if (!segment.test(value) || value === '.' || value === '..')
    throw new GitWorkspaceError(`${label} 不是安全的路径片段`, 'unsafe_path')
  return value
}

function contained(root: string, candidate: string) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function canonicalAbsolute(path: string) {
  return isAbsolute(path) && resolve(path) === path
}

function validRelativeGitPath(path: string) {
  if (!path || path.includes('\\') || isAbsolute(path) || path.includes('\0')) return false
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** Validate persisted plan data without touching the filesystem. */
export function validateWorkspacePlan(
  value: unknown,
  expected?: { runId?: string; nodes?: ReadonlyArray<WorkspacePlanNode> },
): WorkspacePlan {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GitWorkspaceError('运行工作区计划已损坏', 'unsafe_path')
  const plan = value as Record<string, unknown>
  if (plan.version !== 1 || !text(plan.runId, 128) || !segment.test(String(plan.runId)))
    throw new GitWorkspaceError('运行工作区计划版本或运行编号无效', 'unsafe_path')
  if (!canonicalAbsolute(String(plan.storageRoot)) || !canonicalAbsolute(String(plan.repositoryRoot)))
    throw new GitWorkspaceError('运行工作区计划的仓库路径无效', 'unsafe_path')
  if (!commitId.test(String(plan.baseCommit)))
    throw new GitWorkspaceError('运行工作区计划的基线提交无效', 'unsafe_path')
  if (!Array.isArray(plan.dirtyPaths) || !plan.dirtyPaths.every((path) => typeof path === 'string' && validRelativeGitPath(path)))
    throw new GitWorkspaceError('运行工作区计划的脏路径无效', 'unsafe_path')
  if (!plan.nodes || typeof plan.nodes !== 'object' || Array.isArray(plan.nodes))
    throw new GitWorkspaceError('运行工作区计划的节点无效', 'unsafe_path')
  const rawNodes = plan.nodes as Record<string, unknown>
  const expectedNodes = expected?.nodes ?? Object.entries(rawNodes).map(([id, raw]) => ({
    id,
    workspace: (raw as { mode?: WorkflowWorkspace } | undefined)?.mode as WorkflowWorkspace,
  }))
  if (expected?.runId !== undefined && plan.runId !== expected.runId)
    throw new GitWorkspaceError('运行工作区计划与运行编号不一致', 'unsafe_path')
  if (Object.keys(rawNodes).length !== expectedNodes.length)
    throw new GitWorkspaceError('运行工作区计划的节点集合无效', 'unsafe_path')
  const storageRoot = String(plan.storageRoot)
  const nodes: WorkspacePlan['nodes'] = {}
  for (const node of expectedNodes) {
    if (!segment.test(node.id) || !['read-only', 'isolated-write', 'integrate'].includes(node.workspace))
      throw new GitWorkspaceError('运行工作区计划的节点模式无效', 'unsafe_path')
    const raw = rawNodes[node.id] as Record<string, unknown> | undefined
    if (!raw || raw.mode !== node.workspace || !canonicalAbsolute(String(raw.worktreeRoot)))
      throw new GitWorkspaceError('运行工作区计划缺少节点工作区', 'unsafe_path')
    const expectedRoot = resolve(storageRoot, String(plan.runId), node.id)
    if (String(raw.worktreeRoot) !== expectedRoot || basename(dirname(String(raw.worktreeRoot))) !== plan.runId || basename(String(raw.worktreeRoot)) !== node.id)
      throw new GitWorkspaceError('节点工作区路径不在冻结的受控位置', 'unsafe_path')
    nodes[node.id] = { mode: node.workspace, worktreeRoot: String(raw.worktreeRoot) }
  }
  return {
    version: 1,
    runId: String(plan.runId),
    storageRoot,
    repositoryRoot: String(plan.repositoryRoot),
    baseCommit: String(plan.baseCommit),
    dirtyPaths: [...new Set(plan.dirtyPaths as string[])].sort(),
    nodes,
  }
}

/** Pure identity derivation shared by the store, verifier and scheduler. */
export function deriveAttemptWorkspace(plan: WorkspacePlan, nodeId: string, attemptId: string): AttemptWorkspace {
  const checked = validateWorkspacePlan(plan)
  checkedSegment(nodeId, 'nodeId')
  checkedSegment(attemptId, 'attemptId')
  const node = checked.nodes[nodeId]
  if (!node) throw new GitWorkspaceError('运行计划缺少节点工作区', 'unsafe_path')
  const path = resolve(node.worktreeRoot, attemptId)
  if (!canonicalAbsolute(path) || !contained(checked.storageRoot, path))
    throw new GitWorkspaceError('尝试路径不在受控工作区内', 'unsafe_path')
  const branch = node.mode === 'read-only'
    ? undefined
    : `openrigweb/${checked.baseCommit.slice(0, 8)}/${nodeId}/${attemptId}`.replaceAll(/[^a-zA-Z0-9/_-]/g, '-')
  return { path, ...(branch === undefined ? {} : { branch }), baseCommit: checked.baseCommit }
}

export function validateAttemptWorkspace(
  value: unknown,
  plan: WorkspacePlan,
  nodeId: string,
  attemptId: string,
): AttemptWorkspace {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GitWorkspaceError('尝试工作区记录已损坏', 'unsafe_path')
  const raw = value as Record<string, unknown>
  const expected = deriveAttemptWorkspace(plan, nodeId, attemptId)
  if (raw.path !== expected.path || raw.branch !== expected.branch || raw.baseCommit !== expected.baseCommit)
    throw new GitWorkspaceError('尝试工作区身份与运行计划不匹配', 'unsafe_path')
  return expected
}

function text(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !value.includes('\0')
}

async function pathKind(path: string): Promise<'missing' | 'directory' | 'other'> {
  try {
    const entry = await lstat(path)
    return entry.isDirectory() ? 'directory' : 'other'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw new GitWorkspaceError(`无法检查受控工作区路径：${error instanceof Error ? error.message : '未知错误'}`, 'git_failed')
  }
}

/** Owns only worktrees below its private data root. Git history remains in the source repository. */
export class GitWorkspaceManager {
  private readonly storageRoot: string

  constructor(storageRoot: string) {
    this.storageRoot = resolve(storageRoot)
  }

  private async git(cwd: string, args: string[], allowFailure = false, rawOutput = false) {
    try {
      const result = await exec('git', args, {
        cwd,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH ?? '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      })
      return {
        stdout: rawOutput ? result.stdout : result.stdout.trim(),
        stderr: result.stderr.trim(),
        code: 0,
        infrastructureError: undefined as string | undefined,
      }
    } catch (error) {
      const failure = error as {
        stdout?: string
        stderr?: string
        code?: number | string | null
        signal?: string | null
        killed?: boolean
        message?: string
      }
      const stdout = String(failure.stdout ?? '').trim()
      const stderr = String(failure.stderr ?? '').trim()
      const exitCode = typeof failure.code === 'number' ? failure.code : undefined
      // A numeric code without a signal is Git's normal refusal (for example,
      // cat-file exits 128 for a missing object). Spawn errors, signals and
      // output-limit failures mean the Git process itself did not complete.
      const infrastructureError = exitCode === undefined || failure.signal || failure.killed
        ? stderr || failure.message || 'Git 进程未正常完成'
        : undefined
      if (allowFailure) {
        return {
          stdout: rawOutput ? String(failure.stdout ?? '') : stdout,
          stderr,
          code: exitCode ?? 1,
          infrastructureError,
        }
      }
      throw new GitWorkspaceError(`Git 操作失败：${infrastructureError || stderr || '未知错误'}`, 'git_failed')
    }
  }

  async inspectProject(projectPath: string) {
    const probe = await this.git(projectPath, ['rev-parse', '--show-toplevel'], true)
    if (probe.infrastructureError)
      throw new GitWorkspaceError(`Git 操作失败：${probe.infrastructureError}`, 'git_failed')
    if (probe.code !== 0) throw new GitWorkspaceError('项目必须是包含至少一个提交的 Git 仓库', 'not_repository')
    const repositoryRoot = await realpath(probe.stdout)
    const head = await this.git(repositoryRoot, ['rev-parse', '--verify', 'HEAD'], true)
    if (head.infrastructureError)
      throw new GitWorkspaceError(`Git 操作失败：${head.infrastructureError}`, 'git_failed')
    if (head.code !== 0 || !commitId.test(head.stdout))
      throw new GitWorkspaceError('项目必须包含可用的初始提交', 'not_repository')
    const status = await this.git(repositoryRoot, ['status', '--porcelain=v1', '-z'], false, true)
    return { repositoryRoot, baseCommit: head.stdout, dirtyPaths: porcelainPaths(status.stdout) }
  }

  async createPlan(runId: string, projectPath: string, nodes: ReadonlyArray<{ id: string; workspace: WorkflowWorkspace }>): Promise<WorkspacePlan> {
    checkedSegment(runId, 'runId')
    await mkdir(this.storageRoot, { recursive: true, mode: 0o700 })
    const canonicalRoot = await realpath(this.storageRoot)
    const project = await this.inspectProject(projectPath)
    const planNodes: WorkspacePlan['nodes'] = {}
    for (const node of nodes) {
      checkedSegment(node.id, 'nodeId')
      const worktreeRoot = resolve(canonicalRoot, runId, node.id)
      if (!contained(canonicalRoot, worktreeRoot))
        throw new GitWorkspaceError('worktree 路径逃出受控目录', 'unsafe_path')
      planNodes[node.id] = { mode: node.workspace, worktreeRoot }
    }
    return validateWorkspacePlan({
      version: 1,
      runId,
      storageRoot: canonicalRoot,
      ...project,
      nodes: planNodes,
    }, { runId, nodes })
  }

  private async worktreeList(repositoryRoot: string) {
    const result = await this.git(repositoryRoot, ['worktree', 'list', '--porcelain'])
    return result.stdout.split('\n\n').map((block) => {
      const values = Object.fromEntries(block.split('\n').map((line) => {
        const index = line.indexOf(' ')
        return index < 0 ? [line, 'true'] : [line.slice(0, index), line.slice(index + 1)]
      }))
      return { path: values.worktree, branch: values.branch?.replace(/^refs\/heads\//, ''), head: values.HEAD }
    }).filter((item) => item.path)
  }

  private async attemptLocation(plan: WorkspacePlan, nodeId: string, attemptId: string) {
    const checked = validateWorkspacePlan(plan)
    const root = await realpath(this.storageRoot)
    if (checked.storageRoot !== root)
      throw new GitWorkspaceError('运行计划不属于当前受控存储根', 'unsafe_path')
    const workspace = deriveAttemptWorkspace(checked, nodeId, attemptId)
    return { path: workspace.path, branch: workspace.branch }
  }

  /** Create the frozen parent path one component at a time and reject symlink escapes. */
  private async ensureContainedDirectory(root: string, target: string) {
    if (!contained(root, target))
      throw new GitWorkspaceError('受控目录逃出了工作区存储根', 'unsafe_path')
    let current = root
    for (const part of relative(root, target).split(sep).filter(Boolean)) {
      current = resolve(current, part)
      let entry
      try {
        entry = await lstat(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new GitWorkspaceError(`无法检查受控目录：${error instanceof Error ? error.message : '未知错误'}`, 'git_failed')
        try {
          await mkdir(current, { mode: 0o700 })
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== 'EEXIST')
            throw new GitWorkspaceError(`无法创建受控目录：${failure instanceof Error ? failure.message : '未知错误'}`, 'git_failed')
        }
        try { entry = await lstat(current) } catch (failure) {
          throw new GitWorkspaceError(`无法检查受控目录：${failure instanceof Error ? failure.message : '未知错误'}`, 'git_failed')
        }
      }
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new GitWorkspaceError('受控目录路径包含符号链接或非目录项', 'unsafe_path')
      let canonical: string
      try { canonical = await realpath(current) } catch (failure) {
        throw new GitWorkspaceError(`无法解析受控目录：${failure instanceof Error ? failure.message : '未知错误'}`, 'git_failed')
      }
      if (canonical !== current)
        throw new GitWorkspaceError('受控目录路径未指向冻结位置', 'unsafe_path')
    }
  }

  private async assertCanonicalCheckout(root: string, path: string) {
    let canonical: string
    try { canonical = await realpath(path) } catch (error) {
      throw new GitWorkspaceError(`无法解析 worktree 路径：${error instanceof Error ? error.message : '未知错误'}`, 'git_failed')
    }
    if (!contained(root, canonical) || canonical !== path)
      throw new GitWorkspaceError('worktree 路径未指向冻结位置', 'unsafe_path')
  }

  private async currentBranch(worktree: string) {
    const result = await this.git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true)
    if (result.infrastructureError)
      throw new GitWorkspaceError(`无法读取 worktree 分支：${result.infrastructureError}`, 'git_failed')
    if (result.code === 0) return result.stdout || undefined
    if (result.code === 1) return undefined
    throw new GitWorkspaceError(`无法读取 worktree 分支：${result.stderr || `退出码 ${result.code}`}`, 'git_failed')
  }

  private async assertBaselineDescendant(repositoryRoot: string, baseCommit: string, commit: string) {
    if (!commitId.test(commit))
      throw new GitWorkspaceError('提交编号格式无效', 'invalid_commit')
    const exists = await this.git(repositoryRoot, ['cat-file', '-e', `${commit}^{commit}`], true)
    if (exists.infrastructureError)
      throw new GitWorkspaceError(`Git 操作失败：${exists.infrastructureError}`, 'git_failed')
    if (exists.code !== 0)
      throw new GitWorkspaceError('提交对象不存在或不是提交', 'invalid_commit')
    if (!(await this.isAncestor(repositoryRoot, baseCommit, commit)))
      throw new GitWorkspaceError('提交不是冻结基线的后代', 'invalid_commit')
  }

  private async isAncestor(repositoryRoot: string, ancestor: string, descendant: string) {
    const result = await this.git(repositoryRoot, ['merge-base', '--is-ancestor', ancestor, descendant], true)
    if (result.infrastructureError)
      throw new GitWorkspaceError(`Git 操作失败：${result.infrastructureError}`, 'git_failed')
    if (result.code === 0) return true
    if (result.code === 1) return false
    throw new GitWorkspaceError(`Git 操作失败：${result.stderr || `退出码 ${result.code}`}`, 'git_failed')
  }

  private async addWorktree(repositoryRoot: string, path: string, branch: string | undefined, baseCommit: string) {
    const create = await this.git(repositoryRoot, [
      'worktree', 'add', ...(branch ? ['-b', branch] : ['--detach']), path, baseCommit,
    ], true)
    if (create.infrastructureError)
      throw new GitWorkspaceError(`无法创建 worktree：${create.infrastructureError}`, 'git_failed')
    if (create.code === 0) return
    // A prior crashed invocation may have created the branch but not its checkout.
    if (branch) {
      const recovered = await this.git(repositoryRoot, ['worktree', 'add', path, branch], true)
      if (recovered.infrastructureError)
        throw new GitWorkspaceError(`无法重建 worktree：${recovered.infrastructureError}`, 'git_failed')
      if (recovered.code === 0) return
    }
    throw new GitWorkspaceError(`无法创建 worktree：${create.stderr || '未知错误'}`, 'git_failed')
  }

  /**
   * The attempt ID is part of both the branch and directory. Repeating this
   * operation after a crash converges on the same checkout and never reuses a
   * previous attempt's writes.
   */
  async prepareAttempt(input: {
    plan: WorkspacePlan
    nodeId: string
    attemptId: string
  }): Promise<AttemptWorkspace> {
    const { path, branch } = await this.attemptLocation(input.plan, input.nodeId, input.attemptId)
    await this.ensureContainedDirectory(input.plan.storageRoot, dirname(path))
    const listed = await this.worktreeList(input.plan.repositoryRoot)
    const registered = listed.find((item) => resolve(item.path) === path)
    const kind = await pathKind(path)
    if (registered) {
      if (!registered.head || registered.branch !== branch)
        throw new GitWorkspaceError('已存在同名但身份不同的 worktree', 'git_failed')
      if (kind === 'other')
        throw new GitWorkspaceError('目标路径存在但不是本次尝试的 worktree 目录', 'unsafe_path')
      if (kind === 'missing') {
        await this.git(input.plan.repositoryRoot, ['worktree', 'prune'])
        await this.addWorktree(input.plan.repositoryRoot, path, branch, input.plan.baseCommit)
      } else {
        await this.assertCanonicalCheckout(input.plan.storageRoot, path)
      }
      await this.assertCanonicalCheckout(input.plan.storageRoot, path)
      const liveBranch = await this.currentBranch(path)
      const liveHead = await this.head(path)
      if (liveBranch !== branch || liveHead !== registered.head)
        throw new GitWorkspaceError('已注册 worktree 的实时分支或提交与登记信息不一致', 'git_failed')
      await this.assertBaselineDescendant(input.plan.repositoryRoot, input.plan.baseCommit, liveHead)
      return { path, ...(branch === undefined ? {} : { branch }), baseCommit: input.plan.baseCommit }
    }
    if (kind !== 'missing') throw new GitWorkspaceError('目标路径已存在且不是本次尝试的 worktree', 'unsafe_path')
    await this.addWorktree(input.plan.repositoryRoot, path, branch, input.plan.baseCommit)
    await this.assertCanonicalCheckout(input.plan.storageRoot, path)
    if ((await this.currentBranch(path)) !== branch)
      throw new GitWorkspaceError('新建 worktree 的分支与冻结计划不一致', 'git_failed')
    const createdHead = await this.head(path)
    await this.assertBaselineDescendant(input.plan.repositoryRoot, input.plan.baseCommit, createdHead)
    return { path, ...(branch === undefined ? {} : { branch }), baseCommit: input.plan.baseCommit }
  }

  async head(worktree: string) {
    const result = await this.git(worktree, ['rev-parse', '--verify', 'HEAD'])
    if (!commitId.test(result.stdout)) throw new GitWorkspaceError('worktree 的提交无效', 'git_failed')
    return result.stdout
  }

  async status(worktree: string) {
    const result = await this.git(worktree, ['status', '--porcelain=v1', '-z'], false, true)
    return porcelainPaths(result.stdout)
  }

  async verifyAttempt(input: {
    plan: WorkspacePlan
    nodeId: string
    attemptId: string
    workspace: AttemptWorkspace
    requireCommit: boolean
  }) {
    const location = await this.attemptLocation(input.plan, input.nodeId, input.attemptId)
    const expected: AttemptWorkspace = {
      path: location.path,
      ...(location.branch === undefined ? {} : { branch: location.branch }),
      baseCommit: input.plan.baseCommit,
    }
    if (expected.path !== input.workspace.path || expected.branch !== input.workspace.branch)
      throw new GitWorkspaceError('尝试工作区身份不匹配', 'unsafe_path')
    if (input.workspace.baseCommit !== input.plan.baseCommit)
      throw new GitWorkspaceError('尝试工作区基线不匹配', 'git_failed')
    const listed = await this.worktreeList(input.plan.repositoryRoot)
    const registered = listed.find((item) => resolve(item.path) === expected.path)
    if (!registered || registered.branch !== expected.branch || !registered.head)
      throw new GitWorkspaceError('尝试工作区尚未在当前仓库注册', 'git_failed')
    try {
      await this.assertCanonicalCheckout(input.plan.storageRoot, expected.path)
    } catch (error) {
      if (error instanceof GitWorkspaceError && error.code === 'unsafe_path')
        throw new GitWorkspaceError(error.message, 'verification_failed')
      throw error
    }
    const liveBranch = await this.currentBranch(expected.path)
    const head = await this.head(expected.path)
    if (liveBranch !== expected.branch || head !== registered.head)
      throw new GitWorkspaceError('尝试工作区的实时分支或提交与登记信息不一致', 'verification_failed')
    try {
      await this.assertBaselineDescendant(input.plan.repositoryRoot, input.plan.baseCommit, head)
    } catch (error) {
      if (error instanceof GitWorkspaceError && error.code === 'invalid_commit')
        throw new GitWorkspaceError(error.message, 'verification_failed')
      throw error
    }
    if (input.requireCommit) {
      if (head === input.plan.baseCommit)
        throw new GitWorkspaceError('写入节点没有产生提交', 'verification_failed')
    }
    return { head, workspace: expected }
  }

  async integrate(plan: WorkspacePlan, workspace: AttemptWorkspace, commits: string[]): Promise<IntegrationResult> {
    if (!workspace.branch)
      throw new GitWorkspaceError('集成节点必须使用命名分支', 'git_failed')
    let merged = await this.head(workspace.path)
    for (const commit of commits) {
      if (!commitId.test(commit)) throw new GitWorkspaceError('依赖产物提交无效', 'invalid_commit')
      await this.assertBaselineDescendant(plan.repositoryRoot, plan.baseCommit, commit)
      if (await this.isAncestor(plan.repositoryRoot, commit, merged)) continue
      const result = await this.git(workspace.path, ['merge', '--no-edit', '--no-ff', commit], true)
      if (result.infrastructureError)
        throw new GitWorkspaceError(`Git 合并失败：${result.infrastructureError}`, 'git_failed')
      if (result.code !== 0) {
        const conflicts = await this.git(workspace.path, ['diff', '--name-only', '--diff-filter=U'], true)
        if (conflicts.infrastructureError)
          throw new GitWorkspaceError(`无法检查合并冲突：${conflicts.infrastructureError}`, 'git_failed')
        if (conflicts.code !== 0)
          throw new GitWorkspaceError(`无法检查合并冲突：${conflicts.stderr || `退出码 ${conflicts.code}`}`, 'git_failed')
        const paths = conflicts.stdout.split('\n').filter(Boolean).sort()
        const aborted = await this.git(workspace.path, ['merge', '--abort'], true)
        if (aborted.infrastructureError || aborted.code !== 0)
          throw new GitWorkspaceError(`无法终止失败的合并：${aborted.infrastructureError || aborted.stderr || `退出码 ${aborted.code}`}`, 'git_failed')
        if (!paths.length)
          throw new GitWorkspaceError(`Git 合并没有报告冲突路径：${result.stderr || '未知错误'}`, 'git_failed')
        return { ok: false, conflicts: paths }
      }
      merged = await this.head(workspace.path)
    }
    return { ok: true, commit: merged, conflicts: [] }
  }

  /** Safe default: detach the worktree, retain every branch and commit. */
  async releaseWorktree(repositoryRoot: string, worktreeRoot: string) {
    const root = await realpath(this.storageRoot)
    const target = resolve(worktreeRoot)
    if (!contained(root, target) || target === root)
      throw new GitWorkspaceError('拒绝清理受控目录外的路径', 'unsafe_path')
    const listed = await this.worktreeList(repositoryRoot)
    if (!listed.some((item) => resolve(item.path) === target)) return { removed: false, branchesRetained: true }
    const result = await this.git(repositoryRoot, ['worktree', 'remove', target], true)
    if (result.infrastructureError)
      throw new GitWorkspaceError(`Git 操作失败：${result.infrastructureError}`, 'git_failed')
    if (result.code !== 0) throw new GitWorkspaceError('worktree 不干净或仍被占用，已保留', 'dirty')
    return { removed: true, branchesRetained: true }
  }
}
