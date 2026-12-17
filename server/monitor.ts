import { lstatSync, readFileSync } from 'node:fs'
import { get, type IncomingMessage } from 'node:http'
import { createServer, isIPv4 } from 'node:net'
import { join } from 'node:path'
import type { DaemonState, Monitor, Rig, RunJson, Seat, Task, TaskDetails } from '../shared/types.ts'

type Row = Record<string, unknown>
type Target = { endpoint: string; pid: number }
const pollMs = 5000
const queueLimit = 50
const rigLimit = 64
const maxBytes = 2 * 1024 * 1024

class Problem extends Error {
  constructor(
    readonly state: Exclude<DaemonState, 'running'>,
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Problem('unverified', 'OpenRig 返回的记录格式无效')
  return value as Row
}
function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Problem('unavailable', 'OpenRig 未返回有效列表')
  return value.map(row)
}
function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined
}
function id(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 256 ||
    /[/\\\x00-\x1f]/.test(value) ||
    value === '.' ||
    value === '..'
  ) {
    throw new Problem('unavailable', 'OpenRig 记录缺少有效标识')
  }
  return value
}

// Only ENOENT is absence. A corrupt or unreadable record cannot authorize a start.
function localFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > maxBytes)
    throw new Problem('unverified', '无法确认 OpenRig 本地配置')
  return readFileSync(path, 'utf8')
}
function localEndpoint(host: unknown, port: unknown) {
  if (host === 'localhost') host = '127.0.0.1'
  if (host === '::1') host = '[::1]'
  if (
    !(host === '[::1]' || (typeof host === 'string' && isIPv4(host) && host.startsWith('127.'))) ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Problem('unverified', '仅支持本机回环地址和有效的 OpenRig 端口')
  }
  return `http://${host}:${port}`
}
function discover(home: string) {
  const env = process.env
  const url = env.OPENRIG_URL || env.RIGGED_URL
  let explicit
  if (url) {
    const match = /^http:\/\/(localhost|127\.[\d.]+|\[::1\]):(\d+)\/*$/.exec(url)
    if (!match) throw new Problem('unverified', 'OPENRIG_URL 必须为本机 HTTP 回环地址')
    explicit = localEndpoint(match[1], Number(match[2]))
  }
  const raw = localFile(join(home, 'daemon.json'))
  if (raw !== undefined) {
    const record = row(JSON.parse(raw))
    const endpoint = localEndpoint(record.host ?? '127.0.0.1', record.port)
    if (
      (explicit && explicit !== endpoint) ||
      typeof record.pid !== 'number' ||
      !Number.isSafeInteger(record.pid) ||
      record.pid <= 0
    ) {
      throw new Problem('unverified', 'OpenRig 实例记录与本机目标不一致')
    }
    return { endpoint, pid: record.pid }
  }
  const config = row(JSON.parse(localFile(join(home, 'config.json')) ?? '{}'))
  const daemon = row(config.daemon ?? {})
  const port = env.RIGWEB_DAEMON_PORT || env.OPENRIG_PORT || env.RIGGED_PORT
  const configured = localEndpoint(
    env.OPENRIG_HOST || env.RIGGED_HOST || daemon.host || '127.0.0.1',
    port ? Number(port) : (daemon.port ?? 7433),
  )
  return { endpoint: explicit ?? configured, pid: undefined }
}

// Direct HTTP only. Do not follow redirects or forward credentials to /healthz.
async function request(url: string, deadline: AbortSignal, token?: string) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(2000)])
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { agent: false, signal, headers }, resolve).on('error', reject)
  })
  const status = response.statusCode
  if (status !== 200) {
    response.destroy()
    if (status === 401 || status === 403)
      throw new Problem('unauthorized', `OpenRig 鉴权失败（HTTP ${status}），请检查本机凭证`, status)
    throw new Problem('unavailable', `OpenRig 读取失败（HTTP ${status}）`, status)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxBytes) throw new Problem('unavailable', 'OpenRig 响应超过读取上限')
    chunks.push(chunk)
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'), (_, value) =>
    token && typeof value === 'string' && value.includes(token)
      ? value.replaceAll(token, '[已隐藏]')
      : value,
  )
  const marker = response.headers['x-openrig-truncated']
  const limit = Number(response.headers['x-openrig-limit']) || queueLimit
  const truncated =
    marker === '1' ||
    marker === 'true' ||
    (marker === undefined && Array.isArray(data) && data.length >= limit)
  return { data, truncated }
}

export function localToken(home: string) {
  return (
    process.env.OPENRIG_AUTH_BEARER_TOKEN?.trim() ||
    process.env.OPENRIG_TERMINAL_BEARER_TOKEN?.trim() ||
    localFile(join(home, 'terminal-token'))?.trim()
  )
}
async function connect(home: string, target: Target) {
  const deadline = AbortSignal.timeout(6000)
  const health = row((await request(target.endpoint + '/healthz', deadline)).data)
  const uid = process.geteuid?.()
  if (
    health.status !== 'ok' ||
    health.pid !== target.pid ||
    (uid !== undefined && health.euid !== undefined && uid !== health.euid)
  ) {
    throw new Problem('unverified', '健康检查与本机 OpenRig 实例身份不一致')
  }
  if (health.eventLoop && row(health.eventLoop).healthy === false)
    throw new Problem('unverified', 'OpenRig 事件循环异常，请稍后重试')
  const token = localToken(home)
  return {
    version: text(health.semver),
    get: (path: string) => request(target.endpoint + path, deadline, token),
  }
}

function seat(node: Row): Seat {
  const session = text(node.canonicalSessionName)
  const name = text(node.logicalId) ?? session ?? id(node.nodeId)
  return {
    id: id(node.nodeId ?? session ?? name),
    name,
    session,
    ...([node.lifecycleState, node.startupStatus].includes('attention_required') ||
    node.startupStatus === 'failed'
      ? { attention: true }
      : {}),
    status: text(node.sessionStatus) ?? text(node.lifecycleState) ?? 'unknown',
    runtime: text(node.runtime),
    cwd: text(node.cwd),
  }
}
function rig(entry: Row): Rig {
  const rigId = id(entry.rigId)
  const name = text(entry.name) ?? text(entry.rigName)
  if (!name) throw new Problem('unavailable', '缺少 Rig 名称，无法按名称读取队列')
  const seats = Array.isArray(entry.seats)
    ? entry.seats.map((s) =>
        typeof s === 'string' ? { id: s, name: s, session: s, status: 'unknown' } : seat(row(s)),
      )
    : []
  return { id: rigId, name, seats, status: text(entry.status) ?? 'unknown', cwd: text(entry.cwd) }
}
function outcome(item: Row) {
  const evidence = text(item.evidenceRef)
  return {
    result: text(item.resolution) ?? text(item.closureReason),
    artifacts: evidence ? [evidence] : undefined,
  }
}
function task(item: Row, rigId: string): Task {
  const taskId = id(item.qitemId)
  const tags = Array.isArray(item.tags)
    ? item.tags.filter((t) => typeof t === 'string' && /^(mission|slice):\S/.test(t))
    : []
  return {
    id: taskId,
    rigId,
    title: text(item.summary) ?? text(item.displayText) ?? taskId,
    status: text(item.state) ?? 'unknown',
    owner: text(item.destinationSession),
    updated: text(item.tsUpdated) ?? text(item.tsCreated),
    scope: tags.join(' ') || undefined,
    ...outcome(item),
  }
}

async function snapshot(client: Awaited<ReturnType<typeof connect>>) {
  const entries = rows((await client.get('/api/ps?seats=true')).data)
  const rigs = entries.map(rig)
  const tasks = new Map<string, Task>()
  let truncated = rigs.length > rigLimit
  let missingNodes = false
  // Limit both the number of live requests and the work one poll can schedule.
  for (let i = 0; i < Math.min(rigs.length, rigLimit); i += 4) {
    const pages = await Promise.all(
      rigs.slice(i, i + 4).map(async (current) => {
        try {
          const nodes = rows(
            (await client.get(`/api/rigs/${encodeURIComponent(current.id)}/nodes?model=false`)).data,
          )
          if (nodes.some((n) => n.rigId !== undefined && n.rigId !== current.id))
            throw new Problem('unverified', 'Seat 与 Rig 身份不一致')
          current.seats = nodes.map(seat)
        } catch (e) {
          if (!(e instanceof Problem && e.status === 404)) throw e
          missingNodes = true
        }
        const params = new URLSearchParams({
          rig: current.name,
          compact: '1',
          limit: String(queueLimit),
          sort: 'updated',
        })
        const page = await client.get('/api/queue/list?' + params)
        const items = rows(page.data)
        truncated ||= page.truncated || items.length > queueLimit
        return { current, items: items.slice(0, queueLimit) }
      }),
    )
    // The rig filter matches sender OR destination. Prefer the destination for cross-rig work.
    for (const { current, items } of pages) {
      for (const item of items) {
        const next = task(item, current.id)
        if (!tasks.has(next.id) || next.owner?.split('@')[1] === current.name) tasks.set(next.id, next)
      }
    }
  }
  if (tasks.size) {
    const attention = await client.get(`/api/queue/list?attention=1&limit=${queueLimit}`)
    truncated ||= attention.truncated
    for (const item of rows(attention.data)) {
      const match = tasks.get(id(item.qitemId))
      if (match) match.attention = true
    }
  }
  const warnings = []
  if (rigs.length > rigLimit) warnings.push(`仅查询前 ${rigLimit} 个 Rig 的 Seat 详情和任务`)
  if (truncated) warnings.push(`列表已截断，每个队列及待处理列表最多 ${queueLimit} 项`)
  if (missingNodes) warnings.push('部分 Seat 仅能读取会话名，状态与工作目录未知')
  return { rigs, tasks: [...tasks.values()], truncated, warning: warnings.join('；') || undefined }
}

// v0.7.32 can report unverified on a clean home. Check both sides of the
// refusal so a concurrent start cannot turn an old status into permission.
async function confirmedStopped(home: string, endpoint: string, status: Row) {
  const down = (status.state === 'stopped' || status.state === 'stale') && status.reachable === false
  const unknown =
    status.state === 'unverified' &&
    !status.pid &&
    !status.reachable &&
    (!status.probeErrorCode || status.probeErrorCode === 'ECONNREFUSED')
  const hasRecord = () =>
    ['daemon.json', 'daemon-start.lock'].some((file) =>
      lstatSync(join(home, file), { throwIfNoEntry: false }),
    )
  if ((!down && !unknown) || hasRecord()) return false
  try {
    await request(endpoint + '/healthz', AbortSignal.timeout(1500))
    return false
  } catch (e) {
    if (e instanceof Problem && e.state === 'unauthorized') throw e
    return (e as NodeJS.ErrnoException).code === 'ECONNREFUSED' && !hasRecord()
  }
}

function failure(e: unknown) {
  if (e instanceof Problem) return e
  if (e instanceof Error && e.name === 'AbortError')
    return new Problem('unverified', 'OpenRig 响应超时，无法确认服务状态')
  if (e instanceof SyntaxError) return new Problem('unverified', 'OpenRig 配置或响应不是有效 JSON')
  return new Problem('unavailable', '无法读取本机 OpenRig，请检查服务和配置')
}

// An unused loopback port can time out in WSL mirrored networking. A successful
// exclusive bind proves the target is free without relying on a timeout verdict.
async function vacant(endpoint: string) {
  const { hostname, port } = new URL(endpoint)
  if (hostname !== '127.0.0.1' || !port) return false
  return new Promise<boolean>((resolve) => {
    const probe = createServer((socket) => socket.destroy())
    probe.once('error', () => resolve(false))
    probe.listen({ host: hostname, port: Number(port), exclusive: true }, () =>
      probe.close(() => resolve(true)),
    )
  })
}

export class OpenRigMonitor {
  private cached?: Monitor
  private target?: Target
  private pending?: Promise<Monitor>
  private nextPoll = 0
  private delay = pollMs

  constructor(
    private run: RunJson,
    private home: string,
    private checkVacancy = false,
  ) {}

  read(force = false): Promise<Monitor> {
    if (this.pending) return this.pending
    if (!force && this.cached && Date.now() < this.nextPoll) return Promise.resolve(this.cached)
    const started = Date.now()
    this.pending = this.refresh()
      .then((result) => {
        this.cached = result
        this.delay = result.state === 'running' ? pollMs : Math.min(30000, this.delay * 2)
        this.nextPoll = (result.state === 'running' ? started : Date.now()) + this.delay
        return result
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }

  private async refresh(): Promise<Monitor> {
    let endpoint: string | undefined
    let version: string | undefined
    try {
      const local = discover(this.home)
      endpoint = local.endpoint
      const noRecord = () =>
        !['daemon.json', 'daemon-start.lock', 'HOME-MOVED'].some((file) =>
          lstatSync(join(this.home, file), { throwIfNoEntry: false }),
        )
      if (
        this.checkVacancy &&
        !local.pid &&
        !process.env.OPENRIG_URL &&
        !process.env.RIGGED_URL &&
        noRecord() &&
        (await vacant(endpoint)) &&
        noRecord()
      ) {
        throw new Problem('stopped', 'OpenRig 服务已停止')
      }
      const output = await this.run(['status', '--json'], undefined, 7500).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : ''
        if (/\b(401|403)\b/.test(message))
          throw new Problem('unauthorized', 'OpenRig 鉴权失败，请检查本机凭证')
        if (/超时|timed?\s*out/i.test(message))
          throw new Problem('unverified', 'rig status 响应超时，无法确认服务状态')
        throw new Problem('unavailable', '无法运行 rig status，请检查 CLI 配置')
      })
      const status = row(row(output).daemon)
      if (
        status.siblingHint ||
        status.startPending ||
        (status.pid != null && local.pid && status.pid !== local.pid)
      ) {
        throw new Problem('unverified', '请检查 OpenRig 主目录和实例身份，或等待启动完成')
      }
      if (status.port !== undefined) {
        const reported = localEndpoint(status.host ?? new URL(endpoint).hostname, status.port)
        if ((local.pid || process.env.OPENRIG_URL || process.env.RIGGED_URL) && endpoint !== reported) {
          throw new Problem('unverified', 'OpenRig 端口与本机实例记录不一致')
        }
        endpoint = reported
      }
      if (
        status.state !== 'running' ||
        status.reachable === false ||
        status.reachable === null ||
        status.healthy === false
      ) {
        if (await confirmedStopped(this.home, endpoint, status))
          throw new Problem('stopped', 'OpenRig 服务已停止')
        throw new Problem('unverified', '无法确认 OpenRig 服务状态，请检查实例或等待启动完成')
      }
      const pid = local.pid ?? status.pid
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)
        throw new Problem('unverified', '缺少本机 OpenRig 实例标识')
      const target = { endpoint, pid }
      const client = await connect(this.home, target)
      version = client.version
      const data = await snapshot(client)
      this.target = target
      return {
        ...data,
        state: 'running',
        message: '已连接 OpenRig',
        version,
        endpoint,
        lastSuccess: new Date().toISOString(),
      }
    } catch (err) {
      const { state, message } = failure(err)
      const previous = this.cached
      if (previous?.endpoint === endpoint) version ??= previous?.version
      return {
        ...(previous ?? { rigs: [], tasks: [] }),
        state,
        message,
        endpoint,
        version,
        warning: undefined,
      }
    }
  }

  async health() {
    const target = this.target
    if (!target || this.cached?.state !== 'running') throw new Error('未连接 OpenRig')
    const verified = await connect(this.home, target)
    return { state: 'running', version: verified.version }
  }

  async details(rigId: string, taskId: string): Promise<TaskDetails> {
    const monitor = await this.read()
    if (monitor.state !== 'running' || !this.target) throw new Error(monitor.message)
    if (!monitor.tasks.some((t) => t.rigId === rigId && t.id === taskId))
      throw new Error('此 Rig 的当前快照中没有该任务')
    try {
      const client = await connect(this.home, this.target)
      const path = '/api/queue/' + encodeURIComponent(taskId)
      const item = row((await client.get(path)).data)
      if (item.qitemId !== taskId) throw new Problem('unverified', '任务标识不一致')
      const history = rows((await client.get(path + '/transitions')).data).map((t) => {
        if (t.qitemId !== undefined && t.qitemId !== taskId)
          throw new Problem('unverified', '任务历史标识不一致')
        return {
          status: text(t.state) ?? 'unknown',
          at: text(t.ts),
          detail: text(t.transitionNote) ?? text(t.closureReason),
        }
      })
      return { history, ...outcome(item) }
    } catch (err) {
      throw failure(err)
    }
  }
}
