import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildApp } from '../server/app.ts'

test('studio API persists drafts across server restarts, enforces same-origin writes and rejects terminal dispatch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-api-'))
  const path = join(root, 'workspace')
  mkdirSync(path)
  writeFileSync(join(path, 'project.yaml'), 'schema: openrig.project/v0alpha1\nkind: project')
  Object.assign(process.env, {
    OPENRIG_HOME: root,
    RIGWEB_ROOTS: root,
    RIGWEB_DATA: root,
    RIG_BIN: '/nonexistent',
  })
  const host = 'localhost:4173'
  let app = await buildApp(4173)
  try {
    const initial = await app.inject({ url: '/api/dashboard', headers: { host } })
    const headers = {
      host,
      origin: 'http://' + host,
      cookie: initial.headers['set-cookie']!.toString().split(';')[0],
      'x-csrf-token': initial.json().csrf,
    }
    const response = await app.inject({
      url: '/api/projects',
      method: 'POST',
      headers,
      payload: {
        opId: randomUUID(),
        name: 'Site',
        path,
        runtime: 'terminal',
        rigName: 'site',
        launch: false,
        register: true,
      },
    })
    assert.equal(response.statusCode, 202)
    const url = '/api/projects/' + response.json().id + '/studio'
    const payload = {
      id: randomUUID(),
      brief: '测试',
      criteria: '通过',
      minutes: 10,
      team: 'compact',
      mode: 'auto',
      repairs: 0,
      concurrency: 1,
      start: false,
    }
    for (const address of [url, url + '/' + payload.id + '/action']) {
      assert.equal(
        (
          await app.inject({
            url: address,
            method: 'POST',
            payload,
            headers: { ...headers, origin: 'https://other.invalid' },
          })
        ).statusCode,
        403,
      )
    }
    assert.equal((await app.inject({ url, method: 'POST', headers, payload })).json().state, 'draft')
    assert.equal(
      (await app.inject({ url, method: 'POST', headers, payload: { ...payload, start: true } }))
        .statusCode,
      400,
    )
    await app.close()
    app = await buildApp(4173)
    const view = await app.inject({ url, headers: { host } })
    assert.equal(view.statusCode, 200)
    assert.equal(view.json().runs[0].brief, payload.brief)
    assert.equal(view.json().readiness.ok, false)
    assert.equal(view.json().runs[0].state, 'draft')
    assert.equal(view.json().runs[0].steps.length, 0)
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})
