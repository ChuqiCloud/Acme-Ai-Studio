import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { readFrozenQuote, type FrozenQuote } from './frozen-quote.js';
import { buildBatchNodes } from './batch-confirm.js';
import { verifyFrozenQuoteDispatch } from './dispatch.js';
import { enqueueJobWithin } from './jobs.js';
import { unitPrompt } from './prompt-builder.js';
import { normalizeVideoRatio } from './video-ratio.js';

/**
 * P2-07 batch dispatch, progress, partial success and cancellation.
 *
 * A confirmed quote becomes one batch: every frozen node gets its own state-machine row and the
 * frozen dependency edges are copied, so a worker can be driven in dependency order without
 * re-reading the quote. The rules that shape this module:
 *
 * - the batch is created once per confirmed quote; a repeated dispatch reads the same batch and
 *   enqueues nothing twice, so a reconnect or a retried request is free.
 * - a node becomes `ready` only when every frozen dependency succeeded; a node whose dependency
 *   failed or was cancelled becomes `blocked` and its descendants follow, so a failed storyboard
 *   shot stops only the video that needs it and never the rest of the batch.
 * - a succeeded node is final. Its output is kept even if a sibling fails, the batch is cancelled
 *   or a worker retries: the candidate that was already paid for is never withdrawn.
 * - cancelling stops only work that has not been submitted. A node already `submitting` is left to
 *   the vendor, and a cancellation makes no refund promise; the reservation is settled by the
 *   accounting path, not here.
 * - no credential, provider response or media byte is stored on a batch node; only the private
 *   result reference and checksum a job already produced.
 */

export const BATCH_RUN_VERSION = '2026-12-28.p2-07';
export const MAX_BATCH_RUN_NODES = 500;

export const BATCH_NODE_STATES = ['pending', 'ready', 'submitting', 'succeeded', 'failed', 'blocked', 'cancelled'] as const;
export type BatchNodeState = (typeof BATCH_NODE_STATES)[number];
export const BATCH_STATES = ['running', 'completed', 'partial', 'failed', 'cancelled'] as const;
export type BatchState = (typeof BATCH_STATES)[number];

export interface BatchNodeRecord {
  nodeKey: string;
  ordinal: number;
  shotId: string | null;
  skillPackageId: string;
  outputSlot: string;
  outputIndex: number;
  state: BatchNodeState;
  jobId: string | null;
  attemptCount: number;
  resultRef: string | null;
  resultChecksum: string | null;
  errorCode: string | null;
  blockedReason: string | null;
  /** Frozen dependencies this node needs before it may submit. */
  dependsOn: string[];
  /** True when this node is waiting on something that can never arrive. */
  isBlockedUpstream: boolean;
}

