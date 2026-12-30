import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';

/**
 * P3-08 rough cut timeline: append-only cut revisions holding ordered, trimmed clips and
 * subtitle cues.
 *
 * - A cut revision is an immutable full snapshot. Editing the timeline appends the next
 *   revision (revision_no + 1); earlier revisions are never rewritten, so any past cut can be
 *   re-opened and re-exported.
 * - A clip carries its own shot_no snapshot, separate from clip_order (timeline position):
 *   reordering clips never renumbers shots, and shot numbers stay stable across revisions.
 * - Times are integer frames at a rational fps (fps_num / fps_den). Ranges are half-open
 *   [start, end). Source shortage (source shorter than the target duration) is explicit:
 *   the caller must choose 'hold' (freeze the last frame) or 'shorten' (deliver the shorter
 *   clip); nothing is auto-extended or auto-sped.
 * - A subtitle cue is either clip-scoped (frames relative to its clip, so it follows the clip
 *   when reordered) or sequence-scoped (absolute frames in the timeline). SRT milliseconds are
 *   derived once, at export time, straight from integer frames.
 */

export interface CutClipRecord {
  id: string;
  revisionId: string;
  shotId: string;
  candidateId: string | null;
  /** Direct media_object binding from cut_clip_media (video take or still image); null for candidate/placeholder clips. */
  mediaObjectId?: string | null;
  sourceKind?: 'image' | 'video' | null;
  shotNo: number;
  title: string;
  clipOrder: number;
  inFrame: number;
  outFrame: number;
  holdFrames: number;
  durationFrames: number;
  targetInFrame: number;
  targetOutFrame: number;
  shortageFrames: number;
}

export interface CutCueRecord {
  id: string;
  revisionId: string;
  clipId: string | null;
  scope: 'clip' | 'sequence';
  startFrame: number;
  endFrame: number;
  text: string;
  language: string;
}

export interface CutRevisionRecord {
  id: string;
  projectId: string;
  revisionNo: number;
  parentRevisionId: string | null;
  note: string;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  createdBy: string | null;
  createdAt: string;
  clips: CutClipRecord[];
  cues: CutCueRecord[];
}

export interface CutRevisionSummary {
  id: string;
  revisionNo: number;
  parentRevisionId: string | null;
  note: string;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  clipCount: number;
  cueCount: number;
  createdAt: string;
}

export interface CutClipInput {
  key?: unknown;
  shotId?: unknown;
  candidateId?: unknown;
  /** Optional media_object id (video take or image) to place on the timeline via cut_clip_media. */
  mediaObjectId?: unknown;
  inFrame?: unknown;
  outFrame?: unknown;
  durationFrames?: unknown;
  shortageAction?: unknown;
}

export interface CutCueInput {
  scope?: unknown;
  clipKey?: unknown;
  startFrame?: unknown;
  endFrame?: unknown;
  text?: unknown;
  language?: unknown;
}

export interface CreateCutRevisionInput {
  parentRevisionId?: unknown;
  note?: unknown;
  fpsNum?: unknown;
  fpsDen?: unknown;
  clips?: unknown;
  cues?: unknown;
  now?: Date;
}

interface RevisionRow {
  id: string; project_id: string; revision_no: number | string; parent_revision_id: string | null;
  note: string; fps_num: number | string; fps_den: number | string; total_frames: number | string;
  created_by: string | null; created_at: string | Date;
}

interface ClipRow {
  id: string; revision_id: string; shot_id: string; candidate_id: string | null; shot_no: number | string;
  title: string; clip_order: number | string; in_frame: number | string; out_frame: number | string;
  hold_frames: number | string; duration_frames: number | string; target_in_frame: number | string;
  target_out_frame: number | string; shortage_frames: number | string;
}

interface CueRow {
  id: string; revision_id: string; clip_id: string | null; scope: 'clip' | 'sequence';
  start_frame: number | string; end_frame: number | string; text: string; language: string;
}

const MAX_CLIPS = 500;
const MAX_CUES = 2000;
const MAX_CUE_TEXT = 500;
const MAX_NOTE = 500;
const MAX_LANGUAGE = 20;

function iso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function toNumber(value: unknown): number {
  return Number(value ?? 0);
}

