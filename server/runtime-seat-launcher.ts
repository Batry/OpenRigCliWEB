import { execFile } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { cli, cliEnvironment } from './cli.ts'
import type { InstallManager, RuntimeCandidate } from './install-manager.ts'
import type { PlatformPaths } from './platform-paths.ts'
import type { ProviderService } from './provider-service.ts'
import type { RuntimeAdapterRegistry } from './runtime-adapters.ts'
import type { RuntimeBridge, RuntimeBridgeGrant } from './runtime-bridge.ts'
import { RuntimeAgentResolver } from './runtime-agent-resolver.ts'
import { seatIdentity, type SeatIdentity } from './seat-identity.ts'
import {
  normalizedRuntimeVersion,
} from './runtime-adapters.ts'
import {
  type RuntimeId,
  type RuntimeLaunchPlan,
  type RuntimeLaunchPlanRegistry,
} from './runtime-launch-plan.ts'

const call = promisify(execFile)
const maxText = 300
const runtimeProbeTimeoutMs = 5_000
const addTimeoutMs = 130_000

export interface RuntimeSeatLaunchRequest {
  rigId: string
  rigName: string
  agentId: string
  openRigAgentId?: string
  runtime: RuntimeId
  cwd: string
  profile?: string
  providerId: string
  providerRevision: number
  credentialRevision: number
  model: string
  reasoningEffort?: string
  attempt: number
  generation: number
  expectedRuntimeVersion: string
}

export interface RuntimeSeatLaunchResult {
  planId: string
  nodeId: string
  seat: string
  session: string
  expiresAt: string
}

export interface RuntimeWrapperCommand {
  command: string
  args?: readonly string[]
}

export interface RuntimeSeatLauncherOptions {
  manager: InstallManager
  providers: ProviderService
  plans: RuntimeLaunchPlanRegistry
  adapters: RuntimeAdapterRegistry
  bridge: RuntimeBridge
  resolveRuntimeExecutable: (runtime: RuntimeId) => Promise<string>
  resolveProxyBaseUrl?: (input: {
    providerId: string
    providerRevision: number
    credentialRevision: number
  }) => string
  wrapper?: RuntimeWrapperCommand
  agents?: Pick<RuntimeAgentResolver, 'resolve'>
  executeAdd?: (input: {
    executable: string
    args: string[]
    cwd: string
    timeoutMs: number
  }) => Promise<unknown>
  paths?: PlatformPaths
  env?: NodeJS.ProcessEnv
  now?: () => number
}

interface HeldLaunch {
  directory: string
  fragment: string
  tokenFile: string
  timer: ReturnType<typeof setTimeout>
}

function requiredText(value: unknown, name: string, maximum = maxText) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > maximum ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new Error(`无效的运行时启动参数：${name}`)
  return value
}

function optionalText(value: unknown, name: string, maximum = maxText) {
  return value === undefined ? undefined : requiredText(value, name, maximum)
}

function requiredInteger(value: unknown, name: string, allowZero = false) {
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < (allowZero ? 0 : 1) ||
    Number(value) > 1e15
  )
    throw new Error(`无效的运行时启动参数：${name}`)
  return Number(value)
}

function requestSeatIdentity(request: RuntimeSeatLaunchRequest): SeatIdentity {
  requiredText(request.rigId, 'rigId')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.rigId))
    throw new Error('无效的运行时启动参数：rigId')
  return seatIdentity(request.agentId, request.rigName)
}

function ownedFileEntry(path: string) {
  const entry = lstatSync(path)
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && entry.uid !== uid)
    throw new Error('运行时启动文件归属无效')
  return entry
}

function canonicalExecutable(path: string, paths: PlatformPaths, label: string) {
  if (!paths.pathApi.isAbsolute(path))
    throw new Error(`${label}不是绝对路径`)
  let real: string
  try {
    real = realpathSync(path)
  } catch {
    throw new Error(`${label}不存在或无法解析`)
  }
  if (!paths.pathApi.isAbsolute(real))
    throw new Error(`${label}解析结果不是绝对路径`)
  let entry
  try {
    entry = ownedFileEntry(real)
    accessSync(real, constants.X_OK)
  } catch {
    throw new Error(`${label}必须是当前用户拥有的可执行普通文件`)
  }
  if (!entry.isFile() || entry.isSymbolicLink())
    throw new Error(`${label}必须是可执行普通文件且不能是符号链接`)
  return paths.pathApi.normalize(real)
}

