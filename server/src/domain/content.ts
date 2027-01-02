import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectExists } from './projects.js';
import type { Actor } from './identity.js';

/**
 * P1-03 content model: episodes, scenes, immutable script revisions with paragraphs,
 * shots with stable ids / readable numbers and optimistic concurrency, immutable shot
 * revisions, source spans, the asset library with immutable revisions, and immutable
 * media objects.
 *
 * - Shot ids and shot numbers never change (database trigger); every edit carries
 *   expectedLockVersion and records a shot_revision snapshot. Stale edits return 409 with
 *   the fields someone else changed since the client's version.
 * - Script revisions, asset revisions, media objects and file bytes are append-only:
 *   UPDATE and replacement INSERT are rejected by triggers on both drivers.
 * - Renaming an asset never alters its revisions; deleting an asset is refused (409) while
 *   any shot still binds one of its revisions.
 * - Paragraphs and asset revisions can be reverse-looked-up to the shots that cite them.
 */

export const SHOT_STATUSES = ['planned', 'review', 'approved', 'archived'] as const;
export type ShotStatus = (typeof SHOT_STATUSES)[number];

export const ASSET_KINDS = ['character', 'costume', 'scene', 'prop'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const MEDIA_KINDS = ['original', 'proxy'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_TYPES = ['image', 'video', 'audio', 'document'] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

export const BINDING_ROLES = ['character', 'costume', 'scene', 'prop'] as const;
export type BindingRole = (typeof BINDING_ROLES)[number];

export const MEDIA_ROLES = ['original', 'reference', 'proxy'] as const;
export type MediaRole = (typeof MEDIA_ROLES)[number];

export const MAX_PARAGRAPHS_PER_REVISION = 500;
export const MAX_PARAGRAPH_LENGTH = 50000;

export interface EpisodeRecord {
  id: string;
  projectId: string;
  episodeNo: number;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface SceneRecord {
  id: string;
  projectId: string;
  episodeId: string;
  sceneNo: number;
  title: string;
  location: string;
  timeOfDay: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScriptParagraphRecord {
  paragraphId: string;
  ordinal: number;
  text: string;
  textHash: string;
}

export interface ScriptRevisionRecord {
  id: string;
  projectId: string;
  episodeId: string;
  revisionNo: number;
  parentRevisionId: string | null;
  title: string;
  summary: string;
  createdBy: string | null;
  createdAt: string;
  paragraphs: ScriptParagraphRecord[];
}

export interface SourceSpanInput {
  revisionId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
}

export interface SourceSpanRecord extends SourceSpanInput {
  excerpt: string;
}

export interface ShotBindingRecord {
  assetRevisionId: string;
  role: BindingRole;
  sortOrder: number;
  assetId: string;
  assetKind: AssetKind;
  assetName: string;
  revisionNo: number;
  label: string;
}

export interface ShotRecord {
  id: string;
  projectId: string;
  episodeId: string | null;
  sceneId: string | null;
  shotNo: number;
  title: string;
  description: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  status: ShotStatus;
  lockVersion: number;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
  sourceSpans: SourceSpanRecord[];
  bindings: ShotBindingRecord[];
}

export interface ShotRevisionRecord {
  id: string;
  shotId: string;
  projectId: string;
  revisionNo: number;
  snapshot: Record<string, unknown>;
  changedFields: string[];
  changeSummary: string;
  createdBy: string | null;
  createdAt: string;
}

export interface MediaObjectRecord {
  id: string;
  projectId: string;
  fileId: string;
  mediaKind: MediaKind;
  kind: MediaType;
  contentType: string;
  byteSize: number;
  checksum: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  frameRate: { num: number; den: number } | null;
  createdBy: string | null;
  createdAt: string;
  /** Populated by listMediaObjects from project_file for human-readable labels in pickers. */
  name?: string;
}

export interface MediaLinkInput {
  mediaObjectId: string;
  role?: MediaRole;
  sortOrder?: number;
}

export interface AssetRevisionMediaRecord {
  mediaObjectId: string;
  role: MediaRole;
  sortOrder: number;
  media: MediaObjectRecord | null;
}

export interface AssetRevisionRecord {
  id: string;
  assetId: string;
  projectId: string;
  revisionNo: number;
  label: string;
  description: string;
  attributes: Record<string, unknown>;
  createdBy: string | null;
  createdAt: string;
  media: AssetRevisionMediaRecord[];
}

export interface AssetRecord {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  description: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  revisions?: AssetRevisionRecord[];
}

export interface ShotReference {
  shotId: string;
  shotNo: number;
  title: string;
  role?: BindingRole;
  sortOrder?: number;
  startOffset?: number;
  endOffset?: number;
}

interface EpisodeRow { id: string; project_id: string; episode_no: number | string; title: string; created_at: string | Date; updated_at: string | Date; }
interface SceneRow { id: string; project_id: string; episode_id: string; scene_no: number | string; title: string; location: string; time_of_day: string; description: string; created_at: string | Date; updated_at: string | Date; }
interface ScriptRevisionRow { id: string; project_id: string; episode_id: string; revision_no: number | string; parent_revision_id: string | null; title: string; summary: string; created_by: string | null; created_at: string | Date; }
interface ParagraphRow { revision_id: string; paragraph_id: string; ordinal: number | string; text: string; text_hash: string; }
interface ShotRow {
  id: string; project_id: string; episode_id: string | null; scene_id: string | null; shot_no: number | string; title: string; description: string;
  shot_size: string | null; camera_move: string | null; duration_frames: number | string; status: string; lock_version: number | string;
  updated_by: string | null; created_at: string | Date; updated_at: string | Date;
}
interface ShotRevisionRow { id: string; shot_id: string; project_id: string; revision_no: number | string; snapshot: unknown; changed_fields: unknown; change_summary: string; created_by: string | null; created_at: string | Date; }
interface SpanRow { revision_id: string; paragraph_id: string; start_offset: number | string; end_offset: number | string; excerpt: string; }
interface BindingRow { asset_revision_id: string; role: string; sort_order: number | string; asset_id?: string; asset_kind?: string; asset_name?: string; revision_no?: number | string; label?: string; }
interface AssetRow { id: string; project_id: string; kind: string; name: string; description: string; created_by: string | null; created_at: string | Date; updated_at: string | Date; }
interface AssetRevisionRow { id: string; asset_id: string; project_id: string; revision_no: number | string; label: string; description: string; attributes: unknown; created_by: string | null; created_at: string | Date; }
interface MediaRow {
  id: string; project_id: string; file_id: string; media_kind: string; kind: string; content_type: string; byte_size: number | string; checksum: string;
  width: number | string | null; height: number | string | null; duration_ms: number | string | null; frame_rate_num: number | string | null;
  frame_rate_den: number | string | null; created_by: string | null; created_at: string | Date;
}
interface AssetMediaRow { asset_revision_id: string; media_object_id: string; role: string; sort_order: number | string; }
interface ProjectFileRow { id: string; project_id: string; media_kind: string; content_type: string; byte_size: number | string; checksum: string; }

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: string | Date): string;
function iso(value: string | Date | null | undefined): string | null;
function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> {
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

function parseStringArray(value: unknown): string[] {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be a positive integer');
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  return requirePositiveInt(value, field);
}

function stringField(value: unknown, field: string, opts: { required?: boolean; maxLength?: number; defaultValue?: string } = {}): string {
  if (value === undefined || value === null) {
    if (opts.required === true) throw new DomainError('VALIDATION_FAILED', field + ' is required');
    return opts.defaultValue ?? '';
  }
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string');
  const trimmed = value.trim();
  if (opts.required === true && trimmed.length === 0) throw new DomainError('VALIDATION_FAILED', field + ' is required');
  if (opts.maxLength !== undefined && trimmed.length > opts.maxLength) {
    throw new DomainError('VALIDATION_FAILED', field + ' is too long (max ' + opts.maxLength + ')');
  }
  return trimmed;
}

function parseShotStatus(value: unknown): ShotStatus {
  if (typeof value === 'string' && (SHOT_STATUSES as readonly string[]).includes(value)) return value as ShotStatus;
  throw new DomainError('VALIDATION_FAILED', 'status must be one of ' + SHOT_STATUSES.join(', '));
}

function parseAssetKind(value: unknown): AssetKind {
  if (typeof value === 'string' && (ASSET_KINDS as readonly string[]).includes(value)) return value as AssetKind;
  throw new DomainError('VALIDATION_FAILED', 'kind must be one of ' + ASSET_KINDS.join(', '));
}

function parseMediaKind(value: unknown): MediaKind {
  if (value === 'original' || value === 'proxy') return value;
  throw new DomainError('VALIDATION_FAILED', 'mediaKind must be original or proxy');
}

function parseMediaType(value: unknown): MediaType {
  if (typeof value === 'string' && (MEDIA_TYPES as readonly string[]).includes(value)) return value as MediaType;
  throw new DomainError('VALIDATION_FAILED', 'kind must be one of ' + MEDIA_TYPES.join(', '));
}

function parseBindingRole(value: unknown): BindingRole {
  if (typeof value === 'string' && (BINDING_ROLES as readonly string[]).includes(value)) return value as BindingRole;
  throw new DomainError('VALIDATION_FAILED', 'binding role must be one of ' + BINDING_ROLES.join(', '));
}

function parseMediaRole(value: unknown): MediaRole {
  if (value === undefined || value === null) return 'reference';
  if (typeof value === 'string' && (MEDIA_ROLES as readonly string[]).includes(value)) return value as MediaRole;
  throw new DomainError('VALIDATION_FAILED', 'media role must be one of ' + MEDIA_ROLES.join(', '));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function lockClause(db: Database): string {
  return db.kind === 'postgres' ? ' FOR UPDATE' : '';
}

function mapEpisode(row: EpisodeRow): EpisodeRecord {
  return { id: row.id, projectId: row.project_id, episodeNo: toNumber(row.episode_no), title: row.title, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
}

function mapScene(row: SceneRow): SceneRecord {
  return {
    id: row.id, projectId: row.project_id, episodeId: row.episode_id, sceneNo: toNumber(row.scene_no), title: row.title,
    location: row.location, timeOfDay: row.time_of_day, description: row.description, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}

function mapParagraph(row: ParagraphRow): ScriptParagraphRecord {
  return { paragraphId: row.paragraph_id, ordinal: toNumber(row.ordinal), text: row.text, textHash: row.text_hash };
}

function mapShotRevision(row: ShotRevisionRow): ShotRevisionRecord {
  return {
    id: row.id, shotId: row.shot_id, projectId: row.project_id, revisionNo: toNumber(row.revision_no),
    snapshot: parseJsonObject(row.snapshot), changedFields: parseStringArray(row.changed_fields),
    changeSummary: row.change_summary, createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

function mapAsset(row: AssetRow): AssetRecord {
  return {
    id: row.id, projectId: row.project_id, kind: row.kind as AssetKind, name: row.name, description: row.description,
    createdBy: row.created_by, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}

function mapMedia(row: MediaRow): MediaObjectRecord {
  const num = toNumberOrNull(row.frame_rate_num);
  const den = toNumberOrNull(row.frame_rate_den);
  return {
    id: row.id, projectId: row.project_id, fileId: row.file_id, mediaKind: row.media_kind as MediaKind, kind: row.kind as MediaType,
    contentType: row.content_type, byteSize: toNumber(row.byte_size), checksum: row.checksum, width: toNumberOrNull(row.width),
    height: toNumberOrNull(row.height), durationMs: toNumberOrNull(row.duration_ms), frameRate: num !== null && den !== null ? { num, den } : null,
    createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

// ---------- episodes & scenes ----------

export async function createEpisode(db: Database, input: { projectId: string; episodeNo?: number; title: string; now?: Date }): Promise<EpisodeRecord> {
  if (!nonEmpty(input.title)) throw new DomainError('VALIDATION_FAILED', 'title is required');
  const title = stringField(input.title, 'title', { required: true, maxLength: 200 });
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?' + lockClause(db), [input.projectId]);
    if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    let episodeNo: number;
    if (input.episodeNo !== undefined) {
      episodeNo = requirePositiveInt(input.episodeNo, 'episodeNo');
    } else {
      const max = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(episode_no), 0) AS n FROM episode WHERE project_id = ?', [input.projectId]);
      episodeNo = toNumber(max.rows[0]?.n ?? 0) + 1;
    }
    const existing = await tx.query<{ id: string }>('SELECT id FROM episode WHERE project_id = ? AND episode_no = ?', [input.projectId, episodeNo]);
    if (existing.rows[0]) throw new DomainError('CONFLICT', 'episode number already exists in this project', { projectId: input.projectId, episodeNo });
    const id = randomUUID();
    await tx.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
      id, input.projectId, episodeNo, title, nowIso, nowIso,
    ]);
    return mapEpisode((await tx.query<EpisodeRow>('SELECT * FROM episode WHERE id = ?', [id])).rows[0] as EpisodeRow);
  });
}

export async function listEpisodes(db: DbExecutor, projectId: string): Promise<EpisodeRecord[]> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<EpisodeRow>('SELECT * FROM episode WHERE project_id = ? ORDER BY episode_no ASC, id ASC', [projectId]);
  return rows.rows.map(mapEpisode);
}

export async function getEpisode(db: DbExecutor, projectId: string, episodeId: string): Promise<EpisodeRecord> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<EpisodeRow>('SELECT * FROM episode WHERE id = ? AND project_id = ?', [episodeId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'episode not found', { episodeId });
  return mapEpisode(row);
}

export async function createScene(
  db: Database,
  input: { projectId: string; episodeId: string; sceneNo?: number; title: string; location?: string; timeOfDay?: string; description?: string; now?: Date },
): Promise<SceneRecord> {
  if (!nonEmpty(input.title)) throw new DomainError('VALIDATION_FAILED', 'title is required');
  const title = stringField(input.title, 'title', { required: true, maxLength: 200 });
  const location = stringField(input.location, 'location', { maxLength: 200 });
  const timeOfDay = stringField(input.timeOfDay, 'timeOfDay', { maxLength: 100 });
  const description = stringField(input.description, 'description', { maxLength: 5000 });
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const episode = await tx.query<{ id: string }>('SELECT id FROM episode WHERE id = ? AND project_id = ?' + lockClause(db), [input.episodeId, input.projectId]);
    if (!episode.rows[0]) throw new DomainError('NOT_FOUND', 'episode not found', { episodeId: input.episodeId });
    let sceneNo: number;
    if (input.sceneNo !== undefined) {
      sceneNo = requirePositiveInt(input.sceneNo, 'sceneNo');
    } else {
      const max = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(scene_no), 0) AS n FROM scene WHERE episode_id = ?', [input.episodeId]);
      sceneNo = toNumber(max.rows[0]?.n ?? 0) + 1;
    }
    const existing = await tx.query<{ id: string }>('SELECT id FROM scene WHERE episode_id = ? AND scene_no = ?', [input.episodeId, sceneNo]);
    if (existing.rows[0]) throw new DomainError('CONFLICT', 'scene number already exists in this episode', { episodeId: input.episodeId, sceneNo });
    const id = randomUUID();
    await tx.query(
      'INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, input.episodeId, sceneNo, title, location, timeOfDay, description, nowIso, nowIso],
    );
    return mapScene((await tx.query<SceneRow>('SELECT * FROM scene WHERE id = ?', [id])).rows[0] as SceneRow);
  });
}

export async function listScenes(db: DbExecutor, projectId: string, episodeId?: string): Promise<SceneRecord[]> {
  await requireProjectExists(db, projectId);
  const rows = episodeId
    ? await db.query<SceneRow>('SELECT * FROM scene WHERE project_id = ? AND episode_id = ? ORDER BY scene_no ASC, id ASC', [projectId, episodeId])
    : await db.query<SceneRow>('SELECT * FROM scene WHERE project_id = ? ORDER BY scene_no ASC, id ASC', [projectId]);
  return rows.rows.map(mapScene);
}

export async function getScene(db: DbExecutor, projectId: string, sceneId: string): Promise<SceneRecord> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<SceneRow>('SELECT * FROM scene WHERE id = ? AND project_id = ?', [sceneId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'scene not found', { sceneId });
  return mapScene(row);
}

// ---------- script revisions & paragraphs ----------

async function readRevision(tx: DbExecutor, revisionId: string): Promise<ScriptRevisionRecord | null> {
  const rev = await tx.query<ScriptRevisionRow>('SELECT * FROM script_revision WHERE id = ?', [revisionId]);
  const row = rev.rows[0];
  if (!row) return null;
  const paragraphs = await tx.query<ParagraphRow>('SELECT * FROM script_paragraph WHERE revision_id = ? ORDER BY ordinal ASC', [revisionId]);
  return {
    id: row.id, projectId: row.project_id, episodeId: row.episode_id, revisionNo: toNumber(row.revision_no),
    parentRevisionId: row.parent_revision_id, title: row.title, summary: row.summary, createdBy: row.created_by,
    createdAt: iso(row.created_at), paragraphs: paragraphs.rows.map(mapParagraph),
  };
}

export async function createScriptRevision(
  db: Database,
  actor: Actor,
  input: {
    projectId: string;
    episodeId: string;
    parentRevisionId?: string | null;
    title?: string;
    summary?: string;
    paragraphs: Array<{ paragraphId?: string; text: string }>;
    now?: Date;
  },
): Promise<ScriptRevisionRecord> {
  if (!Array.isArray(input.paragraphs) || input.paragraphs.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'paragraphs must contain at least one paragraph');
  }
  if (input.paragraphs.length > MAX_PARAGRAPHS_PER_REVISION) {
    throw new DomainError('VALIDATION_FAILED', 'too many paragraphs (max ' + MAX_PARAGRAPHS_PER_REVISION + ')');
  }
  const seen = new Set<string>();
  const prepared = input.paragraphs.map((p, ordinal) => {
    if (typeof p !== 'object' || p === null || typeof p.text !== 'string' || p.text.trim().length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'paragraph ' + ordinal + ' text is required');
    }
    if (p.text.length > MAX_PARAGRAPH_LENGTH) {
      throw new DomainError('VALIDATION_FAILED', 'paragraph ' + ordinal + ' exceeds max length ' + MAX_PARAGRAPH_LENGTH);
    }
    const paragraphId = p.paragraphId === undefined ? randomUUID() : stringField(p.paragraphId, 'paragraphId', { required: true, maxLength: 100 });
    if (seen.has(paragraphId)) throw new DomainError('VALIDATION_FAILED', 'duplicate paragraphId ' + paragraphId);
    seen.add(paragraphId);
    return { paragraphId, ordinal, text: p.text, textHash: sha256Hex(p.text) };
  });
  const title = stringField(input.title, 'title', { maxLength: 200 });
  const summary = stringField(input.summary, 'summary', { maxLength: 5000 });
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const episode = await tx.query<{ id: string }>('SELECT id FROM episode WHERE id = ? AND project_id = ?' + lockClause(db), [input.episodeId, input.projectId]);
    if (!episode.rows[0]) throw new DomainError('NOT_FOUND', 'episode not found', { episodeId: input.episodeId });
    if (input.parentRevisionId !== undefined && input.parentRevisionId !== null) {
      const parent = await tx.query<{ id: string; episode_id: string; project_id: string }>('SELECT id, episode_id, project_id FROM script_revision WHERE id = ?', [input.parentRevisionId]);
      const parentRow = parent.rows[0];
      if (!parentRow || parentRow.project_id !== input.projectId || parentRow.episode_id !== input.episodeId) {
        throw new DomainError('NOT_FOUND', 'parent script revision not found in this episode', { parentRevisionId: input.parentRevisionId });
      }
    }
    const max = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(revision_no), 0) AS n FROM script_revision WHERE episode_id = ?', [input.episodeId]);
    const revisionNo = toNumber(max.rows[0]?.n ?? 0) + 1;
    const id = randomUUID();
    await tx.query(
      'INSERT INTO script_revision (id, project_id, episode_id, revision_no, parent_revision_id, title, summary, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, input.episodeId, revisionNo, input.parentRevisionId ?? null, title, summary, actor.userId, nowIso],
    );
    for (const p of prepared) {
      await tx.query('INSERT INTO script_paragraph (revision_id, paragraph_id, ordinal, text, text_hash) VALUES (?, ?, ?, ?, ?)', [id, p.paragraphId, p.ordinal, p.text, p.textHash]);
    }
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'script.revision_created', actorUserId: actor.userId,
      payload: { revisionId: id, episodeId: input.episodeId, revisionNo, paragraphCount: prepared.length }, now: new Date(nowIso),
    });
    return (await readRevision(tx, id)) as ScriptRevisionRecord;
  });
}

