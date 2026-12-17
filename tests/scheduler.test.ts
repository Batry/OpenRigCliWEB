import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DevRun, Settings, Step, Role, Receipt, Readiness } from '../shared/development.ts'
import { roles } from '../shared/development.ts'
import type { Project } from '../shared/types.ts'
import { Scheduler } from '../server/orchestrator/scheduler.ts'
import { proofPath } from '../server/orchestrator/workflow.ts'

function setup(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'studio-'))
  const project: Project = {
    name: 'site',
    id: 'P',
    path,
    opId: 'original',
    created: '',
    rigId: 'R',
    rigName: 'site',
    runtime: 'codex',
    stage: 'running',
    message: '',
    ready: true,
  }
  const form = {
    id: randomUUID(),
    start: true,
    brief: '实现博客',
    criteria: '通过构建与测试',
    team: 'fullstack',
    mode: 'auto',
    concurrency: 2,
    minutes: 60,
    repairs: 1,
  } as const
  const receipts = new Map<string, Receipt>(),
    messages: string[] = []
  const all = new Set(roles('fullstack'))
  const scopes = {
    create: async (_: string, kind: 'mission' | 'slice', name: string) => ({
      missions: [{ id: 'M', name }],
      slices: [{ mission: 'M', id: 'M.s', name: '01-' + name }],
    }),
  }
  const team = {
    inspect: async (_: Project, team: Settings['team']): Promise<Readiness> => ({
      ok: true,
      message: 'ready',
      agents: roles(team).map((role) => ({
        role,
        message: 'ok',
        status: all.has(role) ? 'ready' : 'missing',
        session: role + '@site',
      })),
    }),
    grow: async (p: Project, items: Role[]) => {
      for (const item of items) all.add(item)
    },
    submit: async (p: Project, s: Step, msg: string) => {
      const receipt: Receipt = { id: s.id, destination: s.session!, state: 'pending' }
      receipts.set(s.id, receipt)
      messages.push(msg)
      return receipt
    },
    lookup: async (p: Project, s: Step) => receipts.get(s.id),
  }
  const create = () => new Scheduler(join(path, 'db'), () => project, team, scopes)
  const obj = { sch: create(), team, form, receipts, messages, project, all, create }
  t.after(async () => {
    await obj.sch.close()
    rmSync(path, { recursive: true, force: true })
  })
  return obj
}
function answer(f: ReturnType<typeof setup>, r: DevRun, s: Step, pass = true) {
  const q = f.receipts.get(s.id)!
  Object.assign(q, {
    state: 'done',
    claimedAt: new Date().toISOString(),
    closure: 'no-follow-on',
    result: 'PASS checked ' + s.role,
  })
  const data =
    s.phase === 'plan'
      ? { plan: { frontend: 'client', backend: 'server', builder: 'app' } }
      : s.role === 'qa'
        ? {
            checks: ['build', 'test'].map((kind) => ({
              kind,
              command: 'check',
              exitCode: pass ? 0 : 1,
              output: 'test result',
            })),
          }
        : s.role === 'reviewer'
          ? { verdict: pass ? 'PASS' : 'FAIL', review: 'reviewed' }
          : undefined
  if (data) {
    mkdirSync(join(r.path, '.rigweb'), { recursive: true })
    q.evidence = proofPath(s)
    writeFileSync(join(r.path, q.evidence), JSON.stringify({ ...data, stepId: s.id }))
  }
}
async function drive(f: ReturnType<typeof setup>, r: DevRun, failQA = false) {
  for (let i = 0; i < 40 && r.state === 'running'; i++) {
    await f.sch.tick()
    for (const step of r.steps.filter((s) => s.state === 'pending'))
      answer(f, r, step, !failQA || step.role !== 'qa' || step.round > 0)
  }
}
test('full stack plan drives bounded parallel assignments, failure repairs and rechecks both gates', async (t) => {
  const f = setup(t)
  f.all.delete('frontend')
  const r = f.sch.submit('P', f.form)
  await drive(f, r, true)
  assert.equal(r.state, 'completed')
  assert.equal(r.round, 1)
  assert.equal(f.all.has('frontend'), true)
  assert.deepEqual(
    r.steps.map((s) => s.role),
    ['lead', 'frontend', 'backend', 'lead', 'qa', 'reviewer', 'lead', 'qa', 'reviewer', 'lead'],
  )
  assert.match(f.messages[1], /client/)
  assert.match(f.messages[2], /server/)
  assert.match(r.report!, /reviewer/)
  assert.ok(r.steps.every((s) => s.mission === 'M' && s.slice === 'M.s'))
})
test('draft, manual gates, pause, notes, cancellation, cross-project isolation and single active run', async (t) => {
  const f = setup(t)
  const s = f.sch,
    form = { ...f.form, mode: 'manual' as const }
  const draft = s.submit('P', { ...form, start: false })
  await s.tick()
  assert.equal(f.messages.length, 0)
  const r = s.submit('P', form)
  assert.equal(draft.id, r.id)
  assert.equal(s.submit('P', form).id, r.id)
  assert.throws(() => s.submit('P', { ...form, id: randomUUID() }))
  assert.throws(() => s.action('Q', r.id, 'cancel'))
  await drive(f, r)
  assert.equal(r.state, 'approval')
  assert.equal(f.messages.length, 1)
  s.action('P', r.id, 'approve')
  s.action('P', r.id, 'pause')
  s.action('P', r.id, 'note', '加搜索')
  await s.tick()
  assert.equal(f.messages.length, 1)
  s.action('P', r.id, 'resume')
  await s.tick()
  assert.match(f.messages[1], /加搜索/)
  s.action('P', r.id, 'cancel')
  await s.tick()
  assert.equal(r.state, 'cancelled')
  assert.equal(s.busy('P'), false)
})
test('guided mode waits at plan and delivery, compact team has a single implementer', async (t) => {
  const f = setup(t)
  const r = f.sch.submit('P', { ...f.form, mode: 'guided', team: 'compact' })
  await drive(f, r)
  assert.equal(r.phase, 'build')
  assert.equal(r.state, 'approval')
  f.sch.action('P', r.id, 'approve')
  await drive(f, r)
  assert.equal(r.phase, 'deliver')
  assert.equal(r.state, 'approval')
  f.sch.action('P', r.id, 'approve')
  await drive(f, r)
  assert.equal(r.state, 'completed')
  assert.equal(r.steps.length, 6)
})
test('serial execution and exhausted repair limit never deliver on failed checks', async (t) => {
  const f = setup(t)
  const r = f.sch.submit('P', { ...f.form, concurrency: 1, repairs: 0 })
  for (let i = 0; i < 25 && r.state === 'running'; i++) {
    await f.sch.tick()
    const pending = r.steps.filter((s) => s.state === 'pending')
    assert.ok(pending.length <= 1)
    for (const step of pending) answer(f, r, step, step.role !== 'qa')
  }
  assert.equal(r.state, 'blocked')
  assert.equal(r.report, undefined)
  assert.equal(
    r.steps.some((s) => s.phase === 'deliver'),
    false,
  )
})
test('restart reconciles a lost submit response with the exact qitem id without another send', async (t) => {
  const f = setup(t)
  const send = f.team.submit
  f.team.submit = async (...args) => {
    await send(...args)
    throw new Error('unknown')
  }
  const r = f.sch.submit('P', f.form)
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  await f.sch.close()
  f.sch = f.create()
  const saved = f.sch.list('P')[0]
  assert.equal(saved.steps[0].id, r.steps[0].id)
  f.sch.action('P', r.id, 'retry')
  await f.sch.tick()
  assert.equal(saved.steps[0].state, 'pending')
  assert.equal(f.messages.length, 1)
})
test('unclaimed items stop scheduling without a new qitem; elapsed budget expires paused work', async (t) => {
  const f = setup(t)
  const r = f.sch.submit('P', f.form)
  await f.sch.tick()
  r.steps[0].sentAt = new Date(Date.now() - 121000).toISOString()
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  assert.match(r.message, /未领取/)
  answer(f, r, r.steps[0])
  f.sch.action('P', r.id, 'retry')
  await f.sch.tick()
  assert.equal(r.phase, 'build')
  assert.equal(f.messages.length, 1)
  f.sch.action('P', r.id, 'pause')
  r.deadline = new Date(0).toISOString()
  await f.sch.tick()
  assert.equal(r.state, 'expired')
  assert.equal(f.messages.length, 1)
})
test('no execution on an unready login, changed project or a terminal runtime', async (t) => {
  const f = setup(t)
  f.project.runtime = 'terminal'
  assert.throws(() => f.sch.submit('P', f.form))
  f.project.runtime = 'codex'
  f.team.inspect = async () => ({ ok: false, message: '登录', agents: [] })
  const r = f.sch.submit('P', f.form)
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  assert.equal(f.messages.length, 0)
  f.project.rigId = 'other'
  f.sch.action('P', r.id, 'retry')
  await f.sch.tick()
  assert.match(r.message, /绑定/)
  assert.equal(f.messages.length, 0)
})
test('a missing claim or symlink cannot authorize plan approval', async (t) => {
  const f = setup(t)
  const r = f.sch.submit('P', f.form)
  await f.sch.tick()
  answer(f, r, r.steps[0])
  const q = f.receipts.get(r.steps[0].id)!
  q.claimedAt = undefined
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  assert.match(r.message, /领取/)
  f.sch.action('P', r.id, 'retry')
  await f.sch.tick()
  const s = r.steps.at(-1)!
  const q2 = f.receipts.get(s.id)!
  Object.assign(q2, { ...q, id: s.id, evidence: proofPath(s), claimedAt: new Date().toISOString() })
  symlinkSync(join(r.path, q.evidence!), join(r.path, q2.evidence!))
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  assert.match(r.message, /证据/)
})
test('pause while checking readiness prevents new writes and untrusted options are rejected', async (t) => {
  const f = setup(t)
  assert.throws(() => f.sch.submit('P', { ...f.form, minutes: 0 }))
  assert.throws(() => f.sch.submit('P', { ...f.form, concurrency: 8 }))
  assert.throws(() => f.sch.submit('P', { ...f.form, brief: ' ' }))
  const r = f.sch.submit('P', f.form)
  const active = f.sch.tick()
  f.sch.action('P', r.id, 'pause')
  await active
  assert.equal(r.state, 'paused')
  assert.equal(f.messages.length, 0)
})

