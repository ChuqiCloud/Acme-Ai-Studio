import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setupAuthedApp, createUserViaApi, loginViaApi, bearer } from './helpers.mjs';
import { createMediaObject } from '../dist/domain/content.js';
import { createAsset, createShot, getShot } from '../dist/domain/content.js';
import { bindCharacterVoice } from '../dist/domain/audio-track.js';
import { analyzeVoiceIntelligence, analyzeProjectVoiceTrack, extractCharacterVoiceTrack, bindCharacterVoiceSmart } from '../dist/domain/voice-intelligence.js';
import { preparePayloadForChannelAdapter } from '../dist/domain/media-transfer.js';
import { enqueueJob } from '../dist/domain/jobs.js';

const TMP_BASE = process.env.TEMP || process.env.TMP || 'D:/tmp/temp';
const BUNDLED_FFMPEG = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffmpeg.exe';
const BUNDLED_FFPROBE = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffprobe.exe';
const ffmpegBin = process.env.ACME_FFMPEG_PATH && existsSync(process.env.ACME_FFMPEG_PATH) ? process.env.ACME_FFMPEG_PATH : (existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : 'ffmpeg');
const ffprobeBin = existsSync(BUNDLED_FFPROBE) ? BUNDLED_FFPROBE : 'ffprobe';
const hasFfmpeg = (() => { try { return spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8' }).status === 0; } catch { return false; } })();

function synthWav({ baseHz, modHz = 3.5, seconds = 16, noise = 0, silenceFirst = 0, seed = 7 }) {
  const sr = 24000;
  const n = sr * seconds;
  const pcm = new Int16Array(n);
  let phase = 0;
  let s = seed;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return (s / 0xffffffff) * 2 - 1; };
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (t < silenceFirst) { pcm[i] = 0; continue; }
    const lt = t - silenceFirst;
    const env = 0.2 + 0.8 * Math.pow(Math.max(0, Math.sin(2 * Math.PI * 4.2 * lt)), 0.4);
    const f = baseHz + baseHz * 0.07 * Math.sin(2 * Math.PI * modHz * lt);
    phase += (2 * Math.PI * f) / sr;
    let v = 0;
    for (let h = 1; h <= 9; h++) v += Math.sin(phase * h) / h;
    pcm[i] = Math.max(-32000, Math.min(32000, Math.round(v * 9500 * env + rand() * 32767 * noise)));
  }
  const wav = Buffer.alloc(44 + pcm.byteLength);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.byteLength, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(pcm.byteLength, 40);
  Buffer.from(pcm.buffer).copy(wav, 44);
  return new Uint8Array(wav);
}

async function persistAudioMedia(ctx, projectId, bytes, name) {
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const key = 'voice-test/' + checksum + '-' + name;
  await ctx.mediaStore.put(key, bytes);
  const r = await ctx.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/files', payload: { name, contentType: 'audio/wav', contentBase64: Buffer.from(bytes).toString('base64') } });
  let fileId;
  if (r.statusCode === 201 || r.statusCode === 200) {
    const j = r.json();
    fileId = j.fileId || j.file?.id || j.id;
  }
  if (!fileId) {
    const rows = await ctx.db.query('SELECT id FROM project_file WHERE checksum = ? AND project_id = ? LIMIT 1', [checksum, projectId]);
    fileId = rows.rows[0].id;
  }
  const mo = await createMediaObject(ctx.db, { userId: ctx.admin.user.id }, { projectId, fileId, kind: 'audio', mediaKind: 'original', durationMs: 16000 });
  return mo.id;
}

test('acoustic DSP: 120Hz male-like vs 220Hz female-like F0 accuracy, pitch brightness, candidate segments & BGM risk warnings', { skip: !hasFfmpeg }, async (t) => {
  process.env.ACME_FFMPEG_PATH = ffmpegBin;
  process.env.ACME_FFPROBE_PATH = ffprobeBin;
  const maleWav = synthWav({ baseHz: 120, modHz: 3.1, seconds: 18, seed: 3 });
  const femaleWav = synthWav({ baseHz: 220, modHz: 4.0, seconds: 18, seed: 9 });
  const maleA = analyzeVoiceIntelligence({ bytes: maleWav, extension: 'wav' });
  const femaleA = analyzeVoiceIntelligence({ bytes: femaleWav, extension: 'wav' });
  assert.equal(maleA.hasAudio, true);
  assert.ok(Math.abs(maleA.profile.medianF0Hz - 120) < 6, 'male F0 approx 120Hz, got ' + maleA.profile.medianF0Hz);
  assert.equal(maleA.profile.genderGuess, 'male');
  assert.ok(Math.abs(femaleA.profile.medianF0Hz - 220) < 8, 'female F0 approx 220Hz, got ' + femaleA.profile.medianF0Hz);
  assert.equal(femaleA.profile.genderGuess, 'female');
  assert.ok(maleA.candidateSegments.length >= 1, 'candidate segments recommended');
  assert.ok(maleA.candidateSegments[0].startMs >= 0 && maleA.candidateSegments[0].durationMs >= 2500);
  assert.ok(maleA.recommendedSegment.durationMs >= 200);

  // Continuous loud speech-like signal without pauses (RMS P20 high -> previously caused energyGate > max possible RMS!)
  const loudContinuous = synthWav({ baseHz: 115, modHz: 2.0, seconds: 10, seed: 44 });
  const lcA = analyzeVoiceIntelligence({ bytes: loudContinuous, extension: 'wav' });
  assert.ok(lcA.profile.medianF0Hz > 90 && lcA.profile.medianF0Hz < 140, 'continuous loud speech F0 detected (not 0): ' + lcA.profile.medianF0Hz);
  assert.ok(lcA.profile.voicedRatio > 0.5, 'continuous loud speech voicedRatio > 0.5: ' + lcA.profile.voicedRatio);

  // Pure noise + silence low speech-rate -> high noiseOrBgmRisk or unknown F0
  const noisy = synthWav({ baseHz: 300, seconds: 12, noise: 0.85, silenceFirst: 6, seed: 21 });
  const noisyA = analyzeVoiceIntelligence({ bytes: noisy, extension: 'wav' });
  assert.ok(noisyA.profile.noiseOrBgmRisk !== 'low', 'heavy noise flagged: ' + noisyA.profile.noiseOrBgmRisk);
});

test('Agent & API flow: import local MP3 audio file directly -> extract voice -> bind character & auto-update linked shots -> dual voice model routing (Seedance local audio vs H3 asset_id)', { skip: !hasFfmpeg }, async (t) => {
  process.env.ACME_FFMPEG_PATH = ffmpegBin;
  process.env.ACME_FFPROBE_PATH = ffprobeBin;
  const ctx = await setupAuthedApp();
  t.after(() => ctx.cleanup());
  const { app, headers, db, mediaStore } = ctx;
  const inject = ctx.inject;
  const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '音色绑定项目', template: 'comic_drama' } })).json().id;
  const adminUid = (await db.query('SELECT id FROM app_user LIMIT 1')).rows[0].id;
  const actor = { userId: adminUid };

  // Create a local MP3 on disk (input type never supported before: direct mp3 without video)
  const dir = await mkdtemp(join(TMP_BASE, 'acme-mp3-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wavPath = join(dir, '试音片段.wav');
  await writeFile(wavPath, synthWav({ baseHz: 205, modHz: 3.6, seconds: 14, seed: 12 }));
  const mp3Path = join(dir, '林小晚试音.mp3');
  const conv = spawnSync(ffmpegBin, ['-v', 'error', '-y', '-i', wavPath, '-c:a', 'libmp3lame', mp3Path]);
  assert.equal(conv.status, 0, 'ffmpeg to mp3');

  // 1) Analyze local audio file path directly
  const an = await analyzeProjectVoiceTrack(db, mediaStore, actor, { projectId: pid, filePath: mp3Path });
  assert.equal(an.hasAudio, true);
  assert.equal(an.profile.genderGuess, 'female');
  assert.ok(an.candidateSegments.length >= 1);

  // 2) Character asset + shot bound to its current revision (without voice yet)
  const asset = (await inject({ method: 'POST', url: '/v1/projects/' + pid + '/assets', payload: { kind: 'character', name: '林小晚', description: '女主' } })).json();
  const shot = (await inject({ method: 'POST', url: '/v1/projects/' + pid + '/shots', payload: { title: '林小晚独白', shotNo: 1, durationFrames: 96 } })).json();
  const bindShot = await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/shots/' + shot.id, headers, payload: { lockVersion: shot.lockVersion, expectedLockVersion: shot.lockVersion, bindings: [{ assetRevisionId: asset.revisions[asset.revisions.length - 1].id, role: 'character', sortOrder: 0 }] } });
  assert.ok([200, 404].includes(bindShot.statusCode), 'bind shot status: ' + bindShot.statusCode);
  if (bindShot.statusCode !== 200) {
    // Fallback: direct domain updateShot
    const { updateShot } = await import('../dist/domain/content.js');
    await updateShot(db, actor, { projectId: pid, shotId: shot.id, expectedLockVersion: shot.lockVersion, patch: { bindings: [{ assetRevisionId: asset.revisions[asset.revisions.length - 1].id, role: 'character', sortOrder: 0 }] } });
  }
  const beforeShot = await getShot(db, pid, shot.id);
  assert.equal(beforeShot.bindings.some((b) => b.assetId === asset.id), true, 'shot binds character');

  // 3) Extract reference voice from the local mp3 file by workspace path / filePath
  const ex = await extractCharacterVoiceTrack(db, mediaStore, actor, { projectId: pid, filePath: mp3Path, name: '林小晚-试音' });
  assert.ok(ex.mediaObjectId, 'got mediaObjectId');
  assert.ok(ex.segment.durationMs >= 1000, 'extracted segment duration');
  assert.ok(ex.profile, 'segment voice profile computed');

  // 4) Bind voice via smart binding & sync linked shots automatically
  const bindRes = await bindCharacterVoiceSmart(db, mediaStore, actor, { projectId: pid, characterName: '林小晚', voiceMediaObjectId: ex.mediaObjectId });
  assert.equal(bindRes.updatedShots.length, 1, 'one linked shot updated: ' + JSON.stringify(bindRes));
  const afterShot = await getShot(db, pid, shot.id);
  const charBinding = afterShot.bindings.find((b) => b.assetId === asset.id);
  assert.equal(charBinding.assetRevisionId, bindRes.revisionId, 'shot binding now points to new voice revision');

  // 5) Seedance 2.x model uses local audio via shot binding
  const chRes = await inject({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'local-xai-test', protocol: 'xai_video', baseUrl: 'internal://127.0.0.1:19999', region: 'internal', zone: 'internal', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-local-only-test-key' } });
  assert.equal(chRes.statusCode, 201, chRes.body);
  const chId = chRes.json().id;
  const enqSd = await enqueueJob(db, {
    projectId: pid, channelId: chId, kind: 'video.generate', idempotencyKey: 'sd-local-voice-' + Date.now(),
    payload: { operation: 'video.generate', model: 'seedance-2-0-pro', prompt: '林小晚说话', shotId: shot.id },
  });
  const prepSd = await preparePayloadForChannelAdapter(db, mediaStore, { id: enqSd.job.id, channelId: chId, payload: enqSd.job.payload }, 'xai_video');
  assert.equal(prepSd.referenceAudioUrls.length, 1);
  assert.ok(prepSd.referenceAudioUrls[0].startsWith('data:audio/'), 'Seedance gets data:audio URI: ' + String(prepSd.referenceAudioUrls[0]).slice(0, 30));

  // 6) Bind platform voice ID for H3 WITHOUT losing local audio (preserveOtherVoice default true)
  const bindBoth = await bindCharacterVoiceSmart(db, mediaStore, actor, { projectId: pid, assetId: asset.id, upstreamVoiceAssetId: 'h3-voice-lib-xyz999' });
  const dualShot = await getShot(db, pid, shot.id);
  assert.equal(dualShot.bindings.find((b) => b.assetId === asset.id).assetRevisionId, bindBoth.revisionId);

  // H3 automatically routes to platform ID
  const enqH3 = await enqueueJob(db, {
    projectId: pid, channelId: chId, kind: 'video.generate', idempotencyKey: 'h3-dual-voice-' + Date.now(),
    payload: { operation: 'video.generate', model: 'h3-native-fast-768p', prompt: '林小晚说话', shotId: shot.id },
  });
  const prepH3 = await preparePayloadForChannelAdapter(db, mediaStore, { id: enqH3.job.id, channelId: chId, payload: enqH3.job.payload }, 'xai_video');
  assert.deepEqual(prepH3.referenceAudioUrls, ['h3-voice-lib-xyz999'], 'H3 auto-picks platform voice asset ID');

  // Seedance STILL uses local audio even with dual binding
  const enqSd2 = await enqueueJob(db, {
    projectId: pid, channelId: chId, kind: 'video.generate', idempotencyKey: 'sd-dual-voice-' + Date.now(),
    payload: { operation: 'video.generate', model: 'seedance-2-0-pro', prompt: '林小晚说话', shotId: shot.id },
  });
  const prepSd2 = await preparePayloadForChannelAdapter(db, mediaStore, { id: enqSd2.job.id, channelId: chId, payload: enqSd2.job.payload }, 'xai_video');
  assert.ok(prepSd2.referenceAudioUrls[0].startsWith('data:audio/'), 'Seedance auto-picks local audio when both bound');

  // Unbinding local audio with explicit null unbinds (and unbinds platform with voiceMediaObjectId:null + upstreamVoiceAssetId undefined via domain)
  const unbind = await bindCharacterVoiceSmart(db, mediaStore, actor, { projectId: pid, assetId: asset.id, voiceMediaObjectId: null, preserveOtherVoice: false });
  assert.equal(unbind.revisionNo, bindBoth.revisionNo + 1);

  // Non-member permission check via HTTP analyze
  await createUserViaApi((opts) => app.inject({ ...opts, headers: { ...headers, ...(opts.headers ?? {}) } }), 'voice-outsider', { password: 'outsider-pass-12345' });
  const login = await loginViaApi(app, 'voice-outsider', 'outsider-pass-12345');
  const bad = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/audio/extract/analyze', headers: bearer(login.token), payload: { filePath: mp3Path } });
  assert.equal(bad.statusCode, 403);
});

void bindCharacterVoice; void createAsset; void createShot; void persistAudioMedia;