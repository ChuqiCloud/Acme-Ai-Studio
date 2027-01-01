import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { readProjectWorkspaceRoot, requireProjectPermission } from './projects.js';
import { resolveWorkspacePath } from './project-fs.js';
import { createAsset, createMediaObject, getAsset, getMediaObject, getShot, listAssets, updateShot, type MediaObjectRecord } from './content.js';
import { bindCharacterVoice, extractVideoAudioTrack, type AudioExtractionOptions, type AudioTrackAnalysis } from './audio-track.js';

export interface VoiceProfile {
  medianF0Hz: number;
  meanF0Hz: number;
  p10F0Hz: number;
  p90F0Hz: number;
  pitchStdDevHz: number;
  pitchVariationRatio: number;
  voicedRatio: number;
  syllablesPerSec: number;
  loudnessDbfs: number;
  dynamicRangeDb: number;
  zeroCrossingRateMean: number;
  brightness: 'mellow' | 'balanced' | 'bright';
  genderGuess: 'male' | 'female' | 'child_or_high' | 'unknown';
  genderConfidence: 'low' | 'medium' | 'high';
  voiceLabel: string;
  timbreTags: string[];
  speakingRateHint: string;
  noiseOrBgmRisk: 'low' | 'medium' | 'high';
  analyzedWindowMs: number;
  disclaimer: string;
}

export interface VoiceCandidateSegment {
  startMs: number;
  durationMs: number;
  score: number;
  reason: string;
  medianF0Hz: number;
  voicedRatio: number;
  syllablesPerSec: number;
  timbreTags: string[];
  noiseOrBgmRisk: 'low' | 'medium' | 'high';
}

export interface VoiceIntelligenceAnalysis extends AudioTrackAnalysis {
  sourceLabel: string;
  profile: VoiceProfile | null;
  candidateSegments: VoiceCandidateSegment[];
  recommendedSegment: { startMs: number; durationMs: number };
  warnings: string[];
}

const MEDIA_EXT_RE = /\.(mp3|wav|m4a|aac|flac|ogg|opus|wma|mp4|mov|mkv|webm|avi|ts|m4v)$/i;
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma']);

function ffmpegBin(opts?: AudioExtractionOptions): string {
  return opts?.ffmpegPath ?? (process.env.ACME_FFMPEG_PATH || 'ffmpeg');
}
function ffprobeBin(opts?: AudioExtractionOptions): string {
  return opts?.ffprobePath ?? (process.env.ACME_FFPROBE_PATH || 'ffprobe');
}

export async function readProjectMediaSourceBytes(
  db: Database,
  store: MediaStore | undefined,
  projectId: string,
  input: { mediaObjectId?: string; fileId?: string; renderId?: string; renderOutputId?: string; sourceWorkspaceRelPath?: string; filePath?: string },
): Promise<{ bytes: Uint8Array; label: string; extension: string; sourceKind: string; sourceId: string }> {
  const fromBufferRow = async (name: string, storageKey: string | null, content: unknown, sourceKind: string, sourceId: string) => {
    let bytes: Uint8Array | null = null;
    if (storageKey && store) bytes = await store.get(storageKey).catch(() => null);
    if (!bytes && content) {
      if (content instanceof Uint8Array) bytes = new Uint8Array(content);
      else bytes = new Uint8Array(Buffer.from(String(content), 'base64'));
    }
    if (!bytes || bytes.byteLength === 0) throw new DomainError('NOT_FOUND', '源文件字节不存在于私有存储', { code: 'MEDIA_BYTES_MISSING' });
    const ext = extname(name).replace(/\./g, '').toLowerCase() || 'mp4';
    return { bytes, label: name, extension: ext, sourceKind, sourceId };
  };

  if (input.renderId) {
    const rows = await db.query<{ id: string; name: string; storage_key: string }>(
      'SELECT id, name, storage_key FROM render_output WHERE project_id = ? AND render_id = ? AND ' +
      (input.renderOutputId !== undefined ? 'id = ?' : "kind = 'mp4'"),
      input.renderOutputId !== undefined ? [projectId, input.renderId, input.renderOutputId] : [projectId, input.renderId],
    );
    const row = rows.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', '找不到该渲染任务的 MP4 产物');
    return fromBufferRow(row.name, row.storage_key, null, 'render', row.id);
  }

  let fileId = input.fileId ?? '';
  if (!fileId && input.mediaObjectId) {
    const rows = await db.query<{ file_id: string }>('SELECT file_id FROM media_object WHERE id = ? AND project_id = ?', [input.mediaObjectId, projectId]);
    if (!rows.rows[0]) throw new DomainError('NOT_FOUND', 'mediaObjectId 不在当前项目中', { mediaObjectId: input.mediaObjectId });
    fileId = rows.rows[0].file_id;
  }
  if (fileId) {
    const rows = await db.query<{ id: string; name: string; storage_key: string | null; content: unknown }>('SELECT id, name, storage_key, content FROM project_file WHERE id = ? AND project_id = ?', [fileId, projectId]);
    const row = rows.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', '项目文件 fileId 不存在', { fileId });
    const mo = await db.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ? AND project_id = ?', [fileId, projectId]);
    return fromBufferRow(row.name, row.storage_key, row.content, input.mediaObjectId ? 'media_object' : 'project_file', mo.rows[0]?.id ?? row.id);
  }

  if (input.sourceWorkspaceRelPath || input.filePath) {
    const raw = (input.sourceWorkspaceRelPath || input.filePath || '').trim();
    const isAbs = /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\');
    if (!MEDIA_EXT_RE.test(raw)) {
      throw new DomainError('VALIDATION_FAILED', '仅支持常见音视频文件扩展名（mp3/wav/m4a/aac/flac/ogg/mp4/mov/mkv/webm 等）');
    }
    if (!isAbs || input.sourceWorkspaceRelPath) {
      const root = await readProjectWorkspaceRoot(db, projectId);
      if (!root) throw new DomainError('VALIDATION_FAILED', '项目尚未绑定本地工作目录，无法按相对路径读取音视频（可先绑定目录或直接上传音视频文件）', { code: 'WORKSPACE_NOT_BOUND' });
      const resolved = await resolveWorkspacePath(root, input.sourceWorkspaceRelPath || raw);
      const bytes = new Uint8Array(readFileSync(resolved.fullPath));
      const name = resolved.rel.split('/').pop() || 'source';
      return { bytes, label: name, extension: extname(name).replace('.', '').toLowerCase() || 'mp4', sourceKind: 'workspace_file', sourceId: resolved.rel };
    }
    const norm = raw.replace(/\//g, '\\').toLowerCase();
    if (norm.includes('\\.minimax\\') || norm.includes('\\.ssh\\') || norm.includes('\\windows\\system32\\')) {
      throw new DomainError('FORBIDDEN', '出于安全考虑拒绝读取该目录下的文件');
    }
    const bytes = new Uint8Array(readFileSync(raw));
    const name = raw.split(/[\\/]/).pop() || 'source';
    return { bytes, label: name, extension: extname(name).replace('.', '').toLowerCase() || 'mp4', sourceKind: 'local_file', sourceId: raw };
  }

  throw new DomainError('VALIDATION_FAILED', '请提供 mediaObjectId、fileId、renderId、sourceWorkspaceRelPath 或 filePath 之一');
}

// ---------------- Acoustic DSP (local, zero model quota) ----------------

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx]!;
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}

