import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import { appendOutbox, pruneOutbox } from './outbox.js';
import { freezeJobPricingAtEnqueue, type RateSpec } from './pricing.js';

/**
 * P1-08 durable job queue.
 *
 * The job row is the source of truth; the transactional outbox (written in the same transaction
 * as enqueue) only wakes workers up. Jobs are claimed under a lease with a fencing token:
 * every worker transition is a compare-and-set on (state, lease_token) and requires an unexpired
 * lease, so a stalled worker or a late duplicate delivery can never overwrite a newer state.
 *
 * State machine:
 *   queued -> submitting -> accepted -> collecting -> succeeded
 *                  |            |           |
 *                  |            +-----------+--> failed / cancelled / expired
 *                  +--> rejected | queued (known retryable) | acceptance_unknown
 *   acceptance_unknown is NEVER re-submitted automatically; an operator must reconcile it
 *   (adopted remote handle, explicitly not accepted, or closed as failed).
 *
 * A worker killed while holding a submitting lease is recovered as acceptance_unknown, because
 * the vendor may already have accepted the request. A worker killed while holding an accepted or
 * collecting lease is safe to re-claim: polling and collection are idempotent and keep the same
 * remote_id / attempt_no.
 */

export type JobState =
  | 'queued'
  | 'submitting'
  | 'accepted'
  | 'acceptance_unknown'
  | 'collecting'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'cancelled'
  | 'expired';

export type JobAttemptState = 'started' | 'submitted' | 'accepted' | 'rejected' | 'failed' | 'unknown';

export const TERMINAL_JOB_STATES: readonly JobState[] = ['succeeded', 'failed', 'rejected', 'cancelled', 'expired'];

