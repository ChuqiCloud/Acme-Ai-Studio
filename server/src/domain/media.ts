import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectExists } from './projects.js';
import type { Actor } from './identity.js';
import { getMediaObject, type MediaObjectRecord } from './content.js';
import { ObjectExistsError, ObjectIntegrityError, type MediaStore } from '../media/store.js';

/**
 * P1-04 private media library: resumable chunked uploads with per-part and whole-file
 * checksums, upload resume state, immutable stored files/media objects, and immutable
 * thumbnails and playback proxies.
 *
 * - Binary content is stored through the MediaStore interface (local directory by default,
 *   S3-compatible store later). The database keeps metadata, sizes and sha256 checksums only;
 *   large video bodies never live in database rows.
 * - A file above the single-request limit is uploaded in fixed-size parts. Parts are
 *   idempotent by number and checksum; re-sending a part with different bytes conflicts. An
 *   interrupted upload resumes by asking which part numbers are still missing.
 * - Completion concatenates the parts, verifies the declared byte size and (when given) the
 *   whole-file sha256; a mismatch rejects the completion with 422 CHECKSUM_MISMATCH and leaves
 *   the upload in progress so the caller can re-send bad parts.
 * - Completion stores the immutable project_file (storage_key) and media_object once;
 *   replaying completion returns the same result. Originals are never overwritten: a new
 *   upload always creates new rows and new objects.
 * - Thumbnails and playback proxies are derived objects tied to one media object, one per
 *   kind, immutable (object store refuses overwrite; rows reject UPDATE/replacement).
 * - Upload file types are limited to an allowlist and files above MAX_UPLOAD_BYTES are
 *   rejected with 413 PAYLOAD_TOO_LARGE.
 */

export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
export const MAX_PART_BYTES = 4 * 1024 * 1024;
export const MAX_DERIVATIVE_BYTES = 8 * 1024 * 1024;

export const ALLOWED_UPLOAD_TYPES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/mp4',
  'application/pdf', 'application/json', 'text/plain', 'text/markdown', 'text/csv',
  'application/zip', 'application/epub+zip', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream',
] as const;

export const DERIVATIVE_KINDS = ['thumbnail', 'playback_proxy'] as const;
export type DerivativeKind = (typeof DERIVATIVE_KINDS)[number];

export const UPLOAD_STATUSES = ['in_progress', 'completed', 'aborted'] as const;
export type UploadStatus = (typeof UPLOAD_STATUSES)[number];

export interface UploadSessionRecord {
  id: string;
  projectId: string;
  name: string;
  mediaKind: 'original' | 'proxy';
  contentType: string;
  byteSize: number;
  chunkSize: number;
  totalChunks: number;
  checksum: string | null;
  status: UploadStatus;
  fileId: string | null;
  mediaObjectId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  uploadedParts: number[];
  missingParts: number[];
  receivedBytes: number;
}

export interface UploadPartRecord {
  uploadId: string;
  partNo: number;
  byteSize: number;
  checksum: string;
  createdAt: string;
}

export interface MediaDerivativeRecord {
  id: string;
  projectId: string;
  mediaObjectId: string;
  kind: DerivativeKind;
  contentType: string;
  byteSize: number;
  checksum: string;
  width: number | null;
  height: number | null;
  createdBy: string | null;
  createdAt: string;
}

export interface MediaDerivativeWithKey extends MediaDerivativeRecord {
  storageKey: string;
}

interface UploadRow {
  id: string; project_id: string; name: string; media_kind: string; content_type: string; byte_size: number | string;
  chunk_size: number | string; total_chunks: number | string; checksum: string | null; status: string;
  file_id: string | null; media_object_id: string | null; created_by: string | null; created_at: string | Date;
  updated_at: string | Date; completed_at: string | Date | null;
}
interface PartRow {
  upload_id: string; part_no: number | string; byte_size: number | string; checksum: string;
  storage_key?: string; created_at: string | Date;
}
interface DerivativeRow {
  id: string; project_id: string; media_object_id: string; kind: string; content_type: string;
  byte_size: number | string; checksum: string; storage_key?: string;
  width: number | string | null; height: number | string | null;
  created_by: string | null; created_at: string | Date;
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

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function lockClause(db: Database): string {
  return db.kind === 'postgres' ? ' FOR UPDATE' : '';
}

function normalizeContentType(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new DomainError('VALIDATION_FAILED', 'contentType is required');
  const base = value.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base.length === 0) throw new DomainError('VALIDATION_FAILED', 'contentType is required');
  if (!(ALLOWED_UPLOAD_TYPES as readonly string[]).includes(base)) {
    throw new DomainError('VALIDATION_FAILED', 'unsupported content type: ' + base, { contentType: base });
  }
  return base;
}

