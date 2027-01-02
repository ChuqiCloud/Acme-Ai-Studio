import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { CutClipRecord, CutRevisionRecord } from './cut-timeline.js';
import { buildSrt, frameToMs, resolveCues } from './cut-timeline.js';
import { writeZip } from './render-zip.js';

/**
 * P3-09 rendering engine: turns a cut revision into an MP4 (or a zipped project package) by
 * driving the local ffmpeg/ffprobe binaries, then probes the produced file and compares every
 * measured value against the expected plan (frame count, duration, dimensions, frame rate).
 *
 * The engine touches no database state. Every external command goes through RenderProcessRunner
 * so tests can inject a deterministic fake when ffmpeg is not installed.
 */

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RenderProcessRunner = (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<ProcessResult>;

export interface RenderEngineOptions {
  /** Media store directory the ffmpeg child processes may read clip files from. */
  mediaDir: string;
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
  runProcess?: RenderProcessRunner | undefined;
  timeoutMs?: number | undefined;
}

export interface RenderClipPlan {
  clipOrder: number;
  shotId: string;
  shotNo: number;
  title: string;
  sourceInFrame: number;
  sourceOutFrame: number;
  holdFrames: number;
  durationFrames: number;
  targetInFrame: number;
  targetOutFrame: number;
  /** True when bytes for this clip were loaded from the media store; false = placeholder card. */
  hasSource: boolean;
  /** 'image' for still-image clips (legacy behavior), 'video' for motion clips with optional audio. */
  sourceKind?: 'image' | 'video';
  /** For video clips: whether the source file contains an audio stream (probed by renderMp4). */
  sourceHasAudio?: boolean;
  /** Source video stream frame rate (probed by renderMp4); sourceInFrame/sourceOutFrame are in this timebase. */
  sourceFpsNum?: number;
  sourceFpsDen?: number;
  /** Optional per-clip audio gain (0..4, default 1). */
  audioGain?: number;
  /** Optional mute for this clip's own audio track. */
  muted?: boolean;
}

export interface RenderPlan {
  width: number;
  height: number;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  burnSubtitles: boolean;
  clips: RenderClipPlan[];
  srt: string;
  /** When true, apply loudnorm loudness normalization on the mixed dialogue track (统一对白音量). */
  normalizeDialogue?: boolean;
}

export interface ProbeStream {
  codecType: string;
  codecName: string;
  width: number;
  height: number;
  pixFmt: string | null;
  rFrameRate: string | null;
  avgFrameRate: string | null;
  nbReadFrames: number | null;
}

export interface ProbeResult {
  formatName: string;
  durationMs: number;
  streams: ProbeStream[];
}

export interface RenderReportInput {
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
}

export class RenderEngineError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RenderEngineError';
    this.code = code;
    this.details = details;
  }
}

/** Length of one frame interval: a 8-second clip at 25 fps yields duration 8000 ms. */
export function renderDurationMs(totalFrames: number, fpsNum: number, fpsDen: number): number {
  return frameToMs(totalFrames, fpsNum, fpsDen);
}

function runProcessDefault(timeoutMs: number): RenderProcessRunner {
  return (command, args, options = {}) => new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(new RenderEngineError('RENDER_TOOL_MISSING', command + ' could not be started', { command, reason: error instanceof Error ? error.message : String(error) }));
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs ?? timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') {
        reject(new RenderEngineError('RENDER_TOOL_MISSING', command + ' is not installed on this instance', { command }));
      } else {
        reject(new RenderEngineError('RENDER_TOOL_FAILED', command + ' failed to start: ' + error.message, { command }));
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (timedOut) {
        resolve({ code: null, stdout: out, stderr: err + '\n[render] command timed out after ' + (options.timeoutMs ?? timeoutMs) + ' ms' });
      } else {
        resolve({ code, stdout: out, stderr: err });
      }
    });
  });
}

/** Escapes a value for use inside an ffmpeg filter argument enclosed in single quotes. */
export function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/:/g, '\\:');
}

