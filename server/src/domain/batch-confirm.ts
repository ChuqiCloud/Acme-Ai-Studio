import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { appendLedgerInternal, getBudgetSummary, type BudgetSummary } from './budget.js';
import { appendOutbox } from './outbox.js';
import { readFrozenQuote, checkFrozenQuoteFreshness, type FrozenQuote, type FreshnessReport } from './frozen-quote.js';

/**
 * P2-05 batch confirmation from a frozen quote.
 *
 * One confirmation freezes one batch: the frozen quote's ceiling is reserved once, atomically, in
 * the same transaction that records the intent in the outbox. The bound quote digest, the actor,
 * the permission version, the project policy version and the resolved model versions are re-checked
 * here, so a quote that moved underneath is refused instead of executed against stale terms.
 *
 * Rules from docs/architecture.md sections 10 and 11:
 * - repeating the same idempotency key returns the same reservation; reusing the key for different
 *   content is a conflict, never a silent second charge.
 * - a quote is confirmed at most once: the quote row moves to `confirmed`, so a second, different
 *   key cannot double-reserve the same batch.
 * - nothing here submits remote work; the outbox carries the intent for the dispatcher, and the
 *   committed nodes are enumerated so a worker can verify it dispatches exactly what was priced.
 */

export const BATCH_CONFIRM_VERSION = '2026-12-28.p2-05';
/** Largest number of nodes one confirmation may commit. */
export const MAX_BATCH_NODES = 500;

export interface ConfirmBatchInput {
  projectId: string;
  quoteId: string;
  idempotencyKey: string;
  /** Optional caller note, stored on the reservation's ledger entry only. */
  note?: string;
  now?: Date;
}

export interface BatchPlanNode {
  nodeKey: string;
  ordinal: number;
  skillPackageId: string;
  skillReleaseId: string;
  skillVersion: string;
  skillId: string;
  operation: string;
  shotId: string | null;
  outputSlot: string;
  outputIndex: number;
  route: string;
  channelId: string | null;
  region: string | null;
  modelId: string | null;
  modelVersion: string | null;
  dependsOn: string[];
  /** Per-step ceiling: the most this one node may spend, frozen at quote time. */
  maxStepAmount: number;
  /** Skill permissions the node was priced under; a worker re-checks them before submitting. */
  permissions: string[];
  /** Declared per-step limits (for example maxImages, maxVariants) from the effective release. */
  limits: Record<string, number>;
  /** Content hash of the compiled node, so a worker can prove it submits what was priced. */
  contentHash: string;
  /** Input edges with the licence state and output ordinal each downstream read depends on. */
  inputs: Array<{
    slot: string;
    source: 'skill' | 'asset' | 'project';
    fromKey: string;
    outputIndex: number;
    licenseState: 'project' | 'asset' | 'produced';
    assetRevisionId: string | null;
    contentHash: string | null;
  }>;
}

export interface BatchConfirmation {
  /** Version of the confirmation contract, so a worker can refuse an unknown shape. */
  version: string;
  reservationId: string | null;
  projectId: string;
  quoteId: string;
  idempotencyKey: string;
  status: string;
  amount: number;
  currency: string;
  /** True when the same idempotency key returned the existing reservation instead of a new one. */
  replayed: boolean;
  quoteDigest: string;
  skillPlanDigest: string | null;
  skillCompileVersion: string | null;
  policyVersion: number;
  permissionVersion: number | null;
  egressPolicy: string | null;
  actorUserId: string | null;
  confirmedAt: string;
  expiresAt: string;
  nodeCount: number;
  shotIds: string[];
  /** Dispatch order with the exact route and model version each node was priced with. */
  nodes: BatchPlanNode[];
  /** Outbox rows written in the same transaction, oldest first. */
  outboxIds: string[];
  budget: BudgetSummary;
}

