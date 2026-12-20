import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { accessSync, constants } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CredentialStoreInfo } from '../shared/providers.ts'
import type { PlatformPaths } from './platform-paths.ts'
import { ProviderError } from './provider-url.ts'

export interface CommandResult {
  stdout: string
  stderr: string
}

export type CommandRunner = (
  file: string,
  args: string[],
  input?: string,
) => Promise<CommandResult>

export function runCredentialCommand(
  file: string,
  args: string[],
  input?: string,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: 10000, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          Object.assign(error, { stdout, stderr })
          reject(error)
        } else resolve({ stdout, stderr })
      },
    )
    if (input !== undefined) {
      child.stdin?.end(input)
    }
  })
}

export interface CredentialStore {
  readonly info: CredentialStoreInfo
  get(ref: string): Promise<string | undefined>
  set(ref: string, secret: string): Promise<void>
  delete(ref: string): Promise<void>
}

function credentialRef(ref: string) {
  if (!/^[A-Za-z0-9._:/-]{1,200}$/.test(ref))
    throw new ProviderError('invalid_request', '无效的凭据引用')
  return ref
}

export function credentialSecret(secret: string) {
  if (
    typeof secret !== 'string' ||
    !secret ||
    secret.length > 16384 ||
    /[\x00-\x1f\x7f]/.test(secret)
  )
    throw new ProviderError('invalid_request', '请填写有效的 API Key')
  return secret
}

