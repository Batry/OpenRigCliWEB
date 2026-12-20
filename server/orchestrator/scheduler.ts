import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import {
  roles,
  type Action,
  type DevRun,
  type Phase,
  type Receipt,
  type Settings,
  type Step,
  type Readiness,
  type Role,
} from '../../shared/development.ts'
import type { Project } from '../../shared/types.ts'
import type { AgentModelBinding, AgentModelSelection } from '../../shared/providers.ts'
import type { RunConfigurationSnapshot } from '../../shared/configuration.ts'
import { safeMessage } from '../cli.ts'
import type { NativeTeam } from './native.ts'
import { runtimeIds, type RuntimeId } from '../runtime-launch-plan.ts'
import type { Scopes } from '../scopes.ts'
import { instructions, phaseName, phaseSteps, report, verify } from './workflow.ts'
import type { ConfigurationRegistry } from '../configuration/registry.ts'

export type Submission = Settings & {
  id: string
  start: boolean
  agentModels?: Partial<Record<Role, AgentModelSelection>>
}
export type ResolveAgentModelBinding = (
  role: Role,
  selection: AgentModelSelection,
) => Promise<AgentModelBinding>
type Team = Pick<NativeTeam, 'inspect' | 'addMissing' | 'lookup' | 'submit'>
const active = (r: DevRun) => ['running', 'paused', 'blocked', 'approval'].includes(r.state)
const inFlight = (s: Step) => ['pending', 'working', 'sending', 'blocked'].includes(s.state)
function settings(v: Submission): { config: Settings; models: Partial<Record<Role, AgentModelSelection>> } {
  const integer = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max
  if (
    !v ||
    typeof v.id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.id) ||
    typeof v.start !== 'boolean'
  )
    throw new Error('无效的运行编号或操作')
  if (
    typeof v.brief !== 'string' ||
    v.brief.length > 8000 ||
    typeof v.criteria !== 'string' ||
    v.criteria.length > 3000 ||
    v.brief.includes('\0') ||
    v.criteria.includes('\0') ||
    (v.start && !v.brief.trim())
  )
    throw new Error('请输入开发需求（最多 8000 字）和验收条件（最多 3000 字）')
  if (
    !['manual', 'guided', 'auto'].includes(v.mode) ||
    !['compact', 'fullstack'].includes(v.team) ||
    !integer(v.minutes, 10, 480) ||
    !integer(v.repairs, 0, 3) ||
    !integer(v.concurrency, 1, 5)
  )
    throw new Error('团队、执行模式或预算无效')
  const config: Settings = {
    brief: v.brief.trim(),
    criteria: v.criteria.trim(),
    team: v.team,
    mode: v.mode,
    minutes: v.minutes,
    repairs: v.repairs,
    concurrency: v.concurrency,
  }
  if (v.agentModels !== undefined && (!v.agentModels || typeof v.agentModels !== 'object' || Array.isArray(v.agentModels)))
    throw new Error('Agent 模型配置无效')
  const models: Partial<Record<Role, AgentModelSelection>> = {}
  for (const [key, value] of Object.entries(v.agentModels ?? {})) {
    const role = key as Role
    if (!roles(config.team).includes(role)) throw new Error('模型配置包含当前团队之外的角色')
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`无效的 Agent 模型配置：${role}`)
    const allowedKeys = new Set(['providerId', 'model', 'reasoningEffort'])
    if (Object.keys(value).some((field) => !allowedKeys.has(field)))
      throw new Error(`Agent 模型配置包含未知字段：${role}`)
    if (
      typeof value.providerId !== 'string' || !value.providerId || value.providerId.length > 200 ||
      typeof value.model !== 'string' || !value.model || value.model.length > 300 ||
      (value.reasoningEffort !== undefined &&
        (typeof value.reasoningEffort !== 'string' || !value.reasoningEffort || value.reasoningEffort.length > 30))
    )
      throw new Error(`无效的 Agent 模型配置：${role}`)
    models[role] = {
      providerId: value.providerId,
      model: value.model,
      ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
    }
  }
  return { config, models }
}
// Retries of closed tasks retain their receipts. Only the latest attempt per role can advance the phase.
function current(r: DevRun) {
  const relevant = r.steps.filter((s) => s.phase === r.phase && s.round === r.round)
  return [...new Map(relevant.map((s) => [s.role, s])).values()]
}
const nextPhase: Record<Exclude<Phase, 'deliver'>, Phase> = {
  plan: 'build',
  build: 'integrate',
  integrate: 'check',
  check: 'deliver',
  repair: 'check',
}
const now = () => new Date().toISOString()
function runtimeId(value: string): RuntimeId {
  if (!runtimeIds.includes(value as RuntimeId)) throw new Error('此项目使用了不支持的 AI 运行时')
  return value as RuntimeId
}
export class Scheduler {
  private db: DatabaseSync
  private runs = new Map<string, DevRun>()
  private pending = new Map<string, Promise<void>>()
  private submitting = new Set<string>()
  private timer?: ReturnType<typeof setInterval>
  private closing = false
  constructor(
    file: string,
    private getProject: (id: string) => Project,
    private team: Team,
    private scopes: Pick<Scopes, 'create'>,
    private resolveModel: ResolveAgentModelBinding,
    private configuration?: ConfigurationRegistry,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS development(id TEXT PRIMARY KEY, data TEXT NOT NULL);`,
    )
    for (const row of this.db.prepare('SELECT data FROM development').all()) {
      const r: DevRun = JSON.parse(String(row.data))
      const legacy = r as DevRun & { growAt?: string }
      r.addAt ??= legacy.growAt
      delete legacy.growAt
      this.runs.set(r.id, r)
    }
  }
  start() {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), 4500)
    this.timer.unref()
    void this.tick()
  }
  async close() {
    this.closing = true
    clearInterval(this.timer)
    await Promise.allSettled(this.pending.values())
    this.db.close()
  }
  list(projectId: string) {
    return [...this.runs.values()]
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.updated.localeCompare(a.updated))
  }
  busy(projectId: string) {
    return this.submitting.has(projectId) || this.hasActiveRun(projectId)
  }
  private hasActiveRun(projectId: string) {
    return this.list(projectId).some((r) => active(r) || this.pending.has(r.id))
  }
  private save(r: DevRun, text?: string) {
    r.updated = now()
    if (text) {
      r.message = text
      r.events.push({ at: r.updated, text })
      r.events = r.events.slice(-150)
    }
    this.db
      .prepare('INSERT INTO development VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(r.id, JSON.stringify(r))
    this.runs.set(r.id, r)
  }
  async submit(projectId: string, request: Submission): Promise<DevRun> {
    const { config: cfg, models } = settings(request)
    if (this.submitting.has(projectId)) throw new Error('此项目正在提交或启动运行')
    this.submitting.add(projectId)
    try {
      const prior = this.runs.get(request.id)
      if (prior && prior.projectId !== projectId) throw new Error('运行编号冲突')
      if (prior && prior.state !== 'draft') {
        const sameSettings = (Object.keys(cfg) as (keyof Settings)[]).every((k) => cfg[k] === prior[k])
        const sameModels = this.sameSelections(prior, models)
        if (request.start && sameSettings && sameModels) return prior
        throw new Error('已启动的需求或 Agent 模型不能覆盖，请新建需求')
      }
      const p = this.getProject(projectId)
      if (request.start) {
        if (this.hasActiveRun(projectId)) throw new Error('此项目已有运行，请先完成或取消')
        if (!p.ready || !p.rigId || p.runtime === 'terminal')
          throw new Error('请绑定已就绪的 AI Rig，Terminal 不能自主执行')
        let configurationSnapshot: RunConfigurationSnapshot | undefined
        if (this.configuration) {
          const workflowId = cfg.team === 'compact' ? 'compact-delivery' : 'fullstack-delivery'
          if (!this.configuration.read(p.path).initialized)
            this.configuration.ensureDefaults(p.path, runtimeId(p.runtime))
          configurationSnapshot = this.configuration.captureRun(p.path, workflowId)
          for (const role of roles(cfg.team)) {
            const agent = configurationSnapshot.agents.find((item) => item.definition.id === role)
            if (!agent) throw new Error(`工作流缺少当前团队 Agent：${role}`)
            if (agent.definition.runtime.id !== p.runtime)
              throw new Error(`Agent ${role} 的运行时与项目运行时不一致`)
          }
        }
        const bindings: Partial<Record<Role, AgentModelBinding>> = {}
        for (const role of roles(cfg.team)) {
          const configuredModel = configurationSnapshot?.agents.find((agent) => agent.definition.id === role)?.definition.model
          const selection: AgentModelSelection | undefined = models[role] ?? (configuredModel
            ? {
                providerId: configuredModel.providerId,
                model: configuredModel.modelId,
                ...(configuredModel.effort === undefined ? {} : { reasoningEffort: configuredModel.effort }),
              }
            : undefined)
          if (!selection) throw new Error(`请为 ${role} 选择供应商和模型后再开始`)
          const resolved = await this.resolveModel(role, selection)
          if (
            !resolved || resolved.providerId !== selection.providerId || resolved.model !== selection.model ||
            (resolved.reasoningEffort ?? undefined) !== selection.reasoningEffort ||
            !Number.isSafeInteger(resolved.providerRevision) || resolved.providerRevision < 1 ||
            !Number.isSafeInteger(resolved.credentialRevision) || resolved.credentialRevision < 1
          )
            throw new Error(`服务端返回的 Agent 模型绑定无效：${role}`)
          bindings[role] = { ...resolved }
        }
        const r: DevRun = {
          ...cfg,
          id: request.id,
          projectId,
          rigId: p.rigId,
          path: p.path,
          runtime: p.runtime,
          created: prior?.created || now(),
          updated: now(),
          state: 'running',
          phase: 'plan',
          steps: phaseSteps('plan', cfg.team, 0),
          round: 0,
          events: [],
          notes: [],
          message: '',
          bindings,
          configurationSnapshot,
          deadline: new Date(Date.now() + cfg.minutes * 60000).toISOString(),
        }
        this.save(r, '已受理并冻结本轮 Agent 模型，正在检查团队就绪状态')
        if (this.timer) void this.tick()
        return r
      }
      const r: DevRun = {
        ...cfg,
        id: request.id,
        projectId,
        rigId: p.rigId,
        path: p.path,
        runtime: p.runtime,
        created: prior?.created || now(),
        updated: now(),
        state: 'draft',
        phase: 'plan',
        steps: [],
        round: 0,
        events: [],
        notes: [],
        message: '',
        modelSelections: models,
      }
      this.save(r, '已保存草稿')
      return r
    } finally {
      this.submitting.delete(projectId)
    }
  }

  private sameSelections(run: DevRun, models: Partial<Record<Role, AgentModelSelection>>) {
    if (!run.bindings) return true
    return roles(run.team).every((role) => {
      const requested = models[role]
      const bound = run.bindings?.[role]
      return !requested || (bound?.providerId === requested.providerId && bound.model === requested.model &&
        bound.reasoningEffort === requested.reasoningEffort)
    })
  }
  action(projectId: string, id: string, action: Action, text?: string) {
    const r = this.runs.get(id)
    if (!r || r.projectId !== projectId) throw new Error('找不到运行记录')
    this.expire(r)
    if (!active(r)) throw new Error('此运行已结束或尚未启动')
    if (action === 'cancel') {
      r.state = 'cancelled'
      this.save(r, '已停止调度，已派发的任务仍可能继续执行')
    } else if (action === 'pause' && r.state === 'running') {
      r.state = 'paused'
      this.save(r, '暂停派发，时限仍继续计算')
    } else if (action === 'note') {
      if (typeof text !== 'string' || !text.trim() || text.length > 1500 || r.notes.length >= 12)
        throw new Error('每条补充为 1 至 1500 字，最多 12 条')
      if (r.phase === 'deliver' && current(r).some((s) => s.sentAt))
        throw new Error('交付单已派发，请将新增需求作为下一次开发提交')
      r.notes.push(text.trim())
      this.save(r, '补充已保存，将随下一次派单发送')
    } else if (action === 'approve' && r.state === 'approval') {
      r.state = 'running'
      this.save(r, `已批准${phaseName[r.phase]}阶段`)
    } else if (action === 'resume' && r.state === 'paused') {
      r.state = 'running'
      this.save(r, '继续调度并核对已派发任务')
    } else if (action === 'retry' && r.state === 'blocked') {
      if (this.pending.has(id)) throw new Error('正在核对回执，请稍后重试')
      r.addAt = undefined
      r.addRole = undefined
      for (const s of current(r)) {
        if (s.state === 'failed')
          r.steps.push({
            ...phaseSteps(s.phase, r.team, r.round).find((t) => t.role === s.role)!,
            slice: s.slice,
            mission: s.mission,
          })
        if (s.state === 'blocked') s.state = 'pending'
      }
      r.state = 'running'
      this.save(r, '重新核实就绪状态和回执')
    } else throw new Error('当前状态不支持此操作')
    if (r.state === 'running' && this.timer) void this.tick()
    return r
  }
  private expire(r: DevRun) {
    if (active(r) && r.deadline && Date.parse(r.deadline) <= Date.now()) {
      r.state = 'expired'
      this.save(r, '已达时限，停止后续派发。已提交的任务仍可能运行')
    }
  }
  private live(r: DevRun) {
    this.expire(r)
    return !this.closing && r.state === 'running'
  }
  async tick() {
    if (this.closing) return
    for (const r of this.runs.values()) {
      if (!this.live(r) || this.pending.has(r.id)) continue
      const job = this.advance(r)
        .catch((e) => {
          if (this.live(r)) {
            r.state = 'blocked'
            this.save(r, safeMessage(e))
          }
        })
        .finally(() => this.pending.delete(r.id))
      this.pending.set(r.id, job)
    }
    await Promise.all([...this.pending.values()])
  }
  private project(r: DevRun) {
    const p = this.getProject(r.projectId)
    if (
      !p.ready ||
      !p.rigId ||
      p.rigId !== r.rigId ||
      p.path !== r.path ||
      p.runtime !== r.runtime ||
      p.runtime === 'terminal'
    )
      throw new Error('项目绑定、工作目录或运行环境已变化，已停止派发')
    return p
  }
  private async scope(r: DevRun, s: Step) {
    if (s.slice) return
    const name = 'run-' + r.id.slice(0, 12).replaceAll('-', '')
    if (!r.mission) {
      const tree = await this.scopes.create(r.path, 'mission', name)
      r.mission = tree.missions.find((m) => m.name === name)?.id
      if (!r.mission) throw new Error('未确认本轮 Mission')
      this.save(r, `已创建 Mission ${r.mission}`)
    }
    if (!this.live(r)) return
    const slug = `${s.phase}-${s.role}-${s.round}`
    const tree = await this.scopes.create(r.path, 'slice', slug, r.mission)
    s.mission = r.mission
    s.slice = tree.slices.find(
      (t) => t.mission === r.mission && t.name.replace(/^\d+-/, '') === slug,
    )?.id
    if (!s.slice) throw new Error('未确认任务 Slice')
    this.save(r)
  }
  private receive(r: DevRun, s: Step, q: Receipt) {
    if (q.id !== s.id || q.destination !== s.session)
      throw new Error('回执任务或负责人不匹配，已停止派发')
    const before = s.state
    s.claimedAt = q.claimedAt
    s.result = q.result?.slice(0, 3000)
    s.evidence = q.evidence?.slice(0, 512)
    s.issue = undefined
    if (q.state === 'pending') {
      s.state = 'pending'
      if (s.sentAt && Date.now() - Date.parse(s.sentAt) >= 120000) {
        s.state = 'blocked'
        s.issue = '派发后超过两分钟未领取，请检查供应商配置、权限和 Seat 队列，再核对回执'
      }
    } else if (q.state === 'in-progress') s.state = 'working'
    else if (q.state === 'blocked') {
      s.state = 'blocked'
      s.issue = q.blocker || '原生队列已阻塞，请处理后重试'
    } else if (q.state === 'done') {
      s.endedAt = now()
      try {
        verify(r, s, q)
        s.state = 'passed'
      } catch (e) {
        s.state = 'failed'
        s.issue = safeMessage(e)
      }
    } else if (['denied', 'failed', 'canceled', 'cancelled', 'handed-off'].includes(q.state)) {
      s.state = 'failed'
      s.endedAt = now()
      s.issue = s.result || `任务状态 ${q.state}`
    } else throw new Error('无法识别原生任务状态，请核实')
    if (before !== s.state) {
      const label = {
        pending: '待领取',
        working: '已领取',
        passed: '已通过',
        failed: '未通过',
        blocked: '需处理',
      }[s.state]
      this.save(r, `${s.title} · ${label}${s.issue ? ' · ' + s.issue.slice(0, 300) : ''}`)
    }
  }
  private async dispatch(r: DevRun, s: Step, status: Readiness) {
    const agent = status.agents.find((a) => a.role === s.role)
    if (!agent || agent.status !== 'ready' || !agent.session)
      throw new Error(agent?.message || '找不到已就绪的 Agent')
    if (s.session && s.session !== agent.session) throw new Error('任务所属 Seat 已改变')
    await this.scope(r, s)
    if (!this.live(r)) return
    s.session = agent.session
    s.sentAt ??= now()
    s.state = 'sending'
    this.save(r, `派发 ${s.title} 给 ${s.session}`)
    const q = await this.team.submit(this.project(r), s, instructions(r, s), () => this.live(r))
    if (this.live(r)) this.receive(r, s, q)
  }
  private transition(r: DevRun, phase: Phase) {
    r.phase = phase
    r.steps.push(...phaseSteps(phase, r.team, r.round))
    if (r.mode === 'manual' || (r.mode === 'guided' && ['build', 'deliver'].includes(phase)))
      r.state = 'approval'
    this.save(r, `${r.state === 'approval' ? '等待批准' : '即将开始'} · ${phaseName[phase]}`)
  }
  private async advance(r: DevRun) {
    const p = this.project(r),
      steps = current(r)
    for (const s of steps.filter(inFlight)) {
      const receipt = await this.team.lookup(p, s)
      if (!this.live(r)) return
      if (receipt) this.receive(r, s, receipt)
      else if (s.state === 'sending') {
        // Same external id on every replay, including a crash between dispatch and receipt.
        s.state = 'waiting'
        this.save(r)
      } else throw new Error(`找不到已派单的回执 ${s.id}，请核实原生队列`)
    }
    const blocked = steps.find((s) => s.state === 'blocked')
    if (blocked) throw new Error(`${blocked.title} · ${blocked.issue}`)
    const failures = steps.filter((s) => s.state === 'failed')
    if (failures.length && !steps.some((s) => s.state === 'waiting' || inFlight(s))) {
      if (['build', 'integrate', 'check', 'repair'].includes(r.phase) && r.round < r.repairs) {
        r.round++
        this.transition(r, 'repair')
        return
      }
      throw new Error(`需要人工处理 · ${failures.map((s) => s.title + ' ' + s.issue).join('，')}`)
    }
    if (!steps.length) throw new Error('无法确认当前阶段任务')
    if (steps.every((s) => s.state === 'passed')) {
      if (r.phase === 'deliver') {
        const passed = new Set(
          r.steps
            .filter((s) => s.phase === 'check' && s.state === 'passed' && s.round === r.round)
            .map((s) => s.role),
        )
        if (!passed.has('qa') || !passed.has('reviewer'))
          throw new Error('本轮缺少测试或独立评审，不能交付')
        r.state = 'completed'
        r.report = report(r)
        this.save(r, '已完成 · 可查看交付报告')
        return
      }
      this.transition(r, nextPhase[r.phase])
      return
    }
    const slots = r.concurrency - steps.filter(inFlight).length
    const waiting = steps.filter((s) => s.state === 'waiting').slice(0, slots)
    if (!waiting.length) return
    const status = await this.team.inspect(p, r.team)
    if (!this.live(r)) return
    const missing = status.agents.filter((a) => a.status === 'missing').map((a) => a.role)
    if (!status.ok) {
      const problems = status.agents.filter((a) => a.status === 'attention' || a.status === 'offline')
      if (problems.length && problems.every((a) => a.starting)) {
        if (r.message !== '等待团队启动') this.save(r, '等待团队启动')
        return
      }
      throw new Error(status.message)
    }
    if (missing.length) {
      if (missing.includes('lead') || missing.some((role) => !roles(r.team).includes(role)))
        throw new Error('无法自动创建负责人或未知角色')
      if (r.addAt) {
        if (!r.addRole || missing.includes(r.addRole))
          throw new Error(`启动 ${r.addRole ?? '成员'} 后仍未看到就绪 Seat，请核对后手动重试`)
        r.addAt = undefined
        r.addRole = undefined
        this.save(r, '已确认上一成员，准备启动下一个缺失角色')
      }
      const role = roles(r.team).find((item) => missing.includes(item))
      if (!role || role === 'lead') throw new Error('无法确认下一个缺失的开发角色')
      const binding = r.bindings?.[role]
      if (!binding) throw new Error(`缺少 ${role} 的不可变模型绑定，请新建运行`)
      const attempt = (r.addAttempts?.[role] ?? 0) + 1
      r.addAttempts = { ...r.addAttempts, [role]: attempt }
      r.addAt = now()
      r.addRole = role
      this.save(r, `启动单个缺失角色 · ${role} · 第 ${attempt} 次`)
      await this.team.addMissing(p, {
        agentId: role,
        runtime: runtimeId(r.runtime),
        ...binding,
        attempt,
        generation: r.round,
      })
      if (this.live(r)) this.save(r, `${role} 启动命令已返回，等待下一次状态核实`)
      return
    }
    if (r.addAt) {
      r.addAt = undefined
      r.addRole = undefined
      this.save(r, '已确认新增成员，团队状态核实完成')
    }
    for (const step of waiting) {
      if (!this.live(r)) break
      if (status.agents.some((a) => a.role === step.role && a.status === 'busy')) {
        const message = `等待 ${step.role} 结束当前工作`
        if (r.message !== message) this.save(r, message)
        continue
      }
      await this.dispatch(r, step, status)
    }
  }
}
