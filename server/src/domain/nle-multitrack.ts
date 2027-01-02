import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';
import { createCutRevision, getCutRevision, getLatestCutRevision, type CutRevisionRecord } from './cut-timeline.js';
import {
  evaluateRenderReport, parseProbeJson, probeMedia, renderDurationMs,
  type RenderProcessRunner, type RenderReportInput,
} from './render-engine.js';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Multi-track NLE (多轨剪辑):
 * - Base cut revision (cut_clip / cut_cue) is the main video track + subtitle track and remains
 *   append-only. Secondary tracks (画中画/叠加视频, 配音轨, 音乐轨, 音效轨), per-clip transforms
 *   (音量/静音/缩放/位移/淡入淡出/速度) and mix settings (统一对白响度, 音乐音量, 转场) live in
 *   side tables attached to a specific cut_revision_id.
 * - Natural-language editing (自然语言剪辑) previews operations deterministically without model
 *   calls and only commits a NEW cut revision when apply=true (original cut revision untouched).
 * - Rendering overlays secondary video items with picture-in-picture geometry + opacity/fades and
 *   mixes voiceover/music/sfx audio with per-track gain and delay via local ffmpeg (0 model credits).
 */

export const NLE_TRACK_KINDS = ['video_overlay', 'voiceover', 'music', 'sfx'] as const;
export type NleTrackKind = (typeof NLE_TRACK_KINDS)[number];

export const NLE_TRACK_LABELS: Record<NleTrackKind, string> = {
  video_overlay: '画中画/叠加视频轨',
  voiceover: '配音轨',
  music: '音乐轨',
  sfx: '音效轨',
};

export interface TrackItemRecord {
  id: string; projectId: string; cutRevisionId: string;
  trackKind: NleTrackKind; trackIndex: number;
  mediaObjectId: string | null; shotId: string | null; label: string;
  startFrame: number; endFrame: number; sourceStartFrame: number;
  speed: number; volume: number; muted: boolean;
  opacity: number; posX: number; posY: number; scale: number; widthPct: number;
  fadeInFrames: number; fadeOutFrames: number;
  mediaFileId: string | null; mediaKind: string | null; mediaContentType: string | null;
  createdAt: string; updatedAt: string;
}

export interface ClipTransformRecord {
  clipId: string; volume: number; muted: boolean; scale: number; posX: number; posY: number;
  fadeInFrames: number; fadeOutFrames: number; speed: number;
}

export interface TrackMixRecord {
  normalizeDialogue: boolean; musicVolume: number; transitionKind: 'none' | 'fade' | 'dissolve'; transitionFrames: number; notes: string;
}

export const DEFAULT_TRACK_MIX: TrackMixRecord = { normalizeDialogue: false, musicVolume: 0.35, transitionKind: 'none', transitionFrames: 8, notes: '' };

interface ItemRow {
  id: string; project_id: string; cut_revision_id: string; track_kind: string; track_index: number | string;
  media_object_id: string | null; shot_id: string | null; label: string;
  start_frame: number | string; end_frame: number | string; source_start_frame: number | string;
  speed: number | string; volume: number | string; muted: boolean | number; opacity: number | string;
  pos_x: number | string; pos_y: number | string; scale: number | string; width_pct: number | string;
  fade_in_frames: number | string; fade_out_frames: number | string;
  created_at: string | Date; updated_at: string | Date;
  file_id?: string | null; media_kind?: string | null; media_content_type?: string | null;
}

function iso(v: string | Date | null | undefined): string { return v === null || v === undefined ? '' : (v instanceof Date ? v.toISOString() : String(v)); }
function num(v: unknown, d = 0): number { const n = Number(v); return Number.isFinite(n) ? n : d; }
function bool(v: unknown): boolean { return v === true || Number(v) === 1; }
function clamp(v: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, v)); }