function mapClip(row: ClipRow): CutClipRecord {
  return {
    id: row.id, revisionId: row.revision_id, shotId: row.shot_id, candidateId: row.candidate_id,
    shotNo: toNumber(row.shot_no), title: row.title, clipOrder: toNumber(row.clip_order),
    inFrame: toNumber(row.in_frame), outFrame: toNumber(row.out_frame), holdFrames: toNumber(row.hold_frames),
    durationFrames: toNumber(row.duration_frames), targetInFrame: toNumber(row.target_in_frame),
    targetOutFrame: toNumber(row.target_out_frame), shortageFrames: toNumber(row.shortage_frames),
  };
}

function mapCue(row: CueRow): CutCueRecord {
  return {
    id: row.id, revisionId: row.revision_id, clipId: row.clip_id, scope: row.scope,
    startFrame: toNumber(row.start_frame), endFrame: toNumber(row.end_frame), text: row.text, language: row.language,
  };
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function intField(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!isInt(value) || value < min || value > max) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be an integer ' + min + '..' + max, { code: 'CUT_INVALID', field });
  }
  return value;
}

async function readClips(db: DbExecutor, revisionId: string): Promise<CutClipRecord[]> {
  const rows = await db.query<ClipRow>('SELECT * FROM cut_clip WHERE revision_id = ? ORDER BY clip_order ASC', [revisionId]);
  const mapped = rows.rows.map(mapClip);
  if (mapped.length === 0) return mapped;
  const links = await db.query<{ clip_id: string; media_object_id: string; source_kind: string }>(
    'SELECT clip_id, media_object_id, source_kind FROM cut_clip_media WHERE clip_id IN (SELECT id FROM cut_clip WHERE revision_id = ?)',
    [revisionId],
  );
  const byClip = new Map(links.rows.map((l) => [l.clip_id, l]));
  for (const clip of mapped) {
    const link = byClip.get(clip.id);
    clip.mediaObjectId = link?.media_object_id ?? null;
    clip.sourceKind = link?.source_kind === 'video' ? 'video' : link?.source_kind === 'image' ? 'image' : null;
  }
  return mapped;
}

async function readCues(db: DbExecutor, revisionId: string): Promise<CutCueRecord[]> {
  const rows = await db.query<CueRow>('SELECT * FROM cut_cue WHERE revision_id = ? ORDER BY start_frame ASC, end_frame ASC, id ASC', [revisionId]);
  return rows.rows.map(mapCue);
}

async function readRevision(db: DbExecutor, projectId: string, revisionId: string): Promise<CutRevisionRecord | null> {
  const rows = await db.query<RevisionRow>('SELECT * FROM cut_revision WHERE id = ? AND project_id = ?', [revisionId, projectId]);
  const row = rows.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id, projectId: row.project_id, revisionNo: toNumber(row.revision_no), parentRevisionId: row.parent_revision_id,
    note: row.note, fpsNum: toNumber(row.fps_num), fpsDen: toNumber(row.fps_den), totalFrames: toNumber(row.total_frames),
    createdBy: row.created_by, createdAt: iso(row.created_at),
    clips: await readClips(db, row.id), cues: await readCues(db, row.id),
  };
}

export async function listCutRevisions(db: DbExecutor, projectId: string): Promise<CutRevisionSummary[]> {
  const rows = await db.query<{
    id: string; revision_no: number | string; parent_revision_id: string | null; note: string;
    fps_num: number | string; fps_den: number | string; total_frames: number | string; created_at: string | Date;
    clip_count: number | string; cue_count: number | string;
  }>(
    'SELECT r.id, r.revision_no, r.parent_revision_id, r.note, r.fps_num, r.fps_den, r.total_frames, r.created_at, ' +
      '(SELECT COUNT(*) FROM cut_clip c WHERE c.revision_id = r.id) AS clip_count, ' +
      '(SELECT COUNT(*) FROM cut_cue q WHERE q.revision_id = r.id) AS cue_count ' +
      'FROM cut_revision r WHERE r.project_id = ? ORDER BY r.revision_no DESC',
    [projectId],
  );
  return rows.rows.map((row) => ({
    id: row.id, revisionNo: toNumber(row.revision_no), parentRevisionId: row.parent_revision_id, note: row.note,
    fpsNum: toNumber(row.fps_num), fpsDen: toNumber(row.fps_den), totalFrames: toNumber(row.total_frames),
    clipCount: toNumber(row.clip_count), cueCount: toNumber(row.cue_count), createdAt: iso(row.created_at),
  }));
}