function mediaKindForContentType(contentType: string): 'image' | 'video' | 'audio' | 'document' {
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('video/')) return 'video';
  if (contentType.startsWith('audio/')) return 'audio';
  return 'document';
}

function assertFileSize(byteSize: unknown): number {
  if (typeof byteSize !== 'number' || !Number.isSafeInteger(byteSize) || byteSize <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'byteSize must be a positive integer');
  }
  if (byteSize > MAX_UPLOAD_BYTES) {
    throw new DomainError('PAYLOAD_TOO_LARGE', 'file exceeds the maximum upload size', { maxBytes: MAX_UPLOAD_BYTES, actualBytes: byteSize });
  }
  return byteSize;
}

function partStorageKey(projectId: string, uploadId: string, partNo: number): string {
  return 'projects/' + projectId + '/uploads/' + uploadId + '/parts/' + partNo;
}

function fileStorageKey(projectId: string, mediaKind: 'original' | 'proxy', fileId: string): string {
  return 'projects/' + projectId + '/' + (mediaKind === 'original' ? 'originals' : 'proxies') + '/' + fileId;
}

function derivativeStorageKey(projectId: string, mediaObjectId: string, derivativeId: string): string {
  return 'projects/' + projectId + '/derivatives/' + mediaObjectId + '/' + derivativeId;
}

function mapUpload(row: UploadRow, partRows: PartRow[]): UploadSessionRecord {
  const totalChunks = toNumber(row.total_chunks);
  const uploadedParts = partRows.map((p) => toNumber(p.part_no)).sort((a, b) => a - b);
  const completed = row.status === 'completed';
  const present = new Set(uploadedParts);
  const missingParts: number[] = [];
  if (!completed) {
    for (let i = 1; i <= totalChunks; i += 1) if (!present.has(i)) missingParts.push(i);
  }
  const receivedBytes = partRows.reduce((sum, p) => sum + toNumber(p.byte_size), 0);
  return {
    id: row.id, projectId: row.project_id, name: row.name, mediaKind: row.media_kind as 'original' | 'proxy',
    contentType: row.content_type, byteSize: toNumber(row.byte_size), chunkSize: toNumber(row.chunk_size), totalChunks,
    checksum: row.checksum, status: row.status as UploadStatus, fileId: row.file_id, mediaObjectId: row.media_object_id,
    createdBy: row.created_by, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), completedAt: iso(row.completed_at),
    uploadedParts, missingParts, receivedBytes,
  };
}

function mapDerivative(row: DerivativeRow): MediaDerivativeRecord {
  return {
    id: row.id, projectId: row.project_id, mediaObjectId: row.media_object_id, kind: row.kind as DerivativeKind,
    contentType: row.content_type, byteSize: toNumber(row.byte_size), checksum: row.checksum,
    width: toNumberOrNull(row.width), height: toNumberOrNull(row.height), createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

async function readUpload(db: DbExecutor, uploadId: string): Promise<UploadSessionRecord | null> {
  const rows = await db.query<UploadRow>('SELECT * FROM upload_session WHERE id = ?', [uploadId]);
  const row = rows.rows[0];
  if (!row) return null;
  const parts = await db.query<PartRow>('SELECT upload_id, part_no, byte_size, checksum, created_at FROM upload_part WHERE upload_id = ? ORDER BY part_no ASC', [uploadId]);
  return mapUpload(row, parts.rows);
}

export interface CreateUploadInput {
  projectId: string;
  name: string;
  contentType: string;
  byteSize: number;
  chunkSize?: number;
  mediaKind?: 'original' | 'proxy';
  checksum?: string;
  now?: Date;
}

export async function createUploadSession(db: Database, actor: Actor, input: CreateUploadInput): Promise<UploadSessionRecord> {
  if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.trim().length > 200) {
    throw new DomainError('VALIDATION_FAILED', 'name is required (max 200 chars)');
  }
  const contentType = normalizeContentType(input.contentType);
  const byteSize = assertFileSize(input.byteSize);
  const chunkSize = input.chunkSize === undefined ? Math.min(MAX_PART_BYTES, Math.max(1, byteSize)) : input.chunkSize;
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > MAX_PART_BYTES) {
    throw new DomainError('VALIDATION_FAILED', 'chunkSize must be an integer between 1 and ' + MAX_PART_BYTES);
  }
  if (input.mediaKind !== undefined && input.mediaKind !== 'original' && input.mediaKind !== 'proxy') {
    throw new DomainError('VALIDATION_FAILED', 'mediaKind must be original or proxy');
  }
  if (input.checksum !== undefined && !/^[0-9a-fA-F]{64}$/.test(input.checksum)) {
    throw new DomainError('VALIDATION_FAILED', 'checksum must be a 64-character sha256 hex string');
  }
  const totalChunks = Math.ceil(byteSize / chunkSize);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireProjectExists(tx, input.projectId);
    const id = randomUUID();
    await tx.query(
      'INSERT INTO upload_session (id, project_id, name, media_kind, content_type, byte_size, chunk_size, total_chunks, checksum, status, created_by, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, \'in_progress\', ?, ?, ?)',
      [id, input.projectId, input.name.trim(), input.mediaKind ?? 'original', contentType, byteSize, chunkSize, totalChunks,
        input.checksum === undefined ? null : input.checksum.toLowerCase(), actor.userId, nowIso, nowIso],
    );
    return (await readUpload(tx, id)) as UploadSessionRecord;
  });
}

