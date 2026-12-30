import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';

/**
 * P3-11 artifact lineage: every skill output (text guide, image candidate, video take) points at
 * the job that produced it and the frozen input versions it was built from. Rows are append-only
 * and one job registers at most one artifact.
 */

export interface LineageInputRecord {
  slot: string;
  source: 'skill' | 'asset' | 'project';
  fromKey: string;
  outputIndex: number;
  licenseState: string;
  assetRevisionId: string | null;
  sourceContentHash: string | null;
  sourceSkillVersion: string | null;
  resolvedChecksum: string | null;
  resolvedRef: string | null;
}

export interface ArtifactLineageRecord {
  id: string;
  projectId: string;
  batchId: string;
  nodeKey: string;
  outputSlot: string;
  outputIndex: number;
  unitIndex: number;
  jobId: string;
  mediaObjectId: string | null;
  fileId: string | null;
  checksum: string;
  contentType: string;
  inputs: LineageInputRecord[];
  createdAt: string;
}

interface LineageRow {
  id: string; project_id: string; batch_id: string; node_key: string; output_slot: string;
  output_index: number | string; unit_index: number | string; job_id: string; media_object_id: string | null;
  file_id: string | null; checksum: string; content_type: string; inputs: unknown; created_at: string | Date;
}

function iso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function parseInputs(value: unknown): LineageInputRecord[] {
  const parsed = typeof value === 'string' ? (() => { try { return JSON.parse(value) as unknown; } catch { return []; } })() : value;
  return Array.isArray(parsed) ? (parsed as LineageInputRecord[]) : [];
}

function mapLineage(row: LineageRow): ArtifactLineageRecord {
  return {
    id: row.id, projectId: row.project_id, batchId: row.batch_id, nodeKey: row.node_key,
    outputSlot: row.output_slot, outputIndex: Number(row.output_index), unitIndex: Number(row.unit_index),
    jobId: row.job_id, mediaObjectId: row.media_object_id, fileId: row.file_id, checksum: row.checksum,
    contentType: row.content_type, inputs: parseInputs(row.inputs), createdAt: iso(row.created_at),
  };
}

export function sniffContentType(bytes: Uint8Array | null, fallback: string): string {
  if (bytes !== null && bytes.byteLength >= 12) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'video/mp4';
  }
  return fallback;
}

/** Resolves the frozen input versions of one node, including upstream skill results where known. */
export async function collectNodeInputSnapshots(
  tx: DbExecutor,
  input: { quoteId: string; nodeKey: string },
): Promise<LineageInputRecord[]> {
  const rows = await tx.query<{
    slot: string; source: string; from_key: string; output_index: number | string; license_state: string;
    asset_revision_id: string | null; content_hash: string | null;
  }>(
    'SELECT slot, source, from_key, output_index, license_state, asset_revision_id, content_hash FROM quote_input WHERE quote_id = ? AND node_key = ? ORDER BY slot ASC, from_key ASC',
    [input.quoteId, input.nodeKey],
  );
  const out: LineageInputRecord[] = [];
  for (const row of rows.rows) {
    let resolvedChecksum: string | null = null;
    let resolvedRef: string | null = null;
    let sourceSkillVersion: string | null = row.content_hash;
    if (row.source === 'skill') {
      const nodes = await tx.query<{ batch_id: string }>('SELECT b.id AS batch_id FROM batch b JOIN batch_node n ON n.batch_id = b.id WHERE b.quote_id = ? AND n.node_key = ? LIMIT 1', [input.quoteId, row.from_key]);
      const batchId = nodes.rows[0]?.batch_id ?? null;
      if (batchId !== null) {
        const upstream = await tx.query<{ result_ref: string | null; result_checksum: string | null; skill_version: string }>(
          'SELECT result_ref, result_checksum, skill_version FROM batch_node WHERE batch_id = ? AND node_key = ?',
          [batchId, row.from_key],
        );
        const up = upstream.rows[0];
        if (up !== undefined) {
          resolvedRef = up.result_ref;
          resolvedChecksum = up.result_checksum;
          sourceSkillVersion = up.skill_version;
        }
      }
      if (resolvedChecksum === null) {
        // P3-13 partial repair: this skill input is a frozen reuse input pointing at the artifact
        // the base batch produced, so the lineage row still records the exact version it read.
        const reused = await tx.query<{ checksum: string; storage_key: string | null }>(
          'SELECT r.checksum AS checksum, pf.storage_key AS storage_key FROM quote_reuse_input r ' +
            'LEFT JOIN project_file pf ON pf.id = r.file_id WHERE r.quote_id = ? AND r.node_key = ? AND r.slot = ?',
          [input.quoteId, input.nodeKey, row.slot],
        );
        const reuseRow = reused.rows[0];
        if (reuseRow !== undefined) {
          resolvedChecksum = reuseRow.checksum;
          if (typeof reuseRow.storage_key === 'string' && reuseRow.storage_key.length > 0) resolvedRef = 'private://' + reuseRow.storage_key;
        }
      }
    }
    out.push({
      slot: row.slot, source: row.source as LineageInputRecord['source'], fromKey: row.from_key,
      outputIndex: Number(row.output_index), licenseState: row.license_state,
      assetRevisionId: row.asset_revision_id, sourceContentHash: row.content_hash,
      sourceSkillVersion, resolvedChecksum, resolvedRef,
    });
  }
  return out;
}

