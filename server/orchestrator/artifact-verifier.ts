import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, posix, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { WorkflowNode } from '../../shared/configuration.ts'
import type { AttemptVerification } from '../../shared/workflow-runtime.ts'
import type { AttemptWorkspace, WorkspacePlan } from './git-workspace.ts'

const exec = promisify(execFile)
const sha256Pattern = /^[\da-f]{64}$/
const commitPattern = /^(?:[\da-f]{40}|[\da-f]{64})$/
const commandNames = new Set(['check', 'test', 'build'])
const safeExecutables = new Set(['node', 'tsx', 'tsc', 'vite'])
const maximumManifestBytes = 512 * 1024
const maximumBlobBytes = 64 * 1024 * 1024
const maximumCommandOutput = 1024 * 1024
const commandTimeout = 60_000

export interface ArtifactFileOutput {
  name: string
  kind: 'file'
  path: string
  sha256: string
}

export interface ArtifactCommitOutput {
  name: string
  kind: 'commit'
  commit: string
}

export type ArtifactOutput = ArtifactFileOutput | ArtifactCommitOutput

export interface ArtifactManifest {
  schemaVersion: 1
  runId: string
  nodeId: string
  attemptId: string
  commit: string
  outputs: ArtifactOutput[]
  commands: Array<'check' | 'test' | 'build'>
}

export interface VerifiedArtifactCommand {
  name: 'check' | 'test' | 'build'
  exitCode: number
  stdoutDigest: string
  stderrDigest: string
}

export interface ArtifactVerification {
  verification: AttemptVerification
  manifest?: ArtifactManifest
  manifestPath: string
  manifestDigest?: string
  commands: VerifiedArtifactCommand[]
}

export interface CommandResult {
  exitCode: number
  stdout: string | Uint8Array
  stderr: string | Uint8Array
}

export interface ArtifactCommandRunner {
  run(input: {
    executable: string
    args: string[]
    cwd: string
    env: Record<string, string>
    timeout: number
    maximumOutput: number
  }): Promise<CommandResult>
}

export class ArtifactInfrastructureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArtifactInfrastructureError'
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function safeText(value: unknown, maximum = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value)
}

function contained(root: string, candidate: string) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function checkedRelativePath(value: unknown) {
  if (
    !safeText(value, 1024) ||
    value.includes('\\') ||
    posix.isAbsolute(value) ||
    value.split('/').some((part) => part === '' || part === '.' || part === '..' || part === '.git')
  ) return undefined
  return value
}