export interface JobRecord {
  id: string;
  projectId: string;
  reservationId: string | null;
  channelId: string | null;
  kind: string;
  idempotencyKey: string;
  state: JobState;
  payload: Record<string, unknown>;
  inputDigest: string;
  attemptNo: number;
  remoteId: string | null;
  resultRef: string | null;
  resultChecksum: string | null;
  nextRunAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** P3-05: upstream billing evidence (e.g. billed seconds) captured from the vendor. */
  usage: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface JobAttemptRecord {
  id: string;
  jobId: string;
  attemptNo: number;
  inputDigest: string;
  state: JobAttemptState;
  remoteId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobRecordWithAttempts extends JobRecord {
  attempts: JobAttemptRecord[];
}

export interface ClaimedJob {
  job: JobRecord;
  /** Fencing token: only the holder may transition the job while its lease is unexpired. */
  leaseToken: string;
  /** Created only when the claim starts a new submission attempt (from queued). */
  attempt: JobAttemptRecord | null;
}

interface JobRow {
  id: string;
  project_id: string;
  reservation_id: string | null;
  channel_id: string | null;
  kind: string;
  idempotency_key: string;
  state: string;
  payload: string | Record<string, unknown> | null;
  input_digest: string;
  attempt_no: number | string;
  remote_id: string | null;
  result_ref: string | null;
  result_checksum: string | null;
  next_run_at: string | Date;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: string | Date | null;
  error_code: string | null;
  error_message: string | null;
  usage?: string | Record<string, unknown> | null;
  created_at: string | Date;
  updated_at: string | Date;
  completed_at: string | Date | null;
}

interface AttemptRow {
  id: string;
  job_id: string;
  attempt_no: number | string;
  input_digest: string;
  state: string;
  remote_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  return Number(value ?? 0);
}

function iso(value: string | Date): string;
function iso(value: string | Date | null | undefined): string | null;
function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function parsePayload(value: unknown): Record<string, unknown> {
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

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic sha256 of a JSON payload, used as the job input digest. */
export function digestPayload(payload: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}

function mapJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    reservationId: row.reservation_id,
    channelId: row.channel_id ?? null,
    kind: row.kind,
    idempotencyKey: row.idempotency_key,
    state: row.state as JobState,
    payload: parsePayload(row.payload),
    inputDigest: row.input_digest,
    attemptNo: toNumber(row.attempt_no),
    remoteId: row.remote_id,
    resultRef: row.result_ref,
    resultChecksum: row.result_checksum,
    nextRunAt: iso(row.next_run_at),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: iso(row.lease_expires_at),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    usage: row.usage === null || row.usage === undefined ? null : parsePayload(row.usage),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: iso(row.completed_at),
  };
}

function mapAttempt(row: AttemptRow): JobAttemptRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    attemptNo: toNumber(row.attempt_no),
    inputDigest: row.input_digest,
    state: row.state as JobAttemptState,
    remoteId: row.remote_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function readJobRow(tx: DbExecutor, jobId: string, lock = ''): Promise<JobRow> {
  const found = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?' + lock, [jobId]);
  if (!found.rows[0]) throw new DomainError('NOT_FOUND', 'job not found', { jobId });
  return found.rows[0];
}

export interface EnqueueJobInput {
  projectId: string;
  kind: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  inputDigest?: string;
  reservationId?: string | null;
  channelId?: string | null;
  jobId?: string;
  /** Pre-frozen rate from quote_node_pricing (bypasses live lookup). Null = known unpriced. */
  pricingSpec?: RateSpec | null;
  now?: Date;
}

export interface EnqueueJobResult {
  job: JobRecord;
  /** True when the same project + idempotency key + payload already produced this job. */
  replayed: boolean;
  /** Outbox wakeup row written in the same transaction. */
  outboxId: string | null;
}

/**
 * Creates a queued job and its outbox wakeup row atomically. Same project + idempotency key +
 * same kind + same input digest replays the existing job; a different payload is CONFLICT.
 */
export async function enqueueJob(db: Database, input: EnqueueJobInput): Promise<EnqueueJobResult> {
  return db.transaction((tx) => enqueueJobWithin(tx, input));
}

/** Same contract as enqueueJob, but inside a caller-owned transaction so a batch enqueues atomically. */
export async function enqueueJobWithin(db: DbExecutor, input: EnqueueJobInput): Promise<EnqueueJobResult> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (!nonEmpty(input.kind)) throw new DomainError('VALIDATION_FAILED', 'kind is required');
  if (!nonEmpty(input.idempotencyKey) || input.idempotencyKey.length > 200) {
    throw new DomainError('VALIDATION_FAILED', 'idempotencyKey is required (max 200 chars)');
  }
  if (typeof input.payload !== 'object' || input.payload === null || Array.isArray(input.payload)) {
    throw new DomainError('VALIDATION_FAILED', 'payload must be a JSON object');
  }
  const inputDigest = input.inputDigest ?? digestPayload(input.payload);
  if (!nonEmpty(inputDigest)) throw new DomainError('VALIDATION_FAILED', 'inputDigest must be non-empty');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const tx = db;
  {
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
    if (project.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    if (input.reservationId) {
      const reservation = await tx.query<{ project_id: string }>('SELECT project_id FROM budget_reservation WHERE id = ?', [input.reservationId]);
      if (reservation.rows.length === 0) throw new DomainError('NOT_FOUND', 'reservation not found', { reservationId: input.reservationId });
      if (reservation.rows[0]?.project_id !== input.projectId) {
        throw new DomainError('VALIDATION_FAILED', 'reservation belongs to another project', { reservationId: input.reservationId });
      }
    }
    const existing = await tx.query<JobRow>(
      'SELECT * FROM job WHERE project_id = ? AND idempotency_key = ?',
      [input.projectId, input.idempotencyKey],
    );
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.kind !== input.kind || row.input_digest !== inputDigest) {
        throw new DomainError('CONFLICT', 'idempotency key was already used for another job input', { idempotencyKey: input.idempotencyKey });
      }
      const outbox = await tx.query<{ id: string | number }>('SELECT id FROM outbox WHERE dedupe_key = ?', ['job.enqueue:' + row.id]);
      return { job: mapJob(row), replayed: true, outboxId: outbox.rows[0] ? String(outbox.rows[0].id) : null };
    }
    const jobId = input.jobId ?? randomUUID();
    await tx.query(
      'INSERT INTO job (id, project_id, reservation_id, channel_id, kind, idempotency_key, state, payload, input_digest, next_run_at, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        jobId,
        input.projectId,
        input.reservationId ?? null,
        input.channelId ?? null,
        input.kind,
        input.idempotencyKey,
        'queued',
        JSON.stringify(input.payload),
        inputDigest,
        nowIso,
        nowIso,
        nowIso,
      ],
    );
    if (input.channelId !== undefined && input.channelId !== null) {
      const operation = typeof input.payload.operation === 'string' && input.payload.operation.length > 0
        ? input.payload.operation
        : input.kind;
      const modelId = typeof input.payload.model === 'string' ? input.payload.model : '';
      await freezeJobPricingAtEnqueue(tx, {
        jobId, projectId: input.projectId, channelId: input.channelId, operation, modelId,
        ...(input.pricingSpec !== undefined ? { spec: input.pricingSpec } : {}),
        nowIso,
      });
    }
    const outbox = await appendOutbox(tx, {
      topic: 'job.enqueue',
      payload: { jobId, kind: input.kind, projectId: input.projectId },
      dedupeKey: 'job.enqueue:' + jobId,
      now,
    });
    const created = await readJobRow(tx, jobId);
    return { job: mapJob(created), replayed: false, outboxId: outbox.id };
  }
}

export async function getJobRecord(db: DbExecutor, jobId: string): Promise<JobRecordWithAttempts> {
  const found = await db.query<JobRow>('SELECT * FROM job WHERE id = ?', [jobId]);
  if (!found.rows[0]) throw new DomainError('NOT_FOUND', 'job not found', { jobId });
  const attempts = await db.query<AttemptRow>('SELECT * FROM job_attempt WHERE job_id = ? ORDER BY attempt_no ASC', [jobId]);
  return { ...mapJob(found.rows[0]), attempts: attempts.rows.map(mapAttempt) };
}