function controlledCli(inspection: Awaited<ReturnType<InstallManager['inspect']>>, paths: PlatformPaths) {
  let candidate: RuntimeCandidate | undefined
  if (inspection.explicit) {
    if (inspection.explicit.state !== 'ready')
      throw new Error(
        `显式配置的 OpenRig CLI 不可用：${inspection.explicit.message || '路径校验失败'}`,
      )
    candidate = inspection.explicit
  } else if (inspection.managed?.state === 'ready') {
    if (inspection.managed.manifestMatch !== true)
      throw new Error(
        `受管 OpenRig 与当前安装清单不一致：${inspection.managed.message || '需要重新安装'}`,
      )
    candidate = inspection.managed
  } else {
    throw new Error(
      `未找到已校验的受管 OpenRig CLI：${inspection.managed?.message || '没有可用的受管安装'}`,
    )
  }
  if (
    !candidate.executable ||
    (candidate.source !== 'explicit' && candidate.source !== 'managed')
  )
    throw new Error('OpenRig CLI 来源未通过运行时启动校验')
  const executable = canonicalExecutable(candidate.executable, paths, 'OpenRig CLI')
  if (paths.pathApi.normalize(candidate.executable) !== executable)
    throw new Error('OpenRig CLI 路径不是规范化真实路径')
  return executable
}

function privateDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'openrigweb-seat-'))
  try {
    chmodSync(directory, 0o700)
    const entry = ownedFileEntry(directory)
    if (!entry.isDirectory() || entry.isSymbolicLink() || (entry.mode & 0o777) !== 0o700)
      throw new Error()
    return directory
  } catch {
    rmSync(directory, { recursive: true, force: true })
    throw new Error('无法创建私有运行时启动目录')
  }
}

function privateFile(path: string, contents: string) {
  let fd: number | undefined
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    writeFileSync(fd, contents, { encoding: 'utf8' })
    const entry = fstatSync(fd)
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (
      !entry.isFile() ||
      (entry.mode & 0o777) !== 0o600 ||
      (uid !== undefined && entry.uid !== uid)
    )
      throw new Error()
  } catch {
    if (fd !== undefined) closeSync(fd)
    fd = undefined
    rmSync(path, { force: true })
    throw new Error('无法写入私有运行时启动文件')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function defaultWrapper(): RuntimeWrapperCommand {
  const file = join(dirname(fileURLToPath(import.meta.url)), 'runtime-wrapper.mjs')
  try {
    const entry = lstatSync(file)
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error()
  } catch {
    throw new Error('找不到已构建的运行时启动包装器')
  }
  return { command: process.execPath, args: [file] }
}

function receiptMatches(value: unknown, identity: SeatIdentity) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const result = (value as { ok?: unknown; result?: unknown }).ok === true
    ? (value as { result?: Record<string, unknown> }).result
    : undefined
  return (
    result?.podNamespace === 'main' &&
    (result.node as { logicalId?: unknown } | undefined)?.logicalId === identity.nodeId &&
    (result.node as { status?: unknown } | undefined)?.status === 'launched'
  )
}

export class RuntimeSeatLauncher {
  private readonly paths: PlatformPaths
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly held = new Map<string, HeldLaunch>()
  private readonly pending = new Set<Promise<unknown>>()
  private state: 'open' | 'closing' | 'closed' = 'open'
  private closing?: Promise<void>

  constructor(private readonly options: RuntimeSeatLauncherOptions) {
    this.paths = options.paths ?? options.manager.paths
    this.env = options.env ?? process.env
    this.now = options.now ?? Date.now
  }