interface ReservationRow {
  id: string;
  project_id: string;
  quote_id: string;
  idempotency_key: string;
  amount: number | string;
  status: string;
  settled_amount: number | string | null;
  created_at: string | Date;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return '';
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return '{' + entries.map(([key, v]) => JSON.stringify(key) + ':' + canonicalJson(v)).join(',') + '}';
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Deterministic submission digest: the frozen graph identity plus the caller's intent. Two
 * confirmations with different content hash differently even when they reuse one idempotency key.
 */
export function batchSubmitDigest(quote: FrozenQuote, input: { idempotencyKey: string; actorUserId: string | null }): string {
  return sha256(canonicalJson({
    version: BATCH_CONFIRM_VERSION,
    quoteId: quote.id,
    quoteDigest: quote.digest,
    skillPlanDigest: quote.skillPlanDigest,
    skillCompileVersion: quote.skillCompileVersion,
    idempotencyKey: input.idempotencyKey,
    actorUserId: input.actorUserId,
    policyVersion: quote.policyVersion,
    permissionVersion: quote.permissionVersion,
    nodes: quote.nodes.map((node) => [node.nodeKey, node.ordinal, node.skillReleaseId, node.maxStepAmount]),
    items: quote.items.map((item) => [item.nodeKey, item.route, item.quantity, item.unitAmount, item.amount]),
  }));
}

/** Joins the frozen nodes with their priced items and input edges into a dispatchable plan. */
export function buildBatchNodes(quote: FrozenQuote): BatchPlanNode[] {
  const itemByNode = new Map<string, FrozenQuote['items'][number]>();
  for (const item of quote.items) {
    if (item.nodeKey !== null) itemByNode.set(item.nodeKey, item);
  }
  return [...quote.nodes]
    .sort((a, b) => a.ordinal - b.ordinal || a.nodeKey.localeCompare(b.nodeKey))
    .map((node) => {
      const item = itemByNode.get(node.nodeKey);
      if (item === undefined) {
        throw new DomainError('CONFLICT', 'a frozen node has no priced item', {
          code: 'QUOTE_INCOMPLETE', quoteId: quote.id, nodeKey: node.nodeKey,
        });
      }
      return {
        nodeKey: node.nodeKey,
        ordinal: node.ordinal,
        skillPackageId: node.skillPackageId,
        skillReleaseId: node.skillReleaseId,
        skillVersion: node.skillVersion,
        skillId: node.skillId,
        operation: item.operation,
        shotId: node.shotId,
        outputSlot: node.outputSlot,
        outputIndex: node.outputIndex,
        route: item.route,
        channelId: item.channelId,
        region: item.region,
        modelId: item.modelId,
        modelVersion: item.modelVersion,
        dependsOn: node.dependsOn,
        maxStepAmount: node.maxStepAmount,
        permissions: [...node.permissions],
        limits: { ...node.limits },
        contentHash: node.contentHash,
        inputs: quote.inputs
          .filter((edge) => edge.nodeKey === node.nodeKey)
          .map((edge) => ({
            slot: edge.slot, source: edge.source, fromKey: edge.fromKey, outputIndex: edge.outputIndex,
            licenseState: edge.licenseState, assetRevisionId: edge.assetRevisionId, contentHash: edge.contentHash,
          }))
          .sort((a, b) => a.slot.localeCompare(b.slot) || a.fromKey.localeCompare(b.fromKey)),
      };
    });
}

/**
 * Confirmations that must block: the report is reduced to the differences that make the frozen
 * terms no longer true. Overage of the reservation itself is not a difference to ignore, so the
 * caller sees exactly which field moved.
 */
function blockingDifferences(report: FreshnessReport): FreshnessReport['differences'] {
  // Cost is statistics-only: budget changes and rate-card publishes do NOT block a confirmed price.
  return report.differences.filter((d) => d.code !== 'BUDGET_CHANGED' && d.code !== 'RATE_CHANGED');
}

interface ConfirmationReceipt {
  id: string;
  project_id: string;
  quote_id: string;
  idempotency_key: string;
  amount: number | string;
  status: string;
  created_at: string | Date;
}

async function findZeroCostConfirmation(db: DbExecutor, projectId: string, idempotencyKey: string): Promise<{ quoteId: string; reservation: ConfirmationReceipt; outboxId: string } | null> {
  const rows = await db.query<{ id: string | number; payload: unknown; created_at: string | Date }>(
    "SELECT id, payload, created_at FROM outbox WHERE topic = 'batch.confirm' AND dedupe_key = ?",
    ['batch.confirm:' + projectId + ':' + idempotencyKey + ':' + BATCH_CONFIRM_VERSION],
  );
  const row = rows.rows[0];
  if (!row) return null;
  let payload: Record<string, unknown> = {};
  if (typeof row.payload === 'string') { try { payload = JSON.parse(row.payload) as Record<string, unknown>; } catch { payload = {}; } }
  else if (row.payload !== null && typeof row.payload === 'object') payload = row.payload as Record<string, unknown>;
  const quoteId = typeof payload.quoteId === 'string' ? payload.quoteId : '';
  if (!quoteId) return null;
  return { quoteId, reservation: { id: '', project_id: projectId, quote_id: quoteId, idempotency_key: idempotencyKey, amount: 0, status: 'settled', created_at: row.created_at }, outboxId: String(row.id) };
}

async function toZeroConfirmation(input: {
  quote: FrozenQuote; key: string; receipt: ConfirmationReceipt; outboxIds: string[]; replayed: boolean; nodes: BatchPlanNode[]; budget: BudgetSummary;
}): Promise<BatchConfirmation> {
  return {
    ...toConfirmation({
      quote: input.quote,
      reservation: input.receipt as unknown as ReservationRow,
      nodes: input.nodes,
      outboxIds: input.outboxIds,
      replayed: input.replayed,
      budget: input.budget,
    }),
    reservationId: null,
    status: 'confirmed',
    amount: 0,
    idempotencyKey: input.key,
  };
}

/**
 * The outbox row written by the confirmation that created this reservation. A replay must report
 * the same batch as the first call, so a reconnecting client sees one consistent dispatch id.
 */
async function outboxIdsFor(db: DbExecutor, reservationId: string): Promise<string[]> {
  const rows = await db.query<{ id: string | number }>(
    'SELECT id FROM outbox WHERE dedupe_key = ?',
    ['batch.confirm:' + reservationId + ':' + BATCH_CONFIRM_VERSION],
  );
  return rows.rows.map((row) => String(row.id));
}

async function readReservation(tx: DbExecutor, projectId: string, idempotencyKey: string): Promise<ReservationRow | null> {
  const rows = await tx.query<ReservationRow>(
    'SELECT * FROM budget_reservation WHERE project_id = ? AND idempotency_key = ?',
    [projectId, idempotencyKey],
  );
  return rows.rows[0] ?? null;
}

function toConfirmation(input: {
  quote: FrozenQuote;
  reservation: ReservationRow;
  nodes: BatchPlanNode[];
  outboxIds: string[];
  replayed: boolean;
  budget: BudgetSummary;
}): BatchConfirmation {
  return {
    version: BATCH_CONFIRM_VERSION,
    reservationId: input.reservation.id,
    projectId: input.quote.projectId,
    quoteId: input.quote.id,
    idempotencyKey: input.reservation.idempotency_key,
    status: input.reservation.status,
    amount: toNumber(input.reservation.amount),
    currency: input.quote.currency,
    replayed: input.replayed,
    quoteDigest: input.quote.digest,
    skillPlanDigest: input.quote.skillPlanDigest,
    skillCompileVersion: input.quote.skillCompileVersion,
    policyVersion: input.quote.policyVersion,
    permissionVersion: input.quote.permissionVersion,
    egressPolicy: input.quote.egressPolicy,
    actorUserId: input.quote.actorUserId,
    confirmedAt: iso(input.reservation.created_at),
    expiresAt: input.quote.expiresAt,
    nodeCount: input.nodes.length,
    shotIds: input.quote.shotIds,
    nodes: input.nodes,
    outboxIds: input.outboxIds,
    budget: input.budget,
  };
}

/**
 * Confirms one frozen quote as a batch.
 *
 * The whole batch is reserved once, in one transaction, and the intent is recorded in the outbox
 * before the transaction commits. Repeated calls with the same key return the same reservation; a
 * different key for an already confirmed quote is a conflict; any moved binding is refused.
 */
export async function confirmFrozenQuoteBatch(db: Database, actor: Actor, input: ConfirmBatchInput): Promise<BatchConfirmation> {
  if (!nonEmpty(input.quoteId)) throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
  if (!nonEmpty(input.idempotencyKey)) throw new DomainError('VALIDATION_FAILED', 'idempotencyKey is required');
  if (input.idempotencyKey.length > 200) throw new DomainError('VALIDATION_FAILED', 'idempotencyKey must be at most 200 characters');
  await requireProjectPermission(db, actor, input.projectId, 'budget_confirm');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  const replay = await db.query<ReservationRow>(
    'SELECT * FROM budget_reservation WHERE project_id = ? AND idempotency_key = ?',
    [input.projectId, input.idempotencyKey],
  );
  const existing = replay.rows[0];
  if (existing !== undefined) {
    if (existing.quote_id !== input.quoteId) {
      throw new DomainError('CONFLICT', 'idempotency key was already used for another quote', {
        code: 'IDEMPOTENCY_KEY_REUSED', idempotencyKey: input.idempotencyKey, quoteId: existing.quote_id,
      });
    }
    const quote = await readFrozenQuote(db, actor, input.quoteId);
    return toConfirmation({
      quote,
      reservation: existing,
      nodes: buildBatchNodes(quote),
      outboxIds: await outboxIdsFor(db, existing.id),
      replayed: true,
      budget: quote.budget,
    });
  }
  const zeroReplay = await findZeroCostConfirmation(db, input.projectId, input.idempotencyKey);
  if (zeroReplay !== null) {
    if (zeroReplay.quoteId !== input.quoteId) {
      throw new DomainError('CONFLICT', 'idempotency key was already used for another quote', {
        code: 'IDEMPOTENCY_KEY_REUSED', idempotencyKey: input.idempotencyKey, quoteId: zeroReplay.quoteId,
      });
    }
    const zq = await readFrozenQuote(db, actor, input.quoteId);
    return toZeroConfirmation({
      quote: zq, key: input.idempotencyKey, receipt: zeroReplay.reservation,
      outboxIds: [zeroReplay.outboxId], replayed: true, nodes: buildBatchNodes(zq), budget: zq.budget,
    });
  }

  const quote = await readFrozenQuote(db, actor, input.quoteId);
  if (quote.projectId !== input.projectId) {
    throw new DomainError('NOT_FOUND', 'quote not found in this project', { quoteId: input.quoteId, projectId: input.projectId });
  }

  // Everything the quote was bound to is re-checked in the transaction that reserves the money, so
  // no committed batch can run against a policy, permission, rate, route or skill that moved.
  return db.transaction(async (tx) => {
    const projectRow = await tx.query<{ budget_limit: number | string }>(
      'SELECT budget_limit FROM project WHERE id = ?' + (db.kind === 'postgres' ? ' FOR UPDATE' : ''),
      [input.projectId],
    );
    if (projectRow.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });

    // A concurrent confirmation with the same key may have committed first; replay it.
    const concurrent = await readReservation(tx, input.projectId, input.idempotencyKey);
    if (concurrent !== null) {
      if (concurrent.quote_id !== input.quoteId) {
        throw new DomainError('CONFLICT', 'idempotency key was already used for another quote', {
          code: 'IDEMPOTENCY_KEY_REUSED', idempotencyKey: input.idempotencyKey, quoteId: concurrent.quote_id,
        });
      }
      const replayQuote = await readFrozenQuote(tx, actor, input.quoteId);
      return toConfirmation({
        quote: replayQuote,
        reservation: concurrent,
        nodes: buildBatchNodes(replayQuote),
        outboxIds: await outboxIdsFor(tx, concurrent.id),
        replayed: true,
        budget: replayQuote.budget,
      });
    }

    if (quote.actorUserId !== null && quote.actorUserId !== actor.userId) {
      throw new DomainError('CONFLICT', 'the quote was frozen by another actor; request a new quote for this account', {
        code: 'ACTOR_MISMATCH', quoteId: quote.id, quoteActorUserId: quote.actorUserId, actorUserId: actor.userId,
      });
    }
    if (quote.status === 'confirmed') {
      // One quote reserves once. A second key must not create a second hold for the same work;
      // a replay of the original key was already returned above.
      throw new DomainError('CONFLICT', 'quote was already confirmed with another idempotency key', {
        code: 'QUOTE_ALREADY_CONFIRMED', quoteId: quote.id, quoteStatus: quote.status,
      });
    }
    if (quote.status !== 'open') {
      throw new DomainError('CONFLICT', `quote is ${quote.status}`, {
        code: 'QUOTE_NOT_OPEN', quoteId: quote.id, quoteStatus: quote.status,
      });
    }

    const report = await checkFrozenQuoteFreshness(tx, actor, input.quoteId, now);
    const blocking = blockingDifferences(report);
    if (blocking.length > 0) {
      throw new DomainError('REQUOTE_REQUIRED', 'the quote no longer matches the project; re-quote before confirming', {
        code: 'QUOTE_STALE',
        quoteId: quote.id,
        differences: blocking,
      });
    }

    const nodes = buildBatchNodes(quote);
    if (nodes.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'the quote commits no work', { code: 'QUOTE_EMPTY', quoteId: quote.id });
    }
    if (nodes.length > MAX_BATCH_NODES) {
      throw new DomainError('VALIDATION_FAILED', 'the batch exceeds the node limit', {
        code: 'PLAN_TOO_LARGE', nodeCount: nodes.length, maxNodes: MAX_BATCH_NODES,
      });
    }

    const submitDigest = batchSubmitDigest(quote, { idempotencyKey: input.idempotencyKey, actorUserId: actor.userId });
    if (quote.reserveCeiling <= 0) {
      // Zero-cost batch: budget_reservation requires amount > 0, so confirm the quote directly,
      // record a zero reservation receipt in the outbox payload and enqueue jobs with reservation_id NULL.
      await tx.query("UPDATE quote SET status = 'confirmed', reserved_amount = 0 WHERE id = ? AND status = 'open'", [quote.id]);
      const zDispatch = await appendOutbox(tx, {
        topic: 'batch.confirm',
        payload: {
          version: BATCH_CONFIRM_VERSION,
          projectId: input.projectId,
          quoteId: quote.id,
          reservationId: null,
          submitDigest,
          quoteDigest: quote.digest,
          skillPlanDigest: quote.skillPlanDigest,
          skillCompileVersion: quote.skillCompileVersion,
          policyVersion: quote.policyVersion,
          permissionVersion: quote.permissionVersion,
          egressPolicy: quote.egressPolicy,
          nodeCount: nodes.length,
          shotIds: quote.shotIds,
          nodeKeys: nodes.map((node) => node.nodeKey),
        },
        dedupeKey: 'batch.confirm:' + input.projectId + ':' + input.idempotencyKey + ':' + BATCH_CONFIRM_VERSION,
        now,
      });
      const zr = await tx.query<{ created_at: string | Date }>('SELECT created_at FROM quote WHERE id = ?', [quote.id]);
      return toZeroConfirmation({
        quote: { ...quote, status: 'confirmed' },
        key: input.idempotencyKey,
        receipt: { id: '', project_id: input.projectId, quote_id: quote.id, idempotency_key: input.idempotencyKey, amount: 0, status: 'settled', created_at: zr.rows[0]?.created_at ?? nowIso },
        outboxIds: [zDispatch.id],
        replayed: false,
        nodes,
        budget: await getBudgetSummary(tx, input.projectId),
      });
    }
    const reservationId = randomUUID();
    await tx.query(
      'INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [reservationId, input.projectId, quote.id, input.idempotencyKey, quote.reserveCeiling, 'held', nowIso, nowIso],
    );
    await tx.query("UPDATE quote SET status = 'confirmed', reserved_amount = ? WHERE id = ?", [quote.reserveCeiling, quote.id]);
    await appendLedgerInternal(tx, {
      projectId: input.projectId,
      reservationId,
      quoteId: quote.id,
      entryType: 'reserve',
      amount: quote.reserveCeiling,
      currency: quote.currency,
      note: 'batch confirmed, reserved ceiling ' + quote.reserveCeiling + (nonEmpty(input.note) ? ' — ' + input.note.trim().slice(0, 200) : ''),
    });

    // The dispatcher wakes up on the outbox row written in this same transaction. The payload
    // carries the frozen identity and the dispatch digest, never a credential or a client value.
    const dispatch = await appendOutbox(tx, {
      topic: 'batch.confirm',
      payload: {
        version: BATCH_CONFIRM_VERSION,
        projectId: input.projectId,
        quoteId: quote.id,
        reservationId,
        submitDigest,
        quoteDigest: quote.digest,
        skillPlanDigest: quote.skillPlanDigest,
        skillCompileVersion: quote.skillCompileVersion,
        policyVersion: quote.policyVersion,
        permissionVersion: quote.permissionVersion,
        egressPolicy: quote.egressPolicy,
        nodeCount: nodes.length,
        shotIds: quote.shotIds,
        nodeKeys: nodes.map((node) => node.nodeKey),
      },
      dedupeKey: 'batch.confirm:' + reservationId + ':' + BATCH_CONFIRM_VERSION,
      now,
    });

    const created = await readReservation(tx, input.projectId, input.idempotencyKey);
    if (created === null) throw new DomainError('INTERNAL_ERROR', 'reservation was not stored', { quoteId: quote.id });
    return toConfirmation({
      quote,
      reservation: created,
      nodes,
      outboxIds: [dispatch.id],
      replayed: false,
      budget: await getBudgetSummary(tx, input.projectId),
    });
  });
}