export interface RegisterArtifactInput {
  projectId: string;
  batchId: string;
  nodeKey: string;
  outputSlot: string;
  outputIndex: number;
  unitIndex: number;
  quoteId: string;
  jobId: string;
  resultRef: string;
  resultChecksum: string;
  operation: string;
  mediaStore?: MediaStore;
  nowIso: string;
}

/**
 * Registers one succeeded skill job artifact: immutable project_file + media_object + lineage row.
 * Idempotent per job (artifact_lineage.job_id is unique).
 */
export async function registerSkillArtifact(db: Database, input: RegisterArtifactInput): Promise<ArtifactLineageRecord | null> {
  const existing = await db.query<LineageRow>('SELECT * FROM artifact_lineage WHERE job_id = ?', [input.jobId]);
  if (existing.rows[0]) return mapLineage(existing.rows[0]);
  if (!input.resultRef.startsWith('private://')) return null;
  const storageKey = input.resultRef.slice('private://'.length);
  let bytes: Uint8Array | null = null;
  if (input.mediaStore !== undefined) bytes = await input.mediaStore.get(storageKey).catch(() => null);
  const fallbackType = input.operation === 'derive.local' || input.operation === 'analyze.local'
    ? 'text/markdown'
    : input.operation.startsWith('video')
      ? 'video/mp4'
      : 'image/png';
  const contentType = sniffContentType(bytes, fallbackType);
  const kind = contentType.startsWith('image/') ? 'image' : contentType.startsWith('video/') ? 'video' : 'document';
  const ext = kind === 'image' ? (contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1] ?? 'png') : kind === 'video' ? 'mp4' : 'md';
  const byteSize = bytes === null ? 0 : bytes.byteLength;
  const fileId = randomUUID();
  const mediaObjectId = randomUUID();
  const lineageId = randomUUID();
  try {
    return await db.transaction(async (tx) => {
      const again = await tx.query<LineageRow>('SELECT * FROM artifact_lineage WHERE job_id = ?', [input.jobId]);
      if (again.rows[0]) return mapLineage(again.rows[0]);
      const inputs = await collectNodeInputSnapshots(tx, { quoteId: input.quoteId, nodeKey: input.nodeKey });
      await tx.query(
        'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [fileId, input.projectId, input.outputSlot + '-' + String(input.unitIndex) + '.' + ext, 'original', contentType, storageKey, byteSize, input.resultChecksum, null, input.nowIso],
      );
      await tx.query(
        'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [mediaObjectId, input.projectId, fileId, 'original', kind, contentType, byteSize, input.resultChecksum, null, input.nowIso],
      );
      await tx.query(
        'INSERT INTO artifact_lineage (id, project_id, batch_id, node_key, output_slot, output_index, unit_index, job_id, media_object_id, file_id, checksum, content_type, inputs, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [lineageId, input.projectId, input.batchId, input.nodeKey, input.outputSlot, input.outputIndex, input.unitIndex, input.jobId, mediaObjectId, fileId, input.resultChecksum, contentType, JSON.stringify(inputs), input.nowIso],
      );
      const row = await tx.query<LineageRow>('SELECT * FROM artifact_lineage WHERE id = ?', [lineageId]);
      return row.rows[0] ? mapLineage(row.rows[0]) : null;
    });
  } catch (error) {
    const again = await db.query<LineageRow>('SELECT * FROM artifact_lineage WHERE job_id = ?', [input.jobId]);
    if (again.rows[0]) return mapLineage(again.rows[0]);
    throw error;
  }
}