export function buildRenderPlan(input: {
  revision: CutRevisionRecord;
  width: number;
  height: number;
  burnSubtitles: boolean;
  availableSources: Set<number>;
  videoClipOrders?: Set<number>;
}): RenderPlan {
  const { revision } = input;
  return {
    width: input.width,
    height: input.height,
    fpsNum: revision.fpsNum,
    fpsDen: revision.fpsDen,
    totalFrames: revision.totalFrames,
    burnSubtitles: input.burnSubtitles,
    srt: buildSrt(revision),
    clips: revision.clips.map((clip: CutClipRecord): RenderClipPlan => ({
      clipOrder: clip.clipOrder, shotId: clip.shotId, shotNo: clip.shotNo, title: clip.title,
      sourceInFrame: clip.inFrame, sourceOutFrame: clip.outFrame, holdFrames: clip.holdFrames,
      durationFrames: clip.durationFrames, targetInFrame: clip.targetInFrame, targetOutFrame: clip.targetOutFrame,
      hasSource: input.availableSources.has(clip.clipOrder),
      sourceKind: input.videoClipOrders?.has(clip.clipOrder) ? 'video' : 'image',
    })),
  };
}

function fpsExpr(num: number, den: number): string {
  return num + '/' + den;
}

function secExpr(frames: number, fpsNum: number, fpsDen: number): string {
  return ((frames * fpsDen) / fpsNum).toFixed(6);
}

/**
 * Builds the ffmpeg argument list for an MP4 render.
 *
 * Each clip is a still image input repeated at the target frame rate, scaled/padded to the target
 * canvas and trimmed to its exact duration (hold frames simply extend the image input). Clips are
 * concatenated, optional subtitles are burned from the SRT file, and the result is encoded H.264
 * yuv420p with faststart.
 */
