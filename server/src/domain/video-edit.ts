import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { Database } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission, appendProjectEvent } from './projects.js';
import { createMediaObject } from './content.js';
import type { MediaStore } from '../media/store.js';

/**
 * Local ffmpeg-backed video frame extraction and video editing for the Agent.
 *
 * All operations run purely locally on media already stored inside the project (no vendor API,
 * zero model quota cost). Long video render jobs are represented in the normal job table with
 * kind = 'local.video_edit' / 'local.video_concat' (excluded from the vendor Worker by the
 * kind NOT LIKE 'local.%' filter in claimNextJob) and tracked by an in-process runner registry so
 * cancellation immediately kills the ffmpeg child process.
 */

export const LOCAL_VIDEO_JOB_PREFIX = 'local.video';

interface ProcRecord {
  child: ChildProcess | null;
  cancelled: boolean;
  expectedDurationSec: number;
}

const runningLocalJobs = new Map<string, ProcRecord>();

export function isLocalVideoJobKind(kind: string | undefined | null): boolean {
  return typeof kind === 'string' && kind.startsWith(LOCAL_VIDEO_JOB_PREFIX);
}

export function killLocalVideoJob(jobId: string): boolean {
  const rec = runningLocalJobs.get(jobId);
  if (!rec) return false;
  rec.cancelled = true;
  try { if (rec.child) rec.child.kill('SIGKILL'); } catch { /* ignore */ }
  return true;
}

export interface FfmpegTools {
  ffmpegPath: string;
  ffprobePath: string;
}

function probeExecutableSiblings(ffmpegPath: string): { ffmpegPath: string; ffprobePath: string } | null {
  if (!existsSync(ffmpegPath)) return null;
  let defaultProbe = 'ffprobe';
  if (ffmpegPath.toLowerCase().endsWith('ffmpeg.exe')) defaultProbe = ffmpegPath.slice(0, -10) + 'ffprobe.exe';
  else if (ffmpegPath.endsWith('ffmpeg')) defaultProbe = ffmpegPath.slice(0, -6) + 'ffprobe';
  const probe = defaultProbe !== 'ffprobe' && existsSync(defaultProbe) ? defaultProbe : 'ffprobe';
  return { ffmpegPath, ffprobePath: probe };
}

export function resolveFfmpegTools(options?: { ffmpegPath?: string | undefined; ffprobePath?: string | undefined }): FfmpegTools {
  const explicitFfmpeg = options?.ffmpegPath || process.env.ACME_FFMPEG_PATH || '';
  const explicitProbe = options?.ffprobePath || process.env.ACME_FFPROBE_PATH || '';
  if (explicitFfmpeg) {
    let defaultProbe = 'ffprobe';
    if (explicitFfmpeg.toLowerCase().endsWith('ffmpeg.exe')) defaultProbe = explicitFfmpeg.slice(0, -10) + 'ffprobe.exe';
    else if (explicitFfmpeg.endsWith('ffmpeg')) defaultProbe = explicitFfmpeg.slice(0, -6) + 'ffprobe';
    return { ffmpegPath: explicitFfmpeg, ffprobePath: explicitProbe || defaultProbe };
  }
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates: string[] = [
    join(process.cwd(), 'ffmpeg', exeName),
    join(process.cwd(), '..', 'ffmpeg', exeName),
    join(process.cwd(), '..', '..', 'ffmpeg', exeName),
  ];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    if (localApp) candidates.push(join(localApp, 'Acme AI Studio', 'ffmpeg', exeName), join(localApp, 'Programs', 'Acme AI Studio', 'ffmpeg', exeName), join(localApp, 'Programs', 'acme-ai-studio', 'ffmpeg', exeName));
    candidates.push(join(programFiles, 'Acme AI Studio', 'ffmpeg', exeName), join(programFilesX86, 'Acme AI Studio', 'ffmpeg', exeName));
  }
  for (const candidate of candidates) {
    const hit = probeExecutableSiblings(candidate);
    if (hit) return { ffmpegPath: hit.ffmpegPath, ffprobePath: explicitProbe || hit.ffprobePath };
  }
  return { ffmpegPath: 'ffmpeg', ffprobePath: explicitProbe || 'ffprobe' };
}

