import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database, DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';
import { createMediaObject, getAsset, type MediaObjectRecord } from './content.js';
import { getEffectiveLicense } from './asset-governance.js';

/**
 * Audio track extraction & character reference voice (preview hardening).
 *
 * 1. extractVideoAudioTrack: pulls the audio track from a project video media_object or a rendered
 *    MP4, analyses energy windows with ffmpeg silencedetect, picks the loudest continuous segment
 *    (or honours explicit startMs/durationMs supplied after the user previews the waveform),
 *    applies light voice cleanup (high-pass rumble cut, optional FFT denoise, loudness
 *    normalisation to -16 LUFS) and persists a standard WAV plus an MP3 preview into private
 *    storage and project_file + media_object(kind='audio').
 *
 * 2. bindCharacterVoice: creates an immutable new asset_revision (asset_revision rows are
 *    append-only and never UPDATEd) carrying attributes.referenceVoiceMediaObjectId plus the
 *    inherited image references of the base revision, and links the audio media_object on
 *    asset_revision_media with role='reference'. Licence governance is respected by voice
 *    resolution on external routes.
 *
 * 3. resolveVoiceReferencesForPayload: for a video generation job with shotId (or explicit
 *    characterAssetIds), resolves the character revisions actually bound to that shot (via
 *    shot_binding -> asset_revision, never "latest revision" by accident), checks voice revision
 *    licence status/scope, and returns up to 3 reference audio media ids (ordered by shot binding
 *    order), ready to be converted to verified data: URIs by preparePayloadForChannelAdapter.
 */

export interface AudioExtractionOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface AudioTrackAnalysis {
  hasAudio: boolean;
  durationMs: number;
  codec: string | null;
  sampleRate: number | null;
  channels: number | null;
  /** Suggested segment (best active window or full track). */
  suggestedStartMs: number;
  suggestedDurationMs: number;
  peaks: number[];
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  sample_rate?: string;
  channels?: number;
}

function readSourceBytes(
  db: Database,
  store: MediaStore,
  projectId: string,
  input: { mediaObjectId?: string; renderId?: string; renderOutputId?: string },
): Promise<{ bytes: Uint8Array; label: string; sourceKind: string; sourceId: string; checksum: string }> {
  return (async () => {
    if (typeof input.renderId === 'string' && input.renderId.length > 0) {
      const rows = await db.query<{ id: string; kind: string; name: string; storage_key: string; checksum: string }>(
        'SELECT id, kind, name, storage_key, checksum FROM render_output WHERE project_id = ? AND render_id = ? AND ' +
          (input.renderOutputId !== undefined ? 'id = ?' : "kind = 'mp4'"),
        input.renderOutputId !== undefined ? [projectId, input.renderId, input.renderOutputId] : [projectId, input.renderId],
      );
      const row = rows.rows[0];
      if (!row) throw new DomainError('NOT_FOUND', 'render MP4 output not found', { code: 'RENDER_OUTPUT_NOT_FOUND' });
      const bytes = await store.get(row.storage_key).catch(() => null);
      if (!bytes) throw new DomainError('NOT_FOUND', 'render MP4 bytes missing', { code: 'MEDIA_BYTES_MISSING' });
      return { bytes, label: row.name, sourceKind: 'render', sourceId: row.id, checksum: row.checksum };
    }
    const mediaObjectId = String(input.mediaObjectId ?? '');
    const rows = await db.query<{ storage_key: string | null; content_type: string; name: string; checksum: string; content: unknown }>(
      'SELECT pf.storage_key, pf.content_type, pf.name, pf.checksum, pf.content FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.id = ? AND mo.project_id = ?',
      [mediaObjectId, projectId],
    );
    const row = rows.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'source media object not found', { code: 'MEDIA_OBJECT_NOT_FOUND', mediaObjectId });
    if (row.storage_key !== null) {
      const bytes = await store.get(row.storage_key).catch(() => null);
      if (!bytes) throw new DomainError('CONFLICT', 'source media bytes missing from private storage', { code: 'MEDIA_BYTES_MISSING' });
      return { bytes, label: row.name, sourceKind: 'media_object', sourceId: mediaObjectId, checksum: row.checksum };
    }
    const raw = row.content;
    const bytes = raw instanceof Uint8Array ? new Uint8Array(raw) : new Uint8Array(Buffer.from(String(raw), 'base64'));
    return { bytes, label: row.name, sourceKind: 'media_object', sourceId: mediaObjectId, checksum: row.checksum };
  })();
}

