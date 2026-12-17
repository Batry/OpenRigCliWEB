import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Projects, Daemon } from '../server/projects.ts'
import { Workspaces } from '../server/workspaces.ts'
import { buildApp } from '../server/app.ts'
import type { Monitor, RunJson } from '../shared/types.ts'

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'rigweb-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function fixture(t: TestContext) {
  const root = workspace(t),
    file = join(root, 'data.sqlite'),
    path = join(root, 'working dir')
  const m: Monitor = { state: 'stopped', message: 'stopped', rigs: [], tasks: [] }
  const calls: string[][] = []
  const run: RunJson = async (args, cwd) => {
    calls.push(args)
    if (args[0] === 'config') {
      if (args.includes('--dry-run')) return { files: [{ created: true, relPath: 'project.yaml' }] }
      writeFileSync(join(args[3], 'project.yaml'), 'schema: openrig.project/v0alpha1\nkind: project')
      return { ok: true }
    }
    if (args[0] === 'create') {
      assert.equal(args[3], cwd)
      m.rigs.push({
        id: 'R1',
        name: args[1],
        status: 'running',
        seats: [{ id: 'S', name: 'lead', cwd, status: 'running' }],
      })
      throw new Error('超时')
    }
    if (args[0] === 'up') {
      m.rigs[0].status = 'running'
      return { rigId: 'R1' }
    }
    throw new Error('unexpected call')
  }
  const daemon = new Daemon(
    async () => m,
    async () => {
      calls.push(['daemon'])
      await sleep(5)
      m.state = 'running'
    },
  )
  const ws = new Workspaces([root], run)
  const projects = new Projects(file, ws, daemon, run)
  const form = {
    opId: randomUUID(),
    name: 'My project',
    rigName: 'my-first-project',
    runtime: 'terminal',
    path,
    launch: true,
  }
  return { file, ws, daemon, calls, projects, m, form, path, root, run }
}
async function ready(p: Projects, id: string) {
  for (let i = 0; i < 120; i++) {
    await sleep(10)
    const project = p.get(id)
    if (!['daemon', 'preparing', 'verifying', 'launching'].includes(project.stage)) return project
  }
  throw new Error('operation never completed')
}
test('duplicate clicks, timeout after a real write, persisted binding, and resume reuse the same rig', async (t) => {
  const { projects, form, m, file, ws, daemon, run, calls, path } = fixture(t)
  const { id } = projects.create(form)
  assert.equal(projects.create(form).id, id)
  assert.equal(projects.start(id, randomUUID()).id, id)
  assert.throws(() => projects.create({ ...form, name: 'other' }), /操作 ID/)
  assert.throws(() => projects.create({ ...form, opId: randomUUID() }), /占用/)
  assert.equal((await ready(projects, id)).stage, 'running')
  assert.equal(projects.get(id).rigId, 'R1')
  assert.throws(() => projects.changePath(id, path + '2'))
  projects.close()
  const reopened = new Projects(file, ws, daemon, run)
  await reopened.recover()
  assert.equal(reopened.get(id).rigId, 'R1')
  m.rigs[0].status = 'stopped'
  reopened.start(id, randomUUID())
  assert.equal((await ready(reopened, id)).stage, 'running')
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['config', 'daemon', 'create', 'up'],
  )
  reopened.remove(id)
  reopened.close()
  assert.equal(
    readFileSync(join(path, 'project.yaml'), 'utf8'),
    'schema: openrig.project/v0alpha1\nkind: project',
  )
})
test('failed connection keeps a ready workspace and retry never reinitializes it', async (t) => {
  const { projects, form, m, calls } = fixture(t)
  m.state = 'unverified'
  const { id } = projects.create(form)
  const failed = await ready(projects, id)
  assert.equal(failed.stage, 'failed')
  assert.equal(failed.ready, true)
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['config'],
  )
  m.state = 'running'
  projects.start(id, randomUUID())
  assert.equal((await ready(projects, id)).stage, 'running')
  projects.close()
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['config', 'create'],
  )
})
test('nonempty folders need preview and incompatible paths never call rig', async (t) => {
  const { ws, projects, form, path, root } = fixture(t)
  mkdirSync(path)
  writeFileSync(join(path, 'README'), 'keep')
  assert.throws(() => projects.create(form), /预览/)
  const preview = await ws.preview(path)
  assert.deepEqual(preview.files, ['project.yaml'])
  await assert.rejects(ws.prepare(path, 'invalid'))
  await ws.prepare(path, preview.token)
  assert.equal(readFileSync(join(path, 'README'), 'utf8'), 'keep')
  assert.throws(() => ws.inspect(root + '/../outside'))
  assert.throws(() => ws.inspect(root))
  symlinkSync(tmpdir(), join(root, 'alias'), 'junction')
  assert.throws(() => ws.inspect(join(root, 'alias', 'test')))
  symlinkSync(tmpdir(), join(path, 'missions'), 'junction')
  assert.throws(() => ws.require(path))
  projects.close()
})
test('parallel daemon starts share one invocation', async (t) => {
  const { daemon, calls, projects } = fixture(t)
  await Promise.all([daemon.ensure(), daemon.ensure(), daemon.ensure()])
  projects.close()
  assert.equal(calls.length, 1)
})
test('API rejects foreign origins, invalid hosts, unauthenticated writes and project traversal', async (t) => {
  const root = workspace(t)
  process.env.RIGWEB_DATA = root
  process.env.RIGWEB_ROOTS = root
  process.env.OPENRIG_HOME = root
  process.env.RIG_BIN = '/nonexistent'
  const app = await buildApp(4173)
  try {
    const host = 'localhost:4173',
      origin = 'http://' + host,
      url = '/api/preview'
    const r = await app.inject({ url: '/api/dashboard', headers: { host } })
    assert.equal(r.statusCode, 200)
    const headers = {
      host,
      origin,
      cookie: r.headers['set-cookie']!.toString().split(';')[0],
      'x-csrf-token': r.json().csrf,
    }
    const payload = { path: '/tmp/not-allowed' }
    for (const h of [
      { host, origin },
      { ...headers, host: 'outside.test' },
      { ...headers, origin: 'https://outside.test' },
    ]) {
      assert.equal((await app.inject({ method: 'POST', url, headers: h, payload })).statusCode, 403)
    }
    assert.equal((await app.inject({ method: 'POST', url, headers, payload })).statusCode, 400)
  } finally {
    await app.close()
  }
})

test('a business project.yaml requires preview, existing files remain untouched, and incompatible paths fail before launch', async (t) => {
  const { path, ws, projects, form, calls } = fixture(t)
  mkdirSync(path)
  writeFileSync(join(path, 'project.yaml'), 'service: inventory\nowner: demo\n')
  assert.equal(ws.inspect(path).kind, 'nonempty')
  assert.throws(() => projects.create(form), /预览/)
  assert.throws(() => projects.create({ ...form, path: path + '/博客' }), /ASCII/)
  assert.equal(calls.length, 0)
  assert.equal(projects.list().length, 0)
  projects.close()
})
