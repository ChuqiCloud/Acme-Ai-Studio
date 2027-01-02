import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectExists, requireProjectPermission } from './projects.js';
import { buildMediaManifest, buildSrt, getCutRevision, getLatestCutRevision, type CutRevisionRecord } from './cut-timeline.js';
import {
  RenderEngineError, buildProjectPackage, buildRenderPlan, renderMp4,
  type PackageMediaFile, type RenderEngineOptions, type RenderPlan, type RenderReportInput,
} from './render-engine.js';
import type { MediaStore } from '../media/store.js';
import { getNleTimeline, readStoredFileBytes, renderMultitrackOverlayPass } from './nle-multitrack.js';

/**
 * P3-09 render exports: a render freezes the cut revision it was made from and records one
 * immutable output with its checksum plus a probe report. Two formats exist:
 * - mp4: real ffmpeg/ffprobe render (if the binary is missing the render fails with
 *   RENDER_TOOL_MISSING and says so; it never writes a fake "video").
 * - package: a portable ZIP (manifest.json, subtitles.srt, project.json and the referenced media
 *   files) that a clean instance can verify and re-open without the source instance.
 *
 * Render snapshots are mutable only in status/error/completed_at; outputs and reports are
 * append-only (enforced by triggers in migration 0023).
 */

export type RenderKind = 'review' | 'delivery';
export type RenderFormat = 'mp4' | 'package';
export type RenderOutputKind = 'mp4' | 'srt' | 'manifest_json' | 'project_json' | 'package';

export interface RenderOutputRecord {
  id: string;
  renderId: string;
  kind: RenderOutputKind;
  name: string;
  contentType: string;
  byteSize: number;
  checksum: string;
  createdAt: string;
}

