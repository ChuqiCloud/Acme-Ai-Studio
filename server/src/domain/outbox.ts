import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';

/**
 * P1-08 transactional outbox. Enqueueing a job writes the job row and an outbox row in the same
 * transaction; delivery is at-least-once and only wakes workers (the job table stays the truth).
 * Rows are claimed with a lease (FOR UPDATE SKIP LOCKED on PostgreSQL, serialized transactions on
 * SQLite), acknowledged once handled, and retried with backoff until maxAttempts.
 */

export interface OutboxMessage {
  id: string;
  topic: string;
  payload: unknown;
  attempts: number;
  availableAt: string | null;
  claimedBy: string | null;
  claimedUntil: string | null;
  dispatchedAt: string | null;
  lastError: string | null;
  dedupeKey: string | null;
  createdAt: string;
}

interface OutboxRow {
  id: string | number | bigint;
  topic: string;
  payload: string | Record<string, unknown>;
  created_at: string | Date;
  dispatched_at: string | Date | null;
  attempts: number | string;
  available_at: string | Date | null;
  claimed_by: string | null;
  claimed_until: string | Date | null;
  last_error: string | null;
  dedupe_key: string | null;
}

function iso(value: string | Date | null): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  return Number(value ?? 0);
}

function parsePayload(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return value ?? {};
}

function mapOutbox(row: OutboxRow): OutboxMessage {
  return {
    id: String(row.id),
    topic: row.topic,
    payload: parsePayload(row.payload),
    attempts: toNumber(row.attempts),
    availableAt: iso(row.available_at),
    claimedBy: row.claimed_by,
    claimedUntil: iso(row.claimed_until),
    dispatchedAt: iso(row.dispatched_at),
    lastError: row.last_error,
    dedupeKey: row.dedupe_key,
    createdAt: iso(row.created_at) ?? '',
  };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export async function appendOutbox(
  tx: DbExecutor,
  input: { topic: string; payload: unknown; dedupeKey?: string; availableAt?: Date; now?: Date },
): Promise<{ id: string; replayed: boolean }> {
  if (!nonEmpty(input.topic)) throw new DomainError('VALIDATION_FAILED', 'outbox topic is required');
  const now = input.now ?? new Date();
  if (input.dedupeKey !== undefined) {
    const existing = await tx.query<{ id: string | number }>('SELECT id FROM outbox WHERE dedupe_key = ?', [input.dedupeKey]);
    if (existing.rows[0]) return { id: String(existing.rows[0].id), replayed: true };
  }
  const created = await tx.query<{ id: string | number }>(
    'INSERT INTO outbox (topic, payload, created_at, available_at, dedupe_key) VALUES (?, ?, ?, ?, ?) RETURNING id',
    [
      input.topic,
      JSON.stringify(input.payload ?? {}),
      now.toISOString(),
      (input.availableAt ?? now).toISOString(),
      input.dedupeKey ?? null,
    ],
  );
  return { id: String(created.rows[0]?.id ?? ''), replayed: false };
}

export async function getOutboxMessage(db: DbExecutor, id: string): Promise<OutboxMessage> {
  const found = await db.query<OutboxRow>('SELECT * FROM outbox WHERE id = ?', [id]);
  if (!found.rows[0]) throw new DomainError('NOT_FOUND', 'outbox message not found', { id });
  return mapOutbox(found.rows[0]);
}

export async function listOutbox(
  db: DbExecutor,
  input: { limit?: number; pendingOnly?: boolean } = {},
): Promise<OutboxMessage[]> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  }
  const where = input.pendingOnly ? 'WHERE dispatched_at IS NULL ' : '';
  const rows = await db.query<OutboxRow>('SELECT * FROM outbox ' + where + 'ORDER BY id ASC LIMIT ?', [limit]);
  return rows.rows.map(mapOutbox);
}

/** Claims pending outbox rows for one worker; expired claims become claimable again. */
export async function claimOutboxBatch(
  db: Database,
  input: { workerId: string; limit?: number; leaseMs?: number; maxAttempts?: number; now?: Date },
): Promise<OutboxMessage[]> {
  if (!nonEmpty(input.workerId)) throw new DomainError('VALIDATION_FAILED', 'workerId is required');
  const limit = input.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  }
  const leaseMs = input.leaseMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'leaseMs must be a positive integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const claimedUntil = new Date(now.getTime() + leaseMs).toISOString();
  const maxAttempts = input.maxAttempts ?? 5;
  const lock = db.kind === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
  return db.transaction(async (tx) => {
    const pending = await tx.query<OutboxRow>(
      'SELECT * FROM outbox WHERE dispatched_at IS NULL AND (claimed_until IS NULL OR claimed_until <= ?) ' +
        'AND (available_at IS NULL OR available_at <= ?) AND attempts < ? ORDER BY id ASC LIMIT ?' + lock,
      [nowIso, nowIso, maxAttempts, limit],
    );
    const claimed: OutboxMessage[] = [];
    for (const row of pending.rows) {
      const updated = await tx.query<OutboxRow>(
        'UPDATE outbox SET claimed_by = ?, claimed_until = ? WHERE id = ? AND dispatched_at IS NULL ' +
          'AND (claimed_until IS NULL OR claimed_until <= ?) RETURNING *',
        [input.workerId, claimedUntil, row.id, nowIso],
      );
      if (updated.rows[0]) claimed.push(mapOutbox(updated.rows[0]));
    }
    return claimed;
  });
}

