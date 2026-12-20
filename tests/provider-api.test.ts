import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildApp } from '../server/app.ts'
import { ProviderAdapterRegistry } from '../server/provider-adapters.ts'
import { adapterHarness, memoryCredentialStore } from './provider-fixture.ts'
import { createRuntimeFixture } from './runtime-fixture.ts'

const host = 'localhost:4173'

function filesUnder(root: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(path))
    else files.push(path)
  }
  return files
}

test('provider API manages both protocols, revisions, catalogs and credentials without returning secrets', async (context) => {
  const runtime = createRuntimeFixture(context)
  const { store: credentials, values } = memoryCredentialStore()
  const harness = adapterHarness('openai-compatible')
  harness.onList(async (provider) =>
    provider.baseUrl.includes('next')
      ? [{ id: 'next-model', displayName: 'Next Model' }]
      : [{ id: 'model-alpha', displayName: 'Alpha Model' }],
  )
  const app = await buildApp(4173, {
    manager: runtime.manager(),
    credentials,
    providerAdapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  const responses: string[] = []
  const firstKey = 'sk-test-only-http-first'
  const secondKey = 'sk-test-only-http-second'
  try {
    const dashboard = await app.inject({ url: '/api/dashboard', headers: { host } })
    assert.equal(dashboard.statusCode, 200)
    const mutationHeaders = {
      host,
      origin: `http://${host}`,
      cookie: dashboard.headers['set-cookie']!.toString().split(';')[0],
      'x-csrf-token': dashboard.json().csrf,
    }
    const send = async (
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: string,
      payload?: unknown,
      extra: Record<string, string> = {},
    ) => {
      const response = await app.inject({
        method,
        url,
        headers: { ...mutationHeaders, ...extra },
        ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      })
      responses.push(response.body)
      return response
    }
    const read = async (url: string) => {
      const response = await app.inject({ url, headers: { host } })
      responses.push(response.body)
      return response
    }

    const empty = await read('/api/providers')
    assert.equal(empty.statusCode, 200)
    assert.deepEqual(empty.json().providers, [])
    assert.equal(empty.json().credentialStore.available, true)

    const createdResponse = await send('POST', '/api/providers', {
      displayName: 'API Provider',
      protocol: 'openai-compatible',
      baseUrl: 'https://first.example.test/v1',
    })
    assert.equal(createdResponse.statusCode, 200)
    const created = createdResponse.json()
    assert.equal(created.revision, '1')
    assert.equal(created.credential.configured, false)
    assert.equal((await read(`/api/providers/${created.id}`)).json().displayName, 'API Provider')

    const savedResponse = await send(
      'PUT',
      `/api/providers/${created.id}/credential`,
      { apiKey: firstKey },
      { 'if-match': 'W/"1"' },
    )
    assert.equal(savedResponse.statusCode, 200)
    const saved = savedResponse.json()
    assert.equal(saved.revision, '2')
    assert.equal(saved.credential.configured, true)
    assert.equal(saved.credential.revision, 1)
    assert.equal(values.get(`provider/${created.id}`), firstKey)

    const metadataResponse = await send('POST', `/api/providers/${created.id}/test`, {
      kind: 'metadata',
    })
    assert.equal(metadataResponse.statusCode, 200)
    assert.deepEqual(metadataResponse.json(), {
      ok: true,
      kind: 'metadata',
      code: 'ok',
      message: '连接成功，发现 1 个模型',
      modelCount: 1,
    })
    assert.equal(harness.calls.model.length, 0)
    assert.equal((await read(`/api/providers/${created.id}/models?query=alpha`)).json().models.length, 1)

    const manualResponse = await send(
      'POST',
      `/api/providers/${created.id}/models`,
      { modelId: 'manual-model' },
      { 'if-match': `"${saved.revision}"` },
    )
    assert.equal(manualResponse.statusCode, 200)
    assert.deepEqual(
      manualResponse.json().models.map((model: { id: string }) => model.id),
      ['model-alpha', 'manual-model'],
    )

    const updatedResponse = await send('PATCH', `/api/providers/${created.id}`, {
      revision: saved.revision,
      baseUrl: 'https://next.example.test/v1',
    })
    assert.equal(updatedResponse.statusCode, 200)
    const updated = updatedResponse.json()
    assert.equal(updated.revision, '3')
    assert.equal(updated.baseUrl, 'https://next.example.test/v1')
    const invalidated = await read(`/api/providers/${created.id}/models`)
    assert.deepEqual(invalidated.json().models.map((model: { id: string }) => model.id), ['manual-model'])
    assert.equal(invalidated.json().stale, true)

    const refreshedResponse = await send('POST', `/api/providers/${created.id}/models/refresh`)
    assert.equal(refreshedResponse.statusCode, 200)
    assert.deepEqual(
      refreshedResponse.json().models.map((model: { id: string }) => model.id),
      ['next-model', 'manual-model'],
    )

    const replacedResponse = await send(
      'PUT',
      `/api/providers/${created.id}/credential`,
      { apiKey: secondKey },
      { 'if-match': updated.revision },
    )
    assert.equal(replacedResponse.statusCode, 200)
    const replaced = replacedResponse.json()
    assert.equal(replaced.revision, '4')
    assert.equal(replaced.credential.revision, 2)
    assert.equal(values.get(`provider/${created.id}`), secondKey)

    const modelTest = await send('POST', `/api/providers/${created.id}/test`, {
      kind: 'model',
      model: 'next-model',
    })
    assert.equal(modelTest.statusCode, 200)
    assert.equal(modelTest.json().ok, true)
    assert.equal(harness.calls.model.length, 1)
    assert.equal(harness.calls.model[0].modelId, 'next-model')

    const conflict = await send('PATCH', `/api/providers/${created.id}`, {
      revision: updated.revision,
      displayName: 'Stale Write',
    })
    assert.equal(conflict.statusCode, 409)
    assert.equal(conflict.json().code, 'conflict')
    assert.equal(conflict.json().revision, replaced.revision)
    assert.equal((await read(`/api/providers/${created.id}`)).json().displayName, 'API Provider')

    const deletedCredential = await send(
      'DELETE',
      `/api/providers/${created.id}/credential`,
      undefined,
      { 'if-match': `W/"${replaced.revision}"` },
    )
    assert.equal(deletedCredential.statusCode, 200)
    const withoutCredential = deletedCredential.json()
    assert.equal(withoutCredential.revision, '5')
    assert.equal(withoutCredential.credential.configured, false)
    assert.equal(values.has(`provider/${created.id}`), false)

    const refusedRefresh = await send('POST', `/api/providers/${created.id}/models/refresh`)
    assert.equal(refusedRefresh.statusCode, 400)
    assert.equal(refusedRefresh.json().code, 'credential_missing')

    const removed = await send('DELETE', `/api/providers/${created.id}`, undefined, {
      'if-match': withoutCredential.revision,
    })
    assert.equal(removed.statusCode, 200)
    assert.deepEqual(removed.json(), { ok: true })
    const missing = await read(`/api/providers/${created.id}`)
    assert.equal(missing.statusCode, 404)
    assert.equal(missing.json().code, 'not_found')

    const visible = responses.join('\n')
    assert.equal(visible.includes(firstKey), false)
    assert.equal(visible.includes(secondKey), false)
    for (const file of filesUnder(runtime.root)) {
      const contents = readFileSync(file)
      assert.equal(contents.includes(Buffer.from(firstKey)), false, file)
      assert.equal(contents.includes(Buffer.from(secondKey)), false, file)
    }
  } finally {
    await app.close()
  }
})

test('provider mutations require a loopback host, same origin, session cookie and matching CSRF token', async (context) => {
  const runtime = createRuntimeFixture(context)
  const { store: credentials } = memoryCredentialStore()
  const harness = adapterHarness('openai-compatible')
  const app = await buildApp(4173, {
    manager: runtime.manager(),
    credentials,
    providerAdapters: new ProviderAdapterRegistry([harness.adapter]),
  })
  try {
    const forbiddenHost = await app.inject({
      url: '/api/providers',
      headers: { host: 'localhost:4173.evil.test' },
    })
    assert.equal(forbiddenHost.statusCode, 403)

    const dashboard = await app.inject({ url: '/api/dashboard', headers: { host } })
    const cookie = dashboard.headers['set-cookie']!.toString().split(';')[0]
    const csrf = dashboard.json().csrf as string
    const second = await app.inject({ url: '/api/dashboard', headers: { host } })
    const secondCsrf = second.json().csrf as string
    const valid = {
      host,
      origin: `http://${host}`,
      cookie,
      'x-csrf-token': csrf,
    }
    const crossSiteRead = await app.inject({
      url: '/api/providers',
      headers: { host, origin: 'https://attacker.example.test' },
    })
    assert.equal(crossSiteRead.statusCode, 403)

    const deniedHeaders: Record<string, string>[] = [
      { origin: valid.origin, 'x-csrf-token': valid['x-csrf-token'], host },
      { cookie: valid.cookie, 'x-csrf-token': valid['x-csrf-token'], host },
      { ...valid, origin: 'https://attacker.example.test' },
      { ...valid, 'x-csrf-token': 'invalid' },
      { ...valid, 'x-csrf-token': secondCsrf },
      { ...valid, host: '127.0.0.1:4174' },
    ]
    for (const headers of deniedHeaders) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/providers',
        headers,
        payload: {
          displayName: 'Denied',
          protocol: 'openai-compatible',
          baseUrl: 'https://denied.example.test/v1',
          apiKey: 'sk-test-only-denied-request',
        },
      })
      assert.equal(response.statusCode, 403)
      assert.equal(response.body.includes('sk-test-only-denied-request'), false)
    }
    const providers = await app.inject({ url: '/api/providers', headers: { host } })
    assert.deepEqual(providers.json().providers, [])
    assert.equal(harness.calls.list.length, 0)
  } finally {
    await app.close()
  }
})