export interface RenderReportRecord {
  id: string;
  renderId: string;
  status: 'passed' | 'warning' | 'failed';
  probedFrames: number;
  probedDurationMs: number;
  expectedFrames: number;
  expectedDurationMs: number;
  hasAudio: boolean;
  width: number;
  height: number;
  fpsNum: number;
  fpsDen: number;
  checksum: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface RenderRecord {
  id: string;
  projectId: string;
  cutRevisionId: string | null;
  cutRevisionNo: number;
  kind: RenderKind;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  format: RenderFormat;
  fpsNum: number;
  fpsDen: number;
  width: number;
  height: number;
  totalFrames: number;
  durationMs: number;
  burnSubtitles: boolean;
  snapshot: Record<string, unknown>;
  errorCode: string | null;
  errorMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  outputs: RenderOutputRecord[];
  report: RenderReportRecord | null;
}

export interface RenderSummary {
  id: string;
  cutRevisionId: string | null;
  cutRevisionNo: number;
  kind: RenderKind;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  format: RenderFormat;
  width: number;
  height: number;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  durationMs: number;
  burnSubtitles: boolean;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
  outputCount: number;
  reportStatus: 'passed' | 'warning' | 'failed' | null;
}

export interface CreateRenderInput {
  revisionId?: unknown;
  kind?: unknown;
  format?: unknown;
  width?: unknown;
  height?: unknown;
  burnSubtitles?: unknown;
  now?: Date;
}

export interface CreateRenderResult {
  render: RenderRecord;
}

export interface RenderServiceOptions {
  /** Optional media store directory label (clip bytes are read through the media store). */
  mediaDir?: string | undefined;
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
  /** Test injection: replaces the ffmpeg/ffprobe process runner. */
  runProcess?: RenderEngineOptions['runProcess'] | undefined;
  /** Test injection: replaces the MP4 engine entirely. */
  mp4Runner?: ((input: { plan: RenderPlan; clipFiles: Map<number, Uint8Array> }) => Promise<{ mp4: Uint8Array; report: RenderReportInput; srt: string }>) | undefined;
  timeoutMs?: number | undefined;
  now?: (() => Date) | undefined;
}

const MAX_DIMENSION = 8192;
const MIN_DIMENSION = 16;
const DEFAULT_REVISION_MISSING = 'RENDER_REVISION_REQUIRED';

function toNumber(value: unknown): number {
  return Number(value ?? 0);
}

function iso(value: string | Date | null): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

interface RenderRow {
  id: string; project_id: string; cut_revision_id: string | null; cut_revision_no: number | string;
  kind: RenderKind; status: RenderRecord['status']; format: RenderFormat;
  fps_num: number | string; fps_den: number | string; width: number | string; height: number | string;
  total_frames: number | string; duration_ms: number | string; burn_subtitles: number | boolean;
  snapshot: unknown; error_code: string | null; error_message: string | null;
  created_by: string | null; created_at: string | Date; started_at: string | Date | null; completed_at: string | Date | null;
}

interface OutputRow {
  id: string; render_id: string; kind: RenderOutputKind; name: string; content_type: string;
  storage_key: string; byte_size: number | string; checksum: string; created_at: string | Date;
}

interface ReportRow {
  id: string; render_id: string; status: 'passed' | 'warning' | 'failed';
  probed_frames: number | string; probed_duration_ms: number | string; expected_frames: number | string;
  expected_duration_ms: number | string; has_audio: number | boolean; width: number | string; height: number | string;
  fps_num: number | string; fps_den: number | string; checksum: string; details: unknown; created_at: string | Date;
}

function mapOutput(row: OutputRow): RenderOutputRecord {
  return {
    id: row.id, renderId: row.render_id, kind: row.kind, name: row.name, contentType: row.content_type,
    byteSize: toNumber(row.byte_size), checksum: row.checksum, createdAt: iso(row.created_at) as string,
  };
}

function mapReport(row: ReportRow): RenderReportRecord {
  return {
    id: row.id, renderId: row.render_id, status: row.status,
    probedFrames: toNumber(row.probed_frames), probedDurationMs: toNumber(row.probed_duration_ms),
    expectedFrames: toNumber(row.expected_frames), expectedDurationMs: toNumber(row.expected_duration_ms),
    hasAudio: row.has_audio === true || toNumber(row.has_audio) === 1,
    width: toNumber(row.width), height: toNumber(row.height), fpsNum: toNumber(row.fps_num), fpsDen: toNumber(row.fps_den),
    checksum: row.checksum, details: parseJsonObject(row.details), createdAt: iso(row.created_at) as string,
  };
}

async function readOutputs(db: DbExecutor, renderId: string): Promise<RenderOutputRecord[]> {
  const rows = await db.query<OutputRow>('SELECT id, render_id, kind, name, content_type, storage_key, byte_size, checksum, created_at FROM render_output WHERE render_id = ? ORDER BY created_at ASC, id ASC', [renderId]);
  return rows.rows.map(mapOutput);
}

async function readReport(db: DbExecutor, renderId: string): Promise<RenderReportRecord | null> {
  const rows = await db.query<ReportRow>('SELECT * FROM render_report WHERE render_id = ?', [renderId]);
  const row = rows.rows[0];
  return row === undefined ? null : mapReport(row);
}

async function readRender(db: DbExecutor, projectId: string, renderId: string): Promise<RenderRecord | null> {
  const rows = await db.query<RenderRow>('SELECT * FROM render_snapshot WHERE id = ? AND project_id = ?', [renderId, projectId]);
  const row = rows.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id, projectId: row.project_id, cutRevisionId: row.cut_revision_id, cutRevisionNo: toNumber(row.cut_revision_no),
    kind: row.kind, status: row.status, format: row.format, fpsNum: toNumber(row.fps_num), fpsDen: toNumber(row.fps_den),
    width: toNumber(row.width), height: toNumber(row.height), totalFrames: toNumber(row.total_frames), durationMs: toNumber(row.duration_ms),
    burnSubtitles: row.burn_subtitles === true || toNumber(row.burn_subtitles) === 1,
    snapshot: parseJsonObject(row.snapshot), errorCode: row.error_code, errorMessage: row.error_message,
    createdBy: row.created_by, createdAt: iso(row.created_at) as string, startedAt: iso(row.started_at), completedAt: iso(row.completed_at),
    outputs: await readOutputs(db, row.id), report: await readReport(db, row.id),
  };
}

