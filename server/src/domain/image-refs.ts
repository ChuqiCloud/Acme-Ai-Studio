import { randomUUID } from 'node:crypto';
import type { DbExecutor, Database } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';

export interface ShotImageRefRecord {
  id: string; projectId: string; shotId: string | null; slot: 'first_frame' | 'last_frame' | 'reference' | 'library';
  mediaObjectId: string; fileId: string | null; label: string; createdAt: string;
}
export interface ReferenceLibraryImage {
  id: string; projectId: string; mediaObjectId: string; fileId: string | null;
  label: string; tags: string[]; createdAt: string;
}
export const IMAGE_REF_SLOTS = ['first_frame', 'last_frame', 'reference', 'library'] as const;
export type ImageRefSlotName = (typeof IMAGE_REF_SLOTS)[number];

function parseTags(raw: unknown): string[] {
  let v: unknown = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { v = []; } }
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function iso(v: unknown): string { return v instanceof Date ? v.toISOString() : String(v ?? ''); }

export async function readShotImageRefs(db: DbExecutor, projectId: string, shotId?: string): Promise<{ refs: ShotImageRefRecord[]; library: ReferenceLibraryImage[] }> {
  const rows = await db.query<Record<string, unknown>>(
    'SELECT r.*, mo.file_id AS resolved_file_id FROM shot_image_ref r LEFT JOIN media_object mo ON mo.id = r.media_object_id WHERE r.project_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT 500',
    [projectId],
  );
  const refs: ShotImageRefRecord[] = [];
  const library: ReferenceLibraryImage[] = [];
  for (const r of rows.rows) {
    const slot = String(r.slot) as ImageRefSlotName;
    const rec: ShotImageRefRecord = {
      id: String(r.id), projectId: String(r.project_id), shotId: (r.shot_id as string | null) ?? null, slot,
      mediaObjectId: String(r.media_object_id), fileId: (r.file_id as string | null) ?? (r.resolved_file_id as string | null) ?? null,
      label: String(r.label ?? ''), createdAt: iso(r.created_at),
    };
    if (slot === 'library') {
      library.push({ id: rec.id, projectId: rec.projectId, mediaObjectId: rec.mediaObjectId, fileId: rec.fileId, label: rec.label, tags: parseTags(r.tags), createdAt: rec.createdAt });
    } else if (shotId === undefined || rec.shotId === shotId) {
      refs.push(rec);
    }
  }
  return { refs, library };
}

/**
 * Saves a generated media object into first_frame / last_frame / reference / library.
 * - first_frame on a shot: also adopts the matching ready image_candidate (when present) so the
 *   shot's active adopted first frame actually changes, not just a side-table note.
 * - first_frame / last_frame are singleton slots per shot: setting a new one replaces the previous record.
 */
export async function saveShotImageRefRecord(
  db: Database, actor: Actor, projectId: string,
  input: { shotId?: string | null; slot: string; mediaObjectId: string; fileId?: string | null; label?: string; tags?: string[] },
): Promise<{ ref: ShotImageRefRecord; adopted?: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (!(IMAGE_REF_SLOTS as readonly string[]).includes(input.slot)) {
    throw new DomainError('VALIDATION_FAILED', 'slot 必须是 first_frame/last_frame/reference/library', { code: 'IMAGE_REF_INVALID_SLOT' });
  }
  const slot = input.slot as ImageRefSlotName;
  const mediaId = String(input.mediaObjectId ?? '').trim();
  if (!mediaId) throw new DomainError('VALIDATION_FAILED', 'mediaObjectId is required');
  const mo = await db.query<{ id: string; file_id: string }>('SELECT id, file_id FROM media_object WHERE id = ? AND project_id = ?', [mediaId, projectId]);
  if (!mo.rows[0]) throw new DomainError('NOT_FOUND', '媒体不存在于当前项目', { mediaObjectId: mediaId });
  let shotId: string | null = typeof input.shotId === 'string' && input.shotId.trim() ? input.shotId.trim() : null;
  if (slot !== 'library') {
    if (!shotId) throw new DomainError('VALIDATION_FAILED', '设置首帧/尾帧/参考图时必须指定 shotId', { code: 'IMAGE_REF_SHOT_REQUIRED' });
    const shot = await db.query<{ id: string }>('SELECT id FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId]);
    if (!shot.rows[0]) throw new DomainError('NOT_FOUND', '镜头不存在于当前项目', { shotId });
  } else {
    shotId = null;
  }
  // Replace prior singleton first/last frame entries for this shot so there is one active record per slot.
  if ((slot === 'first_frame' || slot === 'last_frame') && shotId) {
    await db.query('DELETE FROM shot_image_ref WHERE project_id = ? AND shot_id = ? AND slot = ?', [projectId, shotId, slot]);
  }
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  const fileId = input.fileId ?? mo.rows[0].file_id;
  const tags = (Array.isArray(input.tags) ? input.tags : []).filter((t) => typeof t === 'string').slice(0, 12);
  await db.query(
    'INSERT INTO shot_image_ref (id, project_id, shot_id, slot, media_object_id, file_id, label, tags, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, projectId, shotId, slot, mediaId, fileId, String(input.label ?? '').slice(0, 200), JSON.stringify(tags), actor.userId, nowIso],
  );

  let adopted: boolean | undefined;
  if (slot === 'first_frame' && shotId) {
    // If this media belongs to a ready image_candidate, adopt it on the target shot when linked via shot_generation.
    const cand = await db.query<{ id: string; generation_id: string }>(
      "SELECT ic.id, ic.generation_id FROM image_candidate ic WHERE ic.project_id = ? AND ic.media_object_id = ? AND ic.status = 'ready' ORDER BY ic.created_at DESC LIMIT 1",
      [projectId, mediaId],
    );
    const c = cand.rows[0];
    if (c) {
      const link = await db.query<{ id: string }>('SELECT id FROM shot_generation WHERE shot_id = ? AND generation_id = ? AND project_id = ?', [shotId, c.generation_id, projectId]);
      if (link.rows[0]) {
        const { adoptShotCandidate } = await import('./shot-adoption.js');
        await adoptShotCandidate(db, actor, projectId, shotId, { candidateId: c.id, note: input.label || '设为分镜首帧' })
          .then(() => { adopted = true; })
          .catch((e) => { if (String(e?.code ?? '') === 'CONFLICT' || String(e?.message ?? '').includes('ADOPTION_UNCHANGED')) adopted = true; else throw e; });
      } else {
        adopted = false;
      }
    }
  }
  return { ref: { id, projectId, shotId, slot, mediaObjectId: mediaId, fileId, label: String(input.label ?? '').slice(0, 200), createdAt: nowIso }, ...(adopted !== undefined ? { adopted } : {}) };
}