export async function getUploadSession(db: DbExecutor, projectId: string, uploadId: string): Promise<UploadSessionRecord> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<UploadRow>('SELECT * FROM upload_session WHERE id = ? AND project_id = ?', [uploadId, projectId]);
  if (!rows.rows[0]) throw new DomainError('NOT_FOUND', 'upload session not found', { uploadId });
  return (await readUpload(db, uploadId)) as UploadSessionRecord;
}

export async function listUploadSessions(db: DbExecutor, projectId: string): Promise<UploadSessionRecord[]> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<UploadRow>('SELECT * FROM upload_session WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  const out: UploadSessionRecord[] = [];
  for (const row of rows.rows) out.push((await readUpload(db, row.id)) as UploadSessionRecord);
  return out;
}

/** Expected byte length of a part: chunkSize except the (possibly shorter) last part. */
export function expectedPartSize(session: { byteSize: number; chunkSize: number; totalChunks: number }, partNo: number): number {
  if (partNo < 1 || partNo > session.totalChunks) return 0;
  if (partNo < session.totalChunks) return session.chunkSize;
  return session.byteSize - session.chunkSize * (session.totalChunks - 1);
}

/**
 * Stores one uploaded part in the object store and records its metadata. Re-sending an
 * identical part is idempotent; sending different bytes for an existing part number is 409;
 * a wrong size or checksum is 400/422. A completed or aborted upload refuses new parts with 409.
 */