export async function getScriptRevision(db: DbExecutor, projectId: string, revisionId: string): Promise<ScriptRevisionRecord> {
  await requireProjectExists(db, projectId);
  const rev = await db.query<ScriptRevisionRow>('SELECT * FROM script_revision WHERE id = ? AND project_id = ?', [revisionId, projectId]);
  if (!rev.rows[0]) throw new DomainError('NOT_FOUND', 'script revision not found', { revisionId });
  return (await readRevision(db, revisionId)) as ScriptRevisionRecord;
}

export async function listScriptRevisions(db: DbExecutor, projectId: string, episodeId?: string): Promise<ScriptRevisionRecord[]> {
  await requireProjectExists(db, projectId);
  const revs = episodeId
    ? await db.query<ScriptRevisionRow>('SELECT * FROM script_revision WHERE project_id = ? AND episode_id = ? ORDER BY revision_no ASC', [projectId, episodeId])
    : await db.query<ScriptRevisionRow>('SELECT * FROM script_revision WHERE project_id = ? ORDER BY episode_id ASC, revision_no ASC', [projectId]);
  const out: ScriptRevisionRecord[] = [];
  for (const row of revs.rows) out.push((await readRevision(db, row.id)) as ScriptRevisionRecord);
  return out;
}

/** Reverse lookup: which shots cite a paragraph of a given script revision. */
export async function listParagraphUsages(
  db: DbExecutor,
  projectId: string,
  revisionId: string,
  paragraphId: string,
): Promise<{ revisionId: string; paragraphId: string; text: string; shots: ShotReference[] }> {
  await requireProjectExists(db, projectId);
  const paragraph = await db.query<ParagraphRow & { project_id: string }>(
    'SELECT p.*, r.project_id AS project_id FROM script_paragraph p JOIN script_revision r ON r.id = p.revision_id ' +
      'WHERE p.revision_id = ? AND p.paragraph_id = ? AND r.project_id = ?',
    [revisionId, paragraphId, projectId],
  );
  const row = paragraph.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'paragraph not found', { revisionId, paragraphId });
  const spans = await db.query<{ shot_id: string; shot_no: number | string; title: string; start_offset: number | string; end_offset: number | string }>(
    'SELECT s.id AS shot_id, s.shot_no, s.title, sp.start_offset, sp.end_offset FROM shot_source_span sp JOIN shot s ON s.id = sp.shot_id ' +
      'WHERE sp.project_id = ? AND sp.revision_id = ? AND sp.paragraph_id = ? ORDER BY s.shot_no ASC, s.id ASC',
    [projectId, revisionId, paragraphId],
  );
  return {
    revisionId,
    paragraphId,
    text: row.text,
    shots: spans.rows.map((s) => ({
      shotId: s.shot_id, shotNo: toNumber(s.shot_no), title: s.title, startOffset: toNumber(s.start_offset), endOffset: toNumber(s.end_offset),
    })),
  };
}
// ---------- media objects ----------