export function buildFfmpegArgs(plan: RenderPlan, inputFiles: string[], outputFile: string, srtFile: string | null): string[] {
  const hasVideoClip = plan.clips.some((c) => c.sourceKind === 'video');
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
  const width = plan.width;
  const height = plan.height;
  if (!hasVideoClip) {
    // Legacy static-image timeline: identical ffmpeg invocation (silent image slideshow).
    for (const inputFile of inputFiles) {
      args.push('-loop', '1', '-framerate', fpsExpr(plan.fpsNum, plan.fpsDen), '-i', inputFile);
    }
    const segments: string[] = [];
    for (let i = 0; i < plan.clips.length; i += 1) {
      const clip = plan.clips[i]!;
      segments.push(
        '[' + i + ':v]scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease,' +
          'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2:color=0x101014,setsar=1,' +
          'fps=' + fpsExpr(plan.fpsNum, plan.fpsDen) + ',format=yuv420p,' +
          'trim=end_frame=' + clip.durationFrames + ',setpts=PTS-STARTPTS[v' + i + ']',
      );
    }
    const concatInputs = plan.clips.map((_, i) => '[v' + i + ']').join('');
    let chain = concatInputs + 'concat=n=' + plan.clips.length + ':v=1:a=0[vcat]';
    let lastLabel = '[vcat]';
    if (plan.burnSubtitles && srtFile !== null) {
      chain += ';' + lastLabel + 'subtitles=filename=' + srtFile + '[vsub]';
      lastLabel = '[vsub]';
    }
    args.push('-filter_complex', segments.join(';') + ';' + chain, '-map', lastLabel,
      '-frames:v', String(plan.totalFrames), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', outputFile);
    return args;
  }

  // Mixed timeline with video takes: image clips loop, video clips keep motion from inFrame..outFrame
  // (or tpad freeze when holdFrames > 0), audio keeps each video's original sound (or silence when the
  // source has no audio stream or the clip is a still/placeholder), then concatenates A+V and muxes AAC.
  const sampleRate = 48000;
  for (const inputFile of inputFiles) {
    args.push('-i', inputFile);
  }
  // Shared infinite stereo silence source for still segments / silent videos.
  const anullIndex = inputFiles.length;
  args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=' + String(sampleRate));

  const segments: string[] = [];
  for (let i = 0; i < plan.clips.length; i += 1) {
    const clip = plan.clips[i]!;
    const isVideo = clip.sourceKind === 'video';
    const durSamples = Math.max(1, Math.round((clip.durationFrames * sampleRate * plan.fpsDen) / plan.fpsNum));
    // For video clips, sourceInFrame/sourceOutFrame are in timeline-frame-equivalent units (same convention
    // as draftFromMedia/draftFromRevision), so both motion and audio select exact source seconds
    // [inSec, outSec) = [inFrame * fpsDen / fpsNum, outFrame * fpsDen / fpsNum), independent of source fps.
    const trimExpr = isVideo
      ? 'trim=start=' + secExpr(clip.sourceInFrame, plan.fpsNum, plan.fpsDen) + ':end=' + secExpr(clip.sourceOutFrame, plan.fpsNum, plan.fpsDen) + ','
      : '';
    const vf = '[' + String(i) + ':v]scale=' + String(width) + ':' + String(height) + ':force_original_aspect_ratio=decrease,' +
      'pad=' + String(width) + ':' + String(height) + ':(ow-iw)/2:(oh-ih)/2:color=0x101014,setsar=1,' +
      trimExpr + 'fps=' + fpsExpr(plan.fpsNum, plan.fpsDen) + ',' +
      'tpad=stop_mode=clone:stop=' + String(clip.durationFrames + 5) + ',trim=end_frame=' + String(clip.durationFrames) + ',' +
      'format=yuv420p,setpts=PTS-STARTPTS[v' + String(i) + ']';
    segments.push(vf);

    const aSrc = isVideo && clip.sourceHasAudio !== false ? '[' + String(i) + ':a]' : '[' + String(anullIndex) + ':a]';
    // Audio uses the exact same source seconds window (so hold frames stay silent and source fps never drifts).
    const skipSamples = isVideo ? Math.round((clip.sourceInFrame * sampleRate * plan.fpsDen) / plan.fpsNum) : 0;
    const endSamples = isVideo
      ? Math.max(skipSamples + 1, Math.round((clip.sourceOutFrame * sampleRate * plan.fpsDen) / plan.fpsNum))
      : durSamples;
    segments.push(aSrc + 'aresample=' + String(sampleRate) + ',aformat=sample_fmts=fltp:channel_layouts=stereo,' +
      'atrim=start_sample=' + String(skipSamples) + ':end_sample=' + String(endSamples) + ',asetpts=PTS-STARTPTS,' +
      'apad=whole_len=' + String(durSamples) + ',atrim=end_sample=' + String(durSamples) + ',asetpts=PTS-STARTPTS' +
      (clip.muted || (clip.audioGain !== undefined && clip.audioGain <= 0) ? ',volume=0' : (clip.audioGain !== undefined && Math.abs(clip.audioGain - 1) > 0.001 ? ',volume=' + clip.audioGain.toFixed(3) : '')) +
      '[a' + String(i) + ']');
  }
  const concatPairs = plan.clips.map((_, i) => '[v' + String(i) + '][a' + String(i) + ']').join('');
  let chain = concatPairs + 'concat=n=' + String(plan.clips.length) + ':v=1:a=1[vcat][acat]';
  let lastLabel = '[vcat]';
  if (plan.burnSubtitles && srtFile !== null) {
    chain += ';' + lastLabel + 'subtitles=filename=' + srtFile + '[vsub]';
    lastLabel = '[vsub]';
  }
  let audioMap = '[acat]';
  if (plan.normalizeDialogue) {
    chain += ';[acat]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad,atrim=end_sample=' + String(Math.max(1, Math.round((plan.totalFrames * sampleRate * plan.fpsDen) / plan.fpsNum))) + '[anorm]';
    audioMap = '[anorm]';
  }
  args.push('-filter_complex', segments.join(';') + ';' + chain,
    '-map', lastLabel, '-map', audioMap,
    '-frames:v', String(plan.totalFrames),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ar', String(sampleRate), '-ac', '2',
    '-shortest', '-movflags', '+faststart', outputFile);
  return args;
}

/** Parses ffprobe's JSON output; throws RenderEngineError('PROBE_FAILED') on malformed data. */
export function parseProbeJson(text: string): ProbeResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RenderEngineError('PROBE_FAILED', 'ffprobe output is not valid JSON');
  }
  const root = (parsed ?? {}) as { streams?: unknown; format?: { duration?: unknown; format_name?: unknown } };
  const streamsRaw = Array.isArray(root.streams) ? root.streams : [];
  const numOf = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return null;
  };
  const streams: ProbeStream[] = streamsRaw.map((item) => {
    const s = (item ?? {}) as Record<string, unknown>;
    const tag = typeof s.tags === 'object' && s.tags !== null ? (s.tags as Record<string, unknown>) : {};
    return {
      codecType: String(s.codec_type ?? ''),
      codecName: String(s.codec_name ?? ''),
      width: numOf(s.width) ?? 0,
      height: numOf(s.height) ?? 0,
      pixFmt: typeof s.pix_fmt === 'string' ? s.pix_fmt : null,
      rFrameRate: typeof s.r_frame_rate === 'string' ? s.r_frame_rate : (typeof s.avg_frame_rate === 'string' ? s.avg_frame_rate : null),
      avgFrameRate: typeof s.avg_frame_rate === 'string' ? s.avg_frame_rate : null,
      nbReadFrames: numOf(s.nb_read_frames) ?? numOf(tag.NUMBER_OF_FRAMES),
    };
  });
  const durationRaw = root.format?.duration;
  const durationSec = typeof durationRaw === 'string' || typeof durationRaw === 'number' ? Number(durationRaw) : NaN;
  return {
    formatName: String(root.format?.format_name ?? ''),
    durationMs: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) : 0,
    streams,
  };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) { const t = x % y; x = y; y = t; }
  return x === 0 ? 1 : x;
}