export async function putUploadPart(
  db: Database,
  store: MediaStore,
  input: { projectId: string; uploadId: string; partNo: number; content: Uint8Array; checksum?: string; now?: Date },
): Promise<{ upload: UploadSessionRecord; part: UploadPartRecord; replayed: boolean }> {
  if (typeof input.partNo !== 'number' || !Number.isSafeInteger(input.partNo) || input.partNo <= 0) {
    throw new DomainError('VALIDATION_FAILED', 'partNo must be a positive integer');
  }
  if (!(input.content instanceof Uint8Array)) throw new DomainError('VALIDATION_FAILED', 'content must be bytes');
  if (input.checksum !== undefined && !/^[0-9a-fA-F]{64}$/.test(input.checksum)) {
    throw new DomainError('VALIDATION_FAILED', 'checksum must be a 64-character sha256 hex string');
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const row = await lockSessionForComplete(tx, db, input.projectId, input.uploadId);
    if (row.status !== 'in_progress') {
      throw new DomainError('CONFLICT', 'upload session is ' + row.status + ' and accepts no more parts', { uploadId: input.uploadId, status: row.status });
    }
    const session = { byteSize: toNumber(row.byte_size), chunkSize: toNumber(row.chunk_size), totalChunks: toNumber(row.total_chunks) };
    if (input.partNo > session.totalChunks) {
      throw new DomainError('VALIDATION_FAILED', 'partNo exceeds totalChunks', { partNo: input.partNo, totalChunks: session.totalChunks });
    }
    const expected = expectedPartSize(session, input.partNo);
    if (input.content.byteLength !== expected) {
      throw new DomainError('VALIDATION_FAILED', 'part size does not match the upload plan', { partNo: input.partNo, expectedBytes: expected, actualBytes: input.content.byteLength });
    }
    const checksum = sha256Hex(input.content);
    if (input.checksum !== undefined && input.checksum.toLowerCase() !== checksum) {
      throw new DomainError('CHECKSUM_MISMATCH', 'part checksum mismatch', { partNo: input.partNo, expectedChecksum: checksum, providedChecksum: input.checksum.toLowerCase() });
    }
    const existing = await tx.query<PartRow>('SELECT upload_id, part_no, byte_size, checksum, storage_key, created_at FROM upload_part WHERE upload_id = ? AND part_no = ?', [input.uploadId, input.partNo]);
    const existingPart = existing.rows[0];
    if (existingPart) {
      if (existingPart.checksum !== checksum) {
        throw new DomainError('CONFLICT', 'part ' + input.partNo + ' was already uploaded with different content', { partNo: input.partNo, existingChecksum: existingPart.checksum });
      }
      return {
        upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord,
        part: { uploadId: existingPart.upload_id, partNo: toNumber(existingPart.part_no), byteSize: toNumber(existingPart.byte_size), checksum: existingPart.checksum, createdAt: iso(existingPart.created_at) },
        replayed: true,
      };
    }
    const key = partStorageKey(input.projectId, input.uploadId, input.partNo);
    try {
      await store.put(key, input.content);
    } catch (error) {
      if (!(error instanceof ObjectExistsError)) throw error;
      // A previous attempt left an unreferenced object at this key (failed transaction). Under
      // the session row lock nobody else can be writing this part, so replace it cleanly.
      await store.delete(key);
      await store.put(key, input.content);
    }
    await tx.query('INSERT INTO upload_part (upload_id, part_no, byte_size, checksum, storage_key, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      input.uploadId, input.partNo, input.content.byteLength, checksum, key, nowIso,
    ]);
    await tx.query('UPDATE upload_session SET updated_at = ? WHERE id = ?', [nowIso, input.uploadId]);
    return {
      upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord,
      part: { uploadId: input.uploadId, partNo: input.partNo, byteSize: input.content.byteLength, checksum, createdAt: nowIso },
      replayed: false,
    };
  });
}

interface CompleteSnapshot {
  replayedResult?: { upload: UploadSessionRecord; fileId: string; mediaObjectId: string; checksum: string; byteSize: number; replayed: boolean };
  session?: UploadRow;
  parts?: PartRow[];
}

/** Locks one upload session inside a transaction, resolving the project first for a precise 404. */

async function lockSessionForComplete(tx: DbExecutor, db: Database, projectId: string, uploadId: string): Promise<UploadRow> {
  const rows = await tx.query<UploadRow>('SELECT * FROM upload_session WHERE id = ? AND project_id = ?' + lockClause(db), [uploadId, projectId]);
  const row = rows.rows[0];
  if (row) return row;
  const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [projectId]);
  if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
  throw new DomainError('NOT_FOUND', 'upload session not found', { uploadId });
}

/**
 * Finishes an upload once every part is present: concatenates part objects in order into a new
 * immutable object, verifies the declared byte size and whole-file checksum, then stores the
 * immutable project file (storage_key) and its media object in one transaction. Replaying
 * completion returns the stored result. A checksum/size mismatch is 422 CHECKSUM_MISMATCH and
 * leaves the upload in progress (parts intact) so bad parts can be replaced? Parts are
 * immutable per number, so the caller aborts and starts a new upload with the corrected input.
 */