export async function listRenders(db: DbExecutor, actor: Actor, projectId: string): Promise<{ renders: RenderSummary[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<RenderRow & { output_count: number | string; report_status: 'passed' | 'warning' | 'failed' | null }>(
    'SELECT r.*, (SELECT COUNT(*) FROM render_output o WHERE o.render_id = r.id) AS output_count, ' +
      '(SELECT p.status FROM render_report p WHERE p.render_id = r.id) AS report_status ' +
      'FROM render_snapshot r WHERE r.project_id = ? ORDER BY r.created_at DESC, r.id DESC',
    [projectId],
  );
  return {
    renders: rows.rows.map((row) => ({
      id: row.id, cutRevisionId: row.cut_revision_id, cutRevisionNo: toNumber(row.cut_revision_no), kind: row.kind, status: row.status,
      format: row.format, width: toNumber(row.width), height: toNumber(row.height), fpsNum: toNumber(row.fps_num), fpsDen: toNumber(row.fps_den),
      totalFrames: toNumber(row.total_frames), durationMs: toNumber(row.duration_ms),
      burnSubtitles: row.burn_subtitles === true || toNumber(row.burn_subtitles) === 1,
      errorCode: row.error_code, createdAt: iso(row.created_at) as string, completedAt: iso(row.completed_at),
      outputCount: toNumber(row.output_count), reportStatus: row.report_status,
    })),
  };
}

export async function getRender(db: DbExecutor, actor: Actor, projectId: string, renderId: string): Promise<RenderRecord> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const render = await readRender(db, projectId, renderId);
  if (render === null) throw new DomainError('NOT_FOUND', 'render not found in this project', { code: 'RENDER_NOT_FOUND', renderId });
  return render;
}

export interface RenderOutputContent {
  output: RenderOutputRecord;
  storageKey: string;
}

/** Resolves an output and its storage key; permission checks happen in the route. */
export async function getRenderOutputStorage(db: DbExecutor, projectId: string, renderId: string, outputId: string): Promise<RenderOutputContent> {
  const rows = await db.query<OutputRow>('SELECT * FROM render_output WHERE id = ? AND render_id = ? AND project_id = ?', [outputId, renderId, projectId]);
  const row = rows.rows[0];
  if (row === undefined) throw new DomainError('NOT_FOUND', 'render output not found', { code: 'RENDER_OUTPUT_NOT_FOUND', outputId });
  return { output: mapOutput(row), storageKey: row.storage_key };
}

interface ClipMediaRow {
  file_id: string | null; storage_key: string | null; content_type: string | null; checksum: string | null;
}

async function resolveClipMedia(db: DbExecutor, projectId: string, revision: CutRevisionRecord): Promise<Map<number, { fileId: string; storageKey: string; checksum: string; contentType: string; sourceKind: 'image' | 'video' }>> {
  const out = new Map<number, { fileId: string; storageKey: string; checksum: string; contentType: string; sourceKind: 'image' | 'video' }>();
  for (const clip of revision.clips) {
    // 1) cut_clip_media binding (video take or image media_object) takes precedence.
    const cmRows = await db.query<{ media_object_id: string; source_kind: string; storage_key: string; content_type: string }>(
      'SELECT media_object_id, source_kind, storage_key, content_type FROM cut_clip_media WHERE clip_id = ? AND project_id = ?',
      [clip.id, projectId],
    );
    const cm = cmRows.rows[0];
    if (cm !== undefined) {
      const moRows = await db.query<{ file_id: string; checksum: string; content_type: string }>(
        'SELECT mo.file_id AS file_id, COALESCE(pf.checksum, mo.checksum) AS checksum, mo.content_type AS content_type FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.id = ?',
        [cm.media_object_id],
      );
      const mo = moRows.rows[0];
      if (mo !== undefined) {
        out.set(clip.clipOrder, {
          fileId: mo.file_id, storageKey: cm.storage_key ?? '', checksum: mo.checksum,
          contentType: cm.content_type, sourceKind: cm.source_kind === 'video' ? 'video' : 'image',
        });
        continue;
      }
    }
    if (clip.candidateId === null) continue;
    const rows = await db.query<ClipMediaRow>(
      "SELECT ic.file_id, pf.storage_key, ic.content_type, ic.checksum FROM image_candidate ic " +
        "JOIN project_file pf ON pf.id = ic.file_id WHERE ic.id = ? AND ic.project_id = ? AND ic.status = 'ready'",
      [clip.candidateId, projectId],
    );
    const row = rows.rows[0];
    if (row !== undefined && row.storage_key !== null && row.file_id !== null && row.checksum !== null && row.content_type !== null) {
      out.set(clip.clipOrder, { fileId: row.file_id, storageKey: row.storage_key, checksum: row.checksum, contentType: row.content_type, sourceKind: 'image' });
    }
  }
  return out;
}

