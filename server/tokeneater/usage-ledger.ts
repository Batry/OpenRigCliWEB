import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { NormalizedUsage } from './types.ts'

function text(value: unknown, maximum = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum || value.includes('\0'))
    throw new UsageLedgerError('文本字段无效', 'invalid_request')
  return value
}

function optionalText(value: unknown, maximum = 512) {
  return value === undefined ? undefined : text(value, maximum)
}

function iso(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function nonNegativeInteger(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= Number.MAX_SAFE_INTEGER
    ? Number(value)
    : Number.NaN
}

function validUsage(value: unknown): value is NormalizedUsage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const usage = value as Record<string, unknown>
  if (!['real', 'estimated', 'unknown'].includes(String(usage.confidence))) return false
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (usage[key] !== undefined && Number.isNaN(nonNegativeInteger(usage[key]))) return false
  }
  return true
}

export interface UsageLedgerInput {
  subscriptionKey: string
  requestId: string
  providerId: string
  model: string
  runId?: string
  nodeId?: string
  attemptId?: string
  recordedAt?: string
  usage: NormalizedUsage
  costUsd?: number
}

export interface UsageLedgerRecord extends Omit<UsageLedgerInput, 'usage' | 'recordedAt'> {
  recordedAt: string
  usage: NormalizedUsage
}

export interface UsageLedgerSummary {
  subscriptionKey: string
  requestCount: number
  realInputTokens: number
  realOutputTokens: number
  realTotalTokens: number
  estimatedInputTokens: number
  estimatedOutputTokens: number
  estimatedTotalTokens: number
  unknownRequestCount: number
  costUsd: number
}

