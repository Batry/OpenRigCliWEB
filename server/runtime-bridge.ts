import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  type Stats,
} from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { CredentialBroker, type CredentialLeaseIdentity } from './credentials.ts'
import type { PlatformPaths } from './platform-paths.ts'
import type { ProviderService } from './provider-service.ts'
import type { RuntimeLaunchPlan } from './runtime-launch-plan.ts'

const maximumRequestBytes = 8192
const maximumRuntimeGeneration = 300
const credentialVariable = /^[A-Z][A-Z0-9_]{2,80}$/
const tokenShape = /^[A-Za-z0-9_-]{43}$/
const claimFields = [
  'generation',
  'grantToken',
  'nodeId',
  'planId',
  'runtime',
  'runtimeGeneration',
  'session',
] as const

type BridgeState = 'open' | 'closing' | 'closed'
type Failure = { ok: false; error: 'credential_unavailable' }
type Success = { ok: true; credentialEnv: string; secret: string }

interface Grant {
  plan: RuntimeLaunchPlan
  audience: string
  credentialEnv: string
  expiresAt: number
}

interface ClaimRequest {
  planId?: unknown
  grantToken?: unknown
  runtime?: unknown
  nodeId?: unknown
  session?: unknown
  generation?: unknown
  runtimeGeneration?: unknown
}

export interface RuntimeBridgeRegistration {
  plan: RuntimeLaunchPlan
  credentialEnv: string
}

export interface RuntimeBridgeGrant {
  token: string
  expiresAt: string
  socketPath: string
}

function unavailable() {
  return new Error('credential_unavailable')
}

function privateFile(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function isOwned(entry: Stats) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  return uid === undefined || entry.uid === uid
}

function safePlan(plan: RuntimeLaunchPlan): RuntimeLaunchPlan {
  return { ...plan }
}

function requestShape(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  return keys.length === claimFields.length &&
    claimFields.every((field, index) => keys[index] === field)
}

function runtimeGeneration(value: unknown) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximumRuntimeGeneration &&
    value.trim().length > 0 &&
    !/[\x00-\x1f\x7f]/.test(value)
}

function closeServer(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()))
}

export class RuntimeBridge {
  readonly directory: string
  readonly socketPath: string
  private server?: Server
  private starting?: Promise<void>
  private state: BridgeState = 'open'
  private lifecycleEpoch = 0
  private readonly planEpochs = new Map<string, number>()
  private readonly grants = new Map<string, Grant>()
  private readonly leasesByPlan = new Map<string, Set<string>>()
  private readonly sockets = new Set<Socket>()

  constructor(
    paths: PlatformPaths,
    private readonly providers: ProviderService,
    private readonly broker: CredentialBroker,
    private readonly now: () => number = Date.now,
    private readonly grantTtlMs = 120_000,
    private readonly requestTimeoutMs = 5_000,
  ) {
    if (paths.platform === 'win32')
      throw new Error('Windows 的本机凭据桥尚未支持')
    if (!Number.isSafeInteger(grantTtlMs) || grantTtlMs < 1 || grantTtlMs > 60 * 60_000)
      throw new RangeError('运行时凭据授权有效期无效')
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 60_000)
      throw new RangeError('运行时凭据桥请求超时无效')

