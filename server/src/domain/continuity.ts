import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, getProjectRole, requireProjectPermission } from './projects.js';
import { getProjectPolicy } from './egress.js';
import { getBudgetSummary } from './budget.js';
import { permissionVersionFor, readFrozenQuoteRecord } from './frozen-quote.js';
import { compileSkillPlan } from './skill-compile.js';

/**
 * P3-13 continuity, locked assets, impact preview, partial repair and version lookup.
 *
 * - asset_lock is an append-only ledger per asset: the latest row (highest sequence) wins and
 *   pins the asset revision. A shot binding that tries to move a locked asset to another revision
 *   is refused, and compiles keep reading the pinned revision because bindings point at it.
 * - The setting card joins one asset with its revisions, bound shots and produced artifacts.
 * - The impact preview lists every shot (with its board frame and video take artifacts, and
 *   whether a shot is already used in a cut) that would be affected by replacing a revision or a
 *   produced artifact. An empty shot carries no character binding and therefore is never listed.
 * - A repair plan freezes the ticked nodes (redo) and keeps every other produced node as reused,
 *   so only the ticked items are ever re-run and an existing cut can still be replayed.
 */

export interface AssetLockRecord {
  id: string;
  projectId: string;
  assetId: string;
  assetRevisionId: string;
  sequence: number;
  action: 'lock' | 'unlock';
  reason: string;
  actorUserId: string | null;
  createdAt: string;
}

interface LockRow {
  id: string; project_id: string; asset_id: string; asset_revision_id: string;
  sequence: number | string; action: string; reason: string; actor_user_id: string | null; created_at: string | Date;
}

function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function iso(value: string | Date | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : '';
}

function mapLock(row: LockRow): AssetLockRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    assetId: row.asset_id,
    assetRevisionId: row.asset_revision_id,
    sequence: toNumber(row.sequence),
    action: row.action === 'unlock' ? 'unlock' : 'lock',
    reason: row.reason ?? '',
    actorUserId: row.actor_user_id ?? null,
    createdAt: iso(row.created_at),
  };
}

function parseStringArray(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) as unknown; } catch { parsed = null; }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((v): v is string => typeof v === 'string');
}

async function requireAsset(db: DbExecutor, projectId: string, assetId: string): Promise<{ id: string; kind: string; name: string }> {
  const rows = await db.query<{ id: string; kind: string; name: string }>('SELECT id, kind, name FROM asset WHERE id = ? AND project_id = ?', [assetId, projectId]);
  const row = rows.rows[0];
  if (row === undefined) throw new DomainError('NOT_FOUND', 'asset not found', { assetId });
  return row;
}

/**
 * Applies the effective lock to a requested asset revision: a locked asset always resolves to
 * its pinned revision, and a request that names another revision is refused rather than silently
 * downgraded. Returns the revision id the caller must use.
 */
export async function enforceAssetLock(
  db: DbExecutor,
  projectId: string,
  assetId: string,
  requestedRevisionId: string,
): Promise<string> {
  const lock = await getEffectiveAssetLock(db, projectId, assetId);
  if (lock === null) return requestedRevisionId;
  if (lock.assetRevisionId === requestedRevisionId) return requestedRevisionId;
  throw new DomainError('CONFLICT', 'asset is locked to another revision', {
    code: 'ASSET_LOCKED', assetId, lockedRevisionId: lock.assetRevisionId, requestedRevisionId,
  });
}

/** The effective lock is the latest ledger row for this asset when that row is a lock. */
export async function getEffectiveAssetLock(db: DbExecutor, projectId: string, assetId: string): Promise<AssetLockRecord | null> {
  const rows = await db.query<LockRow>(
    'SELECT * FROM asset_lock WHERE project_id = ? AND asset_id = ? ORDER BY sequence DESC LIMIT 1',
    [projectId, assetId],
  );
  const row = rows.rows[0];
  if (row === undefined || row.action !== 'lock') return null;
  return mapLock(row);
}

export async function listAssetLocks(db: DbExecutor, projectId: string, assetId?: string): Promise<AssetLockRecord[]> {
  const params: unknown[] = [projectId];
  let where = 'WHERE project_id = ?';
  if (assetId !== undefined) { where += ' AND asset_id = ?'; params.push(assetId); }
  const rows = await db.query<LockRow>('SELECT * FROM asset_lock ' + where + ' ORDER BY asset_id ASC, sequence DESC', params);
  return rows.rows.map(mapLock);
}

async function appendLock(
  tx: DbExecutor,
  input: { projectId: string; assetId: string; assetRevisionId: string; action: 'lock' | 'unlock'; reason: string; actorUserId: string; nowIso: string },
): Promise<AssetLockRecord> {
  const max = await tx.query<{ n: number | string | null }>('SELECT MAX(sequence) AS n FROM asset_lock WHERE asset_id = ?', [input.assetId]);
  const sequence = toNumber(max.rows[0]?.n ?? 0) + 1;
  const id = randomUUID();
  await tx.query(
    'INSERT INTO asset_lock (id, project_id, asset_id, asset_revision_id, sequence, action, reason, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, input.projectId, input.assetId, input.assetRevisionId, sequence, input.action, input.reason, input.actorUserId, input.nowIso],
  );
  const row = (await tx.query<LockRow>('SELECT * FROM asset_lock WHERE id = ?', [id])).rows[0];
  return mapLock(row as LockRow);
}

/** Appends a lock row pinning one asset to this exact revision. */
export async function lockAssetRevision(
  db: Database,
  actor: Actor,
  input: { projectId: string; assetId: string; assetRevisionId: string; reason?: string; now?: Date },
): Promise<AssetLockRecord> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  if (typeof input.assetRevisionId !== 'string' || input.assetRevisionId.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'revisionId is required');
  }
  const reason = (input.reason ?? '').slice(0, 500);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireAsset(tx, input.projectId, input.assetId);
    const rev = await tx.query<{ id: string }>('SELECT id FROM asset_revision WHERE id = ? AND asset_id = ? AND project_id = ?', [input.assetRevisionId, input.assetId, input.projectId]);
    if (rev.rows[0] === undefined) throw new DomainError('NOT_FOUND', 'asset revision not found', { assetRevisionId: input.assetRevisionId });
    const record = await appendLock(tx, {
      projectId: input.projectId, assetId: input.assetId, assetRevisionId: input.assetRevisionId,
      action: 'lock', reason, actorUserId: actor.userId, nowIso,
    });
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.locked', actorUserId: actor.userId,
      payload: { assetId: input.assetId, assetRevisionId: input.assetRevisionId, sequence: record.sequence, reason }, now: new Date(nowIso),
    });
    return record;
  });
}

