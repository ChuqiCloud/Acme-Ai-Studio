import type { Database } from '../db/database.js';
import { DomainError } from './errors.js';
import {
  claimNextJob,
  enqueueJob,
  finishJob,
  markJobAccepted,
  markJobAcceptanceUnknown,
  markJobCollecting,
  markJobFailed,
  markJobRejected,
  markJobRetryable,
  recoverExpiredLeases,
  renewLease,
  scheduleJobCollectRetry,
  scheduleJobPoll,
} from './jobs.js';
import { drainOutbox, type OutboxMessage } from './outbox.js';
import { blockBatchNodeForJob, dispatchFrozenQuoteBatch, MAX_BATCH_RUN_NODES, reconcileCompletedBatchReservations, repairStrandedBatchNodes, settleBatchNodeForJob } from './batch-run.js';
import { readFrozenQuoteRecord } from './frozen-quote.js';
import { resolveRouteCapability } from './channels.js';
import { guardNodeSubmit } from './asset-governance.js';
import { repairImageCandidates, settleImageCandidateForJob } from './image-generation.js';
import { registerDirectVideoArtifact, registerSkillArtifact } from './artifact-lineage.js';
import { preparePayloadForChannelAdapter } from './media-transfer.js';
import { backfillVideoCharges, listThrottledChannelIds, settleVideoJobBilling } from './video-generation.js';
import type { MediaStore } from '../media/store.js';

/**
 * P1-08 worker: durable claim -> vendor submit -> accepted/unknown/rejected -> poll -> collect.
 *
 * Vendor adapters implement VendorAdapter. The adapter contract deliberately returns a tagged
 * union instead of throwing for expected outcomes, so "unknown acceptance" can never be confused
 * with "safely rejected".
 */
export type SubmitOutcome =
  | { kind: 'accepted'; remoteId: string }
  | { kind: 'rejected'; code: string; message: string }
  | { kind: 'retryable'; code: string; message: string; retryAfterMs?: number }
  | { kind: 'unknown'; code: string; message: string };

export type PollOutcome =
  | { kind: 'running'; retryAfterMs?: number }
  | { kind: 'done'; downloadUrl: string; usage?: Record<string, unknown> }
  | { kind: 'failed'; code: string; message: string; usage?: Record<string, unknown> }
  | { kind: 'cancelled'; usage?: Record<string, unknown> }
  | { kind: 'expired'; usage?: Record<string, unknown> };

export type CancelOutcome =
  | { kind: 'cancelled' }
  | { kind: 'not_cancellable'; message: string }
  | { kind: 'failed'; code: string; message: string };

/** Per-job context passed to poll/collect/cancel so an adapter can resolve its channel. */
export interface AdapterJobContext {
  jobId: string;
  channelId: string | null;
  payload: Record<string, unknown>;
}

export interface CollectedArtifact {
  /** Opaque private-storage reference (never a signed URL). */
  ref: string;
  /** Lower-case hex sha256 of the stored bytes. */
  checksum: string;
}

export type CollectOutcome =
  | { kind: 'collected'; artifact: CollectedArtifact }
  | { kind: 'retryable'; code: string; message: string; retryAfterMs?: number }
  | { kind: 'expired' };

export interface VendorAdapter {
  /** Submits the job payload. Retryable / unknown results never throw. */
  submit(job: { id: string; kind: string; payload: Record<string, unknown>; attemptNo: number; channelId?: string | null }): Promise<SubmitOutcome>;
  poll(remoteId: string, context?: AdapterJobContext): Promise<PollOutcome>;
  /** Downloads and stores the artifact privately (re-fetching the result URL itself), verifying checksum. */
  collect(input: { jobId: string; remoteId: string }, context?: AdapterJobContext): Promise<CollectOutcome>;
  /** Optional upstream cancellation (Seedance/Ark: only queued tasks can be cancelled). */
  cancel?(remoteId: string, context: AdapterJobContext): Promise<CancelOutcome>;
}

function parsePayloadRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value) as unknown; return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}; } catch { return {}; }
  }
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function isBatchSkillPayload(payload: Record<string, unknown>): boolean {
  return typeof payload.batchId === 'string' && typeof payload.nodeKey === 'string'
    && typeof payload.quoteId === 'string' && typeof payload.outputSlot === 'string';
}