export async function listBatchLineage(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
  batchId: string,
): Promise<ArtifactLineageRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const batch = await db.query<{ id: string }>('SELECT id FROM batch WHERE id = ? AND project_id = ?', [batchId, projectId]);
  if (batch.rows.length === 0) throw new DomainError('NOT_FOUND', 'batch not found', { batchId });
  const rows = await db.query<LineageRow>(
    'SELECT * FROM artifact_lineage WHERE project_id = ? AND batch_id = ? ORDER BY node_key ASC, output_index ASC, unit_index ASC',
    [projectId, batchId],
  );
  return rows.rows.map(mapLineage);
}

export interface SkillCandidateRecord extends ArtifactLineageRecord {
  shotId: string | null;
  skillPackageId: string | null;
  skillVersion: string | null;
  isAssetSlot: boolean;
}

export async function listSkillCandidates(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
  options: { batchId?: string; slot?: string } = {},
): Promise<SkillCandidateRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const params: unknown[] = [projectId];
  let where = 'WHERE l.project_id = ?';
  if (options.batchId !== undefined) { where += ' AND l.batch_id = ?'; params.push(options.batchId); }
  if (options.slot !== undefined) { where += ' AND l.output_slot = ?'; params.push(options.slot); }
  const rows = await db.query<LineageRow & { shot_id: string | null; skill_package_id: string | null; skill_version: string | null }>(
    'SELECT l.*, n.shot_id AS shot_id, n.skill_package_id AS skill_package_id, n.skill_version AS skill_version ' +
      'FROM artifact_lineage l LEFT JOIN batch_node n ON n.batch_id = l.batch_id AND n.node_key = l.node_key ' + where +
      ' ORDER BY l.created_at DESC, l.id DESC LIMIT 200',
    params,
  );
  return rows.rows.map((row) => ({
    ...mapLineage(row),
    shotId: row.shot_id,
    skillPackageId: row.skill_package_id,
    skillVersion: row.skill_version,
    isAssetSlot: row.output_slot === 'characterSheet' || row.output_slot === 'sceneRefs',
  }));
}

export interface AdoptAssetCandidateInput {
  projectId: string;
  artifactId: string;
  assetId: string;
  role?: 'original' | 'reference' | 'proxy';
  label?: string;
  description?: string;
  now?: Date;
}

export interface AdoptedAssetCandidate {
  lineage: ArtifactLineageRecord;
  assetId: string;
  assetRevisionId: string;
  revisionNo: number;
  mediaObjectId: string;
  role: string;
}

/**
 * Adopts one produced set-up candidate (character sheet view or scene reference) as a new
 * immutable asset revision. The parent asset is never mutated; a new revision appends and links
 * the produced media object, so later shots can pick this exact version.
 */
