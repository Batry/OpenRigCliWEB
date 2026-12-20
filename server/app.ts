import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { randomBytes, createHmac } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cli, safeMessage } from './cli.ts'
import { CredentialBroker, createCredentialStore, type CredentialStore } from './credentials.ts'
import { runDoctor } from './doctor.ts'
import { InstallManager } from './install-manager.ts'
import { Daemon, Projects, runtimes } from './projects.ts'
import { OpenRigMonitor, localToken } from './monitor.ts'
import { QueueEvents } from './events.ts'
import { Scopes } from './scopes.ts'
import { Workspaces } from './workspaces.ts'
import { NativeTeam } from './orchestrator/native.ts'
import { Scheduler, type Submission } from './orchestrator/scheduler.ts'
import { WorkflowScheduler } from './orchestrator/workflow-scheduler.ts'
import { WorkflowRequestError, WorkflowService } from './orchestrator/workflow-service.ts'
import { WorkflowStore, WorkflowStoreError } from './orchestrator/workflow-store.ts'
import { GitWorkspaceManager } from './orchestrator/git-workspace.ts'
import { agentDetail } from './orchestrator/inspector.ts'
import type { ProviderAdapterRegistry } from './provider-adapters.ts'
import { ProviderService, type ProviderCreateInput, type ProviderUpdateInput } from './provider-service.ts'
import { ProviderError } from './provider-url.ts'
import { RuntimeAdapterRegistry } from './runtime-adapters.ts'
import { RuntimeBridge } from './runtime-bridge.ts'
import { RuntimeExecutableResolver } from './runtime-executable-resolver.ts'
import { RuntimeLaunchPlanRegistry, type RuntimeId } from './runtime-launch-plan.ts'
import { RuntimeSeatLauncher } from './runtime-seat-launcher.ts'
import { TokenProxyServer } from './tokeneater/proxy.ts'
import { UsageLedger } from './tokeneater/usage-ledger.ts'
import { ConfigurationRegistry, ConfigurationConflictError, ConfigurationError } from './configuration/registry.ts'
import { PromptTemplateError } from './configuration/template.ts'
import { DefinitionError } from './configuration/validation.ts'
import { YamlConfigurationError, maximumConfigurationBytes } from './configuration/yaml.ts'
import type { Action, Role, Settings } from '../shared/development.ts'
import { WorkflowTransitionError } from '../shared/workflow-runtime.ts'
import type { ProviderCatalog, ProviderTestResult, ProviderView } from '../shared/providers.ts'
import type { Dashboard, DoctorReport, InstallOpenRigResponse, RunJson } from '../shared/types.ts'

export interface BuildAppOptions {
  manager?: InstallManager
  doctor?: () => Promise<DoctorReport>
  credentials?: CredentialStore
  providerAdapters?: ProviderAdapterRegistry
}