function macInteractiveToken(value: string) {
  if (typeof value !== 'string' || value.length > 16384 || /[\x00-\x1f\x7f]/.test(value))
    throw new ProviderError('invalid_request', '无效的系统钥匙串命令参数')
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export class MacKeychainStore implements CredentialStore {
  readonly info: CredentialStoreInfo = {
    backend: 'macos-keychain',
    secure: true,
    available: process.platform === 'darwin',
    message: 'API Key 保存在 macOS 钥匙串',
  }

  constructor(
    private readonly runner: CommandRunner = runCredentialCommand,
    private readonly service = 'OpenRigWeb',
  ) {}

  async get(ref: string) {
    const reference = credentialRef(ref)
    try {
      return (
        await this.runner('/usr/bin/security', [
          'find-generic-password',
          '-s',
          this.service,
          '-a',
          reference,
          '-w',
        ])
      ).stdout.replace(/\r?\n$/, '')
    } catch (error) {
      if (Number((error as { code?: number }).code) === 44) return undefined
      throw new ProviderError('credential_store_unavailable', '无法读取系统钥匙串中的凭据')
    }
  }

  async set(ref: string, secret: string) {
    const reference = credentialRef(ref)
    const value = credentialSecret(secret)
    const command = [
      'add-generic-password',
      '-U',
      '-s',
      macInteractiveToken(this.service),
      '-a',
      macInteractiveToken(reference),
      '-w',
      macInteractiveToken(value),
    ].join(' ')
    try {
      await this.runner('/usr/bin/security', ['-i'], `${command}\n`)
    } catch {
      throw new ProviderError('credential_store_unavailable', '无法把凭据写入系统钥匙串')
    }
  }

  async delete(ref: string) {
    const reference = credentialRef(ref)
    try {
      await this.runner('/usr/bin/security', [
        'delete-generic-password',
        '-s',
        this.service,
        '-a',
        reference,
      ])
    } catch (error) {
      if (Number((error as { code?: number }).code) === 44) return
      throw new ProviderError('credential_store_unavailable', '无法从系统钥匙串删除凭据')
    }
  }
}

class SecretServiceStore implements CredentialStore {
  readonly info: CredentialStoreInfo = {
    backend: 'secret-service',
    secure: true,
    available: true,
    message: 'API Key 保存在 Linux Secret Service',
  }

  constructor(
    private readonly runner: CommandRunner = runCredentialCommand,
    private readonly service = 'OpenRigWeb',
  ) {}

  async get(ref: string) {
    try {
      const value = (
        await this.runner('secret-tool', ['lookup', 'service', this.service, 'ref', credentialRef(ref)])
      ).stdout.replace(/\r?\n$/, '')
      return value || undefined
    } catch {
      return undefined
    }
  }

  async set(ref: string, secret: string) {
    try {
      await this.runner(
        'secret-tool',
        ['store', `--label=${this.service}`, 'service', this.service, 'ref', credentialRef(ref)],
        credentialSecret(secret),
      )
    } catch {
      throw new ProviderError('credential_store_unavailable', '无法把凭据写入 Linux Secret Service')
    }
  }

  async delete(ref: string) {
    try {
      await this.runner('secret-tool', ['clear', 'service', this.service, 'ref', credentialRef(ref)])
    } catch {
      return
    }
  }
}

const windowsNative = String.raw`
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class OpenRigCredential {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public FILETIME LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool Write(ref CREDENTIAL credential, uint flags);
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool Read(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool Delete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr buffer);
}
"@
`

class WindowsCredentialStore implements CredentialStore {
  readonly info: CredentialStoreInfo = {
    backend: 'windows-credential-manager',
    secure: true,
    available: process.platform === 'win32',
    message: 'API Key 保存在 Windows Credential Manager',
  }

  constructor(
    private readonly runner: CommandRunner = runCredentialCommand,
    private readonly service = 'OpenRigWeb',
  ) {}

  private target(ref: string) {
    return `${this.service}/${credentialRef(ref)}`
  }

  async get(ref: string) {
    const script = `${windowsNative}
$p = [IntPtr]::Zero
if (-not [OpenRigCredential]::Read('${this.target(ref).replaceAll("'", "''")}', 1, 0, [ref]$p)) { exit 3 }
$c = [Runtime.InteropServices.Marshal]::PtrToStructure($p, [type][OpenRigCredential+CREDENTIAL])
$value = [Runtime.InteropServices.Marshal]::PtrToStringUni($c.CredentialBlob, [int]($c.CredentialBlobSize / 2))
[OpenRigCredential]::CredFree($p)
[Console]::Out.Write($value)
`
    try {
      return (await this.runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])).stdout
    } catch (error) {
      if (Number((error as { code?: number }).code) === 3) return undefined
      throw new ProviderError('credential_store_unavailable', '无法读取 Windows Credential Manager')
    }
  }

  async set(ref: string, secret: string) {
    const script = `${windowsNative}
$secret = [Console]::In.ReadLine()
$bytes = [Text.Encoding]::Unicode.GetBytes($secret)
$c = New-Object OpenRigCredential+CREDENTIAL
$c.Type = 1; $c.TargetName = '${this.target(ref).replaceAll("'", "''")}'; $c.UserName = '${this.service}'
$c.CredentialBlobSize = [uint32]$bytes.Length
$c.CredentialBlob = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $c.CredentialBlob, $bytes.Length)
$c.Persist = 2
try { if (-not [OpenRigCredential]::Write([ref]$c, 0)) { throw 'CredWrite failed' } }
finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($c.CredentialBlob) }
`
    try {
      await this.runner(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        credentialSecret(secret),
      )
    } catch {
      throw new ProviderError('credential_store_unavailable', '无法把凭据写入 Windows Credential Manager')
    }
  }

  async delete(ref: string) {
    const target = this.target(ref).replaceAll("'", "''")
    const script = `${windowsNative}
if (-not [OpenRigCredential]::Delete('${target}', 1, 0)) { exit 3 }
`
    try {
      await this.runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
    } catch (error) {
      if (Number((error as { code?: number }).code) === 3) return
      throw new ProviderError('credential_store_unavailable', '无法从 Windows Credential Manager 删除凭据')
    }
  }
}

export class FileCredentialStore implements CredentialStore {
  readonly info: CredentialStoreInfo = {
    backend: 'file',
    secure: false,
    available: true,
    message: 'API Key 保存在权限为 0600 的本地文件中，保护强度低于系统凭据库',
  }

  constructor(private readonly file: string) {}

  private read(): Record<string, string> {
    if (!existsSync(this.file)) return {}
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
      for (const [key, secret] of Object.entries(value))
        if (typeof secret !== 'string' || !secret) throw new Error()
      return value as Record<string, string>
    } catch {
      throw new ProviderError('credential_store_unavailable', '本地凭据文件格式无效')
    }
  }

  private write(value: Record<string, string>) {
    const directory = dirname(this.file)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      chmodSync(temporary, 0o600)
      renameSync(temporary, this.file)
      chmodSync(this.file, 0o600)
    } catch {
      throw new ProviderError('credential_store_unavailable', '无法写入本地凭据文件')
    }
  }

  async get(ref: string) {
    return this.read()[credentialRef(ref)]
  }

  async set(ref: string, secret: string) {
    const value = this.read()
    value[credentialRef(ref)] = credentialSecret(secret)
    this.write(value)
  }

  async delete(ref: string) {
    const value = this.read()
    delete value[credentialRef(ref)]
    this.write(value)
  }
}

