import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { setupAuthedApp } from './helpers.mjs';
import { createOpenAIImageAdapter } from '../dist/adapters/image.js';
import { createGrokVideoAdapter, createArkVideoAdapter } from '../dist/adapters/video.js';
import { enqueueJob } from '../dist/domain/jobs.js';
import { preparePayloadForChannelAdapter } from '../dist/domain/media-transfer.js';
import { createAsset, createAssetRevision, createMediaObject } from '../dist/domain/content.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: 'http://127.0.0.1:' + port,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function makeChannel(inject, protocol, baseUrl, zone = 'external') {
  const r = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'baseurl-' + protocol + '-' + Math.random().toString(36).slice(2, 6),
      protocol, baseUrl, region: zone === 'internal' ? 'cn' : 'us', zone,
      concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-baseurl-test-key',
    },
  });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}

test('baseUrl auto-normalisation: bare, /v1, /v1/, internal:// and Ark /api/v3 never duplicate or omit version prefix', async () => {
  const seen = [];
  const server = await startServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    if (req.url.includes('/images/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('png-bytes-test').toString('base64') }] }));
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'done', video: { url: 'https://cdn.example.test/v.mp4' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.includes('/api/v3/') ? { id: 'ark-task-x' } : { request_id: 'grok-task-x' }));
  });
  const ctx = await setupAuthedApp();
  const { inject, db, secretBox, cleanup } = ctx;
  try {
    const host = server.url.replace('http://127.0.0.1', 'internal://127.0.0.1');
    // 1) Image: bare root (no /v1), with /v1, with /v1/, internal:// bare
    for (const suffix of ['', '/v1', '/v1/']) {
      const ch = await makeChannel(inject, 'openai_compatible', host + suffix, 'internal');
      // internal:// maps to http://127.0.0.1:port in image adapter
      const ad = createOpenAIImageAdapter({ database: db, secretBox });
      const r = await ad.submit({ id: 'img-' + Math.random().toString(36).slice(2), kind: 'image.generate', channelId: ch.id, attemptNo: 1, payload: { model: 'gpt-image-2.6', prompt: '灯塔' } });
      assert.equal(r.kind, 'accepted', 'image submit accepted for base suffix ' + suffix);
    }
    const imgUrls = seen.filter((s) => s.url.includes('/images/generations')).map((s) => s.url);
    assert.equal(imgUrls.length, 3);
    assert.ok(imgUrls.every((u) => u === '/v1/images/generations'), 'every image request hit /v1/images/generations exactly once: ' + JSON.stringify(imgUrls));

    // 2) Grok video: bare vs /v1/ both go to /v1/videos/generations and poll /v1/videos/<id>
    for (const suffix of ['', '/v1/']) {
      const ch = await makeChannel(inject, 'xai_video', host + suffix, 'internal');
      const ad = createGrokVideoAdapter({ database: db, secretBox });
      const s = await ad.submit({ id: 'v-' + Math.random().toString(36).slice(2), kind: 'video.generate', channelId: ch.id, attemptNo: 1, payload: { model: 'grok-imagine-video-1.5', prompt: '海浪', generateAudio: true } });
      assert.equal(s.kind, 'accepted');
      const p = await ad.poll(s.remoteId, { jobId: 'v1', channelId: ch.id, payload: {} });
      assert.equal(p.kind, 'done');
    }
    const vidUrls = seen.filter((s) => s.method === 'POST' && s.url.includes('/videos/generations')).map((s) => s.url);
    assert.deepEqual(vidUrls, ['/v1/videos/generations', '/v1/videos/generations']);

    // 3) Ark video: bare host and /api/v3 suffix both hit /api/v3/contents/generations/tasks exactly once
    for (const suffix of ['', '/api/v3']) {
      const ch = await makeChannel(inject, 'ark_video', host + suffix, 'internal');
      const ad = createArkVideoAdapter({ database: db, secretBox });
      const s = await ad.submit({ id: 'ark-' + Math.random().toString(36).slice(2), kind: 'video.generate', channelId: ch.id, attemptNo: 1, payload: { model: 'doubao-seedance-2-5', prompt: '对白', generateAudio: true } });
      assert.equal(s.kind, 'accepted');
    }
    const arkUrls = seen.filter((s) => s.method === 'POST' && s.url.includes('/contents/generations/tasks')).map((s) => s.url);
    assert.deepEqual(arkUrls, ['/api/v3/contents/generations/tasks', '/api/v3/contents/generations/tasks']);
  } finally {
    await server.close();
    await cleanup();
  }
});