export async function createMediaObject(
  db: Database,
  actor: Actor,
  input: {
    projectId: string;
    fileId: string;
    kind: MediaType;
    mediaKind?: MediaKind;
    width?: number | null;
    height?: number | null;
    durationMs?: number | null;
    frameRate?: { num: number; den: number } | null;
    now?: Date;
  },
): Promise<MediaObjectRecord> {
  const kind = parseMediaType(input.kind);
  const width = optionalPositiveInt(input.width, 'width');
  const height = optionalPositiveInt(input.height, 'height');
  if (input.durationMs !== undefined && input.durationMs !== null) {
    if (typeof input.durationMs !== 'number' || !Number.isSafeInteger(input.durationMs) || input.durationMs < 0) {
      throw new DomainError('VALIDATION_FAILED', 'durationMs must be a non-negative integer');
    }
  }
  const durationMs = input.durationMs ?? null;
  let frameRateNum: number | null = null;
  let frameRateDen: number | null = null;
  if (input.frameRate !== undefined && input.frameRate !== null) {
    frameRateNum = requirePositiveInt(input.frameRate.num, 'frameRate.num');
    frameRateDen = requirePositiveInt(input.frameRate.den, 'frameRate.den');
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const files = await tx.query<ProjectFileRow>('SELECT id, project_id, media_kind, content_type, byte_size, checksum FROM project_file WHERE id = ? AND project_id = ?', [
      input.fileId, input.projectId,
    ]);
    const file = files.rows[0];
    if (!file) throw new DomainError('NOT_FOUND', 'file not found', { fileId: input.fileId });
    const mediaKind = input.mediaKind === undefined ? (file.media_kind as MediaKind) : parseMediaKind(input.mediaKind);
    if (mediaKind !== file.media_kind) {
      throw new DomainError('VALIDATION_FAILED', 'mediaKind must match the stored file media kind (' + file.media_kind + ')');
    }
    const lowerType = file.content_type.toLowerCase();
    const prefixOk =
      (kind === 'image' && lowerType.startsWith('image/')) ||
      (kind === 'video' && lowerType.startsWith('video/')) ||
      (kind === 'audio' && lowerType.startsWith('audio/')) ||
      kind === 'document';
    if (!prefixOk) {
      throw new DomainError('VALIDATION_FAILED', 'contentType ' + file.content_type + ' does not match media kind ' + kind);
    }
    const existing = await tx.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ?', [file.id]);
    if (existing.rows[0]) throw new DomainError('CONFLICT', 'a media object already exists for this file', { fileId: file.id, mediaObjectId: existing.rows[0].id });
    const id = randomUUID();
    await tx.query(
      'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, width, height, duration_ms, frame_rate_num, frame_rate_den, created_by, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, file.id, mediaKind, kind, file.content_type, toNumber(file.byte_size), file.checksum, width, height, durationMs, frameRateNum, frameRateDen, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'media.created', actorUserId: actor.userId,
      payload: { mediaObjectId: id, fileId: file.id, kind, mediaKind, checksum: file.checksum }, now: new Date(nowIso),
    });
    return mapMedia((await tx.query<MediaRow>('SELECT * FROM media_object WHERE id = ?', [id])).rows[0] as MediaRow);
  });
}