function execTool(file: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000 });
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    throw new DomainError('UPSTREAM_UNAVAILABLE', file + ' binary is not installed on this server', { code: 'RENDER_TOOL_MISSING', tool: file });
  }
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function parsePeaksFromSilence(stderr: string, durationSec: number, bucketCount: number): { windows: Array<{ start: number; end: number; active: boolean }>; peaks: number[] } {
  const events = [...stderr.matchAll(/silence_(start|end):\s*(-?[0-9.]+)/g)].map((m) => ({ type: m[1], t: Number(m[2]) }));
  const windows: Array<{ start: number; end: number; active: boolean }> = [];
  let cursor = 0;
  let inSilence = false;
  for (const ev of events) {
    if (ev.type === 'start' && !inSilence) {
      if (ev.t > cursor + 0.02) windows.push({ start: cursor, end: Math.min(ev.t, durationSec), active: true });
      cursor = ev.t;
      inSilence = true;
    } else if (ev.type === 'end' && inSilence) {
      if (ev.t > cursor + 0.02) windows.push({ start: cursor, end: Math.min(ev.t, durationSec), active: false });
      cursor = ev.t;
      inSilence = false;
    }
  }
  if (cursor < durationSec) windows.push({ start: cursor, end: durationSec, active: !inSilence });

  // Coarse relative activity envelope for UI preview (0..1 per bucket)
  const peaks = new Array<number>(bucketCount).fill(0);
  for (const w of windows) {
    if (!w.active) continue;
    const i0 = Math.max(0, Math.floor((w.start / Math.max(durationSec, 0.001)) * bucketCount));
    const i1 = Math.min(bucketCount - 1, Math.ceil((w.end / Math.max(durationSec, 0.001)) * bucketCount) - 1);
    for (let i = i0; i <= i1; i++) peaks[i] = Math.max(peaks[i] ?? 0, Math.min(1, (w.end - w.start) / Math.max(0.4, durationSec / bucketCount)));
  }
  return { windows, peaks };
}

/** Picks the longest contiguous active window (merging gaps < 0.35s), else full track. */
function pickBestSegment(windows: Array<{ start: number; end: number; active: boolean }>, durationSec: number): { start: number; duration: number } {
  const active = windows.filter((w) => w.active && w.end - w.start >= 0.2).sort((a, b) => a.start - b.start);
  if (active.length === 0) return { start: 0, duration: Math.min(durationSec, 15) };
  const groups: Array<{ start: number; end: number }> = [];
  for (const w of active) {
    const last = groups[groups.length - 1];
    if (last && w.start - last.end <= 0.35) last.end = Math.max(last.end, w.end);
    else groups.push({ start: w.start, end: w.end });
  }
  groups.sort((a, b) => (b.end - b.start) - (a.end - a.start));
  const best = groups[0]!;
  const pad = 0.15;
  const start = Math.max(0, best.start - pad);
  const end = Math.min(durationSec, best.end + pad, start + 15);
  return { start: Number(start.toFixed(3)), duration: Number(Math.max(0.5, end - start).toFixed(3)) };
}

