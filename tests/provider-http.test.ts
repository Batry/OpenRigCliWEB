import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AnthropicCompatibleAdapter,
  OpenAICompatibleAdapter,
} from '../server/provider-adapters.ts'
import { ProviderError } from '../server/provider-url.ts'
import { storedProvider } from './provider-fixture.ts'

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

function json(value: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function expectProviderError(code: string, extra: (error: ProviderError) => void = () => {}) {
  return (error: unknown) => {
    assert.ok(error instanceof ProviderError)
    assert.equal(error.code, code)
    extra(error)
    return true
  }
}

test('OpenAI and Anthropic adapters use protocol-specific model paths and authentication headers', async () => {
  const cases = [
    {
      protocol: 'openai-compatible' as const,
      adapter: (fetcher: FetchLike) => new OpenAICompatibleAdapter({ fetch: fetcher }),
      check(headers: Headers) {
        assert.equal(headers.get('authorization'), 'Bearer sk-test-only-protocol')
        assert.equal(headers.get('x-api-key'), null)
      },
    },
    {
      protocol: 'anthropic-compatible' as const,
      adapter: (fetcher: FetchLike) => new AnthropicCompatibleAdapter({ fetch: fetcher }),
      check(headers: Headers) {
        assert.equal(headers.get('x-api-key'), 'sk-test-only-protocol')
        assert.equal(headers.get('anthropic-version'), '2023-06-01')
        assert.equal(headers.get('authorization'), null)
      },
    },
  ]

  for (const entry of cases) {
    let request: RequestInit | undefined
    let url = ''
    const fetcher: FetchLike = async (input, init) => {
      url = new URL(input).href
      request = init
      return json({ data: [{ id: 'model-a', display_name: 'Model A', context_window: 128000 }] })
    }
    const provider = storedProvider({
      protocol: entry.protocol,
      catalogAdapter:
        entry.protocol === 'openai-compatible' ? 'openai-models-v1' : 'anthropic-models-v1',
    })
    const models = await entry.adapter(fetcher).listModels(provider, 'sk-test-only-protocol')
    assert.equal(url, 'https://provider.test/v1/models')
    assert.equal(request?.method, 'GET')
    entry.check(new Headers(request?.headers))
    assert.deepEqual(models, [
      { id: 'model-a', displayName: 'Model A', contextWindow: 128000 },
    ])
  }
})

test('model discovery follows pagination, deduplicates models and normalizes optional fields', async () => {
  const requests: URL[] = []
  const fetcher: FetchLike = async (input) => {
    const url = new URL(input)
    requests.push(url)
    if (!url.searchParams.has('after')) {
      return json({
        data: [
          {
            id: 'model-a',
            name: 'First',
            context_length: 64000,
            max_completion_tokens: 4096,
            capabilities: ['tools', 'tools', ' vision '],
            vendor_flag: true,
          },
        ],
        has_more: true,
        last_id: 'cursor-1',
      })
    }
    return json({
      data: [
        { id: 'model-a', display_name: 'Duplicate' },
        { id: 'model-b', display_name: 'Second' },
      ],
      has_more: false,
    })
  }
  const models = await new OpenAICompatibleAdapter({ fetch: fetcher }).listModels(
    storedProvider(),
    'sk-test-only-pagination',
  )

  assert.equal(requests.length, 2)
  assert.equal(requests[1].searchParams.get('after'), 'cursor-1')
  assert.deepEqual(models, [
    {
      id: 'model-a',
      displayName: 'First',
      contextWindow: 64000,
      maxOutputTokens: 4096,
      capabilities: ['tools', 'vision'],
      metadata: { version: 1, value: { vendor_flag: true } },
    },
    { id: 'model-b', displayName: 'Second' },
  ])
})

test('model discovery stops unsafe or malformed pagination', async () => {
  const duplicate: FetchLike = async (input) =>
    new URL(input).searchParams.has('after')
      ? json({ data: [], has_more: true, next_cursor: 'same' })
      : json({ data: [], has_more: true, next_cursor: 'same' })
  await assert.rejects(
    new OpenAICompatibleAdapter({ fetch: duplicate }).listModels(storedProvider(), 'key'),
    expectProviderError('protocol_mismatch'),
  )

  await assert.rejects(
    new OpenAICompatibleAdapter({
      fetch: async () => json({ data: [], has_more: true }),
    }).listModels(storedProvider(), 'key'),
    expectProviderError('protocol_mismatch'),
  )

  await assert.rejects(
    new OpenAICompatibleAdapter({
      maxPages: 2,
      fetch: async () => json({ data: [], has_more: true, next_cursor: 'next' }),
    }).listModels(storedProvider(), 'key'),
    expectProviderError('protocol_mismatch'),
  )

  await assert.rejects(
    new OpenAICompatibleAdapter({
      fetch: async () => json({ data: [{ id: 'invalid\u0000model' }] }),
    }).listModels(storedProvider(), 'key'),
    expectProviderError('protocol_mismatch'),
  )
})

test('provider HTTP errors are classified without automatic retries', async () => {
  const cases: {
    status: number
    headers?: HeadersInit
    kind?: 'models' | 'model'
    code: string
    retryAfter?: number
  }[] = [
    { status: 401, code: 'auth_failed' },
    { status: 403, code: 'permission_denied' },
    { status: 404, code: 'catalog_unavailable' },
    { status: 404, kind: 'model', code: 'model_not_found' },
    { status: 400, code: 'protocol_mismatch' },
    { status: 422, kind: 'model', code: 'parameter_unsupported' },
    { status: 429, headers: { 'retry-after': '17' }, code: 'rate_limited', retryAfter: 17 },
    { status: 429, headers: { 'retry-after': '999999' }, code: 'rate_limited', retryAfter: 86400 },
    { status: 503, code: 'upstream_failed' },
  ]
  for (const entry of cases) {
    let calls = 0
    const fetcher: FetchLike = async () => {
      calls += 1
      return new Response('failure body that must not be parsed', {
        status: entry.status,
        headers: entry.headers,
      })
    }
    const adapter = new OpenAICompatibleAdapter({ fetch: fetcher })
    const action = entry.kind === 'model'
      ? adapter.testModel(storedProvider(), 'sk-test-only-error', 'model-a')
      : adapter.listModels(storedProvider(), 'sk-test-only-error')
    await assert.rejects(
      action,
      expectProviderError(entry.code, (error) => assert.equal(error.retryAfter, entry.retryAfter)),
    )
    assert.equal(calls, 1, `status ${entry.status}`)
  }
})

test('GET redirects keep authentication only for the same origin while POST redirects are blocked', async () => {
  const seen: { url: string; headers: Headers }[] = []
  const responses = [
    new Response(null, { status: 302, headers: { location: '/gateway/models' } }),
    new Response(null, { status: 302, headers: { location: 'https://other.test/models' } }),
    json({ data: [] }),
  ]
  const fetcher: FetchLike = async (input, init) => {
    seen.push({ url: new URL(input).href, headers: new Headers(init?.headers) })
    return responses.shift()!
  }
  await new OpenAICompatibleAdapter({ fetch: fetcher }).listModels(
    storedProvider({ baseUrl: 'https://provider.test/v1' }),
    'sk-test-only-redirect',
  )
  assert.deepEqual(seen.map((entry) => entry.url), [
    'https://provider.test/v1/models',
    'https://provider.test/gateway/models',
    'https://other.test/models',
  ])
  assert.equal(seen[0].headers.get('authorization'), 'Bearer sk-test-only-redirect')
  assert.equal(seen[1].headers.get('authorization'), 'Bearer sk-test-only-redirect')
  assert.equal(seen[2].headers.get('authorization'), null)
  assert.equal(seen[2].headers.get('accept'), 'application/json')

  let postCalls = 0
  const postFetcher: FetchLike = async () => {
    postCalls += 1
    return new Response(null, { status: 307, headers: { location: 'https://other.test/messages' } })
  }
  await assert.rejects(
    new AnthropicCompatibleAdapter({ fetch: postFetcher }).testModel(
      storedProvider({ protocol: 'anthropic-compatible', catalogAdapter: 'anthropic-models-v1' }),
      'sk-test-only-redirect',
      'model-a',
    ),
    expectProviderError('redirect_blocked'),
  )
  assert.equal(postCalls, 1)
})

test('only an explicit model test sends a minimal generation request', async () => {
  const requests: { url: string; method: string; body?: unknown; headers: Headers }[] = []
  const fetcher: FetchLike = async (input, init) => {
    requests.push({
      url: new URL(input).href,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: new Headers(init?.headers),
    })
    if (String(input).endsWith('/models')) return json({ data: [{ id: 'model-a' }] })
    return json({ choices: [{ message: { content: 'OK' } }] })
  }
  const adapter = new OpenAICompatibleAdapter({ fetch: fetcher })
  const provider = storedProvider()
  await adapter.listModels(provider, 'sk-test-only-generation')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'GET')

  await adapter.testModel(provider, 'sk-test-only-generation', 'model-a')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url, 'https://provider.test/v1/chat/completions')
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].headers.get('authorization'), 'Bearer sk-test-only-generation')
  assert.deepEqual(requests[1].body, {
    model: 'model-a',
    max_tokens: 1,
    stream: false,
    messages: [{ role: 'user', content: 'Reply with OK.' }],
  })
})