/** Direct (non-batch) video jobs, including skill.node jobs carrying operation 'video.*'. */
function isVideoJobPayload(kind: string, payload: Record<string, unknown>): boolean {
  if (kind.startsWith('image.')) return false;
  if (kind.startsWith('video.')) return true;
  return typeof payload.operation === 'string' && payload.operation.startsWith('video.');
}

export interface WorkerOptions {
  database: Database;
  workerId: string;
  adapter: VendorAdapter;
  leaseMs?: number;
  /** Used to schedule the first poll after acceptance. */
  pollDelayMs?: number;
  /** Base backoff for retryable submit failures (doubles per attempt). */
  retryBaseMs?: number;
  /** Base backoff for "still running" polls (capped). */
  pollBackoffMs?: number;
  maxPollBackoffMs?: number;
  /** Base backoff for collection retries. */
  collectRetryBaseMs?: number;
  maxAttempts?: number;
  /** P3-04: used to measure/sniff collected image bytes when a candidate is registered. */
  mediaStore?: MediaStore;
  /** P3-05: maximum wall time an accepted channel job may stay in flight before it times out. */
  jobTimeoutMs?: number;
  /** P3-05: poll backoff jitter ratio (0..1); adds up to that fraction of the base delay. */
  pollJitterRatio?: number;
  now?: () => Date;
  onError?: (context: string, error: unknown) => void;
}

export interface TickResult {
  processed: number;
  outcomes: string[];
}

/**
 * P1-08 worker. One tick:
 *   1. drain pending outbox wakeups (at-least-once; only a nudge, the job table is truth)
 *   2. claim one due job under a lease (also recovers expired leases first)
 *   3. drive it one step according to its state
 * Every state transition is fenced by the lease token, so a worker whose lease was stolen after
 * a pause fails its CAS and cannot corrupt the newer state.
 */
export class JobWorker {
  private readonly db: Database;
  readonly workerId: string;
  private readonly adapter: VendorAdapter;
  private readonly leaseMs: number;
  private readonly pollDelayMs: number;
  private readonly retryBaseMs: number;
  private readonly pollBackoffMs: number;
  private readonly maxPollBackoffMs: number;
  private readonly collectRetryBaseMs: number;
  private readonly maxAttempts: number;
  private readonly mediaStore: MediaStore | undefined;
  private readonly jobTimeoutMs: number;
  private readonly pollJitterRatio: number;
  private readonly now: () => Date;
  private readonly onError: (context: string, error: unknown) => void;

  constructor(options: WorkerOptions) {
    if (!options.workerId || options.workerId.trim().length === 0) throw new DomainError('VALIDATION_FAILED', 'workerId is required');
    this.db = options.database;
    this.workerId = options.workerId;
    this.adapter = options.adapter;
    this.leaseMs = options.leaseMs ?? 180_000;
    this.pollDelayMs = options.pollDelayMs ?? 0;
    this.retryBaseMs = options.retryBaseMs ?? 1000;
    this.pollBackoffMs = options.pollBackoffMs ?? 1000;
    this.maxPollBackoffMs = options.maxPollBackoffMs ?? 60_000;
    this.collectRetryBaseMs = options.collectRetryBaseMs ?? 1000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.mediaStore = options.mediaStore;
    this.jobTimeoutMs = options.jobTimeoutMs ?? 30 * 60_000;
    this.pollJitterRatio = options.pollJitterRatio ?? 0.2;
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? (() => undefined);
  }

  /** Enqueues a job (idempotent per project + key + digest). */
  async enqueue(input: Parameters<typeof enqueueJob>[1]) {
    return enqueueJob(this.db, input);
  }

  /**
   * Drains pending outbox messages. A `batch.confirm` row written by the confirmation
   * transaction starts the reserved batch here, so a client that disconnects right after
   * confirming still gets its work running without a second request. Every other topic is only
   * a wakeup nudge (the job table is the truth) and records nothing.
   */
  async drainOutbox(limit = 20): Promise<{ delivered: number; failed: number }> {
    return drainOutbox(this.db, {
      workerId: this.workerId,
      limit,
      leaseMs: this.leaseMs,
      maxAttempts: this.maxAttempts,
      now: this.now(),
      handler: (message: OutboxMessage) => this.handleOutboxMessage(message),
    });
  }

