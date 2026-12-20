import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { RuntimeProviderSnapshot } from './provider-service.ts'
import { ProviderError } from './provider-url.ts'
import type { RuntimeId, RuntimeLaunchPlan } from './runtime-launch-plan.ts'

export type RuntimeIntegrationStatus = 'verified' | 'experimental' | 'unknown' | 'unsupported'

export interface RuntimeAdapterPreparation {
  runtimeVersion: string
  environment: Record<string, string>
  credentialEnv: string
}

export interface RuntimeAdapterPrepareInput {
  plan: RuntimeLaunchPlan
  provider: RuntimeProviderSnapshot
  runtimeVersion: string
  /** Loopback TokenEater proxy base URL; when set it replaces provider.baseUrl. */
  proxyBaseUrl?: string
}

export interface RuntimeAdapter {
  readonly runtime: RuntimeId
  readonly status: RuntimeIntegrationStatus
  readonly verifiedVersions: readonly string[]
  readonly supportedProtocols: readonly RuntimeProviderSnapshot['protocol'][]
  exactVersionRequired: boolean
  prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPreparation>
}

export function normalizedRuntimeVersion(value: unknown) {
  if (typeof value !== 'string') return undefined
  const match = value.trim().match(/(?:^|[^\d])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:$|[^\d])/)
  return match?.[1]
}

function tomlString(value: string) {
  return JSON.stringify(value)
}

function privateRuntimeHome(home: string) {
  let fd: number | undefined
  try {
    fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const entry = fstatSync(fd)
    if (!entry.isDirectory()) throw new Error()
    fchmodSync(fd, 0o700)
    const updated = fstatSync(fd)
    if (!updated.isDirectory() || (updated.mode & 0o077) !== 0) throw new Error()
  } catch {
    throw new ProviderError('credential_store_unavailable', '运行时配置目录已失效')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function assertPrivateConfig(file: string) {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    const entry = fstatSync(fd)
    if (!entry.isFile() || (entry.mode & 0o077) !== 0) throw new Error()
    readFileSync(fd, 'utf8')
  } catch {
    throw new ProviderError('credential_store_unavailable', '运行时配置文件权限无效')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function writePrivateConfig(file: string, value: string) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temporary, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    chmodSync(temporary, 0o600)
    const fd = openSync(temporary, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const entry = fstatSync(fd)
      if (!entry.isFile() || (entry.mode & 0o077) !== 0) throw new Error()
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, file)
    // rename atomically replaces a pre-existing file or symlink. Never chmod
    // or read by pathname here: a concurrent symlink swap would otherwise
    // follow the attacker-controlled link.
    assertPrivateConfig(file)
  } catch {
    rmSync(temporary, { force: true })
    throw new ProviderError('credential_store_unavailable', '无法写入运行时配置')
  }
}

export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = 'codex' as const
  readonly status = 'verified' as const
  readonly verifiedVersions = ['0.172.0'] as const
  readonly supportedProtocols = ['openai-compatible'] as const
  readonly exactVersionRequired = true

  async prepare({ plan, provider, proxyBaseUrl }: RuntimeAdapterPrepareInput) {
    if (!this.supportedProtocols.includes(provider.protocol as 'openai-compatible'))
      throw new ProviderError('protocol_mismatch', 'Codex 运行时只支持 OpenAI-compatible 供应商')
    privateRuntimeHome(plan.runtimeHome)
    const lines = [
      `model = ${tomlString(plan.model)}`,
      'model_provider = "openrigweb"',
      ...(plan.reasoningEffort
        ? [`model_reasoning_effort = ${tomlString(plan.reasoningEffort)}`]
        : []),
      '',
      '[model_providers.openrigweb]',
      'name = "OpenRigWeb"',
      `base_url = ${tomlString(proxyBaseUrl ?? provider.baseUrl)}`,
      'env_key = "OPENRIGWEB_PROVIDER_KEY"',
      'wire_api = "responses"',
      '',
    ]
    const config = join(plan.runtimeHome, 'config.toml')
    writePrivateConfig(config, lines.join('\n'))
    return {
      runtimeVersion: this.verifiedVersions[0],
      environment: { CODEX_HOME: plan.runtimeHome },
      credentialEnv: 'OPENRIGWEB_PROVIDER_KEY',
    }
  }
}

class UnverifiedRuntimeAdapter implements RuntimeAdapter {
  readonly exactVersionRequired = true

  constructor(
    readonly runtime: Exclude<RuntimeId, 'codex'>,
    readonly status: Exclude<RuntimeIntegrationStatus, 'verified'>,
    readonly supportedProtocols: RuntimeAdapter['supportedProtocols'],
  ) {}

  readonly verifiedVersions: readonly string[] = []

  async prepare(_input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPreparation> {
    throw new ProviderError(
      'protocol_mismatch',
      `${this.runtime} 尚未通过本机真实请求验证，默认启动已拒绝`,
    )
  }
}

export class RuntimeAdapterRegistry {
  private readonly adapters: Map<RuntimeId, RuntimeAdapter>

  constructor(adapters: RuntimeAdapter[] = defaultRuntimeAdapters()) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.runtime, adapter]))
  }

  get(runtime: RuntimeId) {
    const adapter = this.adapters.get(runtime)
    if (!adapter) throw new ProviderError('invalid_request', '不支持的 AI 运行时')
    return adapter
  }

  async prepare(input: RuntimeAdapterPrepareInput) {
    const adapter = this.get(input.plan.runtime)
    const observed = normalizedRuntimeVersion(input.runtimeVersion)
    if (!observed)
      throw new ProviderError('protocol_mismatch', '无法确认 AI 运行时版本，启动已拒绝')
    if (!adapter.supportedProtocols.includes(input.provider.protocol))
      throw new ProviderError('protocol_mismatch', '运行时与供应商协议不兼容')
    if (adapter.status !== 'verified' || (adapter.exactVersionRequired && !adapter.verifiedVersions.includes(observed)))
      throw new ProviderError(
        'protocol_mismatch',
        `该运行时版本尚未通过验证（${adapter.status}），启动已拒绝`,
      )
    const prepared = await adapter.prepare({ ...input, runtimeVersion: observed })
    return { ...prepared, runtimeVersion: observed }
  }

  status(runtime: RuntimeId) {
    const adapter = this.adapters.get(runtime)
    if (!adapter) return 'unsupported' satisfies RuntimeIntegrationStatus
    return adapter.status
  }

  requiredVersion(runtime: RuntimeId) {
    const adapter = this.get(runtime)
    if (adapter.status !== 'verified' || adapter.verifiedVersions.length !== 1)
      throw new ProviderError('protocol_mismatch', '该运行时尚无唯一已验证的启动版本')
    const version = normalizedRuntimeVersion(adapter.verifiedVersions[0])
    if (!version) throw new ProviderError('protocol_mismatch', '运行时验证版本无效')
    return version
  }
}

export function defaultRuntimeAdapters(): RuntimeAdapter[] {
  return [
    new CodexRuntimeAdapter(),
    new UnverifiedRuntimeAdapter('claude-code', 'experimental', [
      'anthropic-compatible',
      'openai-compatible',
    ]),
    new UnverifiedRuntimeAdapter('pi', 'unknown', ['openai-compatible', 'anthropic-compatible']),
  ]
}