export interface BatchProgress {
  version: string;
  batchId: string;
  projectId: string;
  quoteId: string;
  reservationId: string | null;
  status: BatchState;
  total: number;
  counts: Record<BatchNodeState, number>;
  /** Everything that finished, whatever the outcome. */
  settled: number;
  /** 0..1 over settled nodes, rounded to 4 decimals; 1 when the batch has no nodes. */
  progress: number;
  /** Nodes whose output the batch keeps: succeeded only. */
  produced: number;
  failed: number;
  cancelled: number;
  blocked: number;
  /** Ready nodes no worker has submitted yet. */
  pending: number;
  nodes: BatchNodeRecord[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

interface BatchRow {
  id: string; project_id: string; quote_id: string; reservation_id: string | null;
  status: string; total_nodes: number | string; created_at: string | Date; updated_at: string | Date;
  completed_at: string | Date | null;
}

interface BatchNodeRow {
  node_key: string; ordinal: number | string; shot_id: string | null; skill_package_id: string;
  skill_release_id: string; skill_version: string; max_step_amount: number | string;
  output_slot: string; output_index: number | string; state: string; job_id: string | null;
  attempt_count: number | string; result_ref: string | null; result_checksum: string | null;
  error_code: string | null; blocked_reason: string | null;
  /** Frozen from quote_node at dispatch; null only for batches created before P3-12b. */
  prompt?: string | null; prompt_hash?: string | null;
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

function toNumber(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function requireNode(input: unknown, max: number): number {
  const n = toNumber(input as number);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new DomainError('VALIDATION_FAILED', 'count must be an integer between 1 and ' + max);
  }
  return n;
}

/**
 * Row lock for the batch header. Settling a node reads every node of the batch, derives readiness
 * and enqueues what became ready, so two siblings finishing at the same time must not both do that
 * work: they would each see the same "no job yet" child and enqueue it twice. PostgreSQL serialises
 * them on the batch row (SQLite already serialises on its single connection).
 */
function lockClause(dialect: Database['kind'] | undefined, skipLocked = false): string {
  if (dialect !== 'postgres') return '';
  return skipLocked ? ' FOR UPDATE SKIP LOCKED' : ' FOR UPDATE';
}

async function readBatchRow(
  db: DbExecutor,
  projectId: string,
  batchId: string,
  dialect?: Database['kind'],
): Promise<BatchRow | null> {
  const rows = await db.query<BatchRow>(
    'SELECT * FROM batch WHERE id = ? AND project_id = ?' + lockClause(dialect),
    [batchId, projectId],
  );
  return rows.rows[0] ?? null;
}

async function readNodes(db: DbExecutor, batchId: string): Promise<{ nodes: BatchNodeRow[]; deps: Map<string, string[]> }> {
  const nodes = await db.query<BatchNodeRow>('SELECT * FROM batch_node WHERE batch_id = ? ORDER BY ordinal ASC, node_key ASC', [batchId]);
  const edges = await db.query<{ node_key: string; depends_on: string }>('SELECT node_key, depends_on FROM batch_node_dependency WHERE batch_id = ? ORDER BY node_key ASC, depends_on ASC', [batchId]);
  const deps = new Map<string, string[]>();
  for (const edge of edges.rows) {
    const list = deps.get(edge.node_key) ?? [];
    list.push(edge.depends_on);
    deps.set(edge.node_key, list);
  }
  return { nodes: nodes.rows, deps };
}

/** Recomputes node readiness from its frozen dependencies and the batch status from its nodes. */
function deriveState(nodes: BatchNodeRow[], deps: Map<string, string[]>): { nodes: BatchNodeRow[]; status: BatchState } {
  const byKey = new Map(nodes.map((node) => [node.node_key, node]));
  const next = nodes.map((node) => ({ ...node }));
  const nextByKey = new Map(next.map((node) => [node.node_key, node]));
  // A dependency that failed, was blocked or was cancelled can never satisfy its children.
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of next) {
      if (node.state !== 'pending' && node.state !== 'ready' && node.state !== 'blocked') continue;
      const parents = deps.get(node.node_key) ?? [];
      const dead = parents.find((key) => {
        const parent = nextByKey.get(key);
        return parent !== undefined && (parent.state === 'failed' || parent.state === 'blocked' || parent.state === 'cancelled');
      });
      if (dead !== undefined) {
        if (node.state !== 'blocked') {
          node.state = 'blocked';
          node.blocked_reason = 'DEPENDENCY_NOT_AVAILABLE' + ':' + dead;
          changed = true;
        }
        continue;
      }
      const allDone = parents.every((key) => nextByKey.get(key)?.state === 'succeeded');
      const wanted = allDone ? 'ready' : 'pending';
      if (node.state !== wanted && (node.state === 'pending' || node.state === 'ready')) {
        node.state = wanted;
        changed = true;
      }
    }
  }
  void byKey;
  const settled = next.filter((n) => n.state === 'succeeded' || n.state === 'failed' || n.state === 'cancelled' || n.state === 'blocked').length;
  const succeeded = next.filter((n) => n.state === 'succeeded').length;
  const failed = next.filter((n) => n.state === 'failed' || n.state === 'blocked').length;
  const cancelled = next.filter((n) => n.state === 'cancelled').length;
  let status: BatchState = 'running';
  if (next.length > 0 && settled === next.length) {
    if (succeeded === next.length) status = 'completed';
    else if (succeeded > 0) status = 'partial';
    else if (cancelled === next.length) status = 'cancelled';
    else status = 'failed';
  }
  void failed;
  return { nodes: next, status };
}

/**
 * Creates the batch for one confirmed quote, or returns the existing one. Enqueues one job per
 * currently dispatchable node. Nothing is submitted to a vendor here: a job row is the unit a
 * worker later claims, and a node whose verification blocked stays in the batch as `blocked`.
 */
export async function dispatchBatch(
  db: Database,
  actor: Actor,
  input: { projectId: string; quoteId: string; maxNodes?: number; now?: Date },
): Promise<BatchProgress & { created: boolean }> {
  if (typeof input.quoteId !== 'string' || input.quoteId.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
  }
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const maxNodes = requireNode(input.maxNodes ?? MAX_BATCH_RUN_NODES, MAX_BATCH_RUN_NODES);
  const now = input.now ?? new Date();
  const quote = await readFrozenQuote(db, actor, input.quoteId);
  if (quote.projectId !== input.projectId) {
    throw new DomainError('NOT_FOUND', 'quote not found', { quoteId: input.quoteId });
  }
  if (quote.status !== 'confirmed') {
    throw new DomainError('CONFLICT', 'only a confirmed quote can be dispatched', { code: 'QUOTE_NOT_CONFIRMED', quoteId: quote.id, status: quote.status });
  }
  return dispatchFrozenQuoteBatch(db, quote, { projectId: input.projectId, maxNodes, now, createdBy: actor.userId });
}

/**
 * Creates the batch for an already-loaded confirmed frozen quote. Internal server paths call this
 * directly: the outbox dispatcher consumes the batch.confirm row the confirmation wrote in the
 * same transaction as the budget reservation, so a client that disconnects right after confirming
 * still gets its batch started. There is no caller permission check here -- the confirmation
 * already checked budget_confirm, and every node is re-checked against the confirming member's
 * live role right before submission (guardNodeSubmit).
 */
export async function dispatchFrozenQuoteBatch(
  db: Database,
  quote: FrozenQuote,
  input: { projectId: string; maxNodes: number; now: Date; createdBy: string | null },
): Promise<BatchProgress & { created: boolean }> {
  if (quote.projectId !== input.projectId) {
    throw new DomainError('NOT_FOUND', 'quote not found', { quoteId: quote.id });
  }
  if (quote.status !== 'confirmed') {
    throw new DomainError('CONFLICT', 'only a confirmed quote can be dispatched', { code: 'QUOTE_NOT_CONFIRMED', quoteId: quote.id, status: quote.status });
  }
  const maxNodes = input.maxNodes;
  const now = input.now;
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    // Lock the quote before looking for a batch: two concurrent dispatches of the same confirmed
    // quote would otherwise both see "no batch yet" and race the unique index.
    if (db.kind === 'postgres') await tx.query('SELECT id FROM quote WHERE id = ? FOR UPDATE', [quote.id]);
    const existing = await tx.query<BatchRow>('SELECT * FROM batch WHERE quote_id = ?', [quote.id]);
    if (existing.rows[0] !== undefined) return { ...(await readBatchProgress(tx, input.projectId, existing.rows[0].id)), created: false };

    const nodes = buildBatchNodes(quote);
    if (nodes.length === 0) throw new DomainError('VALIDATION_FAILED', 'the quote commits no work', { code: 'QUOTE_EMPTY' });
    if (nodes.length > maxNodes) {
      throw new DomainError('VALIDATION_FAILED', 'the batch exceeds the node limit', { code: 'PLAN_TOO_LARGE', nodeCount: nodes.length, maxNodes });
    }
    const keys = new Set(nodes.map((node) => node.nodeKey));
    for (const node of nodes) {
      for (const dep of node.dependsOn) {
        if (!keys.has(dep)) {
          // A frozen dependency outside the batch would be un-schedulable; refuse instead of guessing.
          throw new DomainError('CONFLICT', 'a frozen dependency is not part of this batch', {
            code: 'DEPENDENCY_OUTSIDE_BATCH', nodeKey: node.nodeKey, dependsOn: dep,
          });
        }
      }
    }
    const verification = await verifyFrozenQuoteDispatch(tx, quote, { projectId: input.projectId, quoteId: quote.id, now });
    const blockedBy = new Map(verification.blocked.map((entry) => [entry.nodeKey, entry]));
    const reservation = await tx.query<{ id: string }>('SELECT id FROM budget_reservation WHERE quote_id = ?', [quote.id]);
    const batchId = randomUUID();
    await tx.query(
      'INSERT INTO batch (id, project_id, quote_id, reservation_id, status, total_nodes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [batchId, input.projectId, quote.id, reservation.rows[0]?.id ?? null, 'running', nodes.length, input.createdBy, nowIso, nowIso],
    );
    for (const node of nodes) {
      const blocked = blockedBy.get(node.nodeKey);
      const state = blocked === undefined ? 'pending' : 'blocked';
      await tx.query(
        'INSERT INTO batch_node (batch_id, node_key, project_id, ordinal, skill_package_id, skill_release_id, skill_version, ' +
          'shot_id, output_slot, output_index, max_step_amount, state, blocked_reason, created_at, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          batchId, node.nodeKey, input.projectId, node.ordinal, node.skillPackageId, node.skillReleaseId, node.skillVersion,
          node.shotId, node.outputSlot, node.outputIndex, node.maxStepAmount, state,
          blocked === undefined ? null : blocked.code + ':' + blocked.field, nowIso, nowIso,
        ],
      );
    }
    for (const node of nodes) {
      for (const dep of node.dependsOn) {
        await tx.query('INSERT INTO batch_node_dependency (batch_id, node_key, depends_on) VALUES (?, ?, ?)', [batchId, node.nodeKey, dep]);
      }
    }
    await syncBatch(tx, input.projectId, batchId, { now, enqueue: true, dialect: db.kind });
    return { ...(await readBatchProgress(tx, input.projectId, batchId)), created: true };
  });
}