function stdDev(arr: number[], avg: number): number {
  if (arr.length < 2) return 0;
  let s = 0;
  for (const v of arr) s += (v - avg) * (v - avg);
  return Math.sqrt(s / arr.length);
}

interface FrameStats { tMs: number; rms: number; zcr: number; f0: number }

function computeFrames(pcm: Int16Array, sampleRate: number, startMs = 0, endMs?: number): { frames: FrameStats[]; noiseFloorRms: number } {
  const limitMs = endMs !== undefined ? Math.min(endMs, (pcm.length / sampleRate) * 1000) : (pcm.length / sampleRate) * 1000;
  const winSamples = Math.round(sampleRate * 0.04);
  const hopSamples = Math.round(sampleRate * 0.02);
  const startSample = Math.max(0, Math.floor((startMs / 1000) * sampleRate));
  const endSample = Math.min(pcm.length - winSamples, Math.floor((limitMs / 1000) * sampleRate));
  const minLag = Math.floor(sampleRate / 500);
  const maxLag = Math.min(winSamples - 2, Math.ceil(sampleRate / 65));

  const raw: Array<{ tMs: number; rms: number; zcr: number; offset: number }> = [];
  for (let off = startSample; off <= endSample; off += hopSamples) {
    let sumSq = 0;
    let crossings = 0;
    let prev = pcm[off]!;
    for (let i = 1; i < winSamples; i += 1) {
      const v = pcm[off + i]!;
      sumSq += v * v;
      if ((v >= 0 && prev < 0) || (v < 0 && prev >= 0)) crossings += 1;
      prev = v;
    }
    const rms = Math.sqrt(sumSq / winSamples) / 32768;
    raw.push({ tMs: ((off - startSample) / sampleRate) * 1000 + startMs, rms, zcr: crossings / winSamples, offset: off });
  }
  if (raw.length === 0) return { frames: [], noiseFloorRms: 0.005 };
  const sortedRms = raw.map((r) => r.rms).sort((a, b) => a - b);
  const noiseFloorRms = percentile(sortedRms, 15);
  const medianRms = percentile(sortedRms, 50);
  // Cap relative gate at 35% of median level so continuous/clean speech is never rejected by its own noise floor.
  const energyGate = Math.max(0.004, Math.min(noiseFloorRms * 2.2, medianRms * 0.35));

  const f0ByIndex = new Map<number, number>();
  const seg = new Float64Array(winSamples);
  for (let i = 0; i < raw.length; i += 2) {
    const r = raw[i]!;
    if (r.rms < energyGate || r.zcr > 0.22) continue;
    let dc = 0;
    for (let k = 0; k < winSamples; k += 1) { seg[k] = pcm[r.offset + k]! / 32768; dc += seg[k]!; }
    dc /= winSamples;
    for (let k = 0; k < winSamples; k += 1) seg[k]! -= dc;
    let r0 = 0;
    for (let k = 0; k < winSamples; k += 1) r0 += seg[k]! * seg[k]!;
    if (r0 < 1e-6) continue;
    const corrs = new Float64Array(maxLag + 2);
    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let sum = 0;
      const n = winSamples - lag;
      for (let k = 0; k < n; k += 1) sum += seg[k]! * seg[k + lag]!;
      const c = sum / (r0 * (n / winSamples));
      corrs[lag] = c;
      if (c > bestCorr) bestCorr = c;
    }
    if (bestCorr < 0.46) continue;
    const threshold = Math.max(0.46, bestCorr * 0.88);
    let chosenLag = -1;
    for (let lag = minLag + 1; lag < maxLag; lag += 1) {
      if (corrs[lag]! >= threshold && corrs[lag]! >= corrs[lag - 1]! && corrs[lag]! >= corrs[lag + 1]!) { chosenLag = lag; break; }
    }
    if (chosenLag < 0) continue;
    const y1 = corrs[chosenLag - 1]!, y2 = corrs[chosenLag]!, y3 = corrs[chosenLag + 1]!;
    const denom = y1 - 2 * y2 + y3;
    const shift = denom !== 0 ? 0.5 * (y1 - y3) / denom : 0;
    const refinedLag = chosenLag + Math.max(-0.5, Math.min(0.5, shift));
    const f0 = sampleRate / refinedLag;
    if (f0 >= 65 && f0 <= 500) { f0ByIndex.set(i, f0); f0ByIndex.set(i + 1, f0); }
  }

  const frames: FrameStats[] = raw.map((r, idx) => ({ tMs: r.tMs, rms: r.rms, zcr: r.zcr, f0: f0ByIndex.get(idx) ?? 0 }));
  return { frames, noiseFloorRms };
}