export async function getMediaObject(db: DbExecutor, projectId: string, mediaObjectId: string): Promise<MediaObjectRecord> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<MediaRow>('SELECT * FROM media_object WHERE id = ? AND project_id = ?', [mediaObjectId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'media object not found', { mediaObjectId });
  return mapMedia(row);
}

export async function listMediaObjects(db: DbExecutor, projectId: string): Promise<MediaObjectRecord[]> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<MediaRow & { file_name: string }>(
    'SELECT mo.*, pf.name AS file_name FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? ORDER BY mo.created_at ASC, mo.id ASC',
    [projectId],
  );
  return rows.rows.map((row) => ({ ...mapMedia(row), name: row.file_name }));
}

// ---------- assets & revisions ----------

async function readMediaLinks(tx: DbExecutor, revisionId: string): Promise<AssetRevisionMediaRecord[]> {
  const links = await tx.query<AssetMediaRow>('SELECT * FROM asset_revision_media WHERE asset_revision_id = ? ORDER BY role ASC, sort_order ASC, media_object_id ASC', [revisionId]);
  const out: AssetRevisionMediaRecord[] = [];
  for (const link of links.rows) {
    const media = await tx.query<MediaRow>('SELECT * FROM media_object WHERE id = ?', [link.media_object_id]);
    out.push({
      mediaObjectId: link.media_object_id,
      role: link.role as MediaRole,
      sortOrder: toNumber(link.sort_order),
      media: media.rows[0] ? mapMedia(media.rows[0]) : null,
    });
  }
  return out;
}

async function readAssetRevision(tx: DbExecutor, revisionId: string): Promise<AssetRevisionRecord | null> {
  const rev = await tx.query<AssetRevisionRow>('SELECT * FROM asset_revision WHERE id = ?', [revisionId]);
  const row = rev.rows[0];
  if (!row) return null;
  return {
    id: row.id, assetId: row.asset_id, projectId: row.project_id, revisionNo: toNumber(row.revision_no), label: row.label,
    description: row.description, attributes: parseJsonObject(row.attributes), createdBy: row.created_by, createdAt: iso(row.created_at),
    media: await readMediaLinks(tx, revisionId),
  };
}

async function insertMediaLinks(tx: DbExecutor, projectId: string, revisionId: string, links: MediaLinkInput[] | undefined): Promise<void> {
  if (links === undefined) return;
  if (!Array.isArray(links)) throw new DomainError('VALIDATION_FAILED', 'media must be an array');
  const seen = new Set<string>();
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (typeof link !== 'object' || link === null || typeof link.mediaObjectId !== 'string' || link.mediaObjectId.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'media[' + i + '].mediaObjectId is required');
    }
    const role = parseMediaRole(link.role);
    const sortOrder = link.sortOrder === undefined ? i : link.sortOrder;
    if (!Number.isSafeInteger(sortOrder) || sortOrder < 0) throw new DomainError('VALIDATION_FAILED', 'media[' + i + '].sortOrder must be a non-negative integer');
    const key = link.mediaObjectId + '|' + role;
    if (seen.has(key)) throw new DomainError('VALIDATION_FAILED', 'duplicate media link ' + link.mediaObjectId + ' / ' + role);
    seen.add(key);
    const media = await tx.query<{ id: string }>('SELECT id FROM media_object WHERE id = ? AND project_id = ?', [link.mediaObjectId, projectId]);
    if (!media.rows[0]) throw new DomainError('NOT_FOUND', 'media object not found', { mediaObjectId: link.mediaObjectId });
    await tx.query('INSERT INTO asset_revision_media (asset_revision_id, media_object_id, role, sort_order) VALUES (?, ?, ?, ?)', [revisionId, link.mediaObjectId, role, sortOrder]);
  }
}

async function readAsset(tx: DbExecutor, assetId: string): Promise<AssetRecord | null> {
  const rows = await tx.query<AssetRow>('SELECT * FROM asset WHERE id = ?', [assetId]);
  const row = rows.rows[0];
  if (!row) return null;
  const revs = await tx.query<AssetRevisionRow>('SELECT * FROM asset_revision WHERE asset_id = ? ORDER BY revision_no ASC', [assetId]);
  const revisions: AssetRevisionRecord[] = [];
  for (const rev of revs.rows) revisions.push((await readAssetRevision(tx, rev.id)) as AssetRevisionRecord);
  return { ...mapAsset(row), revisions };
}

