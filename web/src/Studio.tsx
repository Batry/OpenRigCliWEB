import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Download,
  Activity,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Clock3,
  Code2,
  Database,
  FileCheck2,
  FolderOpen,
  GitBranch,
  History,
  Info,
  ListChecks,
  LoaderCircle,
  MessageSquareText,
  Monitor,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Settings2,
  ShieldCheck,
  Square,
  SquareTerminal,
  Users,
} from 'lucide-react'
import {
  roles,
  type Action,
  type AgentDetail,
  type AgentInfo,
  type DevRun,
  type Phase,
  type Readiness,
  type Role,
  type RunState,
  type Settings,
  type Step,
  type StepState,
  type StudioData,
} from '../../shared/development.ts'
import type { Dashboard, Project } from '../../shared/types.ts'
import { api, Dialog, ErrorBox, time } from './views.tsx'
import { ConfigurationWorkspace } from './configuration.tsx'
import './studio.css'

const defaults: Settings = {
  brief: '',
  criteria: '',
  team: 'fullstack',
  mode: 'guided',
  concurrency: 2,
  minutes: 60,
  repairs: 1,
}
const teams = { compact: '精简团队', fullstack: '全栈团队' }
const modes = {
  manual: ['手动审批', '每个阶段都需确认'],
  guided: ['引导模式', '规划后、交付前确认'],
  auto: ['全自动', '无需逐阶段确认'],
} as const
const members = {
  lead: ['负责人', GitBranch, 'purple'],
  frontend: ['前端开发', Monitor, 'sky'],
  backend: ['后端开发', Database, 'sky'],
  builder: ['开发工程师', Code2, 'sky'],
  qa: ['测试工程师', ListChecks, 'mint'],
  reviewer: ['代码审查', ShieldCheck, 'orange'],
} as const
const phases: Record<Phase, string> = {
  plan: '规划',
  build: '开发',
  integrate: '集成',
  check: '验收',
  repair: '修复',
  deliver: '交付',
}
type Status = RunState | StepState | AgentInfo['status']
const statusText: Record<Status, [string, string]> = {
  draft: ['草稿', ''],
  running: ['运行中', 'blue'],
  approval: ['待审批', 'amber'],
  paused: ['已暂停', 'amber'],
  blocked: ['已阻塞', 'red'],
  expired: ['已超时', 'amber'],
  cancelled: ['已取消', ''],
  completed: ['已完成', 'green'],
  waiting: ['等待派发', ''],
  sending: ['派发中', 'blue'],
  pending: ['待领取', 'amber'],
  working: ['执行中', 'blue'],
  passed: ['已通过', 'green'],
  failed: ['未通过', 'red'],
  ready: ['就绪', 'green'],
  missing: ['待添加', 'amber'],
  attention: ['需处理', 'amber'],
  busy: ['忙碌', 'blue'],
  offline: ['离线', ''],
}
const controls = {
  running: { action: 'pause', label: '暂停', Icon: Pause },
  paused: { action: 'resume', label: '继续运行', Icon: Play },
  approval: { action: 'approve', label: '批准并继续', Icon: Check },
  blocked: { action: 'retry', label: '重试', Icon: RotateCcw },
} as const
function isActive(run: DevRun): run is DevRun & { state: keyof typeof controls } {
  return run.state in controls
}
function StatusBadge({ state }: { state: Status }) {
  const [label, color] = statusText[state]
  return (
    <span className={'badge ' + color}>
      <i />
      {label}
    </span>
  )
}
function stamp(value: string) {
  return new Date(value).toLocaleDateString('zh-CN') + ' ' + time(value)
}

// Schedule the next read only after the previous one settles. Discard reads from old teams or before a write.
function useLive<T>(url: string, receive: (value: T) => void, writing = false) {
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    if (writing) return
    let closed = false
    let timer: number
    setLoading(true)
    async function read() {
      try {
        const next = await api<T>(url)
        if (closed) return
        receive(next)
        setLoaded(url)
        setError('')
      } catch (e) {
        if (!closed) setError((e as Error).message)
      } finally {
        if (!closed) {
          setLoading(false)
          timer = window.setTimeout(read, 5000)
        }
      }
    }
    void read()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [url, receive, revision, writing])
  return { error, loading, current: loaded === url && !error, refresh: () => setRevision((n) => n + 1) }
}

