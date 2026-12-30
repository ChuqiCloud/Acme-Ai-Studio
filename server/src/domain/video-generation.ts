import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { appendLedgerInternal } from './budget.js';
import { readJobPricingFreeze } from './pricing.js';

/**
 * P3-05 video job billing and channel throttling.
 *
 * - Channel concurrency and per-minute submission limits are enforced before a queued job is
 *   claimed (accepted/collecting work keeps polling so a full channel never deadlocks).
 * - job_charge is the append-only per-item billing record: at most one row per job, with the
 *   basis (upstream usage, upstream evidence, quoted duration or pending review) and the raw
 *   evidence kept for reconciliation. A job without a channel is never billed here.
 */

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function numericField(source: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const raw = source[key];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim().length > 0 ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

/**
 * Returns channel ids whose queued submissions must wait: the channel is at its concurrency
 * limit (active submitting/accepted/collecting jobs) or at its per-minute submission rate.
 */
export async function listThrottledChannelIds(db: DbExecutor, now: Date): Promise<string[]> {
  const channels = await db.query<{ id: string; concurrency_limit: number | string; rate_limit_per_minute: number | string }>(
    'SELECT id, concurrency_limit, rate_limit_per_minute FROM provider_channel',
  );
  if (channels.rows.length === 0) return [];
  const active = await db.query<{ channel_id: string; n: number | string }>(
    "SELECT channel_id, COUNT(*) AS n FROM job WHERE channel_id IS NOT NULL AND state IN ('submitting', 'accepted', 'collecting') GROUP BY channel_id",
  );
  const activeByChannel = new Map(active.rows.map((row) => [row.channel_id, toNumber(row.n)]));
  const since = new Date(now.getTime() - 60_000).toISOString();
  const attempts = await db.query<{ channel_id: string; n: number | string }>(
    'SELECT j.channel_id AS channel_id, COUNT(*) AS n FROM job_attempt a JOIN job j ON j.id = a.job_id ' +
      'WHERE j.channel_id IS NOT NULL AND a.created_at > ? GROUP BY j.channel_id',
    [since],
  );
  const attemptsByChannel = new Map(attempts.rows.map((row) => [row.channel_id, toNumber(row.n)]));
  const throttled: string[] = [];
  for (const channel of channels.rows) {
    const concurrency = toNumber(channel.concurrency_limit);
    const rate = toNumber(channel.rate_limit_per_minute);
    if ((activeByChannel.get(channel.id) ?? 0) >= concurrency) throttled.push(channel.id);
    else if ((attemptsByChannel.get(channel.id) ?? 0) >= rate) throttled.push(channel.id);
  }
  return throttled;
}

export interface JobChargeRecord {
  id: string;
  projectId: string;
  jobId: string;
  reservationId: string | null;
  channelId: string;
  modelId: string;
  operation: string;
  unit: 'token' | 'image' | 'second' | 'request' | 'minute';
  units: number;
  unitAmount: number;
  minimumCharge: number;
  amount: number;
  currency: string;
  basis: 'upstream_usage' | 'upstream_evidence' | 'quoted_duration' | 'pending_review';
  evidence: Record<string, unknown>;
  createdAt: string;
}

interface ChargeRow {
  id: string;
  project_id: string;
  job_id: string;
  reservation_id: string | null;
  channel_id: string;
  model_id: string;
  operation: string;
  unit: JobChargeRecord['unit'];
  units: number | string;
  unit_amount: number | string;
  minimum_charge: number | string;
  amount: number | string;
  currency: string;
  basis: JobChargeRecord['basis'];
  evidence: unknown;
  created_at: string | Date;
}

function mapCharge(row: ChargeRow): JobChargeRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    jobId: row.job_id,
    reservationId: row.reservation_id,
    channelId: row.channel_id,
    modelId: row.model_id,
    operation: row.operation,
    unit: row.unit,
    units: toNumber(row.units),
    unitAmount: toNumber(row.unit_amount),
    minimumCharge: toNumber(row.minimum_charge),
    amount: toNumber(row.amount),
    currency: row.currency,
    basis: row.basis,
    evidence: parseJson(row.evidence),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

interface TerminalJobRow {
  id: string;
  project_id: string;
  reservation_id: string | null;
  channel_id: string | null;
  kind: string;
  state: string;
  remote_id: string | null;
  payload: unknown;
  usage: unknown;
  created_at: string | Date;
}

interface RateLookup {
  unit: JobChargeRecord['unit'];
  unitAmount: number;
  minimumCharge: number;
  currency: string;
  rateVersion: string | null;
}

async function findRate(db: DbExecutor, channelId: string, operation: string): Promise<RateLookup | null> {
  const channel = await db.query<{ rate_table_version: string | null }>('SELECT rate_table_version FROM provider_channel WHERE id = ?', [channelId]);
  const version = channel.rows[0]?.rate_table_version ?? null;
  if (!version) return null;
  // Prefer the canonical billing unit for the operation when a rate version mixes units, so an
  // image row priced in 'image' is never settled against a 'second' row.
  const preferredUnit = operation.startsWith('image.') ? 'image' : operation.startsWith('video.') ? 'second' : null;
  const rows = await db.query<{ unit: string; unit_amount: number | string; minimum_charge: number | string; currency: string }>(
    'SELECT i.unit, i.unit_amount, i.minimum_charge, v.currency FROM rate_version v JOIN rate_version_item i ON i.rate_version_id = v.id ' +
      'WHERE v.channel_id = ? AND v.version = ? AND i.operation = ? ORDER BY i.variant ASC LIMIT 20',
    [channelId, version, operation],
  );
  const all = rows.rows;
  if (preferredUnit !== null && all.some((r) => r.unit === preferredUnit)) {
    const chosen = all.find((r) => r.unit === preferredUnit) as (typeof all)[number];
    return { unit: chosen.unit as JobChargeRecord['unit'], unitAmount: toNumber(chosen.unit_amount), minimumCharge: toNumber(chosen.minimum_charge), currency: chosen.currency, rateVersion: version };
  }
  const row = all[0];
  if (!row) return null;
  return {
    unit: row.unit as JobChargeRecord['unit'],
    unitAmount: toNumber(row.unit_amount),
    minimumCharge: toNumber(row.minimum_charge),
    currency: row.currency,
    rateVersion: version,
  };
}

/**
 * Appends the single per-item billing row for a terminal channel job. Idempotent: an existing
 * row for the job is returned unchanged (job_charge is append-only).
 */
export async function settleVideoJobBilling(
  db: Database,
  input: { jobId: string; now?: Date },
): Promise<JobChargeRecord | null> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const jobRows = await db.query<TerminalJobRow>(
    'SELECT id, project_id, reservation_id, channel_id, kind, state, remote_id, payload, usage, created_at FROM job WHERE id = ?',
    [input.jobId],
  );
  const job = jobRows.rows[0];
  if (!job || job.channel_id === null) return null;
  const terminal = ['succeeded', 'failed', 'rejected', 'cancelled', 'expired'];
  if (!terminal.includes(job.state)) return null;
  const existing = await db.query<ChargeRow>('SELECT * FROM job_charge WHERE job_id = ?', [job.id]);
  if (existing.rows[0]) return mapCharge(existing.rows[0]);

  const payload = parseJson(job.payload);
  const usage = job.usage === null || job.usage === undefined ? null : parseJson(job.usage);
  const operation = typeof payload.operation === 'string' && payload.operation.length > 0 ? payload.operation : job.kind;
  const modelId = typeof payload.model === 'string' ? payload.model : '';
  const requestedDuration = numericField(payload, ['durationSeconds']);
  const billedSeconds = usage === null ? null : numericField(usage, ['billed_seconds', 'billedSeconds']);
  const usageRequested = usage === null ? null : numericField(usage, ['requested_seconds', 'requestedSeconds']);
  const accepted = job.remote_id !== null;

  let basis: JobChargeRecord['basis'];
  let units: number;
  if (!accepted) {
    // Never reached the vendor: zero units, zero amount, evidence kept for audit.
    basis = 'upstream_evidence';
    units = 0;
  } else if (billedSeconds !== null) {
    basis = 'upstream_usage';
    units = Math.ceil(billedSeconds);
  } else if (job.state === 'succeeded' && requestedDuration !== null) {
    basis = 'quoted_duration';
    units = Math.ceil(requestedDuration);
  } else if (usageRequested !== null) {
    basis = 'upstream_evidence';
    units = Math.ceil(usageRequested);
  } else if (job.state === 'succeeded' && requestedDuration === null) {
    basis = 'quoted_duration';
    units = 1;
  } else {
    // Failed/cancelled/expired after acceptance without vendor usage: hold for review, no amount.
    basis = 'pending_review';
    units = requestedDuration === null ? 0 : Math.ceil(requestedDuration);
  }

  const freeze = await readJobPricingFreeze(db, job.id);
  let rate: RateLookup | null = null;
  let frozenUnpriced = false;
  if (freeze !== null) {
    if (freeze.rate_version === '') {
      // Enqueued with no rate: never retroactively priced from a later rate card.
      frozenUnpriced = true;
    } else {
      rate = {
        unit: freeze.unit,
        unitAmount: toNumber(freeze.unit_amount),
        minimumCharge: toNumber(freeze.minimum_charge),
        currency: freeze.currency,
        rateVersion: freeze.rate_version,
      };
    }
  } else {
    // Legacy job created before migration 0031 (no freeze record): fall back to live rate card.
    rate = await findRate(db, job.channel_id, operation);
  }
  // Non-second billing units (image / request / token): upstream video seconds are never image counts.
  // Each job produces at most one billable image (per-unit job) or one request unit; optional
  // upstream quantity fields (image_count / images / count) take precedence when explicitly reported.
  if (rate !== null && (rate.unit === 'image' || rate.unit === 'request' || rate.unit === 'token')) {
    const countKeys = rate.unit === 'image' ? ['image_count', 'imageCount', 'images', 'count'] : rate.unit === 'token' ? ['total_tokens', 'totalTokens'] : ['request_count', 'requestCount', 'count'];
    const reportedCount = usage === null ? null : numericField(usage, countKeys);
    const explicitQuantity = numericField(payload, rate.unit === 'image' ? ['imageCount', 'candidateCount'] : ['requestCount']);
    const nominal = reportedCount ?? explicitQuantity ?? 1;
    if (!accepted) {
      basis = 'upstream_evidence';
      units = 0;
    } else if (job.state === 'succeeded') {
      basis = reportedCount !== null ? 'upstream_usage' : 'quoted_duration';
      units = Math.max(1, Math.ceil(nominal));
    } else if (reportedCount !== null) {
      basis = 'upstream_evidence';
      units = Math.ceil(reportedCount);
    } else {
      basis = 'pending_review';
      units = Math.max(1, Math.ceil(nominal));
    }
    // Token pricing is quoted in 1,000-token blocks (see quantityForNode); bill in the same blocks.
    if (rate.unit === 'token') units = units > 0 ? Math.max(1, Math.ceil(units / 1000)) : 0;
  }
  let unitAmount = 0;
  let minimumCharge = 0;
  let currency = 'CNY';
  let amount = 0;
  let finalBasis = basis;
  if (rate === null) {
    finalBasis = 'pending_review';
  } else {
    unitAmount = rate.unitAmount;
    minimumCharge = rate.minimumCharge;
    currency = rate.currency;
    if (basis === 'pending_review' || finalBasis === 'pending_review') {
      // P5-03 no unaudited charge: work whose upstream usage is unknown stays held for human review.
      // Its amount is recorded as 0 (not booked as payable) and `units` + `evidence` carry the review context.
      amount = 0;
      finalBasis = 'pending_review';
    } else {
      amount = units > 0 ? Math.max(units * unitAmount, minimumCharge) : (basis === 'upstream_evidence' ? 0 : minimumCharge);
    }
  }
  const evidence: Record<string, unknown> = {
    jobState: job.state,
    accepted,
    ...(usage === null ? {} : { usage }),
    ...(requestedDuration === null ? {} : { requestedSeconds: requestedDuration }),
    ...(rate === null ? { rateMissing: true } : { rateVersion: rate.rateVersion, unit: rate.unit, pricingFrozen: freeze !== null, ...(frozenUnpriced ? { unpricedAtEnqueue: true } : {}) }),
  };
  const chargeId = randomUUID();
  // Write job_charge and (for non-batch jobs) job_cost_booking + ledger_entry in ONE transaction so
  // concurrent settlement/recovery can never double-book or half-commit. Direct jobs serialize on a
  // transaction-scoped advisory lock on PostgreSQL and the writer lock on SQLite.
  await db.transaction(async (tx) => {
    if (job.reservation_id === null) await acquireJobBillingLock(tx, job.id);
    const existingInTx = await tx.query<ChargeRow>('SELECT * FROM job_charge WHERE job_id = ?', [job.id]);
    if (existingInTx.rows.length === 0) {
      if (tx.kind === 'postgres') {
        await tx.query(
          'INSERT INTO job_charge (id, project_id, job_id, reservation_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis, evidence, created_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (job_id) DO NOTHING',
          [
            chargeId, job.project_id, job.id, job.reservation_id, job.channel_id, modelId, operation,
            rate?.unit ?? 'second', units, unitAmount, minimumCharge, amount, currency, finalBasis, JSON.stringify(evidence), nowIso,
          ],
        );
      } else {
        await tx.query(
          'INSERT INTO job_charge (id, project_id, job_id, reservation_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis, evidence, created_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            chargeId, job.project_id, job.id, job.reservation_id, job.channel_id, modelId, operation,
            rate?.unit ?? 'second', units, unitAmount, minimumCharge, amount, currency, finalBasis, JSON.stringify(evidence), nowIso,
          ],
        );
      }
    }
    if (job.reservation_id === null) {
      await bookDirectJobCostInTx(tx, job.id, nowIso);
    }
  });
  // Always read by job_id so a concurrent ON CONFLICT DO NOTHING loser returns the winning row, never null.
  const stored = await db.query<ChargeRow>('SELECT * FROM job_charge WHERE job_id = ?', [job.id]);
  return stored.rows[0] ? mapCharge(stored.rows[0]) : null;
}

