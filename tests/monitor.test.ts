import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { OpenRigMonitor } from '../server/monitor.ts'
import type { RunJson } from '../shared/types.ts'

const secret = 'fake-local-credential'
const pid = process.pid
const rig = {
  rigId: 'R1',
  name: 'web-direct-check',
  status: 'running',
  seats: ['main-lead@web-direct-check'],
}
const node = {
  nodeId: 'N1',
  rigId: 'R1',
  logicalId: 'main.lead',
  canonicalSessionName: rig.seats[0],
  sessionStatus: 'running',
  runtime: 'terminal',
  cwd: '/tmp/my project',
}
const item = {
  qitemId: 'qitem-1',
  state: 'blocked',
  summary: 'status?',
  destinationSession: rig.seats[0],
  tags: ['unrelated', 'mission:M1', 'slice:S1'],
  tsUpdated: '2026-12-17T02:13:00Z',
}

function homeFor(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'rig-monitor-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const key of [
    'OPENRIG_URL',
    'RIGGED_URL',
    'OPENRIG_HOST',
    'RIGGED_HOST',
    'OPENRIG_PORT',
    'RIGGED_PORT',
    'OPENRIG_AUTH_BEARER_TOKEN',
    'OPENRIG_TERMINAL_BEARER_TOKEN',
  ]) {
    const old = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  return home
}