export function Studio({ d, projectId }: { d: Dashboard; projectId?: string }) {
  const project = projectId ? d.projects.find((p) => p.id === projectId) : d.projects[0]
  if (!d.projects.length)
    return (
      <section className="studio panel empty-line">
        <FolderOpen />
        请先新建或登记一个项目，选择可用的 AI 运行环境。
        <button
          onClick={() => {
            location.hash = 'projects'
          }}
        >
          前往项目管理
          <ChevronRight />
        </button>
      </section>
    )
  if (!project)
    return (
      <section className="studio panel task-body">
        <ErrorBox message="找不到此项目，请重新选择。" />
        <ProjectPicker projects={d.projects} />
      </section>
    )
  return <Workspace key={project.id} d={d} project={project} />
}

function ProjectPicker({ projects, project }: { projects: Project[]; project?: Project }) {
  return (
    <div className="st-picker">
      <span className="tile purple">
        <FolderOpen />
      </span>
      <div className="grow">
        <label>
          <select
            aria-label="选择项目"
            value={project?.id ?? ''}
            onChange={(e) => {
              location.hash = 'studio/' + e.target.value
            }}
          >
            {!project && (
              <option value="" disabled>
                选择项目
              </option>
            )}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <ChevronDown />
        </label>
        {project && <small className="mono">{project.path}</small>}
      </div>
      {project && (
        <span className="st-runtime">
          <SquareTerminal />
          {project.runtime}
        </span>
      )}
    </div>
  )
}