  async launch(request: RuntimeSeatLaunchRequest): Promise<RuntimeSeatLaunchResult> {
    if (this.state !== 'open') throw new Error('运行时 Seat 启动器已关闭')
    const operation = this.launchInternal(request)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  expectedRuntimeVersion(runtime: RuntimeId) {
    return this.options.adapters.requiredVersion(runtime)
  }

  private assertOpen() {
    if (this.state !== 'open') throw new Error('运行时 Seat 启动器已关闭')
  }

  private validateRequest(request: RuntimeSeatLaunchRequest) {
    if (!request || typeof request !== 'object') throw new Error('缺少运行时 Seat 启动请求')
    const identity = requestSeatIdentity(request)
    if (!['codex', 'claude-code', 'pi'].includes(request.runtime))
      throw new Error('不支持的运行时')
    if (!this.paths.pathApi.isAbsolute(request.cwd) || this.paths.pathApi.normalize(request.cwd) !== request.cwd)
      throw new Error('Seat 工作目录必须是规范化的绝对路径')
    try {
      const entry = lstatSync(request.cwd)
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error()
      const real = realpathSync(request.cwd)
      if (this.paths.pathApi.normalize(real) !== request.cwd) throw new Error()
    } catch {
      throw new Error('Seat 工作目录不存在、不可读或包含未解析链接')
    }
    requiredText(request.providerId, 'providerId')
    requiredText(request.model, 'model')
    if (/\s/.test(request.model)) throw new Error('模型 ID 不能包含空白字符')
    optionalText(request.profile, 'profile')
    optionalText(request.openRigAgentId, 'openRigAgentId', 200)
    optionalText(request.reasoningEffort, 'reasoningEffort', 30)
    requiredInteger(request.providerRevision, 'providerRevision')
    requiredInteger(request.credentialRevision, 'credentialRevision')
    requiredInteger(request.attempt, 'attempt')
    requiredInteger(request.generation, 'generation', true)
    const expected = requiredText(request.expectedRuntimeVersion, 'expectedRuntimeVersion', 100)
    if (normalizedRuntimeVersion(expected) !== expected)
      throw new Error('无效的预期运行时版本')
    return identity
  }

  private async launchInternal(request: RuntimeSeatLaunchRequest): Promise<RuntimeSeatLaunchResult> {
    const wrapper = this.options.wrapper ?? defaultWrapper()
    const identity = this.validateRequest(request)
    const inspection = await this.options.manager.inspect()
    this.assertOpen()
    const executable = controlledCli(inspection, this.paths)
    const runtimeCli = cli(executable, this.paths.openRigHome, this.paths)

    const resolvedRuntime = await this.options.resolveRuntimeExecutable(request.runtime)
    const runtimeExecutable = canonicalExecutable(
      resolvedRuntime,
      this.paths,
      'AI 运行时',
    )
    await this.probeRuntime(runtimeExecutable, request.expectedRuntimeVersion)
    this.assertOpen()

    const agents = this.options.agents ?? new RuntimeAgentResolver(runtimeCli.run, this.paths)
    const agentRef = await agents.resolve(request.agentId, request.openRigAgentId)
    this.assertOpen()
    const target = await this.options.plans.createVerified(this.options.providers, {
      runtime: request.runtime,
      profile: request.profile,
      rigId: request.rigId,
      nodeId: identity.nodeId,
      seat: identity.seat,
      session: identity.session,
      agentId: request.agentId,
      providerId: request.providerId,
      providerRevision: request.providerRevision,
      credentialRevision: request.credentialRevision,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      attempt: request.attempt,
      generation: request.generation,
    })
    let kept = false
    let directory: string | undefined
    try {
      this.assertOpen()
      const prepared = await this.options.adapters.prepare({
        plan: target.plan,
        provider: target.provider,
        runtimeVersion: request.expectedRuntimeVersion,
        ...(this.options.resolveProxyBaseUrl === undefined
          ? {}
          : {
              proxyBaseUrl: this.options.resolveProxyBaseUrl({
                providerId: request.providerId,
                providerRevision: request.providerRevision,
                credentialRevision: request.credentialRevision,
              }),
            }),
      })
      if (prepared.runtimeVersion !== request.expectedRuntimeVersion)
        throw new Error('运行时适配器返回的版本与版本探测结果不一致')
      this.assertOpen()
      const grant = this.options.bridge.register({
        plan: target.plan,
        credentialEnv: prepared.credentialEnv,
      })
      directory = privateDirectory()
      const tokenFile = join(directory, 'grant.token')
      const fragment = join(directory, 'seat.json')
      privateFile(tokenFile, grant.token)
      privateFile(fragment, JSON.stringify(this.fragment(
        request,
        identity,
        agentRef,
        target.plan,
        prepared.runtimeVersion,
        runtimeExecutable,
        tokenFile,
        grant,
        wrapper,
      )))
      this.assertOpen()
      const result = await this.addSeat(executable, request, fragment)
      this.assertOpen()
      if (!receiptMatches(result, identity))
        throw new Error('无法确认 Agent Seat 已由受管 OpenRig 启动')
      rmSync(fragment, { force: true })
      const delay = Math.max(0, Date.parse(grant.expiresAt) - this.now())
      const timer = setTimeout(() => this.expire(target.plan.id), delay)
      timer.unref()
      this.held.set(target.plan.id, { directory, fragment, tokenFile, timer })
      kept = true
      return {
        planId: target.plan.id,
        ...identity,
        expiresAt: grant.expiresAt,
      }
    } catch (error) {
      this.options.bridge.revokePlan(target.plan.id)
      this.options.plans.remove(target.plan.id)
      if (!kept && directory) rmSync(directory, { recursive: true, force: true })
      throw error
    }
  }

  private fragment(
    request: RuntimeSeatLaunchRequest,
    identity: SeatIdentity,
    agentRef: string,
    plan: RuntimeLaunchPlan,
    runtimeVersion: string,
    runtimeExecutable: string,
    tokenFile: string,
    grant: RuntimeBridgeGrant,
    wrapperCommand: RuntimeWrapperCommand,
  ) {
    const wrapper = [
      wrapperCommand.command,
      ...(wrapperCommand.args ?? []),
      '--socket',
      grant.socketPath,
      '--token-file',
      tokenFile,
      '--plan',
      plan.id,
      '--runtime',
      plan.runtime,
      '--runtime-version',
      runtimeVersion,
      '--node',
      identity.nodeId,
      '--session',
      identity.session,
      '--generation',
      String(plan.generation),
      '--runtime-generation',
      runtimeVersion,
      '--',
      runtimeExecutable,
    ]
    return {
      member: {
        id: request.agentId,
        runtime: request.runtime,
        agent_ref: agentRef,
        ...(request.profile ? { profile: request.profile } : {}),
        cwd: request.cwd,
        launch_wrapper: wrapper,
      },
      edges: [],
    }
  }

  private async addSeat(
    executable: string,
    request: RuntimeSeatLaunchRequest,
    fragment: string,
  ): Promise<unknown> {
    const args = ['add', request.rigId, 'main', fragment, '--json']
    if (this.options.executeAdd)
      return this.options.executeAdd({ executable, args, cwd: request.cwd, timeoutMs: addTimeoutMs })
    return cli(executable, this.paths.openRigHome, this.paths).run(args, request.cwd, addTimeoutMs)
  }

  private async probeRuntime(executable: string, expected: string) {
    const path = [dirname(process.execPath), dirname(executable), '/usr/local/bin', '/usr/bin', '/bin']
      .filter((value, index, all) => value && all.indexOf(value) === index)
      .join(this.paths.pathApi.delimiter)
    let stdout: string
    try {
      const result = await call(executable, ['--version'], {
        env: { PATH: path, LANG: 'C', LC_ALL: 'C' },
        timeout: runtimeProbeTimeoutMs,
        maxBuffer: 16 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      })
      stdout = String(result.stdout).trim()
    } catch {
      throw new Error('无法在无供应商秘密环境中确认 AI 运行时版本')
    }
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    // A version probe must be one successful answer. Accepting a version from
    // an arbitrary line would let warnings or diagnostics from a broken build
    // masquerade as the verified runtime.
    const observed = lines.length === 1 ? normalizedRuntimeVersion(lines[0]) : undefined
    if (!observed || observed !== expected)
      throw new Error(`AI 运行时版本不匹配：需要 ${expected}，实际为 ${observed ?? '未知'}`)
  }

  private expire(planId: string) {
    const held = this.held.get(planId)
    if (!held) return
    this.release(planId, held)
  }

  private release(planId: string, held: HeldLaunch) {
    this.held.delete(planId)
    clearTimeout(held.timer)
    this.options.bridge.revokePlan(planId)
    this.options.plans.remove(planId)
    rmSync(held.directory, { recursive: true, force: true })
  }

  async close() {
    if (this.state === 'closed') return
    if (this.closing) return this.closing
    this.state = 'closing'
    this.closing = (async () => {
      for (const resource of this.held.values()) clearTimeout(resource.timer)
      await Promise.allSettled(this.pending)
      for (const [planId, resource] of [...this.held])
        this.release(planId, resource)
      this.state = 'closed'
    })()
    return this.closing
  }
}