/**
 * Drives readiness, enqueues the ready nodes that have no job yet and recomputes the batch status.
 * Idempotent: a repeated call enqueues nothing twice because the job row is keyed per node.
 */
/** P3-11: how many vendor jobs one frozen node expands into. */
const MAX_UNITS_PER_NODE = 64;
export function unitCountFor(operation: string, quantity: number): number {
  if (operation === 'image.generate' || operation === 'image.reference') {
    return Math.min(MAX_UNITS_PER_NODE, Math.max(1, Math.trunc(Number.isFinite(quantity) ? quantity : 1)));
  }
  // A video node is one job of the quoted duration; every other node is one local job.
  return 1;
}

interface QuoteItemPlan {
  operation: string;
  quantity: number;
  channel_id: string | null;
  model_id: string | null;
}

/** Resolves the media references an image node needs: upstream skill outputs and bound assets. */
async function resolveImageReferences(
  tx: DbExecutor,
  lazy: { quoteId: string; batchId: string; nodeKey: string },
): Promise<string[]> {
  const edges = await tx.query<{ slot: string; source: string; from_key: string; asset_revision_id: string | null }>(
    "SELECT slot, source, from_key, asset_revision_id FROM quote_input WHERE quote_id = ? AND node_key = ? AND slot NOT LIKE 'after:%' ORDER BY slot ASC, from_key ASC",
    [lazy.quoteId, lazy.nodeKey],
  );
  const refs: string[] = [];
  const add = (ref: string): void => {
    if (!refs.includes(ref)) refs.push(ref);
  };
  for (const edge of edges.rows) {
    if (edge.source === 'skill') {
      // Only image outputs become references: local text skills (shot notes, style guide) are
      // never uploaded to an image route as if they were pictures.
      const artifact = await tx.query<{ result_ref: string | null; content_type: string }>(
        'SELECT j.result_ref AS result_ref, l.content_type AS content_type FROM artifact_lineage l JOIN job j ON j.id = l.job_id WHERE l.batch_id = ? AND l.node_key = ? ORDER BY l.unit_index ASC LIMIT 1',
        [lazy.batchId, edge.from_key],
      );
      const row = artifact.rows[0];
      if (row !== undefined && row.content_type.startsWith('image/') && typeof row.result_ref === 'string' && row.result_ref.length > 0) add(row.result_ref);
      if (row === undefined) {
        // P3-13 partial repair: an upstream node that was not redone is frozen as a reuse input
        // of this quote, pointing at the artifact the base batch already produced.
        const reused = await tx.query<{ content_type: string; storage_key: string | null }>(
          'SELECT l.content_type AS content_type, pf.storage_key AS storage_key FROM quote_reuse_input r ' +
            'JOIN artifact_lineage l ON l.id = r.artifact_id ' +
            'LEFT JOIN project_file pf ON pf.id = r.file_id ' +
            'WHERE r.quote_id = ? AND r.node_key = ? AND r.slot = ?',
          [lazy.quoteId, lazy.nodeKey, edge.slot],
        );
        const reuseRow = reused.rows[0];
        if (reuseRow !== undefined && reuseRow.content_type.startsWith('image/') && typeof reuseRow.storage_key === 'string' && reuseRow.storage_key.length > 0) {
          add('private://' + reuseRow.storage_key);
        }
      }
      continue;
    }
    if (edge.source === 'asset' && edge.asset_revision_id !== null) {
      const media = await tx.query<{ storage_key: string | null }>(
        'SELECT pf.storage_key AS storage_key FROM asset_revision_media arm ' +
          'JOIN media_object mo ON mo.id = arm.media_object_id JOIN project_file pf ON pf.id = mo.file_id ' +
          "WHERE arm.asset_revision_id = ? AND mo.kind = 'image' ORDER BY arm.sort_order ASC, arm.media_object_id ASC LIMIT 1",
        [edge.asset_revision_id],
      );
      const key = media.rows[0]?.storage_key;
      if (typeof key === 'string' && key.length > 0) add('private://' + key);
    }
  }
  return refs;
}

interface FirstFrameRef {
  ref: string;
  checksum: string;
  artifactId: string;
}

/**
 * Resolves the frozen first frame of one video node from the artifact its upstream board node
 * already produced. Only the planned selector (the frozen quote_input edge) is consulted, so a
 * video node can never pick up an unrelated candidate.
 */
async function resolveFirstFrame(
  tx: DbExecutor,
  lazy: { quoteId: string; batchId: string; nodeKey: string },
): Promise<FirstFrameRef | null> {
  const edge = await tx.query<{ from_key: string }>(
    "SELECT from_key FROM quote_input WHERE quote_id = ? AND node_key = ? AND slot = 'boardFrame' AND source = 'skill' LIMIT 1",
    [lazy.quoteId, lazy.nodeKey],
  );
  const fromKey = edge.rows[0]?.from_key;
  if (fromKey === undefined) return null;
  // P3-13 partial repair: when the board node was not redone its frozen reuse input is the
  // first frame, so the video node still receives exactly this shot's board artifact.
  const reused = await tx.query<{ artifact_id: string; checksum: string; result_ref: string | null }>(
    'SELECT r.artifact_id AS artifact_id, r.checksum AS checksum, j.result_ref AS result_ref ' +
      'FROM quote_reuse_input r JOIN artifact_lineage l ON l.id = r.artifact_id JOIN job j ON j.id = l.job_id ' +
      "WHERE r.quote_id = ? AND r.node_key = ? AND r.slot = 'boardFrame'",
    [lazy.quoteId, lazy.nodeKey],
  );
  const reusedRow = reused.rows[0];
  if (reusedRow !== undefined && typeof reusedRow.result_ref === 'string' && reusedRow.result_ref.length > 0) {
    return { ref: reusedRow.result_ref, checksum: reusedRow.checksum, artifactId: reusedRow.artifact_id };
  }
  const artifact = await tx.query<{ id: string; checksum: string; result_ref: string | null }>(
    'SELECT l.id AS id, l.checksum AS checksum, j.result_ref AS result_ref FROM artifact_lineage l ' +
      'JOIN job j ON j.id = l.job_id WHERE l.batch_id = ? AND l.node_key = ? ORDER BY l.unit_index ASC LIMIT 1',
    [lazy.batchId, fromKey],
  );
  const row = artifact.rows[0];
  if (row === undefined || typeof row.result_ref !== 'string' || row.result_ref.length === 0) return null;
  return { ref: row.result_ref, checksum: row.checksum, artifactId: row.id };
}