export class UsageLedgerError extends Error {
  constructor(message: string, readonly code: 'conflict' | 'invalid_request' | 'closed') {
    super(message)
    this.name = 'UsageLedgerError'
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

export class UsageLedger {
  private readonly db: DatabaseSync
  private closed = false

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS usage_records (
        subscription_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT,
        attempt_id TEXT,
        usage_json TEXT NOT NULL,
        cost_usd REAL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (subscription_key, request_id)
      );
      CREATE INDEX IF NOT EXISTS usage_records_subscription ON usage_records(subscription_key, recorded_at);
    `)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /**
   * Idempotently record one usage event. Replaying the same request returns
   * the existing record; a different body under the same request ID conflicts.
   */
  record(input: UsageLedgerInput): { inserted: boolean; record: UsageLedgerRecord } {
    this.assertOpen()
    if (!text(input.subscriptionKey, 256))
      throw new UsageLedgerError('订阅键无效', 'invalid_request')
    if (!text(input.requestId, 256))
      throw new UsageLedgerError('请求编号无效', 'invalid_request')
    if (!text(input.providerId, 128) || !text(input.model, 300) || /\s/.test(input.model))
      throw new UsageLedgerError('供应商或模型无效', 'invalid_request')
    for (const key of ['runId', 'nodeId', 'attemptId'] as const) {
      if (optionalText(input[key], 256) === undefined && input[key] !== undefined)
        throw new UsageLedgerError('运行或尝试编号无效', 'invalid_request')
    }
    if (!validUsage(input.usage))
      throw new UsageLedgerError('用量记录无效', 'invalid_request')
    if (
      input.costUsd !== undefined &&
      (typeof input.costUsd !== 'number' || !Number.isFinite(input.costUsd) || input.costUsd < 0)
    )
      throw new UsageLedgerError('费用记录无效', 'invalid_request')
    const recordedAt = input.recordedAt ?? new Date().toISOString()
    if (!iso(recordedAt)) throw new UsageLedgerError('记录时间无效', 'invalid_request')

    const existing = this.get(input.subscriptionKey, input.requestId)
    if (existing) {
      const digest = this.digest({ ...input, recordedAt }, recordedAt)
      if (this.digest(existing, existing.recordedAt) !== digest)
        throw new UsageLedgerError('请求编号已用于不同记录', 'conflict')
      return { inserted: false, record: existing }
    }
    this.db.prepare(`INSERT INTO usage_records(
      subscription_key, request_id, provider_id, model, run_id, node_id, attempt_id,
      usage_json, cost_usd, recorded_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
      input.subscriptionKey,
      input.requestId,
      input.providerId,
      input.model,
      input.runId ?? null,
      input.nodeId ?? null,
      input.attemptId ?? null,
      JSON.stringify(input.usage),
      input.costUsd ?? null,
      recordedAt,
    )
    return { inserted: true, record: this.get(input.subscriptionKey, input.requestId)! }
  }

  get(subscriptionKey: string, requestId: string): UsageLedgerRecord | undefined {
    this.assertOpen()
    const row = this.db
      .prepare('SELECT * FROM usage_records WHERE subscription_key=? AND request_id=?')
      .get(subscriptionKey, requestId)
    if (!row) return undefined
    return this.rowToRecord(row as Record<string, unknown>)
  }

  list(subscriptionKey: string, limit = 200): UsageLedgerRecord[] {
    this.assertOpen()
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new UsageLedgerError('查询数量无效', 'invalid_request')
    return this.db
      .prepare('SELECT * FROM usage_records WHERE subscription_key=? ORDER BY recorded_at DESC LIMIT ?')
      .all(subscriptionKey, limit)
      .map((row) => this.rowToRecord(row as Record<string, unknown>))
  }

  listSubscriptions(): string[] {
    this.assertOpen()
    return this.db
      .prepare('SELECT DISTINCT subscription_key FROM usage_records ORDER BY subscription_key')
      .all()
      .map((row) => String((row as Record<string, unknown>).subscription_key))
  }

  summary(subscriptionKey: string): UsageLedgerSummary {
    const records = this.list(subscriptionKey, 1000)
    const summary: UsageLedgerSummary = {
      subscriptionKey,
      requestCount: records.length,
      realInputTokens: 0,
      realOutputTokens: 0,
      realTotalTokens: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      unknownRequestCount: 0,
      costUsd: 0,
    }
    for (const record of records) {
      const usage = record.usage
      if (usage.confidence === 'unknown') {
        summary.unknownRequestCount += 1
        continue
      }
      if (usage.confidence === 'real') {
        summary.realInputTokens += usage.inputTokens ?? 0
        summary.realOutputTokens += usage.outputTokens ?? 0
        summary.realTotalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      } else {
        summary.estimatedInputTokens += usage.inputTokens ?? 0
        summary.estimatedOutputTokens += usage.outputTokens ?? 0
        summary.estimatedTotalTokens += usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      }
      summary.costUsd += record.costUsd ?? 0
    }
    return summary
  }

  private rowToRecord(row: Record<string, unknown>): UsageLedgerRecord {
    let usage: unknown
    try {
      usage = JSON.parse(String(row.usage_json))
    } catch {
      throw new UsageLedgerError('用量账本记录已损坏', 'invalid_request')
    }
    if (!validUsage(usage)) throw new UsageLedgerError('用量账本记录已损坏', 'invalid_request')
    return {
      subscriptionKey: String(row.subscription_key),
      requestId: String(row.request_id),
      providerId: String(row.provider_id),
      model: String(row.model),
      ...(row.run_id == null ? {} : { runId: String(row.run_id) }),
      ...(row.node_id == null ? {} : { nodeId: String(row.node_id) }),
      ...(row.attempt_id == null ? {} : { attemptId: String(row.attempt_id) }),
      recordedAt: String(row.recorded_at),
      usage,
      ...(row.cost_usd == null ? {} : { costUsd: Number(row.cost_usd) }),
    }
  }

  private digest(record: UsageLedgerRecord, recordedAt: string) {
    return sha256(JSON.stringify({
      subscriptionKey: record.subscriptionKey,
      requestId: record.requestId,
      providerId: record.providerId,
      model: record.model,
      runId: record.runId,
      nodeId: record.nodeId,
      attemptId: record.attemptId,
      usage: record.usage,
      costUsd: record.costUsd,
      recordedAt,
    }))
  }

  private assertOpen() {
    if (this.closed) throw new UsageLedgerError('用量账本已关闭', 'closed')
  }
}