export async function adoptAssetCandidate(
  db: Database,
  actor: Actor,
  input: AdoptAssetCandidateInput,
): Promise<AdoptedAssetCandidate> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const role = input.role ?? 'reference';
  if (!['original', 'reference', 'proxy'].includes(role)) throw new DomainError('VALIDATION_FAILED', 'role must be original, reference or proxy');
  return db.transaction(async (tx) => {
    const lineageRows = await tx.query<LineageRow>('SELECT * FROM artifact_lineage WHERE id = ? AND project_id = ?', [input.artifactId, input.projectId]);
    const row = lineageRows.rows[0];
    if (row === undefined) throw new DomainError('NOT_FOUND', 'artifact not found', { artifactId: input.artifactId });
    const lineage = mapLineage(row);
    if (lineage.mediaObjectId === null) throw new DomainError('CONFLICT', 'artifact has no stored media to adopt', { code: 'ARTIFACT_NOT_READY', artifactId: input.artifactId });
    const asset = await tx.query<{ id: string; kind: string }>('SELECT id, kind FROM asset WHERE id = ? AND project_id = ?', [input.assetId, input.projectId]);
    if (asset.rows[0] === undefined) throw new DomainError('NOT_FOUND', 'asset not found', { assetId: input.assetId });
    if (lineage.outputSlot === 'characterSheet' && asset.rows[0].kind !== 'character') {
      throw new DomainError('VALIDATION_FAILED', 'characterSheet candidates can only be adopted by a character asset', { code: 'CANDIDATE_KIND_MISMATCH', expectedKind: 'character', actualKind: asset.rows[0].kind });
    }
    if (lineage.outputSlot === 'sceneRefs' && asset.rows[0].kind !== 'scene') {
      throw new DomainError('VALIDATION_FAILED', 'sceneRefs candidates can only be adopted by a scene asset', { code: 'CANDIDATE_KIND_MISMATCH', expectedKind: 'scene', actualKind: asset.rows[0].kind });
    }
    const maxRow = await tx.query<{ m: number | string | null }>('SELECT MAX(revision_no) AS m FROM asset_revision WHERE asset_id = ?', [input.assetId]);
    const revisionNo = Number(maxRow.rows[0]?.m ?? 0) + 1;
    const revisionId = randomUUID();
    const unitLabel = lineage.unitIndex === 0 ? '正面' : lineage.unitIndex === 1 ? '侧面' : lineage.unitIndex === 2 ? '背面' : lineage.unitIndex === 3 ? '细节' : '视图' + String(lineage.unitIndex + 1);
    const label = input.label ?? ((lineage.outputSlot === 'characterSheet' ? '角色设定 · ' : '场景参考 · ') + (lineage.outputSlot === 'characterSheet' ? unitLabel : (lineage.unitIndex === 0 ? '全景' : '地标细节')) + ' #' + String(revisionNo));
    await tx.query(
      'INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [revisionId, input.assetId, input.projectId, revisionNo, label, input.description ?? '', JSON.stringify({ artifactId: lineage.id, checksum: lineage.checksum }), actor.userId, nowIso],
    );
    await tx.query('INSERT INTO asset_revision_media (asset_revision_id, media_object_id, role, sort_order) VALUES (?, ?, ?, 0)', [revisionId, lineage.mediaObjectId, role]);
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.candidate_adopted', actorUserId: actor.userId,
      payload: { artifactId: lineage.id, assetId: input.assetId, assetRevisionId: revisionId, revisionNo, role }, now,
    });
    return { lineage, assetId: input.assetId, assetRevisionId: revisionId, revisionNo, mediaObjectId: lineage.mediaObjectId, role };
  });
}

export interface ArtifactImpactShot {
  shotId: string;
  shotNo: number | null;
  nodeKeys: string[];
  inCut: boolean;
}

export interface ArtifactImpactRecord {
  artifactId: string;
  projectId: string;
  batchId: string | null;
  nodeKey: string | null;
  outputSlot: string | null;
  shotId: string | null;
  downstreamNodeKeys: string[];
  affectedShots: ArtifactImpactShot[];
  adoptedAsAssetRevisions: Array<{ assetRevisionId: string; assetId: string; revisionNo: number }>;
  reusable: boolean;
  /** True when a later change would invalidate the artifact because nothing downstream used it yet. */
  safeToReplace: boolean;
}