async function syncBatch(
  tx: DbExecutor,
  projectId: string,
  batchId: string,
  options: { now: Date; enqueue: boolean; dialect?: Database['kind'] | undefined },
): Promise<void> {
  const { nodes, deps } = await readNodes(tx, batchId);
  const derived = deriveState(nodes, deps);
  const nowIso = options.now.toISOString();

  for (const node of derived.nodes) {
    const original = nodes.find((n) => n.node_key === node.node_key)!;
    if (node.state !== original.state || node.blocked_reason !== original.blocked_reason) {
      await tx.query('UPDATE batch_node SET state = ?, blocked_reason = ?, updated_at = ? WHERE batch_id = ? AND node_key = ?', [
        node.state, node.blocked_reason, nowIso, batchId, node.node_key,
      ]);
    }
  }
  const batch = (await tx.query<BatchRow>('SELECT * FROM batch WHERE id = ?', [batchId])).rows[0]!;
  // Prompts and hashes are read from the frozen quote_node rows, never copied onto batch_node,
  // so the batch stays bound to the exact quote that was confirmed.
  const frozenNodes = new Map<string, { prompt: string | null; promptHash: string | null }>();
  const frozenRows = await tx.query<{ node_key: string; prompt: string | null; prompt_hash: string | null }>(
    'SELECT node_key, prompt, prompt_hash FROM quote_node WHERE quote_id = ?', [batch.quote_id],
  );
  for (const row of frozenRows.rows) frozenNodes.set(row.node_key, { prompt: row.prompt, promptHash: row.prompt_hash });
  if (options.enqueue) {
    const items = await tx.query<{ node_key: string; operation: string; quantity: number | string; channel_id: string | null; model_id: string | null }>(
      'SELECT node_key, operation, quantity, channel_id, model_id FROM quote_item WHERE quote_id = ?',
      [batch.quote_id],
    );
    const itemByNode = new Map<string, QuoteItemPlan>();
    for (const row of items.rows) {
      itemByNode.set(row.node_key, {
        operation: row.operation,
        quantity: Number(row.quantity),
        channel_id: row.channel_id,
        model_id: row.model_id,
      });
    }
    const projectAspectRow = await tx.query<{ aspect: string | null }>('SELECT aspect FROM project WHERE id = ?', [projectId]).catch(() => ({ rows: [] as Array<{ aspect: string | null }> }));
    const batchVideoRatio = normalizeVideoRatio(projectAspectRow.rows[0]?.aspect) ?? '16:9';
    // Frozen pricing per node from quote time (never re-reads the live rate card).
    const nodePricing = new Map<string, { unit: string; unit_amount: number | string; minimum_charge: number | string; rate_version: string; currency: string; units_per_job: number | string; model_id: string }>();
    const npRows = await tx.query<{ node_key: string; unit: string; unit_amount: number | string; minimum_charge: number | string; rate_version: string; currency: string; units_per_job: number | string; model_id: string }>(
      'SELECT node_key, unit, unit_amount, minimum_charge, rate_version, currency, units_per_job, model_id FROM quote_node_pricing WHERE quote_id = ?',
      [batch.quote_id],
    );
    for (const np of npRows.rows) nodePricing.set(np.node_key, np);
    for (const node of derived.nodes) {
      if (node.state !== 'ready' || node.job_id !== null) continue;
      const item = itemByNode.get(node.node_key);
      const operation = item?.operation ?? 'derive.local';
      const quantity = item?.quantity ?? 1;
      const unitCount = unitCountFor(operation, quantity);
      const isVideo = operation.startsWith('video.');
      const isImage = operation === 'image.generate' || operation === 'image.reference';
      const firstFrame = operation === 'video.firstFrame'
        ? await resolveFirstFrame(tx, { quoteId: batch.quote_id, batchId, nodeKey: node.node_key })
        : null;
      let firstJobId: string | null = null;
      // The model is the one frozen on the priced quote item, and the prompt is the node's frozen
      // prompt (plus the deterministic unit suffix). Neither is derived from a credential or a
      // user message here; a confirmed batch submits exactly what the frozen plan decided.
      const model = item?.model_id ?? (isVideo ? 'mock-video' : isImage ? 'mock-image' : 'local-derive');
      const frozen = frozenNodes.get(node.node_key);
      const frozenPrompt = frozen?.prompt ?? node.skill_package_id + ':' + node.output_slot + ':' + String(node.output_index);
      const promptDigest = frozen?.promptHash ?? null;
      const references = isImage
        ? await resolveImageReferences(tx, { quoteId: batch.quote_id, batchId, nodeKey: node.node_key })
        : [];
      for (let unit = 0; unit < unitCount; unit += 1) {
        const job = await enqueueJobWithin(tx, {
          projectId,
          kind: 'skill.node',
          idempotencyKey: 'batch:' + batchId + ':' + node.node_key + ':' + String(unit),
          payload: {
            version: BATCH_RUN_VERSION,
            batchId,
            nodeKey: node.node_key,
            quoteId: batch.quote_id,
            skillPackageId: node.skill_package_id,
            skillVersion: node.skill_version,
            outputSlot: node.output_slot,
            outputIndex: Number(node.output_index),
            unitIndex: unit,
            unitCount,
            operation,
            kind: isImage ? 'image' : isVideo ? 'video' : 'local',
            shotId: node.shot_id,
            maxStepAmount: Number(node.max_step_amount),
            ...(isVideo ? { durationSeconds: Math.max(1, Math.trunc(Number(nodePricing.get(node.node_key)?.units_per_job ?? quantity))), ratio: batchVideoRatio } : {}),
            // The first frame is the only image a video route receives, and it is fixed to the
            // artifact the frozen board node produced.
            ...(firstFrame === null ? {} : { firstFrameRef: firstFrame.ref, firstFrameChecksum: firstFrame.checksum, firstFrameArtifactId: firstFrame.artifactId }),
            model,
            prompt: unitPrompt(frozenPrompt, node.output_slot, unit, unitCount),
            // An image route receives the setting and references this node needs; a video route
            // never receives references, operation or skill metadata (sent.prompt + firstFrame only).
            ...(isImage && references.length > 0 ? { references } : {}),
            ...(isImage ? { operation } : {}),
            ...(promptDigest !== null ? { promptHash: promptDigest } : {}),
          },
          ...(item?.channel_id === null || item?.channel_id === undefined ? {} : { channelId: item.channel_id }),
          ...(batch.reservation_id === null ? {} : { reservationId: batch.reservation_id }),
          ...(() => {
            const np = nodePricing.get(node.node_key);
            if (!np || np.rate_version === '') return { pricingSpec: null };
            return {
              pricingSpec: {
                rateVersion: np.rate_version, unit: np.unit as import('./channels.js').RateUnit,
                unitAmount: Number(np.unit_amount), minimumCharge: Number(np.minimum_charge), currency: np.currency,
              },
            };
          })(),
          now: options.now,
        });
        await tx.query(
          'INSERT INTO batch_node_job (batch_id, node_key, unit_index, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [batchId, node.node_key, unit, job.job.id, 'queued', nowIso, nowIso],
        );
        if (firstJobId === null) firstJobId = job.job.id;
      }
      await tx.query("UPDATE batch_node SET job_id = ?, state = 'submitting', attempt_count = attempt_count + 1, started_at = ?, updated_at = ? WHERE batch_id = ? AND node_key = ?", [
        firstJobId, nowIso, nowIso, batchId, node.node_key,
      ]);
    }
  }
  const after = deriveState((await readNodes(tx, batchId)).nodes, deps);
  const done = after.status !== 'running';
  await tx.query('UPDATE batch SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?', [
    after.status, nowIso, done ? (batch.completed_at === null ? nowIso : iso(batch.completed_at)) : null, batchId,
  ]);
  if (after.status === 'completed') {
    // P5-05: a fully succeeded batch retires its hold and books the actual sum of booked job_charge
    // rows (never pending_review) so completed batches do not keep the project budget locked.
    // Partial/blocked/cancelled batches keep their hold for human settlement, matching the
    // documented rule that unreviewed upstream spend is never auto-released.
    await settleCompletedBatchReservationWithin(tx, { projectId, batchId, reservationId: batch.reservation_id, nowIso, dialect: options.dialect });
  }
}