function mapItem(r: ItemRow): TrackItemRecord {
  return {
    id: r.id, projectId: r.project_id, cutRevisionId: r.cut_revision_id,
    trackKind: (NLE_TRACK_KINDS as readonly string[]).includes(r.track_kind) ? r.track_kind as NleTrackKind : 'video_overlay',
    trackIndex: num(r.track_index, 1),
    mediaObjectId: r.media_object_id, shotId: r.shot_id, label: r.label,
    startFrame: num(r.start_frame), endFrame: num(r.end_frame), sourceStartFrame: num(r.source_start_frame),
    speed: num(r.speed, 1), volume: num(r.volume, 1), muted: bool(r.muted), opacity: num(r.opacity, 1),
    posX: num(r.pos_x), posY: num(r.pos_y), scale: num(r.scale, 1), widthPct: num(r.width_pct, 0.35),
    fadeInFrames: num(r.fade_in_frames), fadeOutFrames: num(r.fade_out_frames),
    mediaFileId: r.file_id ?? null, mediaKind: r.media_kind ?? null, mediaContentType: r.media_content_type ?? null,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

const ITEM_SELECT = 'SELECT t.*, mo.file_id AS file_id, mo.kind AS media_kind, mo.content_type AS media_content_type FROM timeline_track_item t LEFT JOIN media_object mo ON mo.id = t.media_object_id ';

async function readItems(db: DbExecutor, revisionId: string): Promise<TrackItemRecord[]> {
  const rows = await db.query<ItemRow>(ITEM_SELECT + 'WHERE t.cut_revision_id = ? ORDER BY t.track_kind ASC, t.track_index ASC, t.start_frame ASC', [revisionId]).catch(() => ({ rows: [] as ItemRow[] }));
  return rows.rows.map(mapItem);
}

async function readTransforms(db: DbExecutor, revisionId: string): Promise<Record<string, ClipTransformRecord>> {
  const rows = await db.query<{ clip_id: string; volume: number | string; muted: boolean | number; scale: number | string; pos_x: number | string; pos_y: number | string; fade_in_frames: number | string; fade_out_frames: number | string; speed: number | string }>(
    'SELECT ct.* FROM cut_clip_transform ct JOIN cut_clip c ON c.id = ct.clip_id WHERE c.revision_id = ?', [revisionId],
  ).catch(() => ({ rows: [] as Array<{ clip_id: string; volume: number | string; muted: boolean | number; scale: number | string; pos_x: number | string; pos_y: number | string; fade_in_frames: number | string; fade_out_frames: number | string; speed: number | string }> }));
  const out: Record<string, ClipTransformRecord> = {};
  for (const r of rows.rows) {
    out[r.clip_id] = {
      clipId: r.clip_id, volume: num(r.volume, 1), muted: bool(r.muted), scale: num(r.scale, 1), posX: num(r.pos_x), posY: num(r.pos_y),
      fadeInFrames: num(r.fade_in_frames), fadeOutFrames: num(r.fade_out_frames), speed: num(r.speed, 1),
    };
  }
  return out;
}

async function readMix(db: DbExecutor, revisionId: string): Promise<TrackMixRecord> {
  const rows = await db.query<{ normalize_dialogue: boolean | number; music_volume: number | string; transition_kind: string; transition_frames: number | string; notes: string }>(
    'SELECT * FROM cut_track_mix WHERE cut_revision_id = ?', [revisionId],
  ).catch(() => ({ rows: [] as Array<{ normalize_dialogue: boolean | number; music_volume: number | string; transition_kind: string; transition_frames: number | string; notes: string }> }));
  const r = rows.rows[0];
  if (!r) return { ...DEFAULT_TRACK_MIX };
  return {
    normalizeDialogue: bool(r.normalize_dialogue), musicVolume: num(r.music_volume, 0.35),
    transitionKind: r.transition_kind === 'fade' || r.transition_kind === 'dissolve' ? r.transition_kind : 'none',
    transitionFrames: num(r.transition_frames, 8), notes: r.notes ?? '',
  };
}

async function requireRevision(db: DbExecutor, projectId: string, revisionId?: string | null): Promise<CutRevisionRecord> {
  const rev = revisionId ? await getCutRevision(db, projectId, revisionId) : await getLatestCutRevision(db, projectId);
  if (!rev) throw new DomainError('VALIDATION_FAILED', '还没有保存粗剪版本，请先保存一版粗剪再做多轨编辑', { code: 'CUT_REVISION_REQUIRED' });
  return rev;
}

export interface NleTimelineState {
  revisionId: string; revisionNo: number; fpsNum: number; fpsDen: number; totalFrames: number; durationMs: number;
  hasCustomTracks: boolean;
  items: TrackItemRecord[];
  transforms: Record<string, ClipTransformRecord>;
  mix: TrackMixRecord;
  clips: Array<{ id: string; clipOrder: number; shotId: string; candidateId: string | null; shotNo: number; title: string; durationFrames: number; inFrame: number; outFrame: number; targetInFrame: number; targetOutFrame: number; mediaObjectId: string | null }>;
}

export async function getNleTimeline(db: DbExecutor, actor: Actor, projectId: string, revisionId?: string): Promise<NleTimelineState> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rev = await requireRevision(db, projectId, revisionId ?? null);
  const items = await readItems(db, rev.id);
  const transforms = await readTransforms(db, rev.id);
  const mix = await readMix(db, rev.id);
  const hasCustomTracks = items.length > 0 || Object.keys(transforms).length > 0 || mix.normalizeDialogue || mix.musicVolume !== DEFAULT_TRACK_MIX.musicVolume || mix.transitionKind !== 'none';
  return {
    revisionId: rev.id, revisionNo: rev.revisionNo, fpsNum: rev.fpsNum, fpsDen: rev.fpsDen, totalFrames: rev.totalFrames,
    durationMs: Math.round((rev.totalFrames * 1000 * rev.fpsDen) / rev.fpsNum),
    hasCustomTracks, items, transforms, mix,
    clips: rev.clips.map((c) => ({ id: c.id, clipOrder: c.clipOrder, shotId: c.shotId, candidateId: c.candidateId, shotNo: c.shotNo, title: c.title, durationFrames: c.durationFrames, inFrame: c.inFrame, outFrame: c.outFrame, targetInFrame: c.targetInFrame, targetOutFrame: c.targetOutFrame, mediaObjectId: c.mediaObjectId ?? null })),
  };
}

export interface TrackItemInput {
  revisionId?: string | null; trackKind?: unknown; trackIndex?: unknown;
  mediaObjectId?: unknown; shotId?: unknown; label?: unknown;
  startFrame?: unknown; endFrame?: unknown; sourceStartFrame?: unknown;
  speed?: unknown; volume?: unknown; muted?: unknown; opacity?: unknown;
  posX?: unknown; posY?: unknown; scale?: unknown; widthPct?: unknown;
  fadeInFrames?: unknown; fadeOutFrames?: unknown;
}

export async function addTrackItem(db: Database, actor: Actor, projectId: string, input: TrackItemInput): Promise<{ item: TrackItemRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const rev = await requireRevision(db, projectId, input.revisionId ?? null);
  const kindRaw = String(input.trackKind ?? 'video_overlay');
  if (!(NLE_TRACK_KINDS as readonly string[]).includes(kindRaw)) throw new DomainError('VALIDATION_FAILED', 'trackKind 必须是 ' + NLE_TRACK_KINDS.join('/'), { field: 'trackKind' });
  const trackKind = kindRaw as NleTrackKind;
  const maxFrame = Math.max(rev.totalFrames * 4, 2400);
  const startFrame = clamp(Math.round(num(input.startFrame, 0)), 0, maxFrame);
  const endFrame = clamp(Math.round(num(input.endFrame, startFrame + rev.fpsNum)), startFrame + 1, startFrame + maxFrame);
  let mediaObjectId = typeof input.mediaObjectId === 'string' && input.mediaObjectId.trim() ? input.mediaObjectId.trim() : null;
  const shotId = typeof input.shotId === 'string' && input.shotId.trim() ? input.shotId.trim() : null;
  // Allow picking from a shot's adopted/latest video or ready candidate when only shotId is passed
  if (!mediaObjectId && shotId) {
    const shotMedia = await db.query<{ id: string }>(
      "SELECT ic.media_object_id AS id FROM image_candidate ic JOIN shot_generation sg ON sg.generation_id = ic.generation_id WHERE sg.shot_id = ? AND ic.project_id = ? AND ic.status = 'ready' AND ic.media_object_id IS NOT NULL ORDER BY ic.created_at DESC LIMIT 1",
      [shotId, projectId],
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    mediaObjectId = shotMedia.rows[0]?.id ?? null;
  }
  if (mediaObjectId) {
    const mo = await db.query<{ id: string; kind: string }>('SELECT id, kind FROM media_object WHERE id = ? AND project_id = ?', [mediaObjectId, projectId]);
    if (!mo.rows[0]) throw new DomainError('NOT_FOUND', '所选媒体不存在于当前项目', { mediaObjectId });
    const k = mo.rows[0].kind;
    if ((trackKind === 'music' || trackKind === 'sfx' || trackKind === 'voiceover') && k !== 'audio' && k !== 'video') {
      throw new DomainError('VALIDATION_FAILED', '音频轨道（配音/音乐/音效）只能绑定音频或带声音的视频媒体', { mediaKind: k, trackKind });
    }
    if (trackKind === 'video_overlay' && k === 'audio') {
      throw new DomainError('VALIDATION_FAILED', '叠加视频轨不能绑定纯音频媒体（请放入配音轨或音乐轨）', { mediaKind: k });
    }
  }
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO timeline_track_item (id, project_id, cut_revision_id, track_kind, track_index, media_object_id, shot_id, label, start_frame, end_frame, source_start_frame, speed, volume, muted, opacity, pos_x, pos_y, scale, width_pct, fade_in_frames, fade_out_frames, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      id, projectId, rev.id, trackKind, clamp(Math.round(num(input.trackIndex, 1)), 1, 8), mediaObjectId, shotId, String(input.label ?? '').trim().slice(0, 200),
      startFrame, endFrame, Math.max(0, Math.round(num(input.sourceStartFrame, 0))),
      clamp(num(input.speed, 1), 0.25, 4), clamp(num(input.volume, 1), 0, 4), input.muted === true || input.muted === 1 ? 1 : 0,
      clamp(num(input.opacity, 1), 0, 1), clamp(num(input.posX, 0.65), -1, 1), clamp(num(input.posY, -0.65), -1, 1),
      clamp(num(input.scale, 1), 0.05, 4), clamp(num(input.widthPct, 0.35), 0.03, 1),
      Math.max(0, Math.round(num(input.fadeInFrames, 0))), Math.max(0, Math.round(num(input.fadeOutFrames, 0))),
      actor.userId, nowIso, nowIso,
    ],
  );
  const rows = await db.query<ItemRow>(ITEM_SELECT + 'WHERE t.id = ?', [id]);
  return { item: mapItem(rows.rows[0]!) };
}

export async function updateTrackItem(db: Database, actor: Actor, projectId: string, itemId: string, patch: TrackItemInput): Promise<{ item: TrackItemRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const curRows = await db.query<ItemRow>(ITEM_SELECT + 'WHERE t.id = ? AND t.project_id = ?', [itemId, projectId]);
  const curRow = curRows.rows[0];
  if (!curRow) throw new DomainError('NOT_FOUND', '轨道片段不存在', { itemId });
  const cur = mapItem(curRow);
  const startFrame = patch.startFrame !== undefined ? clamp(Math.round(num(patch.startFrame, cur.startFrame)), 0, 10000000) : cur.startFrame;
  const endFrame = patch.endFrame !== undefined ? Math.max(startFrame + 1, Math.round(num(patch.endFrame, cur.endFrame))) : Math.max(startFrame + 1, cur.endFrame);
  let mediaObjectId = patch.mediaObjectId !== undefined ? (typeof patch.mediaObjectId === 'string' && patch.mediaObjectId.trim() ? patch.mediaObjectId.trim() : null) : cur.mediaObjectId;
  if (mediaObjectId && mediaObjectId !== cur.mediaObjectId) {
    const mo = await db.query<{ id: string }>('SELECT id FROM media_object WHERE id = ? AND project_id = ?', [mediaObjectId, projectId]);
    if (!mo.rows[0]) throw new DomainError('NOT_FOUND', '媒体不存在', { mediaObjectId });
  }
  const nowIso = new Date().toISOString();
  await db.query(
    'UPDATE timeline_track_item SET media_object_id = ?, label = ?, start_frame = ?, end_frame = ?, source_start_frame = ?, speed = ?, volume = ?, muted = ?, opacity = ?, pos_x = ?, pos_y = ?, scale = ?, width_pct = ?, fade_in_frames = ?, fade_out_frames = ?, updated_at = ? WHERE id = ?',
    [
      mediaObjectId, patch.label !== undefined ? String(patch.label).slice(0, 200) : cur.label,
      startFrame, endFrame, patch.sourceStartFrame !== undefined ? Math.max(0, Math.round(num(patch.sourceStartFrame, cur.sourceStartFrame))) : cur.sourceStartFrame,
      patch.speed !== undefined ? clamp(num(patch.speed, cur.speed), 0.25, 4) : cur.speed,
      patch.volume !== undefined ? clamp(num(patch.volume, cur.volume), 0, 4) : cur.volume,
      patch.muted !== undefined ? (patch.muted === true || patch.muted === 1 ? 1 : 0) : (cur.muted ? 1 : 0),
      patch.opacity !== undefined ? clamp(num(patch.opacity, cur.opacity), 0, 1) : cur.opacity,
      patch.posX !== undefined ? clamp(num(patch.posX, cur.posX), -1, 1) : cur.posX,
      patch.posY !== undefined ? clamp(num(patch.posY, cur.posY), -1, 1) : cur.posY,
      patch.scale !== undefined ? clamp(num(patch.scale, cur.scale), 0.05, 4) : cur.scale,
      patch.widthPct !== undefined ? clamp(num(patch.widthPct, cur.widthPct), 0.03, 1) : cur.widthPct,
      patch.fadeInFrames !== undefined ? Math.max(0, Math.round(num(patch.fadeInFrames, cur.fadeInFrames))) : cur.fadeInFrames,
      patch.fadeOutFrames !== undefined ? Math.max(0, Math.round(num(patch.fadeOutFrames, cur.fadeOutFrames))) : cur.fadeOutFrames,
      nowIso, itemId,
    ],
  );
  const rows = await db.query<ItemRow>(ITEM_SELECT + 'WHERE t.id = ?', [itemId]);
  return { item: mapItem(rows.rows[0]!) };
}

export async function deleteTrackItem(db: Database, actor: Actor, projectId: string, itemId: string): Promise<{ deleted: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  await db.query('DELETE FROM timeline_track_item WHERE id = ? AND project_id = ?', [itemId, projectId]);
  return { deleted: true };
}

export async function upsertClipTransform(db: Database, actor: Actor, projectId: string, clipId: string, patch: Partial<ClipTransformRecord>): Promise<{ transform: ClipTransformRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const clipRow = await db.query<{ id: string; revision_id: string }>('SELECT id, revision_id FROM cut_clip WHERE id = ? AND project_id = ?', [clipId, projectId]);
  if (!clipRow.rows[0]) throw new DomainError('NOT_FOUND', '主轨片段不存在', { clipId });
  const curMap = await readTransforms(db, clipRow.rows[0].revision_id);
  const cur: ClipTransformRecord = curMap[clipId] ?? { clipId, volume: 1, muted: false, scale: 1, posX: 0, posY: 0, fadeInFrames: 0, fadeOutFrames: 0, speed: 1 };
  const next: ClipTransformRecord = {
    clipId,
    volume: patch.volume !== undefined ? clamp(num(patch.volume, cur.volume), 0, 4) : cur.volume,
    muted: patch.muted !== undefined ? patch.muted === true || (patch.muted as unknown) === 1 : cur.muted,
    scale: patch.scale !== undefined ? clamp(num(patch.scale, cur.scale), 0.2, 4) : cur.scale,
    posX: patch.posX !== undefined ? clamp(num(patch.posX, cur.posX), -1, 1) : cur.posX,
    posY: patch.posY !== undefined ? clamp(num(patch.posY, cur.posY), -1, 1) : cur.posY,
    fadeInFrames: patch.fadeInFrames !== undefined ? Math.max(0, Math.round(num(patch.fadeInFrames, cur.fadeInFrames))) : cur.fadeInFrames,
    fadeOutFrames: patch.fadeOutFrames !== undefined ? Math.max(0, Math.round(num(patch.fadeOutFrames, cur.fadeOutFrames))) : cur.fadeOutFrames,
    speed: patch.speed !== undefined ? clamp(num(patch.speed, cur.speed), 0.25, 4) : cur.speed,
  };
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO cut_clip_transform (clip_id, project_id, volume, muted, scale, pos_x, pos_y, fade_in_frames, fade_out_frames, speed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (clip_id) DO UPDATE SET volume = excluded.volume, muted = excluded.muted, scale = excluded.scale, pos_x = excluded.pos_x, pos_y = excluded.pos_y, fade_in_frames = excluded.fade_in_frames, fade_out_frames = excluded.fade_out_frames, speed = excluded.speed, updated_at = excluded.updated_at',
    [clipId, projectId, next.volume, next.muted ? 1 : 0, next.scale, next.posX, next.posY, next.fadeInFrames, next.fadeOutFrames, next.speed, nowIso],
  );
  return { transform: next };
}

export async function upsertTrackMix(db: Database, actor: Actor, projectId: string, patch: Partial<TrackMixRecord>, revisionId?: string | null): Promise<{ mix: TrackMixRecord; revisionId: string }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const rev = await requireRevision(db, projectId, revisionId ?? null);
  const cur = await readMix(db, rev.id);
  const next: TrackMixRecord = {
    normalizeDialogue: patch.normalizeDialogue !== undefined ? Boolean(patch.normalizeDialogue) : cur.normalizeDialogue,
    musicVolume: patch.musicVolume !== undefined ? clamp(num(patch.musicVolume, cur.musicVolume), 0, 4) : cur.musicVolume,
    transitionKind: patch.transitionKind && ['none', 'fade', 'dissolve'].includes(patch.transitionKind) ? patch.transitionKind : cur.transitionKind,
    transitionFrames: patch.transitionFrames !== undefined ? clamp(Math.round(num(patch.transitionFrames, cur.transitionFrames)), 0, 120) : cur.transitionFrames,
    notes: patch.notes !== undefined ? String(patch.notes).slice(0, 500) : cur.notes,
  };
  await db.query(
    'INSERT INTO cut_track_mix (cut_revision_id, project_id, normalize_dialogue, music_volume, transition_kind, transition_frames, notes, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (cut_revision_id) DO UPDATE SET normalize_dialogue = excluded.normalize_dialogue, music_volume = excluded.music_volume, transition_kind = excluded.transition_kind, transition_frames = excluded.transition_frames, notes = excluded.notes, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    [rev.id, projectId, next.normalizeDialogue ? 1 : 0, next.musicVolume, next.transitionKind, next.transitionFrames, next.notes, actor.userId, new Date().toISOString()],
  );
  return { mix: next, revisionId: rev.id };
}

