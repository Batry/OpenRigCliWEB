import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { ProviderService, RuntimeProviderSnapshot } from './provider-service.ts'
import { ProviderError } from './provider-url.ts'
import type { PlatformPaths } from './platform-paths.ts'

export const runtimeIds = ['codex', 'claude-code', 'pi'] as const
export type RuntimeId = (typeof runtimeIds)[number]

export interface RuntimeLaunchPlanInput {
  runtime: RuntimeId
  profile?: string
  rigId: string
  nodeId: string
  seat: string
  session: string
  agentId: string
  providerId: string
  providerRevision: number
  credentialRevision: number
  model: string
  reasoningEffort?: string
  attempt: number
  generation: number
}

export interface RuntimeLaunchPlan extends RuntimeLaunchPlanInput {
  version: 2
  id: string
  runtimeHome: string
  createdAt: string
}

export interface RuntimeLaunchTarget {
  plan: RuntimeLaunchPlan
  provider: RuntimeProviderSnapshot
}

const planKeys = [
  'agentId',
  'attempt',
  'createdAt',
  'credentialRevision',
  'generation',
  'id',
  'model',
  'nodeId',
  'providerId',
  'providerRevision',
  'reasoningEffort',
  'rigId',
  'runtime',
  'runtimeHome',
  'seat',
  'session',
  'version',
  'profile',
] as const

const legacyPlanKeys = planKeys.map((key) => (key === 'agentId' ? 'role' : key))

function planId(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(value))
    throw new ProviderError('invalid_request', '无效的运行时启动计划标识')
  return value
}

function planText(value: unknown, name: string, maximum = 300) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > maximum ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new ProviderError('invalid_request', `无效的运行时启动计划字段：${name}`)
  return value
}

function planInteger(value: unknown, name: string, zeroAllowed = false) {
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < (zeroAllowed ? 0 : 1) ||
    Number(value) > 1e15
  )
    throw new ProviderError('invalid_request', `无效的运行时启动计划字段：${name}`)
  return Number(value)
}

function optionalText(value: unknown, name: string, maximum = 100) {
  return value === undefined ? undefined : planText(value, name, maximum)
}

function validRuntime(value: unknown): RuntimeId {
  if (!runtimeIds.includes(value as RuntimeId))
    throw new ProviderError('invalid_request', '不支持的 AI 运行时')
  return value as RuntimeId
}

function validModel(value: unknown) {
  const model = planText(value, 'model')
  if (/\s/.test(model))
    throw new ProviderError('invalid_request', '模型 ID 不能包含空白字符')
  return model
}

function validTimestamp(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    throw new ProviderError('credential_store_unavailable', '运行时启动计划时间无效')
  return value
}

function identityDigest(input: RuntimeLaunchPlanInput) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.runtime,
        input.rigId,
        input.nodeId,
        input.seat,
        input.session,
        input.agentId,
      ]),
    )
    .digest('hex')
}

function runtimeHomeFor(paths: PlatformPaths, input: RuntimeLaunchPlanInput) {
  return paths.pathApi.join(
    paths.data,
    'runtime',
    'homes',
    input.runtime,
    identityDigest(input).slice(0, 32),
  )
}

function withoutOptional(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
}

function assertPrivateDirectory(path: string, create = false) {
  if (create) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    chmodSync(path, 0o700)
  }
  const entry = lstatSync(path)
  if (!entry.isDirectory() || entry.isSymbolicLink() || (entry.mode & 0o077) !== 0)
    throw new ProviderError('credential_store_unavailable', '运行时私有目录权限或类型无效')
}

function assertPrivateFile(path: string) {
  const entry = lstatSync(path)
  if (!entry.isFile() || entry.isSymbolicLink() || (entry.mode & 0o077) !== 0)
    throw new ProviderError('credential_store_unavailable', '运行时启动计划文件权限或类型无效')
}