async function settleCompletedBatchReservationWithin(
  tx: DbExecutor,
  input: { projectId: string; batchId: string; reservationId: string | null; nowIso: string; dialect?: Database['kind'] | undefined },
): Promise<void> {
  if (input.reservationId === null) return;
  // Never settle a batch hold before every channel-bound job in this batch has been billed.
  // Crash recovery may settle nodes before backfillVideoCharges runs; this guard blocks early
  // reservation settlement until job_charge rows exist for all channel jobs (non-charged local jobs excluded).
  const unbilled = await tx.query<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM job j LEFT JOIN job_charge c ON c.job_id = j.id " +
      "WHERE j.reservation_id = ? AND j.channel_id IS NOT NULL AND j.state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired') AND c.id IS NULL",
    [input.reservationId],
  );
  if (Number(unbilled.rows[0]?.n ?? 0) > 0) return;
  const pending = await tx.query<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM job_charge WHERE reservation_id = ? AND basis = 'pending_review'",
    [input.reservationId],
  );
  if (Number(pending.rows[0]?.n ?? 0) > 0) return;
  // Serialise on the reservation row: PostgreSQL takes FOR UPDATE so concurrent batch completions
  // cannot both pass the status='held' check and write duplicate ledger entries (SQLite serialises writes).
  const lockSql = input.dialect === 'postgres'
    ? "SELECT r.amount, r.quote_id, q.currency AS quote_currency FROM budget_reservation r JOIN quote q ON q.id = r.quote_id WHERE r.id = ? AND r.status = 'held' FOR UPDATE OF r"
    : "SELECT r.amount, r.quote_id, q.currency AS quote_currency FROM budget_reservation r JOIN quote q ON q.id = r.quote_id WHERE r.id = ? AND r.status = 'held'";
  const row = (await tx.query<{ amount: number | string; quote_id: string | null; quote_currency: string | null }>(lockSql, [input.reservationId])).rows[0];
  if (row === undefined) return;
  const sumRow = (await tx.query<{ total: number | string | null }>(
    'SELECT COALESCE(SUM(amount), 0) AS total FROM job_charge WHERE reservation_id = ?',
    [input.reservationId],
  )).rows[0];
  const actual = Math.max(0, Math.round(Number(sumRow?.total ?? 0)));
  const hold = Math.round(Number(row.amount));
  const currency = typeof row.quote_currency === 'string' && row.quote_currency.length === 3 ? row.quote_currency : 'CNY';
  await tx.query("UPDATE budget_reservation SET status = 'settled', settled_amount = ?, updated_at = ? WHERE id = ? AND status = 'held'", [
    actual, input.nowIso, input.reservationId,
  ]);
  if (hold > 0) {
    await tx.query('INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, currency, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      randomUUID(), input.projectId, input.reservationId, row.quote_id, 'release', -hold, currency, 'batch completed: retire hold ' + String(hold),
    ]);
  }
  if (actual > 0) {
    await tx.query('INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, currency, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      randomUUID(), input.projectId, input.reservationId, row.quote_id, 'settle', actual, currency, 'batch completed: actual job_charge total ' + String(actual),
    ]);
  }
}

/**
 * Crash-recovery finalization: completed batches whose reservation is still 'held' are re-checked.
 * If all channel jobs now have job_charge rows and no pending_review items, the hold is retired and
 * actual spend is booked. Safe to call repeatedly and concurrently (reservation row lock + status CAS).
 */