/** Appends an unlock row; it keeps pointing at the revision it was pinning so history stays legible. */
export async function unlockAsset(
  db: Database,
  actor: Actor,
  input: { projectId: string; assetId: string; reason?: string; now?: Date },
): Promise<AssetLockRecord> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const reason = (input.reason ?? '').slice(0, 500);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireAsset(tx, input.projectId, input.assetId);
    const current = await getEffectiveAssetLock(tx, input.projectId, input.assetId);
    if (current === null) {
      throw new DomainError('CONFLICT', 'asset is not locked', { code: 'ASSET_NOT_LOCKED', assetId: input.assetId });
    }
    const record = await appendLock(tx, {
      projectId: input.projectId, assetId: input.assetId, assetRevisionId: current.assetRevisionId,
      action: 'unlock', reason, actorUserId: actor.userId, nowIso,
    });
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.unlocked', actorUserId: actor.userId,
      payload: { assetId: input.assetId, assetRevisionId: current.assetRevisionId, sequence: record.sequence, reason }, now: new Date(nowIso),
    });
    return record;
  });
}

export interface ContinuityShot {
  shotId: string;
  shotNo: number;
  title: string;
  role: string;
  assetRevisionId: string;
  revisionNo: number;
  isEmptyShot: boolean;
  boardArtifactIds: string[];
  videoArtifactIds: string[];
  inCut: boolean;
}

/** Shots bound to one revision (or any revision of an asset), with produced boards/videos and cut use. */
async function shotsForAsset(db: DbExecutor, projectId: string, filter: { assetRevisionId?: string; assetId?: string }): Promise<ContinuityShot[]> {
  const params: unknown[] = [projectId];
  let sql = 'SELECT b.shot_id AS shot_id, b.role AS role, b.asset_revision_id AS asset_revision_id, r.revision_no AS revision_no, ' +
    's.shot_no AS shot_no, s.title AS title FROM shot_binding b JOIN shot s ON s.id = b.shot_id ' +
    'JOIN asset_revision r ON r.id = b.asset_revision_id WHERE b.project_id = ?';
  if (filter.assetRevisionId !== undefined) { sql += ' AND b.asset_revision_id = ?'; params.push(filter.assetRevisionId); }
  if (filter.assetId !== undefined) { sql += ' AND r.asset_id = ?'; params.push(filter.assetId); }
  sql += ' ORDER BY s.shot_no ASC, b.role ASC';
  const bound = await db.query<{ shot_id: string; role: string; asset_revision_id: string; revision_no: number | string; shot_no: number | string; title: string }>(sql, params);
  const out: ContinuityShot[] = [];
  for (const row of bound.rows) {
    // A shot is "empty" when it binds no character or costume revision at all. Only empty shots
    // are exempt from a character change, and they are derived from the bindings, not guessed.
    const kinds = await db.query<{ kind: string }>(
      'SELECT a.kind AS kind FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id JOIN asset a ON a.id = r.asset_id WHERE sb.shot_id = ?',
      [row.shot_id],
    );
    const isEmptyShot = !kinds.rows.some((k) => k.kind === 'character' || k.kind === 'costume');
    // artifact_lineage carries no shot column; the shot comes from the batch node that produced it.
    const artifacts = await db.query<{ id: string; output_slot: string }>(
      'SELECT l.id AS id, l.output_slot AS output_slot FROM artifact_lineage l JOIN batch_node n ON n.batch_id = l.batch_id AND n.node_key = l.node_key ' +
        'WHERE l.project_id = ? AND n.shot_id = ? ORDER BY l.created_at ASC',
      [projectId, row.shot_id],
    );
    const cut = await db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM cut_clip WHERE project_id = ? AND shot_id = ?', [projectId, row.shot_id]);
    out.push({
      shotId: row.shot_id,
      shotNo: toNumber(row.shot_no),
      title: row.title,
      role: row.role,
      assetRevisionId: row.asset_revision_id,
      revisionNo: toNumber(row.revision_no),
      isEmptyShot,
      boardArtifactIds: artifacts.rows.filter((a) => a.output_slot === 'boardFrame').map((a) => a.id),
      videoArtifactIds: artifacts.rows.filter((a) => a.output_slot === 'videoTake').map((a) => a.id),
      inCut: toNumber(cut.rows[0]?.n ?? 0) > 0,
    });
  }
  return out;
}

export interface ContinuitySettingCard {
  assetId: string;
  name: string;
  kind: string;
  lockedRevisionId: string | null;
  lockedRevisionNo: number | null;
  finalizedRevisionId: string | null;
  revisions: Array<{ revisionId: string; revisionNo: number; label: string; description: string; isLocked: boolean; isFinalized: boolean }>;
  shots: ContinuityShot[];
  /** Artifacts produced from this asset's revisions (characterSheet/sceneRefs candidates). */
  producedArtifacts: Array<{
    artifactId: string; outputSlot: string; unitIndex: number; checksum: string; adoptedRevisionId: string | null;
    /** P4-06: immutable file behind the artifact, so another client can show the same sheet inline. */
    fileId: string | null; contentType: string; mediaObjectId: string | null;
  }>;
}

/**
 * The setting card for one asset: revisions (with lock and final flags), every shot bound to the
 * asset, and every produced artifact of its shared setup slots. Shots bound to a locked revision
 * are the ones the lock covers; an empty shot is reported with isEmptyShot=true so the UI can
 * show explicitly that a look change does not touch it.
 */