export async function listJobs(
  db: DbExecutor,
  input: { projectId: string; state?: JobState; limit?: number; after?: string },
): Promise<{ jobs: JobRecord[]; nextCursor: string | null }> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  }
  const project = await db.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
  if (project.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
  const allowed: readonly string[] = [
    'queued', 'submitting', 'accepted', 'acceptance_unknown', 'collecting',
    'succeeded', 'failed', 'rejected', 'cancelled', 'expired',
  ];
  if (input.state !== undefined && !allowed.includes(input.state)) {
    throw new DomainError('VALIDATION_FAILED', 'unknown job state', { state: input.state });
  }
  let offset = 0;
  if (input.after !== undefined) {
    if (!/^[0-9]{1,9}$/.test(input.after)) throw new DomainError('VALIDATION_FAILED', 'after must be a cursor from a previous page');
    offset = Number.parseInt(input.after, 10);
  }
  const params: unknown[] = [input.projectId];
  let where = 'WHERE project_id = ?';
  if (input.state !== undefined) {
    where += ' AND state = ?';
    params.push(input.state);
  }
  // Newest first: created_at and id both descend so the order is stable within one millisecond.
  const rows = await db.query<JobRow>(
    'SELECT * FROM job ' + where + ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    [...params, limit + 1, offset],
  );
  const page = rows.rows.slice(0, limit);
  const nextCursor = rows.rows.length > limit ? String(offset + limit) : null;
  return { jobs: page.map(mapJob), nextCursor };
}

export interface RecoveredLease {
  jobId: string;
  fromState: JobState;
  toState: JobState;
}

interface RecoverSummary {
  recovered: RecoveredLease[];
  unknownAcceptances: number;
}

async function recoverExpiredLeasesTx(tx: DbExecutor, dialect: Database['kind'], now: Date, limit = 200): Promise<RecoverSummary> {
  const nowIso = now.toISOString();
  const lock = dialect === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
  const stale = await tx.query<JobRow>(
    'SELECT * FROM job WHERE lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? ' +
      'ORDER BY lease_expires_at ASC, id ASC LIMIT ?' + lock,
    [nowIso, limit],
  );
  const recovered: RecoveredLease[] = [];
  let unknownAcceptances = 0;
  for (const row of stale.rows) {
    const fromState = row.state as JobState;
    if (fromState === 'submitting') {
      // The vendor may already have accepted the request; never resubmit blindly.
      await tx.query(
        "UPDATE job SET state = 'acceptance_unknown', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, " +
          "next_run_at = ?, error_code = 'LEASE_EXPIRED', error_message = ?, updated_at = ? WHERE id = ? AND lease_token = ?",
        [nowIso, 'worker lease expired before the vendor acceptance was recorded', nowIso, row.id, row.lease_token],
      );
      await tx.query(
        "UPDATE job_attempt SET state = 'unknown', error_code = 'LEASE_EXPIRED', error_message = ?, updated_at = ? " +
          "WHERE job_id = ? AND attempt_no = ? AND state IN ('started', 'submitted')",
        ['worker lease expired before the vendor acceptance was recorded', nowIso, row.id, toNumber(row.attempt_no)],
      );
      unknownAcceptances += 1;
      recovered.push({ jobId: row.id, fromState, toState: 'acceptance_unknown' });
    } else if (fromState === 'accepted' || fromState === 'collecting') {
      // Remote handle already persisted: polling and collection are idempotent and re-claimable.
      await tx.query(
        'UPDATE job SET lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, updated_at = ? ' +
          'WHERE id = ? AND lease_token = ?',
        [nowIso, nowIso, row.id, row.lease_token],
      );
      recovered.push({ jobId: row.id, fromState, toState: fromState });
    } else {
      await tx.query(
        'UPDATE job SET lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_token = ?',
        [nowIso, row.id, row.lease_token],
      );
      recovered.push({ jobId: row.id, fromState, toState: fromState });
    }
  }
  return { recovered, unknownAcceptances };
}

/**
 * Sweeps jobs whose worker lease expired. Submitting jobs become acceptance_unknown (no blind
 * retry); accepted/collecting jobs become due again so another worker can resume them.
 */
export async function recoverExpiredLeases(
  db: Database,
  input: { now?: Date; limit?: number } = {},
): Promise<{ recovered: RecoveredLease[]; unknownAcceptances: number }> {
  const now = input.now ?? new Date();
  return db.transaction((tx) => recoverExpiredLeasesTx(tx, db.kind, now, input.limit ?? 200));
}

/**
 * Claims the next due job under a lease. Also performs expired-lease recovery in the same
 * transaction. PostgreSQL uses FOR UPDATE SKIP LOCKED so concurrent workers never claim the same
 * row; SQLite serializes transactions on its single connection.
 */