function validateCreate(input: CreateRenderInput): { revisionId: string | null; kind: RenderKind; format: RenderFormat; width: number; height: number; burnSubtitles: boolean } {
  const kind = input.kind === undefined ? 'review' : input.kind;
  if (kind !== 'review' && kind !== 'delivery') throw new DomainError('VALIDATION_FAILED', 'kind must be review or delivery', { code: 'RENDER_INVALID', field: 'kind' });
  const format = input.format === undefined ? 'mp4' : input.format;
  if (format !== 'mp4' && format !== 'package') throw new DomainError('VALIDATION_FAILED', 'format must be mp4 or package', { code: 'RENDER_INVALID', field: 'format' });
  const width = input.width === undefined ? 1280 : input.width;
  const height = input.height === undefined ? 720 : input.height;
  if (!isInt(width) || !isInt(height) || width < MIN_DIMENSION || height < MIN_DIMENSION || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new DomainError('VALIDATION_FAILED', 'width and height must be integers ' + MIN_DIMENSION + '..' + MAX_DIMENSION, { code: 'RENDER_INVALID', field: 'width/height' });
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new DomainError('VALIDATION_FAILED', 'width and height must be even for yuv420p output', { code: 'RENDER_INVALID', field: 'width/height' });
  }
  const burnSubtitles = input.burnSubtitles === undefined ? true : input.burnSubtitles;
  if (typeof burnSubtitles !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'burnSubtitles must be a boolean', { code: 'RENDER_INVALID', field: 'burnSubtitles' });
  const revisionId = input.revisionId === undefined || input.revisionId === null ? null : input.revisionId;
  if (revisionId !== null && typeof revisionId !== 'string') throw new DomainError('VALIDATION_FAILED', 'revisionId must be a string', { code: 'RENDER_INVALID', field: 'revisionId' });
  return { revisionId, kind, format, width, height, burnSubtitles };
}

function storageKeyFor(projectId: string, renderId: string, name: string): string {
  return 'renders/' + projectId + '/' + renderId + '/' + name;
}

/** Stores bytes in the media store (if provided) and returns the immutable object key. */
async function persistObject(mediaStore: MediaStore | undefined, key: string, bytes: Uint8Array): Promise<void> {
  if (mediaStore === undefined) return;
  const existing = await mediaStore.get(key).catch(() => null);
  if (existing !== null) return;
  await mediaStore.put(key, bytes);
}

export interface CreateRenderContext {
  db: Database;
  actor: Actor;
  projectId: string;
  input: CreateRenderInput;
  mediaStore?: MediaStore;
  options?: RenderServiceOptions;
}

/**
 * Creates a render snapshot, runs it to completion (synchronously in this process), and stores
 * the immutable output(s) and the probe report. A failed render records error_code/error_message
 * on the snapshot and returns it with status 'failed' (HTTP 200 for the created snapshot with its
 * failure state); callers see the render history either way.
 */
