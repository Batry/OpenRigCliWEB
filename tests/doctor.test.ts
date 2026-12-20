import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runDoctor } from '../server/doctor.ts'
import type { DaemonState, DoctorReport, Monitor } from '../shared/types.ts'
import { createRuntimeFixture, testRuntimeManifest } from './runtime-fixture.ts'

function monitor(state: DaemonState): Monitor {
  return {
    state,
    message: `simulated ${state}`,
    endpoint: 'http://127.0.0.1:4174',
    rigs: [],
    tasks: [],
  }
}

function findCheck(report: DoctorReport, id: string) {
  const check = report.checks.find((candidate) => candidate.id === id)
  assert.ok(check, `doctor report is missing the ${id} check`)
  return check
}

test('doctor maps every daemon state to the expected severity', async (context) => {
  const fixture = createRuntimeFixture(context)
  const manager = fixture.manager()
  const cases: [DaemonState, DoctorReport['status']][] = [
    ['running', 'ok'],
    ['unauthorized', 'blocked'],
    ['unavailable', 'blocked'],
    ['stopped', 'warning'],
    ['unverified', 'warning'],
  ]

  for (const [state, expected] of cases) {
    const report = await runDoctor({
      manager,
      monitor: async () => monitor(state),
      probeRuntime: async () => [],
      writable: () => true,
      nodeVersion: '22.13.0',
      now: () => new Date('2026-12-19T00:00:00.000Z'),
    })
    assert.equal(findCheck(report, 'daemon').status, expected, state)
    assert.equal(report.checkedAt, '2026-12-19T00:00:00.000Z')
  }
})

test('doctor offers installation only for a supported target with no damaged explicit RIG_BIN', async (context) => {
  const fixture = createRuntimeFixture(context)
  const options = {
    monitor: async () => monitor('running'),
    probeRuntime: async () => [],
    writable: () => true,
    nodeVersion: '22.13.0',
  }

  const missing = await runDoctor({ manager: fixture.manager(), ...options })
  const missingOpenRig = findCheck(missing, 'openrig')
  assert.equal(missingOpenRig.status, 'blocked')
  assert.equal(missingOpenRig.actionId, 'install-openrig')

  const damagedPath = join(fixture.root, 'missing-rig')
  const damaged = await runDoctor({
    manager: fixture.manager({ env: { PATH: '', RIG_BIN: damagedPath } }),
    ...options,
  })
  const damagedOpenRig = findCheck(damaged, 'openrig')
  assert.equal(damagedOpenRig.status, 'blocked')
  assert.match(damagedOpenRig.message, /RIG_BIN 不可用/)
  assert.equal(damagedOpenRig.actionId, undefined)

  const unsupported = await runDoctor({
    manager: fixture.manager({ manifest: testRuntimeManifest({ supported: false }) }),
    ...options,
  })
  const unsupportedOpenRig = findCheck(unsupported, 'openrig')
  assert.equal(unsupportedOpenRig.status, 'blocked')
  assert.match(unsupportedOpenRig.message, /不支持受管自动安装/)
  assert.equal(unsupportedOpenRig.actionId, undefined)
})

test('doctor reports future integration checks as unknown and does not write to disk', async (context) => {
  const fixture = createRuntimeFixture(context)
  const report = await runDoctor({
    manager: fixture.manager(),
    monitor: async () => monitor('running'),
    probeRuntime: async () => [],
    writable: () => true,
    nodeVersion: '22.13.0',
  })

  for (const id of ['agent-auth', 'provider-config', 'model-catalog']) {
    assert.equal(findCheck(report, id).status, 'unknown')
  }
  assert.deepEqual(readdirSync(fixture.root), [])
  assert.equal(existsSync(fixture.paths.tools), false)
  assert.equal(report.status, 'blocked')
})

test('doctor uses injected tool probes to distinguish required and optional tools', async (context) => {
  const fixture = createRuntimeFixture(context)
  const manifest = testRuntimeManifest()
  manifest.tools = [
    { id: 'git', command: 'git', minimumVersion: '2.20.0', required: true },
    { id: 'tmux', command: 'tmux', minimumVersion: '3.0.0', required: false },
  ]

  const report = await runDoctor({
    manager: fixture.manager({ manifest }),
    monitor: async () => monitor('running'),
    probeTool: async (command) => {
      if (command === 'git') return 'git version 2.40.1'
      throw new Error('simulated missing tmux')
    },
    probeRuntime: async () => ['terminal'],
    writable: () => true,
    nodeVersion: '22.13.0',
  })

  assert.equal(findCheck(report, 'tool-git').status, 'ok')
  assert.equal(findCheck(report, 'tool-tmux').status, 'warning')
  assert.equal(findCheck(report, 'runtimes').status, 'warning')
})