export async function getSettingCard(db: DbExecutor, actor: Actor, projectId: string, assetId: string): Promise<ContinuitySettingCard> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const asset = await requireAsset(db, projectId, assetId);
  const revisions = await db.query<{ id: string; revision_no: number | string; label: string; description: string }>(
    'SELECT id, revision_no, label, description FROM asset_revision WHERE project_id = ? AND asset_id = ? ORDER BY revision_no ASC',
    [projectId, assetId],
  );
  const lock = await getEffectiveAssetLock(db, projectId, assetId);
  const fin = await db.query<{ asset_revision_id: string }>(
    'SELECT asset_revision_id FROM asset_finalization WHERE project_id = ? AND asset_id = ? ORDER BY generation DESC LIMIT 1',
    [projectId, assetId],
  );
  const finalizedRevisionId = fin.rows[0]?.asset_revision_id ?? null;
  const lockedRevisionNo = lock === null
    ? null
    : (revisions.rows.find((r) => r.id === lock.assetRevisionId)?.revision_no !== undefined
      ? toNumber(revisions.rows.find((r) => r.id === lock.assetRevisionId)?.revision_no)
      : null);
  const shots = await shotsForAsset(db, projectId, { assetId });

  // Produced setup artifacts whose node's business reuse key names one of this asset's
  // revisions. The reuse key (character:<identity>|costume:<look> / scene:<revision>) is the
  // frozen record of which look or scene a shared setup node was produced for.
  const revisionIds = new Set(revisions.rows.map((r) => r.id));
  const lineage = await db.query<{
    id: string; output_slot: string; unit_index: number | string; checksum: string; reuse_key: string | null;
    file_id: string | null; content_type: string; media_object_id: string | null;
  }>(
    'SELECT l.id AS id, l.output_slot AS output_slot, l.unit_index AS unit_index, l.checksum AS checksum, q.reuse_key AS reuse_key, ' +
      'l.file_id AS file_id, l.content_type AS content_type, l.media_object_id AS media_object_id ' +
      'FROM artifact_lineage l JOIN batch b ON b.id = l.batch_id ' +
      'JOIN quote_node q ON q.quote_id = b.quote_id AND q.node_key = l.node_key ' +
      "WHERE l.project_id = ? AND l.output_slot IN ('characterSheet', 'sceneRefs') ORDER BY l.created_at ASC",
    [projectId],
  );
  const adopted = await db.query<{ id: string; attributes: unknown }>(
    'SELECT id, attributes FROM asset_revision WHERE project_id = ? AND asset_id = ?',
    [projectId, assetId],
  );
  const adoptedByArtifact = new Map<string, string>();
  for (const row of adopted.rows) {
    const attrs = parseJsonObject(row.attributes);
    if (typeof attrs.artifactId === 'string') adoptedByArtifact.set(attrs.artifactId, row.id);
  }
  const producedArtifacts = lineage.rows
    .filter((row) => {
      const key = row.reuse_key ?? '';
      return [...revisionIds].some((id) => key.includes(id));
    })
    .map((row) => ({
      artifactId: row.id,
      outputSlot: row.output_slot,
      unitIndex: toNumber(row.unit_index),
      checksum: row.checksum,
      adoptedRevisionId: adoptedByArtifact.get(row.id) ?? null,
      fileId: row.file_id ?? null,
      contentType: row.content_type,
      mediaObjectId: row.media_object_id ?? null,
    }));
  return {
    assetId,
    name: asset.name,
    kind: asset.kind,
    lockedRevisionId: lock?.assetRevisionId ?? null,
    lockedRevisionNo,
    finalizedRevisionId,
    revisions: revisions.rows.map((r) => ({
      revisionId: r.id, revisionNo: toNumber(r.revision_no), label: r.label, description: r.description,
      isLocked: lock?.assetRevisionId === r.id, isFinalized: finalizedRevisionId === r.id,
    })),
    shots,
    producedArtifacts,
  };
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) as unknown; } catch { return {}; }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function parseJsonArrayOfObjects(value: unknown): Array<Record<string, unknown>> {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) as unknown; } catch { return []; }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null && !Array.isArray(entry));
}

export interface ImpactPreviewShot {
  shotId: string;
  shotNo: number;
  title: string;
  role: string;
  assetRevisionId: string;
  isEmptyShot: boolean;
  inCut: boolean;
  boardArtifactIds: string[];
  videoArtifactIds: string[];
  affectedNodeKeys: string[];
}

export interface ImpactPreviewRecord {
  projectId: string;
  sourceKind: 'asset_revision' | 'asset';
  assetId: string;
  assetRevisionId: string | null;
  label: string;
  affectedShots: ImpactPreviewShot[];
  /** Empty shots that bind nobody: explicitly unaffected so the UI can show they stay unchanged. */
  unaffectedEmptyShotIds: string[];
  cutRevisionIds: string[];
  /** True when any affected shot already appears in an adopted cut; that cut can still be replayed. */
  hasAdoptedCut: boolean;
}

/**
 * Downstream preview for swapping one look. Lists the shots that bind this asset revision (with
 * their board and video artifacts) plus the sibling revisions of the same asset, and names the
 * cuts that use those shots. Shots with no character binding are reported as unaffected.
 */
