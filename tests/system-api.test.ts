import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildApp } from '../server/app.ts'
import { runtimeRevision } from '../server/runtime-manifest.ts'
import type { DoctorReport } from '../shared/types.ts'
import { createRuntimeFixture } from './runtime-fixture.ts'

const host = 'localhost:4173'

test('system API exposes doctor and sends CSRF-protected installs through the shared manager', async (context) => {
  const fixture = createRuntimeFixture(context)
  const manager = fixture.manager()
  const expected: DoctorReport = {
    status: 'warning',
    checkedAt: '2026-12-19T00:00:00.000Z',
    checks: [{ id: 'injected', area: '测试', status: 'warning', message: 'injected doctor' }],
  }
  let doctorCalls = 0
  const app = await buildApp(4173, {
    manager,
    doctor: async () => {
      doctorCalls += 1
      return expected
    },
  })

  try {
    const doctor = await app.inject({ url: '/api/doctor', headers: { host } })
    assert.equal(doctor.statusCode, 200)
    assert.deepEqual(doctor.json(), expected)
    assert.equal(doctorCalls, 1)

    const dashboard = await app.inject({ url: '/api/dashboard', headers: { host } })
    assert.equal(dashboard.statusCode, 200)
    assert.equal(fixture.calls.installs, 0)
    const cookie = dashboard.headers['set-cookie']!.toString().split(';')[0]
    const headers = {
      host,
      origin: `http://${host}`,
      cookie,
      'x-csrf-token': dashboard.json().csrf,
    }

    const rejected = await app.inject({ method: 'POST', url: '/api/openrig/install', headers: { host } })
    assert.equal(rejected.statusCode, 403)
    assert.equal(fixture.calls.installs, 0)

    const installed = await app.inject({ method: 'POST', url: '/api/openrig/install', headers })
    assert.equal(installed.statusCode, 200)
    assert.deepEqual(installed.json(), {
      ok: true,
      installed: true,
      reused: false,
      source: 'managed',
      version: '1.2.3',
      executable: installed.json().executable,
      revision: runtimeRevision(fixture.manifest, manager.target),
    })
    assert.equal(typeof installed.json().executable, 'string')
    assert.equal(fixture.calls.downloads, 1)
    assert.equal(fixture.calls.installs, 1)
  } finally {
    await app.close()
  }
})

test('a damaged RIG_BIN never triggers automatic installation during startup or API use', async (context) => {
  const fixture = createRuntimeFixture(context)
  const missing = join(fixture.root, 'missing-rig')
  const manager = fixture.manager({ env: { PATH: '', RIG_BIN: missing } })
  const app = await buildApp(4173, { manager })

  try {
    assert.equal(fixture.calls.downloads, 0)
    assert.equal(fixture.calls.installs, 0)
    assert.equal(existsSync(join(fixture.paths.tools, 'install.json')), false)

    const dashboard = await app.inject({ url: '/api/dashboard', headers: { host } })
    assert.equal(dashboard.statusCode, 200)
    assert.equal(dashboard.json().cli, '')
    assert.equal(dashboard.json().version, '不可用')

    const doctor = await app.inject({ url: '/api/doctor', headers: { host } })
    assert.equal(doctor.statusCode, 200)
    const openRig = doctor.json().checks.find((check: { id: string }) => check.id === 'openrig')
    assert.equal(openRig.status, 'blocked')
    assert.match(openRig.message, /RIG_BIN 不可用/)
    assert.equal(openRig.actionId, undefined)

    const headers = {
      host,
      origin: `http://${host}`,
      cookie: dashboard.headers['set-cookie']!.toString().split(';')[0],
      'x-csrf-token': dashboard.json().csrf,
    }
    const install = await app.inject({ method: 'POST', url: '/api/openrig/install', headers })
    assert.equal(install.statusCode, 400)
    assert.equal(fixture.calls.downloads, 0)
    assert.equal(fixture.calls.installs, 0)
  } finally {
    await app.close()
  }
})
