import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';
import { readImageGeneration, type ImageCandidateRecord, type ImageGenerationRecord } from './image-generation.js';
import { notifyVersionChangedAfterAdoption } from './review.js';

/**
 * P3-07 professional mode: shot-linked generations and the append-only adoption pointer.
 *
 * - A shot's generation history is every image generation linked through `shot_generation`,
 *   newest first. Candidates are never rewritten or removed; a failed candidate stays failed.
 * - Adopting a ready candidate only appends a new `shot_adoption` row. The latest row per shot is
 *   the edit pointer (the version on the timeline). Older rows stay in history, so "already
 *   adopted" and "replaced" are distinguishable from "review pending".
 * - A preview is a client-side selection of a candidate that was NOT adopted; nothing on the
 *   server changes when a user only previews. Only adoption writes state.
 */

export interface ShotAdoptionRecord {
  id: string;
  projectId: string;
  shotId: string;
  generationId: string;
  candidateId: string;
  sequence: number;
  previousAdoptionId: string | null;
  note: string;
  adoptedBy: string | null;
  createdAt: string;
}

export interface ShotCandidateRecord extends ImageCandidateRecord {
  generationId: string;
  /** 1-based version number across this shot's generation history, oldest first. */
  version: number;
  /** Number of candidates generated together in this generation (for variant labels). */
  variantCount: number;
  /** True for the generation a candidate belongs to. */
  operation: ImageGenerationRecord['operation'];
  prompt: string;
  route: ImageGenerationRecord['route'];
  generationStatus: ImageGenerationRecord['status'];
  generationCreatedAt: string;
  /** Current state of this candidate relative to the shot pointer. */
  reviewState: 'adopted' | 'pending' | 'replaced' | 'failed';
}

export interface ShotAdoptionState {
  shotId: string;
  projectId: string;
  current: ShotAdoptionRecord | null;
  history: ShotAdoptionRecord[];
  generations: Array<{ linkId: string; generationId: string; sequence: number; version: number; generation: ImageGenerationRecord }>;
  candidates: ShotCandidateRecord[];
  counts: { total: number; ready: number; pending: number; failed: number; adopted: number; unsaved: number };
}

interface AdoptionRow {
  id: string; project_id: string; shot_id: string; generation_id: string; candidate_id: string;
  sequence: number | string; previous_adoption_id: string | null; note: string;
  adopted_by: string | null; created_at: string | Date;
}

function iso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function mapAdoption(row: AdoptionRow): ShotAdoptionRecord {
  return {
    id: row.id, projectId: row.project_id, shotId: row.shot_id, generationId: row.generation_id,
    candidateId: row.candidate_id, sequence: Number(row.sequence), previousAdoptionId: row.previous_adoption_id,
    note: row.note, adoptedBy: row.adopted_by, createdAt: iso(row.created_at),
  };
}