export async function createAsset(
  db: Database,
  actor: Actor,
  input: {
    projectId: string;
    kind: AssetKind;
    name: string;
    description?: string;
    revision?: { label?: string; description?: string; attributes?: Record<string, unknown>; media?: MediaLinkInput[] };
    now?: Date;
  },
): Promise<AssetRecord> {
  const kind = parseAssetKind(input.kind);
  const name = stringField(input.name, 'name', { required: true, maxLength: 200 });
  const description = stringField(input.description, 'description', { maxLength: 5000 });
  const label = input.revision?.label === undefined ? '初始版本' : stringField(input.revision.label, 'revision.label', { required: true, maxLength: 100 });
  const revDescription = stringField(input.revision?.description, 'revision.description', { maxLength: 5000 });
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireProjectExists(tx, input.projectId);
    const id = randomUUID();
    await tx.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      id, input.projectId, kind, name, description, actor.userId, nowIso, nowIso,
    ]);
    const revisionId = randomUUID();
    await tx.query(
      'INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
      [revisionId, id, input.projectId, label, revDescription, JSON.stringify(input.revision?.attributes ?? {}), actor.userId, nowIso],
    );
    await insertMediaLinks(tx, input.projectId, revisionId, input.revision?.media);
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.created', actorUserId: actor.userId,
      payload: { assetId: id, kind, name, revisionId, revisionNo: 1 }, now: new Date(nowIso),
    });
    return (await readAsset(tx, id)) as AssetRecord;
  });
}

export async function listAssets(db: DbExecutor, projectId: string, filter: { kind?: AssetKind } = {}): Promise<AssetRecord[]> {
  await requireProjectExists(db, projectId);
  if (filter.kind !== undefined) parseAssetKind(filter.kind);
  const rows = filter.kind
    ? await db.query<AssetRow>('SELECT * FROM asset WHERE project_id = ? AND kind = ? ORDER BY created_at ASC, id ASC', [projectId, filter.kind])
    : await db.query<AssetRow>('SELECT * FROM asset WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  const out: AssetRecord[] = [];
  for (const row of rows.rows) out.push((await readAsset(db, row.id)) as AssetRecord);
  return out;
}

export async function getAsset(db: DbExecutor, projectId: string, assetId: string): Promise<AssetRecord> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<AssetRow>('SELECT * FROM asset WHERE id = ? AND project_id = ?', [assetId, projectId]);
  if (!rows.rows[0]) throw new DomainError('NOT_FOUND', 'asset not found', { assetId });
  return (await readAsset(db, assetId)) as AssetRecord;
}

/** Renames the asset library entry only; existing revisions stay untouched. */
export async function updateAsset(
  db: Database,
  actor: Actor,
  input: { projectId: string; assetId: string; name?: string; description?: string; now?: Date },
): Promise<AssetRecord> {
  if (input.name === undefined && input.description === undefined) {
    throw new DomainError('VALIDATION_FAILED', 'name or description is required');
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const rows = await tx.query<AssetRow>('SELECT * FROM asset WHERE id = ? AND project_id = ?', [input.assetId, input.projectId]);
    const row = rows.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'asset not found', { assetId: input.assetId });
    const name = input.name === undefined ? row.name : stringField(input.name, 'name', { required: true, maxLength: 200 });
    const description = input.description === undefined ? row.description : stringField(input.description, 'description', { maxLength: 5000 });
    await tx.query('UPDATE asset SET name = ?, description = ?, updated_at = ? WHERE id = ?', [name, description, nowIso, input.assetId]);
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.updated', actorUserId: actor.userId,
      payload: { assetId: input.assetId, name, renamed: name !== row.name }, now: new Date(nowIso),
    });
    return (await readAsset(tx, input.assetId)) as AssetRecord;
  });
}

export async function createAssetRevision(
  db: Database,
  actor: Actor,
  input: {
    projectId: string;
    assetId: string;
    label: string;
    description?: string;
    attributes?: Record<string, unknown>;
    media?: MediaLinkInput[];
    now?: Date;
  },
): Promise<AssetRevisionRecord> {
  const label = stringField(input.label, 'label', { required: true, maxLength: 100 });
  const description = stringField(input.description, 'description', { maxLength: 5000 });
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const asset = await tx.query<AssetRow>('SELECT * FROM asset WHERE id = ? AND project_id = ?' + lockClause(db), [input.assetId, input.projectId]);
    if (!asset.rows[0]) throw new DomainError('NOT_FOUND', 'asset not found', { assetId: input.assetId });
    const max = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(revision_no), 0) AS n FROM asset_revision WHERE asset_id = ?', [input.assetId]);
    const revisionNo = toNumber(max.rows[0]?.n ?? 0) + 1;
    const id = randomUUID();
    await tx.query(
      'INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.assetId, input.projectId, revisionNo, label, description, JSON.stringify(input.attributes ?? {}), actor.userId, nowIso],
    );
    await insertMediaLinks(tx, input.projectId, id, input.media);
    await tx.query('UPDATE asset SET updated_at = ? WHERE id = ?', [nowIso, input.assetId]);
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.revision_created', actorUserId: actor.userId,
      payload: { assetId: input.assetId, revisionId: id, revisionNo, label }, now: new Date(nowIso),
    });
    return (await readAssetRevision(tx, id)) as AssetRevisionRecord;
  });
}

export async function listAssetRevisions(db: DbExecutor, projectId: string, assetId: string): Promise<AssetRevisionRecord[]> {
  await requireProjectExists(db, projectId);
  const asset = await db.query<{ id: string }>('SELECT id FROM asset WHERE id = ? AND project_id = ?', [assetId, projectId]);
  if (!asset.rows[0]) throw new DomainError('NOT_FOUND', 'asset not found', { assetId });
  const revs = await db.query<AssetRevisionRow>('SELECT * FROM asset_revision WHERE asset_id = ? AND project_id = ? ORDER BY revision_no ASC', [assetId, projectId]);
  const out: AssetRevisionRecord[] = [];
  for (const rev of revs.rows) out.push((await readAssetRevision(db, rev.id)) as AssetRevisionRecord);
  return out;
}

/** Which shots bind this exact asset revision (reverse lookup from a final asset revision). */
export async function listShotsUsingAssetRevision(db: DbExecutor, projectId: string, assetRevisionId: string): Promise<ShotReference[]> {
  const rows = await db.query<{ shot_id: string; shot_no: number | string; title: string; role: string; sort_order: number | string }>(
    'SELECT b.shot_id, s.shot_no, s.title, b.role, b.sort_order FROM shot_binding b JOIN shot s ON s.id = b.shot_id ' +
      'WHERE b.project_id = ? AND b.asset_revision_id = ? ORDER BY s.shot_no ASC, b.role ASC, b.sort_order ASC',
    [projectId, assetRevisionId],
  );
  return rows.rows.map((r) => ({ shotId: r.shot_id, shotNo: toNumber(r.shot_no), title: r.title, role: r.role as BindingRole, sortOrder: toNumber(r.sort_order) }));
}

export async function getAssetRevision(
  db: DbExecutor,
  projectId: string,
  revisionId: string,
): Promise<AssetRevisionRecord & { referencedByShots: ShotReference[] }> {
  await requireProjectExists(db, projectId);
  const rev = await db.query<AssetRevisionRow>('SELECT * FROM asset_revision WHERE id = ? AND project_id = ?', [revisionId, projectId]);
  if (!rev.rows[0]) throw new DomainError('NOT_FOUND', 'asset revision not found', { revisionId });
  const base = (await readAssetRevision(db, revisionId)) as AssetRevisionRecord;
  return { ...base, referencedByShots: await listShotsUsingAssetRevision(db, projectId, revisionId) };
}

/** Refuses to delete an asset while any shot still binds one of its revisions. */
export async function deleteAsset(db: Database, actor: Actor, input: { projectId: string; assetId: string; now?: Date }): Promise<void> {
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.transaction(async (tx) => {
    const rows = await tx.query<AssetRow>('SELECT * FROM asset WHERE id = ? AND project_id = ?', [input.assetId, input.projectId]);
    const asset = rows.rows[0];
    if (!asset) throw new DomainError('NOT_FOUND', 'asset not found', { assetId: input.assetId });
    const refs = await tx.query<{ shot_id: string; shot_no: number | string; title: string; asset_revision_id: string; role: string }>(
      'SELECT b.shot_id, s.shot_no, s.title, b.asset_revision_id, b.role FROM shot_binding b JOIN shot s ON s.id = b.shot_id ' +
        'JOIN asset_revision r ON r.id = b.asset_revision_id WHERE r.asset_id = ? ORDER BY s.shot_no ASC',
      [input.assetId],
    );
    if (refs.rows.length > 0) {
      throw new DomainError('CONFLICT', 'asset is referenced by shots and cannot be deleted', {
        code: 'ASSET_IN_USE',
        references: refs.rows.map((r) => ({ shotId: r.shot_id, shotNo: toNumber(r.shot_no), title: r.title, assetRevisionId: r.asset_revision_id, role: r.role })),
      });
    }
    await tx.query('DELETE FROM asset WHERE id = ?', [input.assetId]);
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.deleted', actorUserId: actor.userId, payload: { assetId: input.assetId, name: asset.name }, now: new Date(nowIso),
    });
  });
}
// ---------- shots, revisions, source spans & bindings ----------