export async function claimNextJob(
  db: Database,
  input: { workerId: string; leaseMs?: number; now?: Date; kinds?: string[]; excludedChannelIds?: string[]; states?: JobState[] },
): Promise<ClaimedJob | null> {
  if (!nonEmpty(input.workerId)) throw new DomainError('VALIDATION_FAILED', 'workerId is required');
  const leaseMs = input.leaseMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'leaseMs must be a positive integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
  if (input.kinds !== undefined && (!Array.isArray(input.kinds) || input.kinds.length === 0)) {
    throw new DomainError('VALIDATION_FAILED', 'kinds must be a non-empty array when provided');
  }
  return db.transaction(async (tx) => {
    await recoverExpiredLeasesTx(tx, db.kind, now);
    const states = input.states && input.states.length > 0 ? input.states : (['queued', 'accepted', 'collecting'] as JobState[]);
    const params: unknown[] = [...states, nowIso];
    // Local media jobs (kind = 'local.*', e.g. local ffmpeg video editing) are driven by their own
    // in-process runner and must NEVER be claimed and dispatched to a paid vendor adapter.
    let kindFilter = " AND kind NOT LIKE 'local.%'";
    if (input.kinds) {
      kindFilter = ' AND kind IN (' + input.kinds.map(() => '?').join(', ') + ')';
      params.push(...input.kinds);
    }
    if (input.excludedChannelIds && input.excludedChannelIds.length > 0) {
      kindFilter += ' AND (state <> \'queued\' OR channel_id IS NULL OR channel_id NOT IN (' + input.excludedChannelIds.map(() => '?').join(', ') + '))';
      params.push(...input.excludedChannelIds);
    }
    const lock = db.kind === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';
    const due = await tx.query<JobRow>(
      'SELECT * FROM job WHERE state IN (' + states.map(() => '?').join(', ') + ") AND lease_token IS NULL AND next_run_at <= ?" +
        kindFilter +
        ' ORDER BY next_run_at ASC, created_at ASC, id ASC LIMIT 1' + lock,
      params,
    );
    const row = due.rows[0];
    if (!row) return null;
    const leaseToken = randomUUID();
    if (row.state === 'queued') {
      const attemptNo = toNumber(row.attempt_no) + 1;
      await tx.query(
        "UPDATE job SET state = 'submitting', attempt_no = ?, lease_owner = ?, lease_token = ?, lease_expires_at = ?, " +
          "error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ?",
        [attemptNo, input.workerId, leaseToken, leaseExpiresAt, nowIso, row.id],
      );
      const attemptId = randomUUID();
      await tx.query(
        'INSERT INTO job_attempt (id, job_id, attempt_no, input_digest, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [attemptId, row.id, attemptNo, row.input_digest, 'started', nowIso, nowIso],
      );
      const updatedJob = await readJobRow(tx, row.id);
      const attemptRow = await tx.query<AttemptRow>('SELECT * FROM job_attempt WHERE id = ?', [attemptId]);
      return { job: mapJob(updatedJob), leaseToken, attempt: mapAttempt(attemptRow.rows[0] as AttemptRow) };
    }
    await tx.query(
      'UPDATE job SET lease_owner = ?, lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?',
      [input.workerId, leaseToken, leaseExpiresAt, nowIso, row.id],
    );
    const updatedJob = await readJobRow(tx, row.id);
    return { job: mapJob(updatedJob), leaseToken, attempt: null };
  });
}

/**
 * Extends the lease of a job held by this worker. Fails with CONFLICT when the token is stale or
 * the lease already expired (the worker must stop and let recovery take over).
 */
export async function renewLease(
  db: Database,
  input: { jobId: string; leaseToken: string; leaseMs?: number; now?: Date },
): Promise<JobRecord> {
  if (!nonEmpty(input.jobId) || !nonEmpty(input.leaseToken)) {
    throw new DomainError('VALIDATION_FAILED', 'jobId and leaseToken are required');
  }
  const leaseMs = input.leaseMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'leaseMs must be a positive integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
  return db.transaction(async (tx) => {
    const updated = await tx.query<JobRow>(
      'UPDATE job SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_expires_at > ? RETURNING *',
      [leaseExpiresAt, nowIso, input.jobId, input.leaseToken, nowIso],
    );
    if (!updated.rows[0]) {
      const exists = await tx.query<{ id: string }>('SELECT id FROM job WHERE id = ?', [input.jobId]);
      if (exists.rows.length === 0) throw new DomainError('NOT_FOUND', 'job not found', { jobId: input.jobId });
      throw new DomainError('CONFLICT', 'lease is no longer held by this worker', { jobId: input.jobId });
    }
    return mapJob(updated.rows[0]);
  });
}

async function updateAttempt(
  tx: DbExecutor,
  input: { jobId: string; attemptNo: number; state: JobAttemptState; remoteId?: string | null; errorCode?: string | null; errorMessage?: string | null; nowIso: string; onlyFrom?: JobAttemptState[] },
): Promise<void> {
  const params: unknown[] = [input.state, input.remoteId ?? null, input.errorCode ?? null, input.errorMessage ?? null, input.nowIso, input.jobId, input.attemptNo];
  let where = 'WHERE job_id = ? AND attempt_no = ?';
  if (input.onlyFrom && input.onlyFrom.length > 0) {
    where += ' AND state IN (' + input.onlyFrom.map(() => '?').join(', ') + ')';
    params.push(...input.onlyFrom);
  }
  await tx.query(
    'UPDATE job_attempt SET state = ?, remote_id = ?, error_code = ?, error_message = ?, updated_at = ? ' + where,
    params,
  );
}

