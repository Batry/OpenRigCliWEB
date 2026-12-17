import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { randomBytes, createHmac } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { cli, findCLI, safeMessage } from './cli.ts'
import { Daemon, Projects, runtimes } from './projects.ts'
import { OpenRigMonitor, localToken } from './monitor.ts'
import { QueueEvents } from './events.ts'
import { Scopes } from './scopes.ts'
import { Workspaces } from './workspaces.ts'
import { NativeTeam } from './orchestrator/native.ts'
import { Scheduler, type Submission } from './orchestrator/scheduler.ts'
import { agentDetail } from './orchestrator/inspector.ts'
import type { Action, Role, Settings } from '../shared/development.ts'
import type { Dashboard } from '../shared/types.ts'

export async function buildApp(port: number) {
  const user = homedir(),
    home = resolve(process.env.OPENRIG_HOME || join(user, '.openrig'))
  const dir = resolve(process.env.RIGWEB_DATA || join(user, '.local/share/rigcliweb/data'))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const rootList = process.env.RIGWEB_ROOTS?.split(':').filter(Boolean) || [
    join(user, 'projects'),
    ...(existsSync('/mnt/d/Project') ? ['/mnt/d/Project'] : []),
  ]
  const roots = rootList.map((path) => {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return realpathSync(path)
  })
  const bin = findCLI(),
    { exec, run, hasRuntime } = cli(bin, home)
  const version = await exec(['--version']).catch(() => '不可用')
  const monitor = new OpenRigMonitor(run, home, !!bin && version !== '不可用')
  const installed = (
    await Promise.all(runtimes.map(async (r) => ((await hasRuntime(r)) ? r : undefined)))
  ).filter((r): r is string => !!r)
  const codexHome = resolve(process.env.CODEX_HOME || join(user, '.codex'))
  const distro = process.env.WSL_DISTRO_NAME
  const codexDirectory =
    distro && /^[\w.-]+$/.test(distro)
      ? `\\\\wsl.localhost\\${distro}${codexHome.replaceAll('/', '\\')}`
      : codexHome
  const events = new QueueEvents(() => monitor.read(true))
  const daemon = new Daemon(
    (force) => monitor.read(force),
    () =>
      exec(
        [
          'daemon',
          'start',
          '--host',
          '127.0.0.1',
          ...(process.env.RIGWEB_DAEMON_PORT ? ['--port', process.env.RIGWEB_DAEMON_PORT] : []),
          ...(process.env.RIGWEB_KERNEL === '1' ? [] : ['--no-kernel']),
        ],
        undefined,
        90000,
      ),
  )
  const ws = new Workspaces(roots, run)
  const projects = new Projects(join(dir, 'projects.sqlite'), ws, daemon, run)
  const scopes = new Scopes(run)
  const team = new NativeTeam(run, (force) => monitor.read(force))
  const scheduler = new Scheduler(
    join(dir, 'development.sqlite'),
    (id) => {
      const project = projects.get(id)
      if (project.ready) ws.require(project.path)
      return project
    },
    team,
    scopes,
  )
  const app = Fastify({ bodyLimit: 16384, logger: false })
  const key = randomBytes(32)
  const csrf = (id: string) => createHmac('sha256', key).update(id).digest('hex')
  const hosts = ['127.0.0.1', 'localhost'].map((host) => `${host}:${port}`)
  const cookieName = `rigweb_${port}`
  app.addHook('onRequest', async (req, res) => {
    const host = req.headers.host || ''
    res
      .header('X-Frame-Options', 'DENY')
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      )
    if (!hosts.includes(host)) return res.code(403).send({ error: '非法主机' })
    if (!req.url.startsWith('/api/')) return
    res.header('Cache-Control', 'no-store')
    const id = req.headers.cookie
      ?.split('; ')
      .find((c) => c.startsWith(cookieName + '='))
      ?.split('=')[1]
    if (req.headers.origin && req.headers.origin !== `http://${host}`)
      return res.code(403).send({ error: '不允许跨站访问' })
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      (!id || req.headers.origin !== `http://${host}` || req.headers['x-csrf-token'] !== csrf(id))
    )
      return res.code(403).send({ error: '会话已失效，请刷新页面' })
  })
  app.setErrorHandler((err, _, res) => res.code(400).send({ error: safeMessage(err) }))
  app.get('/api/health', () => monitor.health())
  app.get('/api/events', async (req, res) => {
    res.hijack()
    events.add(res.raw)
    events.watch(await monitor.read(), () => localToken(home))
  })
  app.get<{ Querystring: { refresh?: string } }>(
    '/api/dashboard',
    async (req, res): Promise<Dashboard> => {
      const id =
        req.headers.cookie
          ?.split('; ')
          .find((c) => c.startsWith(cookieName + '='))
          ?.split('=')[1] || randomBytes(24).toString('hex')
      res.header('Set-Cookie', `${cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/api`)
      const snapshot = await monitor.read(req.query.refresh === '1')
      events.watch(snapshot, () => localToken(home))
      return {
        monitor: snapshot,
        projects: projects.list(),
        roots,
        runtimes: installed,
        codexDirectory,
        csrf: csrf(id),
        cli: bin,
        version,
        daemonBusy: !!daemon.pending,
        daemonError: daemon.error,
      }
    },
  )
  app.post('/api/daemon/start', async (_, res) => {
    void daemon.ensure().catch(() => {})
    return res.code(202).send({ ok: true })
  })
  app.get<{ Querystring: { rig: string; id: string } }>('/api/task', (req) =>
    monitor.details(req.query.rig, req.query.id),
  )
  app.post<{ Body: { path: string } }>('/api/preview', (req) => ws.preview(req.body.path))
  app.post<{ Body: Parameters<Projects['create']>[0] }>('/api/projects', async (req, res) =>
    res.code(202).send(projects.create(req.body)),
  )
  type Id = { Params: { id: string } }
  const studio = '/api/projects/:id/studio'
  app.get<Id & { Querystring: { team?: Settings['team'] } }>(studio, async (req) => {
    const p = projects.get(req.params.id)
    const preset = req.query.team ?? 'fullstack'
    if (!['fullstack', 'compact'].includes(preset)) throw new Error('无效的团队模板')
    if (p.ready) ws.require(p.path)
    const readiness = await team.inspect(p, preset)
    return { runs: scheduler.list(p.id), readiness }
  })
  app.post<Id & { Body: Submission }>(studio, { bodyLimit: 65536 }, async (req, res) => {
    const record = scheduler.submit(req.params.id, req.body)
    return res.code(req.body.start ? 202 : 200).send(record)
  })
  app.post<{ Params: { id: string; runId: string }; Body: { action: Action; text?: string } }>(
    studio + '/:runId/action',
    async (req) => scheduler.action(req.params.id, req.params.runId, req.body.action, req.body.text),
  )
  app.get<{ Params: { id: string; role: Role } }>(studio + '/agents/:role', async (req) => {
    const p = projects.get(req.params.id)
    ws.require(p.path)
    return agentDetail(p, req.params.role, await monitor.read(), run)
  })
  app.post<Id & { Body: { opId: string; token?: string } }>(
    '/api/projects/:id/start',
    async (req, res) => res.code(202).send(projects.start(req.params.id, req.body.opId, req.body.token)),
  )
  app.post<Id & { Body: { rigId: string } }>('/api/projects/:id/bind', (req) =>
    projects.bind(req.params.id, req.body.rigId),
  )
  app.post<Id & { Body: { path: string } }>('/api/projects/:id/path', async (req) =>
    projects.changePath(req.params.id, req.body.path),
  )
  app.delete<Id>('/api/projects/:id', async (req) => {
    if (scheduler.busy(req.params.id)) throw new Error('请先结束自主开发运行，再取消项目登记')
    projects.remove(req.params.id)
    return { ok: true }
  })
  const root = (id: string) => {
    const p = projects.get(id)
    if (!p.ready) throw new Error('请先初始化工作目录')
    return ws.require(p.path)
  }
  app.get<Id>('/api/projects/:id/scopes', (req) => scopes.read(root(req.params.id)))
  app.post<Id & { Body: { kind: 'mission' | 'slice'; name: string; mission?: string } }>(
    '/api/projects/:id/scopes',
    (req) => {
      const { kind, name, mission } = req.body
      if (kind !== 'mission' && kind !== 'slice') throw new Error('无效的类型')
      return scopes.create(root(req.params.id), kind, name, mission)
    },
  )
  await app.register(fastifyStatic, { root: resolve('dist/public') })
  app.addHook('preClose', async () => events.close())
  app.addHook('onClose', async () => {
    await scheduler.close()
    projects.close()
  })
  await projects.recover()
  app.addHook('onListen', async () => scheduler.start())
  return app
}