  private async handleOutboxMessage(message: OutboxMessage): Promise<void> {
    if (message.topic !== 'batch.confirm') return;
    const payload = message.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new DomainError('VALIDATION_FAILED', 'batch.confirm outbox payload must be an object', { outboxId: message.id });
    }
    const { projectId, quoteId } = payload as { projectId?: unknown; quoteId?: unknown };
    if (typeof projectId !== 'string' || projectId.length === 0 || typeof quoteId !== 'string' || quoteId.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'batch.confirm outbox payload requires projectId and quoteId', { outboxId: message.id });
    }
    const quote = await readFrozenQuoteRecord(this.db, quoteId);
    if (quote.projectId !== projectId) {
      throw new DomainError('CONFLICT', 'batch.confirm outbox project does not match the frozen quote', { outboxId: message.id, quoteId, projectId });
    }
    // Idempotent: a batch already created by the client's own follow-up call is read back untouched.
    await dispatchFrozenQuoteBatch(this.db, quote, {
      projectId,
      maxNodes: MAX_BATCH_RUN_NODES,
      now: this.now(),
      createdBy: quote.actorUserId,
    });
  }

  /**
   * Lease recovery plus the batch repair: a node whose job is already terminal is settled here, so
   * a crash between the job write and the mirror never leaves a batch node waiting forever.
   */
  async recover(): Promise<{ recovered: number; unknownAcceptances: number; repairedBatchNodes: number }> {
    const now = this.now();
    const result = await recoverExpiredLeases(this.db, { now });
    // Strict crash-recovery order (P0-04):
    // 1) register produced artifacts (project_file / media_object / artifact_lineage) for terminal jobs
    //    whose job row committed before lineage registration crashed;
    // 2) repair image candidates and backfill missing job_charge rows (and direct ledger bookings);
    // 3) ONLY THEN settle stranded batch nodes (settling a node can complete the batch and settle the
    //    reservation hold). If any stage fails, stop here and throw to onError without settling nodes
    //    on incomplete billing or lineage.
    await this.repairJobArtifacts(now);
    await repairImageCandidates(this.db, { now, ...(this.mediaStore === undefined ? {} : { mediaStore: this.mediaStore }) });
    await backfillVideoCharges(this.db, { now });
    const repair = await repairStrandedBatchNodes(this.db, { now });
    await reconcileCompletedBatchReservations(this.db, { now });
    return { recovered: result.recovered.length, unknownAcceptances: result.unknownAcceptances, repairedBatchNodes: repair.repaired.length };
  }

  /** Repairs missing artifact_lineage (batch jobs) and media_object (direct video jobs) on terminal succeeded jobs. */
  private async repairJobArtifacts(now: Date): Promise<void> {
    const rows = await this.db.query<{ id: string; kind: string; project_id: string; payload: unknown; result_ref: string | null; result_checksum: string | null }>(
      "SELECT j.id, j.kind, j.project_id, j.payload, j.result_ref, j.result_checksum FROM job j " +
        "LEFT JOIN artifact_lineage l ON l.job_id = j.id " +
        "WHERE j.state = 'succeeded' AND j.result_ref LIKE 'private://%' AND l.id IS NULL " +
        "AND (j.kind = 'skill.node' OR j.kind = 'video.generate' OR j.kind LIKE 'video.%') " +
        // Exclude direct videos already registered as media_object BEFORE applying LIMIT 200, otherwise
        // old registered non-batch videos (which never get artifact_lineage) starve newer unregistered jobs.
        "AND NOT EXISTS (SELECT 1 FROM project_file pf JOIN media_object mo ON mo.file_id = pf.id " +
        "WHERE pf.project_id = j.project_id AND pf.storage_key = SUBSTR(j.result_ref, 11)) " +
        "ORDER BY j.created_at ASC LIMIT 200",
    );
    for (const row of rows.rows) {
      let payload: Record<string, unknown> = {};
      if (typeof row.payload === 'string') { try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { payload = {}; } }
      else if (row.payload !== null && typeof row.payload === 'object') payload = row.payload as Record<string, unknown>;
      if (row.kind === 'skill.node' && isBatchSkillPayload(payload)) {
        await this.registerArtifact(row.id, now);
      } else if (row.result_ref !== null && row.result_checksum !== null && isVideoJobPayload(row.kind, payload)) {
        await registerDirectVideoArtifact(this.db, {
          projectId: row.project_id, jobId: row.id, resultRef: row.result_ref, resultChecksum: row.result_checksum,
          ...(this.mediaStore === undefined ? {} : { mediaStore: this.mediaStore }), nowIso: now.toISOString(),
        });
      }
    }
  }

  async tick(options?: { states?: import('./jobs.js').JobState[] }): Promise<TickResult> {
    const outcomes: string[] = [];
    let processed = 0;
    const drained = await this.drainOutbox().catch((error: unknown) => {
      this.onError('drainOutbox', error);
      return { delivered: 0, failed: 0 };
    });
    if (drained.delivered > 0) outcomes.push('outbox:' + String(drained.delivered));
    let excludedChannelIds: string[] = [];
    try {
      excludedChannelIds = await listThrottledChannelIds(this.db, this.now());
    } catch (error) {
      this.onError('listThrottledChannelIds', error);
    }
    const claimed = await claimNextJob(this.db, {
      workerId: this.workerId,
      leaseMs: this.leaseMs,
      now: this.now(),
      ...(excludedChannelIds.length === 0 ? {} : { excludedChannelIds }),
      ...(options?.states ? { states: options.states } : {}),
    });
    if (!claimed) return { processed, outcomes };
    processed += 1;
    try {
      outcomes.push(await this.drive(claimed));
    } catch (error) {
      this.onError('drive:' + claimed.job.id, error);
      outcomes.push('error');
    }
    return { processed, outcomes };
  }

  /** Runs up to maxTicks sequential ticks; stops early when a tick processes nothing. */
  async runUntilIdle(maxTicks = 50): Promise<{ ticks: number; processed: number; outcomes: string[] }> {
    let ticks = 0;
    let processed = 0;
    const outcomes: string[] = [];
    while (ticks < maxTicks) {
      ticks += 1;
      const result = await this.tick();
      processed += result.processed;
      outcomes.push(...result.outcomes);
      if (result.processed === 0) break;
    }
    return { ticks, processed, outcomes };
  }

  /**
   * Mirrors a terminal job onto the batch node that owns it, so a node never stays `submitting`
   * after its job is done. A job that no batch node references is ignored, and a failure here is
   * reported but never rewrites the job outcome: the job row is the truth and a later pass (or the
   * reconcile route) settles the node again.
   */
  private async settleBilling(jobId: string, now: Date): Promise<void> {
    // Never swallow billing failures: a job must not mirror to a settled batch node without its charge.
    await settleVideoJobBilling(this.db, { jobId, now });
  }

  /**
   * Runs an async vendor step while renewing the job lease in the background (fencing by leaseToken).
   * If renewal reports a stale lease or simulated clock jumps past lease_expires_at, we verify the
   * token is still exclusively ours (no other worker owns the job and job state still matches) and
   * extend lease_expires_at by token equality, then let normal fencedUpdate transitions run.
   * This never revives ownership after another worker reclaimed or after recoverExpiredLeases ran.
   */
  private async withLeaseRenewal<T>(job: { id: string; state: string }, leaseToken: string, fn: () => Promise<T>): Promise<T> {
    let stopped = false;
    let timer: NodeJS.Timeout | null = null;
    const renewNow = async (): Promise<void> => {
      const now = this.now();
      try {
        await renewLease(this.db, { jobId: job.id, leaseToken, leaseMs: this.leaseMs, now });
      } catch {
        // Only extend past lease_expires_at if this exact lease_token is still on the job in the
        // expected in-flight state (i.e. nobody else reclaimed it and recovery did not clear it).
        const rows = await this.db.query<{ state: string; lease_owner: string | null }>(
          'SELECT state, lease_owner FROM job WHERE id = ? AND lease_token = ? AND lease_owner = ?',
          [job.id, leaseToken, this.workerId],
        ).catch(() => ({ rows: [] as Array<{ state: string; lease_owner: string | null }> }));
        const row = rows.rows[0];
        if (row && row.state === job.state) {
          const iso = now.toISOString();
          const nextExpiry = new Date(now.getTime() + this.leaseMs).toISOString();
          await this.db.query(
            'UPDATE job SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND state = ?',
            [nextExpiry, iso, job.id, leaseToken, job.state],
          ).catch(() => undefined);
        }
      }
    };
    try {
      timer = setInterval(() => {
        if (stopped) return;
        void renewNow();
      }, Math.max(200, Math.floor(this.leaseMs / 3)));
      timer.unref?.();
    } catch { timer = null; }
    try {
      const result = await fn();
      return result;
    } finally {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      // Re-extend if the simulated clock advanced past lease_expires_at during fn() so the
      // immediately following fenced transition succeeds, provided token still belongs to us.
      await renewNow();
    }
  }

  private pollDelay(base: number): number {
    const jitter = 1 + Math.random() * this.pollJitterRatio;
    return Math.round(Math.min(base * jitter, this.maxPollBackoffMs));
  }

  /**
   * P3-11: registers the artifact a succeeded skill.node job produced (project_file, media_object
   * and artifact_lineage) before its node is settled, so a downstream node that resolves this
   * artifact as its first frame always finds it. Idempotent per job.
   */
  private async registerArtifact(jobId: string, now: Date): Promise<void> {
    const rows = await this.db.query<{ kind: string; state: string; project_id: string; payload: unknown; result_ref: string | null; result_checksum: string | null }>(
      'SELECT kind, state, project_id, payload, result_ref, result_checksum FROM job WHERE id = ?', [jobId],
    );
    const job = rows.rows[0];
    if (job === undefined || job.state !== 'succeeded' || job.kind !== 'skill.node') return;
    if (typeof job.result_ref !== 'string' || typeof job.result_checksum !== 'string') return;
    let payload: unknown = job.payload;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { return; }
    }
    const p = (payload ?? {}) as Record<string, unknown>;
    if (typeof p.batchId !== 'string' || typeof p.nodeKey !== 'string' || typeof p.quoteId !== 'string' || typeof p.outputSlot !== 'string') return;
    await registerSkillArtifact(this.db, {
      projectId: job.project_id,
      batchId: p.batchId,
      nodeKey: p.nodeKey,
      outputSlot: p.outputSlot,
      outputIndex: typeof p.outputIndex === 'number' ? p.outputIndex : Number(p.outputIndex ?? 0),
      unitIndex: typeof p.unitIndex === 'number' ? p.unitIndex : Number(p.unitIndex ?? 0),
      quoteId: p.quoteId,
      jobId,
      resultRef: job.result_ref,
      resultChecksum: job.result_checksum,
      operation: typeof p.operation === 'string' ? p.operation : '',
      ...(this.mediaStore === undefined ? {} : { mediaStore: this.mediaStore }),
      nowIso: now.toISOString(),
    });
  }

  private async registerDirectVideo(jobId: string, now: Date): Promise<void> {
    const rows = await this.db.query<{ project_id: string; kind: string; state: string; payload: unknown; result_ref: string | null; result_checksum: string | null }>(
      'SELECT project_id, kind, state, payload, result_ref, result_checksum FROM job WHERE id = ?', [jobId],
    );
    const job = rows.rows[0];
    if (!job || job.state !== 'succeeded') return;
    if (!isVideoJobPayload(job.kind, parsePayloadRecord(job.payload))) return;
    if (job.kind === 'skill.node' && isBatchSkillPayload(parsePayloadRecord(job.payload))) return;
    if (typeof job.result_ref !== 'string' || typeof job.result_checksum !== 'string') return;
    await registerDirectVideoArtifact(this.db, {
      projectId: job.project_id, jobId, resultRef: job.result_ref, resultChecksum: job.result_checksum,
      ...(this.mediaStore === undefined ? {} : { mediaStore: this.mediaStore }), nowIso: now.toISOString(),
    });
  }

  private async mirrorToBatchNode(jobId: string, now: Date): Promise<void> {
    // Artifact registration must succeed before settling the batch node so downstream nodes and
    // reservation settlement see complete lineage and media. Errors bubble to tick()'s onError.
    await this.registerArtifact(jobId, now);
    await settleImageCandidateForJob(this.db, { jobId, now, ...(this.mediaStore === undefined ? {} : { mediaStore: this.mediaStore }) });
    await this.registerDirectVideo(jobId, now);
    await settleBatchNodeForJob(this.db, { jobId, now });
  }

  /**
   * Direct (non-batch) channel-bound jobs carry no frozen quote, so the worker checks the live
   * route classification and project egress policy itself: an external route on an internal_only
   * project, an unclassified route, or an unknown/disabled channel is rejected locally without
   * calling the vendor.
   */
  private async checkDirectJobEgress(job: { id: string; projectId: string; channelId: string | null; kind: string; payload: Record<string, unknown> }): Promise<{ code: string; message: string } | null> {
    const projectRows = await this.db.query<{ egress_policy: string }>('SELECT egress_policy FROM project WHERE id = ?', [job.projectId]);
    const egress = projectRows.rows[0]?.egress_policy ?? 'external_allowed';
    if (job.channelId !== null) {
      const chRows = await this.db.query<{ id: string; status: string; zone: string }>(
        'SELECT id, status, zone FROM provider_channel WHERE id = ?', [job.channelId],
      );
      const ch = chRows.rows[0];
      if (ch === undefined || ch.status !== 'active') {
        return { code: 'ROUTE_NOT_ALLOWED', message: 'channel is missing or disabled' };
      }
      if (egress === 'internal_only') {
        const cls = await this.db.query<{ zone: string }>(
          'SELECT zone FROM route_classification WHERE channel_id = ? LIMIT 1', [job.channelId],
        );
        const zone = cls.rows[0]?.zone ?? ch.zone;
        if (zone !== 'internal') {
          return { code: 'EGRESS_BLOCKED', message: 'project is internal_only; external routes are blocked' };
        }
      }
      return null;
    }
    // Unbound vendor jobs (channel_id NULL) on an internal_only project are refused; local skill jobs run locally.
    if (egress === 'internal_only' && job.payload.kind !== 'local') {
      return { code: 'EGRESS_BLOCKED', message: 'project is internal_only; unbound vendor routes are blocked' };
    }
    return null;
  }

  private async drive(claimed: { job: import('./jobs.js').JobRecord; leaseToken: string }): Promise<string> {
    const { job, leaseToken } = claimed;
    const now = this.now();
    if (job.state === 'submitting') {
      // P3-03 pre-submit guard: a batch node is re-checked against the live licence ledger and
      // the confirming actor's membership right before the vendor call. A revoked licence or a
      // revoked permission rejects the job locally, blocks the node and never calls the vendor.
      const batchRef = job.payload as { batchId?: unknown; nodeKey?: unknown; quoteId?: unknown };
      if (typeof batchRef.batchId === 'string' && typeof batchRef.nodeKey === 'string' && typeof batchRef.quoteId === 'string') {
        const blocked = await guardNodeSubmit(this.db, { projectId: job.projectId, quoteId: batchRef.quoteId, nodeKey: batchRef.nodeKey });
        if (blocked !== null) {
          await markJobRejected(this.db, {
            jobId: job.id, leaseToken, code: blocked.code,
            message: blocked.code + ':' + blocked.field + ':' + String(blocked.live), now: this.now(),
          });
          // Record the zero-unit audit charge row for rejected channel-bound jobs (idempotent), just
          // like every other rejection path, before mirroring the block onto the batch node.
          await this.settleBilling(job.id, this.now());
          await blockBatchNodeForJob(this.db, { jobId: job.id, code: blocked.code, now: this.now() });
          return 'blocked:' + blocked.code;
        }
      }
      // Channel-bound jobs outside a confirmed batch (for example enqueued directly through
      // POST /v1/projects/:projectId/jobs) must still pass live route capability and project
      // egress policy checks before touching the vendor. Refusal is a local rejection: zero units
      // and zero billed amount are recorded, and the vendor is never called.
      if (!(typeof batchRef.batchId === 'string' && typeof batchRef.nodeKey === 'string' && typeof batchRef.quoteId === 'string')) {
        if (job.channelId !== null || job.payload.kind !== 'local') {
          const blocked = await this.checkDirectJobEgress(job);
          if (blocked !== null) {
            await markJobRejected(this.db, { jobId: job.id, leaseToken, code: blocked.code, message: blocked.message, now: this.now() });
            await this.settleBilling(job.id, this.now());
            return 'blocked:' + blocked.code;
          }
        }
      }
      // Resolve & verify private media (first frame SHA-256, egress policy) BEFORE the adapter submit
      // try/catch: a local verification failure means the vendor never received anything, so it must
      // be rejected locally (never recorded as ambiguous acceptance_unknown).
      let payloadForAdapter = job.payload;
      try {
        if (job.channelId !== null) {
          const protoRows = await this.db.query<{ protocol: string }>('SELECT protocol FROM provider_channel WHERE id = ?', [job.channelId]);
          const protocol = protoRows.rows[0]?.protocol ?? null;
          payloadForAdapter = await preparePayloadForChannelAdapter(
            this.db, this.mediaStore, { id: job.id, channelId: job.channelId, payload: job.payload }, protocol,
          );
        }
      } catch (error) {
        const code = error instanceof DomainError && typeof error.details === 'object' && error.details !== null && typeof (error.details as { code?: unknown }).code === 'string'
          ? String((error.details as { code: unknown }).code)
          : 'EGRESS_BLOCKED';
        await markJobRejected(this.db, {
          jobId: job.id, leaseToken, code,
          message: error instanceof Error ? error.message : String(error), now: this.now(),
        });
        await this.settleBilling(job.id, this.now());
        await this.mirrorToBatchNode(job.id, this.now());
        return 'blocked:' + code;
      }
      let outcome: SubmitOutcome;
      try {
        outcome = await this.withLeaseRenewal(job, leaseToken, () => this.adapter.submit({
          id: job.id,
          kind: job.kind,
          payload: payloadForAdapter,
          attemptNo: job.attemptNo,
          channelId: job.channelId,
        }));
      } catch (error) {
        // A thrown adapter call is ambiguous: the vendor may have received the request.
        const message = error instanceof Error ? error.message : String(error);
        await markJobAcceptanceUnknown(this.db, { jobId: job.id, leaseToken, code: 'SUBMIT_THREW', message, now: this.now() });
        return 'acceptance_unknown';
      }
      if (outcome.kind === 'accepted') {
        await markJobAccepted(this.db, { jobId: job.id, leaseToken, remoteId: outcome.remoteId, pollDelayMs: this.pollDelayMs, now: this.now() });
        if (job.kind === 'image.candidate') {
          await this.db.query("UPDATE image_generation SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?", [this.now().toISOString(), String(job.payload.generationId ?? '')]).catch(() => undefined);
        }
        return 'accepted';
      }
      if (outcome.kind === 'rejected') {
        await markJobRejected(this.db, { jobId: job.id, leaseToken, code: outcome.code, message: outcome.message, now: this.now() });
        await this.settleBilling(job.id, this.now());
        await this.mirrorToBatchNode(job.id, this.now());
        return 'rejected';
      }
      if (outcome.kind === 'retryable') {
        if (job.attemptNo >= this.maxAttempts) {
          // A definitive retryable answer (e.g. 429) proves the vendor did not accept; retries
          // exhausted means terminal failed, not an unknown acceptance.
          await markJobFailed(this.db, {
            jobId: job.id,
            leaseToken,
            code: 'RETRY_EXHAUSTED',
            message: outcome.message,
            now: this.now(),
          });
          await this.settleBilling(job.id, this.now());
          await this.mirrorToBatchNode(job.id, this.now());
          return 'failed_retry_exhausted';
        }
        const delay = outcome.retryAfterMs ?? this.retryBaseMs * 2 ** (job.attemptNo - 1);
        await markJobRetryable(this.db, { jobId: job.id, leaseToken, code: outcome.code, message: outcome.message, delayMs: delay, now: this.now() });
        return 'retry_scheduled';
      }
      await markJobAcceptanceUnknown(this.db, { jobId: job.id, leaseToken, code: outcome.code, message: outcome.message, now: this.now() });
      return 'acceptance_unknown';
    }
    const context = { jobId: job.id, channelId: job.channelId, payload: job.payload };
    const timedOut = job.channelId !== null && this.jobTimeoutMs > 0 && now.getTime() - Date.parse(job.createdAt) >= this.jobTimeoutMs;
    if (job.state === 'accepted') {
      if (!job.remoteId) throw new DomainError('INTERNAL_ERROR', 'accepted job lacks a remote handle');
      if (timedOut) {
        await finishJob(this.db, { jobId: job.id, leaseToken, terminalState: 'failed', errorCode: 'JOB_TIMEOUT', errorMessage: 'job exceeded the configured timeout', now });
        await this.settleBilling(job.id, now);
        await this.mirrorToBatchNode(job.id, now);
        return 'timeout';
      }
      let polled: PollOutcome;
      try {
        polled = await this.withLeaseRenewal(job, leaseToken, () => this.adapter.poll(job.remoteId as string, context));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const backoff = this.pollDelay(this.pollBackoffMs * 2 ** Math.min(job.attemptNo, 6));
        await scheduleJobPoll(this.db, { jobId: job.id, leaseToken, delayMs: backoff, now: this.now() });
        return 'poll_error_scheduled:' + message.slice(0, 60);
      }
      const nowPoll = this.now();
      if (polled.kind === 'running') {
        const base = this.pollDelay(this.pollBackoffMs * 2 ** Math.min(job.attemptNo, 6));
        const backoff = typeof polled.retryAfterMs === 'number' && Number.isFinite(polled.retryAfterMs)
          ? Math.round(Math.max(base, Math.min(Math.max(0, polled.retryAfterMs), this.maxPollBackoffMs)))
          : base;
        await scheduleJobPoll(this.db, { jobId: job.id, leaseToken, delayMs: backoff, now: nowPoll });
        return 'poll_running';
      }
      if (polled.kind === 'done') {
        await markJobCollecting(this.db, { jobId: job.id, leaseToken, usage: polled.usage, now: nowPoll });
        return 'collecting';
      }
      if (polled.kind === 'failed') {
        await finishJob(this.db, { jobId: job.id, leaseToken, terminalState: 'failed', errorCode: polled.code, errorMessage: polled.message, usage: polled.usage, now: nowPoll });
        await this.settleBilling(job.id, nowPoll);
        await this.mirrorToBatchNode(job.id, nowPoll);
        return 'failed';
      }
      if (polled.kind === 'cancelled') {
        await finishJob(this.db, { jobId: job.id, leaseToken, terminalState: 'cancelled', errorCode: 'VENDOR_CANCELLED', errorMessage: 'cancelled upstream', usage: polled.usage, now: nowPoll });
        await this.settleBilling(job.id, nowPoll);
        await this.mirrorToBatchNode(job.id, nowPoll);
        return 'cancelled';
      }
      await finishJob(this.db, { jobId: job.id, leaseToken, terminalState: 'expired', errorCode: 'RESULT_EXPIRED', errorMessage: 'result expired upstream', usage: polled.usage, now: nowPoll });
      await this.settleBilling(job.id, nowPoll);
      await this.mirrorToBatchNode(job.id, nowPoll);
      return 'expired';
    }
    if (job.state === 'collecting') {
      if (!job.remoteId) throw new DomainError('INTERNAL_ERROR', 'collecting job lacks a remote handle');
      if (timedOut) {
        await finishJob(this.db, { jobId: job.id, leaseToken, terminalState: 'failed', errorCode: 'JOB_TIMEOUT', errorMessage: 'job exceeded the configured timeout', now });
        await this.settleBilling(job.id, now);
        await this.mirrorToBatchNode(job.id, now);
        return 'timeout';
      }
      let collected: CollectOutcome;
      try {
        collected = await this.withLeaseRenewal(job, leaseToken, () => this.adapter.collect({ jobId: job.id, remoteId: job.remoteId as string }, context));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await scheduleJobCollectRetry(this.db, {
          jobId: job.id,
          leaseToken,
          code: 'COLLECT_THREW',
          message,
          delayMs: this.collectRetryBaseMs,
          now: this.now(),
        });
        return 'collect_error_scheduled';
      }
      const nowCollect = this.now();
      if (collected.kind === 'collected') {
        await finishJob(this.db, {
          jobId: job.id,
          leaseToken,
          terminalState: 'succeeded',
          resultRef: collected.artifact.ref,
          resultChecksum: collected.artifact.checksum,
          now: nowCollect,
        });
        await this.settleBilling(job.id, nowCollect);
        await this.mirrorToBatchNode(job.id, nowCollect);
        return 'succeeded';
      }
      if (collected.kind === 'retryable') {
        const delay = collected.retryAfterMs ?? this.collectRetryBaseMs;
        await scheduleJobCollectRetry(this.db, {
          jobId: job.id,
          leaseToken,
          code: collected.code,
          message: collected.message,
          delayMs: delay,
          now: nowCollect,
        });
        return 'collect_retry';
      }
      await finishJob(this.db, { jobId: job.id, leaseToken, terminalState: 'expired', errorCode: 'RESULT_EXPIRED', errorMessage: 'result no longer retrievable', now: nowCollect });
      await this.settleBilling(job.id, nowCollect);
      await this.mirrorToBatchNode(job.id, nowCollect);
      return 'expired';
    }
    // claimNextJob only claims queued/accepted/collecting, so no other state should reach here.
    return 'unexpected_state:' + job.state;
  }
}

export function createJobWorker(options: WorkerOptions): JobWorker {
  return new JobWorker(options);
}