function estimateSyllablesPerSec(frames: FrameStats[], durationSec: number): number {
  if (frames.length === 0 || durationSec <= 0) return 0;
  const smooth: number[] = [];
  for (let i = 0; i < frames.length; i += 1) {
    let s = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(frames.length - 1, i + 2); j += 1) { s += frames[j]!.rms; n += 1; }
    smooth.push(s / n);
  }
  let maxV = 1e-5;
  for (const v of smooth) if (v > maxV) maxV = v;
  const threshold = maxV * 0.16;
  let peaks = 0;
  let lastPeakIdx = -10;
  for (let i = 3; i < smooth.length - 3; i += 1) {
    const v = smooth[i]!;
    if (v < threshold) continue;
    if (v >= smooth[i - 1]! && v >= smooth[i + 1]! && v >= smooth[i - 2]! && v >= smooth[i + 2]!) {
      if (i - lastPeakIdx >= 6) { peaks += 1; lastPeakIdx = i; }
    }
  }
  return peaks / durationSec;
}

function summarizeFrames(frames: FrameStats[], durationSec: number, noiseFloorRms: number, windowMs: number) {
  const voiced = frames.filter((f) => f.f0 > 0);
  const frameRmsSorted = frames.map((f) => f.rms).sort((a, b) => a - b);
  const medR = percentile(frameRmsSorted, 50);
  const active = frames.filter((f) => f.rms > Math.max(0.004, Math.min(noiseFloorRms * 2.2, medR * 0.35)));
  const f0s = voiced.map((f) => f.f0).sort((a, b) => a - b);
  const medianF0 = percentile(f0s, 50);
  const meanF0 = mean(f0s);
  const stdF0 = stdDev(f0s, meanF0);
  const rmsMean = mean(active.map((f) => f.rms));
  const loudnessDb = rmsMean > 0 ? 20 * Math.log10(rmsMean) : -80;
  const activeDbSorted = active.map((f) => (f.rms > 0 ? 20 * Math.log10(f.rms) : -80)).sort((a, b) => a - b);
  const dynamicRangeDb = activeDbSorted.length > 10 ? percentile(activeDbSorted, 90) - percentile(activeDbSorted, 10) : 0;
  const zcrMean = mean(active.map((f) => f.zcr));
  const voicedRatio = active.length > 0 ? Math.min(1, (active.filter((f) => f.f0 > 0).length / active.length) * (active.length / Math.max(1, frames.length)) * 1.35) : 0;
  const sylRate = estimateSyllablesPerSec(frames, durationSec);

  const noiseFloorDb = noiseFloorRms > 0 ? 20 * Math.log10(noiseFloorRms) : -80;
  const snrDb = loudnessDb - noiseFloorDb;

  let genderGuess: VoiceProfile['genderGuess'] = 'unknown';
  if (medianF0 > 0) {
    if (medianF0 >= 262) genderGuess = 'child_or_high';
    else if (medianF0 >= 178) genderGuess = 'female';
    else if (medianF0 >= 80 && medianF0 < 145) genderGuess = 'male';
    else if (medianF0 >= 145 && medianF0 < 178) genderGuess = medianF0 >= 162 ? 'female' : 'male';
  }
  const p10 = percentile(f0s, 10);
  const p90 = percentile(f0s, 90);
  const spread = medianF0 > 0 ? (p90 - p10) / medianF0 : 0;
  const genderConfidence: VoiceProfile['genderConfidence'] = voiced.length < 15 ? 'low' : (medianF0 >= 178 || (medianF0 > 0 && medianF0 <= 145)) && spread < 0.65 ? 'high' : 'medium';

  const brightness: VoiceProfile['brightness'] = zcrMean < 0.055 ? 'mellow' : zcrMean > 0.095 ? 'bright' : 'balanced';
  const timbreTags: string[] = [];
  if (medianF0 > 0) {
    if (genderGuess === 'female') timbreTags.push(medianF0 > 215 ? '清亮女声' : medianF0 < 192 ? '低沉御姐/女中音' : '柔和女声');
    else if (genderGuess === 'male') timbreTags.push(medianF0 < 108 ? '低沉磁性男声' : medianF0 > 126 ? '明亮青年男声' : '醇厚男中音');
    else if (genderGuess === 'child_or_high') timbreTags.push('高亢/少年少女音域');
  }
  if (brightness === 'mellow') timbreTags.push('音色温润厚实');
  else if (brightness === 'bright') timbreTags.push('明亮穿透感');
  if (spread > 0.65) timbreTags.push('语调起伏丰富');
  else if (spread > 0 && spread < 0.28) timbreTags.push('沉稳平稳');
  if (sylRate >= 4.8) timbreTags.push('语速偏快');
  else if (sylRate > 0 && sylRate <= 2.8) timbreTags.push('语速舒缓');

  const speakingRateHint = sylRate === 0 ? '未知' : sylRate >= 4.8 ? '偏快（' + sylRate.toFixed(1) + ' 音节/秒）' : sylRate <= 2.8 ? '偏慢沉稳（' + sylRate.toFixed(1) + ' 音节/秒）' : '适中（' + sylRate.toFixed(1) + ' 音节/秒）';

  const noiseOrBgmRisk: VoiceProfile['noiseOrBgmRisk'] =
    voicedRatio < 0.32 || snrDb < 6 || sylRate < 1.1 ? 'high' : voicedRatio < 0.55 || snrDb < 11 || sylRate < 1.8 ? 'medium' : 'low';

  const baseLabel = timbreTags.slice(0, 3).join(' · ');
  const rateTag = speakingRateHint.startsWith('适中') ? '语速适中' : speakingRateHint.startsWith('偏快') ? '语速偏快' : speakingRateHint.startsWith('偏慢') ? '语速偏慢' : '';
  const voiceLabel = baseLabel ? (rateTag ? baseLabel + ' · ' + rateTag : baseLabel) : '未识别到清晰人声';

  const profile: VoiceProfile = {
    medianF0Hz: Math.round(medianF0 * 10) / 10, meanF0Hz: Math.round(meanF0 * 10) / 10,
    p10F0Hz: Math.round(p10 * 10) / 10, p90F0Hz: Math.round(p90 * 10) / 10,
    pitchStdDevHz: Math.round(stdF0 * 10) / 10, pitchVariationRatio: Math.round(spread * 100) / 100,
    voicedRatio: Math.round(voicedRatio * 100) / 100, syllablesPerSec: Math.round(sylRate * 100) / 100,
    loudnessDbfs: Math.round(loudnessDb * 10) / 10, dynamicRangeDb: Math.round(dynamicRangeDb * 10) / 10,
    zeroCrossingRateMean: Math.round(zcrMean * 1000) / 1000, brightness, genderGuess, genderConfidence,
    voiceLabel, timbreTags, speakingRateHint, noiseOrBgmRisk, analyzedWindowMs: Math.round(windowMs),
    disclaimer: '基于本地声学信号（基频 F0、过零率、能量包络与节律）的客观参考分析，不代表真实性别或身份认定；建议结合候选片段试听确认。',
  };
  return profile;
}