export async function analyzeVideoAudio(input: {
  bytes: Uint8Array;
  extension?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
}): Promise<AudioTrackAnalysis> {
  const ffprobe = input.ffprobePath ?? (process.env.ACME_FFPROBE_PATH || 'ffprobe');
  const ffmpeg = input.ffmpegPath ?? (process.env.ACME_FFMPEG_PATH || 'ffmpeg');
  const dir = mkdtempSync(join(tmpdir(), 'acme-audio-probe-'));
  try {
    const src = join(dir, 'source' + (input.extension ?? '.mp4'));
    writeFileSync(src, Buffer.from(input.bytes));
    const probe = execTool(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', src]);
    if (probe.status !== 0) throw new DomainError('VALIDATION_FAILED', 'source file is not a readable media container', { code: 'MEDIA_PROBE_FAILED' });
    const parsed = JSON.parse(probe.stdout) as { format?: { duration?: string }; streams?: ProbeStream[] };
    const astream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio');
    const durationSec = Number(parsed.format?.duration ?? 0) || 0;
    if (!astream) {
      return { hasAudio: false, durationMs: Math.round(durationSec * 1000), codec: null, sampleRate: null, channels: null, suggestedStartMs: 0, suggestedDurationMs: 0, peaks: [] };
    }
    const detect = execTool(ffmpeg, ['-hide_banner', '-i', src, '-vn', '-af', 'silencedetect=noise=-38dB:d=0.25', '-f', 'null', '-']);
    const { windows, peaks } = parsePeaksFromSilence(detect.stderr, Math.max(durationSec, 0.1), 64);
    const best = pickBestSegment(windows, durationSec);
    return {
      hasAudio: true,
      durationMs: Math.round(durationSec * 1000),
      codec: astream.codec_name ?? null,
      sampleRate: astream.sample_rate ? Number(astream.sample_rate) : null,
      channels: astream.channels ?? null,
      suggestedStartMs: Math.round(best.start * 1000),
      suggestedDurationMs: Math.round(best.duration * 1000),
      peaks,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function extractVideoAudioTrack(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: {
    projectId: string;
    mediaObjectId?: string;
    renderId?: string;
    renderOutputId?: string;
    startMs?: number;
    durationMs?: number;
    cleanup?: 'voice' | 'clean' | 'raw';
    format?: 'wav' | 'mp3';
    fullTrack?: boolean;
    name?: string;
    inputExtension?: string;
    options?: AudioExtractionOptions;
  },
): Promise<{ mediaObject: MediaObjectRecord; analysis: AudioTrackAnalysis; segment: { startMs: number; durationMs: number }; downloadName: string }> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  await requireProjectPermission(db, actor, input.projectId, 'file_download');
  const source = await readSourceBytes(db, store, input.projectId, input);
  const analysis = await analyzeVideoAudio({
    bytes: source.bytes,
    ...(input.options?.ffmpegPath !== undefined ? { ffmpegPath: input.options.ffmpegPath } : (process.env.ACME_FFMPEG_PATH ? { ffmpegPath: process.env.ACME_FFMPEG_PATH } : {})),
    ...(input.options?.ffprobePath !== undefined ? { ffprobePath: input.options.ffprobePath } : (process.env.ACME_FFPROBE_PATH ? { ffprobePath: process.env.ACME_FFPROBE_PATH } : {})),
  });
  if (!analysis.hasAudio) {
    throw new DomainError('CONFLICT', 'source video has no audio track to extract', { code: 'AUDIO_TRACK_MISSING' });
  }

  const maxStart = Math.max(0, analysis.durationMs - 200);
  let startMs: number;
  let durationMs: number;
  if (input.fullTrack === true) {
    startMs = 0;
    durationMs = analysis.durationMs;
  } else if (input.startMs !== undefined || input.durationMs !== undefined) {
    startMs = Math.min(maxStart, Math.max(0, Math.round(Number(input.startMs ?? analysis.suggestedStartMs))));
    durationMs = Math.round(Number(input.durationMs ?? analysis.suggestedDurationMs));
  } else {
    startMs = analysis.suggestedStartMs;
    durationMs = analysis.suggestedDurationMs;
  }
  const maxDuration = input.fullTrack === true ? 3_600_000 : 60_000;
  if (!Number.isSafeInteger(durationMs) || durationMs < 200 || durationMs > maxDuration || startMs + durationMs > analysis.durationMs + 200) {
    throw new DomainError('VALIDATION_FAILED', 'audio segment duration must be between 0.2s and 60s within the source duration', { code: 'AUDIO_SEGMENT_INVALID', startMs, durationMs });
  }

  const cleanup = input.cleanup ?? 'voice';
  const format = input.format ?? 'wav';
  const dir = mkdtempSync(join(tmpdir(), 'acme-audio-extract-'));
  try {
    const cleanExt = (input.inputExtension ?? source.label.split('.').pop() ?? 'mp4').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'mp4';
    const src = join(dir, 'source.' + cleanExt);
    const out = join(dir, format === 'wav' ? 'track.wav' : 'track.mp3');
    writeFileSync(src, Buffer.from(source.bytes));
    const filters: string[] = [];
    if (cleanup === 'voice') filters.push('highpass=f=90', 'afftdn=nf=-25', 'loudnorm=I=-16:TP=-1.5:LRA=11');
    else if (cleanup === 'clean') filters.push('highpass=f=70', 'loudnorm=I=-16:TP=-1.5:LRA=11');
    const args = [
      '-v', 'error', '-y', '-ss', (startMs / 1000).toFixed(3), '-t', (durationMs / 1000).toFixed(3), '-i', src,
      ...(filters.length > 0 ? ['-af', filters.join(',')] : []),
      '-vn',
      ...(format === 'wav' ? ['-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le'] : ['-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-q:a', '3']),
      out,
    ];
    const run = execTool(input.options?.ffmpegPath ?? (process.env.ACME_FFMPEG_PATH || 'ffmpeg'), args);
    if (run.status !== 0) {
      throw new DomainError('INTERNAL_ERROR', 'ffmpeg audio extraction failed: ' + run.stderr.trim().slice(0, 300), { code: 'AUDIO_EXTRACT_FAILED' });
    }
    const outBytes = new Uint8Array(readFileSync(out));
    if (outBytes.byteLength === 0) throw new DomainError('INTERNAL_ERROR', 'ffmpeg produced an empty audio file', { code: 'AUDIO_EXTRACT_FAILED' });
    const checksum = createHash('sha256').update(outBytes).digest('hex');
    const contentType = format === 'wav' ? 'audio/wav' : 'audio/mpeg';
    const storageKey = 'audio-extract/' + input.projectId + '/' + checksum + '.' + format;
    if (await store.get(storageKey) === null) await store.put(storageKey, outBytes);

    const baseName = (input.name ?? source.label.replace(/\.[^.]+$/, '') + '-' + (cleanup === 'voice' ? '人声参考' : '音轨')).slice(0, 160);
    const fileName = baseName + '.' + format;
    const fileId = randomUUID();
    const nowIso = new Date().toISOString();
    await db.transaction(async (tx) => {
      await tx.query(
        'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [fileId, input.projectId, fileName, 'original', contentType, storageKey, outBytes.byteLength, checksum, actor.userId, nowIso],
      );
    });
    const mediaObject = await createMediaObject(db, actor, {
      projectId: input.projectId, fileId, kind: 'audio', mediaKind: 'original', durationMs,
    });
    await appendProjectEvent(db, {
      projectId: input.projectId, type: 'audio.extracted', actorUserId: actor.userId,
      payload: { mediaObjectId: mediaObject.id, sourceKind: source.sourceKind, sourceId: source.sourceId, startMs, durationMs, cleanup, format, checksum },
      now: new Date(nowIso),
    });
    return { mediaObject, analysis, segment: { startMs, durationMs }, downloadName: fileName };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function bindCharacterVoice(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: {
    projectId: string;
    assetId: string;
    voiceMediaObjectId: string | null;
    upstreamVoiceAssetId?: string | null;
    label?: string;
    baseRevisionId?: string;
    copyMedia?: boolean;
  },
): Promise<{ asset: Awaited<ReturnType<typeof getAsset>>; revisionId: string; revisionNo: number }> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const asset = await getAsset(db, input.projectId, input.assetId);
  if (asset.kind !== 'character') {
    throw new DomainError('VALIDATION_FAILED', 'reference voice can only be bound to character assets', { code: 'VOICE_ASSET_KIND_INVALID', assetKind: asset.kind });
  }
  const upstreamVoiceId = typeof input.upstreamVoiceAssetId === 'string' && input.upstreamVoiceAssetId.trim().length > 0
    ? input.upstreamVoiceAssetId.trim() : null;
  // Both local voiceMediaObjectId and platform upstreamVoiceAssetId may coexist on one character revision;
  // media-transfer selects the appropriate reference automatically per target model profile (asset_id vs audio_file).
  let voiceMeta: { contentType: string; durationMs: number | null } | null = null;
  if (input.voiceMediaObjectId !== null) {
    const rows = await db.query<{ content_type: string; duration_ms: number | null }>(
      'SELECT content_type, duration_ms FROM media_object WHERE id = ? AND project_id = ?',
      [input.voiceMediaObjectId, input.projectId],
    );
    const row = rows.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'voice media object not found in this project', { code: 'VOICE_MEDIA_NOT_FOUND' });
    if (!row.content_type.startsWith('audio/')) {
      throw new DomainError('VALIDATION_FAILED', 'reference voice media object must have audio content_type', { code: 'VOICE_MEDIA_NOT_AUDIO', contentType: row.content_type });
    }
    voiceMeta = { contentType: row.content_type, durationMs: row.duration_ms === null ? null : Number(row.duration_ms) };
  }

  const revisions = asset.revisions ?? [];
  const baseRev = input.baseRevisionId !== undefined
    ? revisions.find((r) => r.id === input.baseRevisionId)
    : revisions[revisions.length - 1];
  if (input.baseRevisionId !== undefined && !baseRev) {
    throw new DomainError('NOT_FOUND', 'baseRevisionId not found on this asset', { code: 'ASSET_REVISION_NOT_FOUND' });
  }
  const now = new Date();
  const nowIso = now.toISOString();

  const created = await db.transaction(async (tx) => {
    const maxRow = await tx.query<{ n: number | string }>('SELECT COALESCE(MAX(revision_no), 0) AS n FROM asset_revision WHERE asset_id = ?', [input.assetId]);
    const revisionNo = Number(maxRow.rows[0]?.n ?? 0) + 1;
    const revisionId = randomUUID();
    const attributes: Record<string, unknown> = {
      ...(baseRev ? baseRev.attributes : {}),
      referenceVoiceMediaObjectId: input.voiceMediaObjectId,
      referenceVoiceSource: upstreamVoiceId !== null ? 'upstream_asset' : 'audio-extract',
      ...(upstreamVoiceId !== null ? { upstreamVoiceAssetId: upstreamVoiceId } : { upstreamVoiceAssetId: null }),
    };
    if (voiceMeta?.durationMs != null) attributes.referenceVoiceDurationMs = voiceMeta.durationMs;
    const label = input.label ?? (input.voiceMediaObjectId === null ? '解除参考音色' : '绑定参考音色 v' + String(revisionNo));
    const mediaLinks: Array<{ mediaObjectId: string; role: 'original' | 'reference' | 'proxy'; sortOrder: number }> = [];
    if (input.copyMedia !== false && baseRev) {
      // Carry forward non-audio reference images (and mark their roles) so a character keeps its look.
      let sort = 0;
      for (const m of baseRev.media) {
        const ct = (m.media as { contentType?: string } | null)?.contentType ?? '';
        if (ct.startsWith('audio/')) continue;
        mediaLinks.push({ mediaObjectId: m.mediaObjectId, role: m.role, sortOrder: sort++ });
      }
    }
    if (input.voiceMediaObjectId !== null) {
      mediaLinks.push({ mediaObjectId: input.voiceMediaObjectId, role: 'reference', sortOrder: 100 });
    }
    await tx.query(
      'INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [revisionId, input.assetId, input.projectId, revisionNo, label, baseRev?.description ?? '', JSON.stringify(attributes), actor.userId, nowIso],
    );
    for (const link of mediaLinks) {
      await tx.query(
        'INSERT INTO asset_revision_media (asset_revision_id, media_object_id, role, sort_order) VALUES (?, ?, ?, ?)',
        [revisionId, link.mediaObjectId, link.role, link.sortOrder],
      );
    }
    await tx.query('UPDATE asset SET updated_at = ? WHERE id = ?', [nowIso, input.assetId]);
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.voice_bound', actorUserId: actor.userId,
      payload: { assetId: input.assetId, revisionId, revisionNo, voiceMediaObjectId: input.voiceMediaObjectId, label },
      now,
    });
    return { revisionId, revisionNo };
  });
  const updated = await getAsset(db, input.projectId, input.assetId);
  return { asset: updated, ...created };
}

export interface ResolvedVoiceReference {
  assetId: string;
  assetName: string;
  assetRevisionId: string;
  /** Present when reference is a local audio media object (resolved to data:audio URI). */
  voiceMediaObjectId: string;
  /** Present when reference is a vendor-hosted voice asset id (e.g. H3 voice library asset id). */
  upstreamVoiceAssetId?: string;
}

/**
 * Resolves reference voice media objects for a video generation job.
 * Priority: explicit voiceMediaObjectIds / characterAssetIds on payload, then the character
 * revisions bound to shotId via shot_binding (never "latest revision" of the asset).
 * Enforces licence revocation and internal_only/external_allowed scope.
 */
export async function resolveCharacterVoiceMediaIds(
  db: DbExecutor,
  projectId: string,
  payload: Record<string, unknown>,
  channelZone: string | null | undefined,
): Promise<ResolvedVoiceReference[]> {
  const out: ResolvedVoiceReference[] = [];
  const seen = new Set<string>();
  const pushCandidate = async (assetId: string | null, explicitRevisionId: string | null, explicitMediaId: string | null) => {
    if (out.length >= 3) return;
    if (explicitMediaId !== null) {
      const mediaRow = await db.query<{ content_type: string }>('SELECT content_type FROM media_object WHERE id = ? AND project_id = ?', [explicitMediaId, projectId]);
      if (mediaRow.rows[0]?.content_type.startsWith('audio/') && !seen.has(explicitMediaId)) {
        seen.add(explicitMediaId);
        out.push({ assetId: assetId ?? '', assetName: '', assetRevisionId: explicitRevisionId ?? '', voiceMediaObjectId: explicitMediaId });
      }
      return;
    }
    let revisionId: string | null = explicitRevisionId;
    let assetName = '';
    if (revisionId === null && assetId !== null) {
      if (typeof payload.shotId === 'string' && payload.shotId.length > 0) {
        const bound = await db.query<{ asset_revision_id: string }>(
          'SELECT sb.asset_revision_id FROM shot_binding sb WHERE sb.project_id = ? AND sb.shot_id = ? AND sb.asset_revision_id IN (SELECT id FROM asset_revision WHERE asset_id = ?) ORDER BY sb.sort_order ASC LIMIT 1',
          [projectId, payload.shotId, assetId],
        );
        revisionId = bound.rows[0]?.asset_revision_id ?? null;
      }
      if (revisionId === null) {
        const latest = await db.query<{ id: string }>('SELECT id FROM asset_revision WHERE asset_id = ? AND project_id = ? ORDER BY revision_no DESC LIMIT 1', [assetId, projectId]);
        revisionId = latest.rows[0]?.id ?? null;
      }
    }
    if (revisionId === null) return;
    const revRows = await db.query<{ id: string; asset_id: string; attributes: unknown; name: string; kind: string }>(
      'SELECT r.id, r.asset_id, r.attributes, a.name, a.kind FROM asset_revision r JOIN asset a ON a.id = r.asset_id WHERE r.id = ? AND r.project_id = ?',
      [revisionId, projectId],
    );
    const rev = revRows.rows[0];
    if (!rev || rev.kind !== 'character') return;
    assetName = rev.name;
    let attrs: Record<string, unknown> = {};
    try { attrs = typeof rev.attributes === 'string' ? JSON.parse(rev.attributes) as Record<string, unknown> : (rev.attributes as Record<string, unknown>) ?? {}; } catch { attrs = {}; }
    const upstreamId = typeof attrs.upstreamVoiceAssetId === 'string' && attrs.upstreamVoiceAssetId.trim().length > 0 ? attrs.upstreamVoiceAssetId.trim() : null;
    const voiceId = explicitMediaId ?? (typeof attrs.referenceVoiceMediaObjectId === 'string' ? attrs.referenceVoiceMediaObjectId : null);
    if (voiceId === null && upstreamId === null) return;

    const upstreamOnly = upstreamId !== null && voiceId === null;
    const dualKey = upstreamId !== null && voiceId !== null ? 'dual:' + voiceId + ':' + upstreamId : (upstreamOnly ? 'upstream:' + upstreamId : voiceId);
    if (dualKey !== null && seen.has(dualKey)) return;
    if (voiceId !== null) {
      const mediaRow = await db.query<{ content_type: string }>('SELECT content_type FROM media_object WHERE id = ? AND project_id = ?', [voiceId, projectId]);
      if (!mediaRow.rows[0]?.content_type.startsWith('audio/')) return;
    }
    if (dualKey !== null) {
      seen.add(dualKey);
      out.push({
        assetId: rev.asset_id, assetName, assetRevisionId: rev.id,
        voiceMediaObjectId: voiceId ?? '',
        ...(upstreamId !== null ? { upstreamVoiceAssetId: upstreamId } : {}),
      });
    }

    // Licence gate for voice reference media (voice is linked on asset_revision_media)
    const lic = await getEffectiveLicense(db, projectId, rev.id);
    if (lic.status === 'revoked') {
      throw new DomainError('FORBIDDEN', 'character reference voice licence has been revoked', { code: 'ASSET_LICENSE_REVOKED', assetRevisionId: rev.id });
    }
    if (channelZone === 'external' && lic.scope === 'internal_only') {
      throw new DomainError('FORBIDDEN', 'character reference voice is internal_only and cannot be sent to an external channel', { code: 'ASSET_LICENSE_EXTERNAL_BLOCKED', assetRevisionId: rev.id });
    }
  };

  // 1) Explicit media ids
  if (Array.isArray(payload.voiceMediaObjectIds)) {
    for (const id of payload.voiceMediaObjectIds) {
      if (typeof id === 'string' && id.length > 0 && out.length < 3) await pushCandidate(null, null, id);
    }
  }
  // 2) Explicit character asset ids
  if (Array.isArray(payload.characterAssetIds) && out.length < 3) {
    for (const id of payload.characterAssetIds) {
      if (typeof id === 'string' && id.length > 0) await pushCandidate(id, null, null);
    }
  }
  // 3) Characters bound to the shot (shot_binding -> exact asset_revision)
  if (out.length < 3 && typeof payload.shotId === 'string' && payload.shotId.length > 0) {
    const bindings = await db.query<{ asset_id: string; asset_revision_id: string }>(
      'SELECT r.asset_id, r.id AS asset_revision_id FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id JOIN asset a ON a.id = r.asset_id WHERE sb.project_id = ? AND sb.shot_id = ? AND a.kind = ? ORDER BY sb.sort_order ASC, sb.created_at ASC',
      [projectId, payload.shotId, 'character'],
    );
    for (const b of bindings.rows) await pushCandidate(b.asset_id, b.asset_revision_id, null);
  }
  return out;
}