function runProcess(command: string, args: string[], opts: { timeoutMs?: number; jobId?: string; cwd?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { cwd: opts.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new DomainError('INTERNAL_ERROR', '无法启动 ' + command + '：' + (err instanceof Error ? err.message : String(err)), { code: 'FFMPEG_START_FAILED' }));
      return;
    }
    if (opts.jobId) {
      const rec = runningLocalJobs.get(opts.jobId);
      if (rec) {
        rec.child = child;
        if (rec.cancelled) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    child.stdout?.on('data', (c: Buffer) => { if (outBytes < 2_000_000) { outChunks.push(c); outBytes += c.byteLength; } });
    child.stderr?.on('data', (c: Buffer) => { if (errBytes < 2_000_000) { errChunks.push(c); errBytes += c.byteLength; } });
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new DomainError('INTERNAL_ERROR', '本机未找到 ' + command + '（请确认 ffmpeg/ffprobe 已安装或设置 ACME_FFMPEG_PATH）', { code: 'FFMPEG_NOT_FOUND' }));
      } else {
        reject(new DomainError('INTERNAL_ERROR', command + ' 启动失败：' + err.message, { code: 'FFMPEG_START_FAILED' }));
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') });
    });
  });
}

interface ResolvedMediaSource {
  fileId: string;
  mediaObjectId: string | null;
  storageKey: string | null;
  contentType: string;
  name: string;
  ext: string;
}

async function resolveSourceToFile(
  db: Database,
  mediaStore: MediaStore | undefined,
  projectId: string,
  ref: { mediaObjectId?: string | undefined; fileId?: string | undefined; jobId?: string | undefined },
  destDir: string,
  label: string,
): Promise<ResolvedMediaSource & { localPath: string }> {
  let fileId = ref.fileId?.trim() || '';
  let mediaObjectId = ref.mediaObjectId?.trim() || '';
  if (!fileId && !mediaObjectId && ref.jobId) {
    const jr = await db.query<{ state: string; result_ref: string | null }>('SELECT state, result_ref FROM job WHERE id = ? AND project_id = ? LIMIT 1', [ref.jobId, projectId]);
    const j = jr.rows[0];
    if (!j) throw new DomainError('NOT_FOUND', label + '：找不到任务 ' + ref.jobId);
    if (j.state !== 'succeeded' || !j.result_ref || !j.result_ref.startsWith('private://')) {
      throw new DomainError('VALIDATION_FAILED', label + '：任务 ' + ref.jobId + ' 尚未成功产出文件（当前状态 ' + j.state + '）');
    }
    const key = j.result_ref.slice('private://'.length);
    const m = await db.query<{ id: string; file_id: string }>(
      'SELECT mo.id, mo.file_id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.storage_key = ? LIMIT 1',
      [projectId, key],
    );
    if (m.rows[0]) { fileId = m.rows[0].file_id; mediaObjectId = m.rows[0].id; }
    else {
      const pf = await db.query<{ id: string }>('SELECT id FROM project_file WHERE project_id = ? AND storage_key = ? LIMIT 1', [projectId, key]);
      if (pf.rows[0]) fileId = pf.rows[0].id;
      else throw new DomainError('NOT_FOUND', label + '：任务产物尚未写入媒体库');
    }
  }
  if (mediaObjectId) {
    const r = await db.query<{ file_id: string }>('SELECT file_id FROM media_object WHERE id = ? AND project_id = ? LIMIT 1', [mediaObjectId, projectId]);
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', label + '：mediaObjectId ' + mediaObjectId + ' 不在当前项目中');
    fileId = r.rows[0].file_id;
  }
  if (!fileId) throw new DomainError('VALIDATION_FAILED', label + '：请提供 mediaObjectId、fileId 或已完成的 jobId 之一');

  const rows = await db.query<{ id: string; name: string; content_type: string; storage_key: string | null; content: Uint8Array | null }>(
    'SELECT id, name, content_type, storage_key, content FROM project_file WHERE id = ? AND project_id = ? LIMIT 1',
    [fileId, projectId],
  );
  const f = rows.rows[0];
  if (!f) throw new DomainError('NOT_FOUND', label + '：项目文件 ' + fileId + ' 不存在');

  let bytes: Uint8Array | null = null;
  if (f.storage_key && mediaStore) bytes = await mediaStore.get(f.storage_key).catch(() => null);
  if (!bytes && f.content) bytes = f.content instanceof Uint8Array ? f.content : new Uint8Array(Buffer.from(String(f.content), 'base64'));
  if (!bytes || bytes.byteLength === 0) {
    throw new DomainError('CONFLICT', label + '：无法读取文件字节（存储键 ' + (f.storage_key ?? 'inline') + '）', { code: 'MEDIA_BYTES_MISSING' });
  }
  const cleanExt = (extname(f.name || '').replace(/[^a-zA-Z0-9]/g, '') || (f.content_type.includes('webm') ? 'webm' : f.content_type.includes('png') ? 'png' : f.content_type.startsWith('image/') ? 'jpg' : 'mp4')).toLowerCase();
  const localPath = join(destDir, 'src-' + randomUUID().slice(0, 8) + '.' + cleanExt);
  await writeFile(localPath, bytes);
  const moRow = await db.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ? AND project_id = ? LIMIT 1', [fileId, projectId]);
  return {
    fileId, mediaObjectId: mediaObjectId || moRow.rows[0]?.id || null, storageKey: f.storage_key,
    contentType: f.content_type, name: f.name, ext: cleanExt, localPath,
  };
}