function readPrivateJson(path: string) {
  assertPrivateFile(path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const entry = fstatSync(fd)
    if (!entry.isFile() || (entry.mode & 0o077) !== 0)
      throw new ProviderError('credential_store_unavailable', '运行时启动计划文件权限无效')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export class RuntimeLaunchPlanRegistry {
  readonly directory: string
  readonly homesDirectory: string

  constructor(
    private readonly paths: PlatformPaths,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.directory = join(paths.data, 'runtime', 'plans')
    this.homesDirectory = join(paths.data, 'runtime', 'homes')
  }

  create(input: RuntimeLaunchPlanInput): RuntimeLaunchPlan {
    if (this.paths.platform === 'win32')
      throw new ProviderError(
        'credential_store_unavailable',
        'Windows 的本机凭据桥尚未支持，启动已拒绝',
      )
    this.ensureDirectories()
    const normalized = this.normalizeInput(input)
    const runtimeHome = runtimeHomeFor(this.paths, normalized)
    assertPrivateDirectory(runtimeHome, true)
    const plan: RuntimeLaunchPlan = {
      version: 2,
      id: randomBytes(24).toString('base64url'),
      ...withoutOptional(normalized as unknown as Record<string, unknown>),
      runtimeHome,
      createdAt: this.now().toISOString(),
    } as RuntimeLaunchPlan
    this.write(plan)
    return { ...plan }
  }

  async createVerified(
    providers: ProviderService,
    input: RuntimeLaunchPlanInput,
  ): Promise<RuntimeLaunchTarget> {
    const normalized = this.normalizeInput(input)
    const provider = await providers.runtimeSnapshot(
      normalized.providerId,
      normalized.providerRevision,
      normalized.credentialRevision,
    )
    return { plan: this.create(normalized), provider }
  }

  require(id: string): RuntimeLaunchPlan {
    this.ensureDirectories()
    const safeId = planId(id)
    const path = this.fileFor(safeId)
    let parsed: unknown
    try {
      parsed = JSON.parse(readPrivateJson(path))
    } catch (error) {
      if (error instanceof ProviderError) throw error
      throw new ProviderError('credential_missing', '运行时启动计划不存在或已经失效')
    }
    const plan = this.validate(parsed)
    if (plan.id !== safeId || plan.runtimeHome !== runtimeHomeFor(this.paths, plan))
      throw new ProviderError('credential_missing', '运行时启动计划身份无效')
    return plan
  }

  async resolveVerified(providers: ProviderService, id: string): Promise<RuntimeLaunchTarget> {
    const plan = this.require(id)
    const provider = await providers.runtimeSnapshot(
      plan.providerId,
      plan.providerRevision,
      plan.credentialRevision,
    )
    return { plan, provider }
  }

  remove(id: string) {
    rmSync(this.fileFor(planId(id)), { force: true })
  }

  private normalizeInput(input: RuntimeLaunchPlanInput): RuntimeLaunchPlanInput {
    if (!input || typeof input !== 'object')
      throw new ProviderError('invalid_request', '缺少运行时启动计划')
    const normalized: RuntimeLaunchPlanInput = {
      runtime: validRuntime(input.runtime),
      rigId: planText(input.rigId, 'rigId'),
      nodeId: planText(input.nodeId, 'nodeId'),
      seat: planText(input.seat, 'seat'),
      session: planText(input.session, 'session'),
      agentId: planText(input.agentId, 'agentId'),
      providerId: planText(input.providerId, 'providerId'),
      providerRevision: planInteger(input.providerRevision, 'providerRevision'),
      credentialRevision: planInteger(input.credentialRevision, 'credentialRevision'),
      model: validModel(input.model),
      attempt: planInteger(input.attempt, 'attempt'),
      generation: planInteger(input.generation, 'generation', true),
    }
    const profile = optionalText(input.profile, 'profile')
    const reasoningEffort = optionalText(input.reasoningEffort, 'reasoningEffort', 30)
    if (profile !== undefined) normalized.profile = profile
    if (reasoningEffort !== undefined) normalized.reasoningEffort = reasoningEffort
    return normalized
  }

  private validate(value: unknown): RuntimeLaunchPlan {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new ProviderError('credential_missing', '运行时启动计划格式无效')
    const row = value as Record<string, unknown>
    const legacy = row.version === 1
    if (
      (!legacy && row.version !== 2) ||
      Object.keys(row).some((key) => !(legacy ? legacyPlanKeys : planKeys).some((name) => name === key))
    )
      throw new ProviderError('credential_missing', '运行时启动计划格式无效')
    const input = legacy
      ? { ...row, agentId: row.role }
      : row
    const normalized = this.normalizeInput(input as unknown as RuntimeLaunchPlanInput)
    const runtimeHome = planText(row.runtimeHome, 'runtimeHome', 4096)
    if (!this.paths.pathApi.isAbsolute(runtimeHome))
      throw new ProviderError('credential_missing', '运行时配置目录无效')
    return {
      version: 2,
      id: planId(row.id),
      ...withoutOptional(normalized as unknown as Record<string, unknown>),
      runtimeHome,
      createdAt: validTimestamp(row.createdAt),
    } as RuntimeLaunchPlan
  }

  private ensureDirectories() {
    assertPrivateDirectory(join(this.paths.data, 'runtime'), true)
    assertPrivateDirectory(this.directory, true)
    assertPrivateDirectory(this.homesDirectory, true)
  }

  private fileFor(id: string) {
    return join(this.directory, `${id}.json`)
  }

  private write(plan: RuntimeLaunchPlan) {
    const file = this.fileFor(plan.id)
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(plan), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      chmodSync(temporary, 0o600)
      assertPrivateFile(temporary)
      renameSync(temporary, file)
      chmodSync(file, 0o600)
    } catch (error) {
      rmSync(temporary, { force: true })
      if (error instanceof ProviderError) throw error
      throw new ProviderError('credential_store_unavailable', '无法保存运行时启动计划')
    }
  }
}