export async function reconcileCompletedBatchReservations(
  db: Database,
  input: { now?: Date; limit?: number } = {},
): Promise<{ settled: string[] }> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const limit = input.limit ?? 100;
  const rows = await db.query<{ batch_id: string; project_id: string; reservation_id: string }>(
    "SELECT b.id AS batch_id, b.project_id AS project_id, b.reservation_id AS reservation_id FROM batch b " +
      "JOIN budget_reservation r ON r.id = b.reservation_id " +
      "WHERE b.status = 'completed' AND r.status = 'held' ORDER BY b.updated_at ASC LIMIT ?",
    [limit],
  );
  const settled: string[] = [];
  for (const row of rows.rows) {
    await db.transaction(async (tx) => {
      await settleCompletedBatchReservationWithin(tx, {
        projectId: row.project_id, batchId: row.batch_id, reservationId: row.reservation_id, nowIso, dialect: db.kind,
      });
    });
    const check = await db.query<{ status: string }>('SELECT status FROM budget_reservation WHERE id = ?', [row.reservation_id]);
    if (check.rows[0]?.status === 'settled') settled.push(row.reservation_id);
  }
  return { settled };
}

/** Reads one batch as a progress view. Read-only and safe to poll (the Web layer reconnects to it). */
export async function readBatchProgress(db: DbExecutor, projectId: string, batchId: string): Promise<BatchProgress> {
  const batch = await readBatchRow(db, projectId, batchId);
  if (batch === null) throw new DomainError('NOT_FOUND', 'batch not found', { batchId });
  const { nodes, deps } = await readNodes(db, batchId);
  const derived = deriveState(nodes, deps);
  const counts: Record<BatchNodeState, number> = { pending: 0, ready: 0, submitting: 0, succeeded: 0, failed: 0, blocked: 0, cancelled: 0 };
  for (const node of derived.nodes) counts[node.state as BatchNodeState] += 1;
  const total = derived.nodes.length;
  const settled = counts.succeeded + counts.failed + counts.blocked + counts.cancelled;
  return {
    version: BATCH_RUN_VERSION,
    batchId,
    projectId,
    quoteId: batch.quote_id,
    reservationId: batch.reservation_id,
    status: derived.status,
    total,
    counts,
    settled,
    progress: total === 0 ? 1 : Math.round((settled / total) * 10000) / 10000,
    produced: counts.succeeded,
    failed: counts.failed,
    cancelled: counts.cancelled,
    blocked: counts.blocked,
    pending: counts.pending + counts.ready + counts.submitting,
    nodes: derived.nodes.map((node) => ({
      nodeKey: node.node_key,
      ordinal: Number(node.ordinal),
      shotId: node.shot_id,
      skillPackageId: node.skill_package_id,
      outputSlot: node.output_slot,
      outputIndex: Number(node.output_index),
      state: node.state as BatchNodeState,
      jobId: node.job_id,
      attemptCount: Number(node.attempt_count),
      resultRef: node.result_ref,
      resultChecksum: node.result_checksum,
      errorCode: node.error_code,
      blockedReason: node.blocked_reason,
      dependsOn: deps.get(node.node_key) ?? [],
      isBlockedUpstream: node.state === 'blocked',
    })),
    createdAt: iso(batch.created_at)!,
    updatedAt: iso(batch.updated_at)!,
    completedAt: iso(batch.completed_at),
  };
}

/**
 * Mirrors a terminal job's outcome onto the batch node that owns it. The worker calls this right
 * after a job reaches a terminal state (and the reconcile route when an unknown acceptance is
 * closed), so a batch node never stays `submitting` after its job is done. Idempotent: a node that
 * already settled is left untouched, and a succeeded node keeps its first result.
 */
interface BatchNodeJobRow {
  batch_id: string; node_key: string; unit_index: number | string; job_id: string; state: string;
  result_ref: string | null; result_checksum: string | null; error_code: string | null;
}

const TERMINAL_JOB_STATES = ['succeeded', 'failed', 'rejected', 'cancelled', 'expired'];

/**
 * P3-11: a node may have one job per output unit. Records the unit's outcome and settles the
 * node only when every unit reached a terminal state: all succeeded -> succeeded with the first
 * unit's result; any failed -> failed with that unit's error code.
 */
async function settleUnitJobWithin(
  tx: DbExecutor,
  input: { unitRow: BatchNodeJobRow; jobId: string; now: Date; dialect: Database['kind'] | undefined },
): Promise<BatchProgress | null> {
  const { unitRow, jobId, now } = input;
  const nowIso = now.toISOString();
  const nodeRow = await tx.query<BatchNodeRow & { batch_id: string; project_id: string }>(
    'SELECT * FROM batch_node WHERE batch_id = ? AND node_key = ?', [unitRow.batch_id, unitRow.node_key],
  );
  const node = nodeRow.rows[0];
  if (node === undefined) return null;
  if (node.state === 'succeeded' || node.state === 'failed' || node.state === 'cancelled' || node.state === 'blocked') return null;
  const jobRow = await tx.query<{ state: string; result_ref: string | null; result_checksum: string | null; error_code: string | null }>(
    'SELECT state, result_ref, result_checksum, error_code FROM job WHERE id = ?', [jobId],
  );
  const job = jobRow.rows[0];
  if (job === undefined || !TERMINAL_JOB_STATES.includes(job.state)) return null;
  if (unitRow.state === 'queued') {
    if (job.state === 'succeeded') {
      await tx.query(
        "UPDATE batch_node_job SET state = 'succeeded', result_ref = ?, result_checksum = ?, updated_at = ? WHERE batch_id = ? AND node_key = ? AND unit_index = ?",
        [job.result_ref, job.result_checksum, nowIso, unitRow.batch_id, unitRow.node_key, Number(unitRow.unit_index)],
      );
    } else {
      const code = job.error_code ?? job.state.toUpperCase();
      await tx.query(
        "UPDATE batch_node_job SET state = 'failed', error_code = ?, updated_at = ? WHERE batch_id = ? AND node_key = ? AND unit_index = ?",
        [code, nowIso, unitRow.batch_id, unitRow.node_key, Number(unitRow.unit_index)],
      );
    }
  }
  const units = await tx.query<BatchNodeJobRow>(
    'SELECT * FROM batch_node_job WHERE batch_id = ? AND node_key = ? ORDER BY unit_index ASC',
    [unitRow.batch_id, unitRow.node_key],
  );
  if (units.rows.some((row) => row.state === 'queued')) return null;
  const failed = units.rows.find((row) => row.state === 'failed' || row.state === 'blocked');
  if (failed !== undefined) {
    return settleBatchNodeWithin(tx, {
      projectId: node.project_id, batchId: unitRow.batch_id, nodeKey: unitRow.node_key, state: 'failed',
      errorCode: failed.error_code ?? 'NODE_FAILED', now, ...(input.dialect === undefined ? {} : { dialect: input.dialect }),
    });
  }
  const first = units.rows[0];
  if (first === undefined) return null;
  return settleBatchNodeWithin(tx, {
    projectId: node.project_id, batchId: unitRow.batch_id, nodeKey: unitRow.node_key, state: 'succeeded',
    resultRef: first.result_ref, resultChecksum: first.result_checksum, now, ...(input.dialect === undefined ? {} : { dialect: input.dialect }),
  });
}