export async function previewAssetImpact(
  db: DbExecutor,
  actor: Actor,
  input: { projectId: string; assetId: string; assetRevisionId?: string },
): Promise<ImpactPreviewRecord> {
  await requireProjectPermission(db, actor, input.projectId, 'read');
  const asset = await requireAsset(db, input.projectId, input.assetId);
  if (input.assetRevisionId !== undefined) {
    const rev = await db.query<{ id: string }>(
      'SELECT id FROM asset_revision WHERE id = ? AND asset_id = ? AND project_id = ?',
      [input.assetRevisionId, input.assetId, input.projectId],
    );
    if (rev.rows[0] === undefined) {
      throw new DomainError('NOT_FOUND', 'asset revision not found in this asset', { assetRevisionId: input.assetRevisionId });
    }
  }
  const shots = input.assetRevisionId === undefined
    ? await shotsForAsset(db, input.projectId, { assetId: input.assetId })
    : await shotsForAsset(db, input.projectId, { assetRevisionId: input.assetRevisionId });
  // The preview and the repair plan must agree on one base batch: the newest batch covering any
  // bound shot. Node keys from older batches are never offered because the server would refuse
  // them as REPAIR_NODE_NOT_AFFECTED.
  const affectedShotIds = shots.map((s) => s.shotId);
  const latestBatch = affectedShotIds.length === 0
    ? { rows: [] as Array<{ id: string }> }
    : await db.query<{ id: string }>(
        'SELECT b.id AS id FROM batch b JOIN batch_node n ON n.batch_id = b.id ' +
          'WHERE n.project_id = ? AND n.shot_id IN (' + affectedShotIds.map(() => '?').join(', ') + ') ' +
          "AND n.output_slot IN ('boardFrame', 'videoTake') ORDER BY b.created_at DESC, b.id DESC LIMIT 1",
        [input.projectId, ...affectedShotIds],
      );
  const baseBatch = latestBatch.rows[0]?.id ?? null;
  const affectedShots: ImpactPreviewShot[] = [];
  for (const shot of shots) {
    const nodes = baseBatch === null
      ? { rows: [] as Array<{ node_key: string }> }
      : await db.query<{ node_key: string }>(
          "SELECT node_key FROM batch_node WHERE batch_id = ? AND project_id = ? AND shot_id = ? AND output_slot IN ('boardFrame', 'videoTake') ORDER BY node_key ASC",
          [baseBatch, input.projectId, shot.shotId],
        );
    affectedShots.push({
      shotId: shot.shotId, shotNo: shot.shotNo, title: shot.title, role: shot.role,
      assetRevisionId: shot.assetRevisionId, isEmptyShot: shot.isEmptyShot, inCut: shot.inCut,
      boardArtifactIds: shot.boardArtifactIds, videoArtifactIds: shot.videoArtifactIds,
      affectedNodeKeys: nodes.rows.map((n) => n.node_key),
    });
  }
  const boundShotIds = new Set(affectedShots.map((s) => s.shotId));
  const allShots = await db.query<{ id: string }>('SELECT id FROM shot WHERE project_id = ? ORDER BY shot_no ASC', [input.projectId]);
  const unaffectedEmptyShotIds: string[] = [];
  for (const row of allShots.rows) {
    if (boundShotIds.has(row.id)) continue;
    const kinds = await db.query<{ kind: string }>(
      'SELECT a.kind AS kind FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id JOIN asset a ON a.id = r.asset_id WHERE sb.shot_id = ?',
      [row.id],
    );
    if (!kinds.rows.some((k) => k.kind === 'character' || k.kind === 'costume')) unaffectedEmptyShotIds.push(row.id);
  }
  const cutRows = await db.query<{ id: string }>(
    'SELECT DISTINCT cr.id AS id FROM cut_revision cr JOIN cut_clip cc ON cc.revision_id = cr.id WHERE cr.project_id = ? AND cc.shot_id IN (' +
      (boundShotIds.size === 0 ? "''" : [...boundShotIds].map(() => '?').join(', ')) + ') ORDER BY cr.id ASC',
    [input.projectId, ...boundShotIds],
  );
  const revisionLabel = input.assetRevisionId === undefined ? '全部修订' : '修订 ' + (input.assetRevisionId);
  return {
    projectId: input.projectId,
    sourceKind: input.assetRevisionId === undefined ? 'asset' : 'asset_revision',
    assetId: input.assetId,
    assetRevisionId: input.assetRevisionId ?? null,
    label: asset.name + ' · ' + revisionLabel,
    affectedShots,
    unaffectedEmptyShotIds,
    cutRevisionIds: cutRows.rows.map((c) => c.id),
    hasAdoptedCut: cutRows.rows.length > 0,
  };
}

export interface RepairPlanNodeRecord {
  planId: string;
  nodeKey: string;
  ordinal: number;
  action: 'redo' | 'reuse';
  skillPackageId: string;
  outputSlot: string;
  outputIndex: number;
  shotId: string | null;
  operation: string | null;
  modelId: string | null;
  prompt: string | null;
  promptHash: string | null;
  maxStepAmount: number;
  sourceArtifactId: string | null;
  sourceChecksum: string | null;
}

export interface RepairPlanRecord {
  id: string;
  projectId: string;
  sourceKind: 'asset_revision' | 'artifact';
  sourceId: string;
  assetId: string | null;
  assetRevisionId: string | null;
  artifactId: string | null;
  baseQuoteId: string | null;
  baseBatchId: string | null;
  reason: string;
  selectedNodeKeys: string[];
  reusedArtifacts: string[];
  totalAmount: number;
  currency: string;
  createdBy: string | null;
  createdAt: string;
  /** Quote created for the ticked redo items only; confirm it through the normal quote pipeline. */
  repairQuoteId: string | null;
  nodes: RepairPlanNodeRecord[];
}

interface RepairPlanRow {
  id: string; project_id: string; source_kind: string; source_id: string; asset_id: string | null;
  asset_revision_id: string | null; artifact_id: string | null; base_quote_id: string | null; base_batch_id: string | null;
  reason: string; selected_node_keys: unknown; reused_artifacts: unknown; total_amount: number | string;
  currency: string; created_by: string | null; created_at: string | Date; repair_quote_id: string | null;
}
interface RepairNodeRow {
  plan_id: string; node_key: string; ordinal: number | string; action: string; skill_package_id: string;
  output_slot: string; output_index: number | string; shot_id: string | null; operation: string | null;
  model_id: string | null; prompt: string | null; prompt_hash: string | null; max_step_amount: number | string;
  source_artifact_id: string | null; source_checksum: string | null;
}

function mapRepairNode(row: RepairNodeRow): RepairPlanNodeRecord {
  return {
    planId: row.plan_id, nodeKey: row.node_key, ordinal: toNumber(row.ordinal),
    action: row.action === 'reuse' ? 'reuse' : 'redo', skillPackageId: row.skill_package_id,
    outputSlot: row.output_slot, outputIndex: toNumber(row.output_index), shotId: row.shot_id,
    operation: row.operation, modelId: row.model_id, prompt: row.prompt, promptHash: row.prompt_hash,
    maxStepAmount: toNumber(row.max_step_amount), sourceArtifactId: row.source_artifact_id, sourceChecksum: row.source_checksum,
  };
}

async function readRepairPlan(db: DbExecutor, planId: string): Promise<RepairPlanRecord> {
  const planRow = (await db.query<RepairPlanRow>('SELECT * FROM repair_plan WHERE id = ?', [planId])).rows[0];
  if (planRow === undefined) throw new DomainError('NOT_FOUND', 'repair plan not found', { planId });
  const nodes = await db.query<RepairNodeRow>('SELECT * FROM repair_node WHERE plan_id = ? ORDER BY ordinal ASC', [planId]);
  return {
    id: planRow.id, projectId: planRow.project_id,
    sourceKind: planRow.source_kind === 'artifact' ? 'artifact' : 'asset_revision',
    sourceId: planRow.source_id, assetId: planRow.asset_id, assetRevisionId: planRow.asset_revision_id,
    artifactId: planRow.artifact_id, baseQuoteId: planRow.base_quote_id, baseBatchId: planRow.base_batch_id,
    reason: planRow.reason, selectedNodeKeys: parseStringArray(planRow.selected_node_keys),
    reusedArtifacts: parseStringArray(planRow.reused_artifacts), totalAmount: toNumber(planRow.total_amount),
    currency: planRow.currency, createdBy: planRow.created_by, createdAt: iso(planRow.created_at),
    repairQuoteId: planRow.repair_quote_id ?? null,
    nodes: nodes.rows.map(mapRepairNode),
  };
}

