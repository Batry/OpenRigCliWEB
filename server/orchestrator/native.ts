import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  roles,
  type AgentInfo,
  type Readiness,
  type Receipt,
  type Role,
  type Settings,
  type Step,
} from '../../shared/development.ts'
import type { Monitor, Project, Rig, RunJson } from '../../shared/types.ts'
import type {
  RuntimeSeatLaunchRequest,
  RuntimeSeatLaunchResult,
} from '../runtime-seat-launcher.ts'
import { seatIdentity } from '../seat-identity.ts'
import {
  createNativeQueueItem,
  readNativeQueueItem,
  verifiedNativeReceipt,
  type NativeQueueBinding,
} from './native-attempt.ts'

const allowed = new Set([...roles('compact'), ...roles('fullstack')])
const runtimes = new Set(['codex', 'claude-code', 'pi'])

function binding(p: Project, monitor: Monitor): Rig {
  if (!p.ready || !p.rigId || !isAbsolute(p.path)) throw new Error('请先初始化项目并绑定 Rig')
  if (monitor.state !== 'running') throw new Error('无法确认本机 OpenRig 服务正在运行')
  // Queue destinations use names, while seat launches use IDs. Both must select the same rig.
  const matches = monitor.rigs.filter((r) => r.id === p.rigId || r.name === p.rigName)
  const rig = matches[0]
  if (
    matches.length !== 1 ||
    rig.id !== p.rigId ||
    rig.name !== p.rigName ||
    rig.id.startsWith('-') ||
    !/^[\w.-]+$/.test(rig.name)
  )
    throw new Error('无法核实绑定的 Rig ID 和名称')
  if (rig.status !== 'running') throw new Error('绑定的 Rig 未运行，请先启动')
  if (rig.cwd !== undefined && rig.cwd !== p.path) throw new Error('Rig 工作目录与项目不一致')
  return rig
}

function destination(p: Project, step: Step) {
  if (!/^qitem-[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}$/.test(step.id))
    throw new Error('步骤需要固定的 qitem-UUID 标识')
  if (
    !p.rigId ||
    !allowed.has(step.role) ||
    step.session !== seatIdentity(step.role, p.rigName).session
  )
    throw new Error('步骤未绑定到项目 main 角色的会话')
  for (const scope of [step.mission, step.slice]) {
    if (scope !== undefined && (!scope || /^-|[\s,\x00-\x1f]/.test(scope)))
      throw new Error('步骤的 Mission 或 Slice 标识无效')
  }
  return step.session
}

// Recompute from the full stored body on reload. No in-memory send history or second copy of the brief.
function stepTag(p: Project, s: Step, body: string) {
  const identity = [p.id, p.rigId, p.path, s.id, s.session, s.role, s.phase, s.round, s.mission, s.slice]
  const digest = createHash('sha256').update(JSON.stringify(identity)).update(body).digest('hex')
  return `rigweb-step:${s.id}:${digest}`
}

function receipt(p: Project, step: Step, row: Record<string, unknown>, sent?: string): Receipt {
  const body = sent ?? (typeof row?.body === 'string' ? row.body : '')
  const binding: NativeQueueBinding = {
    qitemId: step.id,
    destinationSession: step.session!,
    body,
    summary: `自主开发 · ${step.phase} · ${step.role}`,
    tag: stepTag(p, step, body),
    ...(step.mission ? { mission: step.mission } : {}),
    ...(step.slice ? { slice: step.slice } : {}),
  }
  return verifiedNativeReceipt(row, binding, sent)
}

export class NativeTeam {
  constructor(
    private run: RunJson,
    private read: (force?: boolean) => Promise<Monitor>,
    private launcher: {
      launch(request: RuntimeSeatLaunchRequest): Promise<RuntimeSeatLaunchResult>
      expectedRuntimeVersion(runtime: RuntimeSeatLaunchRequest['runtime']): string
    },
  ) {}

