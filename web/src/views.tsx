import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  X,
  CircleAlert,
  FolderOpen,
  Plus,
  FolderPlus,
  Play,
  ChevronRight,
  Search,
  Inbox,
  CheckCircle2,
  Network,
  MonitorDot,
} from 'lucide-react'
import type {
  Dashboard,
  Preview,
  Project,
  Rig,
  Task,
  WorkTree,
  TaskDetails,
} from '../../shared/types.ts'

export class ApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code?: string,
    readonly revision?: string,
    readonly retryAfter?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export async function api<T>(
  url: string,
  csrf?: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const response = await fetch('/api/' + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(csrf ? { 'x-csrf-token': csrf } : {}),
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.headers.get('content-type')?.includes('json'))
    throw new ApiError('本地服务暂时无法访问', response.status)
  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new ApiError('本地服务返回了无法读取的响应', response.status)
  }
  if (!response.ok) {
    const value = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    throw new ApiError(
      typeof value.error === 'string' ? value.error : '操作失败',
      response.status,
      typeof value.code === 'string' ? value.code : undefined,
      typeof value.revision === 'string' ? value.revision : undefined,
      typeof value.retryAfter === 'number' ? value.retryAfter : undefined,
    )
  }
  return data as T
}
export const time = (date?: string) =>
  date && Number.isFinite(Date.parse(date))
    ? new Date(date).toLocaleTimeString('zh-CN', { hour12: false })
    : '暂无'