async function fencedUpdate(
  tx: DbExecutor,
  input: {
    jobId: string;
    leaseToken: string;
    nowIso: string;
    set: string;
    setParams: unknown[];
    allowedStates: JobState[];
    notFoundMessage: string;
  },
): Promise<JobRow> {
  const stateMarks = input.allowedStates.map(() => '?').join(', ');
  const updated = await tx.query<JobRow>(
    'UPDATE job SET ' + input.set + ' WHERE id = ? AND lease_token = ? AND lease_expires_at > ? AND state IN (' + stateMarks + ') RETURNING *',
    [...input.setParams, input.jobId, input.leaseToken, input.nowIso, ...input.allowedStates],
  );
  if (updated.rows[0]) return updated.rows[0];
  const exists = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?', [input.jobId]);
  if (!exists.rows[0]) throw new DomainError('NOT_FOUND', 'job not found', { jobId: input.jobId });
  throw new DomainError('CONFLICT', input.notFoundMessage, { jobId: input.jobId, state: exists.rows[0].state });
}

/** Records that the vendor accepted the submission and returned a remote handle. */
export async function markJobAccepted(
  db: Database,
  input: { jobId: string; leaseToken: string; remoteId: string; pollDelayMs?: number; now?: Date },
): Promise<JobRecord> {
  if (!nonEmpty(input.remoteId)) throw new DomainError('VALIDATION_FAILED', 'remoteId is required');
  const pollDelayMs = input.pollDelayMs ?? 0;
  if (!Number.isSafeInteger(pollDelayMs) || pollDelayMs < 0) {
    throw new DomainError('VALIDATION_FAILED', 'pollDelayMs must be a non-negative integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nextRunAt = new Date(now.getTime() + pollDelayMs).toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "state = 'accepted', remote_id = ?, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, error_code = NULL, error_message = NULL, updated_at = ?",
      setParams: [input.remoteId, nextRunAt, nowIso],
      allowedStates: ['submitting'],
      notFoundMessage: 'lease lost before acceptance could be recorded',
    });
    await updateAttempt(tx, {
      jobId: input.jobId,
      attemptNo: toNumber(row.attempt_no),
      state: 'accepted',
      remoteId: input.remoteId,
      errorCode: null,
      errorMessage: null,
      nowIso,
    });
    return mapJob(row);
  });
}

/** Known failure before acceptance with retries exhausted: terminal, the vendor never accepted. */
export async function markJobFailed(
  db: Database,
  input: { jobId: string; leaseToken: string; code: string; message: string; now?: Date },
): Promise<JobRecord> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "state = 'failed', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, error_code = ?, error_message = ?, completed_at = ?, updated_at = ?",
      setParams: [input.code, input.message, nowIso, nowIso],
      allowedStates: ['submitting'],
      notFoundMessage: 'lease lost before failure could be recorded',
    });
    await updateAttempt(tx, {
      jobId: input.jobId,
      attemptNo: toNumber(row.attempt_no),
      state: 'failed',
      errorCode: input.code,
      errorMessage: input.message,
      nowIso,
      onlyFrom: ['started', 'submitted'],
    });
    return mapJob(row);
  });
}

/** Known rejection (invalid content, policy refusal): terminal, no vendor job was created. */
export async function markJobRejected(
  db: Database,
  input: { jobId: string; leaseToken: string; code: string; message: string; now?: Date },
): Promise<JobRecord> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "state = 'rejected', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, error_code = ?, error_message = ?, completed_at = ?, updated_at = ?",
      setParams: [input.code, input.message, nowIso, nowIso],
      allowedStates: ['submitting'],
      notFoundMessage: 'lease lost before rejection could be recorded',
    });
    await updateAttempt(tx, {
      jobId: input.jobId,
      attemptNo: toNumber(row.attempt_no),
      state: 'rejected',
      errorCode: input.code,
      errorMessage: input.message,
      nowIso,
    });
    return mapJob(row);
  });
}

/** Known failure before acceptance (rate limit, 5xx): safe to retry as a new attempt later. */
export async function markJobRetryable(
  db: Database,
  input: { jobId: string; leaseToken: string; code: string; message: string; delayMs: number; now?: Date },
): Promise<JobRecord> {
  if (!Number.isSafeInteger(input.delayMs) || input.delayMs < 0) {
    throw new DomainError('VALIDATION_FAILED', 'delayMs must be a non-negative integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nextRunAt = new Date(now.getTime() + input.delayMs).toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "state = 'queued', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, error_code = ?, error_message = ?, updated_at = ?",
      setParams: [nextRunAt, input.code, input.message, nowIso],
      allowedStates: ['submitting'],
      notFoundMessage: 'lease lost before retry could be scheduled',
    });
    await updateAttempt(tx, {
      jobId: input.jobId,
      attemptNo: toNumber(row.attempt_no),
      state: 'failed',
      errorCode: input.code,
      errorMessage: input.message,
      nowIso,
      onlyFrom: ['started', 'submitted'],
    });
    return mapJob(row);
  });
}

/**
 * The vendor outcome is unknown (timeout / connection lost / worker died while submitting).
 * The job parks in acceptance_unknown and is never resubmitted automatically.
 */
export async function markJobAcceptanceUnknown(
  db: Database,
  input: { jobId: string; leaseToken: string; code: string; message: string; now?: Date },
): Promise<JobRecord> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "state = 'acceptance_unknown', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, error_code = ?, error_message = ?, updated_at = ?",
      setParams: [nowIso, input.code, input.message, nowIso],
      allowedStates: ['submitting'],
      notFoundMessage: 'lease lost before unknown acceptance could be recorded',
    });
    await updateAttempt(tx, {
      jobId: input.jobId,
      attemptNo: toNumber(row.attempt_no),
      state: 'unknown',
      errorCode: input.code,
      errorMessage: input.message,
      nowIso,
      onlyFrom: ['started', 'submitted'],
    });
    return mapJob(row);
  });
}