/** Compares a probe result against the plan and produces the stored report verdict. */
export function evaluateRenderReport(input: {
  plan: RenderPlan;
  probe: ProbeResult;
  checksum: string;
}): RenderReportInput {
  const { plan, probe } = input;
  const video = probe.streams.find((s) => s.codecType === 'video') ?? null;
  const audio = probe.streams.find((s) => s.codecType === 'audio');
  const expectedDurationMs = renderDurationMs(plan.totalFrames, plan.fpsNum, plan.fpsDen);
  const probedFrames = video?.nbReadFrames ?? 0;
  const probedDurationMs = probe.durationMs;
  const actualFps = (video?.rFrameRate ?? '').split('/');
  const fpsNum = actualFps.length === 2 ? Number(actualFps[0]) : NaN;
  const fpsDen = actualFps.length === 2 ? Number(actualFps[1]) : NaN;
  const expectedRate = plan.fpsNum / plan.fpsDen;
  const issues: string[] = [];
  if (video === null) issues.push('no video stream');
  if (probedFrames !== plan.totalFrames) issues.push('frame count mismatch: probed ' + probedFrames + ', expected ' + plan.totalFrames);
  if (video !== null && (video.width !== plan.width || video.height !== plan.height)) {
    issues.push('dimensions mismatch: probed ' + video.width + 'x' + video.height + ', expected ' + plan.width + 'x' + plan.height);
  }
  if (!Number.isFinite(fpsNum) || !Number.isFinite(fpsDen) || fpsDen <= 0 || Math.abs(fpsNum / fpsDen - expectedRate) > 0.0001) {
    issues.push('frame rate mismatch: probed ' + (video?.rFrameRate ?? 'unknown') + ', expected ' + plan.fpsNum + '/' + plan.fpsDen);
  }
  // Container duration is quantised to the time base: allow one frame of slack on the expected side.
  const frameMs = 1000 * plan.fpsDen / plan.fpsNum;
  const durationOk = Math.abs(probedDurationMs - expectedDurationMs) <= Math.max(1, Math.ceil(frameMs));
  if (!durationOk) issues.push('duration mismatch: probed ' + probedDurationMs + ' ms, expected ' + expectedDurationMs + ' ms');
  const passed = issues.length === 0;
  const durationOnly = issues.length === 1 && issues[0]!.startsWith('duration mismatch');
  return {
    status: passed ? 'passed' : durationOnly ? 'warning' : 'failed',
    probedFrames,
    probedDurationMs,
    expectedFrames: plan.totalFrames,
    expectedDurationMs,
    hasAudio: audio !== undefined,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    fpsNum: Number.isFinite(fpsNum) && fpsNum > 0 ? fpsNum : plan.fpsNum,
    fpsDen: Number.isFinite(fpsDen) && fpsDen > 0 ? fpsDen : plan.fpsDen,
    checksum: input.checksum,
    details: {
      expected: { frames: plan.totalFrames, durationMs: expectedDurationMs, width: plan.width, height: plan.height, fps: plan.fpsNum + '/' + plan.fpsDen, burnSubtitles: plan.burnSubtitles },
      probed: { formatName: probe.formatName, videoCodec: video?.codecName ?? null, pixFmt: video?.pixFmt ?? null, rFrameRate: video?.rFrameRate ?? null },
      issues,
      clips: plan.clips.map((c) => ({ clipOrder: c.clipOrder, shotNo: c.shotNo, durationFrames: c.durationFrames, source: c.hasSource ? 'file' : 'placeholder' })),
    },
  };
}