function decodeMonoPcm(srcPath: string, maxSeconds: number, opts?: AudioExtractionOptions): Int16Array {
  const res = spawnSync(ffmpegBin(opts), [
    '-v', 'error', '-t', String(maxSeconds), '-i', srcPath, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-',
  ], { maxBuffer: Math.max(32 * 1024 * 1024, maxSeconds * 16000 * 2 + 1024 * 1024), timeout: 120_000 });
  if (res.error || !res.stdout || (res.stdout as Buffer).length === 0) {
    throw new DomainError('INTERNAL_ERROR', 'ffmpeg 解码音轨 PCM 失败', { code: 'PCM_DECODE_FAILED', detail: String(res.stderr ?? '').slice(0, 200) });
  }
  const buf = res.stdout as Buffer;
  const count = Math.floor(buf.byteLength / 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i += 1) out[i] = buf.readInt16LE(i * 2);
  return out;
}

function overlapsExisting(startMs: number, durMs: number, chosen: VoiceCandidateSegment[]): boolean {
  const endMs = startMs + durMs;
  for (const c of chosen) {
    if (startMs < c.startMs + c.durationMs - 200 && endMs > c.startMs + 200) return true;
  }
  return false;
}

function execToolSync(file: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000 });
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    throw new DomainError('UPSTREAM_UNAVAILABLE', file + ' 未安装或不在 PATH 中', { code: 'RENDER_TOOL_MISSING' });
  }
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