/** Remap produced by natural-language editing: old clip order -> position/duration in the new revision. */
export interface NleClipRemap {
  oldOrder: number;
  newIndex: number;
  oldTargetIn: number;
  oldTargetOut: number;
  newTargetIn: number;
  newTargetOut: number;
  /** Frames trimmed from the head of the clip (old inFrame -> new inFrame). */
  inDelta: number;
}

function mapNlePoint(remap: NleClipRemap[], oldOrder: number, offsetInClip: number, preferEnd: boolean): number | null {
  const r = remap.find((m) => m.oldOrder === oldOrder);
  if (!r) return null;
  const newDur = r.newTargetOut - r.newTargetIn;
  const clamped = Math.min(newDur, Math.max(0, offsetInClip));
  return r.newTargetIn + clamped;
}

/** Finds old clip containing frame f; returns [oldOrder, offsetInClip] or null. */
function locateOldFrame(oldClips: Array<{ clipOrder: number; targetInFrame: number; targetOutFrame: number }>, f: number, preferEnd: boolean): { oldOrder: number; offset: number } | null {
  if (oldClips.length === 0) return null;
  for (const c of oldClips) {
    if (preferEnd) {
      if (f > c.targetInFrame && f <= c.targetOutFrame) return { oldOrder: c.clipOrder, offset: f - c.targetInFrame };
    } else {
      if (f >= c.targetInFrame && f < c.targetOutFrame) return { oldOrder: c.clipOrder, offset: f - c.targetInFrame };
    }
  }
  return null;
}