interface ProbedVideo {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}

async function probeVideo(tools: FfmpegTools, filePath: string): Promise<ProbedVideo> {
  const res = await runProcess(tools.ffprobePath, [
    '-v', 'error', '-print_format', 'json', '-show_entries',
    'stream=codec_type,width,height,r_frame_rate,avg_frame_rate:format=duration', filePath,
  ], { timeoutMs: 30_000 });
  if (res.code !== 0) throw new DomainError('VALIDATION_FAILED', 'ffprobe 无法解析该媒体文件：' + res.stderr.trim().slice(0, 300), { code: 'VIDEO_PROBE_FAILED' });
  try {
    const j = JSON.parse(res.stdout) as { format?: { duration?: string }; streams?: Array<Record<string, unknown>> };
    const streams = Array.isArray(j.streams) ? j.streams : [];
    const typeOf = (s: Record<string, unknown>): string => String(s.codec_type ?? s.codecType ?? '');
    const vs = streams.find((s) => typeOf(s) === 'video');
    const hasAudio = streams.some((s) => typeOf(s) === 'audio');
    const durationSec = Number(j.format?.duration ?? 0) || 0;
    const width = Number(vs?.width ?? 1280) || 1280;
    const height = Number(vs?.height ?? 720) || 720;
    const rateStr = String(vs?.avgFrameRate ?? vs?.rFrameRate ?? '30/1');
    const parts = rateStr.split('/').map(Number);
    const rn = parts[0] ?? 0;
    const rd = parts[1] ?? 1;
    const fps = rn && rd ? Math.min(60, Math.max(1, rn / rd)) : 30;
    return { durationSec, width, height, fps, hasAudio };
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'ffprobe 返回了无法解析的结果', { code: 'VIDEO_PROBE_FAILED' });
  }
}

export async function persistLocalMediaProduct(
  db: Database,
  actor: Actor,
  projectId: string,
  mediaStore: MediaStore,
  input: { bytes: Uint8Array; fileName: string; contentType: string; kind: 'image' | 'video'; width?: number | null; height?: number | null; durationMs?: number | null; eventType: string; extraEvent?: Record<string, unknown> },
): Promise<{ fileId: string; mediaObjectId: string }> {
  const checksum = createHash('sha256').update(input.bytes).digest('hex');
  const folder = input.kind === 'image' ? 'frames' : 'video-edits';
  const ext = input.kind === 'image' ? 'png' : 'mp4';
  const storageKey = folder + '/' + projectId + '/' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8) + '.' + ext;
  await mediaStore.put(storageKey, input.bytes);
  const fileId = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [fileId, projectId, input.fileName.slice(0, 180), 'original', input.contentType, storageKey, input.bytes.byteLength, checksum, actor.userId, nowIso],
  );
  let mediaObjectId = '';
  try {
    const mo = await createMediaObject(db, actor, {
      projectId, fileId, kind: input.kind, mediaKind: 'original',
      ...(input.width && input.width > 0 ? { width: Math.round(input.width) } : {}),
      ...(input.height && input.height > 0 ? { height: Math.round(input.height) } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    });
    mediaObjectId = mo.id;
  } catch {
    const moRows = await db.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ? LIMIT 1', [fileId]);
    mediaObjectId = moRows.rows[0]?.id ?? '';
  }
  await appendProjectEvent(db, {
    projectId, type: input.eventType, actorUserId: actor.userId,
    payload: { fileId, mediaObjectId, byteSize: input.bytes.byteLength, checksum, ...(input.extraEvent ?? {}) },
  }).catch(() => undefined);
  return { fileId, mediaObjectId };
}

function tempBaseDir(): string {
  const candidates = [process.env.TEMP, process.env.TMP, tmpdir(), 'D:\\tmp', '/tmp'];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return tmpdir();
}

function makeAtempoChain(speed: number): string {
  const parts: number[] = [];
  let rem = speed;
  while (rem > 2.0 + 1e-6) { parts.push(2.0); rem /= 2.0; }
  while (rem < 0.5 - 1e-6) { parts.push(0.5); rem /= 0.5; }
  parts.push(Number(rem.toFixed(4)));
  return parts.map((p) => 'atempo=' + p).join(',');
}

export interface VideoEditClipInput {
  mediaObjectId?: string | undefined;
  fileId?: string | undefined;
  jobId?: string | undefined;
  startSeconds?: number | undefined;
  endSeconds?: number | undefined;
  durationSeconds?: number | undefined;
  speed?: number | undefined;
}