export async function ackOutbox(db: DbExecutor, input: { id: string; workerId: string; now?: Date }): Promise<OutboxMessage> {
  const now = input.now ?? new Date();
  const updated = await db.query<OutboxRow>(
    'UPDATE outbox SET dispatched_at = ?, claimed_by = NULL, claimed_until = NULL, last_error = NULL ' +
      'WHERE id = ? AND claimed_by = ? AND dispatched_at IS NULL RETURNING *',
    [now.toISOString(), input.id, input.workerId],
  );
  if (!updated.rows[0]) {
    throw new DomainError('CONFLICT', 'outbox message is not claimed by this worker', { id: input.id });
  }
  return mapOutbox(updated.rows[0]);
}

export async function failOutbox(
  db: DbExecutor,
  input: { id: string; workerId: string; error: string; retryDelayMs: number; now?: Date },
): Promise<OutboxMessage> {
  if (!Number.isSafeInteger(input.retryDelayMs) || input.retryDelayMs < 0) {
    throw new DomainError('VALIDATION_FAILED', 'retryDelayMs must be a non-negative integer');
  }
  const now = input.now ?? new Date();
  const availableAt = new Date(now.getTime() + input.retryDelayMs).toISOString();
  const updated = await db.query<OutboxRow>(
    'UPDATE outbox SET attempts = attempts + 1, available_at = ?, claimed_by = NULL, claimed_until = NULL, last_error = ? ' +
      'WHERE id = ? AND claimed_by = ? AND dispatched_at IS NULL RETURNING *',
    [availableAt, input.error.slice(0, 500), input.id, input.workerId],
  );
  if (!updated.rows[0]) {
    throw new DomainError('CONFLICT', 'outbox message is not claimed by this worker', { id: input.id });
  }
  return mapOutbox(updated.rows[0]);
}

/** Removes dispatched outbox rows older than the retention window. Undispatched rows are kept. */
export async function pruneOutbox(db: DbExecutor, input: { now?: Date; retentionMs?: number; limit?: number } = {}): Promise<number> {
  const now = input.now ?? new Date();
  const retentionMs = input.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
  const limit = input.limit ?? 1000;
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 0) {
    throw new DomainError('VALIDATION_FAILED', 'retentionMs must be a non-negative integer');
  }
  const cutoff = new Date(now.getTime() - retentionMs).toISOString();
  const deleted = await db.query<{ id: string }>(
    'DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE dispatched_at IS NOT NULL AND dispatched_at <= ? ORDER BY id ASC LIMIT ?) RETURNING id',
    [cutoff, limit],
  );
  return deleted.rows.length;
}

export interface DrainSummary {
  delivered: number;
  failed: number;
}

/**
 * Delivers one batch of pending outbox rows. The handler is at-least-once: if it throws, the row
 * is retried with exponential backoff until maxAttempts, after which it stays visible as pending
 * with last_error for operators.
 */
export async function drainOutbox(
  db: Database,
  input: {
    workerId: string;
    handler: (message: OutboxMessage) => Promise<void> | void;
    limit?: number;
    leaseMs?: number;
    maxAttempts?: number;
    retryDelayMs?: number;
    now?: Date;
  },
): Promise<DrainSummary> {
  const now = input.now ?? new Date();
  const leaseMs = input.leaseMs ?? 30_000;
  const maxAttempts = input.maxAttempts ?? 5;
  const baseDelay = input.retryDelayMs ?? 1000;
  const batch = await claimOutboxBatch(db, {
    workerId: input.workerId,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    leaseMs,
    maxAttempts,
    now,
  });
  const summary: DrainSummary = { delivered: 0, failed: 0 };
  for (const message of batch) {
    try {
      await input.handler(message);
      await ackOutbox(db, { id: message.id, workerId: input.workerId, now });
      summary.delivered += 1;
    } catch (error) {
      const delay = Math.min(baseDelay * 2 ** message.attempts, 60 * 60 * 1000);
      await failOutbox(db, {
        id: message.id,
        workerId: input.workerId,
        error: error instanceof Error ? error.message : String(error),
        retryDelayMs: delay,
        now,
      });
      summary.failed += 1;
    }
  }
  return summary;
}