async function fixture(t: TestContext) {
  const home = homeFor(t)
  const requests: { url: URL; method?: string; auth?: string }[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1')
    requests.push({ url, method: req.method, auth: req.headers.authorization })
    res.setHeader('Content-Type', 'application/json')
    if (f.intercept?.(url, res)) return
    if (url.pathname === '/healthz')
      return res.end(JSON.stringify({ status: 'ok', pid, semver: '0.7.32' }))
    if (url.pathname === '/api/ps') return res.end(JSON.stringify([rig]))
    if (url.pathname === '/api/rigs/R1/nodes') return res.end(JSON.stringify([node]))
    if (url.pathname === '/api/queue/list') {
      res.setHeader('X-OpenRig-Truncated', url.searchParams.has('attention') ? '0' : '1')
      return res.end(JSON.stringify([item]))
    }
    if (url.pathname === '/api/queue/qitem-1')
      return res.end(
        JSON.stringify({
          ...item,
          body: 'PRIVATE BODY',
          resolution: 'native result',
          evidenceRef: 'out/report.md',
          evidenceRefRoots: ['PRIVATE ROOT'],
        }),
      )
    if (url.pathname === '/api/queue/qitem-1/transitions')
      return res.end(
        JSON.stringify([
          { qitemId: item.qitemId, state: 'pending', ts: 't1', transitionNote: 'assigned' },
          { qitemId: item.qitemId, state: 'blocked', ts: 't2', transitionNote: 'awaiting review' },
        ]),
      )
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const { port } = address
  writeFileSync(join(home, 'daemon.json'), JSON.stringify({ host: '127.0.0.1', port, pid }))
  writeFileSync(join(home, 'terminal-token'), ` ${secret}\n`)
  const calls: string[][] = []
  const run: RunJson = async (args) => {
    calls.push(args)
    return { daemon: { state: 'running', reachable: true, healthy: true, port, pid } }
  }
  const f = {
    home,
    port,
    server,
    calls,
    requests,
    monitor: new OpenRigMonitor(run, home),
    intercept: undefined as ((url: URL, res: ServerResponse) => boolean) | undefined,
  }
  return f
}

test('a shared v0.7.32 poll uses read-only routes and keeps credentials and task bodies server-side', async (t) => {
  const { monitor, calls, requests, port } = await fixture(t)
  const [m, second] = await Promise.all([monitor.read(), monitor.read(true)])
  assert.deepEqual(second, m)
  assert.deepEqual(await monitor.read(), m)
  assert.deepEqual(calls, [['status', '--json']])
  assert.equal(m.state, 'running')
  assert.equal(m.endpoint, `http://127.0.0.1:${port}`)
  assert.equal(m.version, '0.7.32')
  assert.ok(m.lastSuccess)
  assert.deepEqual(m.rigs[0].seats, [
    {
      id: 'N1',
      name: 'main.lead',
      status: 'running',
      runtime: 'terminal',
      cwd: node.cwd,
      session: rig.seats[0],
    },
  ])
  assert.equal(m.tasks[0].id, item.qitemId)
  assert.equal(m.tasks[0].rigId, rig.rigId)
  assert.equal(m.tasks[0].status, 'blocked')
  assert.equal(m.tasks[0].owner, rig.seats[0])
  assert.equal(m.tasks[0].updated, item.tsUpdated)
  assert.equal(m.tasks[0].scope, 'mission:M1 slice:S1')
  assert.equal(m.tasks[0].attention, true)
  assert.equal(m.truncated, true)
  assert.deepEqual(
    requests.map((r) => r.url.pathname),
    ['/healthz', '/api/ps', '/api/rigs/R1/nodes', '/api/queue/list', '/api/queue/list'],
  )
  assert.equal(requests[1].url.search, '?seats=true')
  const params = requests[3].url.searchParams
  assert.equal(params.get('rig'), rig.name)
  assert.equal(params.get('compact'), '1')
  assert.ok(Number(params.get('limit')) > 0)
  await assert.rejects(monitor.details('R2', item.qitemId))
  await assert.rejects(monitor.details('R1', '../ps'))
  assert.equal(requests.length, 5)
  const details = await monitor.details('R1', item.qitemId)
  assert.deepEqual(details, {
    result: 'native result',
    artifacts: ['out/report.md'],
    history: [
      { status: 'pending', at: 't1', detail: 'assigned' },
      { status: 'blocked', at: 't2', detail: 'awaiting review' },
    ],
  })
  for (const r of requests) {
    assert.equal(r.method, 'GET')
    assert.equal(r.auth, r.url.pathname === '/healthz' ? undefined : `Bearer ${secret}`)
  }
  assert.doesNotMatch(JSON.stringify({ m, details }), /PRIVATE|fake-local-credential/)
})

test('failed refresh retains the last complete snapshot and recovery replaces it with an empty queue', async (t) => {
  const f = await fixture(t)
  const first = await f.monitor.read()
  f.intercept = (url, res) => {
    if (url.pathname !== '/api/queue/list') return false
    res.writeHead(403).end(JSON.stringify({ error: secret }))
    return true
  }
  const stale = await f.monitor.read(true)
  assert.equal(stale.state, 'unauthorized')
  assert.equal(stale.lastSuccess, first.lastSuccess)
  assert.deepEqual(stale.rigs, first.rigs)
  assert.deepEqual(stale.tasks, first.tasks)
  assert.doesNotMatch(stale.message, /fake-local-credential/)
  await assert.rejects(f.monitor.details(rig.rigId, item.qitemId), /403/)
  f.intercept = (url, res) => {
    if (url.pathname !== '/api/queue/list') return false
    res.end('[]')
    return true
  }
  const recovered = await f.monitor.read(true)
  assert.equal(recovered.state, 'running')
  assert.deepEqual(recovered.tasks, [])
  assert.equal(recovered.truncated, false)
  assert.equal(first.tasks.length, 1)
})

test('absent fields stay unknown, custom states survive and a cross-rig task belongs to its destination once', async (t) => {
  const f = await fixture(t)
  f.intercept = (url, res) => {
    if (url.pathname === '/api/ps') res.end(JSON.stringify([{ rigId: 'R2', rigName: 'other' }, rig]))
    else if (url.pathname.endsWith('/nodes')) res.writeHead(404).end()
    else if (url.searchParams.has('attention')) res.end('[]')
    else if (url.pathname === '/api/queue/list')
      res.end(
        JSON.stringify([
          {
            ...item,
            state: 'reviewing',
            tags: ['missionish:abc'],
            summary: null,
            displayText: 'fallback',
          },
          { qitemId: 'qitem-2' },
        ]),
      )
    else return false
    return true
  }
  const m = await f.monitor.read()
  assert.equal(m.rigs[0].status, 'unknown')
  assert.equal(m.rigs[1].seats[0].session, rig.seats[0])
  assert.equal(m.rigs[1].seats[0].status, 'unknown')
  assert.equal(m.tasks.length, 2)
  assert.equal(m.tasks[0].rigId, 'R1')
  assert.equal(m.tasks[0].status, 'reviewing')
  assert.equal(m.tasks[0].scope, undefined)
  assert.equal(m.tasks[0].title, 'fallback')
  assert.equal(m.tasks[1].status, 'unknown')
})

test('an unverified home needs a refused listener with neither a start lock nor a daemon record', async (t) => {
  const { home, port, server } = await fixture(t)
  const monitor = new OpenRigMonitor(
    async () => ({ daemon: { state: 'unverified', reachable: null } }),
    home,
  )
  const stopped = new OpenRigMonitor(
    async () => ({ daemon: { state: 'stopped', reachable: false } }),
    home,
  )
  writeFileSync(join(home, 'config.json'), JSON.stringify({ daemon: { port } }))
  rmSync(join(home, 'daemon.json'))
  assert.equal((await monitor.read()).state, 'unverified')
  assert.equal((await stopped.read()).state, 'unverified')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  assert.equal((await stopped.read(true)).state, 'stopped')
  assert.equal((await monitor.read(true)).state, 'stopped')
  writeFileSync(join(home, 'daemon-start.lock'), '{}')
  assert.equal((await monitor.read(true)).state, 'unverified')
  assert.equal((await stopped.read(true)).state, 'unverified')
  rmSync(join(home, 'daemon-start.lock'))
  writeFileSync(join(home, 'daemon.json'), JSON.stringify({ port, pid }))
  assert.equal((await monitor.read(true)).state, 'unverified')
  writeFileSync(join(home, 'daemon.json'), '{')
  assert.equal((await monitor.read(true)).state, 'unverified')
})

test('a mismatched listener or redirect receives no credential and cannot provide a snapshot', async (t) => {
  const f = await fixture(t)
  f.intercept = (_, res) => {
    res.end(JSON.stringify({ status: 'ok', pid: pid + 1 }))
    return true
  }
  assert.equal((await f.monitor.read()).state, 'unverified')
  f.intercept = (_, res) => {
    res.writeHead(302, { Location: '/elsewhere' }).end()
    return true
  }
  const redirected = await f.monitor.read(true)
  assert.notEqual(redirected.state, 'running')
  assert.ok(f.requests.every((r) => r.url.pathname === '/healthz' && r.auth === undefined))
  assert.equal(f.requests.length, 2)
  process.env.OPENRIG_URL = 'http://user:fake-local-credential@127.0.0.1:8000/'
  const unsafe = await f.monitor.read(true)
  assert.equal(unsafe.state, 'unverified')
  assert.doesNotMatch(JSON.stringify(unsafe), /fake-local-credential/)
  delete process.env.OPENRIG_URL
  writeFileSync(join(f.home, 'daemon.json'), JSON.stringify({ host: '192.0.2.1', port: f.port, pid }))
  assert.equal((await f.monitor.read(true)).state, 'unverified')
  assert.equal(f.calls.length, 2)
})

test('operator and terminal environment credentials follow OpenRig precedence, with safe detail errors', async (t) => {
  const f = await fixture(t)
  process.env.OPENRIG_AUTH_BEARER_TOKEN = 'operator-secret'
  process.env.OPENRIG_TERMINAL_BEARER_TOKEN = 'terminal-secret'
  await f.monitor.read()
  assert.equal(f.requests[1].auth, 'Bearer operator-secret')
  delete process.env.OPENRIG_AUTH_BEARER_TOKEN
  f.intercept = (url, res) => {
    if (!url.pathname.endsWith('/transitions')) return false
    res.writeHead(401).end('terminal-secret')
    return true
  }
  await assert.rejects(f.monitor.details('R1', item.qitemId), (e: Error) => {
    assert.match(e.message, /401/)
    assert.doesNotMatch(e.message, /terminal-secret/)
    return true
  })
  assert.equal(f.requests.at(-1)?.auth, 'Bearer terminal-secret')
  f.intercept = (url, res) => {
    if (url.pathname !== '/api/queue/qitem-1') return false
    res.end(JSON.stringify({ ...item, qitemId: 'qitem-2' }))
    return true
  }
  await assert.rejects(f.monitor.details('R1', item.qitemId), /标识/)
})

test(
  'malformed, oversized and stalled reads cannot replace a verified snapshot',
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t)
    const first = await f.monitor.read()
    for (const payload of ['{', '{}', 'x'.repeat(2 * 1024 * 1024 + 1), undefined]) {
      f.intercept = (url, res) => {
        if (url.pathname !== '/api/ps') return false
        if (payload === undefined) res.write('[')
        else res.end(payload)
        return true
      }
      const m = await f.monitor.read(true)
      assert.notEqual(m.state, 'running')
      assert.notEqual(m.state, 'stopped')
      assert.equal(m.lastSuccess, first.lastSuccess)
      assert.deepEqual(m.tasks, first.tasks)
    }
  },
)