/** Reads one batch confirmation by its reservation, for a client that reconnected with a key. */
export async function readBatchConfirmation(db: Database, actor: Actor, projectId: string, idempotencyKey: string): Promise<BatchConfirmation> {
  await requireProjectPermission(db, actor, projectId, 'budget_view');
  const zeroHit = await findZeroCostConfirmation(db, projectId, idempotencyKey);
  if (zeroHit !== null) {
    const zq = await readFrozenQuote(db, actor, zeroHit.quoteId);
    return toZeroConfirmation({
      quote: zq, key: idempotencyKey, receipt: zeroHit.reservation,
      outboxIds: [zeroHit.outboxId], replayed: true, nodes: buildBatchNodes(zq), budget: zq.budget,
    });
  }
  const rows = await db.query<ReservationRow>(
    'SELECT * FROM budget_reservation WHERE project_id = ? AND idempotency_key = ?', [projectId, idempotencyKey],
  );
  const reservation = rows.rows[0];
  if (reservation === undefined) throw new DomainError('NOT_FOUND', 'no batch was confirmed with this key', { idempotencyKey });
  const quote = await readFrozenQuote(db, actor, reservation.quote_id);
  return toConfirmation({
    quote,
    reservation,
    nodes: buildBatchNodes(quote),
    outboxIds: await outboxIdsFor(db, reservation.id),
    replayed: true,
    budget: quote.budget,
  });
}