/** Copy side-table track items, transforms & mix settings onto a freshly saved cut revision.
 * When `remap` is supplied (natural-language edit created a new revision), track items and cues are
 * re-projected onto the new timeline and items belonging to removed clips are dropped. */
export async function copyNleSideState(
  db: Database, fromRevisionId: string, toRevisionId: string, projectId: string, remap?: NleClipRemap[],
): Promise<{ copiedItems: number; droppedItems: number }> {
  const items = await readItems(db, fromRevisionId);
  const mix = await readMix(db, fromRevisionId);
  const transforms = await readTransforms(db, fromRevisionId);
  const oldRev = await getCutRevision(db, projectId, fromRevisionId).catch(() => null);
  const newRev = await getCutRevision(db, projectId, toRevisionId).catch(() => null);
  const nowIso = new Date().toISOString();
  let copiedItems = 0; let droppedItems = 0;

  const remapFrame = (f: number, preferEnd: boolean): number | null => {
    if (!oldRev || !remap) return f;
    const loc = locateOldFrame(oldRev.clips, f, preferEnd);
    if (!loc) {
      if (preferEnd && f >= oldRev.totalFrames) return newRev ? newRev.totalFrames : f;
      return null;
    }
    const r = remap.find((m) => m.oldOrder === loc.oldOrder);
    if (!r) return null;
    const mapped = mapNlePoint(remap, loc.oldOrder, loc.offset - r.inDelta * 0, preferEnd);
    return mapped;
  };

  for (const it of items) {
    let startFrame = it.startFrame;
    let endFrame = it.endFrame;
    if (remap && oldRev) {
      // Sequence frame -> old clip/offset; subtract the head-trim of that clip so audio stays in sync.
      const sLoc = locateOldFrame(oldRev.clips, it.startFrame, false);
      const eLoc = locateOldFrame(oldRev.clips, it.endFrame, true);
      if (!sLoc || !eLoc) {
        if (remap.length === 0 || (oldRev.clips.length > 0 && (!remap.some((m) => m.oldOrder === sLoc?.oldOrder) || !remap.some((m) => m.oldOrder === eLoc?.oldOrder)))) {
          if (!sLoc || !eLoc) { droppedItems += 1; continue; }
        } else { droppedItems += 1; continue; }
      }
      const sr = remap.find((m) => m.oldOrder === sLoc.oldOrder);
      const er = remap.find((m) => m.oldOrder === eLoc.oldOrder);
      if (!sr || !er) { droppedItems += 1; continue; }
      const sOffset = Math.min(sr.newTargetOut - sr.newTargetIn, Math.max(0, sLoc.offset - sr.inDelta));
      const eOffset = Math.min(er.newTargetOut - er.newTargetIn, Math.max(0, eLoc.offset - er.inDelta));
      startFrame = sr.newTargetIn + sOffset;
      endFrame = er.newTargetIn + eOffset;
      if (endFrame <= startFrame) endFrame = startFrame + 1;
      // Guard against frames beyond the new revision (deleted tail).
      const totalNew = newRev?.totalFrames ?? 0;
      if (totalNew > 0) {
        if (startFrame >= totalNew) { droppedItems += 1; continue; }
        endFrame = Math.min(totalNew, endFrame);
      }
    }
    await db.query(
      'INSERT INTO timeline_track_item (id, project_id, cut_revision_id, track_kind, track_index, media_object_id, shot_id, label, start_frame, end_frame, source_start_frame, speed, volume, muted, opacity, pos_x, pos_y, scale, width_pct, fade_in_frames, fade_out_frames, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)',
      [randomUUID(), projectId, toRevisionId, it.trackKind, it.trackIndex, it.mediaObjectId, it.shotId, it.label, startFrame, endFrame, it.sourceStartFrame, it.speed, it.volume, it.muted ? 1 : 0, it.opacity, it.posX, it.posY, it.scale, it.widthPct, it.fadeInFrames, it.fadeOutFrames, nowIso, nowIso],
    );
    copiedItems += 1;
  }
  await upsertMixRaw(db, projectId, toRevisionId, mix);
  if (oldRev && newRev) {
    for (const oldClip of oldRev.clips) {
      const tf = transforms[oldClip.id];
      if (!tf) continue;
      let newClip = null as (typeof newRev.clips)[number] | null;
      if (remap) {
        const r = remap.find((m) => m.oldOrder === oldClip.clipOrder);
        if (!r) continue;
        newClip = newRev.clips[r.newIndex] ?? null;
      } else {
        newClip = newRev.clips.find((c) => c.shotId === oldClip.shotId && Math.abs(c.inFrame - oldClip.inFrame) <= 2) ?? newRev.clips.find((c) => c.shotId === oldClip.shotId) ?? null;
      }
      if (!newClip) continue;
      await db.query(
        'INSERT INTO cut_clip_transform (clip_id, project_id, volume, muted, scale, pos_x, pos_y, fade_in_frames, fade_out_frames, speed, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (clip_id) DO NOTHING',
        [newClip.id, projectId, tf.volume, tf.muted ? 1 : 0, tf.scale, tf.posX, tf.posY, tf.fadeInFrames, tf.fadeOutFrames, tf.speed, nowIso],
      ).catch(() => undefined);
    }
  }
  return { copiedItems, droppedItems };
}

async function upsertMixRaw(db: DbExecutor, projectId: string, revisionId: string, mix: TrackMixRecord): Promise<void> {
  await db.query(
    'INSERT INTO cut_track_mix (cut_revision_id, project_id, normalize_dialogue, music_volume, transition_kind, transition_frames, notes, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (cut_revision_id) DO UPDATE SET normalize_dialogue = excluded.normalize_dialogue, music_volume = excluded.music_volume, transition_kind = excluded.transition_kind, transition_frames = excluded.transition_frames, notes = excluded.notes, updated_at = excluded.updated_at',
    [revisionId, projectId, mix.normalizeDialogue ? 1 : 0, mix.musicVolume, mix.transitionKind, mix.transitionFrames, mix.notes, new Date().toISOString()],
  );
}

// ---------- Natural-language editing (deterministic preview, never rewrites past revisions) ----------

export interface NleNlPreview {
  instruction: string;
  supported: boolean;
  summaries: string[];
  ops: Array<{ kind: string; label: string }>;
  baseRevisionId: string;
  baseRevisionNo: number;
  clipChanges: Array<{ clipOrder: number; shotNo: number; title: string; beforeDurationFrames: number; afterDurationFrames: number; action: 'keep' | 'trim' | 'extend' | 'remove' | 'replace_media' | 'reorder' }>;
  mixPatch: Partial<TrackMixRecord>;
  newTotalFrames: number;
  newRevisionId?: string;
  newRevisionNo?: number;
}

export interface NlPlanEntry {
  clip: { id?: string; clipOrder: number; shotId: string; shotNo: number; title: string; inFrame: number; outFrame: number; durationFrames: number; mediaObjectId: string | null; candidateId?: string | null };
  origOrder: number;
  inFrame: number;
  durationFrames: number;
  action: NleNlPreview['clipChanges'][number]['action'];
  replacementVersion?: number;
}