async function acquireJobBillingLock(tx: DbExecutor, jobId: string): Promise<string> {
  if (tx.kind === 'postgres') {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext(?))', ['acme-book-direct:' + jobId]);
  }
  return jobId;
}

/**
 * Idempotently books a non-batch job_charge row into ledger_entry (entry_type='settle') for cost
 * statistics. Uses the job_cost_booking primary key + RETURNING inside one transaction so concurrent
 * workers / recovery passes can never write a duplicate ledger entry. A 0-amount job is recorded in
 * job_cost_booking with a NULL ledger_entry_id (ledger amounts must be non-zero) so it is not retried.
 */
export async function bookDirectJobCost(db: Database, jobId: string, nowIso?: string): Promise<void> {
  const isoNow = nowIso ?? new Date().toISOString();
  await db.transaction(async (tx) => {
    await acquireJobBillingLock(tx, jobId);
    await bookDirectJobCostInTx(tx, jobId, isoNow);
  });
}

async function bookDirectJobCostInTx(tx: DbExecutor, jobId: string, isoNow: string): Promise<void> {
  const charges = await tx.query<{ id: string; project_id: string; amount: number | string; currency: string; reservation_id: string | null }>(
    'SELECT id, project_id, amount, currency, reservation_id FROM job_charge WHERE job_id = ?', [jobId],
  );
  const charge = charges.rows[0];
  if (!charge || charge.reservation_id !== null) return;
  const already = await tx.query<{ job_id: string }>('SELECT job_id FROM job_cost_booking WHERE job_id = ?', [jobId]);
  if (already.rows.length > 0) return;
  const amount = toNumber(charge.amount);
  const ledgerId = amount > 0 ? randomUUID() : null;
  await tx.query(
    'INSERT INTO job_cost_booking (job_id, charge_id, ledger_entry_id, booked_amount, created_at) ' +
      'VALUES (?, ?, ?, ?, ?)',
    [jobId, charge.id, ledgerId, amount, isoNow],
  );
  if (ledgerId !== null) {
    await appendLedgerInternal(tx, {
      id: ledgerId,
      projectId: charge.project_id,
      reservationId: null,
      quoteId: null,
      entryType: 'settle',
      amount,
      currency: charge.currency,
      note: 'direct job cost booking job=' + jobId,
    });
  }
}