/** Runs ffprobe with frame counting and returns the parsed stream/format data. */
export async function probeMedia(run: RenderProcessRunner, ffprobePath: string, filePath: string, timeoutMs: number): Promise<ProbeResult> {
  const res = await run(ffprobePath, [
    '-v', 'error', '-print_format', 'json', '-count_frames',
    '-show_entries', 'stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_read_frames:format=duration,format_name',
    filePath,
  ], { timeoutMs });
  if (res.code !== 0) {
    throw new RenderEngineError('PROBE_FAILED', 'ffprobe failed: ' + res.stderr.trim().slice(0, 400), { exitCode: res.code });
  }
  return parseProbeJson(res.stdout);
}

export interface Mp4RenderOutput {
  mp4: Uint8Array;
  report: RenderReportInput;
  srt: string;
}

export interface RenderMp4Input {
  plan: RenderPlan;
  /** Clip order -> original image bytes; clips absent here without hasSource render as placeholders. */
  clipFiles?: Map<number, Uint8Array>;
  /** Work directory the engine owns; created inside tmpdir and removed afterwards. */
  workRoot?: string;
  timeoutMs?: number;
}

/**
 * Renders one MP4 from a plan, probes it and evaluates the report. The caller owns persistence;
 * this function owns the temporary directory. When ffmpeg/ffprobe cannot run, a typed
 * RenderEngineError is thrown and nothing is written.
 */