export async function completeUploadSession(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: { projectId: string; uploadId: string; now?: Date },
): Promise<{ upload: UploadSessionRecord; fileId: string; mediaObjectId: string; checksum: string; byteSize: number; replayed: boolean }> {
  const nowIso = (input.now ?? new Date()).toISOString();
  // Phase 1: lock, validate state and collect the plan; release the transaction before disk I/O.
  const snapshot: CompleteSnapshot = await db.transaction(async (tx) => {
    const row = await lockSessionForComplete(tx, db, input.projectId, input.uploadId);
    if (row.status === 'aborted') throw new DomainError('CONFLICT', 'upload session was aborted', { uploadId: input.uploadId });
    if (row.status === 'completed') {
      return {
        replayedResult: {
          upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord,
          fileId: row.file_id as string, mediaObjectId: row.media_object_id as string,
          checksum: row.checksum ?? '', byteSize: toNumber(row.byte_size), replayed: true,
        },
      };
    }
    const totalChunks = toNumber(row.total_chunks);
    const parts = await tx.query<PartRow>('SELECT upload_id, part_no, byte_size, checksum, storage_key, created_at FROM upload_part WHERE upload_id = ? ORDER BY part_no ASC', [input.uploadId]);
    const byNo = new Map<number, PartRow>();
    for (const part of parts.rows) byNo.set(toNumber(part.part_no), part);
    const missing: number[] = [];
    for (let i = 1; i <= totalChunks; i += 1) if (!byNo.has(i)) missing.push(i);
    if (missing.length > 0) {
      throw new DomainError('CONFLICT', 'upload is incomplete; missing parts: ' + missing.join(','), { code: 'UPLOAD_INCOMPLETE', missingParts: missing, uploadedParts: [...byNo.keys()].sort((a, b) => a - b) });
    }
    return { session: row, parts: [...byNo.values()].sort((a, b) => toNumber(a.part_no) - toNumber(b.part_no)) };
  });
  if (snapshot.replayedResult) return snapshot.replayedResult;
  const sessionRow = snapshot.session as UploadRow;
  const orderedParts = snapshot.parts as PartRow[];
  const declaredSize = toNumber(sessionRow.byte_size);
  const declaredChecksum = sessionRow.checksum;
  const partKeys = orderedParts.map((p) => p.storage_key as string);
  const fileId = randomUUID();
  const mediaObjectId = randomUUID();
  const targetKey = fileStorageKey(input.projectId, sessionRow.media_kind as 'original' | 'proxy', fileId);

  // Phase 2: assemble into a new immutable object outside the transaction (streamed, hashed).
  let assembled: { byteSize: number; checksum: string };
  try {
    assembled = await store.assemble(partKeys, targetKey, { byteSize: declaredSize, checksum: declaredChecksum });
  } catch (error) {
    if (error instanceof ObjectIntegrityError) {
      throw new DomainError('CHECKSUM_MISMATCH', 'assembled upload does not match the declared size or checksum', {
        code: 'UPLOAD_CHECKSUM_MISMATCH', expectedChecksum: error.expectedChecksum, actualChecksum: error.actualChecksum,
        expectedBytes: error.expectedBytes, actualBytes: error.actualBytes,
      });
    }
    throw error;
  }

  // Phase 3: commit metadata atomically; if another completion won the race, discard our object.
  let committed = false;
  try {
    const result = await db.transaction(async (tx) => {
      const row = await lockSessionForComplete(tx, db, input.projectId, input.uploadId);
      if (row.status === 'completed') {
        return {
          upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord,
          fileId: row.file_id as string, mediaObjectId: row.media_object_id as string,
          checksum: row.checksum ?? '', byteSize: toNumber(row.byte_size), replayed: true,
        };
      }
      if (row.status === 'aborted') throw new DomainError('CONFLICT', 'upload session was aborted', { uploadId: input.uploadId });
      const actorRecord = actor;
      await registerStoredProjectFileInTx(tx, actorRecord, {
        id: fileId, projectId: input.projectId, name: row.name, mediaKind: row.media_kind as 'original' | 'proxy',
        contentType: row.content_type, byteSize: assembled.byteSize, checksum: assembled.checksum, storageKey: targetKey, now: nowIso,
      });
      await tx.query(
        'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [mediaObjectId, input.projectId, fileId, row.media_kind, mediaKindForContentType(row.content_type), row.content_type, assembled.byteSize, assembled.checksum, actor.userId, nowIso],
      );
      await tx.query(
        'UPDATE upload_session SET status = \'completed\', file_id = ?, media_object_id = ?, checksum = ?, updated_at = ?, completed_at = ? WHERE id = ?',
        [fileId, mediaObjectId, assembled.checksum, nowIso, nowIso, input.uploadId],
      );
      await tx.query('DELETE FROM upload_part WHERE upload_id = ?', [input.uploadId]);
      await appendProjectEvent(tx, {
        projectId: input.projectId, type: 'media.created', actorUserId: actor.userId,
        payload: { mediaObjectId, fileId, kind: mediaKindForContentType(row.content_type), mediaKind: row.media_kind, checksum: assembled.checksum },
        now: new Date(nowIso),
      });
      return {
        upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord,
        fileId, mediaObjectId, checksum: assembled.checksum, byteSize: assembled.byteSize, replayed: false,
      };
    });
    committed = true;
    if (result.replayed) await store.delete(targetKey).catch(() => undefined);
    // Parts are no longer needed once the original is committed; best-effort cleanup.
    for (const key of partKeys) await store.delete(key).catch(() => undefined);
    return result;
  } finally {
    if (!committed) await store.delete(targetKey).catch(() => undefined);
  }
}