async function requireShot(tx: DbExecutor, projectId: string, shotId: string): Promise<{ id: string; shotNo: number; title: string }> {
  const rows = await tx.query<{ id: string; shot_no: number | string; title: string }>('SELECT id, shot_no, title FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId]);
  const row = rows.rows[0];
  if (row === undefined) throw new DomainError('NOT_FOUND', 'shot not found in this project', { code: 'SHOT_NOT_FOUND', shotId });
  return { id: row.id, shotNo: Number(row.shot_no), title: row.title };
}

/**
 * Returns the effective adoption pointer and the append-only history of one shot.
 * The pointer is the row with the highest sequence; history is ordered oldest first.
 */
export async function getShotAdoptionState(db: DbExecutor, projectId: string, shotId: string): Promise<ShotAdoptionState> {
  const shot = await requireShot(db, projectId, shotId);
  void shot;
  const adoptionRows = await db.query<AdoptionRow>(
    'SELECT * FROM shot_adoption WHERE shot_id = ? AND project_id = ? ORDER BY sequence ASC',
    [shotId, projectId],
  );
  const history = adoptionRows.rows.map(mapAdoption);
  const current = history.length === 0 ? null : history[history.length - 1] ?? null;

  const links = await db.query<{ id: string; generation_id: string; sequence: number | string; created_at: string | Date }>(
    'SELECT id, generation_id, sequence, created_at FROM shot_generation WHERE shot_id = ? AND project_id = ? ORDER BY sequence ASC',
    [shotId, projectId],
  );
  // Version numbers are assigned oldest generation first so V1 is the first thing generated for the shot.
  const generations: ShotAdoptionState['generations'] = [];
  const candidates: ShotCandidateRecord[] = [];
  for (let i = 0; i < links.rows.length; i += 1) {
    const link = links.rows[i]!;
    const generation = await readImageGeneration(db, projectId, link.generation_id);
    if (generation === null) continue;
    const version = generations.length + 1;
    generations.push({ linkId: link.id, generationId: generation.id, sequence: Number(link.sequence), version, generation });
    for (const candidate of generation.candidates) {
      let reviewState: ShotCandidateRecord['reviewState'];
      if (candidate.status === 'failed') reviewState = 'failed';
      else if (candidate.status !== 'ready') reviewState = 'pending';
      else if (current !== null && current.candidateId === candidate.id) reviewState = 'adopted';
      else if (history.some((row) => row.candidateId === candidate.id)) reviewState = 'replaced';
      else reviewState = 'pending';
      candidates.push({
        ...candidate,
        version,
        variantCount: generation.candidates.length,
        operation: generation.operation,
        prompt: generation.prompt,
        route: generation.route,
        generationStatus: generation.status,
        generationCreatedAt: generation.createdAt,
        reviewState,
      });
    }
  }
  const ready = candidates.filter((c) => c.status === 'ready').length;
  const pending = candidates.filter((c) => c.status === 'pending').length;
  const failed = candidates.filter((c) => c.status === 'failed').length;
  const adopted = candidates.filter((c) => c.reviewState === 'adopted').length;
  // "unsaved" counts ready candidates that are not (and were never) adopted: what a reviewer still needs to decide.
  const unsaved = candidates.filter((c) => c.status === 'ready' && !history.some((row) => row.candidateId === c.id)).length;
  return {
    shotId, projectId, current, history, generations, candidates,
    counts: { total: candidates.length, ready, pending, failed, adopted, unsaved },
  };
}

export interface ProShotState extends ShotAdoptionState {
  shotNo: number;
  title: string;
  shotStatus: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  lockVersion: number;
  updatedAt: string;
}

/** One listing call for the professional mode: every shot with its candidates and adoption pointer. */
export async function listProShots(db: DbExecutor, actor: Actor, projectId: string): Promise<{ shots: ProShotState[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<{
    id: string; shot_no: number | string; title: string; status: string; shot_size: string | null;
    camera_move: string | null; duration_frames: number | string; lock_version: number | string; updated_at: string | Date;
  }>('SELECT id, shot_no, title, status, shot_size, camera_move, duration_frames, lock_version, updated_at FROM shot WHERE project_id = ? ORDER BY shot_no ASC, id ASC', [projectId]);
  const shots: ProShotState[] = [];
  for (const row of rows.rows) {
    const state = await getShotAdoptionState(db, projectId, row.id);
    shots.push({
      ...state,
      shotNo: Number(row.shot_no), title: row.title, shotStatus: row.status, shotSize: row.shot_size,
      cameraMove: row.camera_move, durationFrames: Number(row.duration_frames), lockVersion: Number(row.lock_version),
      updatedAt: iso(row.updated_at),
    });
  }
  return { shots };
}

export interface AdoptCandidateInput {
  candidateId: unknown;
  note?: unknown;
  /** When the caller last read the shot, the adopt is refused if the pointer moved meanwhile. */
  expectedAdoptionId?: unknown;
  now?: Date;
}

export interface AdoptCandidateResult {
  adoption: ShotAdoptionRecord;
  previous: ShotAdoptionRecord | null;
  state: ShotAdoptionState;
}

/**
 * Adopts one ready candidate for a shot: validates that the candidate belongs to a generation
 * linked to this shot and to this project, is ready, and appends a new adoption row. Adopting
 * the current pointer again is refused with ADOPTION_UNCHANGED so a double click cannot append
 * duplicate history. Adopting moves only the pointer; no earlier row changes.
 */
export async function adoptShotCandidate(
  db: Database,
  actor: Actor,
  projectId: string,
  shotId: string,
  input: AdoptCandidateInput,
): Promise<AdoptCandidateResult> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (typeof input.candidateId !== 'string' || input.candidateId.trim().length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'candidateId is required', { field: 'candidateId' });
  }
  const candidateId = input.candidateId.trim();
  const note = input.note === undefined ? '' : typeof input.note === 'string' ? input.note.trim() : null;
  if (note === null || note.length > 500) throw new DomainError('VALIDATION_FAILED', 'note must be a string of at most 500 characters', { field: 'note' });
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const shot = await requireShot(tx, projectId, shotId);
    const candidateRows = await tx.query<{
      id: string; generation_id: string; project_id: string; status: string; media_object_id: string | null;
    }>('SELECT id, generation_id, project_id, status, media_object_id FROM image_candidate WHERE id = ? AND project_id = ?', [candidateId, projectId]);
    const candidate = candidateRows.rows[0];
    if (candidate === undefined) throw new DomainError('NOT_FOUND', 'candidate not found in this project', { candidateId });
    const linked = await tx.query<{ id: string }>('SELECT id FROM shot_generation WHERE shot_id = ? AND generation_id = ? AND project_id = ?', [shotId, candidate.generation_id, projectId]);
    if (linked.rows.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'candidate does not belong to a generation of this shot', { code: 'CANDIDATE_NOT_IN_SHOT', candidateId, shotId });
    }
    if (candidate.status !== 'ready' || candidate.media_object_id === null) {
      throw new DomainError('VALIDATION_FAILED', 'only a ready candidate can be adopted', { code: 'CANDIDATE_NOT_READY', candidateId, status: candidate.status });
    }
    const existing = await tx.query<AdoptionRow>('SELECT * FROM shot_adoption WHERE shot_id = ? AND project_id = ? ORDER BY sequence DESC', [shotId, projectId]);
    const previous = existing.rows[0] === undefined ? null : mapAdoption(existing.rows[0]);
    if (input.expectedAdoptionId !== undefined) {
      if (input.expectedAdoptionId !== null && typeof input.expectedAdoptionId !== 'string') {
        throw new DomainError('VALIDATION_FAILED', 'expectedAdoptionId must be a string or null', { field: 'expectedAdoptionId' });
      }
      const expected = input.expectedAdoptionId === null || input.expectedAdoptionId.length === 0 ? null : input.expectedAdoptionId;
      if ((previous?.id ?? null) !== expected) {
        throw new DomainError('CONFLICT', 'the shot adoption pointer changed since you last read it', {
          code: 'ADOPTION_CONFLICT', expected, current: previous?.id ?? null,
        });
      }
    }
    if (previous !== null && previous.candidateId === candidateId) {
      throw new DomainError('CONFLICT', 'this candidate is already the adopted version of the shot', {
        code: 'ADOPTION_UNCHANGED', candidateId, adoptionId: previous.id,
      });
    }
    const adoptionId = randomUUID();
    const sequence = (previous?.sequence ?? 0) + 1;
    await tx.query(
      'INSERT INTO shot_adoption (id, project_id, shot_id, generation_id, candidate_id, sequence, previous_adoption_id, note, adopted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [adoptionId, projectId, shotId, candidate.generation_id, candidateId, sequence, previous?.id ?? null, note, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId,
      type: previous === null ? 'shot.candidate_adopted' : 'shot.candidate_replaced',
      actorUserId: actor.userId,
      payload: {
        shotId, shotNo: shot.shotNo, generationId: candidate.generation_id, candidateId,
        adoptionId, sequence, previousAdoptionId: previous?.id ?? null, previousCandidateId: previous?.candidateId ?? null,
      },
      now,
    });
    // Tell the latest assigned reviewer that the shot version moved; the notification carries ids
    // and version numbers only, so an old decision can never be applied to this new version.
    const versionRows = await tx.query<{ generation_id: string }>(
      'SELECT generation_id FROM shot_generation WHERE shot_id = ? AND project_id = ? ORDER BY sequence ASC', [shotId, projectId],
    );
    const candidateVersion = Math.max(1, versionRows.rows.findIndex((r) => r.generation_id === candidate.generation_id) + 1);
    await notifyVersionChangedAfterAdoption(tx, {
      projectId, shotId, shotNo: shot.shotNo, candidateId, candidateVersion,
      previousCandidateId: previous?.candidateId ?? null, adoptionId, actorUserId: actor.userId, now,
    });
    const state = await getShotAdoptionState(tx, projectId, shotId);
    const adoption = state.history.find((row) => row.id === adoptionId) ?? null;
    if (adoption === null) throw new DomainError('INTERNAL_ERROR', 'adoption row was not returned');
    return { adoption, previous, state };
  });
}