export interface ShotBindingInput {
  assetRevisionId: string;
  role?: BindingRole;
  sortOrder?: number;
}

export interface ShotPatch {
  title?: string;
  description?: string;
  shotSize?: string | null;
  cameraMove?: string | null;
  durationFrames?: number;
  status?: ShotStatus;
  episodeId?: string | null;
  sceneId?: string | null;
  sourceSpans?: SourceSpanInput[];
  bindings?: ShotBindingInput[];
}

const SHOT_SNAPSHOT_FIELDS = ['title', 'description', 'shotSize', 'cameraMove', 'durationFrames', 'status', 'episodeId', 'sceneId'] as const;
type ShotScalarField = (typeof SHOT_SNAPSHOT_FIELDS)[number];

async function readShotSpans(tx: DbExecutor, shotId: string): Promise<SourceSpanRecord[]> {
  const rows = await tx.query<SpanRow>('SELECT * FROM shot_source_span WHERE shot_id = ? ORDER BY start_offset ASC, revision_id ASC, paragraph_id ASC', [shotId]);
  return rows.rows.map((r) => ({
    revisionId: r.revision_id, paragraphId: r.paragraph_id, startOffset: toNumber(r.start_offset), endOffset: toNumber(r.end_offset), excerpt: r.excerpt,
  }));
}

async function readShotBindings(tx: DbExecutor, shotId: string): Promise<ShotBindingRecord[]> {
  const rows = await tx.query<BindingRow>(
    'SELECT b.asset_revision_id, b.role, b.sort_order, a.id AS asset_id, a.kind AS asset_kind, a.name AS asset_name, r.revision_no, r.label ' +
      'FROM shot_binding b JOIN asset_revision r ON r.id = b.asset_revision_id JOIN asset a ON a.id = r.asset_id ' +
      'WHERE b.shot_id = ? ORDER BY b.role ASC, b.sort_order ASC, b.asset_revision_id ASC',
    [shotId],
  );
  return rows.rows.map((r) => ({
    assetRevisionId: r.asset_revision_id, role: r.role as BindingRole, sortOrder: toNumber(r.sort_order),
    assetId: r.asset_id ?? '', assetKind: (r.asset_kind ?? 'prop') as AssetKind, assetName: r.asset_name ?? '',
    revisionNo: toNumber(r.revision_no), label: r.label ?? '',
  }));
}

function mapShot(row: ShotRow, spans: SourceSpanRecord[], bindings: ShotBindingRecord[]): ShotRecord {
  return {
    id: row.id, projectId: row.project_id, episodeId: row.episode_id, sceneId: row.scene_id, shotNo: toNumber(row.shot_no),
    title: row.title, description: row.description, shotSize: row.shot_size, cameraMove: row.camera_move,
    durationFrames: toNumber(row.duration_frames), status: row.status as ShotStatus, lockVersion: toNumber(row.lock_version),
    updatedBy: row.updated_by, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), sourceSpans: spans, bindings,
  };
}

async function readShot(tx: DbExecutor, shotId: string): Promise<ShotRecord | null> {
  const rows = await tx.query<ShotRow>('SELECT * FROM shot WHERE id = ?', [shotId]);
  const row = rows.rows[0];
  if (!row) return null;
  return mapShot(row, await readShotSpans(tx, shotId), await readShotBindings(tx, shotId));
}

function shotSnapshot(shot: ShotRecord): Record<string, unknown> {
  return {
    title: shot.title, description: shot.description, shotSize: shot.shotSize, cameraMove: shot.cameraMove,
    durationFrames: shot.durationFrames, status: shot.status, episodeId: shot.episodeId, sceneId: shot.sceneId,
    sourceSpans: shot.sourceSpans.map((s) => ({ revisionId: s.revisionId, paragraphId: s.paragraphId, startOffset: s.startOffset, endOffset: s.endOffset })),
    bindings: shot.bindings.map((b) => ({ assetRevisionId: b.assetRevisionId, role: b.role, sortOrder: b.sortOrder })),
  };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

async function validateLocation(
  tx: DbExecutor,
  projectId: string,
  episodeId: string | null,
  sceneId: string | null,
): Promise<{ episodeId: string | null; sceneId: string | null }> {
  let resolvedEpisodeId = episodeId;
  if (sceneId !== null) {
    const scene = await tx.query<{ id: string; episode_id: string }>('SELECT id, episode_id FROM scene WHERE id = ? AND project_id = ?', [sceneId, projectId]);
    const sceneRow = scene.rows[0];
    if (!sceneRow) throw new DomainError('NOT_FOUND', 'scene not found', { sceneId });
    if (resolvedEpisodeId !== null && resolvedEpisodeId !== sceneRow.episode_id) {
      throw new DomainError('VALIDATION_FAILED', 'scene does not belong to the given episode', { sceneId, episodeId: resolvedEpisodeId });
    }
    resolvedEpisodeId = sceneRow.episode_id;
  }
  if (resolvedEpisodeId !== null) {
    const episode = await tx.query<{ id: string }>('SELECT id FROM episode WHERE id = ? AND project_id = ?', [resolvedEpisodeId, projectId]);
    if (!episode.rows[0]) throw new DomainError('NOT_FOUND', 'episode not found', { episodeId: resolvedEpisodeId });
  }
  return { episodeId: resolvedEpisodeId, sceneId };
}

async function insertSpans(tx: DbExecutor, projectId: string, shotId: string, spans: SourceSpanInput[] | undefined): Promise<void> {
  if (spans === undefined) return;
  if (!Array.isArray(spans)) throw new DomainError('VALIDATION_FAILED', 'sourceSpans must be an array');
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (typeof span !== 'object' || span === null) throw new DomainError('VALIDATION_FAILED', 'sourceSpans[' + i + '] must be an object');
    if (typeof span.revisionId !== 'string' || span.revisionId.length === 0) throw new DomainError('VALIDATION_FAILED', 'sourceSpans[' + i + '].revisionId is required');
    if (typeof span.paragraphId !== 'string' || span.paragraphId.length === 0) throw new DomainError('VALIDATION_FAILED', 'sourceSpans[' + i + '].paragraphId is required');
    if (typeof span.startOffset !== 'number' || !Number.isSafeInteger(span.startOffset) || span.startOffset < 0) {
      throw new DomainError('VALIDATION_FAILED', 'sourceSpans[' + i + '].startOffset must be a non-negative integer');
    }
    if (typeof span.endOffset !== 'number' || !Number.isSafeInteger(span.endOffset) || span.endOffset <= span.startOffset) {
      throw new DomainError('VALIDATION_FAILED', 'sourceSpans[' + i + '].endOffset must be an integer greater than startOffset');
    }
    const paragraph = await tx.query<{ text: string }>(
      'SELECT p.text FROM script_paragraph p JOIN script_revision r ON r.id = p.revision_id WHERE p.revision_id = ? AND p.paragraph_id = ? AND r.project_id = ?',
      [span.revisionId, span.paragraphId, projectId],
    );
    const paragraphRow = paragraph.rows[0];
    if (!paragraphRow) throw new DomainError('NOT_FOUND', 'paragraph not found', { revisionId: span.revisionId, paragraphId: span.paragraphId });
    if (span.endOffset > paragraphRow.text.length) {
      throw new DomainError('VALIDATION_FAILED', 'sourceSpans[' + i + '].endOffset exceeds paragraph length', {
        length: paragraphRow.text.length, startOffset: span.startOffset, endOffset: span.endOffset,
      });
    }
    const excerpt = paragraphRow.text.slice(span.startOffset, span.endOffset);
    await tx.query(
      'INSERT INTO shot_source_span (id, project_id, shot_id, revision_id, paragraph_id, start_offset, end_offset, excerpt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), projectId, shotId, span.revisionId, span.paragraphId, span.startOffset, span.endOffset, excerpt],
    );
  }
}