type Operation = Action | 'save' | 'start'
function Workspace({ d, project }: { d: Dashboard; project: Project }) {
  const base = `projects/${project.id}/studio`
  const [data, setData] = useState<StudioData>()
  const [selected, setSelected] = useState<string>()
  const [edits, setEdits] = useState<Record<string, Settings>>({})
  const [history, setHistory] = useState(false)
  const [configurationOpen, setConfigurationOpen] = useState(false)
  const [agent, setAgent] = useState<Role>()
  const [pending, setPending] = useState<Operation>()
  const [failure, setFailure] = useState<Commands['failure']>()
  const newId = useRef('')
  const runs = data?.runs ?? []
  const run = runs.find((r) => r.id === selected)
  const active = runs.find(isActive)
  const editing = !run || run.state === 'draft'
  const config = editing ? (edits[selected ?? ''] ?? run ?? defaults) : run
  const receive = useCallback((next: StudioData) => {
    setData(next)
    setSelected((id) => id ?? next.runs.find(isActive)?.id ?? next.runs[0]?.id ?? '')
  }, [])
  const live = useLive(`${base}?team=${config.team}`, receive, !!pending)
  const readiness = live.current ? data?.readiness : undefined
  const canStart = readiness?.ok && project.runtime !== 'terminal' && !active && !!config.brief.trim()
  function edit(patch: Partial<Settings>) {
    setEdits({ ...edits, [selected ?? '']: { ...config, ...patch } })
  }

  function select(id: string) {
    setHistory(false)
    setFailure(undefined)
    setSelected(id)
    window.scrollTo(0, 0)
  }
  async function post(operation: Operation, text?: string) {
    if (pending || !data) return false
    setFailure(undefined)
    setPending(operation)
    try {
      let updated: DevRun
      if (operation === 'save' || operation === 'start') {
        const { brief, criteria, team, mode, concurrency, minutes, repairs } = config
        const id = selected || (newId.current ||= crypto.randomUUID())
        updated = await api<DevRun>(base, d.csrf, {
          id,
          brief,
          criteria,
          team,
          mode,
          concurrency,
          minutes,
          repairs,
          start: operation === 'start',
        })
        const next = { ...edits }
        delete next[selected ?? '']
        setEdits(next)
        newId.current = ''
      } else {
        updated = await api<DevRun>(`${base}/${selected}/action`, d.csrf, { action: operation, text })
      }
      setData({ ...data, runs: [updated, ...runs.filter((r) => r.id !== updated.id)] })
      setSelected(updated.id)
      if (operation === 'start') window.scrollTo(0, 0)
      return true
    } catch (e) {
      setFailure({ operation, message: (e as Error).message })
      return false
    } finally {
      setPending(undefined)
    }
  }

  return (
    <div className="studio">
      <section className="panel st-toolbar">
        <ProjectPicker projects={d.projects} project={project} />
        <div className="row wrap">
          {!configurationOpen && (runs.length > 0 || selected) && (
            <>
            <button disabled={!runs.length || !!pending} onClick={() => setHistory(true)}>
              <History />
              开发历史<span className="count">{runs.length}</span>
            </button>
            {selected && (
              <button disabled={!!pending} onClick={() => select('')}>
                <Plus />
                {edits[''] ? '继续编辑' : '新建任务'}
              </button>
            )}
            </>
          )}
          <button
            disabled={!!pending}
            aria-pressed={configurationOpen}
            onClick={() => {
              setConfigurationOpen((open) => !open)
              setHistory(false)
              setAgent(undefined)
            }}
          >
            {configurationOpen ? <ChevronRight /> : <Settings2 />}
            {configurationOpen ? '返回开发' : '配置 Agent 与工作流'}
          </button>
        </div>
      </section>
      {configurationOpen ? (
        <ConfigurationWorkspace
          projectId={project.id}
          projectPath={project.path}
          csrf={d.csrf}
        />
      ) : (
        <>
      {live.error && (
        <div className="row wrap">
          <div className="grow">
            <ErrorBox message={(data ? '刷新失败，当前显示上次的数据。' : '') + live.error} />
          </div>
          <button
            onClick={() => {
              location.hash = 'projects/' + project.id
            }}
          >
            查看项目
          </button>
          <button onClick={live.refresh} disabled={live.loading}>
            重新加载
          </button>
        </div>
      )}
      {active && active !== run && (
        <div className="banner">
          <Activity />
          <div className="grow">此项目有尚未结束的任务，可以先保存草稿。</div>
          <button onClick={() => select(active.id)} disabled={!!pending}>
            查看任务
            <ChevronRight />
          </button>
        </div>
      )}
      {!data ? (
        !live.error && (
          <div className="panel empty-line">
            <LoaderCircle className="spin" />
            正在读取开发记录…
          </div>
        )
      ) : selected && !run ? (
        <ErrorBox message="这条记录已不可用，请从开发历史中重新选择。" />
      ) : (
        <div className="st-layout">
          {editing ? (
            <Editor
              key={selected}
              config={config}
              saved={run?.updated}
              dirty={!!edits[selected ?? '']}
              change={edit}
              canStart={!!canStart}
              pending={pending}
              failure={failure}
              post={post}
            />
          ) : (
            <RunView key={run.id} run={run} pending={pending} failure={failure} post={post} />
          )}
          <div className="st-stack">
            <Team
              project={project}
              codexDirectory={d.codexDirectory}
              team={config.team}
              readiness={readiness}
              open={setAgent}
              change={editing ? (team) => edit({ team }) : undefined}
              pending={!!pending}
              refresh={live.refresh}
              loading={live.loading}
            />
            {!editing && <Timeline run={run} />}
          </div>
        </div>
      )}
      {history && (
        <Dialog title="开发历史" close={() => setHistory(false)}>
          {runs.map((r) => (
            <button
              key={r.id}
              className="list-row"
              aria-current={r.id === selected}
              onClick={() => select(r.id)}
            >
              <StatusBadge state={r.state} />
              <span className="grow">
                <b className="st-ellipsis">{r.brief || '未命名草稿'}</b>
                <small>
                  {stamp(r.updated)} · {teams[r.team]}
                  {edits[r.id] && ' · 未保存'}
                </small>
              </span>
              {r.id === selected ? <Check /> : <ChevronRight />}
            </button>
          ))}
        </Dialog>
      )}
      {agent && <AgentDialog base={base} role={agent} close={() => setAgent(undefined)} />}
        </>
      )}
    </div>
  )
}