export async function createRender(ctx: CreateRenderContext): Promise<RenderRecord> {
  const { db, actor, projectId, input, mediaStore, options } = ctx;
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const parsed = validateCreate(input);
  const now = input.now ?? options?.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const revision = parsed.revisionId === null ? await getLatestCutRevision(db, projectId) : await getCutRevision(db, projectId, parsed.revisionId);
  if (revision === null) {
    throw new DomainError('VALIDATION_FAILED', 'there is no cut revision to render yet; save a rough cut first', { code: DEFAULT_REVISION_MISSING });
  }
  const renderId = randomUUID();
  const durationMs = Math.round((revision.totalFrames * 1000 * revision.fpsDen) / revision.fpsNum);
  const media = await resolveClipMedia(db, projectId, revision);
  const snapshot = {
    revisionId: revision.id,
    revisionNo: revision.revisionNo,
    fpsNum: revision.fpsNum,
    fpsDen: revision.fpsDen,
    totalFrames: revision.totalFrames,
    clips: revision.clips,
    cues: revision.cues,
    manifestRevisionId: revision.id,
  };
  // Freeze the snapshot before doing any work so a crash leaves an auditable pending row.
  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO render_snapshot (id, project_id, cut_revision_id, cut_revision_no, kind, status, format, fps_num, fps_den, width, height, total_frames, duration_ms, burn_subtitles, snapshot, created_by, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [renderId, projectId, revision.id, revision.revisionNo, parsed.kind, 'pending', parsed.format, revision.fpsNum, revision.fpsDen, parsed.width, parsed.height,
        revision.totalFrames, durationMs, parsed.burnSubtitles ? 1 : 0, JSON.stringify(snapshot), actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId, type: 'render.created', actorUserId: actor.userId,
      payload: { renderId, cutRevisionId: revision.id, cutRevisionNo: revision.revisionNo, kind: parsed.kind, format: parsed.format, width: parsed.width, height: parsed.height, totalFrames: revision.totalFrames },
      now,
    });
  });
  const startedIso = new Date().toISOString();
  await db.query("UPDATE render_snapshot SET status = 'running', started_at = ? WHERE id = ?", [startedIso, renderId]);

  const manifest = await buildMediaManifest(db, projectId, revision.id);
  const mediaDir = options?.mediaDir ?? '';

  try {
    // Load each clip's original bytes once; a clip whose media is unavailable renders as a
    // placeholder slate in MP4 and is recorded as missing (report warning) in a package.
    const clipFiles = new Map<number, Uint8Array>();
    const availableSources = new Set<number>();
    for (const [order, info] of media) {
      let bytes: Uint8Array | null = info.storageKey !== '' && mediaStore !== undefined
        ? await mediaStore.get(info.storageKey).catch(() => null)
        : null;
      if (bytes === null) {
        // Inline-uploaded files (and uploaded media whose storage key was not persisted) store bytes in project_file.content.
        const pfRows = await db.query<{ content: Uint8Array | null }>('SELECT content FROM project_file WHERE id = ? AND project_id = ?', [info.fileId, projectId]);
        const content = pfRows.rows[0]?.content;
        if (content !== undefined && content !== null) bytes = new Uint8Array(content);
      }
      if (bytes !== null) {
        clipFiles.set(order, bytes);
        availableSources.add(order);
      }
    }
    if (parsed.format === 'mp4') {
      const videoClipOrders = new Set<number>();
      for (const [order, info] of media) if (info.sourceKind === 'video') videoClipOrders.add(order);
      const plan = buildRenderPlan({ revision, width: parsed.width, height: parsed.height, burnSubtitles: parsed.burnSubtitles, availableSources, videoClipOrders });
      // Apply per-clip audio gain / mute side-table transforms and loudness normalization before base render.
      try {
        const nle = await getNleTimeline(db, actor, projectId, revision.id);
        plan.normalizeDialogue = nle.mix.normalizeDialogue;
        for (const c of plan.clips) {
          const clipRec = revision.clips.find((rc) => rc.clipOrder === c.clipOrder);
          const tf = clipRec ? nle.transforms[clipRec.id] : undefined;
          if (tf) { c.audioGain = tf.volume; c.muted = tf.muted; }
        }
      } catch { /* side table optional */ }
      const runner = options?.mp4Runner ?? ((input: { plan: RenderPlan; clipFiles: Map<number, Uint8Array> }) => renderMp4(input, {
        mediaDir, ...(options?.ffmpegPath === undefined ? {} : { ffmpegPath: options.ffmpegPath }),
        ...(options?.ffprobePath === undefined ? {} : { ffprobePath: options.ffprobePath }),
        ...(options?.runProcess === undefined ? {} : { runProcess: options.runProcess }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }));
      let result = await runner({ plan, clipFiles });
      // Multi-track overlay & audio-track mix pass (画中画叠加、配音/音乐/音效轨) when side tracks exist.
      try {
        const nle = await getNleTimeline(db, actor, projectId, revision.id);
        const activeItems = nle.items.filter((it) => it.endFrame > it.startFrame && it.mediaObjectId);
        if (activeItems.length > 0) {
          const itemFiles = new Map<string, Uint8Array>();
          for (const it of activeItems) {
            if (!it.mediaFileId) continue;
            const b = await readStoredFileBytes(db, projectId, it.mediaFileId, mediaStore);
            if (b) itemFiles.set(it.id, b);
          }
          const mixRes = await renderMultitrackOverlayPass({
            baseMp4: result.mp4, planWidth: plan.width, planHeight: plan.height, fpsNum: plan.fpsNum, fpsDen: plan.fpsDen, totalFrames: plan.totalFrames,
            burnSubtitlesSrt: parsed.burnSubtitles && !options?.runProcess ? null : null, // subtitles already burned into base render above
            items: nle.items, itemFiles, mix: nle.mix,
            ffmpegPath: options?.ffmpegPath ?? process.env.ACME_FFMPEG_PATH ?? 'ffmpeg',
            ffprobePath: options?.ffprobePath ?? process.env.ACME_FFPROBE_PATH ?? 'ffprobe',
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          }, options?.runProcess);
          if (mixRes.report.status !== 'failed') {
            result = { mp4: mixRes.mp4, report: { ...mixRes.report, details: { ...mixRes.report.details, multitrackItems: activeItems.length } }, srt: result.srt };
          } else {
            result.report = { ...result.report, status: 'warning', details: { ...result.report.details, multitrackWarning: mixRes.report.details.issues ?? '多轨叠加预检提示' } };
          }
        }
      } catch (mixErr) {
        result.report = { ...result.report, status: result.report.status === 'failed' ? 'failed' : 'warning', details: { ...result.report.details, multitrackError: mixErr instanceof Error ? mixErr.message : String(mixErr) } };
      }
      if (result.report.status === 'failed') {
        const reason = Array.isArray((result.report.details as { issues?: unknown }).issues) ? ((result.report.details as { issues: string[] }).issues.join('; ')) : 'probe mismatch';
        throw new RenderEngineError('RENDER_PROBE_MISMATCH', 'rendered MP4 does not match the expected plan: ' + reason, { report: result.report });
      }
      const completedIso = new Date().toISOString();
      const mp4Key = storageKeyFor(projectId, renderId, 'output.mp4');
      const srtKey = storageKeyFor(projectId, renderId, 'subtitles.srt');
      const manifestKey = storageKeyFor(projectId, renderId, 'manifest.json');
      const srtBytes = new Uint8Array(Buffer.from(result.srt, 'utf8'));
      const manifestBytes = new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
      await persistObject(mediaStore, mp4Key, result.mp4);
      await persistObject(mediaStore, srtKey, srtBytes);
      await persistObject(mediaStore, manifestKey, manifestBytes);
      await db.transaction(async (tx) => {
        await insertOutput(tx, renderId, projectId, 'mp4', 'render-' + revision.revisionNo + '.mp4', 'video/mp4', mp4Key, result.mp4, completedIso);
        if (srtBytes.byteLength > 0) {
          await insertOutput(tx, renderId, projectId, 'srt', 'render-' + revision.revisionNo + '.srt', 'application/x-subrip', srtKey, srtBytes, completedIso);
        }
        await insertOutput(tx, renderId, projectId, 'manifest_json', 'manifest.json', 'application/json', manifestKey, manifestBytes, completedIso);
        await insertReport(tx, renderId, projectId, result.report, completedIso);
        await tx.query("UPDATE render_snapshot SET status = 'succeeded', completed_at = ? WHERE id = ?", [completedIso, renderId]);
        await appendProjectEvent(tx, {
          projectId, type: 'render.succeeded', actorUserId: actor.userId,
          payload: { renderId, format: 'mp4', reportStatus: result.report.status, probedFrames: result.report.probedFrames },
          now: new Date(completedIso),
        });
      });
    } else {
      // Project package: zip with manifest, SRT, project.json and referenced media bytes.
      const srt = buildSrtForRevision(revision);
      const packageMedia: PackageMediaFile[] = [];
      for (const clip of revision.clips) {
        const info = media.get(clip.clipOrder);
        const bytes: Uint8Array | null = info === undefined ? null : (clipFiles.get(clip.clipOrder) ?? null);
        const lower = (info?.contentType ?? '').toLowerCase();
        const ext = lower.includes('mp4') || info?.sourceKind === 'video' ? 'mp4' : lower.includes('png') ? 'png' : lower.includes('jpeg') || lower.includes('jpg') ? 'jpg' : lower.includes('webp') ? 'webp' : 'bin';
        packageMedia.push({
          packagePath: 'media/clip-' + String(clip.clipOrder).padStart(3, '0') + '.' + ext,
          fileId: info?.fileId ?? null, clipOrder: clip.clipOrder, shotId: clip.shotId, shotNo: clip.shotNo, title: clip.title,
          checksum: info?.checksum ?? null, contentType: info?.contentType ?? null, bytes,
        });
      }
      const projectRows = await db.query<{ id: string; name: string; template: string; aspect: string; budget_limit: number | string; egress_policy: string; policy_version: number | string }>('SELECT id, name, template, aspect, budget_limit, egress_policy, policy_version FROM project WHERE id = ?', [projectId]);
      const p = projectRows.rows[0];
      if (p === undefined) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
      const completedIso = new Date().toISOString();
      const ffmpegUsed = false;
      const built = buildProjectPackage({
        project: { id: p.id, name: p.name, template: p.template, aspect: p.aspect, budgetLimit: toNumber(p.budget_limit), egressPolicy: p.egress_policy, policyVersion: toNumber(p.policy_version) },
        revision, manifest, srt, media: packageMedia, generatedAt: completedIso, renderId,
        width: parsed.width, height: parsed.height, burnSubtitles: parsed.burnSubtitles, ffmpegUsed,
      });
      const packageKey = storageKeyFor(projectId, renderId, 'package.zip');
      const srtKey = storageKeyFor(projectId, renderId, 'subtitles.srt');
      const manifestKey = storageKeyFor(projectId, renderId, 'manifest.json');
      const srtBytes = new Uint8Array(Buffer.from(srt, 'utf8'));
      const manifestBytes = new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
      await persistObject(mediaStore, packageKey, built.zip);
      if (srtBytes.byteLength > 0) await persistObject(mediaStore, srtKey, srtBytes);
      await persistObject(mediaStore, manifestKey, manifestBytes);
      const zipSha = createHash('sha256').update(built.zip).digest('hex');
      const expectedFrames = revision.totalFrames;
      const expectedMs = durationMs;
      // A clip without a candidate is an intentional placeholder; a clip referencing a candidate
      // whose bytes are gone is a genuine gap and downgrades the report to warning.
      const missingMedia = packageMedia.filter((m, i) => m.bytes === null && (revision.clips[i]?.candidateId !== null || revision.clips[i]?.mediaObjectId != null)).length;
      const report: RenderReportInput = {
        status: missingMedia === 0 ? 'passed' : 'warning',
        probedFrames: expectedFrames,
        probedDurationMs: expectedMs,
        expectedFrames,
        expectedDurationMs: expectedMs,
        hasAudio: false,
        width: parsed.width,
        height: parsed.height,
        fpsNum: revision.fpsNum,
        fpsDen: revision.fpsDen,
        checksum: zipSha,
        details: {
          kind: 'package',
          entries: built.index.length,
          presentMedia: packageMedia.length - missingMedia,
          missingMedia,
          media: built.index,
        },
      };
      await db.transaction(async (tx) => {
        await insertOutput(tx, renderId, projectId, 'package', 'project-r' + revision.revisionNo + '.zip', 'application/zip', packageKey, built.zip, completedIso);
        if (srtBytes.byteLength > 0) {
          await insertOutput(tx, renderId, projectId, 'srt', 'subtitles.srt', 'application/x-subrip', srtKey, srtBytes, completedIso);
        }
        await insertOutput(tx, renderId, projectId, 'manifest_json', 'manifest.json', 'application/json', manifestKey, manifestBytes, completedIso);
        await insertReport(tx, renderId, projectId, report, completedIso);
        await tx.query("UPDATE render_snapshot SET status = 'succeeded', completed_at = ? WHERE id = ?", [completedIso, renderId]);
        await appendProjectEvent(tx, {
          projectId, type: 'render.succeeded', actorUserId: actor.userId,
          payload: { renderId, format: 'package', reportStatus: report.status, entries: built.index.length },
          now: new Date(completedIso),
        });
      });
    }
  } catch (error) {
    const code = error instanceof RenderEngineError ? error.code : 'RENDER_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    const failedIso = new Date().toISOString();
    await db.transaction(async (tx) => {
      await tx.query("UPDATE render_snapshot SET status = 'failed', error_code = ?, error_message = ?, completed_at = ? WHERE id = ?", [code, message.slice(0, 500), failedIso, renderId]);
      await appendProjectEvent(tx, {
        projectId, type: 'render.failed', actorUserId: actor.userId,
        payload: { renderId, format: parsed.format, code },
        now: new Date(failedIso),
      });
    });
  }
  const finished = await readRender(db, projectId, renderId);
  if (finished === null) throw new DomainError('INTERNAL_ERROR', 'render snapshot disappeared after creation', { renderId });
  return finished;
}