async function insertBindings(tx: DbExecutor, actor: Actor, projectId: string, shotId: string, bindings: ShotBindingInput[] | undefined, nowIso: string): Promise<void> {
  if (bindings === undefined) return;
  if (!Array.isArray(bindings)) throw new DomainError('VALIDATION_FAILED', 'bindings must be an array');
  const nextOrder: Record<string, number> = {};
  const explicit = new Set<string>();
  for (let i = 0; i < bindings.length; i += 1) {
    const binding = bindings[i];
    if (typeof binding !== 'object' || binding === null || typeof binding.assetRevisionId !== 'string' || binding.assetRevisionId.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'bindings[' + i + '].assetRevisionId is required');
    }
    const revision = await tx.query<{ id: string; asset_id: string; project_id: string; kind: string }>(
      'SELECT r.id, r.asset_id, r.project_id, a.kind FROM asset_revision r JOIN asset a ON a.id = r.asset_id WHERE r.id = ? AND r.project_id = ?',
      [binding.assetRevisionId, projectId],
    );
    const revRow = revision.rows[0];
    if (!revRow) throw new DomainError('NOT_FOUND', 'asset revision not found', { assetRevisionId: binding.assetRevisionId });
    // P3-13 locked asset: a lock pins one asset revision, so a shot can never bind another
    // revision of that asset while the lock is in force.
    const lock = await tx.query<{ action: string; asset_revision_id: string }>(
      'SELECT action, asset_revision_id FROM asset_lock WHERE project_id = ? AND asset_id = ? ORDER BY sequence DESC LIMIT 1',
      [projectId, revRow.asset_id],
    );
    const lockRow = lock.rows[0];
    if (lockRow !== undefined && lockRow.action === 'lock' && lockRow.asset_revision_id !== binding.assetRevisionId) {
      throw new DomainError('CONFLICT', 'asset is locked to another revision', {
        code: 'ASSET_LOCKED', assetId: revRow.asset_id, lockedRevisionId: lockRow.asset_revision_id, requestedRevisionId: binding.assetRevisionId,
      });
    }
    const role = binding.role === undefined ? (revRow.kind as BindingRole) : parseBindingRole(binding.role);
    if (role !== revRow.kind) {
      throw new DomainError('VALIDATION_FAILED', 'binding role ' + role + ' does not match asset kind ' + revRow.kind, { assetRevisionId: binding.assetRevisionId });
    }
    let sortOrder: number;
    if (binding.sortOrder !== undefined) {
      if (!Number.isSafeInteger(binding.sortOrder) || binding.sortOrder < 0) {
        throw new DomainError('VALIDATION_FAILED', 'bindings[' + i + '].sortOrder must be a non-negative integer');
      }
      sortOrder = binding.sortOrder;
      const key = role + '|' + sortOrder;
      if (explicit.has(key)) throw new DomainError('CONFLICT', 'duplicate binding sortOrder for role ' + role, { role, sortOrder });
      explicit.add(key);
    } else {
      sortOrder = nextOrder[role] ?? 0;
      while (explicit.has(role + '|' + sortOrder)) sortOrder += 1;
      nextOrder[role] = sortOrder + 1;
    }
    await tx.query(
      'INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), projectId, shotId, role, binding.assetRevisionId, sortOrder, actor.userId, nowIso],
    );
  }
}

export async function createShot(
  db: Database,
  actor: Actor,
  input: {
    projectId: string;
    shotNo?: number;
    title: string;
    description?: string;
    shotSize?: string | null;
    cameraMove?: string | null;
    durationFrames?: number;
    status?: ShotStatus;
    episodeId?: string | null;
    sceneId?: string | null;
    sourceSpans?: SourceSpanInput[];
    bindings?: ShotBindingInput[];
    now?: Date;
  },
): Promise<ShotRecord> {
  const title = stringField(input.title, 'title', { required: true, maxLength: 200 });
  const description = stringField(input.description, 'description', { maxLength: 5000 });
  const shotSize = input.shotSize === undefined || input.shotSize === null ? null : stringField(input.shotSize, 'shotSize', { maxLength: 50 });
  const cameraMove = input.cameraMove === undefined || input.cameraMove === null ? null : stringField(input.cameraMove, 'cameraMove', { maxLength: 100 });
  const durationFrames = input.durationFrames === undefined ? 125 : requirePositiveInt(input.durationFrames, 'durationFrames');
  const status = input.status === undefined ? 'planned' : parseShotStatus(input.status);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?' + lockClause(db), [input.projectId]);
    if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    let shotNo: number;
    if (input.shotNo !== undefined) {
      shotNo = requirePositiveInt(input.shotNo, 'shotNo');
    } else {
      const max = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(shot_no), 0) AS n FROM shot WHERE project_id = ?', [input.projectId]);
      shotNo = toNumber(max.rows[0]?.n ?? 0) + 1;
    }
    const existing = await tx.query<{ id: string }>('SELECT id FROM shot WHERE project_id = ? AND shot_no = ?', [input.projectId, shotNo]);
    if (existing.rows[0]) throw new DomainError('CONFLICT', 'shot number already exists in this project', { projectId: input.projectId, shotNo });
    const location = await validateLocation(tx, input.projectId, input.episodeId ?? null, input.sceneId ?? null);
    const id = randomUUID();
    await tx.query(
      'INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
      [id, input.projectId, location.episodeId, location.sceneId, shotNo, title, description, shotSize, cameraMove, durationFrames, status, actor.userId, nowIso, nowIso],
    );
    await insertSpans(tx, input.projectId, id, input.sourceSpans);
    await insertBindings(tx, actor, input.projectId, id, input.bindings, nowIso);
    const created = (await readShot(tx, id)) as ShotRecord;
    const revId = randomUUID();
    await tx.query(
      'INSERT INTO shot_revision (id, shot_id, project_id, revision_no, snapshot, changed_fields, change_summary, created_by, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
      [revId, id, input.projectId, JSON.stringify(shotSnapshot(created)), JSON.stringify(['created']), 'created', actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'shot.created', actorUserId: actor.userId,
      payload: { shotId: id, shotNo, title, revisionNo: 1 }, now: new Date(nowIso),
    });
    return created;
  });
}

export async function listShots(
  db: DbExecutor,
  projectId: string,
  filter: { sceneId?: string; episodeId?: string; status?: ShotStatus } = {},
): Promise<ShotRecord[]> {
  await requireProjectExists(db, projectId);
  if (filter.status !== undefined) parseShotStatus(filter.status);
  const clauses = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (filter.sceneId !== undefined) { clauses.push('scene_id = ?'); params.push(filter.sceneId); }
  if (filter.episodeId !== undefined) { clauses.push('episode_id = ?'); params.push(filter.episodeId); }
  if (filter.status !== undefined) { clauses.push('status = ?'); params.push(filter.status); }
  else { clauses.push("status <> 'archived'"); }
  const rows = await db.query<ShotRow>('SELECT * FROM shot WHERE ' + clauses.join(' AND ') + ' ORDER BY shot_no ASC, id ASC', params);
  const out: ShotRecord[] = [];
  for (const row of rows.rows) {
    out.push(mapShot(row, await readShotSpans(db, row.id), await readShotBindings(db, row.id)));
  }
  return out;
}

export async function getShot(db: DbExecutor, projectId: string, shotId: string): Promise<ShotRecord> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<ShotRow>('SELECT * FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'shot not found', { shotId });
  return mapShot(row, await readShotSpans(db, row.id), await readShotBindings(db, row.id));
}