const dispatchLimit = '暂停或取消仅停止后续派发，已派发的任务可能继续运行并计费。暂停期间仍计时。'
type Commands = {
  pending?: Operation
  failure?: { operation: Operation; message: string }
  post: (operation: Operation, text?: string) => Promise<boolean>
}
function Editor({
  config,
  saved,
  dirty,
  change,
  canStart,
  pending,
  failure,
  post,
}: Commands & {
  config: Settings
  saved?: string
  dirty: boolean
  change: (patch: Partial<Settings>) => void
  canStart: boolean
}) {
  const form = useRef<HTMLFormElement>(null)
  function submit(action: 'save' | 'start') {
    if (form.current?.reportValidity()) void post(action)
  }
  return (
    <form ref={form} className="panel st-editor" onSubmit={(e) => e.preventDefault()}>
      <div className="panel-head">
        <h2>
          <ClipboardList />
          开发需求
        </h2>
        <span className="st-caption" role="status">
          {dirty ? '尚未保存' : saved && `草稿已保存 · ${time(saved)}`}
        </span>
      </div>
      <fieldset disabled={!!pending}>
        <label>
          需求描述
          <textarea
            maxLength={8000}
            rows={3}
            value={config.brief}
            placeholder="描述希望实现的功能、使用场景和需要遵守的限制…"
            onChange={(e) => change({ brief: e.target.value })}
          />
        </label>
        <label>
          验收标准
          <textarea
            maxLength={3000}
            rows={2}
            value={config.criteria}
            placeholder="可选，每行一条可验证的结果。例如，输入无效时显示具体的错误提示。"
            onChange={(e) => change({ criteria: e.target.value })}
          />
        </label>
        <div role="radiogroup" aria-label="审批方式">
          <b className="st-label">审批方式</b>
          <div className="st-options">
            {(['manual', 'guided', 'auto'] as const).map((mode) => (
              <label key={mode}>
                <span>
                  <input
                    type="radio"
                    name="mode"
                    value={mode}
                    checked={config.mode === mode}
                    onChange={() => change({ mode })}
                  />
                  {modes[mode][0]}
                </span>
                <small>{modes[mode][1]}</small>
              </label>
            ))}
          </div>
        </div>
        <div>
          <div className="st-limits">
            {(
              [
                ['concurrency', '并发上限', 1, 5],
                ['minutes', '时限（分钟）', 10, 480],
                ['repairs', '修复轮数', 0, 3],
              ] as const
            ).map(([key, label, min, max]) => (
              <label key={key}>
                <span>
                  {label}{' '}
                  <span aria-hidden="true" className="st-caption">
                    {min}–{max}
                  </span>
                </span>
                <input
                  type="number"
                  name={key}
                  min={min}
                  max={max}
                  required
                  value={Number.isNaN(config[key]) ? '' : config[key]}
                  onChange={(e) => change({ [key]: e.target.valueAsNumber })}
                />
              </label>
            ))}
          </div>
          <small>并发上限控制同时派发的任务数，不改变团队席位数。</small>
        </div>
      </fieldset>
      <div className="st-submit">
        <ErrorBox message={failure?.message} />
        <p className="st-notice">
          <Info />
          <span>启动后 AI 可修改文件，可能产生费用。{dispatchLimit}</span>
        </p>
        <div className="actions">
          <button type="button" disabled={!!pending} onClick={() => submit('save')}>
            {pending === 'save' ? <LoaderCircle className="spin" /> : <Save />}保存草稿
          </button>
          <button
            type="button"
            className="primary"
            disabled={!canStart || !!pending}
            onClick={() => submit('start')}
          >
            {pending === 'start' ? <LoaderCircle className="spin" /> : <Play />}开始开发
          </button>
        </div>
      </div>
    </form>
  )
}

