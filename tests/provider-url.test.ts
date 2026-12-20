import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeProviderUrl, providerEndpoint } from '../server/provider-url.ts'

test('provider URLs preserve their base path and remove redundant separators and default ports', () => {
  assert.equal(normalizeProviderUrl('https://EXAMPLE.test:443/proxy///'), 'https://example.test/proxy')
  assert.equal(normalizeProviderUrl('http://localhost:80/'), 'http://localhost')
  assert.equal(normalizeProviderUrl('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1')
  assert.equal(normalizeProviderUrl('http://[::1]:11434/v1'), 'http://[::1]:11434/v1')
})

test('provider URLs require explicit confirmation for remote plaintext HTTP', () => {
  assert.throws(
    () => normalizeProviderUrl('http://relay.example.test/v1'),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === 'insecure_http',
  )
  assert.equal(
    normalizeProviderUrl('http://relay.example.test/v1', true),
    'http://relay.example.test/v1',
  )
})

test('provider URLs reject embedded credentials, query strings, fragments and unsupported schemes', () => {
  const inputs = [
    'https://user:key@relay.example.test/v1',
    'https://relay.example.test/v1?api_key=secret',
    'https://relay.example.test/v1#fragment',
    'ftp://relay.example.test/v1',
    'not a url',
    '',
  ]
  for (const input of inputs) {
    assert.throws(
      () => normalizeProviderUrl(input),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'invalid_url',
      input,
    )
  }
})

test('provider endpoints append protocol paths without dropping a reverse-proxy prefix', () => {
  assert.equal(providerEndpoint('https://relay.test/gateway/v1', 'models').href, 'https://relay.test/gateway/v1/models')
  assert.equal(
    providerEndpoint('https://relay.test/gateway/v1', 'chat/completions').href,
    'https://relay.test/gateway/v1/chat/completions',
  )
})