test('failed checks back off, manual refresh bypasses the cache, and a good read restores five-second polling', async (t) => {
  const f = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  f.intercept = (_, res) => {
    res.writeHead(401).end(secret)
    return true
  }
  const first = await f.monitor.read()
  assert.equal(first.state, 'unauthorized')
  assert.equal(first.lastSuccess, undefined)
  now += 5001
  await f.monitor.read()
  assert.equal(f.calls.length, 1)
  f.intercept = undefined
  assert.equal((await f.monitor.read(true)).state, 'running')
  assert.equal(f.calls.length, 2)
  now += 5001
  await f.monitor.read()
  assert.equal(f.calls.length, 3)
})

test('CLI timeout and sibling home are inconclusive and CLI diagnostics stay private', async (t) => {
  const home = homeFor(t)
  const timeout = new OpenRigMonitor(async () => {
    throw new Error(`timeout ${secret}`)
  }, home)
  const m = await timeout.read()
  assert.equal(m.state, 'unverified')
  assert.doesNotMatch(JSON.stringify(m), /fake-local-credential/)
  const sibling = new OpenRigMonitor(
    async () => ({ daemon: { state: 'unverified', siblingHint: { siblingHome: '/other' } } }),
    home,
  )
  assert.equal((await sibling.read()).state, 'unverified')
})