export async function renderMp4(input: RenderMp4Input, options: RenderEngineOptions): Promise<Mp4RenderOutput> {
  const ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
  const ffprobePath = options.ffprobePath ?? 'ffprobe';
  const run = options.runProcess ?? runProcessDefault(options.timeoutMs ?? 120_000);
  const timeoutMs = input.timeoutMs ?? options.timeoutMs ?? 120_000;
  const dir = await mkdtemp(join(input.workRoot ?? tmpdir(), 'acme-render-'));
  try {
    if (input.plan.clips.length === 0) throw new RenderEngineError('RENDER_EMPTY_TIMELINE', 'a render needs at least one clip');
    const inputFiles: string[] = [];
    const placeholderCards: number[] = [];
    for (const clip of input.plan.clips) {
      const bytes = input.clipFiles?.get(clip.clipOrder) ?? null;
      if (bytes !== null) {
        const name = 'clip-' + String(clip.clipOrder).padStart(3, '0') + (clip.sourceKind === 'video' ? '.mp4' : sourceExtension(bytes));
        await writeFile(join(dir, name), bytes);
        inputFiles.push(name);
      } else if (!clip.hasSource) {
        placeholderCards.push(clip.clipOrder);
        inputFiles.push('');
      } else {
        throw new RenderEngineError('RENDER_SOURCE_MISSING', 'clip ' + clip.clipOrder + ' source bytes were not available', { clipOrder: clip.clipOrder, shotId: clip.shotId });
      }
    }
    // Placeholders need an actual still: one solid slate generated with ffmpeg and reused for every gap.
    if (placeholderCards.length > 0) {
      const slate = 'placeholder.png';
      const made = await run(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', 'color=c=0x14161b:s=' + input.plan.width + 'x' + input.plan.height,
        '-frames:v', '1', slate,
      ], { timeoutMs, cwd: dir });
      if (made.code !== 0) throw new RenderEngineError('RENDER_PLACEHOLDER_FAILED', 'placeholder card could not be generated: ' + made.stderr.trim().slice(0, 300), { exitCode: made.code });
      for (let i = 0; i < inputFiles.length; i += 1) if (inputFiles[i] === '') inputFiles[i] = slate;
    }
    // Probe each video clip's audio presence so filter_complex never references a nonexistent [i:a] stream.
    for (const clip of input.plan.clips) {
      if (clip.sourceKind !== 'video' || !clip.hasSource) continue;
      const idx = input.plan.clips.indexOf(clip);
      const f = inputFiles[idx];
      if (!f) continue;
      const p = await probeMedia(run, ffprobePath, join(dir, f), timeoutMs);
      clip.sourceHasAudio = p.streams.some((s) => s.codecType === 'audio');
      const vs = p.streams.find((s) => s.codecType === 'video');
      const rate = (vs?.avgFrameRate ?? vs?.rFrameRate ?? '').split('/');
      if (rate.length === 2 && Number(rate[0]) > 0 && Number(rate[1]) > 0) {
        clip.sourceFpsNum = Number(rate[0]);
        clip.sourceFpsDen = Number(rate[1]);
      }
    }
    await writeFile(join(dir, 'subtitles.srt'), input.plan.srt, 'utf8');
    const burn = input.plan.burnSubtitles && input.plan.srt.length > 0;
    const args = buildFfmpegArgs(input.plan, inputFiles, 'render.mp4', burn ? 'subtitles.srt' : null);
    const res = await run(ffmpegPath, args, { cwd: dir, timeoutMs });
    if (res.code !== 0) {
      throw new RenderEngineError('RENDER_FFMPEG_FAILED', 'ffmpeg failed: ' + res.stderr.trim().slice(0, 500), { exitCode: res.code });
    }
    const outputPath = join(dir, 'render.mp4');
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(outputPath));
    } catch {
      throw new RenderEngineError('RENDER_OUTPUT_MISSING', 'ffmpeg reported success but produced no output file');
    }
    if (bytes.byteLength === 0) throw new RenderEngineError('RENDER_OUTPUT_EMPTY', 'ffmpeg produced an empty output file');
    const probe = await probeMedia(run, ffprobePath, outputPath, timeoutMs);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const report = evaluateRenderReport({ plan: input.plan, probe, checksum });
    return { mp4: bytes, report, srt: input.plan.srt };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Guesses an image file extension from its magic bytes so ffmpeg and readers agree on format. */
export function sourceExtension(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return '.webp';
  return '.bin';
}

export interface PackageMediaFile {
  /** Path inside the zip, e.g. media/clip-001.png */
  packagePath: string;
  /** Project file id the clip points at, or null for a placeholder. */
  fileId: string | null;
  clipOrder: number;
  shotId: string;
  shotNo: number;
  title: string;
  checksum: string | null;
  contentType: string | null;
  bytes: Uint8Array | null;
}

export interface ProjectPackageInput {
  project: { id: string; name: string; template: string; aspect: string; budgetLimit: number; egressPolicy: string; policyVersion: number };
  revision: CutRevisionRecord;
  manifest: unknown;
  srt: string;
  media: PackageMediaFile[];
  generatedAt: string;
  renderId: string;
  width: number;
  height: number;
  burnSubtitles: boolean;
  ffmpegUsed: boolean;
}