/** Registers a storage-backed immutable project file inside caller's transaction. */
async function registerStoredProjectFileInTx(
  tx: DbExecutor,
  actor: Actor,
  input: {
    id: string; projectId: string; name: string; mediaKind: 'original' | 'proxy'; contentType: string;
    byteSize: number; checksum: string; storageKey: string; now: string;
  },
): Promise<void> {
  await tx.query(
    'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [input.id, input.projectId, input.name, input.mediaKind, input.contentType, input.storageKey, input.byteSize, input.checksum, actor.userId, input.now],
  );
  await appendProjectEvent(tx, {
    projectId: input.projectId, type: 'file.created', actorUserId: actor.userId,
    payload: { fileId: input.id, name: input.name, mediaKind: input.mediaKind, byteSize: input.byteSize, checksum: input.checksum },
    now: new Date(input.now),
  });
}

/** Aborts an in-progress upload and drops its parts and part objects. Aborting an already aborted upload is idempotent. */
export async function abortUploadSession(
  db: Database,
  store: MediaStore,
  input: { projectId: string; uploadId: string; now?: Date },
): Promise<UploadSessionRecord> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const result = await db.transaction(async (tx) => {
    const row = await lockSessionForComplete(tx, db, input.projectId, input.uploadId);
    if (row.status === 'completed') throw new DomainError('CONFLICT', 'a completed upload cannot be aborted', { uploadId: input.uploadId });
    const parts = await tx.query<PartRow>('SELECT upload_id, part_no, byte_size, checksum, storage_key, created_at FROM upload_part WHERE upload_id = ?', [input.uploadId]);
    const keys = parts.rows.map((p) => p.storage_key).filter((k): k is string => typeof k === 'string');
    if (row.status === 'aborted') {
      return { upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord, keys };
    }
    await tx.query('UPDATE upload_session SET status = \'aborted\', updated_at = ? WHERE id = ?', [nowIso, input.uploadId]);
    await tx.query('DELETE FROM upload_part WHERE upload_id = ?', [input.uploadId]);
    return { upload: (await readUpload(tx, input.uploadId)) as UploadSessionRecord, keys };
  });
  for (const key of result.keys) await store.delete(key).catch(() => undefined);
  return result.upload;
}

// ---------- derivatives: thumbnails and playback proxies ----------

function normalizeDerivativeKind(value: unknown): DerivativeKind {
  if (value === 'thumbnail' || value === 'playback_proxy') return value;
  throw new DomainError('VALIDATION_FAILED', 'kind must be thumbnail or playback_proxy');
}