test('worker startup and busy leader are polled without growing twice or submitting prematurely', async (t) => {
  const f = setup(t),
    r = f.sch.submit('P', f.form)
  const original = f.team.inspect
  f.team.inspect = async () => ({
    ok: false,
    message: 'starting',
    agents: [{ role: 'lead', starting: true, status: 'attention', message: 'starting' }],
  })
  await f.sch.tick()
  assert.equal(r.state, 'running')
  assert.equal(f.messages.length, 0)
  f.team.inspect = async () => ({
    ok: true,
    message: 'busy',
    agents: [{ role: 'lead', status: 'busy', message: 'busy' }],
  })
  await f.sch.tick()
  assert.equal(f.messages.length, 0)
  f.team.inspect = original
  await f.sch.tick()
  assert.equal(f.messages.length, 1)
})

test('independent review is mandatory even when build and QA reported pass', async (t) => {
  const f = setup(t),
    r = f.sch.submit('P', { ...f.form, repairs: 0 })
  for (let i = 0; i < 20 && r.state === 'running'; i++) {
    await f.sch.tick()
    for (const step of r.steps.filter((s) => s.state === 'pending'))
      answer(f, r, step, step.role !== 'reviewer')
  }
  assert.equal(r.state, 'blocked')
  assert.equal(r.report, undefined)
  assert.match(r.message, /独立评审/)
})

test('literal template answers and a bare done status cannot authorize development', async (t) => {
  const f = setup(t)
  const r = f.sch.submit('P', f.form)
  await f.sch.tick()
  const step = r.steps[0]
  answer(f, r, step)
  writeFileSync(
    join(r.path, proofPath(step)),
    JSON.stringify({
      stepId: step.id,
      plan: { frontend: '此角色的具体工作与文件范围', backend: 'build api' },
    }),
  )
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  assert.equal(f.messages.length, 1)
  f.sch.action('P', r.id, 'retry')
  await f.sch.tick()
  const retry = r.steps.at(-1)!
  answer(f, r, retry)
  f.receipts.get(retry.id)!.result = 'PASS 实际成果与复验方式'
  await f.sch.tick()
  assert.equal(r.state, 'blocked')
  assert.equal(r.report, undefined)
})