function Team({
  codexDirectory,
  project,
  team,
  readiness,
  open,
  change,
  refresh,
  pending,
  loading,
}: {
  project: Project
  codexDirectory?: string
  team: Settings['team']
  readiness?: Readiness
  open: (role: Role) => void
  change?: (team: Settings['team']) => void
  refresh: () => void
  pending: boolean
  loading: boolean
}) {
  const terminal = project.runtime === 'terminal'
  const ready = readiness?.ok && !terminal
  const heading = terminal
    ? '本地终端不支持 AI 开发'
    : !readiness
      ? '等待检查结果'
      : ready
        ? '环境检查通过'
        : '环境尚未就绪'
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>
          <Users />
          {change ? '开发团队' : teams[team]}
          <span className="count">{roles(team).length}</span>
        </h2>
        <button className="link" disabled={pending || loading} onClick={refresh}>
          <RefreshCw className={loading ? 'spin' : ''} />
          重新检查
        </button>
      </div>
      <div className="st-check">
        {change && (
          <div className="segmented" role="group" aria-label="选择团队">
            {(['compact', 'fullstack'] as const).map((key) => (
              <button
                key={key}
                aria-pressed={team === key}
                className={team === key ? 'selected' : ''}
                disabled={pending}
                onClick={() => change(key)}
              >
                {teams[key]}
              </button>
            ))}
          </div>
        )}
        <div className={'st-readiness ' + (ready ? 'green' : readiness || terminal ? 'amber' : '')}>
          {ready ? <CheckCircle2 /> : <CircleAlert />}
          <div className="grow">
            <b>{heading}</b>
            {terminal ? (
              <p>可以保存草稿。要开始开发，请选择使用 Codex、Claude Code 或 Pi 的项目。</p>
            ) : (
              readiness?.message && <p>{readiness.message}</p>
            )}
            {project.runtime === 'codex' && readiness && !ready && (
              <details>
                <summary>Codex 配置提示</summary>
                <p>模型与供应商由 Codex 自身配置或已登录账号管理，Web 不复制密钥。</p>
                <code className="st-login">{codexDirectory}</code>
                <p>配置生效后检查对应的终端提示，再点「重新检查」。</p>
                {readiness.agents
                  .filter((a) => a.status === 'attention' && a.session)
                  .map((a) => (
                    <code key={a.role} className="st-login">
                      tmux attach -t {a.session}
                    </code>
                  ))}
              </details>
            )}
            {(terminal || (readiness && !ready)) && (
              <a href={terminal ? '#projects' : `#projects/${project.id}`}>
                {terminal ? '前往项目管理' : '检查项目与 Rig'}
                <ChevronRight />
              </a>
            )}
          </div>
        </div>
      </div>
      {roles(team).map((role) => {
        const [name, Icon, color] = members[role]
        const info = terminal ? undefined : readiness?.agents.find((a) => a.role === role)
        const available = info?.session && info.status !== 'missing'
        return (
          <button
            className="list-row st-member"
            key={role}
            onClick={() => open(role)}
            disabled={!available}
            aria-haspopup="dialog"
            title={available ? `查看${name}的终端、变更和用量` : undefined}
          >
            <span className={'tile ' + color}>
              <Icon />
            </span>
            <span className="grow">
              <b>{name}</b>
              <small>
                {role}
                {info?.runtime && ` · ${info.runtime}`}
              </small>
              {info?.message && info.status !== 'ready' && info.message !== readiness?.message && (
                <small>{info.message}</small>
              )}
            </span>
            {info && <StatusBadge state={info.status} />}
            {available && <ChevronRight />}
          </button>
        )
      })}
    </section>
  )
}

