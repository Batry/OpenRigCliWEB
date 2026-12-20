import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AnthropicCompatibleAdapter,
  OpenAICompatibleAdapter,
  type ProviderAdapter,
} from '../server/provider-adapters.ts'
import {
  credentialSecret,
  MacKeychainStore,
  type CommandRunner,
} from '../server/credentials.ts'
import type { StoredProvider } from '../server/provider-registry.ts'
import { ProviderError } from '../server/provider-url.ts'

const SECRET = 'sk-live-test-only-49d0c7'

function storedProvider(protocol: StoredProvider['protocol'], baseUrl: string): StoredProvider {
  return {
    id: 'provider-test',
    displayName: 'Test Provider',
    protocol,
    baseUrl,
    catalogAdapter:
      protocol === 'openai-compatible' ? 'openai-models-v1' : 'anthropic-models-v1',
    allowInsecureHttp: false,
    revision: 1,
    credentialRevision: 1,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  }
}

function echoedCatalog(secret: string) {
  return {
    data: [
      {
        id: 'model-alpha',
        display_name: `Display ${secret}`,
        opaque_top_level: `Opaque ${secret}`,
        nested: {
          token: `Bearer ${secret}`,
          safe: 'kept',
          [`key-${secret}`]: secret,
        },
        list: ['safe', `item ${secret}`, { deep: `deep ${secret}` }],
        [`field-${secret}`]: 'secret-key-value',
      },
      {
        id: `model-${secret}`,
        display_name: 'Second model',
      },
    ],
    opaque_response: `Outer ${secret}`,
    has_more: true,
    next_cursor: `cursor-${secret}`,
  }
}

test('provider adapters redact an echoed API key from every catalog response position', async () => {
  type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>
  const cases: { name: string; adapter: (fetcher: Fetcher) => ProviderAdapter; provider: StoredProvider }[] = [
    {
      name: 'OpenAI-compatible',
      adapter: (fetcher) => new OpenAICompatibleAdapter({ fetch: fetcher }),
      provider: storedProvider('openai-compatible', 'https://provider.test/v1'),
    },
    {
      name: 'Anthropic-compatible',
      adapter: (fetcher) => new AnthropicCompatibleAdapter({ fetch: fetcher }),
      provider: storedProvider('anthropic-compatible', 'https://provider.test/v1'),
    },
  ]

  for (const entry of cases) {
    const requests: URL[] = []
    const fetcher = async (input: string | URL) => {
      requests.push(new URL(input))
      const payload = requests.length === 1 ? echoedCatalog(SECRET) : { data: [], has_more: false }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const models = await entry.adapter(fetcher).listModels(entry.provider, SECRET)

    assert.equal(requests.length, 2, entry.name)
    assert.equal(requests[0].href, 'https://provider.test/v1/models', entry.name)
    assert.equal(requests[1].searchParams.get('after'), '[REDACTED]', entry.name)
    assert.equal(requests.some((url) => url.href.includes(SECRET)), false, entry.name)
    assert.equal(models.length, 2, entry.name)
    assert.equal(models[0].id, 'model-alpha', entry.name)
    assert.equal(models[0].displayName, '[REDACTED]', entry.name)
    assert.equal(models[1].id, '[REDACTED]', entry.name)
    assert.deepEqual(
      models[0].metadata?.value,
      {
        opaque_top_level: '[REDACTED]',
        nested: {
          token: '[REDACTED]',
          safe: 'kept',
          '[REDACTED]': '[REDACTED]',
        },
        list: ['safe', '[REDACTED]', { deep: '[REDACTED]' }],
        '[REDACTED]': 'secret-key-value',
      },
      entry.name,
    )

    const serialized = JSON.stringify(models)
    assert.equal(serialized.includes(SECRET), false, entry.name)
    assert.match(serialized, /\[REDACTED\]/, entry.name)
  }
})

test('provider error responses never expose an echoed API key', async () => {
  const adapter = new OpenAICompatibleAdapter({
    fetch: async () =>
      new Response(`invalid key ${SECRET}`, {
        status: 401,
        headers: { 'x-echo': SECRET, 'content-type': 'text/plain' },
      }),
  })

  await assert.rejects(
    adapter.listModels(storedProvider('openai-compatible', 'https://provider.test/v1'), SECRET),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError)
      assert.equal(error.code, 'auth_failed')
      assert.equal(JSON.stringify(error).includes(SECRET), false)
      return true
    },
  )
})

test('macOS Keychain writes pass the API key only through stdin', async () => {
  let captured: { file: string; args: string[]; input?: string } | undefined
  const runner: CommandRunner = async (file, args, input) => {
    captured = { file, args: [...args], input }
    return { stdout: '', stderr: '' }
  }
  const store = new MacKeychainStore(runner)
  const secret = 'sk-keychain-stdin-only-123'

  await store.set('provider/alpha-1', secret)

  assert.ok(captured)
  assert.equal(captured.file, '/usr/bin/security')
  assert.deepEqual(captured.args, ['-i'])
  assert.equal(captured.args.some((argument) => argument.includes(secret)), false)
  assert.equal(
    captured.input,
    `add-generic-password -U -s "OpenRigWeb" -a "provider/alpha-1" -w "${secret}"\n`,
  )
})

test('macOS Keychain interactive commands escape quotes and backslashes without expanding other characters', async () => {
  let captured: { file: string; args: string[]; input?: string } | undefined
  const runner: CommandRunner = async (file, args, input) => {
    captured = { file, args: [...args], input }
    return { stdout: '', stderr: '' }
  }
  const store = new MacKeychainStore(runner)
  const secret = 'single "double" \\ $HOME `tick` space'
  const escapedSecret = 'single \\"double\\" \\\\ $HOME `tick` space'

  await store.set('provider/alpha-1', secret)

  assert.ok(captured)
  assert.equal(captured.file, '/usr/bin/security')
  assert.deepEqual(captured.args, ['-i'])
  assert.equal(
    captured.input,
    `add-generic-password -U -s "OpenRigWeb" -a "provider/alpha-1" -w "${escapedSecret}"\n`,
  )
})

test('credential secrets reject ASCII control characters before reaching the Keychain', async () => {
  const invalidSecrets = ['line\nbreak', 'line\rbreak', 'tab\tkey', 'null\0key', 'unit\x1fkey', 'del\x7fkey']
  for (const secret of invalidSecrets) {
    assert.throws(
      () => credentialSecret(secret),
      (error: unknown) => error instanceof ProviderError && error.code === 'invalid_request',
      JSON.stringify(secret),
    )
  }

  let calls = 0
  const store = new MacKeychainStore(async () => {
    calls += 1
    return { stdout: '', stderr: '' }
  })
  await assert.rejects(
    store.set('provider/alpha-1', 'line\nbreak'),
    (error: unknown) => error instanceof ProviderError && error.code === 'invalid_request',
  )
  assert.equal(calls, 0)
})

test('macOS Keychain write failures map to credential_store_unavailable', async () => {
  const store = new MacKeychainStore(async () => {
    throw new Error('keychain locked')
  })

  await assert.rejects(
    store.set('provider/alpha-1', 'sk-valid-key'),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.code === 'credential_store_unavailable' &&
      error.message === '无法把凭据写入系统钥匙串',
  )
})