/** Crash recovery: terminal channel jobs that have no billing row yet are settled now. */
export async function backfillVideoCharges(db: Database, input: { now?: Date; limit?: number } = {}): Promise<{ settled: string[] }> {
  const now = input.now ?? new Date();
  const limit = input.limit ?? 200;
  const rows = await db.query<{ id: string }>(
    "SELECT j.id AS id FROM job j LEFT JOIN job_charge c ON c.job_id = j.id WHERE j.channel_id IS NOT NULL AND c.id IS NULL " +
      "AND j.state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired') ORDER BY j.created_at ASC LIMIT ?",
    [limit],
  );
  const settled: string[] = [];
  for (const row of rows.rows) {
    const charge = await settleVideoJobBilling(db, { jobId: row.id, now });
    if (charge !== null) settled.push(row.id);
  }
  // Non-batch jobs that crashed between job_charge insert and ledger booking.
  const unbooked = await db.query<{ job_id: string }>(
    "SELECT c.job_id AS job_id FROM job_charge c LEFT JOIN job_cost_booking b ON b.job_id = c.job_id " +
      'WHERE c.reservation_id IS NULL AND b.job_id IS NULL ORDER BY c.created_at ASC LIMIT ?',
    [limit],
  );
  for (const row of unbooked.rows) {
    await bookDirectJobCost(db, row.job_id, now.toISOString());
    if (!settled.includes(row.job_id)) settled.push(row.job_id);
  }
  return { settled };
}