export async function getCutRevision(db: DbExecutor, projectId: string, revisionId: string): Promise<CutRevisionRecord> {
  const revision = await readRevision(db, projectId, revisionId);
  if (revision === null) throw new DomainError('NOT_FOUND', 'cut revision not found in this project', { code: 'CUT_REVISION_NOT_FOUND', revisionId });
  return revision;
}

export async function getLatestCutRevision(db: DbExecutor, projectId: string): Promise<CutRevisionRecord | null> {
  const rows = await db.query<{ id: string }>('SELECT id FROM cut_revision WHERE project_id = ? ORDER BY revision_no DESC LIMIT 1', [projectId]);
  const row = rows.rows[0];
  if (row === undefined) return null;
  return readRevision(db, projectId, row.id);
}

export async function getCutState(db: DbExecutor, actor: Actor, projectId: string): Promise<{ revision: CutRevisionRecord | null; revisions: CutRevisionSummary[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const revision = await getLatestCutRevision(db, projectId);
  const revisions = await listCutRevisions(db, projectId);
  return { revision, revisions };
}

export async function createCutRevision(
  db: Database,
  actor: Actor,
  projectId: string,
  input: CreateCutRevisionInput,
): Promise<CutRevisionRecord> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const note = input.note === undefined ? '' : typeof input.note === 'string' ? input.note.trim() : null;
  if (note === null || note.length > MAX_NOTE) {
    throw new DomainError('VALIDATION_FAILED', 'note must be a string of at most ' + MAX_NOTE + ' characters', { code: 'CUT_INVALID', field: 'note' });
  }
  const fpsNum = input.fpsNum === undefined ? 25 : intField(input.fpsNum, 'fpsNum', 1, 1000);
  const fpsDen = input.fpsDen === undefined ? 1 : intField(input.fpsDen, 'fpsDen', 1, 1000);
  if (!Array.isArray(input.clips) || input.clips.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'clips must contain at least one clip', { code: 'CUT_INVALID', field: 'clips' });
  }
  const clipsInput: unknown[] = input.clips;
  if (clipsInput.length > MAX_CLIPS) {
    throw new DomainError('VALIDATION_FAILED', 'too many clips (max ' + MAX_CLIPS + ')', { code: 'CUT_INVALID', field: 'clips' });
  }
  const cuesInput = input.cues === undefined ? [] : input.cues;
  if (!Array.isArray(cuesInput) || cuesInput.length > MAX_CUES) {
    throw new DomainError('VALIDATION_FAILED', 'cues must be an array of at most ' + MAX_CUES + ' entries', { code: 'CUT_INVALID', field: 'cues' });
  }
  if (input.parentRevisionId !== undefined && input.parentRevisionId !== null && typeof input.parentRevisionId !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'parentRevisionId must be a string or null', { code: 'CUT_INVALID', field: 'parentRevisionId' });
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const locked = await tx.query<{ id: string; revision_no: number | string }>(
      'SELECT id, revision_no FROM cut_revision WHERE project_id = ? ORDER BY revision_no DESC LIMIT 1',
      [projectId],
    );
    const latest = locked.rows[0];
    if (input.parentRevisionId !== undefined) {
      const expected = input.parentRevisionId ?? null;
      const actual = latest?.id ?? null;
      if (expected !== actual) {
        throw new DomainError('CONFLICT', 'the cut timeline changed since it was loaded', {
          code: 'CUT_CONFLICT', expectedRevisionId: expected, currentRevisionId: actual,
        });
      }
    }
    const revisionNo = (latest === undefined ? 0 : toNumber(latest.revision_no)) + 1;
    const revisionId = randomUUID();

    // Normalize clips in timeline order and assign absolute target positions.
    const shotCache = new Map<string, { id: string; shotNo: number; title: string; durationFrames: number }>();
    const prepared: Array<CutClipRecord> = [];
    const clipMediaLinks: Array<{ clipId: string; media: { mediaObjectId: string; kind: 'image' | 'video'; durationFrames: number | null }; projectId: string; nowIso: string }> = [];
    const keyToClip = new Map<string, { id: string; durationFrames: number; targetInFrame: number }>();
    let cursor = 0;
    for (let i = 0; i < clipsInput.length; i += 1) {
      const raw = clipsInput[i] as CutClipInput;
      if (typeof raw !== 'object' || raw === null) {
        throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' must be an object', { code: 'CUT_INVALID', field: 'clips[' + i + ']' });
      }
      if (typeof raw.shotId !== 'string' || raw.shotId.trim().length === 0) {
        throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' shotId is required', { code: 'CUT_INVALID', field: 'clips[' + i + '].shotId' });
      }
      const shotId = raw.shotId.trim();
      let shot = shotCache.get(shotId);
      if (shot === undefined) {
        const rows = await tx.query<{ id: string; shot_no: number | string; title: string; duration_frames: number | string }>(
          'SELECT id, shot_no, title, duration_frames FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId],
        );
        const row = rows.rows[0];
        if (row === undefined) {
          throw new DomainError('NOT_FOUND', 'clip ' + i + ' refers to a shot not in this project', { code: 'CUT_SHOT_NOT_FOUND', shotId, index: i });
        }
        shot = { id: row.id, shotNo: toNumber(row.shot_no), title: row.title, durationFrames: toNumber(row.duration_frames) };
        shotCache.set(shotId, shot);
      }
      // Optional media object binding (video take from cut_clip_media, or an image media_object).
      let boundMedia: { mediaObjectId: string; kind: 'image' | 'video'; durationFrames: number | null } | null = null;
      if (raw.mediaObjectId !== undefined && raw.mediaObjectId !== null) {
        if (typeof raw.mediaObjectId !== 'string' || raw.mediaObjectId.trim().length === 0) {
          throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' mediaObjectId must be a non-empty string', { code: 'CUT_INVALID', field: 'clips[' + i + '].mediaObjectId' });
        }
        const mRows = await tx.query<{ id: string; kind: string; duration_ms: number | string | null }>(
          'SELECT id, kind, duration_ms FROM media_object WHERE id = ? AND project_id = ?',
          [raw.mediaObjectId.trim(), projectId],
        );
        const mRow = mRows.rows[0];
        if (mRow === undefined || (mRow.kind !== 'video' && mRow.kind !== 'image')) {
          throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' mediaObjectId must reference an image or video media_object in this project', {
            code: 'CUT_MEDIA_INVALID', index: i, mediaObjectId: raw.mediaObjectId,
          });
        }
        const durMs = mRow.duration_ms === null ? null : Number(mRow.duration_ms);
        const durFrames = durMs !== null && durMs > 0 ? Math.max(1, Math.round((durMs * fpsNum) / (1000 * fpsDen))) : null;
        boundMedia = { mediaObjectId: mRow.id, kind: mRow.kind, durationFrames: durFrames };
      }
      if (boundMedia !== null && raw.candidateId !== undefined && raw.candidateId !== null) {
        throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' must name either candidateId or mediaObjectId, not both', { code: 'CUT_INVALID', index: i });
      }
      // For video bound via mediaObjectId, inFrame/outFrame are measured in timeline-frame-equivalent units
      // (source seconds = frame * fpsDen / fpsNum); media_object.duration_ms may be null for collected vendor
      // MP4s, so also allow explicit outFrame beyond the nominal duration (probed by ffprobe at render time).
      const sourceCapacity = boundMedia !== null && boundMedia.kind === 'video'
        ? Math.max(boundMedia.durationFrames ?? 0, raw.outFrame !== undefined ? intField(raw.outFrame, 'clips[' + i + '].outFrame', 1) : 0, raw.durationFrames !== undefined ? Number(raw.durationFrames) : 0, shot.durationFrames)
        : boundMedia !== null && boundMedia.kind === 'image' && raw.candidateId === undefined
          ? Math.max(shot.durationFrames, raw.durationFrames !== undefined ? Number(raw.durationFrames) : 0, raw.outFrame !== undefined ? Number(raw.outFrame) : 0)
          : shot.durationFrames;
      const inFrame = raw.inFrame === undefined ? 0 : intField(raw.inFrame, 'clips[' + i + '].inFrame', 0);
      const outFrameInput = raw.outFrame === undefined
        ? (boundMedia !== null && boundMedia.kind === 'video' && boundMedia.durationFrames === null
            ? (raw.durationFrames !== undefined ? intField(raw.durationFrames, 'clips[' + i + '].durationFrames', 1) : sourceCapacity)
            : sourceCapacity)
        : intField(raw.outFrame, 'clips[' + i + '].outFrame', 0);
      if (inFrame >= sourceCapacity || outFrameInput > sourceCapacity || outFrameInput <= inFrame) {
        throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' source range [' + inFrame + ', ' + outFrameInput + ') must be inside 0..' + sourceCapacity, {
          code: 'CUT_TRIM_OUT_OF_RANGE', shotId, index: i, sourceFrames: sourceCapacity,
        });
      }
      const desired = raw.durationFrames === undefined ? shot.durationFrames : intField(raw.durationFrames, 'clips[' + i + '].durationFrames', 1, 1_000_000);
      const sourceFrames = outFrameInput - inFrame;
      let finalOut: number;
      let holdFrames = 0;
      let durationFrames: number;
      let shortageFrames = 0;
      if (sourceFrames >= desired) {
        finalOut = inFrame + desired;
        durationFrames = desired;
      } else {
        shortageFrames = desired - sourceFrames;
        const action = raw.shortageAction;
        if (action === 'hold') {
          finalOut = outFrameInput;
          holdFrames = shortageFrames;
          durationFrames = desired;
        } else if (action === 'shorten') {
          finalOut = outFrameInput;
          durationFrames = sourceFrames;
        } else {
          throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' source is ' + shortageFrames + ' frames short of the target duration; choose hold or shorten', {
            code: 'CUT_SHORTAGE_UNRESOLVED', shotId, index: i, shortageFrames, sourceFrames, targetFrames: desired,
          });
        }
      }
      let candidateId: string | null = null;
      if (raw.candidateId !== undefined && raw.candidateId !== null) {
        if (typeof raw.candidateId !== 'string' || raw.candidateId.trim().length === 0) {
          throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' candidateId must be a non-empty string', { code: 'CUT_INVALID', field: 'clips[' + i + '].candidateId' });
        }
        candidateId = raw.candidateId.trim();
        const cand = await tx.query<{ status: string }>(
          'SELECT ic.status FROM image_candidate ic JOIN image_generation ig ON ig.id = ic.generation_id ' +
            'JOIN shot_generation sg ON sg.generation_id = ig.id ' +
            'WHERE ic.id = ? AND ic.project_id = ? AND sg.shot_id = ? AND sg.project_id = ?',
          [candidateId, projectId, shotId, projectId],
        );
        const candRow = cand.rows[0];
        if (candRow === undefined) {
          throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' candidate is not linked to this shot', { code: 'CANDIDATE_NOT_IN_SHOT', candidateId, shotId });
        }
        if (candRow.status !== 'ready') {
          throw new DomainError('VALIDATION_FAILED', 'clip ' + i + ' candidate is not ready', { code: 'CANDIDATE_NOT_READY', candidateId, status: candRow.status });
        }
      }
      const clipId = randomUUID();
      if (boundMedia !== null) clipMediaLinks.push({ clipId, media: boundMedia, projectId, nowIso });
      const targetInFrame = cursor;
      const targetOutFrame = cursor + durationFrames;
      cursor = targetOutFrame;
      const key = typeof raw.key === 'string' && raw.key.trim().length > 0 ? raw.key.trim() : clipId;
      if (keyToClip.has(key)) {
        throw new DomainError('VALIDATION_FAILED', 'duplicate clip key ' + key, { code: 'CUT_INVALID', field: 'clips[' + i + '].key' });
      }
      keyToClip.set(key, { id: clipId, durationFrames, targetInFrame });
      prepared.push({
        id: clipId, revisionId, shotId, candidateId, shotNo: shot.shotNo, title: shot.title, clipOrder: i + 1,
        inFrame, outFrame: finalOut, holdFrames, durationFrames, targetInFrame, targetOutFrame, shortageFrames,
      });
    }
    const totalFrames = cursor;

    const cueRows: CutCueRecord[] = [];
    for (let i = 0; i < cuesInput.length; i += 1) {
      const raw = cuesInput[i] as CutCueInput;
      if (typeof raw !== 'object' || raw === null) {
        throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' must be an object', { code: 'CUT_INVALID', field: 'cues[' + i + ']' });
      }
      const scope = raw.scope;
      if (scope !== 'clip' && scope !== 'sequence') {
        throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' scope must be clip or sequence', { code: 'CUT_INVALID', field: 'cues[' + i + '].scope' });
      }
      if (typeof raw.text !== 'string' || raw.text.trim().length === 0 || raw.text.length > MAX_CUE_TEXT || /[\r\n]/.test(raw.text)) {
        throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' text must be a single line of 1..' + MAX_CUE_TEXT + ' characters', { code: 'CUT_INVALID', field: 'cues[' + i + '].text' });
      }
      const language = raw.language === undefined ? 'zh' : typeof raw.language === 'string' && raw.language.trim().length > 0 && raw.language.trim().length <= MAX_LANGUAGE ? raw.language.trim() : null;
      if (language === null) {
        throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' language is invalid', { code: 'CUT_INVALID', field: 'cues[' + i + '].language' });
      }
      const startFrame = intField(raw.startFrame, 'cues[' + i + '].startFrame', 0);
      const endFrame = intField(raw.endFrame, 'cues[' + i + '].endFrame', 1);
      if (endFrame <= startFrame) {
        throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' endFrame must be greater than startFrame', { code: 'CUT_INVALID', field: 'cues[' + i + '].endFrame' });
      }
      let clipId: string | null = null;
      if (scope === 'clip') {
        if (typeof raw.clipKey !== 'string' || raw.clipKey.trim().length === 0) {
          throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' clipKey is required for a clip-scoped cue', { code: 'CUT_INVALID', field: 'cues[' + i + '].clipKey' });
        }
        const bound = keyToClip.get(raw.clipKey.trim());
        if (bound === undefined) {
          throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' refers to an unknown clipKey', { code: 'CUT_CUE_CLIP_NOT_FOUND', index: i, clipKey: raw.clipKey });
        }
        if (endFrame > bound.durationFrames) {
          throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' exceeds its clip (' + bound.durationFrames + ' frames)', { code: 'CUT_CUE_OUT_OF_RANGE', index: i, clipFrames: bound.durationFrames });
        }
        clipId = bound.id;
      } else if (endFrame > totalFrames) {
        throw new DomainError('VALIDATION_FAILED', 'cue ' + i + ' exceeds the timeline (' + totalFrames + ' frames)', { code: 'CUT_CUE_OUT_OF_RANGE', index: i, totalFrames });
      }
      cueRows.push({
        id: randomUUID(), revisionId, clipId, scope, startFrame, endFrame, text: raw.text.trim(), language,
      });
    }

    await tx.query(
      'INSERT INTO cut_revision (id, project_id, revision_no, parent_revision_id, note, fps_num, fps_den, total_frames, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [revisionId, projectId, revisionNo, latest?.id ?? null, note, fpsNum, fpsDen, totalFrames, actor.userId, nowIso],
    );
    for (const clip of prepared) {
      await tx.query(
        'INSERT INTO cut_clip (id, revision_id, project_id, shot_id, candidate_id, shot_no, title, clip_order, in_frame, out_frame, hold_frames, duration_frames, target_in_frame, target_out_frame, shortage_frames, created_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [clip.id, revisionId, projectId, clip.shotId, clip.candidateId, clip.shotNo, clip.title, clip.clipOrder, clip.inFrame, clip.outFrame, clip.holdFrames, clip.durationFrames, clip.targetInFrame, clip.targetOutFrame, clip.shortageFrames, nowIso],
      );
    }
    for (const link of clipMediaLinks) {
      const mRows = await tx.query<{ storage_key: string | null; content_type: string }>(
        'SELECT pf.storage_key AS storage_key, COALESCE(mo.content_type, pf.content_type) AS content_type FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.id = ?',
        [link.media.mediaObjectId],
      );
      const m = mRows.rows[0];
      if (m) {
        await tx.query(
          'INSERT INTO cut_clip_media (clip_id, project_id, media_object_id, source_kind, storage_key, content_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [link.clipId, projectId, link.media.mediaObjectId, link.media.kind, m.storage_key, m.content_type, link.nowIso],
        );
      }
    }
    for (const cue of cueRows) {
      await tx.query(
        'INSERT INTO cut_cue (id, revision_id, project_id, clip_id, scope, start_frame, end_frame, text, language, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [cue.id, revisionId, projectId, cue.clipId, cue.scope, cue.startFrame, cue.endFrame, cue.text, cue.language, nowIso],
      );
    }
    await appendProjectEvent(tx, {
      projectId, type: 'cut.revision_saved', actorUserId: actor.userId,
      payload: { revisionId, revisionNo, parentRevisionId: latest?.id ?? null, clipCount: prepared.length, cueCount: cueRows.length, totalFrames, fpsNum, fpsDen },
      now: new Date(nowIso),
    });
    const created = await readRevision(tx, projectId, revisionId);
    if (created === null) throw new DomainError('INTERNAL_ERROR', 'cut revision could not be read back after insert', { revisionId });
    return created;
  });
}