/**
 * P3-11 impact lookup: which downstream nodes and shots depend on one produced artifact, whether
 * those shots are already in a cut, and whether the artifact was adopted as a formal asset
 * revision. Read-only: it never creates a repair plan.
 */
export async function getArtifactImpact(
  db: DbExecutor,
  actor: Actor,
  input: { artifactId: string; projectId?: string },
): Promise<ArtifactImpactRecord> {
  const lineageRows = await db.query<LineageRow>('SELECT * FROM artifact_lineage WHERE id = ?', [input.artifactId]);
  let lineage = lineageRows.rows[0] ? mapLineage(lineageRows.rows[0]) : null;
  let projectId = lineage?.projectId ?? input.projectId ?? null;
  if (lineage === null) {
    const fileRows = await db.query<{ id: string; project_id: string }>('SELECT id, project_id FROM project_file WHERE id = ?', [input.artifactId]);
    const file = fileRows.rows[0];
    if (file === undefined) throw new DomainError('NOT_FOUND', 'artifact not found', { artifactId: input.artifactId });
    projectId = file.project_id;
    const byFile = await db.query<LineageRow>('SELECT * FROM artifact_lineage WHERE file_id = ? ORDER BY created_at DESC LIMIT 1', [file.id]);
    lineage = byFile.rows[0] ? mapLineage(byFile.rows[0]) : null;
  }
  if (projectId === null) throw new DomainError('NOT_FOUND', 'artifact not found', { artifactId: input.artifactId });
  if (input.projectId !== undefined && input.projectId !== projectId) {
    throw new DomainError('NOT_FOUND', 'artifact not found in this project', { artifactId: input.artifactId });
  }
  await requireProjectPermission(db, actor, projectId, 'read');
  const out: ArtifactImpactRecord = {
    artifactId: input.artifactId, projectId, batchId: lineage?.batchId ?? null, nodeKey: lineage?.nodeKey ?? null,
    outputSlot: lineage?.outputSlot ?? null, shotId: null, downstreamNodeKeys: [], affectedShots: [],
    adoptedAsAssetRevisions: [], reusable: lineage !== null && lineage.mediaObjectId !== null, safeToReplace: true,
  };
  if (lineage !== null) {
    const ownNode = await db.query<{ shot_id: string | null }>('SELECT shot_id FROM batch_node WHERE batch_id = ? AND node_key = ?', [lineage.batchId, lineage.nodeKey]);
    out.shotId = ownNode.rows[0]?.shot_id ?? null;
    const edges = await db.query<{ node_key: string; depends_on: string }>('SELECT node_key, depends_on FROM batch_node_dependency WHERE batch_id = ?', [lineage.batchId]);
    const childrenByParent = new Map<string, string[]>();
    for (const edge of edges.rows) {
      const list = childrenByParent.get(edge.depends_on) ?? [];
      list.push(edge.node_key);
      childrenByParent.set(edge.depends_on, list);
    }
    const seen = new Set<string>();
    const queue = [...(childrenByParent.get(lineage.nodeKey) ?? [])];
    while (queue.length > 0) {
      const key = queue.shift() as string;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const next of childrenByParent.get(key) ?? []) queue.push(next);
    }
    out.downstreamNodeKeys = [...seen].sort();
    const shotIds = new Set<string>();
    if (out.shotId !== null) shotIds.add(out.shotId);
    if (out.downstreamNodeKeys.length > 0) {
      const nodes = await db.query<{ node_key: string; shot_id: string | null }>('SELECT node_key, shot_id FROM batch_node WHERE batch_id = ?', [lineage.batchId]);
      for (const node of nodes.rows) {
        if (out.downstreamNodeKeys.includes(node.node_key) && node.shot_id !== null) shotIds.add(node.shot_id);
      }
    }
    const shots: ArtifactImpactShot[] = [];
    for (const shotId of [...shotIds].sort()) {
      const shotRow = await db.query<{ shot_no: number | string }>('SELECT shot_no FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId]);
      const cut = await db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM cut_clip WHERE project_id = ? AND shot_id = ?', [projectId, shotId]);
      const nodeKeys = [out.nodeKey as string, ...out.downstreamNodeKeys].filter((key) => key === out.nodeKey || out.downstreamNodeKeys.includes(key));
      shots.push({ shotId, shotNo: shotRow.rows[0] ? Number(shotRow.rows[0].shot_no) : null, nodeKeys, inCut: Number(cut.rows[0]?.n ?? 0) > 0 });
    }
    out.affectedShots = shots;
    out.safeToReplace = !shots.some((shot) => shot.inCut);
    const adopted = await db.query<{ id: string; asset_id: string; revision_no: number | string; attributes: unknown }>(
      'SELECT id, asset_id, revision_no, attributes FROM asset_revision WHERE project_id = ? ORDER BY created_at DESC LIMIT 500', [projectId],
    );
    for (const row of adopted.rows) {
      const attrs = typeof row.attributes === 'string' ? (() => { try { return JSON.parse(row.attributes) as unknown; } catch { return null; } })() : row.attributes;
      if (typeof attrs === 'object' && attrs !== null && (attrs as { artifactId?: unknown }).artifactId === lineage.id) {
        out.adoptedAsAssetRevisions.push({ assetRevisionId: row.id, assetId: row.asset_id, revisionNo: Number(row.revision_no) });
      }
    }
  }
  return out;
}

