import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Monitor, Project, Rig, RunJson, Stage } from '../shared/types.ts'
import type { Workspaces } from './workspaces.ts'
import { safeMessage } from './cli.ts'

type Request = {
  opId: string
  name: string
  path: string
  runtime: string
  rigName: string
  launch: boolean
  token?: string
  register?: boolean
}
const inProgress: Stage[] = ['preparing', 'daemon', 'launching', 'verifying']
export const runtimes = ['terminal', 'codex', 'claude-code', 'pi']
function validateId(id: string) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,70}$/.test(id)) throw new Error('无效操作 ID')
}
function verifyDirectory(rig: Rig, p: Project) {
  const dirs = [rig.cwd, ...rig.seats.map((s) => s.cwd)].filter(Boolean)
  if (dirs.length && !dirs.includes(p.path)) throw new Error('Rig 的工作目录与项目目录不一致')
  return dirs.includes(p.path)
}
function hasRunningSeat(rig: Rig) {
  return (
    rig.status === 'running' && rig.seats.some((s) => s.status === 'running' || s.status === 'launched')
  )
}
export class Daemon {
  pending?: Promise<void>
  error?: string
  constructor(
    readonly read: (force?: boolean) => Promise<Monitor>,
    private startCommand: () => Promise<unknown>,
  ) {}
  ensure() {
    if (this.pending) return this.pending
    this.error = undefined
    this.pending = this.doStart()
      .catch((e) => {
        this.error = safeMessage(e)
        throw e
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }
  private async doStart() {
    const m = await this.read(true)
    if (m.state === 'running') return
    if (m.state !== 'stopped') throw new Error(m.message || '无法确认服务已停止')
    try {
      await this.startCommand()
    } catch (e) {
      if ((await this.read(true)).state !== 'running') throw e
      return
    }
    const after = await this.read(true)
    if (after.state !== 'running') throw new Error(after.message || '服务状态尚未确认')
  }
}

export class Projects {
  private db: DatabaseSync
  private jobs = new Map<string, Promise<void>>()
  constructor(
    file: string,
    readonly ws: Workspaces,
    private daemon: Daemon,
    private run: RunJson,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,path TEXT UNIQUE,rigName TEXT UNIQUE COLLATE NOCASE, rigId TEXT UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,project TEXT, request TEXT);`)
  }
  close() {
    this.db.close()
  }
  list(): Project[] {
    return this.db
      .prepare('SELECT data FROM projects ORDER BY rowid DESC')
      .all()
      .map((r) => JSON.parse(String(r.data)))
  }
  get(id: string): Project {
    const row = this.db.prepare('SELECT data FROM projects WHERE id=?').get(id)
    if (!row) throw new Error('项目不存在')
    return JSON.parse(String(row.data))
  }
  private save(p: Project, op?: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `INSERT INTO projects VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path,rigName=excluded.rigName,rigId=excluded.rigId,data=excluded.data`,
        )
        .run(p.id, p.path, p.rigName, p.rigId ?? null, JSON.stringify(p))
      if (op) this.db.prepare('INSERT INTO operations VALUES(?,?,?)').run(p.opId, p.id, op)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      if (String(e).includes('UNIQUE')) throw new Error('目录、Rig 名或绑定已被其他项目占用')
      throw e
    }
    return p
  }
  private replay(id: string, request: string) {
    validateId(id)
    const row = this.db.prepare('SELECT * FROM operations WHERE id=?').get(id)
    if (!row) return
    if (row.request !== request) throw new Error('操作 ID 已用于其他请求')
    return this.get(String(row.project))
  }
  create(req: Request) {
    const fingerprint = JSON.stringify([
      req.name,
      req.path,
      req.rigName,
      req.runtime,
      req.launch,
      req.register,
    ])
    const prior = this.replay(req.opId, fingerprint)
    if (prior) return prior
    if (
      typeof req.name !== 'string' ||
      !req.name.trim() ||
      req.name.length > 80 ||
      typeof req.rigName !== 'string' ||
      !/^[a-z][a-z0-9-]{0,46}[a-z0-9]$|^[a-z]$/.test(req.rigName)
    )
      throw new Error('请检查项目名和 Rig 名，Rig 名使用小写字母、数字和连字符')
    if (!runtimes.includes(req.runtime) || typeof req.launch !== 'boolean')
      throw new Error('请选择有效的运行环境')
    const { path, kind } = this.ws.inspect(req.path)
    if (req.launch && /[^\x20-\x7e]/.test(path))
      throw new Error(
        '当前 OpenRig 版本无法在含中文等非 ASCII 字符的路径启动。请保留项目名，改用英文目录',
      )
    if (req.register && kind !== 'workspace')
      throw new Error('目录中没有 OpenRig 工作区，请改用新建项目')
    if (kind === 'nonempty' && !req.token) throw new Error('目录非空，请先预览初始化内容')
    const project = this.save(
      {
        id: randomUUID(),
        name: req.name.trim(),
        path,
        rigName: req.rigName,
        runtime: req.runtime,
        opId: req.opId,
        created: new Date().toISOString(),
        stage: 'preparing',
        message: '检查工作目录',
        ready: kind === 'workspace',
      },
      fingerprint,
    )
    this.schedule(project, req.launch, req.token)
    return project
  }
  start(id: string, opId: string, token?: string) {
    const prior = this.replay(opId, id)
    if (prior) return prior
    const p = this.get(id)
    if (this.jobs.has(id)) return p
    if (!p.rigId && /[^\x20-\x7e]/.test(p.path))
      throw new Error('请先修改工作目录，当前 OpenRig 版本需要 ASCII 路径')
    const uncertain = p.stage === 'uncertain'
    this.save({ ...p, opId }, id)
    this.schedule({ ...p, opId }, true, token, uncertain)
    return this.get(id)
  }
  private update(p: Project, stage: Stage, message: string) {
    p.stage = stage
    p.message = message
    this.save(p)
  }
  private schedule(p: Project, launch: boolean, token?: string, recover = false) {
    const job = this.process(p, launch, token, recover)
      .catch((e) => {
        this.update(
          p,
          p.stage === 'launching' || p.stage === 'verifying' || recover ? 'uncertain' : 'failed',
          safeMessage(e),
        )
      })
      .finally(() => this.jobs.delete(p.id))
    this.jobs.set(p.id, job)
  }
  private async process(p: Project, launch: boolean, token?: string, recover = false) {
    if (!p.ready) {
      this.update(p, 'preparing', '初始化工作区')
      await this.ws.prepare(p.path, token)
      p.ready = true
    }
    this.ws.require(p.path)
    if (!launch) {
      this.update(p, 'registered', '工作区已就绪')
      return
    }
    this.update(p, 'daemon', '检查 OpenRig 服务')
    await this.daemon.ensure()
    const m = await this.daemon.read(true)
    if (m.state !== 'running') throw new Error('服务无法连接，请检查后重试')
    const existing = m.rigs.find((r) => (p.rigId ? r.id === p.rigId : r.name === p.rigName))
    if (existing) {
      if (!p.rigId && !recover) throw new Error('同名 Rig 已存在，请核对后手动绑定')
      if (!verifyDirectory(existing, p) && !p.rigId)
        throw new Error('无法核对同名 Rig 的目录，请手动绑定')
      if (hasRunningSeat(existing)) {
        p.rigId = existing.id
        this.update(p, 'running', '已连接 Rig')
        return
      }
      if (recover && !p.rigId) throw new Error('发现同名 Rig，请核对后手动绑定')
      if (existing.status !== 'stopped') throw new Error('Rig 状态暂不允许恢复')
    } else if (p.rigId || recover) {
      throw new Error('未能确认上一次启动结果，请刷新或核对绑定')
    }
    this.ws.require(p.path)
    this.update(p, 'launching', existing ? '恢复已有 Rig' : '正在启动 Rig')
    let error = ''
    try {
      const result = await this.run(
        existing
          ? ['up', existing.name, '--existing', '--json']
          : ['create', p.rigName, '--cwd', p.path, '--runtime', p.runtime, '--json'],
        p.path,
        130000,
      )
      if (!existing && typeof result?.rigId === 'string') p.rigId = result.rigId
    } catch (e) {
      error = safeMessage(e)
    }
    this.update(p, 'verifying', '核对 Rig 和 Seat 状态')
    for (let i = 0; i < 4; i++) {
      if (i) await delay(800 * i)
      const snapshot = await this.daemon.read(true)
      if (snapshot.state !== 'running') continue
      const rig = snapshot.rigs.find((r) => (p.rigId ? r.id === p.rigId : r.name === p.rigName))
      if (!rig) continue
      if (!verifyDirectory(rig, p) && !p.rigId) break
      p.rigId = rig.id
      if (hasRunningSeat(rig)) {
        this.update(p, 'running', 'Rig 已启动')
        return
      }
    }
    if (error && !/超时|timed out|timeout|连接|响应|待核实|JSON/i.test(error) && !p.rigId)
      this.update(p, 'failed', error)
    else throw new Error(error || '尚未核实 Seat 是否运行，请重新核实')
  }
  async recover() {
    for (const p of this.list()) {
      if (!inProgress.includes(p.stage) && p.stage !== 'uncertain') continue
      if (p.stage === 'preparing' || p.stage === 'daemon') {
        this.update(p, 'failed', '上次操作中断，请检查后继续')
        continue
      }
      this.update(p, 'uncertain', '正在核对上次启动结果')
      try {
        const m = await this.daemon.read(true)
        const rig = m.rigs.find((r) => (p.rigId ? r.id === p.rigId : r.name === p.rigName))
        if (
          m.state === 'running' &&
          rig &&
          hasRunningSeat(rig) &&
          (verifyDirectory(rig, p) || p.rigId)
        ) {
          p.rigId = rig.id
          this.update(p, 'running', '已恢复绑定')
        } else this.update(p, 'uncertain', '未确认上次启动结果，请重新核实')
      } catch (e) {
        this.update(p, 'uncertain', safeMessage(e))
      }
    }
  }
  async bind(id: string, rigId: string) {
    const m = await this.daemon.read(true)
    const p = this.get(id)
    if (this.jobs.has(id) || p.rigId || !p.ready) throw new Error('当前项目无法绑定')
    const rig = m.rigs.find((r) => r.id === rigId)
    if (!rig || m.state !== 'running') throw new Error('无法读取指定 Rig')
    if (!verifyDirectory(rig, p)) throw new Error('无法核实目标 Rig 的工作目录')
    this.ws.require(p.path)
    p.rigId = rig.id
    p.rigName = rig.name
    p.runtime = rig.seats.find((s) => s.cwd === p.path)?.runtime || p.runtime
    this.update(p, rig.status === 'running' ? 'running' : 'registered', '已绑定 Rig')
    return p
  }
  changePath(id: string, path: string) {
    const p = this.get(id)
    if (p.rigId || this.jobs.has(id) || p.stage === 'uncertain')
      throw new Error('已绑定或正在启动，无法更改目录')
    const next = this.ws.inspect(path)
    if (next.kind === 'nonempty') throw new Error('该目录非空，请预览并作为新项目初始化')
    return this.save({
      ...p,
      path: next.path,
      ready: next.kind === 'workspace',
      stage: 'registered',
      message: '工作目录已更新',
    })
  }
  remove(id: string) {
    if (this.jobs.has(id)) throw new Error('请等待当前操作结束')
    this.db.prepare('DELETE FROM operations WHERE project=?').run(id)
    this.db.prepare('DELETE FROM projects WHERE id=?').run(id)
  }
}