/** Poll said "still running": reschedule the next poll and release the lease. */
export async function scheduleJobPoll(
  db: Database,
  input: { jobId: string; leaseToken: string; delayMs: number; now?: Date },
): Promise<JobRecord> {
  if (!Number.isSafeInteger(input.delayMs) || input.delayMs < 0) {
    throw new DomainError('VALIDATION_FAILED', 'delayMs must be a non-negative integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nextRunAt = new Date(now.getTime() + input.delayMs).toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: 'lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, updated_at = ?',
      setParams: [nextRunAt, nowIso],
      allowedStates: ['accepted'],
      notFoundMessage: 'lease lost before poll could be rescheduled',
    });
    return mapJob(row);
  });
}

/** Poll said done: switch to collecting (download and verify the result). */
export async function markJobCollecting(
  db: Database,
  input: { jobId: string; leaseToken: string; usage?: unknown; now?: Date },
): Promise<JobRecord> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "state = 'collecting', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, updated_at = ?, usage = COALESCE(?, usage)",
      setParams: [nowIso, nowIso, input.usage === undefined || input.usage === null ? null : JSON.stringify(input.usage)],
      allowedStates: ['accepted'],
      notFoundMessage: 'lease lost before collection could start',
    });
    return mapJob(row);
  });
}

/** Collection failed transiently: stay in collecting, release the lease, retry after delayMs. */
export async function scheduleJobCollectRetry(
  db: Database,
  input: { jobId: string; leaseToken: string; code: string; message: string; delayMs: number; now?: Date },
): Promise<JobRecord> {
  if (!Number.isSafeInteger(input.delayMs) || input.delayMs < 0) {
    throw new DomainError('VALIDATION_FAILED', 'delayMs must be a non-negative integer');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const nextRunAt = new Date(now.getTime() + input.delayMs).toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: "lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, next_run_at = ?, error_code = ?, error_message = ?, updated_at = ?",
      setParams: [nextRunAt, input.code, input.message, nowIso],
      allowedStates: ['collecting'],
      notFoundMessage: 'lease lost before collection retry could be scheduled',
    });
    return mapJob(row);
  });
}

export type TerminalJobState = 'succeeded' | 'failed' | 'cancelled' | 'expired';

/** Fenced terminal transition from accepted/collecting (remote work existed). */
export async function finishJob(
  db: Database,
  input: {
    jobId: string;
    leaseToken: string;
    terminalState: TerminalJobState;
    resultRef?: string | null;
    resultChecksum?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    usage?: unknown;
    now?: Date;
  },
): Promise<JobRecord> {
  if (input.terminalState === 'succeeded' && (!nonEmpty(input.resultRef) || !nonEmpty(input.resultChecksum))) {
    throw new DomainError('VALIDATION_FAILED', 'succeeded jobs require resultRef and resultChecksum');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const row = await fencedUpdate(tx, {
      jobId: input.jobId,
      leaseToken: input.leaseToken,
      nowIso,
      set: 'state = ?, result_ref = COALESCE(?, result_ref), result_checksum = COALESCE(?, result_checksum), ' +
        'error_code = ?, error_message = ?, usage = COALESCE(?, usage), lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, ' +
        'completed_at = ?, updated_at = ?',
      setParams: [
        input.terminalState,
        input.resultRef ?? null,
        input.resultChecksum ?? null,
        input.errorCode ?? null,
        input.errorMessage ?? null,
        input.usage === undefined || input.usage === null ? null : JSON.stringify(input.usage),
        nowIso,
        nowIso,
      ],
      allowedStates: ['accepted', 'collecting'],
      notFoundMessage: 'lease lost before the terminal state could be recorded',
    });
    return mapJob(row);
  });
}