function RunView({ run, pending, failure, post }: Commands & { run: DevRun }) {
  const [note, setNote] = useState('')
  const [confirm, setConfirm] = useState(false)
  const control = isActive(run) ? controls[run.state] : undefined
  const sentDelivery =
    run.phase === 'deliver' && run.steps.some((s) => s.phase === 'deliver' && s.sentAt)
  const assigned = roles(run.team).filter((role) => run.assignment?.[role])
  const passed = run.steps.filter((step) => step.state === 'passed').length
  const working = run.steps.filter((step) => step.state === 'working').length
  return (
    <div className="st-stack">
      <section className="panel">
        <div className="panel-head">
          <h2>
            <Activity />
            {phases[run.phase]}
            <StatusBadge state={run.state} />
          </h2>
          <span className="st-caption">更新于 {stamp(run.updated)}</span>
        </div>
        <div className="st-summary">
          <p className="pre st-result">{run.brief}</p>
          <div className="row wrap st-meta">
            <span>{modes[run.mode][0]}</span>
            <span>并发 {run.concurrency}</span>
            <span>时限 {run.minutes} 分钟</span>
            <span>
              修复 {run.round} / {run.repairs} 轮
            </span>
            {run.deadline && control && <span>截止于 {stamp(run.deadline)}</span>}
          </div>
          <details>
            <summary>验收标准与运行信息</summary>
            <p className="pre">{run.criteria || '未填写验收标准'}</p>
            <small className="mono">
              {run.runtime} · {run.path}
            </small>
            <small>创建于 {stamp(run.created)}</small>
            {run.mission && <small>Mission · {run.mission}</small>}
          </details>
          {assigned.length > 0 && (
            <details open={run.state === 'approval' && run.phase === 'build'}>
              <summary>开发分工</summary>
              {assigned.map((role) => (
                <p className="pre st-result" key={role}>
                  <b>{members[role][0]}</b> · {run.assignment?.[role]}
                </p>
              ))}
            </details>
          )}
          {run.message && (
            <p role="status" className={'pre note' + (run.state === 'blocked' ? ' red' : '')}>
              {run.message}
            </p>
          )}
          {control && (
            <>
              <small className="st-notice">
                <Info />
                {dispatchLimit}
              </small>
              <div className="actions wrap">
                <button className="st-cancel" disabled={!!pending} onClick={() => setConfirm(true)}>
                  取消任务
                </button>
                <button
                  className={control.action === 'pause' ? '' : 'primary'}
                  disabled={!!pending}
                  onClick={() => void post(control.action)}
                >
                  {pending === control.action ? <LoaderCircle className="spin" /> : <control.Icon />}
                  {control.label}
                </button>
              </div>
            </>
          )}
          {failure?.operation !== 'note' && <ErrorBox message={failure?.message} />}
        </div>
      </section>
      {run.report && (
        <section className="panel">
          <div className="panel-head">
            <h2>
              <FileCheck2 />
              开发报告
            </h2>
            <button
              onClick={() => {
                const href = URL.createObjectURL(
                  new Blob([run.report!], { type: 'text/markdown;charset=utf-8' }),
                )
                const a = document.createElement('a')
                a.href = href
                a.download = `OpenRig-${run.id}.md`
                a.click()
                setTimeout(() => URL.revokeObjectURL(href), 1000)
              }}
            >
              <Download />
              下载报告
            </button>
          </div>
          <div className="st-report pre">{run.report}</div>
        </section>
      )}
      <section className="panel">
        <div className="panel-head">
          <h2>
            <ListChecks />
            执行步骤
          </h2>
          <span className="st-caption">
            {working > 0 && `${working} 项执行中 · `}已通过 {passed} / {run.steps.length}
          </span>
        </div>
        {!run.steps.length && <div className="empty-line">暂无执行步骤</div>}
        {run.steps.map((step) => (
          <StepRow key={step.id} step={step} />
        ))}
      </section>
      {(control || run.notes.length > 0) && (
        <section className="panel">
          <div className="panel-head">
            <h2>
              <MessageSquareText />
              任务备注<span className="count">{run.notes.length}</span>
            </h2>
          </div>
          <div className="st-summary">
            {run.notes.map((text, i) => (
              <p key={i} className="note pre">
                {text}
              </p>
            ))}
            {control &&
              (sentDelivery ? (
                <small>交付任务已派发，请将补充需求留给下一次开发。</small>
              ) : run.notes.length >= 12 ? (
                <small>已达到 12 条备注上限。</small>
              ) : (
                <>
                  <textarea
                    rows={2}
                    maxLength={1500}
                    aria-label="任务备注"
                    placeholder="补充要求将随下一次派发发送，每条最多 1500 字。"
                    value={note}
                    disabled={!!pending}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  {failure?.operation === 'note' && <ErrorBox message={failure.message} />}
                  <button
                    className="end"
                    disabled={!note.trim() || !!pending}
                    onClick={async () => {
                      if (await post('note', note.trim())) setNote('')
                    }}
                  >
                    添加备注
                  </button>
                </>
              ))}
          </div>
        </section>
      )}
      {confirm && control && (
        <Dialog title="取消任务？" close={() => setConfirm(false)}>
          <div className="task-body">
            <p className="st-ellipsis">{run.brief}</p>
            <p className="note">
              取消后将停止后续派发。已派发的任务可能继续运行并计费，已有文件改动不会回滚。
            </p>
            <div className="actions">
              <button onClick={() => setConfirm(false)}>返回</button>
              <button
                className="red"
                onClick={() => {
                  setConfirm(false)
                  void post('cancel')
                }}
              >
                <Square />
                确认取消
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}

function StepRow({ step }: { step: Step }) {
  return (
    <div className="st-step">
      <div className="row">
        <div className="grow">
          <b>{step.title}</b>
          <small>
            {phases[step.phase]} · {members[step.role][0]}
            {step.round > 0 && ` · 第 ${step.round} 轮修复`}
          </small>
        </div>
        <StatusBadge state={step.state} />
      </div>
      {step.issue && <p className="st-issue pre">{step.issue}</p>}
      {step.result && <p className="pre st-result">{step.result}</p>}
      <details>
        <summary>{step.evidence ? '查看证据与执行信息' : '执行信息'}</summary>
        {step.evidence && <p className="mono pre">{step.evidence}</p>}
        <small className="mono">步骤 ID · {step.id}</small>
        {step.mission && <small>Mission · {step.mission}</small>}
        {step.slice && <small>Slice · {step.slice}</small>}
        {step.session && <small>会话 · {step.session}</small>}
        <div className="row wrap">
          {step.sentAt && <small>派发 {stamp(step.sentAt)}</small>}
          {step.claimedAt && <small>领取 {stamp(step.claimedAt)}</small>}
          {step.endedAt && <small>结束 {stamp(step.endedAt)}</small>}
        </div>
      </details>
    </div>
  )
}
function Timeline({ run }: { run: DevRun }) {
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>
          <Clock3 />
          时间线
        </h2>
      </div>
      <div className="st-events">
        {!run.events.length && <small>暂无事件</small>}
        {[...run.events].reverse().map((event, i) => (
          <div key={run.events.length - i}>
            <small>{stamp(event.at)}</small>
            <p className="pre">{event.text}</p>
          </div>
        ))}
      </div>
    </section>
  )
}

function AgentDialog({ base, role, close }: { base: string; role: Role; close: () => void }) {
  const [detail, setDetail] = useState<AgentDetail>()
  const [diff, setDiff] = useState(false)
  const live = useLive(`${base}/agents/${role}`, setDetail)
  const output = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    const box = output.current
    if (!diff && box && follow.current) box.scrollTop = box.scrollHeight
  }, [detail?.output, diff])
  return (
    <Dialog title={`${members[role][0]} · ${role}`} close={close}>
      <div className="st-agent task-body">
        <div className="row wrap">
          <span className="grow muted">项目当前会话 · 每 5 秒刷新</span>
          <button className="link" disabled={live.loading} onClick={live.refresh}>
            <RefreshCw className={live.loading ? 'spin' : ''} />
            刷新
          </button>
        </div>
        <ErrorBox message={live.error} />
        {!detail && !live.error && <div className="empty-line">正在读取会话…</div>}
        {detail && (
          <>
            <div className="row wrap st-usage">
              <span>
                Token 用量 <b>{detail.tokens?.toLocaleString() ?? '暂无数据'}</b>
              </span>
              <span>
                预估费用（美元） <b>{detail.cost ?? '暂无数据'}</b>
              </span>
            </div>
            {detail.warnings.map((warning, i) => (
              <p className="st-notice" key={i}>
                <CircleAlert />
                {warning}
              </p>
            ))}
            <div className="segmented">
              <button
                aria-pressed={!diff}
                className={!diff ? 'selected' : ''}
                onClick={() => setDiff(false)}
              >
                <SquareTerminal />
                终端输出
              </button>
              <button
                aria-pressed={diff}
                className={diff ? 'selected' : ''}
                onClick={() => setDiff(true)}
              >
                <Code2 />
                代码变更
              </button>
            </div>
            {diff ? (
              <pre className="mono" key="diff">
                {detail.diff || '暂无变更信息'}
              </pre>
            ) : (
              <pre
                className="mono"
                ref={output}
                key="terminal"
                onScroll={(e) => {
                  const box = e.currentTarget
                  follow.current = box.scrollTop + box.clientHeight >= box.scrollHeight - 12
                }}
              >
                {detail.output || '暂无终端输出'}
              </pre>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}