function buildSrtForRevision(revision: CutRevisionRecord): string {
  // Imported lazily to keep this module's exports focused; cut-timeline owns SRT formatting.
  return buildSrt(revision);
}

async function insertOutput(tx: DbExecutor, renderId: string, projectId: string, kind: RenderOutputKind, name: string, contentType: string, storageKey: string, bytes: Uint8Array, createdAt: string): Promise<void> {
  const checksum = createHash('sha256').update(bytes).digest('hex');
  await tx.query(
    'INSERT INTO render_output (id, render_id, project_id, kind, name, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [randomUUID(), renderId, projectId, kind, name, contentType, storageKey, bytes.byteLength, checksum, createdAt],
  );
}

async function insertReport(tx: DbExecutor, renderId: string, projectId: string, report: RenderReportInput, createdAt: string): Promise<void> {
  await tx.query(
    'INSERT INTO render_report (id, render_id, project_id, status, probed_frames, probed_duration_ms, expected_frames, expected_duration_ms, has_audio, width, height, fps_num, fps_den, checksum, details, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [randomUUID(), renderId, projectId, report.status, report.probedFrames, report.probedDurationMs, report.expectedFrames, report.expectedDurationMs,
      report.hasAudio ? 1 : 0, report.width, report.height, report.fpsNum, report.fpsDen, report.checksum, JSON.stringify(report.details), createdAt],
  );
}

export { requireProjectExists };