async function insertLocalJob(db: Database, projectId: string, kind: 'local.video_edit' | 'local.video_concat', label: string, payload: Record<string, unknown>, estimatedDurationSec: number): Promise<string> {
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  const leaseExpires = new Date(Date.now() + 20 * 60_000).toISOString();
  await db.query(
    "INSERT INTO job (id, project_id, kind, idempotency_key, state, payload, input_digest, attempt_no, remote_id, next_run_at, lease_owner, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'accepted', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)",
    [
      id, projectId, kind, 'local-' + id, JSON.stringify({ ...payload, label, taskKind: kind, estimatedDurationSec }),
      createHash('sha256').update(JSON.stringify(payload) + id).digest('hex'),
      'local:' + id, nowIso, 'local-video-runner', 'lease-' + id, leaseExpires, nowIso, nowIso,
    ],
  );
  runningLocalJobs.set(id, { child: null, cancelled: false, expectedDurationSec: estimatedDurationSec });
  return id;
}

async function assertLocalJobStillRunning(db: Database, jobId: string): Promise<boolean> {
  const r = await db.query<{ state: string }>('SELECT state FROM job WHERE id = ? LIMIT 1', [jobId]);
  const st = r.rows[0]?.state;
  const rec = runningLocalJobs.get(jobId);
  return st !== undefined && st !== 'cancelled' && st !== 'succeeded' && st !== 'failed' && !rec?.cancelled;
}

async function completeLocalJob(db: Database, jobId: string, storageKey: string, checksum: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.query(
    "UPDATE job SET state = 'succeeded', result_ref = ?, result_checksum = ?, error_code = NULL, error_message = NULL, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ? WHERE id = ? AND state IN ('accepted', 'queued')",
    ['private://' + storageKey, checksum, nowIso, nowIso, jobId],
  );
  runningLocalJobs.delete(jobId);
}

async function failLocalJob(db: Database, jobId: string, code: string, message: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const rec = runningLocalJobs.get(jobId);
  if (rec?.cancelled) {
    await db.query(
      "UPDATE job SET state = 'cancelled', error_code = 'CANCELLED', error_message = '用户取消了视频处理', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ? WHERE id = ? AND state NOT IN ('succeeded')",
      [nowIso, nowIso, jobId],
    ).catch(() => undefined);
  } else {
    await db.query(
      "UPDATE job SET state = 'failed', error_code = ?, error_message = ?, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ? WHERE id = ? AND state IN ('accepted', 'queued')",
      [code.slice(0, 80), message.slice(0, 500), nowIso, nowIso, jobId],
    ).catch(() => undefined);
  }
  runningLocalJobs.delete(jobId);
}