class UnavailableCredentialStore implements CredentialStore {
  readonly info: CredentialStoreInfo = {
    backend: 'none',
    secure: false,
    available: false,
    message: '系统凭据库不可用；无桌面 Linux 可显式启用权限为 0600 的本地文件存储',
  }

  async get(): Promise<undefined> {
    throw new ProviderError('credential_store_unavailable', this.info.message)
  }

  async set() {
    throw new ProviderError('credential_store_unavailable', this.info.message)
  }

  async delete() {}
}

function hasExecutable(name: string, env: NodeJS.ProcessEnv) {
  return (env.PATH ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .filter(Boolean)
    .some((directory) => {
      try {
        accessSync(join(directory, name), constants.X_OK)
        return true
      } catch {
        return false
      }
    })
}

export function createCredentialStore(
  paths: PlatformPaths,
  env: NodeJS.ProcessEnv = process.env,
  runner: CommandRunner = runCredentialCommand,
): CredentialStore {
  if (env.RIGWEB_ALLOW_FILE_CREDENTIALS === '1')
    return new FileCredentialStore(env.RIGWEB_CREDENTIAL_FILE ?? join(paths.config, 'credentials.json'))
  if (paths.platform === 'darwin') return new MacKeychainStore(runner)
  if (paths.platform === 'win32') return new WindowsCredentialStore(runner)
  if (hasExecutable('secret-tool', env)) return new SecretServiceStore(runner)
  return new UnavailableCredentialStore()
}

interface Lease {
  ref: string
  audience: string
  expiresAt: number
}

export interface CredentialLeaseIdentity {
  planId: string
  providerId: string
  providerRevision: number
  credentialRevision: number
  rigId: string
  nodeId: string
  runtime: string
  session: string
  seat: string
  agentId: string
  attempt: number
  generation: number
}

export interface StructuredLeaseRequest extends CredentialLeaseIdentity {
  ref: string
  audience: string
}

export interface IssuedStructuredLease {
  leaseId: string
  token: string
  expiresAt: string
}

interface StructuredLease extends Lease {
  leaseId: string
  identity: CredentialLeaseIdentity
}

const leaseIdentityFields = [
  'planId',
  'providerId',
  'rigId',
  'nodeId',
  'runtime',
  'session',
  'seat',
  'agentId',
] as const

function leaseText(value: unknown, name: string) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 300 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new ProviderError('invalid_request', `无效的凭据租约字段：${name}`)
  return value
}

function leaseRevision(value: unknown, name: string, allowZero = false) {
  if (!Number.isSafeInteger(value) || Number(value) < (allowZero ? 0 : 1) || Number(value) > 1e15)
    throw new ProviderError('invalid_request', `无效的凭据租约修订：${name}`)
  return Number(value)
}

function normalizeLeaseIdentity(value: CredentialLeaseIdentity): CredentialLeaseIdentity {
  if (!value || typeof value !== 'object')
    throw new ProviderError('invalid_request', '无效的凭据租约身份')
  const normalized = {} as CredentialLeaseIdentity
  for (const field of leaseIdentityFields) normalized[field] = leaseText(value[field], field)
  normalized.providerRevision = leaseRevision(value.providerRevision, 'providerRevision')
  normalized.credentialRevision = leaseRevision(value.credentialRevision, 'credentialRevision')
  normalized.attempt = leaseRevision(value.attempt, 'attempt')
  normalized.generation = leaseRevision(value.generation, 'generation', true)
  return normalized
}

function sameLeaseIdentity(left: CredentialLeaseIdentity, right: CredentialLeaseIdentity) {
  return leaseIdentityFields.every((field) => left[field] === right[field]) &&
    left.providerRevision === right.providerRevision &&
    left.credentialRevision === right.credentialRevision &&
    left.attempt === right.attempt &&
    left.generation === right.generation
}

function normalizedLeaseAudience(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 300 || /[\x00-\x1f\x7f]/.test(value))
    throw new ProviderError('invalid_request', '无效的凭据租约用途')
  return value
}