  async inspect(p: Project, team: Settings['team']): Promise<Readiness> {
    const required = roles(team)
    try {
      return await this.check(p, required)
    } catch (e) {
      const message = e instanceof Error ? e.message : '无法核实项目绑定'
      return {
        ok: false,
        message,
        agents: required.map((role) => ({ role, status: 'offline', message })),
      }
    }
  }

  private async check(p: Project, required: Role[]): Promise<Readiness> {
    const monitor = await this.read(true).catch(() => {
      throw new Error('无法读取本机 OpenRig 状态')
    })
    const rig = binding(p, monitor)
    const inspectRole = async (role: Role): Promise<AgentInfo> => {
      const { nodeId: logical, session } = seatIdentity(role, p.rigName)
      const matches = rig.seats.filter((s) => s.name === logical || s.session === session)
      const seat = matches[0]
      const runtime = seat ? seat.runtime : p.runtime
      const info = (status: AgentInfo['status'], message: string): AgentInfo => ({
        role,
        status,
        message,
        runtime,
        session: seat?.session,
      })
      if (!seat && role === 'lead') return info('offline', '缺少 main.lead，请先启动负责人')
      if (seat && (matches.length !== 1 || seat.name !== logical || seat.session !== session))
        return info('attention', '无法核实 main 角色与会话的对应关系')
      if (seat && seat.cwd !== p.path) return info('attention', 'Seat 工作目录与项目不一致或未知')
      if (seat && seat.status !== 'running' && seat.status !== 'launched')
        return info('offline', 'Seat 未运行，请先启动或恢复会话')
      if (p.runtime === 'terminal' || runtime === 'terminal')
        return info('attention', 'Terminal 无法自主开发，请使用 Codex、Claude Code 或 Pi')
      if (!runtime || !runtimes.has(runtime)) return info('attention', '无法确认受支持的 AI 运行环境')
      if (!seat) return info('missing', `缺少 ${logical}，开始后自动添加`)
      // CC Switch and other custom providers can work without a Codex account session.
      const status = await this.run(['seat', 'status', session, '--json'], p.path).catch(() => undefined)
      if (!status) return info('offline', '无法读取 Seat 状态，请检查 OpenRig 连接')
      if (
        status.rig_id !== p.rigId ||
        status.rig_name !== p.rigName ||
        status.logical_id !== logical ||
        status.current_occupant !== session ||
        status.runtime !== runtime ||
        (status.pod_namespace !== undefined && status.pod_namespace !== 'main')
      )
        return info('attention', 'Seat 身份或运行环境已改变，请重新核对绑定')
      if (status.launch_cwd !== p.path) return info('attention', 'Seat 启动目录与项目不一致或未知')
      if (status.session_status !== 'running') return info('offline', 'Seat 会话未在运行')
      // A shell or an authentication prompt can have a running session record.
      if (status.startup_status === 'pending')
        return { ...info('attention', 'Seat 正在启动，请稍后重试'), starting: true }
      if (status.startup_status !== 'ready')
        return info('attention', 'Seat 启动未就绪，请检查供应商配置与终端提示')
      if (
        status.lifecycle_state !== 'running' ||
        status.agent_liveness ||
        status.runtimeSwitch?.attention ||
        (status.occupant_lifecycle !== undefined && status.occupant_lifecycle !== 'active')
      )
        return info('attention', 'Seat 生命周期异常，请检查终端中的代理进程')
      if (status.conversation_unverified) return info('attention', 'Codex 恢复的会话尚未确认')
      const activity = status.activityState
      if (activity?.usageLimit) return info('attention', '代理已达到用量上限')
      if (activity?.needsInput?.count > 0 || activity?.display === 'needs-input')
        return info('attention', '代理正在等待人工输入，请在终端处理')
      if (
        activity?.display === 'working' ||
        activity?.activity === 'working' ||
        monitor.tasks.some(
          (t) => t.rigId === rig.id && t.owner === session && t.status === 'in-progress',
        )
      )
        return info('busy', '代理正在处理任务')
      return info('ready', '代理已就绪')
    }
    const agents = await Promise.all(required.map(inspectRole))
    const issue = agents.find((a) => a.status === 'offline' || a.status === 'attention')
    const missing = agents.filter((a) => a.status === 'missing')
    if (issue) return { ok: false, message: `main.${issue.role}：${issue.message}`, agents }
    const message = missing.length
      ? `启动时将自动添加 ${missing.map((a) => a.role).join('、')}`
      : '团队已就绪'
    return { ok: true, message, agents }
  }

