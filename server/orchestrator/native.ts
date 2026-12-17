import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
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

const allowed = new Set([...roles('compact'), ...roles('fullstack')])
const runtimes = new Set(['codex', 'claude-code', 'pi'])
const sessionFor = (p: Project, role: Role) => `main-${role}@${p.rigName}`

function binding(p: Project, monitor: Monitor): Rig {
  if (!p.ready || !p.rigId || !isAbsolute(p.path)) throw new Error('请先初始化项目并绑定 Rig')
  if (monitor.state !== 'running') throw new Error('无法确认本机 OpenRig 服务正在运行')
  // Queue destinations use names, while grow uses IDs. Both must select the same rig.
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
  if (!p.rigId || !allowed.has(step.role) || step.session !== sessionFor(p, step.role))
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

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined)

function receipt(p: Project, step: Step, row: Record<string, unknown>, sent?: string): Receipt {
  if (
    row?.qitemId !== step.id ||
    row.sourceSession !== 'operator' ||
    row.destinationSession !== step.session ||
    row.createWarning ||
    row.persisted === false ||
    row.error ||
    typeof row.body !== 'string' ||
    (sent !== undefined && row.body !== sent) ||
    !Array.isArray(row.tags) ||
    !row.tags.includes(stepTag(p, step, row.body)) ||
    (step.mission && !row.tags.includes(`mission:${step.mission}`)) ||
    (step.slice && !row.tags.includes(`slice:${step.slice}`)) ||
    typeof row.state !== 'string' ||
    !row.state.trim()
  )
    throw new Error('OpenRig 队列回执与步骤不一致，请按原 ID 核对任务')
  return {
    id: step.id,
    destination: step.session!,
    state: row.state,
    claimedAt: text(row.claimedAt),
    result: text(row.resolution),
    closure: text(row.closureReason),
    evidence: text(row.evidenceRef),
    blocker: text(row.blockedOn),
  }
}

export class NativeTeam {
  constructor(
    private run: RunJson,
    private read: (force?: boolean) => Promise<Monitor>,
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
      const logical = `main.${role}`
      const session = sessionFor(p, role)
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

  async grow(p: Project, missing: Role[], canDispatch = () => true): Promise<void> {
    if (!missing.length) return
    if (missing.some((role) => role === 'lead' || !allowed.has(role)))
      throw new Error('只能自动添加 main 下的开发、测试和评审角色')
    const readiness = await this.check(p, ['lead', ...new Set(missing)])
    if (!readiness.ok) throw new Error(readiness.message)
    const members = readiness.agents.filter((a) => a.status === 'missing').map((a) => a.role)
    if (!members.length || !canDispatch()) return
    const result = await this.run(
      ['grow', p.rigId!, ...members, '--pod', 'main', '--runtime', p.runtime, '--cwd', p.path, '--json'],
      p.path,
      120000 * members.length + 10000,
    )
    if (
      result?.ok !== true ||
      result.rigId !== p.rigId ||
      result.pod !== 'main' ||
      !Array.isArray(result.nodes) ||
      !members.every((role) =>
        result.nodes.some(
          (node: { logicalId: string; status: string }) =>
            node.logicalId === `main.${role}` && node.status === 'launched',
        ),
      )
    )
      throw new Error('无法确认所有角色已启动，请重新检查团队状态')
  }

  async submit(p: Project, step: Step, body: string, canDispatch = () => true): Promise<Receipt> {
    const session = destination(p, step)
    const { ok, agents, message } = await this.check(p, [step.role])
    if (!ok) throw new Error(message)
    if (agents[0].status === 'busy') throw new Error('Agent 正在执行其他任务，请稍后重试')
    if (agents[0].session !== session) throw new Error(`未找到已启动的 main.${step.role}，请先核实团队`)
    const dir = await mkdtemp(join(tmpdir(), 'rigweb-'))
    try {
      const file = join(dir, 'body')
      await writeFile(file, body, { mode: 0o600, flag: 'wx' })
      if (!canDispatch()) throw new Error('已暂停派单')
      const row = await this.run(
        [
          'queue',
          'create',
          '--id',
          step.id,
          '--source',
          'operator',
          '--destination',
          session,
          '--body-file',
          file,
          '--summary',
          `自主开发 · ${step.phase} · ${step.role}`,
          '--tags',
          stepTag(p, step, body),
          ...(step.mission ? ['--mission', step.mission] : []),
          ...(step.slice ? ['--slice', step.slice] : []),
          '--full',
          '--json',
        ],
        p.path,
      ).catch(() => {
        throw new Error('未确认队列写入结果，请按原步骤 ID 核对')
      })
      return receipt(p, step, row, body)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  async lookup(p: Project, step: Step): Promise<Receipt | undefined> {
    destination(p, step)
    // A seat can stop after completing the task. Recovery only needs the persisted binding and row.
    let row
    try {
      row = await this.run(['queue', 'show', step.id, '--full', '--json'], p.path)
    } catch (error) {
      if (error instanceof Error && error.message === 'qitem_not_found') return undefined
      throw new Error('无法读取 OpenRig 队列回执，请保留原步骤 ID 重试查询')
    }
    return receipt(p, step, row)
  }
}