export async function listRepairPlans(db: DbExecutor, actor: Actor, projectId: string): Promise<RepairPlanRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<{ id: string }>('SELECT id FROM repair_plan WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [projectId]);
  const out: RepairPlanRecord[] = [];
  for (const row of rows.rows) out.push(await readRepairPlan(db, row.id));
  return out;
}

export async function getRepairPlan(db: DbExecutor, actor: Actor, projectId: string, planId: string): Promise<RepairPlanRecord> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const plan = await readRepairPlan(db, planId);
  if (plan.projectId !== projectId) throw new DomainError('NOT_FOUND', 'repair plan not found in this project', { planId });
  return plan;
}

export const REPAIR_QUOTE_VERSION = '2026-12-30.p3-13';
const DEFAULT_REPAIR_TTL_MINUTES = 30;

export interface ArtifactVersionRecord {
  nodeKey: string;
  shotId: string | null;
  outputSlot: string;
  batchId: string;
  quoteId: string;
  artifactId: string;
  fileId: string | null;
  unitIndex: number;
  checksum: string;
  contentType: string;
  createdAt: string;
  adoptedRevisionId: string | null;
}

/**
 * Version history ("版本回查"): every artifact produced per node across batches, oldest first,
 * with the quote and batch that produced it and the asset revision it was adopted as. Read-only;
 * each produced version stays addressable for as long as its lineage row exists.
 */
export async function listArtifactVersions(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
  filter: { nodeKey?: string; shotId?: string } = {},
): Promise<ArtifactVersionRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const params: unknown[] = [projectId];
  let where = 'WHERE l.project_id = ?';
  if (filter.nodeKey !== undefined) { where += ' AND l.node_key = ?'; params.push(filter.nodeKey); }
  if (filter.shotId !== undefined) { where += ' AND n.shot_id = ?'; params.push(filter.shotId); }
  const rows = await db.query<{
    node_key: string; shot_id: string | null; output_slot: string; batch_id: string; quote_id: string;
    id: string; file_id: string | null; unit_index: number | string; checksum: string; content_type: string; created_at: string | Date;
  }>(
    'SELECT l.node_key AS node_key, n.shot_id AS shot_id, l.output_slot AS output_slot, l.batch_id AS batch_id, ' +
      'b.quote_id AS quote_id, l.id AS id, l.file_id AS file_id, l.unit_index AS unit_index, l.checksum AS checksum, ' +
      'l.content_type AS content_type, l.created_at AS created_at ' +
      'FROM artifact_lineage l JOIN batch b ON b.id = l.batch_id ' +
      'JOIN batch_node n ON n.batch_id = l.batch_id AND n.node_key = l.node_key ' + where +
      ' ORDER BY l.created_at ASC, l.node_key ASC, l.unit_index ASC LIMIT 500',
    params,
  );
  const adopted = await db.query<{ id: string; attributes: unknown }>(
    'SELECT id, attributes FROM asset_revision WHERE project_id = ?', [projectId],
  );
  const adoptedByArtifact = new Map<string, string>();
  for (const row of adopted.rows) {
    const attrs = parseJsonObject(row.attributes);
    if (typeof attrs.artifactId === 'string') adoptedByArtifact.set(attrs.artifactId, row.id);
  }
  return rows.rows.map((row) => ({
    nodeKey: row.node_key, shotId: row.shot_id, outputSlot: row.output_slot, batchId: row.batch_id,
    quoteId: row.quote_id, artifactId: row.id, fileId: row.file_id, unitIndex: toNumber(row.unit_index), checksum: row.checksum,
    contentType: row.content_type, createdAt: iso(row.created_at), adoptedRevisionId: adoptedByArtifact.get(row.id) ?? null,
  }));
}

export interface CreateRepairPlanInput {
  projectId: string;
  /** Source of the change that triggered the repair: a new asset revision or one produced artifact. */
  sourceKind: 'asset_revision' | 'artifact';
  sourceId: string;
  /** The frozen quote the work is repaired from; it must already have a dispatched batch. */
  baseQuoteId?: string;
  /** Node keys the user ticked to redo. Every other node of the repair scope is reused as-is. */
  selectedNodeKeys: string[];
  reason?: string;
  ttlMinutes?: number;
  now?: Date;
}