export async function captureVideoFrame(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { mediaObjectId?: string | undefined; fileId?: string | undefined; jobId?: string | undefined; timestampSeconds?: number | undefined; name?: string | undefined; format?: string | undefined },
  options: { mediaStore?: MediaStore | undefined; ffmpegPath?: string | undefined; ffprobePath?: string | undefined } = {},
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (!options.mediaStore) throw new DomainError('INTERNAL_ERROR', '媒体存储服务未就绪，无法保存截图', { code: 'MEDIA_STORE_MISSING' });
  const ts = Math.max(0, Number.isFinite(Number(input.timestampSeconds)) ? Number(input.timestampSeconds) : 0);
  const format = input.format === 'jpg' || input.format === 'jpeg' ? 'jpg' : 'png';
  const tools = resolveFfmpegTools(options);
  const dir = await mkdtemp(join(tempBaseDir(), 'acme-frame-'));
  try {
    const src = await resolveSourceToFile(db, options.mediaStore, projectId, input, dir, '视频抽帧');
    const probe = await probeVideo(tools, src.localPath);
    const effectiveTs = probe.durationSec > 0 ? Math.min(ts, Math.max(0, probe.durationSec - 0.05)) : ts;
    const outName = 'frame.' + format;
    const outPath = join(dir, outName);
    const res = await runProcess(tools.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-ss', effectiveTs.toFixed(3), '-i', src.localPath,
      '-frames:v', '1',
      ...(format === 'jpg' ? ['-q:v', '2'] : []),
      outPath,
    ], { timeoutMs: 60_000 });
    if (res.code !== 0) {
      throw new DomainError('INTERNAL_ERROR', 'ffmpeg 截图失败：' + res.stderr.trim().slice(0, 300), { code: 'FRAME_EXTRACT_FAILED' });
    }
    const outBytes = new Uint8Array(await readFile(outPath));
    if (outBytes.byteLength === 0) throw new DomainError('INTERNAL_ERROR', '截图文件为空，可能指定时间点超出视频长度（视频总长 ' + probe.durationSec.toFixed(2) + ' 秒）', { code: 'FRAME_EMPTY' });
    const probeOut = await probeVideo(tools, outPath).catch(() => null);
    const baseName = (input.name?.trim() || src.name.replace(/\.[^.]+$/, '') + '-截图-' + effectiveTs.toFixed(2) + 's').replace(/\.(png|jpg|jpeg)$/i, '');
    const saved = await persistLocalMediaProduct(db, actor, projectId, options.mediaStore, {
      bytes: outBytes,
      fileName: baseName + '.' + format,
      contentType: format === 'jpg' ? 'image/jpeg' : 'image/png',
      kind: 'image',
      width: probeOut?.width ?? probe.width,
      height: probeOut?.height ?? probe.height,
      durationMs: null,
      eventType: 'video.frame_captured',
      extraEvent: { sourceFileId: src.fileId, sourceMediaObjectId: src.mediaObjectId, timestampSeconds: effectiveTs },
    });
    return {
      kind: 'image',
      status: 'succeeded',
      ...saved,
      fileIds: [saved.fileId],
      timestampSeconds: effectiveTs,
      sourceDurationSeconds: Math.round(probe.durationSec * 100) / 100,
      sourceMediaObjectId: src.mediaObjectId,
      sourceFileId: src.fileId,
      width: probeOut?.width ?? probe.width,
      height: probeOut?.height ?? probe.height,
      message: '已截取视频在 ' + effectiveTs.toFixed(2) + ' 秒处的画面（' + (probeOut?.width ?? probe.width) + '×' + (probeOut?.height ?? probe.height) + '），已保存到项目媒体库。mediaObjectId=' + saved.mediaObjectId + ' 可直接作为参考图（referenceMediaIds）或首帧（firstFrameMediaId）继续生图/生视频。',
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface BuildConcatFilterInput {
  clips: Array<{ durationSec: number; sourceDurationSec: number; startSec: number; speed: number; hasAudio: boolean }>;
  width: number;
  height: number;
  fps: number;
  mute: boolean;
  srtRelativeFile: string | null;
}

/** Pure builder for the ffmpeg filter_complex used by multi-segment trim/concat/speed renders (unit-testable). */
export function buildVideoConcatFilter(input: BuildConcatFilterInput): { filter: string; outputDurationSec: number; mapsAudio: boolean } {
  const parts: string[] = [];
  const segLabels: string[] = [];
  let outputDurationSec = 0;
  const n = input.clips.length;
  for (let i = 0; i < n; i += 1) {
    const c = input.clips[i]!;
    const start = Math.max(0, c.startSec);
    const end = Math.max(start + 0.04, start + c.sourceDurationSec);
    const outDur = Math.max(0.04, c.sourceDurationSec / c.speed);
    outputDurationSec += outDur;
    const vf = '[' + i + ':v]trim=start=' + start.toFixed(3) + ':end=' + end.toFixed(3) + ',setpts=(PTS-STARTPTS)/' + c.speed.toFixed(4) + ',' +
      'scale=' + input.width + ':' + input.height + ':force_original_aspect_ratio=decrease,' +
      'pad=' + input.width + ':' + input.height + ':(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,' +
      'fps=' + input.fps + ',format=yuv420p[v' + i + ']';
    parts.push(vf);
    if (!input.mute) {
      if (c.hasAudio) {
        parts.push('[' + i + ':a]atrim=start=' + start.toFixed(3) + ':end=' + end.toFixed(3) + ',asetpts=PTS-STARTPTS,' + makeAtempoChain(c.speed) + ',aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=' + outDur.toFixed(3) + '[a' + i + ']');
      } else {
        parts.push('anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=' + outDur.toFixed(3) + '[a' + i + ']');
      }
    }
    segLabels.push(input.mute ? '[v' + i + ']' : '[v' + i + '][a' + i + ']');
  }
  const concatOut = input.mute ? '[vcat]' : '[vcat][acat]';
  parts.push(segLabels.join('') + 'concat=n=' + n + ':v=1:a=' + (input.mute ? 0 : 1) + concatOut);
  if (input.srtRelativeFile) {
    parts.push('[vcat]subtitles=filename=' + input.srtRelativeFile + ',format=yuv420p[vfinal]');
  }
  return { filter: parts.join(';'), outputDurationSec: Math.round(outputDurationSec * 1000) / 1000, mapsAudio: !input.mute };
}

export function getConcatVideoMapLabel(mute: boolean, hasSubtitles: boolean): string {
  void mute;
  if (hasSubtitles) return '[vfinal]';
  return '[vcat]';
}

/** Starts an asynchronous local video edit / concat job and returns immediately with jobId. */
export async function startVideoEditJob(
  db: Database,
  actor: Actor,
  projectId: string,
  mode: 'edit' | 'concat',
  input: {
    mediaObjectId?: string | undefined;
    fileId?: string | undefined;
    jobId?: string | undefined;
    startSeconds?: number | undefined;
    endSeconds?: number | undefined;
    durationSeconds?: number | undefined;
    segments?: Array<{ startSeconds: number; endSeconds: number; speed?: number | undefined }> | undefined;
    clips?: VideoEditClipInput[] | undefined;
    speed?: number | undefined;
    mute?: boolean | undefined;
    width?: number | undefined;
    height?: number | undefined;
    subtitlesSrt?: string | undefined;
    subtitlesText?: string | undefined;
    name?: string | undefined;
  },
  options: { mediaStore?: MediaStore | undefined; ffmpegPath?: string | undefined; ffprobePath?: string | undefined } = {},
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (!options.mediaStore) throw new DomainError('INTERNAL_ERROR', '媒体存储服务未就绪', { code: 'MEDIA_STORE_MISSING' });
  const tools = resolveFfmpegTools(options);
  const mute = input.mute === true;

  type NormSeg = { mediaObjectId?: string | undefined; fileId?: string | undefined; jobId?: string | undefined; startSec: number; endSec: number | null; speed: number };
  const norm: NormSeg[] = [];
  const defaultSpeed = clampSpeed(input.speed ?? 1);

  if (mode === 'concat') {
    const clips = Array.isArray(input.clips) ? input.clips : [];
    if (clips.length < 2) throw new DomainError('VALIDATION_FAILED', '拼接视频至少需要 2 个片段（clips），若只剪单段请用 edit_video');
    if (clips.length > 30) throw new DomainError('VALIDATION_FAILED', '单次拼接最多 30 个片段');
    for (const c of clips) {
      norm.push({
        ...(c.mediaObjectId ? { mediaObjectId: c.mediaObjectId } : {}),
        ...(c.fileId ? { fileId: c.fileId } : {}),
        ...(c.jobId ? { jobId: c.jobId } : {}),
        startSec: Math.max(0, Number(c.startSeconds ?? 0) || 0),
        endSec: c.endSeconds !== undefined && c.endSeconds !== null ? Number(c.endSeconds) : (c.durationSeconds !== undefined && c.durationSeconds !== null ? Math.max(0, Number(c.startSeconds ?? 0) || 0) + Number(c.durationSeconds) : null),
        speed: clampSpeed(Number(c.speed ?? defaultSpeed) || 1),
      });
    }
  } else {
    const segs = Array.isArray(input.segments) ? input.segments : [];
    if (segs.length > 0) {
      if (segs.length > 30) throw new DomainError('VALIDATION_FAILED', '单次剪辑最多保留 30 个时间段');
      for (const s of segs) {
        const a = Math.max(0, Number(s.startSeconds ?? 0) || 0);
        const b = Math.max(a + 0.05, Number(s.endSeconds ?? (a + 1)));
        norm.push({
          ...(input.mediaObjectId ? { mediaObjectId: input.mediaObjectId } : {}),
          ...(input.fileId ? { fileId: input.fileId } : {}),
          ...(input.jobId ? { jobId: input.jobId } : {}),
          startSec: a, endSec: b, speed: clampSpeed(Number(s.speed ?? defaultSpeed) || 1),
        });
      }
    } else {
      const a = Math.max(0, Number(input.startSeconds ?? 0) || 0);
      const b = input.endSeconds !== undefined && input.endSeconds !== null
        ? Number(input.endSeconds)
        : (input.durationSeconds !== undefined && input.durationSeconds !== null ? a + Number(input.durationSeconds) : null);
      norm.push({
        ...(input.mediaObjectId ? { mediaObjectId: input.mediaObjectId } : {}),
        ...(input.fileId ? { fileId: input.fileId } : {}),
        ...(input.jobId ? { jobId: input.jobId } : {}),
        startSec: a, endSec: b !== null && Number.isFinite(b) && b > a ? b : null, speed: defaultSpeed,
      });
    }
  }
  if (norm.length === 0) throw new DomainError('VALIDATION_FAILED', '没有可处理的视频片段');

  const workDir = await mkdtemp(join(tempBaseDir(), 'acme-vedit-'));
  const prepared: Array<{ filePath: string; hasAudio: boolean; startSec: number; sourceDurationSec: number; speed: number; width: number; height: number; fps: number }> = [];
  try {
    const fileCache = new Map<string, { path: string; probe: ProbedVideo }>();
    for (let i = 0; i < norm.length; i += 1) {
      const seg = norm[i]!;
      const key = seg.mediaObjectId ? 'mo:' + seg.mediaObjectId : seg.fileId ? 'pf:' + seg.fileId : 'job:' + String(seg.jobId);
      let cached = fileCache.get(key);
      if (!cached) {
        const src = await resolveSourceToFile(db, options.mediaStore, projectId, { mediaObjectId: seg.mediaObjectId, fileId: seg.fileId, jobId: seg.jobId }, workDir, '第 ' + (i + 1) + ' 段素材');
        const p = await probeVideo(tools, src.localPath);
        cached = { path: src.localPath, probe: p };
        fileCache.set(key, cached);
      }
      const total = cached.probe.durationSec;
      if (seg.startSec >= total - 0.02 && total > 0) {
        throw new DomainError('VALIDATION_FAILED', '第 ' + (i + 1) + ' 段起点 ' + seg.startSec.toFixed(2) + 's 超出素材总时长 ' + total.toFixed(2) + 's');
      }
      const rawEnd = seg.endSec === null ? total : Math.min(seg.endSec, total);
      if (rawEnd <= seg.startSec) {
        throw new DomainError('VALIDATION_FAILED', '第 ' + (i + 1) + ' 段结束时间必须大于开始时间（start=' + seg.startSec + ', end=' + rawEnd + '）');
      }
      prepared.push({
        filePath: cached.path, hasAudio: cached.probe.hasAudio,
        startSec: seg.startSec, sourceDurationSec: rawEnd - seg.startSec, speed: seg.speed,
        width: cached.probe.width, height: cached.probe.height, fps: cached.probe.fps,
      });
    }
  } catch (err) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  const first = prepared[0]!;
  const targetW = evenDim(input.width ?? first.width ?? 1280);
  const targetH = evenDim(input.height ?? first.height ?? 720);
  const fps = Math.min(60, Math.max(15, Math.round(first.fps || 30)));

  let srtRel: string | null = null;
  const srtRaw = input.subtitlesSrt?.trim() ? input.subtitlesSrt : (input.subtitlesText?.trim() ? linesToSrt(input.subtitlesText) : null);
  if (srtRaw) {
    srtRel = 'subtitles.srt';
    await writeFile(join(workDir, srtRel), srtRaw, 'utf8');
  }

  const clipFilterInputs = prepared.map((p) => ({ durationSec: p.sourceDurationSec / p.speed, sourceDurationSec: p.sourceDurationSec, startSec: p.startSec, speed: p.speed, hasAudio: p.hasAudio }));
  const built = buildVideoConcatFilter({ clips: clipFilterInputs, width: targetW, height: targetH, fps, mute, srtRelativeFile: srtRel });
  const expectedDurationSec = built.outputDurationSec;
  const jobKind: 'local.video_edit' | 'local.video_concat' = mode === 'concat' ? 'local.video_concat' : 'local.video_edit';
  const label = (input.name?.trim() || ((mode === 'concat' ? '视频拼接' : '视频剪辑') + '（' + prepared.length + ' 段 / ' + expectedDurationSec.toFixed(1) + ' 秒）')).slice(0, 180);
  const jobId = await insertLocalJob(db, projectId, jobKind, label, {
    segmentCount: prepared.length, width: targetW, height: targetH, fps, speed: defaultSpeed, mute,
    editInput: input as Record<string, unknown>, editMode: mode,
  }, expectedDurationSec);

  const mediaStore = options.mediaStore;
  void (async () => {
    try {
      const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
      for (const p of prepared) args.push('-i', p.filePath);
      const outName = 'output.mp4';
      args.push(
        '-filter_complex', built.filter,
        '-map', getConcatVideoMapLabel(mute, Boolean(srtRel)),
        ...(mute ? [] : ['-map', '[acat]']),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-r', String(fps),
        ...(mute ? [] : ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2']),
        '-movflags', '+faststart', outName,
      );
      const res = await runProcess(tools.ffmpegPath, args, { timeoutMs: 10 * 60_000, jobId, cwd: workDir });
      if (res.code !== 0) {
        const stillActive = await assertLocalJobStillRunning(db, jobId);
        if (!stillActive) {
          await failLocalJob(db, jobId, 'CANCELLED', '已取消');
          return;
        }
        await failLocalJob(db, jobId, 'VIDEO_EDIT_FFMPEG_FAILED', res.stderr.trim() || ('ffmpeg exit ' + res.code));
        return;
      }
      if (!(await assertLocalJobStillRunning(db, jobId))) {
        await failLocalJob(db, jobId, 'CANCELLED', '已取消');
        return;
      }
      const outPath = join(workDir, outName);
      const bytes = new Uint8Array(await readFile(outPath));
      if (bytes.byteLength === 0) throw new DomainError('INTERNAL_ERROR', 'ffmpeg 输出为空文件');
      const checksum = createHash('sha256').update(bytes).digest('hex');
      const storageKey = 'video-edits/' + projectId + '/' + Date.now().toString(36) + '-' + jobId.slice(0, 8) + '.mp4';
      await mediaStore.put(storageKey, bytes);
      const fileId = randomUUID();
      const nowIso = new Date().toISOString();
      await db.query(
        'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [fileId, projectId, label + '.mp4', 'original', 'video/mp4', storageKey, bytes.byteLength, checksum, actor.userId, nowIso],
      );
      await completeLocalJob(db, jobId, storageKey, checksum);
      try {
        await createMediaObject(db, actor, {
          projectId, fileId, kind: 'video', mediaKind: 'original',
          width: targetW, height: targetH, durationMs: Math.round(expectedDurationSec * 1000),
        });
      } catch { /* media_object best-effort */ }
      await appendProjectEvent(db, {
        projectId, type: mode === 'concat' ? 'video.concat_succeeded' : 'video.edit_succeeded', actorUserId: actor.userId,
        payload: { jobId, fileId, byteSize: bytes.byteLength },
      }).catch(() => undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await failLocalJob(db, jobId, 'VIDEO_EDIT_FAILED', msg).catch(() => undefined);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  })();

  return {
    submitted: true,
    kind: 'video',
    jobId,
    localJob: true,
    state: 'queued',
    segmentCount: prepared.length,
    expectedDurationSeconds: expectedDurationSec,
    width: targetW, height: targetH, fps,
    label,
    message: '已开始在本机后台执行「' + label + '」（本地 ffmpeg 处理，不消耗任何模型生成额度）。完成后对话卡片会自动显示成片视频；可用 check_generation_status(jobId) 查询进度，用 cancel_generation 随时取消。',
  };
}

function evenDim(n: number): number {
  const v = Math.min(3840, Math.max(64, Math.round(Number(n) || 1280)));
  return v % 2 === 0 ? v : v - 1;
}

function clampSpeed(s: number): number {
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(4, Math.max(0.25, s));
}

function srtTime(sec: number): string {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  const pad = (v: number, l = 2): string => String(v).padStart(l, '0');
  return pad(h) + ':' + pad(m) + ':' + pad(s) + ',' + pad(ms, 3);
}

/** Retries a local video edit/concat job by re-running ffmpeg with its original parameters (never enqueued to vendor Worker). */
export async function retryLocalVideoJob(
  db: Database,
  actor: Actor,
  projectId: string,
  oldJobId: string,
  options: { mediaStore?: MediaStore | undefined; ffmpegPath?: string | undefined; ffprobePath?: string | undefined } = {},
): Promise<{ jobId: string; label: string }> {
  const rows = await db.query<{ project_id: string; kind: string; payload: unknown }>('SELECT project_id, kind, payload FROM job WHERE id = ? LIMIT 1', [oldJobId]);
  const job = rows.rows[0];
  if (!job || job.project_id !== projectId) throw new DomainError('NOT_FOUND', 'job not found in this project', { jobId: oldJobId });
  if (!job.kind.startsWith('local.video')) throw new DomainError('VALIDATION_FAILED', '不是本地视频处理任务');
  const rawPayload = typeof job.payload === 'string' ? JSON.parse(job.payload) as Record<string, unknown> : (job.payload as Record<string, unknown> | null) ?? {};
  const editInput = (rawPayload.editInput && typeof rawPayload.editInput === 'object' ? rawPayload.editInput : {}) as Parameters<typeof startVideoEditJob>[4];
  const mode = job.kind === 'local.video_concat' ? 'concat' : 'edit';
  if (!editInput || (!editInput.mediaObjectId && !editInput.fileId && !editInput.jobId && !Array.isArray(editInput.clips) && !Array.isArray(editInput.segments))) {
    throw new DomainError('VALIDATION_FAILED', '该本地任务缺少原始素材参数，无法直接重跑，请让 Agent 重新发起剪辑');
  }
  const result = await startVideoEditJob(db, actor, projectId, mode, editInput, options);
  return { jobId: String(result.jobId), label: String(result.label ?? '') };
}

export function linesToSrt(text: string, secondsPerLine = 3): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.map((l, i) => {
    const start = i * secondsPerLine;
    const end = (i + 1) * secondsPerLine - 0.05;
    return (i + 1) + '\n' + srtTime(start) + ' --> ' + srtTime(end) + '\n' + l + '\n';
  }).join('\n');
}

export async function resolveJobOutputMediaByStorageKey(db: Database, projectId: string, resultRef: string | null): Promise<{ fileId: string; mediaObjectId: string } | null> {
  if (!resultRef || !resultRef.startsWith('private://')) return null;
  const storageKey = resultRef.slice('private://'.length);
  const rows = await db.query<{ mediaObjectId: string | null; fileId: string }>(
    'SELECT (SELECT mo.id FROM media_object mo WHERE mo.file_id = pf.id LIMIT 1) AS mediaObjectId, pf.id AS fileId FROM project_file pf WHERE pf.project_id = ? AND pf.storage_key = ? LIMIT 1',
    [projectId, storageKey],
  );
  const r = rows.rows[0];
  if (!r) return null;
  return { fileId: r.fileId, mediaObjectId: r.mediaObjectId ?? '' };
}