test('model timeout is outcome-unknown and is not retried; network failures are classified', async () => {
  let calls = 0
  const timeoutFetch: FetchLike = async (_input, init) => {
    calls += 1
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), {
        once: true,
      })
    })
  }
  await assert.rejects(
    new OpenAICompatibleAdapter({ fetch: timeoutFetch, timeoutMs: 5 }).testModel(
      storedProvider(),
      'sk-test-only-timeout',
      'model-a',
    ),
    expectProviderError('timeout_outcome_unknown', (error) => assert.equal(error.statusCode, 504)),
  )
  assert.equal(calls, 1)

  const failures = [
    { code: 'ENOTFOUND', expected: 'dns_failed' },
    { code: 'CERT_HAS_EXPIRED', expected: 'tls_failed' },
    { code: 'ECONNRESET', expected: 'upstream_failed' },
  ]
  for (const failure of failures) {
    await assert.rejects(
      new OpenAICompatibleAdapter({
        fetch: async () => {
          throw Object.assign(new Error('network failure'), { code: failure.code })
        },
      }).listModels(storedProvider(), 'sk-test-only-network'),
      expectProviderError(failure.expected),
    )
  }
})

test('adapter enforces the response body size limit for declared and streamed bodies', async () => {
  await assert.rejects(
    new OpenAICompatibleAdapter({
      maxResponseBytes: 8,
      fetch: async () => json({ data: [{ id: 'too-large' }] }, 200, { 'content-length': '100' }),
    }).listModels(storedProvider(), 'key'),
    expectProviderError('protocol_mismatch'),
  )
  await assert.rejects(
    new OpenAICompatibleAdapter({
      maxResponseBytes: 8,
      fetch: async () => json({ data: [{ id: 'too-large' }] }),
    }).listModels(storedProvider(), 'key'),
    expectProviderError('protocol_mismatch'),
  )
})