test('smart audio track extraction + character voice binding + shot-bound reference audio transfer with licence gates', async (t) => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, secretBox, cleanup } = ctx;
  const actor = { userId: (await db.query('SELECT id FROM app_user LIMIT 1')).rows[0].id, username: 'admin', instanceRole: 'admin' };

  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
  const mkAsset = async (name) => (await createAsset(db, actor, { projectId, kind: 'character', name, revision: { label: '初始', attributes: { lookTag: 'orange-coat' } } })).id;
  let projectId = '';
  let characterId = '';
  try {
    projectId = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '音轨与音色', template: 'brand_film' } })).json().id;
    characterId = await mkAsset('林小晚');

    if (!hasFfmpeg) { t.skip('ffmpeg unavailable'); return; }

    // Build a 10s video: [0..2s silence][2..7s speech-band tones with pauses][7..10s silence]
    const { writeFileSync, readFileSync, unlinkSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const tmpPath = join(tmpdir(), 'audio-extract-test-' + Date.now() + '.mp4');
    const ff = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=25:d=10',
      '-f', 'lavfi', '-i', 'aevalsrc=if(between(t\\,2\\,7)\\,0.5*sin(2*PI*210*t)\\,0):s=24000:d=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', tmpPath,
    ], { encoding: 'utf8' });
    assert.equal(ff.status, 0, ff.stderr);
    let videoBytes;
    try { videoBytes = new Uint8Array(readFileSync(tmpPath)); } finally { unlinkSync(tmpPath); }
    await mediaStore.put('test/dialogue.mp4', videoBytes);
    const sum = (await import('node:crypto')).createHash('sha256').update(videoBytes).digest('hex');
    await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['pf-dlg', projectId, 'dialogue.mp4', 'original', 'video/mp4', 'test/dialogue.mp4', videoBytes.byteLength, sum, new Date().toISOString()]);
    await db.query('INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, duration_ms, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['mo-dlg', projectId, 'pf-dlg', 'original', 'video', 'video/mp4', videoBytes.byteLength, sum, 10000, actor.userId, new Date().toISOString()]);

    // 1) Analyze via API: suggests segment inside [2s..7s]
    const an = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/audio/extract/analyze', payload: { mediaObjectId: 'mo-dlg' } });
    assert.equal(an.statusCode, 200, an.body);
    const aJson = an.json();
    assert.equal(aJson.hasAudio, true);
    assert.ok(aJson.suggestedStartMs >= 1500 && aJson.suggestedStartMs < 3000, 'auto start picks active window: ' + aJson.suggestedStartMs);
    assert.ok(aJson.suggestedDurationMs >= 3500 && aJson.suggestedDurationMs <= 6000, 'auto duration picks active span: ' + aJson.suggestedDurationMs);
    assert.ok(Array.isArray(aJson.peaks) && aJson.peaks.length === 64);

    // 2) Extract default auto window -> media_object(kind='audio') persisted + downloadable
    const ex = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/audio/extract', payload: { mediaObjectId: 'mo-dlg', name: '林小晚-参考音色' } });
    assert.equal(ex.statusCode, 201, ex.body);
    const voiceMo = ex.json().mediaObject;
    assert.equal(voiceMo.kind, 'audio');
    assert.ok(voiceMo.contentType.startsWith('audio/'));
    assert.ok(voiceMo.byteSize > 50000, 'extracted wav non-trivial size: ' + voiceMo.byteSize);

    const dl = await inject({ method: 'GET', url: '/v1/projects/' + projectId + '/audio/' + voiceMo.id + '/content' });
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.rawPayload.length, voiceMo.byteSize);

    // 3) Bind to character: creates immutable new asset_revision with referenceVoiceMediaObjectId
    const bindRes = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + characterId + '/voice', payload: { voiceMediaObjectId: voiceMo.id } });
    assert.equal(bindRes.statusCode, 201, bindRes.body);
    const newRev = bindRes.json().asset.revisions[bindRes.json().asset.revisions.length - 1];
    assert.equal(newRev.attributes.referenceVoiceMediaObjectId, voiceMo.id);
    assert.equal(newRev.attributes.lookTag, 'orange-coat', 'character look attributes inherited');

    // Non-character asset rejected
    const prop = await createAsset(db, actor, { projectId, kind: 'prop', name: '杯子' });
    const badBind = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + prop.id + '/voice', payload: { voiceMediaObjectId: voiceMo.id } });
    assert.equal(badBind.statusCode, 400);

    // Non-audio media id rejected
    const badAudio = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + characterId + '/voice', payload: { voiceMediaObjectId: 'mo-dlg' } });
    assert.equal(badAudio.statusCode, 400, 'video media id rejected as voice sample');

    // 4) Bind character revision to a shot; shot-bound video job picks up reference voice
    const shot = (await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/shots', payload: { title: '对白镜头', shotNo: 1, durationFrames: 125 } })).json();
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      ['sb-voice-1', projectId, shot.id, 'character', newRev.id, actor.userId, new Date().toISOString()]);

    const sdCh = await makeChannel(inject, 'xai_video', 'https://creative.tokenfree.dev', 'external');
    const videoEnq = await enqueueJob(db, {
      projectId, channelId: sdCh.id, kind: 'skill.node', idempotencyKey: 'voice-sd-shot-1',
      payload: { operation: 'video.generate', model: 'seedance-2.5', prompt: '林小晚对着镜头说：“海风真舒服。”', durationSeconds: 5, shotId: shot.id, generateAudio: true },
    });
    const chRows = await db.query('SELECT protocol FROM provider_channel WHERE id = ?', [sdCh.id]);
    const prepared = await preparePayloadForChannelAdapter(db, mediaStore, { id: videoEnq.job.id, channelId: sdCh.id, payload: videoEnq.job.payload }, chRows.rows[0].protocol);
    assert.ok(Array.isArray(prepared.referenceAudioUrls) && prepared.referenceAudioUrls.length === 1, 'reference voice auto-resolved from shot-bound character');
    assert.ok(String(prepared.referenceAudioUrls[0]).startsWith('data:audio/wav;base64,') || String(prepared.referenceAudioUrls[0]).startsWith('data:audio/'));
    assert.equal(prepared.generateAudio, true);

    // Adapter must include reference_audio + reference_images (and no conflicting image when referenceAudio present)
    let capturedBody = null;
    const grokAd = createGrokVideoAdapter({
      database: db, secretBox,
      fetchImpl: async (url, init) => { capturedBody = JSON.parse(String(init.body)); return new Response(JSON.stringify({ request_id: 'mtask_fake' }), { status: 200, headers: { 'content-type': 'application/json' } }); },
    });
    const sub = await grokAd.submit({ id: videoEnq.job.id, kind: 'skill.node', channelId: sdCh.id, attemptNo: 1, payload: prepared });
    assert.equal(sub.kind, 'accepted');
    assert.ok(typeof capturedBody.reference_audio === 'string' && capturedBody.reference_audio.startsWith('data:audio/'), 'adapter sends reference_audio data URI');
    assert.equal(capturedBody.generate_audio, true);

    // 5) Grok model rejects reference voice explicitly instead of silently dropping it
    const grokEnq = await enqueueJob(db, {
      projectId, channelId: sdCh.id, kind: 'skill.node', idempotencyKey: 'voice-grok-unsupported',
      payload: { operation: 'video.generate', model: 'grok-imagine-video-1.5', prompt: 'x', shotId: shot.id },
    });
    await assert.rejects(
      preparePayloadForChannelAdapter(db, mediaStore, { id: grokEnq.job.id, channelId: sdCh.id, payload: grokEnq.job.payload }, 'xai_video'),
      (e) => e?.details?.code === 'VOICE_REFERENCE_UNSUPPORTED',
    );

    // 6) Revoked licence blocks voice reference transfer
    await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + characterId + '/revisions/' + newRev.id + '/license', payload: { scope: 'external_allowed', status: 'revoked', reason: '测试撤销音色授权' } });
    const revEnq = await enqueueJob(db, {
      projectId, channelId: sdCh.id, kind: 'skill.node', idempotencyKey: 'voice-revoked-1',
      payload: { operation: 'video.generate', model: 'seedance-2.5', prompt: 'x', shotId: shot.id },
    });
    await assert.rejects(
      preparePayloadForChannelAdapter(db, mediaStore, { id: revEnq.job.id, channelId: sdCh.id, payload: revEnq.job.payload }, 'xai_video'),
      (e) => e?.details?.code === 'ASSET_LICENSE_REVOKED',
    );

    // 6b) H3 model with local audio sample fails locally with H3_VOICE_ASSET_ID_REQUIRED (no vendor call)
    await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + characterId + '/revisions/' + newRev.id + '/license', payload: { scope: 'external_allowed', status: 'active', reason: '恢复可外发' } });
    const h3Enq = await enqueueJob(db, {
      projectId, channelId: sdCh.id, kind: 'skill.node', idempotencyKey: 'h3-local-audio-reject',
      payload: { operation: 'video.generate', model: 'h3-native-fast-768p', prompt: 'x', shotId: shot.id },
    });
    await assert.rejects(
      preparePayloadForChannelAdapter(db, mediaStore, { id: h3Enq.job.id, channelId: sdCh.id, payload: h3Enq.job.payload }, 'xai_video'),
      (e) => e?.details?.code === 'H3_VOICE_ASSET_ID_REQUIRED',
    );

    // 6c) Binding an upstream voice asset ID lets H3 pass the id directly as reference_audio
    const bindUp = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + characterId + '/voice', payload: { voiceMediaObjectId: null, upstreamVoiceAssetId: 'h3-voice-asset-abc123' } });
    assert.equal(bindUp.statusCode, 201, bindUp.body);
    const upRevId = bindUp.json().revisionId;
    await db.query('UPDATE shot_binding SET asset_revision_id = ? WHERE id = ?', [upRevId, 'sb-voice-1']);
    const h3Enq2 = await enqueueJob(db, {
      projectId, channelId: sdCh.id, kind: 'skill.node', idempotencyKey: 'h3-upstream-id-ok',
      payload: { operation: 'video.generate', model: 'h3-native-fast-768p', prompt: 'x', shotId: shot.id },
    });
    const prepH3 = await preparePayloadForChannelAdapter(db, mediaStore, { id: h3Enq2.job.id, channelId: sdCh.id, payload: h3Enq2.job.payload }, 'xai_video');
    assert.deepEqual(prepH3.referenceAudioUrls, ['h3-voice-asset-abc123']);

    await db.query('UPDATE shot_binding SET asset_revision_id = ? WHERE id = ?', [newRev.id, 'sb-voice-1']);
    // 7) internal_only licence blocks external channel transfer, allows internal channel
    await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/' + characterId + '/revisions/' + newRev.id + '/license', payload: { scope: 'internal_only', status: 'active', reason: '仅限内部音色' } });
    await assert.rejects(
      preparePayloadForChannelAdapter(db, mediaStore, { id: revEnq.job.id, channelId: sdCh.id, payload: revEnq.job.payload }, 'xai_video'),
      (e) => e?.details?.code === 'ASSET_LICENSE_EXTERNAL_BLOCKED',
    );
  } finally {
    await cleanup();
  }
});