export async function buildApp(port: number, options: BuildAppOptions = {}) {
  const manager = options.manager ?? new InstallManager()
  const paths = manager.paths
  const home = paths.openRigHome
  const dir = paths.data
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const credentials = options.credentials ?? createCredentialStore(paths)
  const providers = new ProviderService(paths, credentials, { adapters: options.providerAdapters })
  const roots = paths.defaultProjectRoots.map((path) => {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return path
  })
  const runtimeCli = cli('', home, paths)
  const { hasRuntime } = runtimeCli
  const resolveCli = async () => {
    const inspection = await manager.inspect()
    if (!inspection.preferred?.executable) throw new Error(inspection.message)
    return cli(inspection.preferred.executable, home, paths)
  }
  const exec = async (args: string[], cwd = paths.home, timeout = 30000) =>
    (await resolveCli()).exec(args, cwd, timeout)
  const run: RunJson = async (args, cwd, timeout) => (await resolveCli()).run(args, cwd, timeout)
  const availableRuntimes = async () =>
    (
      await Promise.all(runtimes.map(async (runtime) => ((await hasRuntime(runtime)) ? runtime : undefined)))
    ).filter((runtime): runtime is string => !!runtime)
  const initialInspection = await manager.inspect().catch(() => undefined)
  const monitor = new OpenRigMonitor(run, home, !!initialInspection?.preferred)
  const inspectRuntime = () => manager.inspect().catch(() => undefined)
  const codexHome = paths.codexHome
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
  const configuration = new ConfigurationRegistry()
  const runtimeAdapters = new RuntimeAdapterRegistry()
  const runtimePlans = new RuntimeLaunchPlanRegistry(paths)
  const runtimeExecutables = new RuntimeExecutableResolver({
    paths,
    adapters: runtimeAdapters,
    explicit: {
      codex: process.env.RIGWEB_RUNTIME_CODEX || undefined,
      'claude-code': process.env.RIGWEB_RUNTIME_CLAUDE_CODE || undefined,
      pi: process.env.RIGWEB_RUNTIME_PI || undefined,
    } as Partial<Record<RuntimeId, string>>,
  })
  const runtimeBridge = paths.platform === 'win32'
    ? undefined
    : new RuntimeBridge(paths, providers, new CredentialBroker(credentials))
  const tokenLedger = new UsageLedger(join(dir, 'usage.sqlite'))
  const tokenCompressionText = process.env.RIGWEB_TOKEN_PROXY_COMPRESSION
  let tokenCompression: { enabled: boolean; instructions?: unknown } = { enabled: false }
  if (tokenCompressionText !== undefined && tokenCompressionText !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(tokenCompressionText)
    } catch {
      throw new Error('RIGWEB_TOKEN_PROXY_COMPRESSION 不是合法 JSON')
    }
    tokenCompression = { enabled: true, instructions: parsed }
  }
  const tokenProxy = new TokenProxyServer({
    providers,
    ledger: tokenLedger,
    compression: tokenCompression,
  })
  const tokenProxyEnabled = process.env.RIGWEB_TOKEN_PROXY !== '0'
  const tokenProxyInfo = tokenProxyEnabled ? await tokenProxy.start() : undefined
  const resolveProxyBaseUrl = tokenProxyInfo
    ? (input: { providerId: string; providerRevision: number; credentialRevision: number }) =>
        tokenProxyInfo.baseUrlFor(input.providerId, input.providerRevision, input.credentialRevision)
    : undefined
  const runtimeLauncher = runtimeBridge
    ? new RuntimeSeatLauncher({
        manager,
        providers,
        plans: runtimePlans,
        adapters: runtimeAdapters,
        bridge: runtimeBridge,
        resolveRuntimeExecutable: (runtime) => runtimeExecutables.resolve(runtime),
        resolveProxyBaseUrl,
      })
    : {
        launch: async () => {
          throw new Error('Windows 的 AI 运行时启动尚未支持')
        },
        expectedRuntimeVersion: (runtime: RuntimeId) => runtimeAdapters.requiredVersion(runtime),
        close: async () => {},
      }
  const team = new NativeTeam(run, (force) => monitor.read(force), runtimeLauncher)
  const workflowStore = new WorkflowStore(join(dir, 'workflows.sqlite'))
  const gitWorkspace = new GitWorkspaceManager(join(dir, 'worktrees'))
  const workflowScheduler = new WorkflowScheduler({
    workflowStore,
    gitWorkspace,
    run,
    readMonitor: (force) => monitor.read(force),
    launcher: runtimeLauncher,
  })
  const workflow = new WorkflowService({
    workflowStore,
    scheduler: workflowScheduler,
    configuration,
    providers,
    projects,
    workspaces: ws,
    gitWorkspace,
  })
  const scheduler = new Scheduler(
    join(dir, 'development.sqlite'),
    (id) => {
      const project = projects.get(id)
      if (project.ready) ws.require(project.path)
      return project
    },
    team,
    scopes,
    (_role, selection) => providers.resolveAgentModelBinding(selection),
    configuration,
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
  app.setErrorHandler((err, _, res) => {
    if (err instanceof ConfigurationConflictError)
      return res.code(409).send({
        error: err.message,
        code: err.code,
        ...(err.revision === undefined ? {} : { revision: err.revision }),
      })
    if (err instanceof DefinitionError || err instanceof YamlConfigurationError)
      return res.code(400).send({ error: err.message, diagnostics: err.diagnostics })
    if (err instanceof PromptTemplateError)
      return res.code(400).send({ error: err.message, code: 'invalid_configuration' })
    if (err instanceof ConfigurationError)
      return res.code(err.statusCode).send({ error: err.message, code: 'invalid_configuration' })
    if (err instanceof WorkflowRequestError)
      return res.code(400).send({ error: err.message, code: 'invalid_workflow_request' })
    if (err instanceof WorkflowTransitionError)
      return res.code(400).send({ error: err.message, code: err.code })
    if (err instanceof WorkflowStoreError) {
      const status =
        err.code === 'run_not_found' || err.code === 'attempt_not_found' ? 404
        : err.code === 'revision_conflict' || err.code === 'idempotency_conflict' ? 409
        : err.code === 'invalid_stored_data' ? 500
        : 400
      return res.code(status).send({ error: err.message, code: err.code })
    }
    if (err instanceof ProviderError) {
      if (err.retryAfter !== undefined) res.header('Retry-After', String(err.retryAfter))
      return res.code(err.statusCode).send({
        error: err.message,
        code: err.code,
        ...(err.retryAfter === undefined ? {} : { retryAfter: err.retryAfter }),
        ...(err.revision === undefined ? {} : { revision: err.revision }),
      })
    }
    return res.code(400).send({ error: safeMessage(err) })
  })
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
      const inspection = await inspectRuntime()
      events.watch(snapshot, () => localToken(home))
      return {
        monitor: snapshot,
        projects: projects.list(),
        roots: ws.roots,
        runtimes: await availableRuntimes(),
        codexDirectory,
        csrf: csrf(id),
        cli: inspection?.preferred?.executable ?? '',
        version: inspection?.preferred?.version ?? '不可用',
        daemonBusy: !!daemon.pending,
        daemonError: daemon.error,
      }
    },
  )
  const doctor = options.doctor ?? (() =>
    runDoctor({
      manager,
      monitor: () => monitor.read(),
      probeRuntime: availableRuntimes,
      providerDiagnostics: () => providers.diagnose(),
    }))
  app.get('/api/doctor', () => doctor())

  type ProviderId = { Params: { id: string } }
  type RevisionBody = { revision?: unknown }
  const revision = (header: string | string[] | undefined, body?: unknown) =>
    header ??
    (body && typeof body === 'object' ? (body as Record<string, unknown>).revision : undefined)

  app.get('/api/providers', () => providers.list())
  app.get<ProviderId>('/api/providers/:id', (req): Promise<ProviderView> => providers.get(req.params.id))
  app.post<{ Body: ProviderCreateInput }>('/api/providers', (req): Promise<ProviderView> =>
    providers.create(req.body ?? {}),
  )
  app.patch<ProviderId & { Body: ProviderUpdateInput & RevisionBody }>(
    '/api/providers/:id',
    (req): Promise<ProviderView> =>
      providers.update(req.params.id, revision(req.headers['if-match'], req.body), req.body ?? {}),
  )
  app.delete<ProviderId>( '/api/providers/:id', (req) =>
    providers.remove(req.params.id, revision(req.headers['if-match'])),
  )
  app.put<ProviderId & { Body: RevisionBody & { apiKey?: unknown } }>(
    '/api/providers/:id/credential',
    (req): Promise<ProviderView> =>
      providers.setCredential(
        req.params.id,
        revision(req.headers['if-match'], req.body),
        req.body?.apiKey,
      ),
  )
  app.delete<ProviderId>('/api/providers/:id/credential', (req): Promise<ProviderView> =>
    providers.deleteCredential(req.params.id, revision(req.headers['if-match'])),
  )
  app.post<ProviderId & { Body: { kind?: unknown; model?: unknown } }>(
    '/api/providers/:id/test',
    (req): Promise<ProviderTestResult> => providers.test(req.params.id, req.body?.kind, req.body?.model),
  )
  app.post<ProviderId>('/api/providers/:id/models/refresh', (req): Promise<ProviderCatalog> =>
    providers.refresh(req.params.id),
  )
  app.get<ProviderId & { Querystring: { query?: string } }>(
    '/api/providers/:id/models',
    (req): Promise<ProviderCatalog> => providers.models(req.params.id, req.query.query ?? ''),
  )
  app.get('/api/usage', () => {
    const subscriptions = tokenLedger.listSubscriptions()
    return {
      subscriptions: subscriptions.map((key) => tokenLedger.summary(key)),
      records: subscriptions.flatMap((key) => tokenLedger.list(key, 200)),
    }
  })
  app.post<ProviderId & { Body: RevisionBody & { modelId?: unknown } }>(
    '/api/providers/:id/models',
    (req): Promise<ProviderCatalog> =>
      providers.addManualModel(
        req.params.id,
        revision(req.headers['if-match'], req.body),
        req.body?.modelId,
      ),
  )
  app.post('/api/openrig/install', async (): Promise<InstallOpenRigResponse> => {
    const result = await manager.ensureAvailable()
    if (result.source === 'none') throw new Error('未解析到可用的 OpenRig CLI')
    return {
      ok: true,
      installed: result.installed,
      reused: result.reused,
      source: result.source,
      version: result.candidate?.version,
      executable: result.candidate?.executable,
      revision: result.revision,
    }
  })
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
    const record = await scheduler.submit(req.params.id, req.body)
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
    if (
      scheduler.busy(req.params.id) ||
      workflowScheduler.busy(req.params.id) ||
      workflowStore.projectHasOpenRuns(req.params.id)
    )
      throw new Error('请先结束自主开发或工作流运行，再取消项目登记')
    projects.remove(req.params.id)
    return { ok: true }
  })
  const idempotencyHeader = (value: string | string[] | undefined) =>
    Array.isArray(value) ? value[0] : value
  app.post<Id & { Body: unknown }>('/api/projects/:id/runs', async (req, res) => {
    const created = await workflow.createRun(
      req.params.id,
      req.body ?? {},
      idempotencyHeader(req.headers['idempotency-key']),
    )
    return res.code(201).send(created)
  })
  app.get<Id>('/api/runs/:id', (req) => workflow.getRun(req.params.id))
  app.get<Id>('/api/runs/:id/graph', (req) => workflow.getGraph(req.params.id))
  app.get<{ Params: { id: string; attemptId: string } }>(
    '/api/runs/:id/attempts/:attemptId',
    (req) => workflow.getAttempt(req.params.id, req.params.attemptId),
  )
  app.post<Id & { Body: unknown }>('/api/runs/:id/actions', (req) =>
    workflow.action(req.params.id, req.body ?? {}, idempotencyHeader(req.headers['idempotency-key'])),
  )
  const root = (id: string) => {
    const p = projects.get(id)
    if (!p.ready) throw new Error('请先初始化工作目录')
    return ws.require(p.path)
  }
  type ConfigurationParams = { Params: { id: string; agentId: string } }
  type ConfigurationBody = { content?: unknown; revision?: unknown }
  const configurationWrite = (body: ConfigurationBody | undefined, header?: string | string[]): {
    content: string
    revision?: string
  } => {
    if (!body || typeof body.content !== 'string')
      throw new ConfigurationError('请提供配置文件正文')
    const expected = revision(header, body)
    if (expected !== undefined && typeof expected !== 'string')
      throw new ConfigurationError('配置修订格式无效')
    return { content: body.content, ...(expected === undefined ? {} : { revision: expected }) }
  }
  app.get<Id>('/api/projects/:id/configuration', (req) => {
    const p = projects.get(req.params.id)
    const path = root(req.params.id)
    const current = configuration.read(path)
    if (current.initialized) return current
    return configuration.ensureDefaults(path, p.runtime as RuntimeId)
  })
  app.post<Id>('/api/projects/:id/configuration/initialize', (req) => {
    const p = projects.get(req.params.id)
    return configuration.ensureDefaults(root(req.params.id), p.runtime as RuntimeId)
  })
  app.put<ConfigurationParams & { Body: ConfigurationBody }>(
    '/api/projects/:id/configuration/agents/:agentId',
    { bodyLimit: maximumConfigurationBytes + 8192 },
    (req) => configuration.writeAgent(
      root(req.params.id),
      req.params.agentId,
      configurationWrite(req.body, req.headers['if-match']),
    ),
  )
  app.put<{ Params: { id: string; '*': string }; Body: ConfigurationBody }>(
    '/api/projects/:id/configuration/prompts/*',
    { bodyLimit: maximumConfigurationBytes + 8192 },
    (req) => configuration.writePrompt(
      root(req.params.id),
      req.params['*'],
      configurationWrite(req.body, req.headers['if-match']),
    ),
  )
  app.put<ConfigurationParams & { Body: ConfigurationBody }>(
    '/api/projects/:id/configuration/workflows/:agentId',
    { bodyLimit: maximumConfigurationBytes + 8192 },
    (req) => configuration.writeWorkflow(
      root(req.params.id),
      req.params.agentId,
      configurationWrite(req.body, req.headers['if-match']),
    ),
  )
  app.post<Id & { Body: ConfigurationBody }>(
    '/api/projects/:id/configuration/workflows/validate',
    { bodyLimit: maximumConfigurationBytes + 8192 },
    (req) => {
      if (!req.body || typeof req.body.content !== 'string') throw new ConfigurationError('请提供工作流 YAML')
      return configuration.validateWorkflow(root(req.params.id), req.body.content)
    },
  )
  app.post<Id & { Body: { agentId?: unknown; variables?: unknown } }>(
    '/api/projects/:id/configuration/render',
    { bodyLimit: maximumConfigurationBytes + 8192 },
    (req) => {
      if (typeof req.body?.agentId !== 'string' || !req.body.variables ||
        typeof req.body.variables !== 'object' || Array.isArray(req.body.variables))
        throw new ConfigurationError('请提供 Agent 和模板变量')
      const values: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.body.variables)) {
        if (typeof value !== 'string') throw new ConfigurationError(`模板变量 ${key} 必须是文本`)
        values[key] = value
      }
      return configuration.render(root(req.params.id), req.body.agentId, values)
    },
  )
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
    await workflowScheduler.close()
    await scheduler.close()
    await runtimeLauncher.close?.()
    await runtimeBridge?.close()
    if (tokenProxyEnabled) await tokenProxy.close()
    tokenLedger.close()
    projects.close()
    workflowStore.close()
  })
  await projects.recover()
  app.addHook('onListen', async () => {
    await runtimeBridge?.start()
    workflowScheduler.start()
    scheduler.start()
  })
  return app
}