/**
 * Builds the portable project package (ZIP): manifest.json, subtitles.srt, project.json (project
 * metadata + frozen cut snapshot + media index with checksums) and the referenced media files.
 * A clean instance can verify every file against its checksum and rebuild the timeline.
 */
export function buildProjectPackage(input: ProjectPackageInput): { zip: Uint8Array; index: Array<{ path: string; checksum: string | null; byteSize: number | null; clipOrder: number | null; shotNo: number | null }> } {
  const mediaIndex = input.media.map((m) => ({
    packagePath: m.packagePath,
    fileId: m.fileId,
    clipOrder: m.clipOrder,
    shotNo: m.shotNo,
    title: m.title,
    checksum: m.checksum,
    contentType: m.contentType,
    byteSize: m.bytes === null ? null : m.bytes.byteLength,
    present: m.bytes !== null,
  }));
  const projectJson = {
    formatVersion: 1,
    kind: 'acme-ai-studio-project-package',
    generatedAt: input.generatedAt,
    renderId: input.renderId,
    project: input.project,
    cut: {
      revisionId: input.revision.id,
      revisionNo: input.revision.revisionNo,
      fpsNum: input.revision.fpsNum,
      fpsDen: input.revision.fpsDen,
      totalFrames: input.revision.totalFrames,
      durationMs: renderDurationMs(input.revision.totalFrames, input.revision.fpsNum, input.revision.fpsDen),
      clips: input.revision.clips,
      cues: input.revision.cues,
    },
    render: { width: input.width, height: input.height, burnSubtitles: input.burnSubtitles, ffmpegUsed: input.ffmpegUsed },
    media: mediaIndex,
  };
  const entries: Array<{ name: string; bytes: Uint8Array }> = [
    { name: 'manifest.json', bytes: new Uint8Array(Buffer.from(JSON.stringify(input.manifest, null, 2), 'utf8')) },
    { name: 'subtitles.srt', bytes: new Uint8Array(Buffer.from(input.srt, 'utf8')) },
    { name: 'project.json', bytes: new Uint8Array(Buffer.from(JSON.stringify(projectJson, null, 2), 'utf8')) },
  ];
  for (const m of input.media) {
    if (m.bytes !== null) entries.push({ name: m.packagePath, bytes: m.bytes });
  }
  // README keeps the archive self-describing when opened outside the app.
  entries.push({
    name: 'README.txt',
    bytes: new Uint8Array(Buffer.from(
      'Acme AI Studio project package\n' +
      'project ' + input.project.name + ' (' + input.project.id + '), cut revision R' + input.revision.revisionNo + '\n' +
      'manifest.json: media manifest, subtitles.srt: subtitles, project.json: project + cut snapshot and media checksums.\n' +
      'Each media file under media/ is an immutable original identified by its SHA-256 checksum in project.json.\n',
      'utf8',
    )),
  });
  const zip = writeZip(entries, new Date(input.generatedAt));
  return {
    zip,
    index: mediaIndex.map((m) => ({ path: m.packagePath, checksum: m.checksum, byteSize: m.byteSize, clipOrder: m.clipOrder, shotNo: m.shotNo })),
  };
}

/** Lists every file under a media store directory, keyed by POSIX-style relative path. */
export async function listMediaDirectory(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix.length === 0 ? entry.name : prefix + '/' + entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  await walk(root, '');
  return out.sort();
}

/** Joins a media store relative key under the store directory without allowing path escape. */
export function resolveMediaPath(mediaDir: string, storageKey: string): string {
  const parts = storageKey.split('/');
  if (storageKey.length === 0 || storageKey.includes('\\') || storageKey.startsWith('/') || parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new RenderEngineError('RENDER_BAD_KEY', 'invalid media storage key', { storageKey });
  }
  return join(mediaDir, ...parts);
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

export { resolveCues };