export async function createMediaDerivative(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: {
    projectId: string;
    mediaObjectId: string;
    kind: DerivativeKind;
    contentType: string;
    content: Uint8Array;
    width?: number | null;
    height?: number | null;
    now?: Date;
  },
): Promise<MediaDerivativeRecord> {
  const kind = normalizeDerivativeKind(input.kind);
  const contentType = normalizeContentType(input.contentType);
  if (!(input.content instanceof Uint8Array)) throw new DomainError('VALIDATION_FAILED', 'content must be bytes');
  if (input.content.byteLength === 0) throw new DomainError('VALIDATION_FAILED', 'content must not be empty');
  if (input.content.byteLength > MAX_DERIVATIVE_BYTES) {
    throw new DomainError('PAYLOAD_TOO_LARGE', 'derivative exceeds the maximum size', { maxBytes: MAX_DERIVATIVE_BYTES, actualBytes: input.content.byteLength });
  }
  if (kind === 'thumbnail' && !contentType.startsWith('image/')) {
    throw new DomainError('VALIDATION_FAILED', 'thumbnail contentType must be an image type');
  }
  if (kind === 'playback_proxy' && !contentType.startsWith('video/') && !contentType.startsWith('audio/')) {
    throw new DomainError('VALIDATION_FAILED', 'playback_proxy contentType must be video or audio');
  }
  for (const [field, value] of [['width', input.width], ['height', input.height]] as const) {
    if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) {
      throw new DomainError('VALIDATION_FAILED', field + ' must be a positive integer');
    }
  }
  const checksum = sha256Hex(input.content);
  const nowIso = (input.now ?? new Date()).toISOString();
  const derivativeId = randomUUID();
  const key = derivativeStorageKey(input.projectId, input.mediaObjectId, derivativeId);
  let written = false;
  try {
    return await db.transaction(async (tx) => {
      const media = await tx.query<{ id: string; kind: string }>('SELECT id, kind FROM media_object WHERE id = ? AND project_id = ?' + lockClause(db), [input.mediaObjectId, input.projectId]);
      const mediaRow = media.rows[0];
      if (!mediaRow) throw new DomainError('NOT_FOUND', 'media object not found', { mediaObjectId: input.mediaObjectId });
      const existing = await tx.query<{ id: string }>('SELECT id FROM media_derivative WHERE media_object_id = ? AND kind = ?', [input.mediaObjectId, kind]);
      if (existing.rows[0]) {
        throw new DomainError('CONFLICT', 'a ' + kind + ' already exists for this media object; derivatives are immutable', { mediaObjectId: input.mediaObjectId, kind, derivativeId: existing.rows[0].id });
      }
      await store.put(key, input.content);
      written = true;
      await tx.query(
        'INSERT INTO media_derivative (id, project_id, media_object_id, kind, content_type, byte_size, checksum, storage_key, width, height, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [derivativeId, input.projectId, input.mediaObjectId, kind, contentType, input.content.byteLength, checksum, key, input.width ?? null, input.height ?? null, actor.userId, nowIso],
      );
      await appendProjectEvent(tx, {
        projectId: input.projectId, type: 'media.derivative_created', actorUserId: actor.userId,
        payload: { derivativeId, mediaObjectId: input.mediaObjectId, kind, contentType, byteSize: input.content.byteLength, checksum }, now: new Date(nowIso),
      });
      const created = await tx.query<DerivativeRow>('SELECT id, project_id, media_object_id, kind, content_type, byte_size, checksum, storage_key, width, height, created_by, created_at FROM media_derivative WHERE id = ?', [derivativeId]);
      return mapDerivative(created.rows[0] as DerivativeRow);
    });
  } catch (error) {
    if (written) await store.delete(key).catch(() => undefined);
    throw error;
  }
}

export async function listMediaDerivatives(db: DbExecutor, projectId: string, mediaObjectId: string): Promise<MediaDerivativeRecord[]> {
  await requireProjectExists(db, projectId);
  const media = await db.query<{ id: string }>('SELECT id FROM media_object WHERE id = ? AND project_id = ?', [mediaObjectId, projectId]);
  if (!media.rows[0]) throw new DomainError('NOT_FOUND', 'media object not found', { mediaObjectId });
  const rows = await db.query<DerivativeRow>(
    'SELECT id, project_id, media_object_id, kind, content_type, byte_size, checksum, width, height, created_by, created_at FROM media_derivative WHERE project_id = ? AND media_object_id = ? ORDER BY kind ASC',
    [projectId, mediaObjectId],
  );
  return rows.rows.map(mapDerivative);
}

export async function getMediaDerivativeWithKey(db: DbExecutor, projectId: string, mediaObjectId: string, derivativeId: string): Promise<MediaDerivativeWithKey> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<DerivativeRow>('SELECT * FROM media_derivative WHERE id = ? AND media_object_id = ? AND project_id = ?', [derivativeId, mediaObjectId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'media derivative not found', { mediaObjectId, derivativeId });
  return { ...mapDerivative(row), storageKey: row.storage_key as string };
}

/** Helper for the route layer: upload plus the resulting media object metadata. */
export async function getUploadWithMedia(db: DbExecutor, projectId: string, uploadId: string): Promise<{ upload: UploadSessionRecord; media: MediaObjectRecord | null }> {
  const upload = await getUploadSession(db, projectId, uploadId);
  const media = upload.mediaObjectId ? await getMediaObject(db, projectId, upload.mediaObjectId) : null;
  return { upload, media };
}