/** Cancels a job that has not been dispatched yet. Unknown acceptances must be reconciled, not cancelled. */
export async function cancelJob(
  db: Database,
  input: { projectId: string; jobId: string; reason?: string; now?: Date },
): Promise<JobRecord> {
  if (!nonEmpty(input.projectId) || !nonEmpty(input.jobId)) {
    throw new DomainError('VALIDATION_FAILED', 'projectId and jobId are required');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const rowLock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  return db.transaction(async (tx) => {
    const found = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?' + rowLock, [input.jobId]);
    const row = found.rows[0];
    if (!row || row.project_id !== input.projectId) {
      throw new DomainError('NOT_FOUND', 'job not found', { jobId: input.jobId });
    }
    if (row.state === 'cancelled') return mapJob(row);
    if (row.state === 'acceptance_unknown') {
      throw new DomainError('CONFLICT', 'job acceptance is unknown; reconcile it instead of cancelling', { jobId: row.id });
    }
    if (row.state !== 'queued') {
      throw new DomainError('CONFLICT', 'only queued jobs can be cancelled; dispatched jobs may already be billed', { state: row.state });
    }
    await tx.query(
      "UPDATE job SET state = 'cancelled', error_code = 'CANCELLED', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
      [input.reason ?? 'cancelled before dispatch', nowIso, nowIso, row.id],
    );
    const updated = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?', [row.id]);
    return mapJob(updated.rows[0] as JobRow);
  });
}

export type ReconcileResolution = 'adopted' | 'not_accepted' | 'failed';

/**
 * Resolves an acceptance_unknown job with operator/vendor evidence.
 *   adopted      -> vendor handle found; move to accepted and continue polling
 *   not_accepted -> evidence vendor never accepted; queue a new explicit attempt
 *   failed       -> close as failed (e.g. vendor confirmed lost or written off)
 */
export async function resolveUnknownJob(
  db: Database,
  input: { projectId: string; jobId: string; resolution: ReconcileResolution; remoteId?: string; note?: string; now?: Date },
): Promise<JobRecord> {
  if (!nonEmpty(input.projectId) || !nonEmpty(input.jobId)) {
    throw new DomainError('VALIDATION_FAILED', 'projectId and jobId are required');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const rowLock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  return db.transaction(async (tx) => {
    const found = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?' + rowLock, [input.jobId]);
    const row = found.rows[0];
    if (!row || row.project_id !== input.projectId) {
      throw new DomainError('NOT_FOUND', 'job not found', { jobId: input.jobId });
    }
    if (row.state !== 'acceptance_unknown') {
      throw new DomainError('CONFLICT', 'job is not awaiting acceptance reconciliation', { state: row.state });
    }
    const attemptNo = toNumber(row.attempt_no);
    const note = input.note ?? '';
    if (input.resolution === 'adopted') {
      if (!nonEmpty(input.remoteId)) throw new DomainError('VALIDATION_FAILED', 'remoteId is required when adopting a remote handle');
      const duplicate = await tx.query<{ id: string }>('SELECT id FROM job WHERE kind = ? AND remote_id = ? AND id <> ?', [row.kind, input.remoteId, row.id]);
      if (duplicate.rows[0]) {
        throw new DomainError('CONFLICT', 'remote id is already attached to another job', { remoteId: input.remoteId, jobId: duplicate.rows[0].id });
      }
      await tx.query(
        "UPDATE job SET state = 'accepted', remote_id = ?, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, " +
          "next_run_at = ?, error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ? AND state = 'acceptance_unknown'",
        [input.remoteId, nowIso, nowIso, row.id],
      );
      await updateAttempt(tx, {
        jobId: row.id,
        attemptNo,
        state: 'accepted',
        remoteId: input.remoteId,
        errorCode: null,
        errorMessage: null,
        nowIso,
        onlyFrom: ['unknown', 'started', 'submitted'],
      });
    } else if (input.resolution === 'not_accepted') {
      await tx.query(
        "UPDATE job SET state = 'queued', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, " +
          "next_run_at = ?, error_code = 'RECONCILED_NOT_ACCEPTED', error_message = ?, updated_at = ? WHERE id = ? AND state = 'acceptance_unknown'",
        [nowIso, note, nowIso, row.id],
      );
      await updateAttempt(tx, {
        jobId: row.id,
        attemptNo,
        state: 'failed',
        errorCode: 'NOT_ACCEPTED',
        errorMessage: note,
        nowIso,
        onlyFrom: ['unknown', 'started', 'submitted'],
      });
    } else if (input.resolution === 'failed') {
      await tx.query(
        "UPDATE job SET state = 'failed', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, " +
          "error_code = 'MANUAL_CLOSED', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ? AND state = 'acceptance_unknown'",
        [note, nowIso, nowIso, row.id],
      );
      await updateAttempt(tx, {
        jobId: row.id,
        attemptNo,
        state: 'failed',
        errorCode: 'MANUAL_CLOSED',
        errorMessage: note,
        nowIso,
      });
    } else {
      throw new DomainError('VALIDATION_FAILED', 'resolution must be adopted, not_accepted or failed');
    }
    const updated = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?', [row.id]);
    return mapJob(updated.rows[0] as JobRow);
  });
}

export interface CleanupResult {
  jobsDeleted: number;
  outboxDeleted: number;
}

/**
 * Cleanup policy: terminal jobs are pruned after retentionMs (default 30 days) together with
 * their attempts; dispatched outbox rows are pruned after outboxRetentionMs (default 7 days).
 * Active jobs and undispatched outbox rows are never removed.
 */
export async function cleanupJobs(
  db: Database,
  input: { now?: Date; retentionMs?: number; outboxRetentionMs?: number; limit?: number } = {},
): Promise<CleanupResult> {
  const now = input.now ?? new Date();
  const retentionMs = input.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
  const outboxRetentionMs = input.outboxRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
  const limit = input.limit ?? 500;
  if (!Number.isSafeInteger(retentionMs) || retentionMs < 0) throw new DomainError('VALIDATION_FAILED', 'retentionMs must be a non-negative integer');
  if (!Number.isSafeInteger(outboxRetentionMs) || outboxRetentionMs < 0) throw new DomainError('VALIDATION_FAILED', 'outboxRetentionMs must be a non-negative integer');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 10000');
  const cutoff = new Date(now.getTime() - retentionMs).toISOString();
  return db.transaction(async (tx) => {
    const deletedJobs = await tx.query<{ id: string }>(
      "DELETE FROM job WHERE id IN (SELECT id FROM job WHERE state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired') " +
        'AND completed_at IS NOT NULL AND completed_at <= ? ORDER BY completed_at ASC LIMIT ?) RETURNING id',
      [cutoff, limit],
    );
    const outboxDeleted = await pruneOutbox(tx, { now, retentionMs: outboxRetentionMs, limit });
    return { jobsDeleted: deletedJobs.rows.length, outboxDeleted };
  });
}

/**
 * Local cancellation that ALWAYS stops a non-terminal job immediately.
 * Unlike cancelJob (which only cancels pre-dispatch queued jobs), this cancels queued,
 * submitting, accepted, collecting and acceptance_unknown jobs atomically by revoking
 * the lease token, so an in-flight worker step can never write over the cancellation.
 */
export async function forceCancelJobLocal(
  db: Database,
  input: { projectId: string; jobId: string; reason?: string; now?: Date },
): Promise<JobRecord> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const rowLock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  const result = await db.transaction(async (tx) => {
    const found = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?' + rowLock, [input.jobId]);
    const row = found.rows[0];
    if (!row || row.project_id !== input.projectId) {
      throw new DomainError('NOT_FOUND', 'job not found', { jobId: input.jobId });
    }
    if (TERMINAL_JOB_STATES.includes(row.state as JobState)) return { job: mapJob(row), changed: false };
    await tx.query(
      "UPDATE job SET state = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, error_code = 'CANCELLED', error_message = ?, completed_at = ?, updated_at = ? WHERE id = ?",
      [input.reason ?? '已被用户取消', nowIso, nowIso, row.id],
    );
    await tx.query(
      "UPDATE job_attempt SET state = 'rejected', error_code = 'CANCELLED', error_message = ?, updated_at = ? WHERE job_id = ? AND state = 'started'",
      [input.reason ?? '已被用户取消', nowIso, row.id],
    );
    const updated = await tx.query<JobRow>('SELECT * FROM job WHERE id = ?', [row.id]);
    return { job: mapJob(updated.rows[0] as JobRow), changed: true };
  });
  if (result.changed) {
    // Stop any in-process local ffmpeg child immediately so cancelled video edits do not keep burning CPU.
    const { killLocalVideoJob } = await import('./video-edit.js');
    killLocalVideoJob(input.jobId);
    await db.query(
      "UPDATE image_candidate SET status = 'failed', error_code = 'CANCELLED', error_message = ?, completed_at = ? WHERE job_id = ? AND status = 'pending'",
      [input.reason ?? '已被用户取消', nowIso, input.jobId],
    ).catch(() => undefined);
    await db.query(
      "UPDATE image_generation SET status = CASE WHEN EXISTS (SELECT 1 FROM image_candidate WHERE generation_id = image_generation.id AND status = 'ready') THEN 'partial' ELSE 'failed' END, error_code = COALESCE(error_code, 'CANCELLED'), completed_at = COALESCE(completed_at, ?) WHERE id IN (SELECT generation_id FROM image_candidate WHERE job_id = ?)",
      [nowIso, input.jobId],
    ).catch(() => undefined);
  }
  return result.job;
}

export async function nudgeJobsDueNow(
  db: DbExecutor,
  input: { jobIds?: string[]; generationId?: string; minAgeMs?: number; now?: Date },
): Promise<string[]> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const staleCutoff = new Date(now.getTime() - (input.minAgeMs ?? 2000)).toISOString();
  const nudged: string[] = [];
  const rows = await db.query<{ id: string; next_run_at: string | Date; updated_at: string | Date }>(
    "SELECT id, next_run_at, updated_at FROM job WHERE state IN ('queued', 'accepted', 'collecting') AND lease_token IS NULL" +
      (input.generationId ? " AND payload LIKE '%' || ? || '%'" : '') +
      (input.jobIds && input.jobIds.length > 0 ? ' AND id IN (' + input.jobIds.map(() => '?').join(', ') + ')' : ''),
    [
      ...(input.generationId ? [input.generationId] : []),
      ...(input.jobIds ?? []),
    ],
  );
  for (const r of rows.rows) {
    const nextMs = Date.parse(String(r.next_run_at));
    const updMs = Date.parse(String(r.updated_at));
    if (Number.isFinite(nextMs) && nextMs > now.getTime() + 1000 && (!Number.isFinite(updMs) || updMs <= Date.parse(staleCutoff))) {
      await db.query("UPDATE job SET next_run_at = ?, updated_at = ? WHERE id = ? AND lease_token IS NULL AND state IN ('queued', 'accepted', 'collecting')", [nowIso, nowIso, r.id]);
      nudged.push(r.id);
    }
  }
  return nudged;
}

type WorkerWakeHandler = () => void;
const wakeHandlers = new Set<WorkerWakeHandler>();
export function registerWorkerWakeHandler(handler: WorkerWakeHandler): () => void {
  wakeHandlers.add(handler);
  return () => { wakeHandlers.delete(handler); };
}
export function notifyWorkerWake(): void {
  for (const fn of wakeHandlers) {
    try { fn(); } catch { /* wakeups are best-effort */ }
  }
}