export async function settleBatchNodeForJob(
  db: Database,
  input: { jobId: string; now?: Date },
): Promise<BatchProgress | null> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const unitRows = await tx.query<BatchNodeJobRow>('SELECT * FROM batch_node_job WHERE job_id = ?', [input.jobId]);
    const unitRow = unitRows.rows[0];
    if (unitRow !== undefined) {
      return settleUnitJobWithin(tx, { unitRow, jobId: input.jobId, now, dialect: db.kind });
    }
    const nodeRow = await tx.query<BatchNodeRow & { batch_id: string; project_id: string }>(
      'SELECT * FROM batch_node WHERE job_id = ?', [input.jobId],
    );
    const node = nodeRow.rows[0];
    if (node === undefined) return null;
    if (node.state === 'succeeded' || node.state === 'failed' || node.state === 'cancelled' || node.state === 'blocked') {
      // Already settled (or cancelled by a cancelBatch call): nothing to mirror.
      return null;
    }
    const jobRow = await tx.query<{ state: string; result_ref: string | null; result_checksum: string | null; error_code: string | null }>(
      'SELECT state, result_ref, result_checksum, error_code FROM job WHERE id = ?', [input.jobId],
    );
    const job = jobRow.rows[0];
    if (job === undefined) return null;
    if (job.state === 'succeeded') {
      return settleBatchNodeWithin(tx, {
        projectId: node.project_id, batchId: node.batch_id, nodeKey: node.node_key, state: 'succeeded',
        resultRef: job.result_ref, resultChecksum: job.result_checksum, now, dialect: db.kind,
      });
    }
    if (job.state === 'failed' || job.state === 'rejected' || job.state === 'cancelled' || job.state === 'expired') {
      return settleBatchNodeWithin(tx, {
        projectId: node.project_id, batchId: node.batch_id, nodeKey: node.node_key, state: 'failed',
        errorCode: job.error_code ?? job.state.toUpperCase(), now, dialect: db.kind,
      });
    }
    return null;
  });
}

/**
 * Repairs nodes stranded by a crash between a job's terminal write and the mirror: a node still
 * `submitting` whose job is already terminal is settled again. Safe to run repeatedly.
 */
export async function repairStrandedBatchNodes(
  db: Database,
  input: { projectId?: string; limit?: number; now?: Date } = {},
): Promise<{ repaired: string[] }> {
  const limit = input.limit ?? 200;
  const params: unknown[] = [];
  let filter = '';
  if (input.projectId !== undefined) {
    filter = ' AND n.project_id = ?';
    params.push(input.projectId);
  }
  const unitRows = await db.query<{ job_id: string }>(
    "SELECT bj.job_id AS job_id FROM batch_node_job bj " +
      "JOIN batch_node n ON n.batch_id = bj.batch_id AND n.node_key = bj.node_key " +
      "JOIN job j ON j.id = bj.job_id " +
      "WHERE bj.state = 'queued' AND n.state = 'submitting' AND j.state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired')" +
      (input.projectId === undefined ? '' : ' AND n.project_id = ?') +
      ' ORDER BY n.updated_at ASC, bj.unit_index ASC LIMIT ?',
    [...params, limit],
  );
  const repaired: string[] = [];
  for (const row of unitRows.rows) {
    const applied = await settleBatchNodeForJob(db, { jobId: row.job_id, ...(input.now === undefined ? {} : { now: input.now }) });
    if (applied !== null && !repaired.includes(row.job_id)) repaired.push(row.job_id);
  }
  // Legacy nodes without batch_node_job rows: the single job on batch_node.job_id is the unit.
  const rows = await db.query<{ job_id: string }>(
    "SELECT n.job_id FROM batch_node n JOIN job j ON j.id = n.job_id " +
      "WHERE n.state = 'submitting' AND j.state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired') " +
      "AND NOT EXISTS (SELECT 1 FROM batch_node_job bj WHERE bj.job_id = n.job_id)" +
      filter + ' ORDER BY n.updated_at ASC LIMIT ?',
    [...params, limit],
  );
  for (const row of rows.rows) {
    const applied = await settleBatchNodeForJob(db, { jobId: row.job_id, ...(input.now === undefined ? {} : { now: input.now }) });
    if (applied !== null && !repaired.includes(row.job_id)) repaired.push(row.job_id);
  }
  return { repaired };
}

/**
 * Marks the batch node that owns a job as blocked (never submitted) with a fixed reason code.
 * Used when the pre-submit guard refuses the node: the job is rejected without any vendor call,
 * the node keeps its hold, and every downstream node derives to blocked.
 */
export async function blockBatchNodeForJob(
  db: Database,
  input: { jobId: string; code: string; now?: Date },
): Promise<BatchProgress | null> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const unitRef = await tx.query<{ batch_id: string; node_key: string }>(
      'SELECT batch_id, node_key FROM batch_node_job WHERE job_id = ?', [input.jobId],
    );
    let batchId = unitRef.rows[0]?.batch_id;
    let nodeKey = unitRef.rows[0]?.node_key;
    const nodeRow = await tx.query<BatchNodeRow & { batch_id: string; project_id: string }>(
      batchId === undefined
        ? 'SELECT * FROM batch_node WHERE job_id = ?'
        : 'SELECT * FROM batch_node WHERE batch_id = ? AND node_key = ?',
      batchId === undefined ? [input.jobId] : [batchId, nodeKey as string],
    );
    const node = nodeRow.rows[0];
    if (node === undefined) return null;
    if (node.state === 'succeeded' || node.state === 'failed' || node.state === 'cancelled' || node.state === 'blocked') return null;
    batchId = node.batch_id;
    nodeKey = node.node_key;
    await tx.query(
      "UPDATE batch_node_job SET state = 'blocked', error_code = ?, updated_at = ? WHERE batch_id = ? AND node_key = ? AND state = 'queued'",
      [input.code, nowIso, batchId, nodeKey],
    );
    await tx.query(
      "UPDATE batch_node SET state = 'blocked', blocked_reason = ?, error_code = ?, finished_at = ?, updated_at = ? WHERE batch_id = ? AND node_key = ?",
      [input.code, input.code, nowIso, nowIso, batchId, nodeKey],
    );
    await syncBatch(tx, node.project_id, node.batch_id, { now, enqueue: false, dialect: db.kind });
    return readBatchProgress(tx, node.project_id, node.batch_id);
  });
}