export function buildNlPlan(
  instruction: string,
  clips: Array<{ id?: string; clipOrder: number; shotId: string; shotNo: number; title: string; inFrame: number; outFrame: number; durationFrames: number; mediaObjectId: string | null; candidateId?: string | null }>,
  fpsNum: number, fpsDen: number,
): { supported: boolean; summaries: string[]; mixPatch: Partial<TrackMixRecord>; entries: NlPlanEntry[]; reorderByShotNo: boolean } {
  const text = instruction.trim();
  const summaries: string[] = [];
  const mixPatch: Partial<TrackMixRecord> = {};
  let entries: NlPlanEntry[] = clips.map((c) => ({ clip: c, origOrder: c.clipOrder, inFrame: c.inFrame, durationFrames: c.durationFrames, action: 'keep' as const }));
  let reorderByShotNo = false;

  // 1) Delete first N seconds
  const delFirstSec = text.match(/(?:删除|删掉|去掉|剪掉)(?:最)?前(?:面)?\s*(\d+(?:\.\d+)?)\s*秒/);
  if (delFirstSec) {
    let budget = Math.round(Number(delFirstSec[1]) * fpsNum / fpsDen);
    const removedLabels: string[] = [];
    const nextEntries: NlPlanEntry[] = [];
    for (const e of entries) {
      if (budget <= 0) { nextEntries.push(e); continue; }
      const total = e.durationFrames;
      if (budget >= total) { budget -= total; removedLabels.push('第' + e.clip.shotNo + '镜'); }
      else {
        // Keep inFrame inside the real source window (hold frames at the tail are trimmed last).
        const sourceSpan = Math.max(1, e.clip.outFrame - e.clip.inFrame);
        const maxTrim = Math.min(budget, sourceSpan - 1);
        e.inFrame += maxTrim;
        e.durationFrames -= budget;
        budget = 0;
        e.action = 'trim';
        nextEntries.push(e);
      }
    }
    entries = nextEntries.filter((e) => e.durationFrames > 0);
    summaries.push('删除前 ' + delFirstSec[1] + ' 秒（' + (removedLabels.length ? '涉及 ' + removedLabels.join('、') : '裁短首段') + '）');
  }
  const delSpecific = [...text.matchAll(/(?:删除|删掉|去掉)(?:第)?\s*(\d+)\s*(?:镜|段|个镜头)/g)];
  const removeOrdinals = new Set<number>(delSpecific.map((m) => Number(m[1])).filter((n) => Number.isInteger(n) && n > 0));
  if (removeOrdinals.size > 0) {
    const kept: NlPlanEntry[] = [];
    const removed: string[] = [];
    for (const e of entries) {
      if (removeOrdinals.has(e.clip.clipOrder) || removeOrdinals.has(e.clip.shotNo)) removed.push('第' + e.clip.clipOrder + '段(第' + e.clip.shotNo + '镜)');
      else kept.push(e);
    }
    entries = kept;
    if (removed.length) summaries.push('删除片段：' + removed.join('、'));
  }

  // 2) Extend a specific shot/clip by N seconds
  const extMatch = text.match(/(?:把|将)?(?:第)?\s*(\d+)\s*(?:镜|段)(?:视频)?(?:延长|加长|增加)\s*(\d+(?:\.\d+)?)\s*秒/);
  if (extMatch) {
    const ord = Number(extMatch[1]); const addFrames = Math.round(Number(extMatch[2]) * fpsNum / fpsDen);
    let hit = false;
    for (const e of entries) {
      if (e.clip.clipOrder === ord || e.clip.shotNo === ord) { e.durationFrames += addFrames; e.action = 'extend'; hit = true; }
    }
    if (hit) summaries.push('第 ' + ord + ' 段延长 ' + extMatch[2] + ' 秒（末尾定帧补齐）');
  } else if (/延长一秒|把这一镜延长|把当前镜头延长/.test(text)) {
    const first = entries[0];
    if (first) { first.durationFrames += Math.round(fpsNum / fpsDen); first.action = 'extend'; summaries.push('当前选中段延长 1 秒'); }
  }

  // 3) Pace adjustment
  if (/节奏紧凑|加快节奏|快一点|节奏紧凑一点/.test(text)) {
    for (const e of entries) { e.durationFrames = Math.max(Math.round(fpsNum * 0.4 / fpsDen), Math.round(e.durationFrames * 0.82)); e.action = 'trim'; }
    summaries.push('整体节奏紧凑化（每段时长约缩短 18%，原速保留原音轨剪辑区间）');
  } else if (/节奏舒缓|放慢节奏|慢一点/.test(text)) {
    for (const e of entries) { e.durationFrames = Math.round(e.durationFrames * 1.2); e.action = 'extend'; }
    summaries.push('整体节奏放缓（每段时长延长 20%）');
  }

  // 4) Reorder by script (shotNo order)
  if (/按照剧本|按剧本|按分镜顺序/.test(text) && /重排|排列|顺序/.test(text)) {
    entries = [...entries].sort((a, b) => a.clip.shotNo - b.clip.shotNo);
    reorderByShotNo = true;
    for (const e of entries) if (e.action === 'keep') e.action = 'reorder';
    summaries.push('按剧本分镜号顺序重新排列镜头');
  }

  // 5) Replace candidate version ("把第 3 镜替换成 V2")
  const repMatch = text.match(/把第\s*(\d+)\s*(?:镜|段)[^Vv\d]{0,12}[Vv](\d+)/);
  if (repMatch) {
    const ord = Number(repMatch[1]); const ver = Number(repMatch[2]);
    let hit = false;
    for (const e of entries) {
      if (e.clip.clipOrder === ord || e.clip.shotNo === ord) { e.action = 'replace_media'; e.replacementVersion = ver; hit = true; }
    }
    if (hit) summaries.push('将第 ' + ord + ' 段替换为该镜 V' + ver + ' 候选版本');
    else summaries.push('未找到第 ' + ord + ' 段，无法替换为 V' + ver + ' 候选版本');
  }

  // 6) Unify dialogue loudness & transitions
  if (/对白音量统一|统一.*对白音量|将所有对白音量/.test(text)) { mixPatch.normalizeDialogue = true; summaries.push('开启对白响度统一（loudnorm 标准化到 -16 LUFS）'); }
  if (/音乐音量调低|背景音乐.*小|音乐小声/.test(text)) { mixPatch.musicVolume = 0.2; summaries.push('背景音乐音量降至 0.2（低于对白）'); }
  if (/加.*淡入淡出|加转场|转场/.test(text)) { mixPatch.transitionKind = 'fade'; summaries.push('开启片头淡入与片尾淡出转场'); }

  const supported = summaries.length > 0 && entries.length > 0;
  return { supported, summaries, mixPatch, entries, reorderByShotNo };
}

/** Looks up a ready candidate for shot X in generation version V (oldest generation first). */
async function findShotCandidateByVersion(db: DbExecutor, projectId: string, shotId: string, version: number): Promise<string | null> {
  const gens = await db.query<{ generation_id: string }>(
    'SELECT generation_id FROM shot_generation WHERE project_id = ? AND shot_id = ? ORDER BY sequence ASC',
    [projectId, shotId],
  ).catch(() => ({ rows: [] as Array<{ generation_id: string }> }));
  const genId = gens.rows[version - 1]?.generation_id;
  if (!genId) return null;
  const cand = await db.query<{ id: string }>(
    "SELECT id FROM image_candidate WHERE generation_id = ? AND project_id = ? AND status = 'ready' ORDER BY candidate_index ASC LIMIT 1",
    [genId, projectId],
  ).catch(() => ({ rows: [] as Array<{ id: string }> }));
  return cand.rows[0]?.id ?? null;
}