export interface ResolvedCue {
  id: string;
  scope: 'clip' | 'sequence';
  clipId: string | null;
  clipOrder: number | null;
  /** Absolute half-open frame range in the sequence; clip-scoped cues follow their clip. */
  sequenceStartFrame: number;
  sequenceEndFrame: number;
  text: string;
  language: string;
}

/** Resolves every cue to absolute sequence frames, ordered by start then end. */
export function resolveCues(revision: CutRevisionRecord): ResolvedCue[] {
  const clipById = new Map(revision.clips.map((clip) => [clip.id, clip]));
  const resolved = revision.cues.map((cue): ResolvedCue => {
    if (cue.scope === 'clip') {
      const clip = cue.clipId === null ? undefined : clipById.get(cue.clipId);
      const base = clip?.targetInFrame ?? 0;
      return {
        id: cue.id, scope: cue.scope, clipId: cue.clipId, clipOrder: clip?.clipOrder ?? null,
        sequenceStartFrame: base + cue.startFrame, sequenceEndFrame: base + cue.endFrame, text: cue.text, language: cue.language,
      };
    }
    return {
      id: cue.id, scope: cue.scope, clipId: null, clipOrder: null,
      sequenceStartFrame: cue.startFrame, sequenceEndFrame: cue.endFrame, text: cue.text, language: cue.language,
    };
  });
  resolved.sort((a, b) => a.sequenceStartFrame - b.sequenceStartFrame || a.sequenceEndFrame - b.sequenceEndFrame || a.id.localeCompare(b.id));
  return resolved;
}