interface BaseQuoteNodeRow {
  quote_id: string; node_key: string; ordinal: number | string; project_id: string;
  skill_package_id: string; skill_id: string; skill_release_id: string; skill_version: string;
  content_hash: string; output_slot: string; output_index: number | string; shot_id: string | null;
  reuse_key: string; scope: string; units: number | string; depends_on: unknown; permissions: unknown;
  limits: unknown; max_step_amount: number | string; prompt: string | null; prompt_hash: string | null;
}
interface BaseQuoteItemRow {
  id: string; node_key: string; shot_id: string | null; skill_id: string; operation: string; route: string;
  zone: string; route_classification_id: string | null; quantity: number | string; unit_amount: number | string;
  amount: number | string; skill_release_id: string | null; skill_version: string | null; output_slot: string | null;
  output_index: number | string | null; variant: string | null; rate_unit: string | null;
  minimum_charge: number | string | null; channel_id: string | null; region: string | null;
  model_id: string | null; model_version: string | null;
}
interface BaseQuoteInputRow {
  node_key: string; slot: string; source: string; from_key: string; output_index: number | string;
  license_state: string; asset_revision_id: string | null; content_hash: string | null;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Creates a partial repair plan (P3-13).
 *
 * The scope of a repair is derived on the server from frozen records only:
 * - sourceKind 'asset_revision': every shot node (board frame / video take) bound to that asset
 *   revision; a shared setup node is out of scope because the new revision already exists.
 * - sourceKind 'artifact': the node that produced the artifact plus its downstream nodes in the
 *   same batch.
 * The ticked node keys are the redo set; every other in-scope node is frozen as reuse with the
 * artifact it already produced. A repair quote containing only the redo nodes is created in the
 * same transaction, with each reused upstream output frozen as a direct reuse input
 * (quote_reuse_input), so confirming and dispatching the repair quote works through the normal
 * quote pipeline and re-runs only the ticked items. Nothing in the original batch or in any cut
 * revision is modified, so an existing cut can still be replayed.
 */
export async function createRepairPlan(db: Database, actor: Actor, input: CreateRepairPlanInput): Promise<RepairPlanRecord> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  if (input.sourceKind !== 'asset_revision' && input.sourceKind !== 'artifact') {
    throw new DomainError('VALIDATION_FAILED', 'sourceKind must be asset_revision or artifact');
  }
  if (typeof input.sourceId !== 'string' || input.sourceId.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'sourceId is required');
  }
  if (!Array.isArray(input.selectedNodeKeys)) throw new DomainError('VALIDATION_FAILED', 'selectedNodeKeys must be an array');
  const selected = [...new Set(input.selectedNodeKeys.filter((k): k is string => typeof k === 'string'))];
  if (selected.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'at least one node must be ticked for redo', { code: 'REPAIR_SELECTION_EMPTY' });
  }
  const reason = (input.reason ?? '').slice(0, 500);
  const ttl = Math.min(Math.max(Math.trunc(input.ttlMinutes ?? DEFAULT_REPAIR_TTL_MINUTES), 1), 1440);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  return db.transaction(async (tx) => {
    // ---- resolve the repair scope from frozen records ----
    let baseQuoteId = input.baseQuoteId ?? null;
    let baseBatchId: string | null = null;
    let assetId: string | null = null;
    let assetRevisionId: string | null = null;
    let artifactId: string | null = null;
    const scope = new Set<string>();

    if (input.sourceKind === 'asset_revision') {
      const rev = await tx.query<{ id: string; asset_id: string }>(
        'SELECT id, asset_id FROM asset_revision WHERE id = ? AND project_id = ?', [input.sourceId, input.projectId],
      );
      if (rev.rows[0] === undefined) throw new DomainError('NOT_FOUND', 'asset revision not found', { assetRevisionId: input.sourceId });
      assetRevisionId = rev.rows[0].id;
      assetId = rev.rows[0].asset_id;
      const boundShots = await tx.query<{ shot_id: string }>(
        'SELECT shot_id FROM shot_binding WHERE project_id = ? AND asset_revision_id = ?', [input.projectId, input.sourceId],
      );
      const shotIds = boundShots.rows.map((r) => r.shot_id);
      if (shotIds.length > 0) {
        const nodes = await tx.query<{ batch_id: string; node_key: string; output_slot: string; reuse_key: string | null }>(
          'SELECT n.batch_id AS batch_id, n.node_key AS node_key, n.output_slot AS output_slot, q.reuse_key AS reuse_key ' +
            'FROM batch_node n JOIN batch b ON b.id = n.batch_id JOIN quote_node q ON q.quote_id = b.quote_id AND q.node_key = n.node_key ' +
            'WHERE n.project_id = ? AND n.shot_id IN (' + shotIds.map(() => '?').join(', ') + ') ' +
            "AND n.output_slot IN ('boardFrame', 'videoTake') " +
            'ORDER BY b.created_at DESC, b.id DESC, n.node_key ASC',
          [input.projectId, ...shotIds],
        );
        for (const node of nodes.rows) {
          if (baseBatchId === null) baseBatchId = node.batch_id;
          if (node.batch_id === baseBatchId) scope.add(node.node_key);
        }
        // Shared setup nodes produced from any revision of this asset (the character sheet of the
        // old coat, the scene reference) are part of the repair scope too: the user decides
        // whether to redo them; if ticked, their prompt is rebuilt from the current bindings.
        if (baseBatchId !== null) {
          const allRevs = await tx.query<{ id: string }>('SELECT id FROM asset_revision WHERE project_id = ? AND asset_id = ?', [input.projectId, assetId]);
          const setup = await tx.query<{ node_key: string; reuse_key: string | null }>(
            'SELECT n.node_key AS node_key, q.reuse_key AS reuse_key FROM batch_node n ' +
              'JOIN batch b ON b.id = n.batch_id JOIN quote_node q ON q.quote_id = b.quote_id AND q.node_key = n.node_key ' +
              "WHERE n.batch_id = ? AND n.output_slot IN ('characterSheet', 'sceneRefs')",
            [baseBatchId],
          );
          const revIds = allRevs.rows.map((r) => r.id);
          for (const node of setup.rows) {
            const key = node.reuse_key ?? '';
            if (revIds.some((id) => key.includes(id))) scope.add(node.node_key);
          }
        }
      }
    } else {
      const art = await tx.query<{ id: string; batch_id: string; node_key: string }>(
        'SELECT id, batch_id, node_key FROM artifact_lineage WHERE id = ? AND project_id = ?', [input.sourceId, input.projectId],
      );
      if (art.rows[0] === undefined) throw new DomainError('NOT_FOUND', 'artifact not found', { artifactId: input.sourceId });
      artifactId = art.rows[0].id;
      baseBatchId = art.rows[0].batch_id;
      scope.add(art.rows[0].node_key);
      const edges = await tx.query<{ node_key: string; depends_on: string }>(
        'SELECT node_key, depends_on FROM batch_node_dependency WHERE batch_id = ?', [baseBatchId],
      );
      const children = new Map<string, string[]>();
      for (const edge of edges.rows) {
        const list = children.get(edge.depends_on) ?? [];
        list.push(edge.node_key);
        children.set(edge.depends_on, list);
      }
      const queue = [...(children.get(art.rows[0].node_key) ?? [])];
      while (queue.length > 0) {
        const key = queue.shift() as string;
        if (scope.has(key)) continue;
        scope.add(key);
        for (const next of children.get(key) ?? []) queue.push(next);
      }
    }
    if (baseBatchId === null) {
      throw new DomainError('CONFLICT', 'no dispatched batch covers this change', { code: 'REPAIR_BASE_MISSING', sourceId: input.sourceId });
    }
    const batchRow = await tx.query<{ quote_id: string }>('SELECT quote_id FROM batch WHERE id = ? AND project_id = ?', [baseBatchId, input.projectId]);
    const batchQuoteId = batchRow.rows[0]?.quote_id;
    if (batchQuoteId === undefined) throw new DomainError('NOT_FOUND', 'batch not found', { batchId: baseBatchId });
    if (baseQuoteId !== null && baseQuoteId !== batchQuoteId) {
      throw new DomainError('VALIDATION_FAILED', 'baseQuoteId does not match the batch that produced the change', {
        code: 'REPAIR_QUOTE_MISMATCH', baseQuoteId, batchQuoteId,
      });
    }
    baseQuoteId = batchQuoteId;
    for (const key of selected) {
      if (!scope.has(key)) {
        throw new DomainError('VALIDATION_FAILED', 'node ' + key + ' is not affected by this change', {
          code: 'REPAIR_NODE_NOT_AFFECTED', nodeKey: key, affected: [...scope].sort(),
        });
      }
    }
    // An asset locked to the revision being repaired cannot be reworked until it is unlocked.
    if (assetId !== null) {
      const lockRow = await tx.query<{ action: string; asset_revision_id: string }>(
        'SELECT action, asset_revision_id FROM asset_lock WHERE project_id = ? AND asset_id = ? ORDER BY sequence DESC LIMIT 1',
        [input.projectId, assetId],
      );
      if (lockRow.rows[0]?.action === 'lock' && lockRow.rows[0].asset_revision_id === assetRevisionId) {
        throw new DomainError('CONFLICT', 'asset is locked to the revision being repaired', {
          code: 'ASSET_LOCKED', assetId, lockedRevisionId: assetRevisionId,
        });
      }
    }

    const baseQuoteRows = await tx.query<{ id: string; currency: string; rate_version: string; policy_version: number | string; egress_policy: string | null; actor_user_id: string | null }>(
      'SELECT id, currency, rate_version, policy_version, egress_policy, actor_user_id FROM quote WHERE id = ? AND project_id = ?', [baseQuoteId, input.projectId],
    );
    const baseQuote = baseQuoteRows.rows[0];
    if (baseQuote === undefined) throw new DomainError('NOT_FOUND', 'base quote not found', { quoteId: baseQuoteId });

    const baseNodes = new Map<string, BaseQuoteNodeRow>();
    const nodeRows = await tx.query<BaseQuoteNodeRow>('SELECT * FROM quote_node WHERE quote_id = ?', [baseQuoteId]);
    for (const row of nodeRows.rows) baseNodes.set(row.node_key, row);
    const baseItems = new Map<string, BaseQuoteItemRow>();
    const itemRows = await tx.query<BaseQuoteItemRow>('SELECT * FROM quote_item WHERE quote_id = ?', [baseQuoteId]);
    for (const row of itemRows.rows) if (row.node_key !== null) baseItems.set(row.node_key, row);
    const baseInputs = await tx.query<BaseQuoteInputRow>('SELECT node_key, slot, source, from_key, output_index, license_state, asset_revision_id, content_hash FROM quote_input WHERE quote_id = ?', [baseQuoteId]);

    // Latest produced artifact per node of the base batch, keyed by node key (first unit).
    const artifacts = new Map<string, { id: string; checksum: string; mediaObjectId: string | null; fileId: string | null }>();
    const artifactRows = await tx.query<{ id: string; node_key: string; checksum: string; media_object_id: string | null; file_id: string | null }>(
      'SELECT id, node_key, checksum, media_object_id, file_id FROM artifact_lineage WHERE batch_id = ? ORDER BY created_at ASC, unit_index ASC', [baseBatchId],
    );
    for (const row of artifactRows.rows) {
      if (!artifacts.has(row.node_key)) artifacts.set(row.node_key, { id: row.id, checksum: row.checksum, mediaObjectId: row.media_object_id, fileId: row.file_id });
    }

    const orderedScope = [...scope].sort((a, b) => {
      const oa = toNumber(baseNodes.get(a)?.ordinal ?? 0);
      const ob = toNumber(baseNodes.get(b)?.ordinal ?? 0);
      return oa - ob || a.localeCompare(b);
    });
    const redoKeys = orderedScope.filter((key) => selected.includes(key));
    const reuseKeys = orderedScope.filter((key) => !selected.includes(key));

    // Total of the repair is exactly the redo items priced in the base quote.
    let totalAmount = 0;
    for (const key of redoKeys) {
      const item = baseItems.get(key);
      if (item === undefined) throw new DomainError('CONFLICT', 'a ticked node has no frozen price', { code: 'REPAIR_ITEM_MISSING', nodeKey: key });
      totalAmount += toNumber(item.amount);
    }
    const role = await getProjectRole(tx, input.projectId, actor.userId);
    if (role === null) throw new DomainError('FORBIDDEN', 'not a member of this project', { projectId: input.projectId });
    const policy = await getProjectPolicy(tx, input.projectId);
    const budget = await getBudgetSummary(tx, input.projectId);
    const permissionVersion = permissionVersionFor(policy.policyVersion, role);
    const expiresAt = new Date(now.getTime() + ttl * 60_000).toISOString();
    const quoteId = randomUUID();
    const reuseDigestInput: unknown[] = [];
    for (const key of redoKeys) {
      const item = baseItems.get(key) as BaseQuoteItemRow;
      reuseDigestInput.push([key, item.route, toNumber(item.quantity), toNumber(item.unit_amount), toNumber(item.amount)]);
    }
    const digest = sha256Hex(JSON.stringify({
      version: REPAIR_QUOTE_VERSION, projectId: input.projectId, baseQuoteId, sourceKind: input.sourceKind,
      sourceId: input.sourceId, redo: reuseDigestInput, reuse: reuseKeys.map((k) => artifacts.get(k)?.checksum ?? null),
    }));
    await tx.query(
      'INSERT INTO quote (id, project_id, status, currency, total_amount, reserve_ceiling, digest, rate_version, policy_version, ' +
        'expires_at, skill_plan_digest, skill_compile_version, actor_user_id, permission_version, egress_policy, ' +
        'budget_limit_at_quote, committed_at_quote, quoted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        quoteId, input.projectId, 'open', baseQuote.currency, totalAmount, totalAmount, digest, baseQuote.rate_version,
        policy.policyVersion, expiresAt, null, null, actor.userId, permissionVersion, policy.egressPolicy,
        budget.budgetLimit, budget.committed, nowIso,
      ],
    );

    // A ticked node is being redone against the current shot bindings, so its frozen prompt is
    // rebuilt by recompiling the base selection (never from client input). When the selection can
    // no longer be compiled the base prompt is kept and the node still carries its hash.
    const rebuiltPrompts = new Map<string, { prompt: string; promptHash: string; contentHash: string }>();
    try {
      const baseStored = await readFrozenQuoteRecord(tx, baseQuoteId);
      const selection = baseStored.selectionInputs;
      if (selection !== null) {
        const compiled = await compileSkillPlan(tx, actor, {
          projectId: input.projectId,
          packageIds: selection.packageIds,
          versions: selection.versions,
          ...(selection.shotIds === null ? {} : { shotIds: selection.shotIds }),
          externalInputs: selection.externalInputs,
          ...(Object.keys(selection.shotOverrides).length === 0 ? {} : { shotOverrides: selection.shotOverrides }),
          ...(selection.scriptRevisionId === null ? {} : { scriptRevisionId: selection.scriptRevisionId }),
          maxNodes: selection.maxNodes,
        });
        for (const compiledNode of compiled.nodes) {
          rebuiltPrompts.set(compiledNode.nodeKey, {
            prompt: compiledNode.prompt, promptHash: compiledNode.promptHash, contentHash: compiledNode.contentHash,
          });
        }
      }
    } catch {
      rebuiltPrompts.clear();
    }

    for (let i = 0; i < redoKeys.length; i += 1) {
      const key = redoKeys[i] as string;
      const node = baseNodes.get(key) as BaseQuoteNodeRow;
      const item = baseItems.get(key) as BaseQuoteItemRow;
      const rebuilt = rebuiltPrompts.get(key);
      const prompt = rebuilt?.prompt ?? node.prompt;
      const promptHashValue = rebuilt?.promptHash ?? node.prompt_hash;
      const contentHashValue = rebuilt?.contentHash ?? node.content_hash;
      // Dependencies are narrowed to the redo set: a reused upstream output is supplied as a
      // frozen reuse input instead of an in-batch node, so the repair batch is self-contained.
      const deps = parseStringArray(node.depends_on).filter((dep) => redoKeys.includes(dep));
      await tx.query(
        'INSERT INTO quote_node (quote_id, node_key, ordinal, project_id, skill_package_id, skill_id, skill_release_id, ' +
          'skill_version, content_hash, output_slot, output_index, shot_id, reuse_key, scope, units, depends_on, ' +
          'permissions, limits, max_step_amount, prompt, prompt_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          quoteId, key, i, input.projectId, node.skill_package_id, node.skill_id, node.skill_release_id,
          node.skill_version, contentHashValue, node.output_slot, toNumber(node.output_index), node.shot_id,
          node.reuse_key, node.scope, toNumber(node.units), JSON.stringify(deps), JSON.stringify(parseStringArray(node.permissions)),
          JSON.stringify(parseJsonObject(node.limits)), toNumber(node.max_step_amount), prompt, promptHashValue,
        ],
      );
      await tx.query(
        'INSERT INTO quote_item (id, quote_id, shot_id, skill_id, operation, route, zone, route_classification_id, ' +
          'quantity, unit_amount, amount, node_key, skill_release_id, skill_version, output_slot, output_index, variant, ' +
          'rate_unit, minimum_charge, channel_id, region, model_id, model_version) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          randomUUID(), quoteId, item.shot_id, item.skill_id, item.operation, item.route, item.zone,
          item.route_classification_id, toNumber(item.quantity), toNumber(item.unit_amount), toNumber(item.amount), key,
          item.skill_release_id, item.skill_version, item.output_slot,
          item.output_index === null ? null : toNumber(item.output_index), item.variant, item.rate_unit,
          item.minimum_charge === null ? null : toNumber(item.minimum_charge), item.channel_id, item.region,
          item.model_id, item.model_version,
        ],
      );
      // Inputs of a redo node: asset/project edges are copied frozen; a skill edge becomes a reuse
      // input pointing at the artifact the upstream node of the base batch already produced.
      const edges = baseInputs.rows.filter((edge) => edge.node_key === key);
      for (const edge of edges) {
        if (edge.source === 'skill') {
          const source = artifacts.get(edge.from_key);
          if (source === undefined) {
            throw new DomainError('CONFLICT', 'upstream node has no produced artifact to reuse', {
              code: 'REPAIR_SOURCE_ARTIFACT_MISSING', nodeKey: key, slot: edge.slot, fromKey: edge.from_key,
            });
          }
          await tx.query(
            'INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [quoteId, key, edge.slot, 'skill', edge.from_key, toNumber(edge.output_index), 'produced', source.checksum],
          );
          await tx.query(
            'INSERT INTO quote_reuse_input (quote_id, node_key, slot, artifact_id, checksum, media_object_id, file_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [quoteId, key, edge.slot, source.id, source.checksum, source.mediaObjectId, source.fileId],
          );
          continue;
        }
        await tx.query(
          'INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, asset_revision_id, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [quoteId, key, edge.slot, edge.source, edge.from_key, toNumber(edge.output_index), edge.license_state,
            edge.asset_revision_id, edge.content_hash],
        );
      }
    }

    // ---- freeze the plan and every affected node's decision (redo vs reuse) ----
    const planId = randomUUID();
    const reusedIds = reuseKeys.map((key) => artifacts.get(key)?.id).filter((id): id is string => typeof id === 'string');
    await tx.query(
      'INSERT INTO repair_plan (id, project_id, source_kind, source_id, asset_id, asset_revision_id, artifact_id, ' +
        'base_quote_id, base_batch_id, reason, selected_node_keys, reused_artifacts, total_amount, currency, ' +
        'created_by, created_at, repair_quote_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        planId, input.projectId, input.sourceKind, input.sourceId, assetId, assetRevisionId, artifactId,
        baseQuoteId, baseBatchId, reason, JSON.stringify(redoKeys), JSON.stringify(reusedIds), totalAmount,
        baseQuote.currency, actor.userId, nowIso, quoteId,
      ],
    );
    let ordinal = 0;
    for (const key of orderedScope) {
      const node = baseNodes.get(key);
      if (node === undefined) continue;
      const item = baseItems.get(key);
      const isRedo = redoKeys.includes(key);
      const source = artifacts.get(key);
      const rebuilt = rebuiltPrompts.get(key);
      const prompt = rebuilt?.prompt ?? node.prompt;
      const promptHashValue = rebuilt?.promptHash ?? node.prompt_hash;
      await tx.query(
        'INSERT INTO repair_node (plan_id, node_key, ordinal, action, skill_package_id, output_slot, output_index, ' +
          'shot_id, operation, model_id, prompt, prompt_hash, max_step_amount, source_artifact_id, source_checksum) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          planId, key, ordinal, isRedo ? 'redo' : 'reuse', node.skill_package_id, node.output_slot,
          toNumber(node.output_index), node.shot_id, item?.operation ?? null, item?.model_id ?? null,
          isRedo ? prompt : null, isRedo ? promptHashValue : null, toNumber(node.max_step_amount),
          isRedo ? null : (source?.id ?? null), isRedo ? null : (source?.checksum ?? null),
        ],
      );
      ordinal += 1;
    }
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'repair.plan_created', actorUserId: actor.userId,
      payload: { planId, repairQuoteId: quoteId, sourceKind: input.sourceKind, sourceId: input.sourceId, redo: redoKeys, reuse: reuseKeys, totalAmount },
      now,
    });
    return readRepairPlan(tx, planId);
  });
}