export async function listBatches(db: DbExecutor, actor: Actor, projectId: string): Promise<Array<Omit<BatchProgress, 'nodes'>>> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<BatchRow>('SELECT * FROM batch WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [projectId]);
  const out: Array<Omit<BatchProgress, 'nodes'>> = [];
  for (const row of rows.rows) {
    const view = await readBatchProgress(db, projectId, row.id);
    const { nodes: _ignored, ...summary } = view;
    void _ignored;
    out.push(summary);
  }
  return out;
}

/**
 * Cancels a batch. Only work that has not been submitted is cancelled: a node already `submitting`
 * belongs to the vendor and is reported as such. A succeeded node is untouched, and no refund is
 * implied or written here.
 */
export async function cancelBatch(
  db: Database,
  actor: Actor,
  input: { projectId: string; batchId: string; excludeNodeKeys?: string[]; now?: Date },
): Promise<BatchProgress & { cancelledNodes: string[]; leftRunning: string[] }> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const exclude = new Set(Array.isArray(input.excludeNodeKeys) ? input.excludeNodeKeys : []);
  return db.transaction(async (tx) => {
    const batch = await readBatchRow(tx, input.projectId, input.batchId, db.kind);
    if (batch === null) throw new DomainError('NOT_FOUND', 'batch not found', { batchId: input.batchId });
    const { nodes, deps } = await readNodes(tx, input.batchId);
    const derived = deriveState(nodes, deps);
    const cancelledNodes: string[] = [];
    const leftRunning: string[] = [];
    for (const node of derived.nodes) {
      if (exclude.has(node.node_key)) {
        if (node.state === 'submitting' || node.state === 'ready' || node.state === 'pending') leftRunning.push(node.node_key);
        continue;
      }
      if (node.state === 'succeeded' || node.state === 'cancelled') continue;
      if (node.state === 'submitting') {
        // Submitted work cannot be recalled from here; it keeps running and the result is kept.
        leftRunning.push(node.node_key);
        continue;
      }
      await tx.query("UPDATE batch_node SET state = 'cancelled', finished_at = ?, updated_at = ? WHERE batch_id = ? AND node_key = ?", [
        nowIso, nowIso, input.batchId, node.node_key,
      ]);
      cancelledNodes.push(node.node_key);
    }
    // Everything that depended on a cancelled node is now blocked, transitively.
    await syncBatch(tx, input.projectId, input.batchId, { now, enqueue: false, dialect: db.kind });
    const progress = await readBatchProgress(tx, input.projectId, input.batchId);
    const forced: BatchProgress = progress.counts.succeeded === 0 && progress.counts.failed === 0 && progress.counts.blocked === 0
      ? { ...progress, status: 'cancelled' }
      : progress.counts.cancelled > 0 && progress.status === 'completed'
        ? { ...progress, status: 'partial' }
        : progress;
    if (forced.status !== progress.status) {
      await tx.query('UPDATE batch SET status = ?, updated_at = ? WHERE id = ?', [forced.status, nowIso, input.batchId]);
    }
    return { ...forced, cancelledNodes, leftRunning };
  });
}

/**
 * Records the outcome a worker reports for one node. A succeeded node keeps its private result and
 * becomes final; a failed node lets its descendants block while its siblings continue.
 */
async function settleBatchNodeWithin(
  tx: DbExecutor,
  input: {
    projectId: string; batchId: string; nodeKey: string; state: 'succeeded' | 'failed';
    resultRef?: string | null; resultChecksum?: string | null; errorCode?: string | null; now: Date;
    dialect?: Database['kind'];
  },
): Promise<BatchProgress> {
  const now = input.now;
  const nowIso = now.toISOString();
  const batch = await readBatchRow(tx, input.projectId, input.batchId, input.dialect);
  if (batch === null) throw new DomainError('NOT_FOUND', 'batch not found', { batchId: input.batchId });
  const row = await tx.query<BatchNodeRow>('SELECT * FROM batch_node WHERE batch_id = ? AND node_key = ?', [input.batchId, input.nodeKey]);
  const node = row.rows[0];
  if (node === undefined) throw new DomainError('NOT_FOUND', 'batch node not found', { batchId: input.batchId, nodeKey: input.nodeKey });
  if (node.state === 'cancelled' || node.state === 'blocked') {
    throw new DomainError('CONFLICT', 'a settled batch node cannot be resettled', { code: 'BATCH_NODE_SETTLED', nodeKey: input.nodeKey, state: node.state });
  }
  if (node.state === 'succeeded') {
    // Idempotent for the same outcome: a duplicate success report keeps the first result.
    return readBatchProgress(tx, input.projectId, input.batchId);
  }
  await tx.query('UPDATE batch_node SET state = ?, result_ref = ?, result_checksum = ?, error_code = ?, finished_at = ?, updated_at = ? WHERE batch_id = ? AND node_key = ?', [
    input.state,
    input.state === 'succeeded' ? (input.resultRef ?? null) : null,
    input.state === 'succeeded' ? (input.resultChecksum ?? null) : null,
    input.state === 'failed' ? (input.errorCode ?? 'NODE_FAILED') : null,
    nowIso, nowIso, input.batchId, input.nodeKey,
  ]);
  await syncBatch(tx, input.projectId, input.batchId, { now, enqueue: true, dialect: input.dialect });
  return readBatchProgress(tx, input.projectId, input.batchId);
}

/**
 * Records the outcome a worker reports for one node. A succeeded node keeps its private result and
 * becomes final; a failed node lets its descendants block while its siblings continue.
 */
export async function settleBatchNode(
  db: Database,
  input: {
    projectId: string; batchId: string; nodeKey: string; state: 'succeeded' | 'failed';
    resultRef?: string | null; resultChecksum?: string | null; errorCode?: string | null; now?: Date;
  },
): Promise<BatchProgress> {
  if (!['succeeded', 'failed'].includes(input.state)) throw new DomainError('VALIDATION_FAILED', 'state must be succeeded or failed');
  const now = input.now ?? new Date();
  return db.transaction((tx) => settleBatchNodeWithin(tx, { ...input, now, dialect: db.kind }));
}