export const busy = (p: Project) => ['preparing', 'daemon', 'launching', 'verifying'].includes(p.stage)
export const labels: Record<string, string> = {
  ok: '正常',
  warning: '需注意',
  attention: '需处理',
  running: '运行中',
  stopped: '已停止',
  pending: '待处理',
  placeholder: '待规划',
  'in-progress': '进行中',
  blocked: '已阻塞',
  done: '已完成',
  failed: '失败',
  unknown: '未知',
  unverified: '待确认',
  unavailable: '不可用',
  unauthorized: '鉴权失败',
  registered: '已登记',
  preparing: '准备中',
  launching: '启动中',
  verifying: '核实中',
  daemon: '检查服务',
  uncertain: '待核实',
  active: '活跃',
  idle: '空闲',
}
export function Badge({ status }: { status?: string }) {
  const s = status || 'unknown'
  const style = ['ok', 'running', 'active', 'done', 'launched'].includes(s)
    ? 'green'
    : ['failed', 'blocked', 'unauthorized'].includes(s)
      ? 'red'
    : ['warning', 'attention', 'uncertain', 'unverified', 'pending'].includes(s)
        ? 'amber'
        : ['in-progress', 'launching', 'verifying', 'preparing', 'daemon'].includes(s)
          ? 'blue'
          : ''
  return (
    <span title={s} className={'badge ' + style}>
      <i />
      {labels[s] || s}
    </span>
  )
}
export function ErrorBox({ message }: { message?: string }) {
  return message ? (
    <div className="error" role="alert">
      <CircleAlert size={17} />
      {message}
    </div>
  ) : null
}
export function Dialog({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      aria-label={title}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button aria-label="关闭" className="icon" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}
export function NewProject({
  d,
  close,
  created,
  initialRegister = false,
}: {
  d: Dashboard
  close: () => void
  created: (p: Project) => void
  initialRegister?: boolean
}) {
  const [name, setName] = useState(''),
    [slug, setSlug] = useState<string>(),
    [path, setPath] = useState<string>(),
    [root, setRoot] = useState(d.roots[0]),
    [runtime, setRuntime] = useState(d.runtimes[0])
  const [register, setRegister] = useState(initialRegister),
    [preview, setPreview] = useState<Preview>(),
    [working, setWorking] = useState(false),
    [error, setError] = useState('')
  const [opId] = useState(() => crypto.randomUUID())
  const rigName =
    slug ??
    (name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') ||
      (name ? 'rig-' + opId.slice(0, 6) : ''))
  const folder =
    path ?? `${root}/${/[^\x20-\x7e]/.test(name) ? rigName : name.trim().replace(/[\\/]/g, '-')}`
  async function submit(launch: boolean) {
    setWorking(true)
    setError('')
    try {
      const current =
        preview?.path === folder ? preview : await api<Preview>('preview', d.csrf, { path: folder })
      if (!preview && current.kind === 'nonempty' && !register) {
        setPath(current.path)
        setPreview(current)
        return
      }
      if (register && current.kind !== 'workspace')
        throw new Error('没有发现 OpenRig 工作区，请切换到新建项目')
      const p = await api<Project>('projects', d.csrf, {
        name,
        rigName,
        path: current.path,
        runtime,
        register,
        launch,
        opId,
        token: current.token,
      })
      created(p)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setWorking(false)
    }
  }
  return (
    <Dialog title="新建项目" close={() => !working && close()}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit(!register)
        }}
      >
        <fieldset disabled={working}>
          <div className="segmented">
            {[false, true].map((value) => (
              <button
                type="button"
                key={String(value)}
                className={register === value ? 'selected' : ''}
                onClick={() => {
                  setRegister(value)
                  setError('')
                  setPreview(undefined)
                }}
              >
                {value ? <FolderOpen /> : <FolderPlus />}
                {value ? '登记已有项目' : '创建工作区'}
              </button>
            ))}
          </div>
          <div className="pair">
            <label>
              项目名称
              <input
                required
                maxLength={80}
                placeholder="例如，个人博客"
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  setPreview(undefined)
                }}
              />
            </label>
            <label>
              Rig 名称
              <input
                required
                maxLength={48}
                pattern="[a-z]([a-z0-9\-]*[a-z0-9])?"
                title="使用小写字母、数字和连字符"
                placeholder="my-blog"
                value={rigName}
                onChange={(e) => setSlug(e.target.value)}
              />
            </label>
          </div>
          <label>
            工作目录
            <input
              required
              className="mono"
              value={folder}
              onChange={(e) => {
                setPath(e.target.value)
                setPreview(undefined)
              }}
            />
          </label>
          <div className="roots">
            {d.roots.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => {
                  setRoot(r)
                  setPath(undefined)
                  setPreview(undefined)
                }}
              >
                <FolderOpen />
                {r}
              </button>
            ))}
          </div>
          <label>
            运行环境
            <select value={runtime} onChange={(e) => setRuntime(e.target.value)}>
              {d.runtimes.map((r) => (
                <option key={r} value={r}>
                  {
                    (
                      {
                        terminal: 'Terminal · 本地终端',
                        'claude-code': 'Claude Code',
                        codex: 'Codex',
                        pi: 'Pi',
                      } as Record<string, string>
                    )[r]
                  }
                </option>
              ))}
            </select>
          </label>
          <p className="hint">
            {register
              ? '登记后可关联现有 Rig，原有文件将保留。'
              : runtime === 'terminal'
                ? '启动一个本地终端 Seat，不会调用 AI 模型。'
                : runtime === 'codex'
                  ? '模型与供应商由 Codex 自身配置或已登录账号管理。'
                  : '请确保本机已安装并配置所选运行环境。'}
          </p>
          {preview?.kind === 'nonempty' && (
            <div className="note">
              目录已有内容。确认后将补充以下文件和目录，已有文件保留。
              <p className="mono">{preview.files.join(' · ')}</p>
            </div>
          )}
          <ErrorBox message={error} />
          <div className="actions">
            {!register && (
              <button type="button" disabled={!name || !rigName} onClick={() => submit(false)}>
                仅创建项目
              </button>
            )}
            <button className="primary" type="submit">
              {register ? <Plus /> : <Play />}
              {working ? '正在检查…' : register ? '登记项目' : preview ? '确认并启动' : '创建并启动'}
            </button>
          </div>
        </fieldset>
      </form>
    </Dialog>
  )
}
export function ScopePanel({ d, p }: { d: Dashboard; p: Project }) {
  const [tree, setTree] = useState<WorkTree>(),
    [error, setError] = useState(''),
    [working, setWorking] = useState(false),
    [parent, setParent] = useState<string>(),
    [name, setName] = useState('')
  const url = `projects/${p.id}/scopes`
  async function load(create = false) {
    setError('')
    setWorking(true)
    try {
      setTree(
        await api<WorkTree>(
          url,
          d.csrf,
          create ? { kind: parent ? 'slice' : 'mission', name, mission: parent } : undefined,
        ),
      )
      setParent(undefined)
      setName('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setWorking(false)
    }
  }
  useEffect(() => {
    if (p.ready) void load()
  }, [p.id, p.ready, p.path])
  if (!p.ready) return null
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>
          工作树
          <button className="link" disabled={working} onClick={() => load()}>
            刷新工作树
          </button>
        </h2>
        <button disabled={working} onClick={() => setParent('')}>
          <Plus />
          新建 Mission
        </button>
      </div>
      <ErrorBox message={error} />
      {error && <button onClick={() => load()}>重新读取</button>}
      {parent !== undefined && (
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault()
            void load(true)
          }}
        >
          <label>
            {parent ? `${parent} · 新建 Slice` : '新建 Mission'}
            <input
              required
              autoFocus
              placeholder="例如 release-v1"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <button disabled={working} className="primary">
            保存
          </button>
          <button
            type="button"
            onClick={() => {
              setParent(undefined)
              setName('')
            }}
          >
            取消
          </button>
        </form>
      )}
      {!tree?.missions.length ? (
        <div className="empty-line">{working ? '正在读取工作树…' : '暂无 Mission'}</div>
      ) : (
        tree.missions.map((m) => (
          <div key={m.id} className="scope">
            <div className="row">
              <b>{m.name}</b>
              <Badge status={m.status} />
              <button className="link end" onClick={() => setParent(m.id)}>
                <Plus />
                新建 Slice
              </button>
            </div>
            {tree.slices
              .filter((s) => s.mission === m.id)
              .map((s) => (
                <div className="row child" key={s.id}>
                  <ChevronRight />
                  {s.name}
                  <Badge status={s.status} />
                  <span className="muted">验收证据 · {s.proof || '未知'}</span>
                </div>
              ))}
          </div>
        ))
      )}
    </section>
  )
}
export function SeatList({ rig }: { rig: Rig }) {
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>
          <Network /> {rig.name}
        </h2>
        <Badge status={rig.status} />
      </div>
      {rig.seats.length ? (
        rig.seats.map((s) => (
          <div className="list-row" key={s.id}>
            <MonitorDot />
            <div className="grow">
              <b>{s.name}</b>
              <small>
                {s.runtime || '未知环境'} · {s.cwd || '目录未知'}
              </small>
            </div>
            <Badge status={s.attention ? 'attention' : s.status} />
          </div>
        ))
      ) : (
        <div className="empty-line">暂无 Seat</div>
      )}
    </section>
  )
}
function TaskDialog({ task, close }: { task: Task; close: () => void }) {
  const [detail, setDetail] = useState<TaskDetails>(),
    [error, setError] = useState('')
  useEffect(() => {
    let ignore = false
    setError('')
    setDetail(undefined)
    api<TaskDetails>('task?' + new URLSearchParams({ rig: task.rigId, id: task.id }))
      .then((value) => {
        if (!ignore) setDetail(value)
      })
      .catch((e) => {
        if (!ignore) setError(e.message)
      })
    return () => {
      ignore = true
    }
  }, [task.id, task.rigId, task.updated, task.status])
  return (
    <Dialog title="任务详情" close={close}>
      <div className="task-body">
        <h3>{task.title}</h3>
        <Badge status={task.status} />
        <p>负责人 · {task.owner || '未分配'}</p>
        <p>Scope · {task.scope || '未关联'}</p>
        <small>{task.id}</small>
        <h3>状态记录</h3>
        <ErrorBox message={error} />
        {detail?.history.length ? (
          detail.history.map((event, i) => (
            <p className="row" key={i}>
              <CheckCircle2 />
              {time(event.at)} · {event.status} {event.detail}
            </p>
          ))
        ) : (
          <p>{detail ? '暂无记录' : error ? '' : '加载中…'}</p>
        )}
        <h3>结果与产物</h3>
        <p className="pre">{detail?.result || task.result || '暂无结果'}</p>
        {(detail?.artifacts || task.artifacts)?.map((a, i) => (
          <p key={i}>{a}</p>
        ))}
      </div>
    </Dialog>
  )
}
export function Tasks({
  tasks,
  rigs,
  compact = false,
  unknown = false,
}: {
  tasks: Task[]
  rigs: Rig[]
  compact?: boolean
  unknown?: boolean
}) {
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState(''),
    [selectedId, setSelected] = useState<string>()
  const selected = tasks.find((t) => t.id === selectedId)
  const visible = tasks.filter(
    (t) =>
      (!filter || t.status === filter) &&
      [t.title, t.id, t.owner].join(' ').toLowerCase().includes(query.toLowerCase()),
  )
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{compact ? '最近任务' : '任务队列'}</h2>
        {!compact && (
          <div className="filters">
            <label className="search">
              <Search />
              <input placeholder="搜索任务" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <select aria-label="筛选状态" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">全部状态</option>
              {[...new Set(tasks.map((t) => t.status))].map((s) => (
                <option key={s} value={s}>
                  {labels[s] || s}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {visible.length ? (
        <div className="table">
          <div className="task-row headings">
            <span>任务名称</span>
            <span>所属 Rig</span>
            <span>负责人</span>
            <span>状态</span>
            <span>更新时间</span>
          </div>
          {visible.slice(0, compact ? 6 : undefined).map((t) => (
            <button key={t.rigId + t.id} className="task-row" onClick={() => setSelected(t.id)}>
              <b>{t.title}</b>
              <span>{rigs.find((r) => r.id === t.rigId)?.name || t.rigId}</span>
              <span>{t.owner || '未分配'}</span>
              <Badge status={t.status} />
              <span>{time(t.updated)}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="empty-line">
          <Inbox />
          {unknown ? '连接服务后显示任务' : query || filter ? '没有符合条件的任务' : '暂无任务'}
        </div>
      )}
      {selected && <TaskDialog task={selected} close={() => setSelected(undefined)} />}
    </section>
  )
}