export async function naturalLanguageEditCut(
  db: Database, actor: Actor, projectId: string,
  input: { instruction: string; revisionId?: string | null; apply?: boolean },
): Promise<NleNlPreview> {
  await requireProjectPermission(db, actor, projectId, input.apply ? 'content_write' : 'read');
  const rev = await requireRevision(db, projectId, input.revisionId ?? null);
  const plan = buildNlPlan(input.instruction, rev.clips.map((c) => ({ id: c.id, clipOrder: c.clipOrder, shotId: c.shotId, shotNo: c.shotNo, title: c.title, inFrame: c.inFrame, outFrame: c.outFrame, durationFrames: c.durationFrames, mediaObjectId: c.mediaObjectId ?? null, candidateId: c.candidateId })), rev.fpsNum, rev.fpsDen);
  const curMix = await readMix(db, rev.id);
  const clipChanges: NleNlPreview['clipChanges'] = plan.entries.map((e, i) => ({
    clipOrder: i + 1, shotNo: e.clip.shotNo, title: e.clip.title,
    beforeDurationFrames: e.clip.durationFrames, afterDurationFrames: e.durationFrames, action: e.action,
  }));
  const preview: NleNlPreview = {
    instruction: input.instruction, supported: plan.supported,
    summaries: plan.summaries.length ? plan.summaries : ['未识别到可执行的本地剪辑指令（可试：删除前面两秒 / 删除第 2 段 / 把第 1 镜延长 1 秒 / 加快节奏 / 按剧本重排镜头 / 统一对白音量）'],
    ops: Object.entries(plan.mixPatch).map(([k, v]) => ({ kind: k, label: String(v) })),
    baseRevisionId: rev.id, baseRevisionNo: rev.revisionNo,
    clipChanges, mixPatch: plan.mixPatch,
    newTotalFrames: plan.entries.reduce((s, e) => s + e.durationFrames, 0),
  };
  if (!input.apply || !plan.supported) return preview;

  const extraSummaries: string[] = [];
  // Resolve replacement candidates before building the revision so the preview matches what is saved.
  const clipDrafts: Array<Record<string, unknown>> = [];
  for (let idx = 0; idx < plan.entries.length; idx += 1) {
    const e = plan.entries[idx]!;
    const key = 'c' + (idx + 1);
    const desired = Math.max(1, Math.round(e.durationFrames));
    const sourceOut = Math.max(e.inFrame + 1, e.clip.outFrame);
    const sourceFrames = sourceOut - e.inFrame;
    const draft: Record<string, unknown> = {
      key, shotId: e.clip.shotId,
      inFrame: e.inFrame, outFrame: sourceOut, durationFrames: desired,
      ...(desired > sourceFrames ? { shortageAction: 'hold' } : {}),
    };
    if (e.replacementVersion !== undefined) {
      const candId = await findShotCandidateByVersion(db, projectId, e.clip.shotId, e.replacementVersion);
      if (candId) {
        draft.candidateId = candId;
        extraSummaries.push('第 ' + (idx + 1) + ' 段已替换为 V' + e.replacementVersion + ' 候选');
      } else {
        extraSummaries.push('第 ' + (idx + 1) + ' 段未找到 V' + e.replacementVersion + ' 的可用候选，保留原画面');
        if (e.clip.mediaObjectId) draft.mediaObjectId = e.clip.mediaObjectId; else if (e.clip.candidateId) { draft.candidateId = e.clip.candidateId; }
      }
    } else if (e.clip.mediaObjectId) {
      draft.mediaObjectId = e.clip.mediaObjectId;
    } else if (e.clip.candidateId) {
      draft.candidateId = e.clip.candidateId;
    }
    clipDrafts.push(draft);
  }

  // Map old cue ranges onto the new timeline: locate the old clip containing each boundary, then
  // translate through the clip's head trim and new start frame.
  const remapBase: NleClipRemap[] = [];
  let totalNew = 0;
  for (let idx = 0; idx < plan.entries.length; idx += 1) {
    const e = plan.entries[idx]!;
    const oldClip = rev.clips.find((c) => c.id === e.clip.id || c.clipOrder === e.origOrder);
    const oldTargetIn = oldClip ? oldClip.targetInFrame : 0;
    const oldTargetOut = oldClip ? oldClip.targetOutFrame : e.clip.durationFrames;
    const newDur = Math.max(1, Math.round(e.durationFrames));
    remapBase.push({
      oldOrder: e.origOrder, newIndex: idx,
      oldTargetIn, oldTargetOut, newTargetIn: totalNew, newTargetOut: totalNew + newDur,
      inDelta: oldClip ? e.inFrame - oldClip.inFrame : 0,
    });
    totalNew += newDur;
  }
  const mapOldFrame = (f: number, preferEnd: boolean): number | null => {
    const loc = locateOldFrame(rev.clips, f, preferEnd);
    if (!loc) return null;
    const r = remapBase.find((m) => m.oldOrder === loc.oldOrder);
    if (!r) return null;
    const newDur = r.newTargetOut - r.newTargetIn;
    return r.newTargetIn + Math.min(newDur, Math.max(0, loc.offset - r.inDelta));
  };
  const cuePayload: Array<Record<string, unknown>> = [];
  for (const c of rev.cues) {
    if (c.scope === 'clip' && c.clipId) {
      const oldClip = rev.clips.find((cl) => cl.id === c.clipId);
      if (!oldClip) continue;
      const r = remapBase.find((m) => m.oldOrder === oldClip.clipOrder);
      if (!r) continue;
      const newDur = r.newTargetOut - r.newTargetIn;
      const start = Math.min(newDur - 1, Math.max(0, c.startFrame - r.inDelta));
      const end = Math.min(newDur, Math.max(start + 1, c.endFrame - r.inDelta));
      cuePayload.push({ scope: 'clip', clipKey: 'c' + (r.newIndex + 1), startFrame: start, endFrame: end, text: c.text, language: c.language });
    } else {
      const start = mapOldFrame(c.startFrame, false);
      const endRaw = mapOldFrame(c.endFrame, true);
      if (start === null) continue;
      const end = Math.max(start + 1, Math.min(totalNew, endRaw ?? totalNew));
      if (start >= totalNew) continue;
      cuePayload.push({ scope: 'sequence', startFrame: start, endFrame: end, text: c.text, language: c.language });
    }
  }

  const cleanClips = clipDrafts;
  const created = await createCutRevision(db, actor, projectId, {
    parentRevisionId: rev.id, note: ('AI 自然语言剪辑：' + plan.summaries.join('；')).slice(0, 480),
    fpsNum: rev.fpsNum, fpsDen: rev.fpsDen, clips: cleanClips, cues: cuePayload,
  });
  // Align remap indices with the revision the server actually wrote (clip order 1..N).
  const finalRemap: NleClipRemap[] = remapBase.map((r) => {
    const createdClip = created.clips[r.newIndex];
    return createdClip ? { ...r, newTargetIn: createdClip.targetInFrame, newTargetOut: createdClip.targetOutFrame } : r;
  });
  const side = await copyNleSideState(db, rev.id, created.id, projectId, finalRemap);
  if (side.droppedItems > 0) extraSummaries.push('有 ' + side.droppedItems + ' 个轨道片段因原片段被删除而移除');
  if (Object.keys(plan.mixPatch).length > 0) {
    await upsertMixRaw(db, projectId, created.id, { ...curMix, ...plan.mixPatch });
  }
  return { ...preview, summaries: [...preview.summaries, ...extraSummaries], newRevisionId: created.id, newRevisionNo: created.revisionNo };
}

// ---------- Multi-track ffmpeg overlay + audio mixing pass (pure local ffmpeg) ----------

function runProcessRaw(command: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try { child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    const out: Buffer[] = []; const err: Buffer[] = [];
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    t.unref?.();
    child.stdout?.on('data', (d: Buffer) => out.push(d));
    child.stderr?.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
  });
}

export interface MultitrackMixInput {
  baseMp4: Uint8Array;
  planWidth: number; planHeight: number; fpsNum: number; fpsDen: number; totalFrames: number;
  burnSubtitlesSrt?: string | null;
  items: TrackItemRecord[];
  itemFiles: Map<string, Uint8Array>;
  mix: TrackMixRecord;
  ffmpegPath: string; ffprobePath: string;
  timeoutMs?: number;
}

/** Builds the ffmpeg filter graph for picture-in-picture overlays + audio track mixing.
 * `baseAudioSource` defaults to `[0:a]`; when the base MP4 has no audio stream the caller passes
 * the lavfi silence input instead so the main audio bed is always present. */