async function gitText(cwd: string, args: string[]) {
  try {
    const result = await exec('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: maximumBlobBytes,
      env: { PATH: process.env.PATH ?? '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    return { stdout: String(result.stdout).trim(), stderr: String(result.stderr).trim(), code: 0 }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string }
    if (failure.code === 'ENOENT') throw new ArtifactInfrastructureError('找不到 Git，无法验证提交产物')
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new ArtifactInfrastructureError('用于验证的 Git 对象超过大小上限')
    return {
      stdout: String(failure.stdout ?? '').trim(),
      stderr: String(failure.stderr ?? '').trim(),
      code: typeof failure.code === 'number' ? failure.code : 1,
    }
  }
}

async function gitBuffer(cwd: string, args: string[]) {
  try {
    const result = await exec('git', args, {
      cwd,
      encoding: 'buffer',
      maxBuffer: maximumBlobBytes,
      env: { PATH: process.env.PATH ?? '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    return { stdout: Buffer.from(result.stdout), stderr: String(result.stderr), code: 0 }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: Buffer | string; stderr?: string; code?: number | string }
    if (failure.code === 'ENOENT') throw new ArtifactInfrastructureError('找不到 Git，无法验证提交产物')
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw new ArtifactInfrastructureError('用于验证的 Git 对象超过大小上限')
    return {
      stdout: Buffer.from(failure.stdout ?? ''),
      stderr: String(failure.stderr ?? ''),
      code: typeof failure.code === 'number' ? failure.code : 1,
    }
  }
}

async function readManifest(path: string, worktree: string) {
  let canonicalRoot: string
  let stat
  try {
    canonicalRoot = await realpath(worktree)
    stat = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ArtifactInfrastructureError('无法读取产物 manifest')
  }
  if (stat.isSymbolicLink()) throw new Error('manifest 不能是符号链接')
  if (!stat.isFile()) throw new Error('manifest 必须是普通文件')
  if (stat.size > maximumManifestBytes) throw new Error('manifest 超过大小上限')
  let canonical: string
  try { canonical = await realpath(path) } catch { throw new Error('无法解析 manifest 路径') }
  if (!contained(canonicalRoot, canonical)) throw new Error('manifest 逃出了尝试工作区')
  const bytes = await readFile(canonical)
  return { bytes, canonical }
}

function parseManifest(value: unknown): ArtifactManifest {
  if (!isObject(value) || !exactKeys(value, ['schemaVersion', 'runId', 'nodeId', 'attemptId', 'commit', 'outputs', 'commands']))
    throw new Error('manifest 字段不完整或包含未声明字段')
  if (value.schemaVersion !== 1) throw new Error('manifest schemaVersion 不受支持')
  if (!safeText(value.runId) || !safeText(value.nodeId) || !safeText(value.attemptId) || !safeText(value.commit, 128))
    throw new Error('manifest 身份字段无效')
  if (!commitPattern.test(String(value.commit))) throw new Error('manifest 的提交编号无效')
  if (!Array.isArray(value.outputs) || value.outputs.length > 32) throw new Error('manifest outputs 无效')
  if (!Array.isArray(value.commands) || value.commands.length > 16) throw new Error('manifest commands 无效')
  const outputs: ArtifactOutput[] = []
  const names = new Set<string>()
  for (const raw of value.outputs) {
    if (!isObject(raw) || !safeText(raw.name) || names.has(String(raw.name)))
      throw new Error('manifest 产物名称缺失、重复或无效')
    names.add(String(raw.name))
    if (raw.kind === 'file') {
      if (!exactKeys(raw, ['name', 'kind', 'path', 'sha256']) || !checkedRelativePath(raw.path) || !sha256Pattern.test(String(raw.sha256)))
        throw new Error(`manifest 文件产物无效：${String(raw.name)}`)
      outputs.push({ name: String(raw.name), kind: 'file', path: String(raw.path), sha256: String(raw.sha256) })
      continue
    }
    if (raw.kind === 'commit') {
      if (!exactKeys(raw, ['name', 'kind', 'commit']) || !commitPattern.test(String(raw.commit)))
        throw new Error(`manifest 提交产物无效：${String(raw.name)}`)
      outputs.push({ name: String(raw.name), kind: 'commit', commit: String(raw.commit) })
      continue
    }
    throw new Error(`manifest 产物类型无效：${String(raw.name)}`)
  }
  const commands: ArtifactManifest['commands'] = []
  const seenCommands = new Set<string>()
  for (const command of value.commands) {
    if (typeof command !== 'string' || !commandNames.has(command) || seenCommands.has(command))
      throw new Error('manifest commands 只能包含不重复的 check、test 或 build')
    seenCommands.add(command)
    commands.push(command as ArtifactManifest['commands'][number])
  }
  return {
    schemaVersion: 1,
    runId: String(value.runId),
    nodeId: String(value.nodeId),
    attemptId: String(value.attemptId),
    commit: String(value.commit),
    outputs,
    commands,
  }
}

export function validateArtifactManifest(value: unknown): ArtifactManifest {
  return parseManifest(value)
}

/** Tokenize only the deliberately small, shell-free subset accepted for package scripts. */
function tokenizeScript(script: string): string[] | undefined {
  if (!script || script.length > 4096 || /[\x00-\x1f\x7f]/.test(script)) return undefined
  const tokens: string[] = []
  let token = ''
  let quote: '"' | "'" | undefined
  let started = false
  for (let index = 0; index < script.length; index += 1) {
    const character = script[index]
    if (quote) {
      if (character === quote) quote = undefined
      else if (character === '$' || character === '`') return undefined
      else token += character
      started = true
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      started = true
      continue
    }
    if (/\s/.test(character)) {
      if (started) { tokens.push(token); token = ''; started = false }
      continue
    }
    if (';|&<>`$(){}'.includes(character)) return undefined
    token += character
    started = true
  }
  if (quote || !started) return undefined
  tokens.push(token)
  return tokens.length ? tokens : undefined
}

function commandFromScript(name: ArtifactManifest['commands'][number], script: string) {
  const tokens = tokenizeScript(script)
  if (!tokens || !safeExecutables.has(tokens[0])) throw new Error(`package.json 的 ${name} 脚本不在无 shell 白名单中`)
  if (tokens[0] === 'node' && tokens.some((token) => ['-e', '--eval', '-p', '--print', '-c', '--check'].includes(token.split('=')[0])))
    throw new Error(`package.json 的 ${name} 脚本使用了不允许的 node 参数`)
  if (tokens.slice(1).some((token) =>
    token.startsWith('/') || (checkedRelativePath(token) === undefined && token.includes('..'))))
    throw new Error(`package.json 的 ${name} 脚本包含不安全路径`)
  return { executable: tokens[0], args: tokens.slice(1) }
}

async function baselineScripts(repositoryRoot: string, baseCommit: string) {
  const packageFile = await gitText(repositoryRoot, ['show', `${baseCommit}:package.json`])
  if (packageFile.code !== 0) return {} as Record<string, string>
  try {
    const parsed = JSON.parse(packageFile.stdout) as unknown
    if (!isObject(parsed) || !isObject(parsed.scripts)) return {} as Record<string, string>
    return Object.fromEntries(Object.entries(parsed.scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    throw new Error('冻结基线中的 package.json 无法解析')
  }
}

interface GitTreeEntry {
  mode: string
  type: string
  id: string
}

function parseGitTree(output: Buffer) {
  const entries = new Map<string, GitTreeEntry>()
  const records = output.toString('utf8').split('\0')
  if (records.at(-1) === '') records.pop()
  for (const record of records) {
    const separator = record.indexOf('\t')
    const metadata = separator < 0 ? [] : record.slice(0, separator).split(' ')
    const path = separator < 0 ? '' : record.slice(separator + 1)
    if (metadata.length !== 3 || !path || path.includes('\0')) {
      throw new ArtifactInfrastructureError('Git 树记录无法解析')
    }
    const [mode, type, id] = metadata
    if (!/^[0-7]{6}$/.test(mode) || !['blob', 'tree', 'commit'].includes(type) || !/^[\da-f]+$/.test(id)) {
      throw new ArtifactInfrastructureError('Git 树记录字段无效')
    }
    entries.set(path, { mode, type, id })
  }
  return entries
}

function regularFileInTree(entries: ReadonlyMap<string, GitTreeEntry>, path: string) {
  const parts = path.split('/')
  for (let index = 1; index < parts.length; index += 1) {
    const parent = entries.get(parts.slice(0, index).join('/'))
    if (!parent || parent.type !== 'tree' || parent.mode === '120000') return false
  }
  const entry = entries.get(path)
  return !!entry && entry.type === 'blob' && ['100644', '100755'].includes(entry.mode)
}

const realCommandRunner: ArtifactCommandRunner = {
  async run(input) {
    try {
      const result = await exec(input.executable, input.args, {
        cwd: input.cwd,
        encoding: 'utf8',
        env: input.env,
        timeout: input.timeout,
        maxBuffer: input.maximumOutput,
        windowsHide: true,
      })
      return { exitCode: 0, stdout: result.stdout, stderr: result.stderr }
    } catch (error) {
      const failure = error as { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
      if (failure.code === 'ENOENT') throw new ArtifactInfrastructureError(`验证脚本的执行文件不存在：${input.executable}`)
      if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return {
        exitCode: 1,
        stdout: failure.stdout ?? '',
        stderr: `${failure.stderr ?? ''}\n验证命令输出超过上限`.trim(),
      }
      return {
        exitCode: typeof failure.code === 'number' ? failure.code : failure.killed ? 124 : 1,
        stdout: failure.stdout ?? '',
        stderr: failure.stderr ?? (failure.signal ? `验证命令被信号 ${failure.signal} 终止` : ''),
      }
    }
  },
}

function bytes(value: string | Uint8Array) {
  return typeof value === 'string' ? Buffer.from(value) : Buffer.from(value)
}

/** Verify only evidence committed in the isolated checkout and frozen baseline scripts. */
export async function verifyArtifactAttempt(input: {
  plan: WorkspacePlan
  workspace: AttemptWorkspace
  node: Pick<WorkflowNode, 'id' | 'outputs' | 'workspace'>
  runId: string
  attemptId: string
  head: string
  now: string
  runner?: ArtifactCommandRunner
  environment?: (worktree: string) => Record<string, string>
}): Promise<ArtifactVerification> {
  const manifestPath = resolve(
    input.workspace.path,
    '.openrigweb', 'runs', input.runId, input.node.id, input.attemptId, 'manifest.json',
  )
  const checks: string[] = []
  let manifest: ArtifactManifest | undefined
  let manifestDigest: string | undefined
  const commands: VerifiedArtifactCommand[] = []
  const reject = (message: string): ArtifactVerification => ({
    verification: { verdict: 'rejected', checkedAt: input.now, checks: [...checks], message },
    ...(manifest === undefined ? {} : { manifest }),
    ...(manifestDigest === undefined ? {} : { manifestDigest }),
    manifestPath,
    commands,
  })

  try {
    const loaded = await readManifest(manifestPath, input.workspace.path)
    if (!loaded) return reject('缺少控制器可读取的产物 manifest')
    manifestDigest = createHash('sha256').update(loaded.bytes).digest('hex')
    let parsed: unknown
    try { parsed = JSON.parse(loaded.bytes.toString('utf8')) } catch { return reject('产物 manifest 不是合法 JSON') }
    manifest = parseManifest(parsed)
    checks.push('manifest-schema')
    if (manifest.runId !== input.runId || manifest.nodeId !== input.node.id || manifest.attemptId !== input.attemptId)
      return reject('manifest 的 runId、nodeId 或 attemptId 与当前尝试不一致')
    if (manifest.commit !== input.head) return reject('manifest 的提交与尝试工作区 HEAD 不一致')
    const expectedNames = new Set(input.node.outputs ?? [])
    const actualNames = new Set(manifest.outputs.map((output) => output.name))
    if (actualNames.size !== expectedNames.size || [...actualNames].some((name) => !expectedNames.has(name)))
      return reject('manifest 产物清单必须与节点声明完全一致')

    const tree = await gitBuffer(input.workspace.path, ['ls-tree', '-r', '-t', '-z', input.head])
    if (tree.code !== 0) throw new ArtifactInfrastructureError('无法读取尝试提交的 Git 树')
    const modes = parseGitTree(tree.stdout)
    for (const output of manifest.outputs) {
      if (output.kind === 'commit') {
        if (output.commit !== input.head) return reject(`提交产物 ${output.name} 不是当前尝试 HEAD`)
        continue
      }
      if (!regularFileInTree(modes, output.path)) return reject(`产物文件不存在、不是普通文件或位于符号链接下：${output.path}`)
      const blob = await gitBuffer(input.workspace.path, ['cat-file', 'blob', `${input.head}:${output.path}`])
      if (blob.code !== 0 || !Buffer.isBuffer(blob.stdout) || blob.stdout.byteLength > maximumBlobBytes)
        return reject(`无法读取已提交的产物文件：${output.path}`)
      const actual = createHash('sha256').update(blob.stdout).digest('hex')
      if (actual !== output.sha256) return reject(`产物文件哈希不匹配：${output.path}`)
    }
    checks.push('committed-outputs')

    if (manifest.commands.length) {
      const scripts = await baselineScripts(input.plan.repositoryRoot, input.plan.baseCommit)
      const runner = input.runner ?? realCommandRunner
      const environment = input.environment?.(input.workspace.path) ?? {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        TMPDIR: tmpdir(),
        CI: '1',
        NO_COLOR: '1',
      }
      for (const name of manifest.commands) {
        const script = scripts[name]
        if (!script) return reject(`冻结基线的 package.json 未声明验证脚本：${name}`)
        let command
        try { command = commandFromScript(name, script) } catch (error) {
          if (!(error instanceof Error)) throw error
          return reject(error.message)
        }
        const result = await runner.run({
          ...command,
          cwd: input.workspace.path,
          env: environment,
          timeout: commandTimeout,
          maximumOutput: maximumCommandOutput,
        })
        commands.push({
          name,
          exitCode: result.exitCode,
          stdoutDigest: createHash('sha256').update(bytes(result.stdout)).digest('hex'),
          stderrDigest: createHash('sha256').update(bytes(result.stderr)).digest('hex'),
        })
        if (result.exitCode !== 0) return reject(`验证命令 ${name} 以非零状态退出：${result.exitCode}`)
        checks.push(`command:${name}`)
      }
    }
    return {
      verification: { verdict: 'accepted', checkedAt: input.now, checks, message: '产物、提交和允许的验证命令均已由控制器核实' },
      manifest,
      manifestDigest,
      manifestPath,
      commands,
    }
  } catch (error) {
    if (error instanceof ArtifactInfrastructureError) throw error
    if (error instanceof Error) return reject(error.message)
    throw new ArtifactInfrastructureError('产物验证发生未知错误')
  }
}
