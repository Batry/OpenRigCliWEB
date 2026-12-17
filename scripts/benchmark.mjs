import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
const origin = new URL(process.env.RIGWEB_E2E_URL || 'http://127.0.0.1:4176')
assert.equal(origin.protocol, 'http:')
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname))
async function json(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(25000) })
  assert.ok(res.ok, `HTTP ${res.status}`)
  return res.json()
}
const d = await json(new URL('/api/dashboard', origin))
const p = d.projects.find((p) => p.ready && p.rigId)
assert.ok(p && p.path.startsWith('/tmp/rigcliweb-test-'), 'Use the isolated workspace after smoke.mjs')
assert.equal(d.monitor.state, 'running')
const cli = promisify(execFile)
const call = (...args) =>
  cli(d.cli, ['scope', '--workspace', p.path, ...args, '--json'], { cwd: p.path })
const direct = () => Promise.all([call('mission', 'ls'), call('slice', 'ls', '--state', 'all')])
const webTree = () => json(new URL(`/api/projects/${p.id}/scopes`, origin))
const samples = 20
async function p95(fn) {
  const times = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    await fn()
    times.push(performance.now() - start)
  }
  return times.sort((a, b) => a - b)[Math.ceil(samples * 0.95) - 1]
}
for (const [name, baseline, web, limit] of [
  [
    'health',
    () => json(d.monitor.endpoint + '/healthz'),
    () => json(new URL('/api/health', origin)),
    100,
  ],
  ['scope', direct, webTree, 500],
]) {
  const a = await p95(baseline),
    b = await p95(web)
  console.log(JSON.stringify({ name, samples, directMs: a, p95WebMs: b, deltaMs: b - a }))
  assert.ok(b - a <= limit)
}
