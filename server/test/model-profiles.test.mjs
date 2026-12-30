import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp } from './helpers.mjs';
import { detectModelProfile, resolveModelProfile } from '../dist/domain/model-profiles.js';
import { enqueueJob } from '../dist/domain/jobs.js';
import { preparePayloadForChannelAdapter } from '../dist/domain/media-transfer.js';

test('model profile smart detection: known families, custom aliases and manual override precedence', () => {
  const seedance = detectModelProfile('seedance-2.5');
  assert.equal(seedance.family, 'video');
  assert.equal(seedance.nativeAudio, true);
  assert.equal(seedance.voiceReferenceMode, 'audio_file');
  assert.equal(seedance.suggestedProtocol, 'xai_video');

  const h3 = detectModelProfile('h3-native-fast-768p');
  assert.equal(h3.family, 'video');
  assert.equal(h3.nativeAudio, true);
  assert.equal(h3.voiceReferenceMode, 'asset_id');

  const grok = detectModelProfile('grok-imagine-video-1.5');
  assert.equal(grok.family, 'video');
  assert.equal(grok.nativeAudio, true);
  assert.equal(grok.voiceReferenceMode, 'none');

  const gptImg = detectModelProfile('gpt-image-2.6-flare');
  assert.equal(gptImg.family, 'image');
  assert.equal(gptImg.suggestedProtocol, 'openai_compatible');

  const grokImg = detectModelProfile('grok-imagine-image-2.0');
  assert.equal(grokImg.family, 'image');

  const unknown = detectModelProfile('wan3-t');
  assert.ok(unknown.family === 'video' || unknown.family === 'unknown');

  const alias = detectModelProfile('totally-custom-alias-x99', { operation: 'video.generate' });
  assert.equal(alias.family, 'video', 'operation hint falls back to video');
  assert.equal(alias.voiceReferenceMode, 'unknown');

  // Precedence: channel override -> capability override -> payload override
  const p1 = resolveModelProfile({
    modelId: 'my-strange-model', channelProtocol: 'xai_video',
    channelDataPolicy: { modelProfiles: { 'my-strange-model': 'video_audio_file_voice' } },
  });
  assert.equal(p1.voiceReferenceMode, 'audio_file');
  assert.equal(p1.source, 'manual_channel');

  const p2 = resolveModelProfile({
    modelId: 'my-strange-model', channelProtocol: 'xai_video',
    channelDataPolicy: { modelProfiles: { 'my-strange-model': 'video_audio_file_voice' } },
    capabilityLimits: { modelProfile: 'video_audio_asset_voice' },
  });
  assert.equal(p2.voiceReferenceMode, 'asset_id');
  assert.equal(p2.source, 'manual_capability');

  const p3 = resolveModelProfile({
    modelId: 'my-strange-model', channelProtocol: 'xai_video',
    capabilityLimits: { modelProfile: 'video_audio_asset_voice' },
    payloadProfile: { family: 'image', voiceReferenceMode: 'none' },
  });
  assert.equal(p3.family, 'image');
  assert.equal(p3.source, 'manual_payload');
});

test('model profile HTTP admin endpoints and payload-driven voice gating with custom model names', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, cleanup } = ctx;
  const actor = { userId: (await db.query('SELECT id FROM app_user LIMIT 1')).rows[0].id, username: 'admin', instanceRole: 'admin' };
  try {
    const opts = await inject({ method: 'GET', url: '/v1/admin/model-profiles/options' });
    assert.equal(opts.statusCode, 200);
    assert.ok(opts.json().options.length >= 6);

    const chRes = await inject({
      method: 'POST', url: '/v1/admin/channels',
      payload: { name: 'custom-relay', protocol: 'xai_video', baseUrl: 'https://custom-relay.example.com', region: 'us', zone: 'external', concurrencyLimit: 2, rateLimitPerMinute: 20, apiKey: 'sk-custom' },
    });
    assert.equal(chRes.statusCode, 201);
    const ch = chRes.json();

    // 1) Detect unknown model via API
    const d1 = await inject({ method: 'POST', url: '/v1/admin/model-profiles/detect', payload: { modelId: 'custom-alias-abc', channelId: ch.id } });
    assert.equal(d1.statusCode, 200);
    assert.equal(d1.json().profile.source, 'auto_detected');

    // 2) Manually set model type on channel via HTTP PUT
    const putRes = await inject({
      method: 'PUT', url: '/v1/admin/channels/' + ch.id + '/model-profiles/custom-alias-abc',
      payload: { modelKind: 'video_audio_file_voice' },
    });
    assert.equal(putRes.statusCode, 200, putRes.body);
    assert.equal(putRes.json().profile.voiceReferenceMode, 'audio_file');
    assert.equal(putRes.json().profile.source, 'manual_channel');

    // 3) Verify preparePayloadForChannelAdapter respects manual channel profile for unknown model + voice sample
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '模型画像项目', template: 'brand_film' } })).json().id;
    const asset = (await inject({ method: 'POST', url: '/v1/projects/' + pid + '/assets', payload: { kind: 'character', name: '角色A' } })).json();
    const wavBytes = Buffer.concat([Buffer.from('RIFF0000WAVEfmt ', 'utf8'), Buffer.alloc(200, 1)]);
    const { createHash } = await import('node:crypto');
    const sum = createHash('sha256').update(wavBytes).digest('hex');
    await mediaStore.put('voice/a.wav', new Uint8Array(wavBytes));
    await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['pf-voice-a', pid, 'a.wav', 'original', 'audio/wav', 'voice/a.wav', wavBytes.byteLength, sum, new Date().toISOString()]);
    await db.query('INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, duration_ms, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['mo-voice-a', pid, 'pf-voice-a', 'original', 'audio', 'audio/wav', wavBytes.byteLength, sum, 4000, actor.userId, new Date().toISOString()]);

    await inject({ method: 'POST', url: '/v1/projects/' + pid + '/assets/' + asset.id + '/voice', payload: { voiceMediaObjectId: 'mo-voice-a' } });
    const enq = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'video.generate', idempotencyKey: 'profile-job-1',
      payload: { operation: 'video.generate', model: 'custom-alias-abc', prompt: '说话', characterAssetIds: [asset.id] },
    });
    const prepared = await preparePayloadForChannelAdapter(db, mediaStore, { id: enq.job.id, channelId: ch.id, payload: enq.job.payload }, 'xai_video');
    assert.equal(prepared.referenceAudioUrls.length, 1);
    assert.ok(String(prepared.referenceAudioUrls[0]).startsWith('data:audio/wav;base64,'));

    // 4) Single-job payload override to 'video_audio_asset_voice' -> requires asset ID
    await assert.rejects(
      preparePayloadForChannelAdapter(db, mediaStore, { id: enq.job.id, channelId: ch.id, payload: { ...enq.job.payload, modelKind: 'video_audio_asset_voice' } }, 'xai_video'),
      (e) => e?.details?.code === 'H3_VOICE_ASSET_ID_REQUIRED',
    );

    // 5) Reset channel model type -> back to auto_detected
    const reset = await inject({ method: 'PUT', url: '/v1/admin/channels/' + ch.id + '/model-profiles/custom-alias-abc', payload: { reset: true } });
    assert.equal(reset.statusCode, 200);
    assert.equal(reset.json().profile.source, 'auto_detected');
  } finally {
    await cleanup();
  }
});
