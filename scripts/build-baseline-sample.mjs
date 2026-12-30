#!/usr/bin/env node
/**
 * Build the P0-01 baseline sample video (《暮色信号》 6 shots x 5s = 30s, 25fps, 1920x1080).
 * Inputs: real gpt-image-2.6 keyframes generated through the Acme server image adapter,
 * plus narration WAVs. Motion is per-shot camera choreography (Ken Burns) on still frames;
 * it does NOT claim to be dynamic output of a video model. See docs/evidence/p0-04/video-tts-blockers.json.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidenceDir = resolve(process.env.ACME_EVIDENCE_DIR ?? join(root, 'docs', 'evidence', 'p0-04'));
const mediaDir = join(evidenceDir, 'media');
const audioDir = join(evidenceDir, 'audio');
const outDir = resolve(process.env.ACME_SAMPLE_OUT_DIR ?? join(root, 'output', 'baseline-sample'));
mkdirSync(outDir, { recursive: true });
const workDir = join(outDir, 'work');
mkdirSync(workDir, { recursive: true });

const sample = JSON.parse(readFileSync(join(root, 'docs', 'p0-01-baseline-sample.json'), 'utf8'));
const fps = sample.fps; // 25
const width = sample.aspectStandards.landscape.width; // 1920
const height = sample.aspectStandards.landscape.height; // 1080

function sha256(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
function probeDuration(file) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim());
}
function srtTime(sec) {
  const msTotal = Math.round(sec * 1000);
  const ms = msTotal % 1000;
  const s = Math.floor(msTotal / 1000) % 60;
  const m = Math.floor(msTotal / 60000) % 60;
  const h = Math.floor(msTotal / 3600000);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

const perShotSeconds = 5; // authoritative P0-01 shot duration (durationFrames 125 @ 25fps)
const totalSeconds = sample.shots.length * perShotSeconds; // 30
const narrationDelaySeconds = 0.6;

// 1) Verify inputs and measure narration durations
const shotInputs = sample.shots.map((s, idx) => {
  const imagePath = join(mediaDir, `shot0${s.shotNo}-keyframe.png`);
  const audioPath = join(audioDir, `tts-0${s.shotNo}.wav`);
  if (!existsSync(imagePath)) throw new Error('Missing keyframe: ' + imagePath);
  if (!existsSync(audioPath)) throw new Error('Missing narration: ' + audioPath);
  const narrationSeconds = probeDuration(audioPath);
  if (narrationDelaySeconds + narrationSeconds > perShotSeconds - 0.2) {
    throw new Error(`Shot ${s.shotNo} narration (${narrationSeconds}s) does not fit in ${perShotSeconds}s slot`);
  }
  return { shot: s, imagePath, audioPath, narrationSeconds, imageSha256: sha256(imagePath), audioSha256: sha256(audioPath) };
});

// 2) Subtitle file (SRT, UTF-8 no BOM) + burned-in subtitles with Microsoft YaHei
const srtContent = shotInputs.map((it, i) => {
  const start = i * perShotSeconds + 0.35;
  const end = (i + 1) * perShotSeconds - 0.25;
  return `${i + 1}\n${srtTime(start)} --> ${srtTime(end)}\n${it.shot.subtitle}\n`;
}).join('\n');
const srtPath = join(outDir, 'baseline-sample.srt');
writeFileSync(srtPath, srtContent, 'utf8');
const srtWorkPath = join(workDir, 'subs.srt');
writeFileSync(srtWorkPath, srtContent, 'utf8');

// 3) Build each shot clip individually (exact 125 frames @ 25fps) so camera moves never drift
const clipPaths = [];
const cameraExpr = {
  // Expressions use n = frame index (0..124); linear interpolation evaluated per frame
  truck: (frames) => `zoom=1.12:x='(iw-iw/zoom)*(0.10+0.80*on/${frames})':y='(ih-ih/zoom)/2'`,
  tracking: (frames) => `zoom='1.05+0.09*on/${frames}':x='(iw-iw/zoom)*(0.15+0.70*on/${frames})':y='(ih-ih/zoom)*0.52'`,
  dolly: (frames) => `zoom='1.0+0.15*on/${frames}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2'`,
  static: () => `zoom=1.04:x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2'`,
  pull: (frames) => `zoom='1.18-0.17*on/${frames}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2'`,
};

for (const it of shotInputs) {
  const s = it.shot;
  const frames = s.durationSeconds * fps;
  const zoompan = cameraExpr[s.cameraMove] ? cameraExpr[s.cameraMove](frames) : cameraExpr.static(frames);
  const clipOut = join(workDir, `clip-${String(s.shotNo).padStart(2, '0')}.mp4`);
  const delayMs = Math.round(narrationDelaySeconds * 1000);
  const radioFx = s.speaker === 'keeper-voice' ? 'highpass=f=320,lowpass=f=3200,tremolo=f=14:d=0.08,' : '';
  const filterComplex = [
    `[0:v]scale=3840:2160:force_original_aspect_ratio=increase,crop=3840:2160,zoompan=${zoompan}:d=${frames}:s=${width}x${height}:fps=${fps},setsar=1,format=yuv420p[v]`,
    `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,${radioFx}adelay=${delayMs}|${delayMs},apad=whole_dur=${perShotSeconds},atrim=0:${perShotSeconds},asetpts=PTS-STARTPTS[a]`,
  ].join(';');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', it.imagePath,
    '-i', it.audioPath,
    '-filter_complex', filterComplex,
    '-map', '[v]', '-map', '[a]',
    '-r', String(fps), '-frames:v', String(frames),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-t', String(perShotSeconds),
    clipOut,
  ], { stdio: 'inherit' });
  clipPaths.push(clipOut);
  console.log(`Built shot ${s.shotNo} clip (${frames} frames, narration ${it.narrationSeconds.toFixed(2)}s)`);
}

// 4) Concat the 6 clips losslessly, mix a very soft sea-wind bed, and burn Chinese subtitles
const concatList = join(workDir, 'concat.txt');
writeFileSync(concatList, clipPaths.map((p) => "file '" + p.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'").join('\n') + '\n', 'utf8');
const mergedNoSubs = join(workDir, 'merged-nosubs.mp4');
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'concat', '-safe', '0', '-i', concatList,
  '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.018:duration=${totalSeconds}:sample_rate=48000`,
  '-filter_complex', `[0:v]trim=end_frame=${totalSeconds * fps},setpts=PTS-STARTPTS,fps=${fps}[vout];[1:a]lowpass=f=380,highpass=f=90,pan=stereo|c0=c0|c1=c0[amb];[0:a][amb]amix=inputs=2:duration=first:weights=1 0.6,alimiter=limit=0.95[aout]`,
  '-map', '[vout]', '-map', '[aout]',
  '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
  '-t', String(totalSeconds),
  mergedNoSubs,
], { stdio: 'inherit' });

const finalMp4 = join(outDir, 'muxin-signal-baseline-30s-1080p.mp4');
// Use subtitles filter from workDir cwd to avoid Windows drive-letter colon escaping issues
const subFilter = `subtitles=filename=subs.srt:force_style='FontName=Microsoft YaHei,FontSize=21,PrimaryColour=&H00FFFFFF,OutlineColour=&HA0000000,BorderStyle=1,Outline=2,Shadow=1,MarginV=54,Alignment=2'`;
const ff = spawnSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-i', mergedNoSubs,
  '-vf', subFilter,
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '19', '-pix_fmt', 'yuv420p', '-r', String(fps),
  '-c:a', 'copy', '-movflags', '+faststart',
  finalMp4,
], { cwd: workDir, encoding: 'utf8' });
if (ff.status !== 0) throw new Error('Final ffmpeg subtitle pass failed: ' + ff.stderr);

// 5) Probe and verify structural QC
const probe = JSON.parse(execFileSync('ffprobe', [
  '-v', 'error', '-count_frames', '-show_format', '-show_streams', '-of', 'json', finalMp4,
], { encoding: 'utf8' }));
const vStream = probe.streams.find((s) => s.codec_type === 'video');
const aStream = probe.streams.find((s) => s.codec_type === 'audio');
const duration = Number(probe.format.duration);
const checks = {
  durationIn30to60Range: duration >= 30 && duration <= 60,
  durationMatches30s: Math.abs(duration - totalSeconds) < 0.05,
  fpsIs25: vStream?.r_frame_rate === '25/1',
  frameCount750: Number(vStream?.nb_read_frames ?? vStream?.nb_frames) === 750,
  resolution1920x1080: vStream?.width === 1920 && vStream?.height === 1080,
  videoCodecH264: vStream?.codec_name === 'h264',
  hasAudioStreamAacStereo: aStream?.codec_name === 'aac' && aStream?.channels === 2,
};

// 6) Extract midpoint frames for visual QC
const qcFrames = [];
for (const it of shotInputs) {
  const mid = (it.shot.shotNo - 1) * perShotSeconds + 2.5;
  const fPath = join(outDir, `qc-frame-shot0${it.shot.shotNo}.png`);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(mid), '-i', finalMp4, '-frames:v', '1', fPath]);
  qcFrames.push({ shotNo: it.shot.shotNo, timestampSeconds: mid, file: fPath, sha256: sha256(fPath) });
}

const report = {
  generatedAt: new Date().toISOString(),
  outputFile: finalMp4,
  outputBytes: readFileSync(finalMp4).length,
  outputSha256: sha256(finalMp4),
  subtitleFile: srtPath,
  durationSeconds: duration,
  fps: vStream?.r_frame_rate,
  frameCount: Number(vStream?.nb_read_frames ?? vStream?.nb_frames),
  resolution: `${vStream?.width}x${vStream?.height}`,
  audio: { codec: aStream?.codec_name, sampleRate: aStream?.sample_rate, channels: aStream?.channels, durationSeconds: Number(aStream?.duration ?? 0) },
  honestyBoundary: evidenceBoundary(),
  shotInputs: shotInputs.map((it) => ({ shotNo: it.shot.shotNo, title: it.shot.title, cameraMove: it.shot.cameraMove, imageFile: it.imagePath, imageSha256: it.imageSha256, audioFile: it.audioPath, audioSha256: it.audioSha256, narrationSeconds: it.narrationSeconds, subtitle: it.shot.subtitle })),
  checks,
  allChecksPassed: Object.values(checks).every(Boolean),
  qcFrames,
};
function evidenceBoundary() {
  return {
    images: '真实模型 gpt-image-2.6 通过 Acme 服务端图像适配器与 createWorkerLoop 生成（首镜文生图，其余 5 镜 multipart /images/edits 参考首镜生成），均已落盘并计入 job_charge。',
    motion: '本机 ffmpeg 按每镜 cameraMove（truck/tracking/dolly/static/pull）对静态首帧做推拉横移运镜合成，属于动态分镜（animatic），不是 Grok/Seedance/Hailuo 动态视频模型输出。',
    voice: '本机 Windows SAPI 中文语音（Microsoft Huihui Desktop，语速 Rate=0，守塔人 Rate=-2）合成中文对白；守塔人叠加 ffmpeg 带通滤波（320Hz–3.2kHz）与轻微颤音模拟旧无线电录音质感。mcode-tools 云端 TTS 与 Hailuo 视频因套餐额度 402 不可用，详见 docs/evidence/p0-04/video-tts-blockers.json。',
    ambience: 'ffmpeg anoisesrc 生成的低音量粉红噪声海风底音（合成音效，非模型生成）。',
    renderer: '成片由本机 ffmpeg 合成；Acme 服务端 P3-09 渲染器目前对输入统一 -loop 1 且 -an，仅支持静态分镜粗剪预览，不支持动态片段与音轨混音。',
  };
}
const reportPath = join(outDir, 'sample-build-report.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({ outputFile: finalMp4, outputBytes: report.outputBytes, duration, fps: report.fps, frameCount: report.frameCount, resolution: report.resolution, allChecksPassed: report.allChecksPassed, checks }, null, 2));