/**
 * Registers an immutable project_file + media_object for a succeeded non-batch media job (e.g.
 * direct video.generate channel job) so it can be placed on the cut timeline. Idempotent per job
 * (project_file.created_by is null and storage_key is unique per project via deterministic key).
 */
export async function registerDirectVideoArtifact(
  db: Database,
  input: { projectId: string; jobId: string; resultRef: string; resultChecksum: string; mediaStore?: MediaStore; nowIso: string },
): Promise<{ mediaObjectId: string; fileId: string } | null> {
  if (!input.resultRef.startsWith('private://')) return null;
  const storageKey = input.resultRef.slice('private://'.length);
  // Prefer exact file match by storage_key so two identical-content videos from different jobs stay distinct objects.
  const exact = await db.query<{ id: string; file_id: string }>(
    'SELECT mo.id AS id, mo.file_id AS file_id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.storage_key = ?',
    [input.projectId, storageKey],
  );
  if (exact.rows[0]) return { mediaObjectId: exact.rows[0].id, fileId: exact.rows[0].file_id };
  let bytes: Uint8Array | null = null;
  if (input.mediaStore !== undefined) bytes = await input.mediaStore.get(storageKey).catch(() => null);
  const contentType = sniffContentType(bytes, 'video/mp4');
  if (!contentType.startsWith('video/')) return null;
  const kind = contentType.startsWith('image/') ? 'image' : 'video';
  const fileId = randomUUID();
  const mediaObjectId = randomUUID();
  const byteSize = bytes === null ? 0 : bytes.byteLength;
  try {
    await db.transaction(async (tx) => {
      await tx.query(
        'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [fileId, input.projectId, 'take-' + input.jobId.slice(0, 8) + '.mp4', 'original', contentType, storageKey, byteSize, input.resultChecksum, null, input.nowIso],
      );
      await tx.query(
        'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [mediaObjectId, input.projectId, fileId, 'original', kind, contentType, byteSize, input.resultChecksum, null, input.nowIso],
      );
    });
  } catch (error) {
    const again = await db.query<{ id: string; file_id: string }>(
      'SELECT mo.id AS id, mo.file_id AS file_id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.storage_key = ?',
      [input.projectId, storageKey],
    );
    if (again.rows[0]) return { mediaObjectId: again.rows[0].id, fileId: again.rows[0].file_id };
    throw error;
  }
  return { mediaObjectId, fileId };
}