export function buildOverlayMixFilter(input: {
  width: number; height: number; fpsNum: number; fpsDen: number; totalFrames: number;
  overlayItems: Array<{ idx: number; startSec: number; endSec: number; durationSec: number; sourceStartSec: number; widthPct: number; posX: number; posY: number; opacity: number; scale: number; speed?: number; fadeInSec: number; fadeOutSec: number; hasAudio: boolean; volume: number; muted: boolean; isImage: boolean; sourceIsStill: boolean }>;
  audioItems: Array<{ idx: number; startSec: number; endSec: number; sourceStartSec: number; speed: number; volume: number; muted: boolean; isMusic: boolean; fadeInSec: number; fadeOutSec: number }>;
  musicVolume: number;
  transitionKind?: 'none' | 'fade' | 'dissolve';
  transitionFrames?: number;
  burnSubtitlesFile?: string | null;
  baseAudioSource?: string;
  baseVideoSource?: string;
}): { filterComplex: string; mapVideo: string; mapAudio: string } {
  const { width, height, fpsNum, fpsDen, totalFrames } = input;
  const sampleRate = 48000;
  const totalSamples = Math.max(sampleRate, Math.round((totalFrames * sampleRate * fpsDen) / fpsNum));
  const durSec = (totalFrames * fpsDen) / fpsNum;
  const vf: string[] = [];
  const baseAudio = input.baseAudioSource ?? '[0:a]';
  vf.push(baseAudio + 'aresample=' + sampleRate + ',aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_len=' + totalSamples + ',atrim=end_sample=' + totalSamples + '[main_a]');

  let curVideo = input.baseVideoSource ?? '[0:v]';
  input.overlayItems.forEach((o, k) => {
    const nextTag = 'vcur' + k;
    // widthPct * scale defines the overlay width relative to the main canvas; height follows 16:9 with even dimensions.
    const ovW = Math.max(16, Math.round((width * o.widthPct * o.scale) / 2) * 2);
    const fadeIn = o.fadeInSec > 0 ? ',fade=t=in:st=0:d=' + Math.min(o.fadeInSec, o.durationSec).toFixed(3) + ':alpha=1' : '';
    const fadeOut = o.fadeOutSec > 0 ? ',fade=t=out:st=' + Math.max(0, o.durationSec - Math.min(o.fadeOutSec, o.durationSec)).toFixed(3) + ':d=' + Math.min(o.fadeOutSec, o.durationSec).toFixed(3) + ':alpha=1' : '';
    const srcStart = o.isImage ? 0 : o.sourceStartSec;
    const padSec = Math.max(0.2, durSec + 0.2);
    const trimDur = Math.max(0.05, o.durationSec).toFixed(4);
    const prep = o.isImage
      ? '[' + o.idx + ':v]scale=' + ovW + ':-2,format=rgba,colorchannelmixer=aa=' + o.opacity.toFixed(3) + ',fps=' + fpsNum + '/' + fpsDen + ',trim=duration=' + trimDur + ',setpts=PTS-STARTPTS' + fadeIn + fadeOut + ',tpad=stop_mode=clone:stop_duration=' + padSec.toFixed(3) + '[ovsrc' + o.idx + ']'
      : '[' + o.idx + ':v]trim=start=' + srcStart.toFixed(4) + ':duration=' + trimDur + ',setpts=(PTS-STARTPTS)/' + Math.max(0.25, Math.min(4, o.speed ?? 1)).toFixed(4) + ',scale=' + ovW + ':-2,format=rgba,colorchannelmixer=aa=' + o.opacity.toFixed(3) + fadeIn + fadeOut + ',tpad=stop_mode=clone:stop_duration=' + padSec.toFixed(3) + '[ovsrc' + o.idx + ']';
    vf.push(prep);
    const ovH = Math.max(16, Math.round((ovW * 9 / 16) / 2) * 2);
    const xNum = Math.min(1, Math.max(-1, o.posX));
    const yNum = Math.min(1, Math.max(-1, o.posY));
    const xPos = Math.round((width - ovW) / 2 + (xNum * width) / 2);
    const yPos = Math.round((height - ovH) / 2 + (yNum * height) / 2);
    vf.push(curVideo + '[ovsrc' + o.idx + ']overlay=x=' + String(xPos) + ':y=' + String(yPos) + ':enable=between(t\\,' + o.startSec.toFixed(4) + '\\,' + o.endSec.toFixed(4) + '):format=auto[' + nextTag + ']');
    curVideo = '[' + nextTag + ']';
  });

  const audioLabels: string[] = ['[main_a]'];
  for (const a of input.audioItems) {
    const outDur = Math.max(0.05, a.endSec - a.startSec);
    const srcDur = outDur * Math.max(0.25, Math.min(4, a.speed));
    const delayMs = Math.max(0, Math.round(a.startSec * 1000));
    const gain = a.muted ? 0 : a.volume * (a.isMusic ? input.musicVolume : 1);
    const fadeIn = a.fadeInSec > 0 ? ',afade=t=in:st=0:d=' + Math.min(a.fadeInSec, outDur).toFixed(3) : '';
    const fadeOut = a.fadeOutSec > 0 ? ',afade=t=out:st=' + Math.max(0, outDur - Math.min(a.fadeOutSec, outDur)).toFixed(3) + ':d=' + Math.min(a.fadeOutSec, outDur).toFixed(3) : '';
    const atempo = Math.abs(a.speed - 1) > 0.001 ? 'atempo=' + Math.min(2, Math.max(0.5, a.speed)).toFixed(3) + ',' : '';
    const lbl = 'aext' + a.idx;
    vf.push('[' + a.idx + ':a]atrim=start=' + a.sourceStartSec.toFixed(4) + ':duration=' + srcDur.toFixed(4) + ',asetpts=PTS-STARTPTS,' + atempo + 'aresample=' + sampleRate + ',aformat=sample_fmts=fltp:channel_layouts=stereo,volume=' + gain.toFixed(4) + fadeIn + fadeOut + ',apad=whole_len=' + Math.max(1, Math.round(outDur * sampleRate)) + ',atrim=end_sample=' + Math.max(1, Math.round(outDur * sampleRate)) + ',asetpts=PTS-STARTPTS,adelay=' + delayMs + '|' + delayMs + ',apad=whole_len=' + totalSamples + ',atrim=end_sample=' + totalSamples + '[' + lbl + ']');
    audioLabels.push('[' + lbl + ']');
  }

  let finalV = curVideo;
  const tKind = input.transitionKind ?? 'none';
  if (tKind !== 'none') {
    const tf = Math.max(0, input.transitionFrames ?? 8);
    const tSec = Math.min(durSec / 2, (tf * fpsDen) / Math.max(1, fpsNum));
    if (tSec > 0.001) {
      const tStart = Math.max(0, durSec - tSec);
      const tag = 'vtrans';
      const fadeType = tKind === 'dissolve' ? 'fade' : 'fade';
      vf.push(finalV + fadeType + '=t=in:st=0:d=' + tSec.toFixed(3) + ',' + fadeType + '=t=out:st=' + tStart.toFixed(3) + ':d=' + tSec.toFixed(3) + '[' + tag + ']');
      finalV = '[' + tag + ']';
    }
  }
  if (input.burnSubtitlesFile) {
    vf.push(finalV + 'subtitles=filename=' + input.burnSubtitlesFile + '[vfinal]');
    finalV = '[vfinal]';
  }
  const mapAudio = audioLabels.length > 1 ? '[amixed]' : '[main_a]';
  if (audioLabels.length > 1) {
    vf.push(audioLabels.join('') + 'amix=inputs=' + audioLabels.length + ':duration=longest:normalize=0,atrim=end_sample=' + totalSamples + ',asetpts=PTS-STARTPTS[amixed]');
  }
  return { filterComplex: vf.join(';'), mapVideo: finalV, mapAudio };
}