/** Converts integer frames to milliseconds with a single rounding step (never chained). */
export function frameToMs(frame: number, fpsNum: number, fpsDen: number): number {
  return Math.round((frame * 1000 * fpsDen) / fpsNum);
}

export function srtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hh = Math.floor(safe / 3_600_000);
  const mm = Math.floor((safe % 3_600_000) / 60_000);
  const ss = Math.floor((safe % 60_000) / 1000);
  const mmm = safe % 1000;
  const p = (n: number, w: number) => String(n).padStart(w, '0');
  return p(hh, 2) + ':' + p(mm, 2) + ':' + p(ss, 2) + ',' + p(mmm, 3);
}

/** Renders the SRT document for one revision. Milliseconds are derived here, only once. */
export function buildSrt(revision: CutRevisionRecord): string {
  const cues = resolveCues(revision).filter((cue) => cue.text.trim().length > 0);
  const blocks = cues.map((cue, index) => {
    const start = srtTimestamp(frameToMs(cue.sequenceStartFrame, revision.fpsNum, revision.fpsDen));
    const end = srtTimestamp(frameToMs(cue.sequenceEndFrame, revision.fpsNum, revision.fpsDen));
    return (index + 1) + '\r\n' + start + ' --> ' + end + '\r\n' + cue.text + '\r\n';
  });
  return blocks.join('\r\n');
}

