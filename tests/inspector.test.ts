import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentDetail } from '../server/orchestrator/inspector.ts'
import type { Monitor, Project, RunJson } from '../shared/types.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('agent details use the verified seat, show repo changes and distinguish estimates from unavailable values', async (t) => {
  const path = mkdtempSync(join(tmpdir(), 'agent-detail-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path, stdio: 'ignore' })
  git('init')
  writeFileSync(join(path, 'app.md'), 'example')
  git('add', 'app.md')
  writeFileSync(join(path, 'app.md'), 'updated')
  const p: Project = {
    id: 'id',
    name: 'project',
    runtime: 'codex',
    ready: true,
    stage: 'running',
    opId: 'op',
    created: '',
    message: '',
    path,
    rigId: 'R',
    rigName: 'demo',
  }
  const session = 'main-lead@demo'
  const monitor: Monitor = {
    state: 'running',
    message: '',
    rigs: [
      {
        id: 'R',
        name: 'demo',
        status: 'running',
        seats: [
          { name: 'main.lead', id: 'N1', cwd: path, session, status: 'running', runtime: 'codex' },
        ],
      },
    ],
    tasks: [],
  }
  const run: RunJson = async (args) =>
    args[0] === 'capture'
      ? { sessionName: session, content: 'done\npassword=example-credential' }
      : { seats: [{ seatSession: session, tokens: { input: 2, output: 5 }, costUsd: 0.03 }] }
  const data = await agentDetail(p, 'lead', monitor, run)
  assert.equal(data.tokens, 7)
  assert.equal(data.cost, 0.03)
  assert.match(data.diff!, /updated/)
  assert.doesNotMatch(data.output!, /example-credential/)
  const absent = await agentDetail(p, 'lead', monitor, async () => ({}))
  assert.equal(absent.tokens, undefined)
  assert.equal(absent.cost, undefined)
  await assert.rejects(agentDetail(p, 'reviewer', monitor, run), /未能核对/)
  await assert.rejects(agentDetail({ ...p, rigId: 'other' }, 'lead', monitor, run), /未能核对/)
})