    // macOS limits sockaddr_un to roughly 104 bytes. Data directories can be
    // arbitrarily long, so the bridge uses a private directory under the
    // operating system's short temporary root with a deterministic data key.
    const owner = typeof process.getuid === 'function' ? process.getuid() : 0
    const dataKey = createHash('sha256').update(paths.data).digest('hex').slice(0, 20)
    const root = paths.platform === 'darwin' ? '/private/tmp' : '/tmp'
    this.directory = join(root, `openrigweb-${owner}-${dataKey}`)
    this.socketPath = join(this.directory, 'b.sock')
    if (Buffer.byteLength(this.socketPath) > 96)
      throw new Error('运行时凭据桥 Unix Socket 路径过长')
  }

  register(input: RuntimeBridgeRegistration): RuntimeBridgeGrant {
    if (this.state !== 'open') throw new Error('运行时凭据桥已关闭')
    if (!credentialVariable.test(input.credentialEnv))
      throw new Error('运行时凭据环境变量无效')
    this.revokePlan(input.plan.id)
    const issuedAt = this.now()
    if (!Number.isFinite(issuedAt)) throw new Error('运行时凭据桥时钟无效')
    const expiresAt = issuedAt + this.grantTtlMs
    const token = randomBytes(32).toString('base64url')
    this.grants.set(createHash('sha256').update(token).digest('hex'), {
      plan: safePlan(input.plan),
      audience: `openrigweb-runtime:${input.plan.id}`,
      credentialEnv: input.credentialEnv,
      expiresAt,
    })
    this.cleanup(issuedAt)
    return {
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      socketPath: this.socketPath,
    }
  }

  revokePlan(planId: string) {
    this.planEpochs.set(planId, (this.planEpochs.get(planId) ?? 0) + 1)
    for (const [digest, grant] of this.grants) {
      if (grant.plan.id === planId) this.grants.delete(digest)
    }
    const leases = this.leasesByPlan.get(planId)
    if (!leases) return
    for (const leaseId of leases) this.broker.revokeLease(leaseId)
    this.leasesByPlan.delete(planId)
  }

  async start() {
    if (this.state !== 'open') throw new Error('运行时凭据桥已关闭')
    if (this.server) return
    if (this.starting) return this.starting
    const starting = this.listen()
    this.starting = starting
    try {
      await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  private async listen() {
    this.ensureDirectory()
    const existing = privateFile(this.socketPath)
    if (existing) {
      if (!existing.isSocket() || existing.isSymbolicLink() || !isOwned(existing))
        throw new Error('运行时凭据桥路径已被占用')
      unlinkSync(this.socketPath)
    }
    // Clients half-close their write side as soon as the request is complete,
    // so the server must keep its own write side open long enough to answer.
    const server = createServer({ allowHalfOpen: true }, (socket) => this.accept(socket))
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.socketPath, () => {
          server.off('error', reject)
          resolve()
        })
      })
      chmodSync(this.socketPath, 0o600)
      const socket = lstatSync(this.socketPath)
      if (!socket.isSocket() || socket.isSymbolicLink() || !isOwned(socket) || (socket.mode & 0o777) !== 0o600)
        throw new Error('运行时凭据桥 Socket 权限无效')
      if (this.state !== 'open') {
        await closeServer(server)
        rmSync(this.socketPath, { force: true })
        return
      }
      this.server = server
    } catch (error) {
      if (server.listening) await closeServer(server)
      rmSync(this.socketPath, { force: true })
      throw error
    }
  }

  async close() {
    if (this.state === 'closed') return
    this.state = 'closing'
    this.lifecycleEpoch += 1
    this.grants.clear()
    for (const leases of this.leasesByPlan.values())
      for (const leaseId of leases) this.broker.revokeLease(leaseId)
    this.leasesByPlan.clear()
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()

    const starting = this.starting
    if (starting) await starting.catch(() => {})
    const server = this.server
    this.server = undefined
    if (server?.listening) await closeServer(server)
    const existing = privateFile(this.socketPath)
    if (existing?.isSocket() && !existing.isSymbolicLink() && isOwned(existing))
      rmSync(this.socketPath, { force: true })
    this.state = 'closed'
  }

  private ensureDirectory() {
    const existing = privateFile(this.directory)
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink() || !isOwned(existing))
        throw new Error('运行时凭据桥目录归属无效')
    } else {
      mkdirSync(this.directory, { mode: 0o700 })
    }
    chmodSync(this.directory, 0o700)
    const entry = lstatSync(this.directory)
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isOwned(entry) || (entry.mode & 0o777) !== 0o700)
      throw new Error('运行时凭据桥目录权限无效')
  }

  private accept(socket: Socket) {
    this.sockets.add(socket)
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (response: Success | Failure, destroy = false) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (socket.destroyed) return
      const payload = `${JSON.stringify(response)}\n`
      if (destroy) socket.end(payload, () => socket.destroy())
      else socket.end(payload)
    }
    const reject = (destroy = false) => finish({ ok: false, error: 'credential_unavailable' }, destroy)

    timer = setTimeout(() => reject(true), this.requestTimeoutMs)
    socket.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > maximumRequestBytes) {
        reject(true)
        return
      }
      chunks.push(chunk)
    })
    socket.on('end', () => {
      if (settled) return
      let request: unknown
      try {
        request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        reject()
        return
      }
      void this.claim(request as ClaimRequest)
        .then((response) => finish(response), () => reject())
    })
    socket.on('error', () => {
      settled = true
      if (timer) clearTimeout(timer)
      this.sockets.delete(socket)
      socket.destroy()
    })
    socket.on('close', () => {
      if (timer && !settled) clearTimeout(timer)
      this.sockets.delete(socket)
    })
  }

  // Public so the protocol boundary can be exercised without weakening the
  // Unix Socket path. A valid token digest is consumed before any field or
  // lifecycle validation, and every failure has the same observable result.
  async claim(request: ClaimRequest) {
    if (this.state !== 'open') throw unavailable()
    const token = (request as { grantToken?: unknown } | null | undefined)?.grantToken
    if (typeof token !== 'string' || !tokenShape.test(token)) throw unavailable()

    // A well-shaped token is redeemed at most once, even when the rest of the
    // request is malformed or bound to the wrong runtime identity.
    const digest = createHash('sha256').update(token).digest('hex')
    const grant = this.grants.get(digest)
    this.grants.delete(digest)
    const now = this.now()
    this.cleanup(now)
    if (!grant || grant.expiresAt <= now) throw unavailable()

    if (!requestShape(request)) throw unavailable()
    const plan = grant.plan
    if (
      request.planId !== plan.id ||
      request.runtime !== plan.runtime ||
      request.nodeId !== plan.nodeId ||
      request.session !== plan.session ||
      request.generation !== plan.generation ||
      !runtimeGeneration(request.runtimeGeneration)
    )
      throw unavailable()

    const lifecycle = this.lifecycleEpoch
    const planEpoch = this.planEpochs.get(plan.id) ?? 0
    const stillValid = () =>
      this.state === 'open' &&
      this.lifecycleEpoch === lifecycle &&
      (this.planEpochs.get(plan.id) ?? 0) === planEpoch
    const identity: CredentialLeaseIdentity = {
      planId: plan.id,
      providerId: plan.providerId,
      providerRevision: plan.providerRevision,
      credentialRevision: plan.credentialRevision,
      rigId: plan.rigId,
      nodeId: plan.nodeId,
      runtime: plan.runtime,
      session: plan.session,
      seat: plan.seat,
      agentId: plan.agentId,
      attempt: plan.attempt,
      generation: plan.generation,
    }

    let leaseId: string | undefined
    try {
      const lease = await this.providers.issueRuntimeCredentialLease(this.broker, {
        audience: grant.audience,
        identity,
      })
      leaseId = lease.leaseId
      if (!stillValid()) throw unavailable()
      let leases = this.leasesByPlan.get(plan.id)
      if (!leases) {
        leases = new Set()
        this.leasesByPlan.set(plan.id, leases)
      }
      leases.add(lease.leaseId)
      const secret = await this.providers.redeemRuntimeCredentialLease(this.broker, {
        audience: grant.audience,
        identity,
        token: lease.token,
      })
      if (!stillValid()) throw unavailable()
      return { ok: true as const, credentialEnv: grant.credentialEnv, secret }
    } catch {
      throw unavailable()
    } finally {
      if (leaseId) {
        this.broker.revokeLease(leaseId)
        const leases = this.leasesByPlan.get(plan.id)
        leases?.delete(leaseId)
        if (leases?.size === 0) this.leasesByPlan.delete(plan.id)
      }
    }
  }

  private cleanup(now: number) {
    if (!Number.isFinite(now)) return
    for (const [digest, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(digest)
    }
  }
}