export async function listShotRevisions(db: DbExecutor, projectId: string, shotId: string): Promise<ShotRevisionRecord[]> {
  await requireProjectExists(db, projectId);
  const shot = await db.query<{ id: string }>('SELECT id FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId]);
  if (!shot.rows[0]) throw new DomainError('NOT_FOUND', 'shot not found', { shotId });
  const rows = await db.query<ShotRevisionRow>('SELECT * FROM shot_revision WHERE shot_id = ? AND project_id = ? ORDER BY revision_no ASC', [shotId, projectId]);
  return rows.rows.map(mapShotRevision);
}

/**
 * Optimistic concurrency edit: the caller passes the lockVersion it last saw. A stale version
 * returns 409 VERSION_CONFLICT listing the fields changed by others since that version, plus
 * their current values. A successful edit bumps lockVersion and appends an immutable revision.
 */
export async function updateShot(
  db: Database,
  actor: Actor,
  input: { projectId: string; shotId: string; expectedLockVersion: number; patch: ShotPatch; changeSummary?: string; now?: Date },
): Promise<ShotRecord> {
  if (typeof input.expectedLockVersion !== 'number' || !Number.isSafeInteger(input.expectedLockVersion) || input.expectedLockVersion <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'expectedLockVersion must be a positive integer');
  }
  const patch = input.patch ?? {};
  const nowIso = (input.now ?? new Date()).toISOString();
  const summary = stringField(input.changeSummary, 'changeSummary', { maxLength: 500 });
  return db.transaction(async (tx) => {
    const rows = await tx.query<ShotRow>('SELECT * FROM shot WHERE id = ? AND project_id = ?' + lockClause(db), [input.shotId, input.projectId]);
    const row = rows.rows[0];
    if (!row) {
      const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
      if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
      throw new DomainError('NOT_FOUND', 'shot not found', { shotId: input.shotId });
    }
    const current = mapShot(row, await readShotSpans(tx, input.shotId), await readShotBindings(tx, input.shotId));
    if (current.lockVersion !== input.expectedLockVersion) {
      const revs = await tx.query<ShotRevisionRow>(
        'SELECT * FROM shot_revision WHERE shot_id = ? AND revision_no > ? ORDER BY revision_no ASC',
        [input.shotId, input.expectedLockVersion],
      );
      const changed: string[] = [];
      for (const rev of revs.rows) {
        for (const field of parseStringArray(rev.changed_fields)) {
          if (!changed.includes(field)) changed.push(field);
        }
      }
      const currentValues: Record<string, unknown> = {};
      const snapshot = shotSnapshot(current);
      for (const field of changed) {
        if (field in snapshot) currentValues[field] = snapshot[field];
      }
      throw new DomainError('CONFLICT', 'shot was modified by someone else; reload and merge before saving', {
        code: 'VERSION_CONFLICT',
        shotId: input.shotId,
        expectedLockVersion: input.expectedLockVersion,
        currentLockVersion: current.lockVersion,
        changedFields: changed,
        currentValues,
        updatedBy: current.updatedBy,
        updatedAt: current.updatedAt,
      });
    }

    const next: ShotRecord = { ...current };
    const changedFields: string[] = [];
    if (patch.title !== undefined) next.title = stringField(patch.title, 'title', { required: true, maxLength: 200 });
    if (patch.description !== undefined) next.description = stringField(patch.description, 'description', { maxLength: 5000 });
    if (patch.shotSize !== undefined) next.shotSize = patch.shotSize === null ? null : stringField(patch.shotSize, 'shotSize', { maxLength: 50 });
    if (patch.cameraMove !== undefined) next.cameraMove = patch.cameraMove === null ? null : stringField(patch.cameraMove, 'cameraMove', { maxLength: 100 });
    if (patch.durationFrames !== undefined) next.durationFrames = requirePositiveInt(patch.durationFrames, 'durationFrames');
    if (patch.status !== undefined) next.status = parseShotStatus(patch.status);
    if (patch.episodeId !== undefined || patch.sceneId !== undefined) {
      const location = await validateLocation(
        tx,
        input.projectId,
        patch.episodeId === undefined ? current.episodeId : patch.episodeId,
        patch.sceneId === undefined ? current.sceneId : patch.sceneId,
      );
      next.episodeId = location.episodeId;
      next.sceneId = location.sceneId;
    }
    for (const field of SHOT_SNAPSHOT_FIELDS) {
      if (current[field] !== next[field]) changedFields.push(field);
    }

    let spansChanged = false;
    let bindingsChanged = false;
    if (patch.sourceSpans !== undefined) {
      if (!Array.isArray(patch.sourceSpans)) throw new DomainError('VALIDATION_FAILED', 'sourceSpans must be an array');
      const before = canonical(current.sourceSpans.map((s) => ({ revisionId: s.revisionId, paragraphId: s.paragraphId, startOffset: s.startOffset, endOffset: s.endOffset })));
      await tx.query('DELETE FROM shot_source_span WHERE shot_id = ?', [input.shotId]);
      await insertSpans(tx, input.projectId, input.shotId, patch.sourceSpans);
      const afterSpans = await readShotSpans(tx, input.shotId);
      const after = canonical(afterSpans.map((s) => ({ revisionId: s.revisionId, paragraphId: s.paragraphId, startOffset: s.startOffset, endOffset: s.endOffset })));
      spansChanged = before !== after;
      if (spansChanged) changedFields.push('sourceSpans');
    }
    if (patch.bindings !== undefined) {
      if (!Array.isArray(patch.bindings)) throw new DomainError('VALIDATION_FAILED', 'bindings must be an array');
      const before = canonical(current.bindings.map((b) => ({ assetRevisionId: b.assetRevisionId, role: b.role, sortOrder: b.sortOrder })));
      await tx.query('DELETE FROM shot_binding WHERE shot_id = ?', [input.shotId]);
      await insertBindings(tx, actor, input.projectId, input.shotId, patch.bindings, nowIso);
      const afterBindings = await readShotBindings(tx, input.shotId);
      const after = canonical(afterBindings.map((b) => ({ assetRevisionId: b.assetRevisionId, role: b.role, sortOrder: b.sortOrder })));
      bindingsChanged = before !== after;
      if (bindingsChanged) changedFields.push('bindings');
    }

    if (changedFields.length === 0) {
      return current;
    }

    const updated = await tx.query<{ id: string }>(
      'UPDATE shot SET title = ?, description = ?, shot_size = ?, camera_move = ?, duration_frames = ?, status = ?, episode_id = ?, scene_id = ?, ' +
        'lock_version = lock_version + 1, updated_by = ?, updated_at = ? WHERE id = ? AND project_id = ? AND lock_version = ? RETURNING id',
      [next.title, next.description, next.shotSize, next.cameraMove, next.durationFrames, next.status, next.episodeId, next.sceneId,
        actor.userId, nowIso, input.shotId, input.projectId, input.expectedLockVersion],
    );
    if (!updated.rows[0]) {
      throw new DomainError('CONFLICT', 'shot was modified by someone else; reload and merge before saving', {
        code: 'VERSION_CONFLICT', shotId: input.shotId, expectedLockVersion: input.expectedLockVersion,
      });
    }
    const saved = (await readShot(tx, input.shotId)) as ShotRecord;
    const max = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(revision_no), 0) AS n FROM shot_revision WHERE shot_id = ?', [input.shotId]);
    const revisionNo = toNumber(max.rows[0]?.n ?? 0) + 1;
    await tx.query(
      'INSERT INTO shot_revision (id, shot_id, project_id, revision_no, snapshot, changed_fields, change_summary, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), input.shotId, input.projectId, revisionNo, JSON.stringify(shotSnapshot(saved)), JSON.stringify(changedFields), summary, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'shot.updated', actorUserId: actor.userId,
      payload: { shotId: input.shotId, shotNo: saved.shotNo, revisionNo, changedFields }, now: new Date(nowIso),
    });
    return saved;
  });
}

/** Validates a patch object from HTTP input; unknown keys are ignored only if undefined. */
export function isShotScalarField(field: string): field is ShotScalarField {
  return (SHOT_SNAPSHOT_FIELDS as readonly string[]).includes(field);
}