function probeAndSilence(bytes: Uint8Array, extension: string, opts: AudioExtractionOptions): AudioTrackAnalysis {
  const dir = mkdtempSync(join(tmpdir(), 'acme-audio-probe-'));
  try {
    const src = join(dir, 'source.' + (extension.replace(/[^a-zA-Z0-9]/g, '') || 'mp4'));
    writeFileSync(src, Buffer.from(bytes));
    const probe = execToolSync(ffprobeBin(opts), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', src]);
    if (probe.status !== 0) throw new DomainError('VALIDATION_FAILED', '文件不是可识别的音视频容器（ffprobe 解析失败）', { code: 'MEDIA_PROBE_FAILED' });
    const parsed = JSON.parse(probe.stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number }> };
    const astream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio');
    const durationSec = Number(parsed.format?.duration ?? 0) || 0;
    if (!astream) {
      return { hasAudio: false, durationMs: Math.round(durationSec * 1000), codec: null, sampleRate: null, channels: null, suggestedStartMs: 0, suggestedDurationMs: 0, peaks: [] };
    }
    const detect = execToolSync(ffmpegBin(opts), ['-hide_banner', '-i', src, '-vn', '-af', 'silencedetect=noise=-38dB:d=0.25', '-f', 'null', '-']);
    const events = [...detect.stderr.matchAll(/silence_(start|end):\s*(-?[0-9.]+)/g)].map((m) => ({ type: m[1], t: Number(m[2]) }));
    const windows: Array<{ start: number; end: number; active: boolean }> = [];
    let cursor = 0;
    let inSilence = false;
    const dur = Math.max(durationSec, 0.1);
    for (const ev of events) {
      if (ev.type === 'start' && !inSilence) {
        if (ev.t > cursor + 0.02) windows.push({ start: cursor, end: Math.min(ev.t, dur), active: true });
        cursor = ev.t;
        inSilence = true;
      } else if (ev.type === 'end' && inSilence) {
        if (ev.t > cursor + 0.02) windows.push({ start: cursor, end: Math.min(ev.t, dur), active: false });
        cursor = ev.t;
        inSilence = false;
      }
    }
    if (cursor < dur) windows.push({ start: cursor, end: dur, active: !inSilence });
    const peaks = new Array<number>(64).fill(0);
    for (const w of windows) {
      if (!w.active) continue;
      const i0 = Math.max(0, Math.floor((w.start / dur) * 64));
      const i1 = Math.min(63, Math.ceil((w.end / dur) * 64) - 1);
      for (let i = i0; i <= i1; i += 1) peaks[i] = Math.max(peaks[i] ?? 0, Math.min(1, (w.end - w.start) / Math.max(0.4, dur / 64)));
    }
    // Compute legacy suggested segment (longest active window) as fallback
    const active = windows.filter((w) => w.active && w.end - w.start >= 0.2).sort((a, b) => a.start - b.start);
    const groups: Array<{ start: number; end: number }> = [];
    for (const w of active) {
      const last = groups[groups.length - 1];
      if (last && w.start - last.end <= 0.35) last.end = Math.max(last.end, w.end);
      else groups.push({ start: w.start, end: w.end });
    }
    groups.sort((a, b) => (b.end - b.start) - (a.end - a.start));
    let legStart = 0;
    let legDur = Math.min(dur, 15);
    if (groups.length > 0) {
      const best = groups[0]!;
      legStart = Math.max(0, best.start - 0.15);
      legDur = Math.max(0.5, Math.min(dur, best.end + 0.15, legStart + 15) - legStart);
    }
    return {
      hasAudio: true, durationMs: Math.round(durationSec * 1000), codec: astream.codec_name ?? null,
      sampleRate: astream.sample_rate ? Number(astream.sample_rate) : null, channels: astream.channels ?? null,
      suggestedStartMs: Math.round(legStart * 1000), suggestedDurationMs: Math.round(legDur * 1000), peaks,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function analyzeVoiceIntelligence(input: {
  bytes: Uint8Array;
  extension?: string;
  sourceLabel?: string;
  maxAnalyzeSeconds?: number;
  topCandidates?: number;
  options?: AudioExtractionOptions;
}): VoiceIntelligenceAnalysis {
  const opts = input.options ?? {};
  const basic = probeAndSilence(input.bytes, input.extension ?? 'mp4', opts);
  if (!basic.hasAudio) {
    throw new DomainError('CONFLICT', '该媒体文件没有可分析的音轨（可能为纯画面无音轨视频）', { code: 'AUDIO_TRACK_MISSING' });
  }
  const maxAnalyzeSec = Math.min(240, Math.max(5, input.maxAnalyzeSeconds ?? 120));
  const durationSec = Math.min(basic.durationMs / 1000, maxAnalyzeSec);

  const dir = mkdtempSync(join(tmpdir(), 'acme-voice-dsp-'));
  try {
    const ext = (input.extension ?? 'mp4').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'mp4';
    const srcPath = join(dir, 'source.' + ext);
    writeFileSync(srcPath, Buffer.from(input.bytes));
    const pcm = decodeMonoPcm(srcPath, maxAnalyzeSec, opts);
    const { frames, noiseFloorRms } = computeFrames(pcm, 16000, 0, durationSec * 1000);
    const profile = summarizeFrames(frames, durationSec, noiseFloorRms, durationSec * 1000);

    const candidatesRaw: VoiceCandidateSegment[] = [];
    const winMs = Math.min(10000, Math.max(4000, durationSec * 1000));
    const stepMs = Math.max(2000, Math.round(winMs * 0.5));
    const totalMs = durationSec * 1000;
    for (let s = 0; s + 2500 <= totalMs; s += stepMs) {
      const e = Math.min(totalMs, s + winMs);
      const sliceFrames = frames.filter((f) => f.tMs >= s && f.tMs <= e);
      if (sliceFrames.length < 20) continue;
      const p = summarizeFrames(sliceFrames, (e - s) / 1000, noiseFloorRms, e - s);
      const segDurSec = (e - s) / 1000;
      const durationScore = Math.max(0, 18 - Math.abs(segDurSec - 8) * 1.5);
      const voicedScore = p.voicedRatio * 40;
      const rateScore = p.syllablesPerSec >= 1.8 && p.syllablesPerSec <= 5.2 ? 16 : 4;
      const pitchStability = p.pitchVariationRatio > 0 && p.pitchVariationRatio <= 0.55 ? 14 : p.pitchVariationRatio <= 0.8 ? 8 : 2;
      const riskPenalty = p.noiseOrBgmRisk === 'high' ? 25 : p.noiseOrBgmRisk === 'medium' ? 10 : 0;
      const edgePenalty = s < 800 && totalMs > 20000 ? 4 : 0;
      const score = Math.round(Math.max(0, Math.min(100, voicedScore + durationScore + rateScore + pitchStability - riskPenalty - edgePenalty)) * 10) / 10;
      const reasonParts: string[] = [
        '有效人声占比 ' + Math.round(p.voicedRatio * 100) + '%',
        ...(p.medianF0Hz > 0 ? ['中位基频 ' + Math.round(p.medianF0Hz) + 'Hz'] : []),
        p.speakingRateHint.startsWith('适中') ? '语速适中' : (p.speakingRateHint.split('（')[0] || '语速适中'),
        p.noiseOrBgmRisk === 'low' ? '音乐/噪声干扰低' : p.noiseOrBgmRisk === 'medium' ? '可能有轻微背景音' : '背景噪声或音乐偏多',
      ];
      candidatesRaw.push({
        startMs: Math.round(s), durationMs: Math.round(e - s), score, reason: reasonParts.join(' · '),
        medianF0Hz: p.medianF0Hz, voicedRatio: p.voicedRatio, syllablesPerSec: p.syllablesPerSec, timbreTags: p.timbreTags, noiseOrBgmRisk: p.noiseOrBgmRisk,
      });
    }
    candidatesRaw.sort((a, b) => b.score - a.score || b.voicedRatio - a.voicedRatio);
    const chosen: VoiceCandidateSegment[] = [];
    const topN = Math.min(10, Math.max(1, input.topCandidates ?? 5));
    for (const c of candidatesRaw) {
      if (chosen.length >= topN) break;
      if (!overlapsExisting(c.startMs, c.durationMs, chosen)) chosen.push(c);
    }
    chosen.sort((a, b) => b.score - a.score);

    const best = chosen[0];
    const recommendedSegment = best
      ? { startMs: Math.max(0, best.startMs - 100), durationMs: Math.min(60000, best.durationMs + 200) }
      : { startMs: basic.suggestedStartMs, durationMs: Math.min(15000, Math.max(200, basic.suggestedDurationMs || basic.durationMs)) };

    const warnings: string[] = [];
    if (profile.noiseOrBgmRisk === 'high') warnings.push('检测到较强的背景音乐、环境噪声或人声占比偏低，建议从 candidateSegments 中挑选评分最高的片段并开启 voice 降噪，或换一段干声素材。');
    else if (profile.noiseOrBgmRisk === 'medium') warnings.push('素材含有一定背景声或间歇停顿，推荐优先使用 candidateSegments 的前 2 个片段。');
    if (profile.pitchVariationRatio > 0.8) warnings.push('整段音高波动较大，可能混杂多个说话人或配乐变化，请试听确认所选片段为同一角色。');
    if (basic.durationMs > maxAnalyzeSec * 1000) warnings.push('声线声学画像基于前 ' + maxAnalyzeSec + ' 秒计算，完整时长 ' + (basic.durationMs / 1000).toFixed(1) + ' 秒；可通过指定 startMs/durationMs 精确定位后段素材。');

    return {
      ...basic,
      sourceLabel: input.sourceLabel ?? 'media',
      profile, candidateSegments: chosen, recommendedSegment, warnings,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function analyzeProjectVoiceTrack(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: { projectId: string; mediaObjectId?: string; fileId?: string; renderId?: string; renderOutputId?: string; sourceWorkspaceRelPath?: string; filePath?: string; maxAnalyzeSeconds?: number; topCandidates?: number; persistProfile?: boolean; options?: AudioExtractionOptions },
): Promise<VoiceIntelligenceAnalysis & { voiceProfileId?: string }> {
  await requireProjectPermission(db, actor, input.projectId, 'read');
  await requireProjectPermission(db, actor, input.projectId, 'file_download');
  const src = await readProjectMediaSourceBytes(db, store, input.projectId, input);
  const analysis = analyzeVoiceIntelligence({
    bytes: src.bytes, extension: '.' + src.extension, sourceLabel: src.label,
    ...(input.maxAnalyzeSeconds !== undefined ? { maxAnalyzeSeconds: input.maxAnalyzeSeconds } : {}),
    ...(input.topCandidates !== undefined ? { topCandidates: input.topCandidates } : {}),
    ...(input.options ? { options: input.options } : {}),
  });
  let voiceProfileId: string | undefined;
  if (input.persistProfile === true && src.sourceKind === 'media_object') {
    const id = randomUUID();
    const nowIso = new Date().toISOString();
    try {
      const existing = await db.query<{ id: string }>('SELECT id FROM voice_profile WHERE media_object_id = ?', [src.sourceId]);
      if (existing.rows[0]) {
        voiceProfileId = existing.rows[0].id;
        await db.query('UPDATE voice_profile SET profile_json = ?, duration_ms = ?, source_label = ? WHERE id = ?', [JSON.stringify(analysis.profile), analysis.durationMs, src.label, voiceProfileId]);
      } else {
        voiceProfileId = id;
        await db.query(
          'INSERT INTO voice_profile (id, project_id, media_object_id, source_label, duration_ms, profile_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [id, input.projectId, src.sourceId, src.label, analysis.durationMs, JSON.stringify(analysis.profile), actor.userId, nowIso],
        );
      }
    } catch {
      voiceProfileId = undefined;
    }
  }
  return voiceProfileId ? { ...analysis, voiceProfileId } : analysis;
}

async function ensureMediaObjectForSource(
  db: Database,
  store: MediaStore,
  actor: Actor,
  projectId: string,
  src: { bytes: Uint8Array; label: string; extension: string },
  durationMs: number,
): Promise<{ mediaObject: MediaObjectRecord; createdNew: boolean }> {
  const checksum = createHash('sha256').update(src.bytes).digest('hex');
  const existing = await db.query<{ id: string }>(
    'SELECT mo.id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.checksum = ? AND pf.byte_size = ? ORDER BY mo.created_at ASC LIMIT 1',
    [projectId, checksum, src.bytes.byteLength],
  );
  if (existing.rows[0]) return { mediaObject: await getMediaObject(db, projectId, existing.rows[0].id), createdNew: false };

  const ext = src.extension.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'wav';
  const mimeMap: Record<string, string> = {
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', wma: 'audio/x-ms-wma',
    mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo', ts: 'video/mp2t', m4v: 'video/x-m4v',
  };
  const contentType = mimeMap[ext] ?? (AUDIO_EXTS.has(ext) ? 'audio/' + ext : 'video/mp4');
  const kind: 'audio' | 'video' = contentType.startsWith('audio/') ? 'audio' : 'video';
  const storageKey = 'voice-source/' + projectId + '/' + checksum + '.' + ext;
  if (await store.get(storageKey) === null) await store.put(storageKey, src.bytes);
  const fileId = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [fileId, projectId, src.label.slice(0, 160) || ('source.' + ext), 'original', contentType, storageKey, src.bytes.byteLength, checksum, actor.userId, nowIso],
  );
  const mediaObject = await createMediaObject(db, actor, {
    projectId, fileId, kind, mediaKind: 'original', durationMs: Math.max(0, Math.round(durationMs)),
  });
  return { mediaObject, createdNew: true };
}

export interface ExtractVoiceInput {
  projectId: string;
  mediaObjectId?: string;
  fileId?: string;
  renderId?: string;
  renderOutputId?: string;
  sourceWorkspaceRelPath?: string;
  filePath?: string;
  startMs?: number;
  durationMs?: number;
  cleanup?: 'voice' | 'clean' | 'raw';
  format?: 'wav' | 'mp3';
  fullTrack?: boolean;
  name?: string;
  useRecommended?: boolean;
  options?: AudioExtractionOptions;
}

export async function extractCharacterVoiceTrack(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: ExtractVoiceInput,
): Promise<{ mediaObject: MediaObjectRecord; analysis: AudioTrackAnalysis; mediaObjectId: string; segment: { startMs: number; durationMs: number }; profile: VoiceProfile | null; voiceLabel: string; downloadName: string }> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  await requireProjectPermission(db, actor, input.projectId, 'file_download');

  const src = await readProjectMediaSourceBytes(db, store, input.projectId, input);
  const analysis = analyzeVoiceIntelligence({
    bytes: src.bytes, extension: '.' + src.extension, sourceLabel: src.label,
    ...(input.options ? { options: input.options } : {}),
  });

  let startMs = input.startMs;
  let durationMs = input.durationMs;
  if (startMs === undefined && durationMs === undefined && input.fullTrack !== true && input.useRecommended === true) {
    startMs = analysis.recommendedSegment.startMs;
    durationMs = Math.min(60000, Math.max(200, analysis.recommendedSegment.durationMs));
  }

  let sourceMediaObjectId: string;
  if (input.mediaObjectId && !input.fileId && !input.renderId && !input.sourceWorkspaceRelPath && !input.filePath) {
    sourceMediaObjectId = input.mediaObjectId;
  } else {
    const moResult = await ensureMediaObjectForSource(db, store, actor, input.projectId, src, analysis.durationMs);
    sourceMediaObjectId = moResult.mediaObject.id;
  }

  const extracted = await extractVideoAudioTrack(db, store, actor, {
    projectId: input.projectId,
    mediaObjectId: sourceMediaObjectId,
    ...(startMs !== undefined ? { startMs: Math.round(startMs) } : {}),
    ...(durationMs !== undefined ? { durationMs: Math.round(durationMs) } : {}),
    cleanup: input.cleanup ?? 'voice',
    format: input.format ?? 'wav',
    ...(input.fullTrack !== undefined ? { fullTrack: input.fullTrack } : {}),
    ...(input.name ? { name: input.name } : {}),
    inputExtension: src.extension,
    ...(input.options ? { options: input.options } : {}),
  });

  // Profile the actual extracted WAV so the profile matches what will be fed to the model
  let segmentProfile: VoiceProfile | null = null;
  try {
    const pfRow = await db.query<{ storage_key: string | null }>('SELECT storage_key FROM project_file WHERE id = ?', [extracted.mediaObject.fileId]);
    const sk = pfRow.rows[0]?.storage_key;
    const wavBytes = sk ? await store.get(sk).catch(() => null) : null;
    if (wavBytes) {
      segmentProfile = analyzeVoiceIntelligence({ bytes: wavBytes, extension: 'wav', sourceLabel: extracted.downloadName, ...(input.options ? { options: input.options } : {}) }).profile;
    }
  } catch {
    segmentProfile = analysis.profile;
  }

  try {
      await db.query(
      'INSERT INTO voice_profile (id, project_id, media_object_id, source_label, duration_ms, profile_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), input.projectId, extracted.mediaObject.id, src.label, extracted.segment.durationMs, JSON.stringify(segmentProfile ?? {}), actor.userId, new Date().toISOString()],
    );
  } catch { /* non-fatal cache */ }

  return {
    mediaObject: extracted.mediaObject, analysis: extracted.analysis, mediaObjectId: extracted.mediaObject.id, segment: extracted.segment,
    profile: segmentProfile, voiceLabel: segmentProfile?.voiceLabel || '参考人声', downloadName: extracted.downloadName,
  };
}

export interface BindCharacterVoiceOptions {
  projectId: string;
  assetId?: string;
  characterName?: string;
  createIfMissing?: boolean;
  characterDescription?: string;
  voiceMediaObjectId?: string | null;
  upstreamVoiceAssetId?: string | null;
  label?: string;
  updateLinkedShots?: boolean;
  copyMedia?: boolean;
  preserveOtherVoice?: boolean;
}

export async function bindCharacterVoiceSmart(
  db: Database,
  store: MediaStore,
  actor: Actor,
  input: BindCharacterVoiceOptions,
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  let asset: Awaited<ReturnType<typeof getAsset>> | null = null;
  let createdAsset = false;
  if (input.assetId) {
    asset = await getAsset(db, input.projectId, input.assetId);
  } else if (input.characterName?.trim()) {
    const name = input.characterName.trim();
    const chars = await listAssets(db, input.projectId, { kind: 'character' });
    const found = chars.find((c) => c.name === name) ?? chars.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (found) {
      asset = await getAsset(db, input.projectId, found.id);
    } else if (input.createIfMissing !== false) {
      asset = await createAsset(db, actor, {
        projectId: input.projectId, kind: 'character', name,
        ...(input.characterDescription ? { description: input.characterDescription } : {}),
      });
      createdAsset = true;
    } else {
      throw new DomainError('NOT_FOUND', '未找到名为「' + name + '」的角色资产', { characterName: name });
    }
  } else {
    throw new DomainError('VALIDATION_FAILED', '请提供 assetId 或 characterName 指定要绑定音色的角色');
  }

  const latestRev = asset.revisions && asset.revisions.length > 0 ? asset.revisions[asset.revisions.length - 1]! : null;
  const existingVoiceId = latestRev && typeof latestRev.attributes.referenceVoiceMediaObjectId === 'string' ? latestRev.attributes.referenceVoiceMediaObjectId : null;
  const existingUpstreamId = latestRev && typeof latestRev.attributes.upstreamVoiceAssetId === 'string' ? latestRev.attributes.upstreamVoiceAssetId : null;
  const preserveOther = input.preserveOtherVoice !== false;
  const rawVoiceId = input.voiceMediaObjectId === undefined ? (preserveOther ? existingVoiceId : null) : input.voiceMediaObjectId;
  const voiceId = rawVoiceId !== undefined ? rawVoiceId : null;
  const rawUpstream = input.upstreamVoiceAssetId !== undefined
    ? (input.upstreamVoiceAssetId && input.upstreamVoiceAssetId.trim() ? input.upstreamVoiceAssetId.trim() : null)
    : (preserveOther ? existingUpstreamId : null);
  const upstreamId = rawUpstream;
  const hasExplicitVoice = input.voiceMediaObjectId !== undefined || input.upstreamVoiceAssetId !== undefined;
  if (!hasExplicitVoice) {
    throw new DomainError('VALIDATION_FAILED', '请提供 voiceMediaObjectId（本地参考音频）或 upstreamVoiceAssetId（平台音色资产 ID），或传 voiceMediaObjectId: null 解除绑定');
  }

  const boundRefs = await db.query<{ shot_id: string }>(
    'SELECT DISTINCT sb.shot_id FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id WHERE sb.project_id = ? AND r.asset_id = ?',
    [input.projectId, asset.id],
  );
  const shotIds = boundRefs.rows.map((r) => r.shot_id);

  const bound = await bindCharacterVoice(db, store, actor, {
    projectId: input.projectId,
    assetId: asset.id,
    voiceMediaObjectId: voiceId,
    ...(upstreamId !== null ? { upstreamVoiceAssetId: upstreamId } : {}),
    ...(input.label ? { label: input.label } : {}),
    ...(input.copyMedia !== undefined ? { copyMedia: input.copyMedia } : {}),
  });

  const updatedShots: Array<{ shotId: string; shotNo: number; title: string }> = [];
  const failedShots: Array<{ shotId: string; error: string }> = [];
  if (input.updateLinkedShots !== false && shotIds.length > 0) {
    for (const shotId of shotIds) {
      try {
        const shot = await getShot(db, input.projectId, shotId);
        const nextBindings = shot.bindings.map((b) => ({
          assetRevisionId: b.assetId === asset!.id ? bound.revisionId : b.assetRevisionId,
          role: b.role,
          sortOrder: b.sortOrder,
        }));
        const changed = shot.bindings.some((b) => b.assetId === asset!.id && b.assetRevisionId !== bound.revisionId);
        if (!changed) continue;
        await updateShot(db, actor, {
          projectId: input.projectId, shotId, expectedLockVersion: shot.lockVersion,
          patch: { bindings: nextBindings }, changeSummary: '同步角色参考音色版本：' + asset!.name,
        });
        updatedShots.push({ shotId, shotNo: shot.shotNo, title: shot.title });
      } catch (e) {
        failedShots.push({ shotId, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  return {
    assetId: asset.id, assetName: asset.name, createdAsset, revisionId: bound.revisionId, revisionNo: bound.revisionNo,
    voiceMediaObjectId: voiceId, upstreamVoiceAssetId: upstreamId,
    linkedShotCount: shotIds.length, updatedShots, failedShots,
    modelCompatibilityNote: voiceId !== null
      ? '已绑定本地参考音频：Seedance 2.x / 支持 audio_file 的模型生视频时会作为参考音色使用（传 shotId 或 characterAssetIds 引用该角色）。若目标模型为 H3（voiceReferenceMode=asset_id），还需要额外绑定 upstreamVoiceAssetId（平台音色库资产 ID）。'
      : upstreamId !== null
        ? '已绑定平台音色资产 ID：适用于 H3 等 voiceReferenceMode=asset_id 的模型；若目标模型为 Seedance 2.x（audio_file）则还需要绑定本地参考音频。'
        : '已解除该角色的参考音色绑定。',
  };
}

export async function listProjectVoiceLibrary(db: Database, projectId: string, limit = 60): Promise<Record<string, unknown>> {
  const media = await db.query<{ id: string; content_type: string; duration_ms: number | string | null; name: string; created_at: string | Date }>(
    "SELECT mo.id, mo.content_type, mo.duration_ms, pf.name, mo.created_at FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND mo.kind = 'audio' ORDER BY mo.created_at DESC LIMIT ?",
    [projectId, Math.min(200, Math.max(1, limit))],
  );
  const chars = await listAssets(db, projectId, { kind: 'character' });
  const charVoices: Array<Record<string, unknown>> = [];
  for (const c of chars.slice(0, 100)) {
    try {
      const full = await getAsset(db, projectId, c.id);
      const latest = full.revisions && full.revisions.length > 0 ? full.revisions[full.revisions.length - 1]! : null;
      const vid = latest && typeof latest.attributes.referenceVoiceMediaObjectId === 'string' ? latest.attributes.referenceVoiceMediaObjectId : null;
      const up = latest && typeof latest.attributes.upstreamVoiceAssetId === 'string' ? latest.attributes.upstreamVoiceAssetId : null;
      charVoices.push({ assetId: c.id, name: c.name, currentRevisionId: latest?.id ?? null, voiceMediaObjectId: vid, upstreamVoiceAssetId: up, hasVoice: Boolean(vid || up) });
    } catch { /* skip */ }
  }
  return {
    audioMediaCount: media.rows.length,
    audioMedia: media.rows.map((r) => ({ mediaObjectId: r.id, name: r.name, contentType: r.content_type, durationMs: r.duration_ms === null ? null : Number(r.duration_ms), createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at) })),
    characterVoices: charVoices,
  };
}