export async function renderMultitrackOverlayPass(input: MultitrackMixInput, runOverride?: RenderProcessRunner): Promise<{ mp4: Uint8Array; report: RenderReportInput }> {
  const timeoutMs = input.timeoutMs ?? 180_000;
  const dir = await mkdtemp(join(tmpdir(), 'acme-nle-mix-'));
  const run: RenderProcessRunner = runOverride ?? ((cmd, args, opts) => runProcessRaw(cmd, args, opts?.cwd ?? dir, opts?.timeoutMs ?? timeoutMs));
  try {
    const baseFile = 'base.mp4';
    await writeFile(join(dir, baseFile), input.baseMp4);
    const inputs: string[] = ['-i', baseFile];
    const overlayItems: Parameters<typeof buildOverlayMixFilter>[0]['overlayItems'] = [];
    const audioItems: Parameters<typeof buildOverlayMixFilter>[0]['audioItems'] = [];
    let inputIdx = 1;
    const fpsExpr = (input.fpsNum / input.fpsDen).toFixed(6);

    const durSecOf = (frames: number) => (frames * input.fpsDen) / input.fpsNum;
    const typeOf = (filePath: string): Promise<{ hasAudio: boolean; hasVideo: boolean }> => probeMedia(run, input.ffprobePath, filePath, timeoutMs).then(
      (p) => ({ hasAudio: p.streams.some((x) => x.codecType === 'audio'), hasVideo: p.streams.some((x) => x.codecType === 'video') }),
    ).catch(() => ({ hasAudio: true, hasVideo: true }));

    const baseTypes = await typeOf(join(dir, baseFile));

    let baseAudioSource = '[0:a]';
    let silenceIdx: number | null = null;
    for (const it of input.items) {
      const bytes = input.itemFiles.get(it.id);
      if (!bytes || it.endFrame <= it.startFrame) continue;
      const startSec = Math.max(0, durSecOf(it.startFrame));
      const endSec = Math.max(startSec + 0.05, durSecOf(it.endFrame));
      const isImage = it.trackKind === 'video_overlay' && (it.mediaContentType ?? '').startsWith('image/');
      const mp4SourceStartSec = Math.max(0, durSecOf(it.sourceStartFrame));
      const sourceStartSec = isImage ? 0 : mp4SourceStartSec;
      const outDur = endSec - startSec;
      const speed = Math.max(0.25, Math.min(4, it.speed));
      // For speed-changed media, consume sourceDur = outDur * speed from the source.
      const srcDur = isImage ? outDur : outDur * speed;
      const fname = 'trk-' + inputIdx + (isImage ? '.png' : (it.mediaContentType ?? '').startsWith('image/') ? '.png' : '.mp4');
      await writeFile(join(dir, fname), bytes);
      if (isImage) {
        // Loop a still image as a video stream for its full on-timeline duration.
        inputs.push('-loop', '1', '-framerate', fpsExpr, '-t', (Math.max(0.1, outDur) + 0.5).toFixed(4), '-i', fname);
      } else {
        inputs.push('-i', fname);
      }
      const fpath = join(dir, fname);
      const tr = isImage ? { hasAudio: false, hasVideo: true } : await typeOf(fpath);
      if (it.trackKind === 'video_overlay') {
        overlayItems.push({
          idx: inputIdx, startSec, endSec: Math.min(endSec, durSecOf(input.totalFrames)), durationSec: Math.max(0.05, srcDur), sourceStartSec,
          widthPct: it.widthPct, posX: it.posX, posY: it.posY, opacity: it.opacity, scale: it.scale,
          speed, fadeInSec: durSecOf(it.fadeInFrames), fadeOutSec: durSecOf(it.fadeOutFrames),
          hasAudio: tr.hasAudio, volume: it.volume, muted: it.muted, isImage, sourceIsStill: isImage,
        });
        if (!it.muted && tr.hasAudio && !isImage) {
          audioItems.push({ idx: inputIdx, startSec, endSec, sourceStartSec, speed, volume: it.volume, muted: it.muted, isMusic: false, fadeInSec: durSecOf(it.fadeInFrames), fadeOutSec: durSecOf(it.fadeOutFrames) });
        }
      } else if (tr.hasAudio) {
        audioItems.push({ idx: inputIdx, startSec, endSec, sourceStartSec, speed, volume: it.volume, muted: it.muted, isMusic: it.trackKind === 'music', fadeInSec: durSecOf(it.fadeInFrames), fadeOutSec: durSecOf(it.fadeOutFrames) });
      }
      inputIdx += 1;
    }

    if (overlayItems.length === 0 && audioItems.length === 0) {
      const checksum = createHash('sha256').update(input.baseMp4).digest('hex');
      const p = await probeMedia(run, input.ffprobePath, join(dir, baseFile), timeoutMs);
      return { mp4: input.baseMp4, report: evaluateRenderReport({ plan: { width: input.planWidth, height: input.planHeight, fpsNum: input.fpsNum, fpsDen: input.fpsDen, totalFrames: input.totalFrames, burnSubtitles: false, clips: [], srt: '' }, probe: p, checksum }) };
    }

    // If the base render carried no audio stream (e.g. an all-image timeline encoded with -an), add
    // an infinite stereo silence input as the dialogue bed so [0:a] references never fail.
    if (!baseTypes.hasAudio) {
      silenceIdx = inputIdx;
      inputs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      baseAudioSource = '[' + silenceIdx + ':a]';
      inputIdx += 1;
    }

    let srtFile: string | null = null;
    if (input.burnSubtitlesSrt && input.burnSubtitlesSrt.trim()) {
      await writeFile(join(dir, 'overlay.srt'), input.burnSubtitlesSrt, 'utf8');
      srtFile = 'overlay.srt';
    }
    const fc = buildOverlayMixFilter({
      width: input.planWidth, height: input.planHeight, fpsNum: input.fpsNum, fpsDen: input.fpsDen, totalFrames: input.totalFrames,
      overlayItems, audioItems, musicVolume: input.mix.musicVolume, transitionKind: input.mix.transitionKind, transitionFrames: input.mix.transitionFrames, burnSubtitlesFile: srtFile,
      baseAudioSource, ...(baseTypes.hasVideo ? { baseVideoSource: '[0:v]' } : {}),
    });
    const outName = 'mixed.mp4';
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...inputs,
      '-filter_complex', fc.filterComplex, '-map', fc.mapVideo, '-map', fc.mapAudio,
      '-frames:v', String(input.totalFrames),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      '-t', ((input.totalFrames * input.fpsDen) / input.fpsNum).toFixed(6),
      '-movflags', '+faststart', outName,
    ];
    const res = await run(input.ffmpegPath, args, { cwd: dir, timeoutMs });
    if (res.code !== 0) {
      throw new DomainError('INTERNAL_ERROR', '多轨混流 ffmpeg 渲染失败：' + res.stderr.slice(-400), { code: 'NLE_MIX_FFMPEG_FAILED' });
    }
    const mp4 = new Uint8Array(await readFile(join(dir, outName)));
    const probe = await probeMedia(run, input.ffprobePath, join(dir, outName), timeoutMs);
    const checksum = createHash('sha256').update(mp4).digest('hex');
    const report = evaluateRenderReport({
      plan: { width: input.planWidth, height: input.planHeight, fpsNum: input.fpsNum, fpsDen: input.fpsDen, totalFrames: input.totalFrames, burnSubtitles: Boolean(srtFile), clips: [], srt: '' },
      probe, checksum,
    });
    return { mp4, report };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Helper to read stored file bytes (mediaStore storage_key first, then inline project_file.content). */
export async function readStoredFileBytes(db: DbExecutor, projectId: string, fileId: string, mediaStore?: MediaStore): Promise<Uint8Array | null> {
  const pf = await db.query<{ content: Uint8Array | null; storage_key: string | null }>(
    'SELECT content, storage_key FROM project_file WHERE id = ? AND project_id = ? LIMIT 1', [fileId, projectId],
  );
  const r = pf.rows[0];
  if (!r) return null;
  if (r.storage_key && mediaStore) {
    const b = await mediaStore.get(r.storage_key).catch(() => null);
    if (b && b.byteLength > 0) return b;
  }
  if (r.content) return r.content instanceof Uint8Array ? r.content : new Uint8Array(Buffer.from(String(r.content), 'base64'));
  return null;
}

export { appendProjectEvent, renderDurationMs, parseProbeJson };