export interface CancelUpstreamResult {
  jobId: string;
  state: string;
  cancelledUpstream: boolean;
  message: string;
}

/**
 * Requests upstream cancellation for a video job. Queued jobs are cancelled locally as before;
 * an accepted job is cancelled at the vendor only when the adapter supports it (Seedance/Ark:
 * only queued tasks). A refusal (409) leaves the job running; cancellation is never a refund.
 */
export async function cancelUpstreamVideoJob(
  db: Database,
  input: {
    projectId: string;
    jobId: string;
    cancel: (remoteId: string, context: { jobId: string; channelId: string | null; payload: Record<string, unknown> }) => Promise<{ kind: 'cancelled' } | { kind: 'not_cancellable'; message: string } | { kind: 'failed'; code: string; message: string }>;
    now?: Date;
  },
): Promise<CancelUpstreamResult> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const rows = await db.query<{ id: string; project_id: string; state: string; remote_id: string | null; channel_id: string | null; payload: unknown }>(
    'SELECT id, project_id, state, remote_id, channel_id, payload FROM job WHERE id = ?',
    [input.jobId],
  );
  const job = rows.rows[0];
  if (!job || job.project_id !== input.projectId) throw new DomainError('NOT_FOUND', 'job not found', { jobId: input.jobId });
  if (job.state === 'queued') {
    await db.query(
      "UPDATE job SET state = 'cancelled', error_code = 'CANCELLED', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
      ['cancelled before dispatch', nowIso, nowIso, job.id],
    );
    await settleVideoJobBilling(db, { jobId: job.id, now });
    return { jobId: job.id, state: 'cancelled', cancelledUpstream: false, message: 'cancelled before dispatch' };
  }
  if (job.state !== 'accepted' || job.remote_id === null) {
    throw new DomainError('CONFLICT', 'only queued or accepted jobs can be cancelled', { state: job.state });
  }
  const outcome = await input.cancel(job.remote_id, { jobId: job.id, channelId: job.channel_id, payload: parseJson(job.payload) });
  if (outcome.kind === 'cancelled') {
    await db.query(
      "UPDATE job SET state = 'cancelled', error_code = 'CANCELLED_UPSTREAM', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ? AND state = 'accepted'",
      ['cancelled upstream', nowIso, nowIso, job.id],
    );
    await settleVideoJobBilling(db, { jobId: job.id, now });
    return { jobId: job.id, state: 'cancelled', cancelledUpstream: true, message: 'cancelled upstream' };
  }
  if (outcome.kind === 'not_cancellable') {
    throw new DomainError('CONFLICT', outcome.message, { code: 'NOT_CANCELLABLE', jobId: job.id });
  }
  throw new DomainError('CONFLICT', outcome.message, { code: outcome.code, jobId: job.id });
}

export async function listJobCharges(db: DbExecutor, actor: Actor, projectId: string): Promise<JobChargeRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<ChargeRow>('SELECT * FROM job_charge WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [projectId]);
  return rows.rows.map(mapCharge);
}

export async function getJobCharge(db: DbExecutor, actor: Actor, projectId: string, jobId: string): Promise<JobChargeRecord> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<ChargeRow>('SELECT * FROM job_charge WHERE project_id = ? AND job_id = ?', [projectId, jobId]);
  if (!rows.rows[0]) throw new DomainError('NOT_FOUND', 'job charge not found', { jobId });
  return mapCharge(rows.rows[0]);
}