export interface MediaManifestClip {
  clipOrder: number;
  shotId: string;
  shotNo: number;
  title: string;
  candidateId: string | null;
  fileId: string | null;
  mediaObjectId: string | null;
  checksum: string | null;
  contentType: string | null;
  byteSize: number | null;
  sourceInFrame: number;
  sourceOutFrame: number;
  holdFrames: number;
  durationFrames: number;
  targetInFrame: number;
  targetOutFrame: number;
  shortageFrames: number;
}

export interface MediaManifest {
  revisionId: string;
  revisionNo: number;
  projectId: string;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  durationMs: number;
  clips: MediaManifestClip[];
  cues: Array<{ startMs: number; endMs: number; sequenceStartFrame: number; sequenceEndFrame: number; text: string; language: string; scope: 'clip' | 'sequence'; clipOrder: number | null }>;
}

export async function buildMediaManifest(db: DbExecutor, projectId: string, revisionId: string): Promise<MediaManifest> {
  const revision = await getCutRevision(db, projectId, revisionId);
  const clips: MediaManifestClip[] = [];
  for (const clip of revision.clips) {
    let fileId: string | null = null;
    let mediaObjectId: string | null = null;
    let checksum: string | null = null;
    let contentType: string | null = null;
    let byteSize: number | null = null;
    if (clip.candidateId !== null) {
      const rows = await db.query<{ file_id: string | null; media_object_id: string | null; checksum: string | null; content_type: string | null; byte_size: number | string | null }>(
        'SELECT file_id, media_object_id, checksum, content_type, byte_size FROM image_candidate WHERE id = ? AND project_id = ?',
        [clip.candidateId, projectId],
      );
      const row = rows.rows[0];
      if (row !== undefined) {
        fileId = row.file_id;
        mediaObjectId = row.media_object_id;
        checksum = row.checksum;
        contentType = row.content_type;
        byteSize = row.byte_size === null ? null : toNumber(row.byte_size);
      }
    }
    const cmLinks = await db.query<{ media_object_id: string; checksum: string | null; content_type: string | null; byte_size: number | string | null; file_id: string | null }>(
      'SELECT cm.media_object_id AS media_object_id, mo.checksum AS checksum, COALESCE(mo.content_type, pf.content_type) AS content_type, pf.byte_size AS byte_size, mo.file_id AS file_id FROM cut_clip_media cm JOIN media_object mo ON mo.id = cm.media_object_id JOIN project_file pf ON pf.id = mo.file_id WHERE cm.clip_id = ?',
      [clip.id],
    );
    const cmLink = cmLinks.rows[0];
    if (cmLink !== undefined) {
      mediaObjectId = cmLink.media_object_id;
      fileId = cmLink.file_id;
      checksum = cmLink.checksum;
      contentType = cmLink.content_type;
      byteSize = cmLink.byte_size === null ? null : toNumber(cmLink.byte_size);
    }
    clips.push({
      clipOrder: clip.clipOrder, shotId: clip.shotId, shotNo: clip.shotNo, title: clip.title, candidateId: clip.candidateId,
      fileId, mediaObjectId, checksum, contentType, byteSize,
      sourceInFrame: clip.inFrame, sourceOutFrame: clip.outFrame, holdFrames: clip.holdFrames, durationFrames: clip.durationFrames,
      targetInFrame: clip.targetInFrame, targetOutFrame: clip.targetOutFrame, shortageFrames: clip.shortageFrames,
    });
  }
  const cues = resolveCues(revision).map((cue) => ({
    startMs: frameToMs(cue.sequenceStartFrame, revision.fpsNum, revision.fpsDen),
    endMs: frameToMs(cue.sequenceEndFrame, revision.fpsNum, revision.fpsDen),
    sequenceStartFrame: cue.sequenceStartFrame, sequenceEndFrame: cue.sequenceEndFrame, text: cue.text, language: cue.language,
    scope: cue.scope, clipOrder: cue.clipOrder,
  }));
  return {
    revisionId: revision.id, revisionNo: revision.revisionNo, projectId, fpsNum: revision.fpsNum, fpsDen: revision.fpsDen,
    totalFrames: revision.totalFrames, durationMs: frameToMs(revision.totalFrames, revision.fpsNum, revision.fpsDen), clips, cues,
  };
}