export class CredentialBroker {
  private readonly leases = new Map<string, Lease | StructuredLease>()
  private readonly structuredByLeaseId = new Map<string, string>()

  constructor(
    private readonly store: CredentialStore,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 60_000,
  ) {}

  issue(ref: string, audience: string) {
    credentialRef(ref)
    const normalizedAudience = normalizedLeaseAudience(audience)
    const token = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + this.ttlMs
    this.leases.set(createHash('sha256').update(token).digest('hex'), {
      ref,
      audience: normalizedAudience,
      expiresAt,
    })
    this.cleanup()
    return { token, expiresAt: new Date(expiresAt).toISOString() }
  }

  issueStructured(request: StructuredLeaseRequest): IssuedStructuredLease {
    const ref = credentialRef(request?.ref)
    const audience = normalizedLeaseAudience(request?.audience)
    const identity = normalizeLeaseIdentity(request)
    const token = randomBytes(32).toString('base64url')
    const leaseId = randomBytes(18).toString('base64url')
    const digest = createHash('sha256').update(token).digest('hex')
    const expiresAt = this.now() + this.ttlMs
    this.leases.set(digest, { ref, audience, expiresAt, leaseId, identity })
    this.structuredByLeaseId.set(leaseId, digest)
    this.cleanup()
    return { leaseId, token, expiresAt: new Date(expiresAt).toISOString() }
  }

  async redeem(token: string, audience: string) {
    if (typeof token !== 'string' || !token || token.length > 200)
      throw new ProviderError('credential_missing', '凭据租约已失效')
    const digest = createHash('sha256').update(token).digest('hex')
    const lease = this.leases.get(digest)
    this.leases.delete(digest)
    if (lease && 'leaseId' in lease) this.structuredByLeaseId.delete(lease.leaseId)
    if (!lease || 'leaseId' in lease || lease.audience !== audience || lease.expiresAt <= this.now())
      throw new ProviderError('credential_missing', '凭据租约已失效')
    const secret = await this.store.get(lease.ref)
    if (!secret) throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
    return secret
  }

  async redeemStructured(
    token: string,
    audience: string,
    identityValue: CredentialLeaseIdentity,
  ) {
    if (typeof token !== 'string' || !token || token.length > 200)
      throw new ProviderError('credential_missing', '凭据租约已失效')
    const intendedAudience = typeof audience === 'string' && audience ? audience : undefined
    const identity = (() => {
      try {
        return normalizeLeaseIdentity(identityValue)
      } catch {
        return undefined
      }
    })()
    const digest = createHash('sha256').update(token).digest('hex')
    const lease = this.leases.get(digest)
    // A structured lease is single-use even when its binding or audience is wrong.
    this.leases.delete(digest)
    if (lease && 'leaseId' in lease) this.structuredByLeaseId.delete(lease.leaseId)
    if (
      !lease ||
      !('leaseId' in lease) ||
      !intendedAudience ||
      lease.audience !== intendedAudience ||
      lease.expiresAt <= this.now() ||
      !identity ||
      !sameLeaseIdentity(lease.identity, identity)
    )
      throw new ProviderError('credential_missing', '凭据租约已失效')
    const secret = await this.store.get(lease.ref)
    if (!secret) throw new ProviderError('credential_missing', '供应商 API Key 尚未配置')
    return secret
  }

  revoke(ref: string) {
    for (const [digest, lease] of this.leases) {
      if (lease.ref !== ref) continue
      this.leases.delete(digest)
      if ('leaseId' in lease) this.structuredByLeaseId.delete(lease.leaseId)
    }
  }

  revokeLease(leaseId: string) {
    const digest = this.structuredByLeaseId.get(leaseId)
    if (!digest) return false
    this.structuredByLeaseId.delete(leaseId)
    return this.leases.delete(digest)
  }

  revokeProvider(providerId: string) {
    for (const [digest, lease] of this.leases) {
      if (!('leaseId' in lease) || lease.identity.providerId !== providerId) continue
      this.leases.delete(digest)
      this.structuredByLeaseId.delete(lease.leaseId)
    }
  }

  private cleanup() {
    const now = this.now()
    for (const [digest, lease] of this.leases) {
      if (lease.expiresAt > now) continue
      this.leases.delete(digest)
      if ('leaseId' in lease) this.structuredByLeaseId.delete(lease.leaseId)
    }
  }
}
