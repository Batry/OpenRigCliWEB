import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TokenProxyServer } from '../server/tokeneater/proxy.ts'
import { UsageLedger } from '../server/tokeneater/usage-ledger.ts'

const snapshot = {
  id: 'provider-test',
  protocol: 'openai-compatible' as const,
  baseUrl: 'https://upstream.example.test/v1',
  displayName: 'Test',
  revision: 1,
  credentialRevision: 1,
}

function fixtureLedger() {
  return new UsageLedger(join(mkdtempSync(join(tmpdir(), 'token-proxy-')), 'usage.sqlite'))
}

test('token proxy repairs tool pairing, compresses, forwards credentials and records usage', async () => {
  const ledger = fixtureLedger()
  let captured: { url: string; headers: Record<string, string>; bodyText: string } | undefined
  const proxy = new TokenProxyServer({
    providers: {
      runtimeSnapshot: async (id, providerRevision, credentialRevision) => {
        assert.equal(id, 'provider-test')
        assert.equal(providerRevision, 1)
        assert.equal(credentialRevision, 2)
        return snapshot
      },
      runtimeSecret: async () => 'sk-secret-test',
    },
    ledger,
    compression: { enabled: true, instructions: [{ regex: ['PELICAN_鹈鹕'] }] },
    fetchImpl: async (input, init) => {
      captured = {
        url: String(input),
        headers: init?.headers as Record<string, string>,
        bodyText: init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : String(init?.body ?? ''),
      }
      return new Response(JSON.stringify({
        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  const info = await proxy.start()
  try {
    const body = JSON.stringify({
      model: 'm1',
      messages: [
        { role: 'user', content: 'PELICAN_鹈鹕' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        { role: 'user', content: 'final' },
      ],
    })
    const response = await fetch(
      `${info.baseUrlFor('provider-test', 1, 2)}/chat/completions`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body },
    )
    assert.equal(response.status, 200)
    assert.equal(captured?.url, 'https://upstream.example.test/v1/chat/completions')
    assert.equal(captured?.headers.authorization, 'Bearer sk-secret-test')
    const forwarded = JSON.parse(captured!.bodyText) as { messages: Array<Record<string, unknown>> }
    assert.equal(forwarded.messages[0].content, 'TAG_1_')
    assert.equal((forwarded.messages[1] as { tool_calls: Array<{ id: string }> }).tool_calls[0].id, 'c1')
    assert.equal((forwarded.messages[2] as { content: string }).content, 'ok')
    assert.equal(ledger.summary('provider:provider-test').realTotalTokens, 7)
  } finally {
    await proxy.close()
    ledger.close()
  }
})

test('token proxy forwards model lists and rejects a mismatched provider identity', async () => {
  const proxy = new TokenProxyServer({
    providers: {
      runtimeSnapshot: async (id) => {
        if (id !== 'provider-test') throw new Error('not found')
        return snapshot
      },
      runtimeSecret: async () => 'sk-secret-test',
    },
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  const info = await proxy.start()
  try {
    const ok = await fetch(`${info.baseUrlFor('provider-test', 1, 2)}/v1/models`)
    assert.equal(ok.status, 200)
    const bad = await fetch(`${info.baseUrlFor('provider-other', 1, 2)}/v1/models`)
    assert.equal(bad.status, 401)
  } finally {
    await proxy.close()
  }
})

test('token proxy streams SSE responses and records the final usage chunk', async () => {
  const ledger = fixtureLedger()
  const proxy = new TokenProxyServer({
    providers: {
      runtimeSnapshot: async () => snapshot,
      runtimeSecret: async () => 'sk-secret-test',
    },
    ledger,
    fetchImpl: async () => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
          controller.enqueue(encoder.encode('data: {"usage":{"prompt_tokens":6,"completion_tokens":2,"total_tokens":8}}\n\n'))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const info = await proxy.start()
  try {
    const response = await fetch(`${info.baseUrlFor('provider-test', 1, 2)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hello' }] }),
    })
    const text = await response.text()
    assert.equal(response.status, 200)
    assert.match(text, /data: \[DONE\]/)
    assert.equal(ledger.summary('provider:provider-test').realTotalTokens, 8)
  } finally {
    await proxy.close()
    ledger.close()
  }
})

test('token proxy forwards upstream 429 status and body without swallowing the retry hint', async () => {
  const proxy = new TokenProxyServer({
    providers: {
      runtimeSnapshot: async () => snapshot,
      runtimeSecret: async () => 'sk-secret-test',
    },
    fetchImpl: async () => new Response(JSON.stringify({ error: 'rate limited' }), {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': '30',
      },
    }),
  })
  const info = await proxy.start()
  try {
    const response = await fetch(`${info.baseUrlFor('provider-test', 1, 2)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '30')
    assert.match(await response.text(), /rate limited/)
  } finally {
    await proxy.close()
  }
})

