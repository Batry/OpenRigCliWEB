import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Workflow,
  LayoutDashboard,
  FolderKanban,
  Network,
  ListChecks,
  Settings2,
  Plus,
  RefreshCw,
  CircleAlert,
  ChevronRight,
  ArrowRight,
  Layers,
  FolderOpen,
  Play,
  Server,
  SquareTerminal,
  Activity,
  Clock3,
  FolderPlus,
  LoaderCircle,
  Trash2,
  Pencil,
  Link2,
  ShieldCheck,
  ArrowLeft,
} from 'lucide-react'
import {
  Badge,
  Dialog,
  ErrorBox,
  NewProject,
  Tasks,
  SeatList,
  ScopePanel,
  api,
  busy,
  time,
} from './views.tsx'
import type { Dashboard, DoctorReport, InstallOpenRigResponse, Project } from '../../shared/types.ts'
import './style.css'
import { Studio } from './Studio.tsx'
import { Providers } from './providers.tsx'

const pages = [
  ['overview', '总览', LayoutDashboard],
  ['studio', '自主开发', Workflow],
  ['projects', '项目管理', FolderKanban],
  ['rigs', 'Rig 监控', Network],
  ['tasks', '任务队列', ListChecks],
  ['settings', '设置与连接', Settings2],
] as const
const navigate = (id: string) => {
  location.hash = id
}
function App() {
  const [route, setRoute] = useState(location.hash.slice(1) || 'overview')
  const [data, setData] = useState<Dashboard>(),
    [lost, setLost] = useState(''),
    [actionError, setActionError] = useState('')
  const [working, setWorking] = useState(false),
    [dialog, setDialog] = useState(''),
    [value, setValue] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [doctor, setDoctor] = useState<DoctorReport>()
  const [doctorLoading, setDoctorLoading] = useState(false)
    , [doctorError, setDoctorError] = useState('')
  const [installingOpenRig, setInstallingOpenRig] = useState(false)
  const request = useRef(0)
  const doctorRequest = useRef(0)
  async function loadDoctor() {
    const n = ++doctorRequest.current
    setDoctorLoading(true)
    setDoctorError('')
    try {
      const report = await api<DoctorReport>('doctor')
      if (n === doctorRequest.current) setDoctor(report)
    } catch (error) {
      if (n === doctorRequest.current)
        setDoctorError((error as Error).message || '无法读取环境诊断')
    } finally {
      if (n === doctorRequest.current) setDoctorLoading(false)
    }
  }
  async function refresh(manual = false) {
    if (manual) setRefreshing(true)
    const n = ++request.current
    try {
      const d = await api<Dashboard>(manual ? 'dashboard?refresh=1' : 'dashboard')
      if (n === request.current) {
        setData(d)
        setLost('')
      }
    } catch {
      if (n === request.current)
        setLost('无法访问本地 Web 服务，请检查服务是否仍在运行。当前保留上一次的监控数据。')
    } finally {
      if (manual) setRefreshing(false)
    }
  }
  useEffect(() => {
    const events = new EventSource('/api/events')
    events.onmessage = () => void refresh()
    return () => events.close()
  }, [])
  useEffect(() => {
    if (route.split('/')[0] === 'settings') void loadDoctor()
  }, [route])
  const polling = data?.projects.some(busy) || data?.daemonBusy
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), polling ? 900 : 5000)
    return () => clearInterval(timer)
  }, [polling])
  useEffect(() => {
    const change = () => {
      setRoute(location.hash.slice(1) || 'overview')
      setActionError('')
      setDialog('')
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  const [page, id] = route.split('/')
  const title = pages.find((p) => p[0] === page)?.[1] || '总览'
  if (!data)
    return (
      <div className="loading">
        <img width="45" src="/mark.svg" />
        {lost || '正在连接本地工作区…'}
        {lost && <button onClick={() => refresh()}>重试</button>}
      </div>
    )
  const d = data,
    m = d.monitor,
    projects = d.projects,
    rigs = m.rigs
  const current = page === 'projects' ? projects.find((p) => p.id === id) : undefined
  const bound = rigs.find((r) => r.id === current?.rigId)
  const unavailable = !m.lastSuccess && m.state !== 'running'
  const tasks = [...m.tasks].sort(
    (a, b) =>
      Number(b.attention || b.status === 'blocked') - Number(a.attention || a.status === 'blocked') ||
      (b.updated || '').localeCompare(a.updated || ''),
  )
  const counters = [
    ['项目总数', projects.length, FolderKanban, 'purple'],
    ['运行中 Rig', rigs.filter((r) => r.status === 'running').length, Activity, 'mint'],
    ['进行中任务', tasks.filter((t) => t.status === 'in-progress').length, Clock3, 'sky'],
    [
      '需要处理',
      tasks.filter((t) => t.attention || t.status === 'blocked').length,
      CircleAlert,
      'orange',
    ],
  ] as const
  const doctorAreas = doctor
    ? Array.from(
        doctor.checks.reduce((groups, check) => {
          const checks = groups.get(check.area) ?? []
          checks.push(check)
          groups.set(check.area, checks)
          return groups
        }, new Map<string, DoctorReport['checks']>()),
      )
    : []
  const installAction = doctor?.checks.find((check) => check.actionId === 'install-openrig')
  const checkedAt = doctor?.checkedAt
    ? new Date(doctor.checkedAt).toLocaleString('zh-CN', { hour12: false })
    : ''
  async function act(url: string, params: object = {}, remove = false) {
    setWorking(true)
    setActionError('')
    try {
      await api(url, d.csrf, remove ? undefined : params, remove ? 'DELETE' : 'POST')
      setDialog('')
      if (remove) navigate('projects')
      await refresh()
    } catch (e) {
      setActionError((e as Error).message)
    } finally {
      setWorking(false)
    }
  }
  async function installOpenRig() {
    setInstallingOpenRig(true)
    setDoctorError('')
    try {
      await api<InstallOpenRigResponse>('openrig/install', d.csrf, {})
      await Promise.all([refresh(), loadDoctor()])
    } catch (error) {
      setDoctorError((error as Error).message || '安装 OpenRig 失败')
    } finally {
      setInstallingOpenRig(false)
    }
  }
  const startDaemon = (
    <button disabled={d.daemonBusy || working} onClick={() => act('daemon/start')}>
      {d.daemonBusy ? <LoaderCircle className="spin" /> : <Play />}
      {d.daemonBusy ? '正在启动' : '启动 OpenRig'}
    </button>
  )
  const projectList = (
    <section className="panel project-list">
      <div className="panel-head">
        <h2>
          {page === 'overview' ? '我的项目' : '全部项目'}{' '}
          <span className="count">{projects.length}</span>
        </h2>
        {page === 'overview' ? (
          <button className="link" onClick={() => navigate('projects')}>
            查看全部
            <ArrowRight />
          </button>
        ) : (
          <button onClick={() => setDialog('register')}>
            <FolderOpen />
            登记已有项目
          </button>
        )}
      </div>
      {projects.length ? (
        projects.slice(0, page === 'overview' ? 5 : undefined).map((p) => {
          const rig = rigs.find((r) => r.id === p.rigId)
          return (
            <button className="list-row" key={p.id} onClick={() => navigate('projects/' + p.id)}>
              <span className="tile purple">
                <FolderKanban />
              </span>
              <div className="grow">
                <b>{p.name}</b>
                <small className="mono">{p.path}</small>
              </div>
              <span className="runtime">{p.runtime}</span>
              <Badge
                status={
                  busy(p) || p.stage === 'failed' || p.stage === 'uncertain'
                    ? p.stage
                    : p.rigId
                      ? m.state === 'running'
                        ? rig?.seats.some((s) => s.attention)
                          ? 'attention'
                          : rig?.status
                        : 'unknown'
                      : p.stage
                }
              />
              <ChevronRight />
            </button>
          )
        })
      ) : (
        <div className="welcome">
          <img src="/workspace.svg" alt="" />
          <div>
            <h3>创建第一个项目</h3>
            <p>
              选择本机工作目录，启动一个 Rig，
              <br />
              或接入已有的 OpenRig 工作区。
            </p>
            <div className="row">
              <button onClick={() => setDialog('new')}>
                <FolderPlus />
                创建项目
              </button>
              <button className="link" onClick={() => setDialog('register')}>
                登记已有项目
                <ChevronRight />
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
  return (
    <>
      <aside>
        <div className="brand">
          <img src="/mark.svg" />
          OpenRig<span>WEB</span>
        </div>
        <nav>
          <div className="nav-label">工作空间</div>
          {pages.map(([k, t, Icon]) => (
            <button
              key={k}
              className={(page === k ? 'active ' : '') + (k === 'settings' ? 'settings' : '')}
              onClick={() => navigate(k)}
            >
              <Icon />
              {t}
            </button>
          ))}
        </nav>
        <div className="machine">
          <SquareTerminal />
          <div>
            本机环境 <small>OpenRig 工作区</small>
          </div>
          <i className={'dot ' + (m.state === 'running' ? 'online' : '')} />
        </div>
      </aside>
      <main>
        <header>
          <div className="crumb">
            <Layers />
            控制台
            <ChevronRight />
            {title}
            {current && (
              <>
                <ChevronRight />
                {current.name}
              </>
            )}
          </div>
          <div className="row">
            <span className="muted sync">
              {m.lastSuccess ? '更新于 ' + time(m.lastSuccess) : '尚未同步'}
            </span>
            <button
              className="icon"
              aria-label="刷新"
              title="刷新"
              onClick={() => {
                void refresh(true)
                if (page === 'settings') void loadDoctor()
              }}
            >
              <RefreshCw className={refreshing ? 'spin' : ''} />
            </button>
          </div>
        </header>
        <div className="content">
          <div className="title">
            <div>
              {current && (
                <button className="link back" onClick={() => navigate('projects')}>
                  <ArrowLeft />
                  项目列表
                </button>
              )}
              <h1>{current?.name || (page === 'overview' ? '工作区总览' : title)}</h1>
            </div>
            {!current && page !== 'settings' && (
              <button className="primary" onClick={() => setDialog('new')}>
                <Plus />
                新建项目
              </button>
            )}
            {current && (
              <div className="row wrap">
                <button className="primary" onClick={() => navigate('studio/' + current.id)}>
                  <Workflow />
                  自主开发
                </button>
                <button
                  disabled={busy(current) || working}
                  onClick={() => act(`projects/${current.id}/start`, { opId: crypto.randomUUID() })}
                >
                  {busy(current) ? <LoaderCircle className="spin" /> : <Play />}
                  {busy(current)
                    ? '启动中'
                    : current.stage === 'uncertain'
                      ? '重新核实'
                      : bound?.status === 'running' && m.state === 'running'
                        ? '检查运行状态'
                        : '启动 Rig'}
                </button>
              </div>
            )}
          </div>
          <ErrorBox message={lost || (!dialog ? actionError : '') || d.daemonError} />
          {page !== 'settings' && (m.state !== 'running' || m.warning || m.truncated) && (
            <div className="banner">
              <div className="tile">
                <Server />
              </div>
              <div className="grow">
                <b>
                  {m.state === 'stopped'
                    ? 'OpenRig 服务已停止'
                    : m.state === 'running'
                      ? '监控数据不完整'
                      : '暂时无法确认服务状态'}
                </b>
                <small>
                  {m.state === 'stopped'
                    ? '可以先创建项目，启动 Rig 时会自动启动服务。'
                    : m.warning || m.message || '仅显示部分记录'}
                  {m.state !== 'running' && m.lastSuccess ? ' 当前显示上次成功更新的快照。' : ''}
                </small>
              </div>
              {m.state === 'stopped' ? (
                startDaemon
              ) : (
                <button onClick={() => navigate('settings')}>查看诊断</button>
              )}
            </div>
          )}
          {page === 'studio' && <Studio d={d} projectId={id} />}
          {page === 'overview' && (
            <>
              <div className="metrics">
                {counters.map(([label, n, Icon, c], i) => (
                  <div key={label} className="metric">
                    <span className={'tile ' + c}>
                      <Icon />
                    </span>
                    <div>
                      {label}
                      <strong>{i && unavailable ? '—' : n}</strong>
                    </div>
                  </div>
                ))}
              </div>
              {projectList}
              <Tasks compact unknown={unavailable} tasks={tasks} rigs={rigs} />
            </>
          )}
          {page === 'projects' && !current && projectList}
          {page === 'projects' && current && (
            <>
              <section className="panel">
                <div className="panel-head">
                  <h2>项目配置</h2>
                  <button
                    className="link"
                    disabled={busy(current) || working}
                    onClick={() => setDialog('remove')}
                  >
                    <Trash2 />
                    取消登记
                  </button>
                </div>
                <div className="details">
                  <span>工作目录</span>
                  <div className="row mono">
                    {current.path}
                    {!current.rigId && !busy(current) && current.stage !== 'uncertain' && (
                      <button
                        className="icon"
                        title="修改工作目录"
                        onClick={() => {
                          setValue(current.path)
                          setDialog('path')
                        }}
                      >
                        <Pencil />
                      </button>
                    )}
                  </div>
                  <span>运行环境</span>
                  <div>{current.runtime}</div>
                  <span>关联 Rig</span>
                  <div className="row">
                    {current.rigId ? current.rigName : `未绑定 · ${current.rigName}`}
                    {!current.rigId && current.ready && !busy(current) && (
                      <button
                        className="link"
                        onClick={() => {
                          setValue('')
                          setDialog('bind')
                        }}
                      >
                        <Link2 />
                        绑定已有 Rig
                      </button>
                    )}
                  </div>
                  {bound?.seats.some((s) => s.attention) && (
                    <>
                      <span>Agent 就绪</span>
                      <div className="row wrap">
                        <Badge status="attention" />
                        请在自主开发页检查供应商和启动提示
                      </div>
                    </>
                  )}
                  <span>启动记录</span>
                  <div className="row wrap">
                    <Badge status={current.stage} />
                    {current.message}
                  </div>
                </div>
              </section>
              {bound && <SeatList rig={bound} />}
              <ScopePanel key={current.id + current.path} p={current} d={d} />
              <Tasks
                unknown={unavailable}
                tasks={tasks.filter((t) => t.rigId === current.rigId)}
                rigs={rigs}
              />
            </>
          )}
          {page === 'rigs' &&
            (rigs.length ? (
              rigs.map((r) => <SeatList key={r.id} rig={r} />)
            ) : (
              <section className="panel empty-line">
                <Network />
                {unavailable ? '等待连接 OpenRig' : '暂无 Rig，请创建并启动项目'}
              </section>
            ))}
          {page === 'tasks' && <Tasks tasks={tasks} rigs={rigs} unknown={unavailable} />}
          {page === 'settings' && (
            <>
              <section className="panel">
                <div className="panel-head">
                  <h2>
                    <ShieldCheck />
                    环境诊断
                  </h2>
                  <div className="row">
                    <button className="link" disabled={doctorLoading} onClick={() => void loadDoctor()}>
                      <RefreshCw className={doctorLoading ? 'spin' : ''} />
                      重新读取
                    </button>
                    {doctor && <Badge status={doctor.status} />}
                  </div>
                </div>
                <div className="doctor-summary">
                  <div className="grow">
                    <b>
                      {doctor?.status === 'ok'
                        ? '环境已就绪'
                        : doctor?.status === 'blocked'
                          ? '存在会阻止启动的问题'
                          : doctor?.status === 'warning'
                            ? 'OpenRigWeb 可以启动，但部分能力需要处理'
                            : '仍有检查项等待后续配置'}
                    </b>
                    <small>
                      {doctor
                        ? `只读检查 · ${checkedAt || '时间未知'}`
                        : doctorLoading
                          ? '正在读取本机环境…'
                          : '尚未读取环境诊断'}
                    </small>
                  </div>
                  {installAction && (
                    <button
                      className="primary"
                      disabled={installingOpenRig}
                      onClick={() => void installOpenRig()}
                    >
                      {installingOpenRig ? <LoaderCircle className="spin" /> : <Play />}
                      {installingOpenRig ? '正在安装 OpenRig' : '安装受管 OpenRig'}
                    </button>
                  )}
                </div>
                <ErrorBox message={doctorError} />
                {doctor ? (
                  <div className="doctor-groups">
                    {doctorAreas.map(([area, checks]) => (
                      <section className="doctor-group" key={area}>
                        <h3>
                          {area} <span className="count">{checks.length}</span>
                        </h3>
                        <div className="doctor-list">
                          {checks.map((check) => (
                            <div className="doctor-check" key={check.id}>
                              <Badge status={check.status} />
                              <div className="grow">
                                <b>{check.message}</b>
                                {check.detail && <small className="mono">{check.detail}</small>}
                              </div>
                            </div>
                          ))}
                        </div>
                      </section>
                    ))}
                  </div>
                ) : doctorLoading ? (
                  <div className="empty-line doctor-empty">
                    <LoaderCircle className="spin" />
                    正在读取环境…
                  </div>
                ) : null}
              </section>
              <Providers csrf={d.csrf} onChanged={() => void loadDoctor()} />
              <section className="panel">
                <div className="panel-head">
                  <h2>
                    <SquareTerminal />
                    本地连接
                  </h2>
                  {m.state === 'stopped' ? startDaemon : <Badge status={m.state} />}
                </div>
                <div className="details">
                  <span>运行状态</span>
                  <div>{m.message || '连接正常'}</div>
                  <span>CLI 版本</span>
                  <div>{d.version}</div>
                  <span>可执行文件</span>
                  <div className="mono">{d.cli || '未检测到'}</div>
                  <span>Daemon</span>
                  <div className="mono">
                    {m.endpoint || '未连接'} {m.version}
                  </div>
                  <span>可用环境</span>
                  <div>{d.runtimes.join(' · ')}</div>
                  {d.runtimes.includes('codex') && (
                    <>
                      <span>Codex 接入</span>
                      <div>
                        模型与供应商由 Codex 自身配置或已登录账号管理，Web 不复制密钥。
                        <small>Web 服务所在环境的 Codex 配置目录</small>
                        <code className="mono">{d.codexDirectory}</code>
                      </div>
                    </>
                  )}
                  <span>项目根目录</span>
                  <div>
                    {d.roots.map((r) => (
                      <p key={r} className="mono">
                        {r}
                      </p>
                    ))}
                  </div>
                  <span>数据刷新</span>
                  <div>事件通知 · 每 5 秒轮询</div>
                </div>
              </section>
            </>
          )}
        </div>
      </main>
      {(dialog === 'new' || dialog === 'register') && (
        <NewProject
          d={d}
          close={() => setDialog('')}
          initialRegister={dialog === 'register'}
          created={(p) => {
            setDialog('')
            void refresh()
            navigate('projects/' + p.id)
          }}
        />
      )}
      {current && ['path', 'remove', 'bind'].includes(dialog) && (
        <Dialog
          title={dialog === 'remove' ? '取消登记' : dialog === 'path' ? '修改工作目录' : '绑定已有 Rig'}
          close={() => {
            setDialog('')
            setActionError('')
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void act(
                'projects/' + current.id + (dialog === 'remove' ? '' : '/' + dialog),
                dialog === 'path' ? { path: value } : { rigId: value },
                dialog === 'remove',
              )
            }}
          >
            <fieldset disabled={working}>
              {dialog === 'remove' ? (
                <p>从控制台移除「{current.name}」的登记。保留工作目录、Rig 和任务。</p>
              ) : dialog === 'path' ? (
                <label>
                  工作目录
                  <input required value={value} onChange={(e) => setValue(e.target.value)} />
                </label>
              ) : (
                <label>
                  选择 Rig
                  <select required value={value} onChange={(e) => setValue(e.target.value)}>
                    <option value="">选择未绑定的 Rig</option>
                    {rigs
                      .filter((r) => !projects.some((p) => p.rigId === r.id))
                      .map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} · {r.seats[0]?.cwd || r.id}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <ErrorBox message={actionError} />
              <div className="actions">
                <button className="primary">确认</button>
              </div>
            </fieldset>
          </form>
        </Dialog>
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