  async addMissing(
    p: Project,
    input: Pick<
      RuntimeSeatLaunchRequest,
      | 'agentId'
      | 'openRigAgentId'
      | 'runtime'
      | 'profile'
      | 'providerId'
      | 'providerRevision'
      | 'credentialRevision'
      | 'model'
      | 'reasoningEffort'
      | 'attempt'
      | 'generation'
    >,
  ): Promise<void> {
    const { agentId } = input
    if (agentId === 'lead' || !allowed.has(agentId as Role))
      throw new Error('只能自动添加 main 下的开发、测试和评审角色')
    const role = agentId as Role
    const readiness = await this.check(p, ['lead', role])
    if (!readiness.ok) throw new Error(readiness.message)
    if (readiness.agents.find((agent) => agent.role === role)?.status !== 'missing')
      throw new Error(`main.${role} 已存在，拒绝替换现有 Seat`)
    if (p.runtime === 'terminal' || input.runtime !== p.runtime)
      throw new Error('项目运行时已变化，拒绝启动 Seat')
    const identity = seatIdentity(role, p.rigName)
    const result = await this.launcher.launch({
      rigId: p.rigId!,
      rigName: p.rigName,
      agentId: role,
      ...(input.openRigAgentId === undefined ? {} : { openRigAgentId: input.openRigAgentId }),
      runtime: input.runtime,
      cwd: p.path,
      ...(input.profile === undefined ? {} : { profile: input.profile }),
      providerId: input.providerId,
      providerRevision: input.providerRevision,
      credentialRevision: input.credentialRevision,
      model: input.model,
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      attempt: input.attempt,
      generation: input.generation,
      expectedRuntimeVersion: this.launcher.expectedRuntimeVersion(input.runtime),
    })
    if (
      !result ||
      result.nodeId !== identity.nodeId ||
      result.seat !== identity.seat ||
      result.session !== identity.session
    )
      throw new Error('运行时启动回执与目标角色不匹配')
  }

  async submit(p: Project, step: Step, body: string, canDispatch = () => true): Promise<Receipt> {
    const session = destination(p, step)
    const { ok, agents, message } = await this.check(p, [step.role])
    if (!ok) throw new Error(message)
    if (agents[0].status === 'busy') throw new Error('Agent 正在执行其他任务，请稍后重试')
    if (agents[0].session !== session) throw new Error(`未找到已启动的 main.${step.role}，请先核实团队`)
    const row = await createNativeQueueItem(
      this.run,
      {
        qitemId: step.id,
        destinationSession: session,
        body,
        summary: `自主开发 · ${step.phase} · ${step.role}`,
        tag: stepTag(p, step, body),
        ...(step.mission ? { mission: step.mission } : {}),
        ...(step.slice ? { slice: step.slice } : {}),
      },
      p.path,
      canDispatch,
    )
    return receipt(p, step, row, body)
  }

  async lookup(p: Project, step: Step): Promise<Receipt | undefined> {
    destination(p, step)
    // A seat can stop after completing the task. Recovery only needs the persisted binding and row.
    const row = await readNativeQueueItem(this.run, step.id, p.path)
    return row === undefined ? undefined : receipt(p, step, row)
  }
}
