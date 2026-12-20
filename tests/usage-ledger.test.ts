import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { UsageLedger } from '../server/tokeneater/usage-ledger.ts'

const ledgerFile = () => join(mkdtempSync(join(tmpdir(), 'usage-ledger-')), 'usage.sqlite')

test('usage ledger records idempotently and keeps unknown separate from zero', () => {
  const file = ledgerFile()
  const ledger = new UsageLedger(file)
  const base = {
    subscriptionKey: 'sub-1',
    requestId: 'req-1',
    providerId: 'p1',
    model: 'm1',
    runId: 'run-1',
    nodeId: 'node-1',
    attemptId: 'attempt-1',
    recordedAt: '2026-12-19T00:00:00.000Z',
  }
  const first = ledger.record({
    ...base,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, confidence: 'real' },
    costUsd: 0.0001,
  })
  assert.equal(first.inserted, true)
  const replay = ledger.record({
    ...base,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, confidence: 'real' },
    costUsd: 0.0001,
  })
  assert.equal(replay.inserted, false)
  assert.throws(
    () => ledger.record({ ...base, usage: { inputTokens: 99, outputTokens: 5, totalTokens: 104, confidence: 'real' } }),
    /请求编号已用于不同记录/,
  )
  ledger.record({
    ...base,
    requestId: 'req-unknown',
    usage: { confidence: 'unknown' },
  })
  const summary = ledger.summary('sub-1')
  assert.equal(summary.requestCount, 2)
  assert.equal(summary.realInputTokens, 10)
  assert.equal(summary.unknownRequestCount, 1)
  assert.equal(summary.costUsd, 0.0001)
  ledger.close()
})

test('usage ledger rejects invalid usage and survives reopen', () => {
  const file = ledgerFile()
  const ledger = new UsageLedger(file)
  assert.throws(
    () => ledger.record({
      subscriptionKey: 'sub',
      requestId: 'req',
      providerId: 'p',
      model: 'm',
      usage: { confidence: 'unknown', inputTokens: -1 },
    }),
    /用量记录无效/,
  )
  ledger.record({
    subscriptionKey: 'sub',
    requestId: 'ok',
    providerId: 'p',
    model: 'm',
    usage: { inputTokens: 3, outputTokens: 4, confidence: 'estimated' },
  })
  ledger.close()
  const reopened = new UsageLedger(file)
  assert.equal(reopened.get('sub', 'ok')?.usage.confidence, 'estimated')
  reopened.close()
})

