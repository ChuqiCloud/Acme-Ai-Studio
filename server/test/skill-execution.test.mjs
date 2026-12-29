import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp } from './helpers.mjs';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';
import { unitCountFor } from '../dist/domain/batch-run.js';

/**
 * P3-11 skill execution: the six built-in skills expand into per-unit jobs (character = 4,
 * scene = 2, one job per shot board/motion), local skills run without a vendor, image/video
 * jobs reach the mock vendor, every artifact registers lineage with its frozen inputs, a video
 * route receives only the prompt and this shot's first frame, and candidates can be adopted as
 * new immutable asset revisions. Presets are immutable revisions too.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp: s, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await s();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'skowner', { password: 'skowner-pass-12345' });
  const ownerAuth = await loginViaApi(app, 'skowner', 'skowner-pass-12345');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '技能执行', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  return { ...ctx, projectId, ownerAuth };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-skill-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion: '1', operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':1:' + operation, channelId: ch.id, region: opts.region ?? 'us' } })).statusCode, 201);
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items },
  })).statusCode, 201);
  return { channelId: ch.id };
}

async function seed(ctx) {
  const { db, projectId } = ctx;
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s1', projectId, 'e1', 'sc1', 1, '镜头1', '', 'wide', 'static', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-s1', projectId, 's1', 'character', 'ar1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-s1', projectId, 's1', 'scene', 'sr1', null, now]);
}

test('P3-11 unitCountFor expands image skills into per-view jobs and keeps video as one timed job', () => {
  assert.equal(unitCountFor('image.reference', 4), 4);
  assert.equal(unitCountFor('image.reference', 2), 2);
  assert.equal(unitCountFor('image.generate', 1), 1);
  assert.equal(unitCountFor('image.generate', 500), 64);
  assert.equal(unitCountFor('image.reference', 0), 1);
  assert.equal(unitCountFor('video.firstFrame', 5), 1);
  assert.equal(unitCountFor('derive.local', 10), 1);
  assert.equal(unitCountFor('analyze.local', 3), 1);
});

test('P3-11 full chain: six built-in skills run end to end with lineage, first frame and candidates', async () => {
  const ctx = await setup();
  const { app, db, inject, cleanup, projectId, ownerAuth, mediaStore, secretBox } = ctx;
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.app.server.address();
  const baseUrl = 'http://127.0.0.1:' + String(address.port);
  mock.core.publicBaseUrl = baseUrl;
  mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
  try {
    await seed(ctx);
    const image = await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
    const local = await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    const video = await priceRoute(inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
    for (const id of [image.channelId, local.channelId, video.channelId]) {
      await db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [baseUrl, id]);
    }
    const auth = { authorization: 'Bearer ' + ownerAuth.token };
    const quoteRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { packageIds: CHAIN, ttlMinutes: 30 } });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm', headers: { ...auth, 'idempotency-key': 'p311-' + quote.id }, payload: {} })).statusCode, 201);
    const batchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: auth, payload: {} });
    assert.equal(batchRes.statusCode, 201, batchRes.body);
    const batch = batchRes.json();
    // Two roots (breakdown, style) are immediately submitting; character/scene wait for both.
    const unitJobs = await db.query('SELECT COUNT(*) AS n FROM batch_node_job WHERE batch_id = ?', [batch.batchId]);
    assert.equal(Number(unitJobs.rows[0].n), 2, 'only the two root nodes have jobs at dispatch');

    const loop = createWorkerLoop({
      database: db, mediaStore, secretBox,
      config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 10_000 },
    });
    for (let i = 0; i < 20; i += 1) {
      const cycle = await loop.runOnce();
      if (cycle.processed === 0) break;
    }
    await loop.stop();

    const final = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batch.batchId, headers: auth })).json();
    assert.equal(final.status, 'completed', JSON.stringify(final.counts) + ' ' + JSON.stringify(final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode, n.blockedReason])));
    assert.equal(final.produced, 6);
    const jobs = await db.query('SELECT id, kind, state, payload FROM job WHERE project_id = ?', [projectId]);
    assert.equal(jobs.rows.length, 10, 'breakdown 1 + style 1 + character 4 + scene 2 + board 1 + motion 1');
    const units = await db.query('SELECT state, unit_index, result_ref, result_checksum FROM batch_node_job WHERE batch_id = ? AND state = ?', [batch.batchId, 'succeeded']);
    assert.equal(units.rows.length, 10);

    // Artifacts: every unit registered one immutable file, media object and lineage row.
    const lineage = await db.query('SELECT * FROM artifact_lineage WHERE batch_id = ? ORDER BY node_key, unit_index', [batch.batchId]);
    assert.equal(lineage.rows.length, 10);
    const bySlot = new Map();
    for (const row of lineage.rows) {
      const list = bySlot.get(row.output_slot) ?? [];
      list.push(row);
      bySlot.set(row.output_slot, list);
      assert.ok(row.file_id && row.media_object_id, 'artifact has a stored file and media object: ' + row.output_slot);
      assert.equal(String(row.checksum).length, 64);
      const stored = await mediaStore.get('jobs/' + row.job_id + '/' + row.checksum + '.bin');
      assert.ok(stored !== null && stored.byteLength > 0, 'the bytes are in private storage');
    }
    assert.equal(bySlot.get('characterSheet').length, 4);
    assert.equal(bySlot.get('sceneRefs').length, 2);
    assert.equal(bySlot.get('boardFrame').length, 1);
    assert.equal(bySlot.get('videoTake').length, 1);
    assert.equal(bySlot.get('shotNotes').length, 1);
    assert.equal(bySlot.get('styleGuide').length, 1);
    const files = await db.query('SELECT name, content_type FROM project_file WHERE project_id = ? ORDER BY name', [projectId]);
    assert.ok(files.rows.some((f) => f.name === 'characterSheet-0.png'));
    assert.ok(files.rows.some((f) => f.name === 'characterSheet-3.png'));
    assert.ok(files.rows.some((f) => f.name === 'videoTake-0.mp4'));
    assert.ok(files.rows.some((f) => f.name === 'shotNotes-0.md'));
    // Lineage records the frozen input versions it was built from, including upstream results.
    const boardRow = bySlot.get('boardFrame')[0];
    const boardInputs = typeof boardRow.inputs === 'string' ? JSON.parse(boardRow.inputs) : boardRow.inputs;
    const stylInput = boardInputs.find((i) => i.slot === 'styleGuide');
    assert.ok(stylInput, 'board lineage includes the styleGuide input');
    assert.equal(stylInput.source, 'skill');
    assert.equal(stylInput.resolvedChecksum, bySlot.get('styleGuide')[0].checksum);
    assert.equal(stylInput.sourceSkillVersion, '1.0.0');

    // First frame: the motion job payload carries the board artifact; the vendor sees only the prompt and that frame.
    const boardRef = 'private://jobs/' + boardRow.job_id + '/' + boardRow.checksum + '.bin';
    const videoJob = jobs.rows.find((j) => JSON.parse(j.payload).operation === 'video.firstFrame');
    const videoPayload = JSON.parse(videoJob.payload);
    assert.equal(videoPayload.firstFrameRef, boardRef);
    assert.equal(videoPayload.firstFrameChecksum, boardRow.checksum);
    assert.equal(videoPayload.firstFrameArtifactId, boardRow.id);
    assert.equal(videoPayload.durationSeconds, 5);
    const motionSubmitted = mock.core.jobsSnapshot().filter((j) => j.request.durationSeconds === 5);
    assert.equal(motionSubmitted.length, 1, 'the video route was called once');
    const sent = motionSubmitted[0].request;
    assert.equal(sent.firstFrameUrl, boardRef, 'the video route received the board artifact as its first frame');
    // The video route receives the resolved prompt built from frozen facts (skill directive,
    // shot, scene and bound asset revisions), never the old skill:slot:index placeholder.
    assert.equal(videoPayload.prompt, sent.prompt, 'the queued job carries the same resolved prompt the vendor received');
    assert.match(sent.prompt, /^镜头试拍（builtin\.motion · videoTake · 5 秒）/);
    assert.match(sent.prompt, /镜 1「镜头1」，景别 全景，运镜 固定，时长 5 秒/);
    assert.match(sent.prompt, /- 场景：南岬 · 南岬灯塔 · 夜/);
    assert.match(sent.prompt, /- 角色：阿遥（橙色风衣）/);
    assert.match(sent.prompt, /- 场景：南岬灯塔（夜）/);
    assert.equal(sent.prompt.includes('builtin.motion:videoTake:0'), false);
    assert.equal(sent.model, 'm-videofirstrame', 'the vendor receives the priced quote item model, not mock-video');
    assert.equal(sent.references, undefined, 'no extra reference images were sent to the video route');
    assert.equal(sent.operation, undefined, 'no skill instructions were sent to the video route');
    const videoRow = bySlot.get('videoTake')[0];
    const videoInputs = typeof videoRow.inputs === 'string' ? JSON.parse(videoRow.inputs) : videoRow.inputs;
    const frameInput = videoInputs.find((i) => i.slot === 'boardFrame');
    assert.equal(frameInput.source, 'skill');
    assert.equal(frameInput.resolvedRef, boardRef);
    assert.equal(frameInput.resolvedChecksum, boardRow.checksum);

    // Local skills ran without vendor calls: mock vendor only saw image + video submissions (4+2+1 image, 1 video).
    const submits = mock.core.log().filter((entry) => entry.op === 'submit');
    assert.equal(submits.length, 8, '4 character + 2 scene + 1 board images and 1 motion video reached the vendor');

    // Candidate adoption appends a new immutable revision; the parent asset and existing revisions are untouched.
    const candidates = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-candidates?slot=characterSheet', headers: auth })).json().candidates;
    assert.equal(candidates.length, 4);
    assert.ok(candidates.every((c) => c.isAssetSlot && c.inputs.length > 0 && c.mediaObjectId));
    const adoptRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/asset-candidates/' + candidates[0].id + '/adopt', headers: auth, payload: { assetId: 'a1', role: 'reference' } });
    assert.equal(adoptRes.statusCode, 201, adoptRes.body);
    const adopted = adoptRes.json();
    assert.equal(adopted.revisionNo, 2);
    assert.equal(adopted.mediaObjectId, candidates[0].mediaObjectId);
    const revisions = await db.query('SELECT id, revision_no FROM asset_revision WHERE asset_id = ? ORDER BY revision_no', ['a1']);
    assert.deepEqual(revisions.rows.map((r) => Number(r.revision_no)), [1, 2]);
    const linked = await db.query('SELECT media_object_id, role FROM asset_revision_media WHERE asset_revision_id = ?', [adopted.assetRevisionId]);
    assert.equal(linked.rows[0].media_object_id, candidates[0].mediaObjectId);
    const sceneCandidates = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-candidates?slot=sceneRefs', headers: auth })).json().candidates;
    const mismatch = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/asset-candidates/' + sceneCandidates[0].id + '/adopt', headers: auth, payload: { assetId: 'a1' } });
    assert.equal(mismatch.statusCode, 400, mismatch.body);
    assert.equal(mismatch.json().error.details.code, 'CANDIDATE_KIND_MISMATCH');
    const sceneAdopt = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/asset-candidates/' + sceneCandidates[0].id + '/adopt', headers: auth, payload: { assetId: 'ascene' } });
    assert.equal(sceneAdopt.statusCode, 201, sceneAdopt.body);
    assert.equal(sceneAdopt.json().revisionNo, 2);
    const events = await db.query("SELECT COUNT(*) AS n FROM project_event WHERE project_id = ? AND type = 'asset.candidate_adopted'", [projectId]);
    assert.equal(Number(events.rows[0].n), 2);

    // Lineage readback and impact: the board artifact affects the shot and the downstream motion node.
    const lineageRead = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batch.batchId + '/lineage', headers: auth });
    assert.equal(lineageRead.statusCode, 200, lineageRead.body);
    assert.equal(lineageRead.json().artifacts.length, 10);
    const impactRes = await app.inject({ method: 'GET', url: '/v1/artifacts/' + boardRow.id + '/impact', headers: auth });
    assert.equal(impactRes.statusCode, 200, impactRes.body);
    const impact = impactRes.json();
    assert.ok(impact.downstreamNodeKeys.some((k) => k.includes('motion')));
    assert.equal(impact.affectedShots.length, 1);
    assert.equal(impact.affectedShots[0].shotId, 's1');
    assert.equal(impact.affectedShots[0].inCut, false);
    assert.equal(impact.safeToReplace, true);
    const charImpact = (await app.inject({ method: 'GET', url: '/v1/artifacts/' + candidates[0].id + '/impact', headers: auth })).json();
    assert.equal(charImpact.adoptedAsAssetRevisions.length, 1);
    assert.equal(charImpact.adoptedAsAssetRevisions[0].revisionNo, 2);
    // An outsider cannot read candidates or lineage of this project.
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    await createUserViaApi(inject, 'skout', { password: 'skout-pass-12345' });
    const outside = await loginViaApi(app, 'skout', 'skout-pass-12345');
    const outsideAuth = { authorization: 'Bearer ' + outside.token };
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-candidates', headers: outsideAuth })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batch.batchId + '/lineage', headers: outsideAuth })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/artifacts/' + boardRow.id + '/impact', headers: outsideAuth })).statusCode, 403);
  } finally {
    await mock.app.close();
    await cleanup();
  }
});

test('P3-11 presets: built-in combinations are listed and project presets are immutable revisions with merge on conflict', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth, inject } = ctx;
  try {
    const auth = { authorization: 'Bearer ' + ownerAuth.token };
    const listed = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skills', headers: auth })).json();
    assert.equal(listed.builtinPresets.length, 3);
    assert.deepEqual(listed.builtinPresets.find((p) => p.name === 'full').packageIds, CHAIN);
    assert.deepEqual(listed.builtinPresets.find((p) => p.name === 'art').packageIds, ['builtin.style', 'builtin.character', 'builtin.scene']);
    assert.deepEqual(listed.builtinPresets.find((p) => p.name === 'shoot').packageIds, ['builtin.board', 'builtin.motion']);
    assert.deepEqual(listed.presets, []);

    const saved = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-presets', headers: auth,
      payload: { name: '阿遥设定', basePreset: 'art', params: { maxImages: 4 }, scope: { shotIds: ['s1'] }, stopPoint: 'characterSheet', lockedAssets: ['ar1'] },
    });
    assert.equal(saved.statusCode, 201, saved.body);
    const p1 = saved.json();
    assert.equal(p1.merged, false);
    assert.equal(p1.preset.version, 1);
    assert.deepEqual(p1.preset.packageIds, ['builtin.style', 'builtin.character', 'builtin.scene']);
    assert.equal(p1.preset.basePreset, 'art');
    assert.deepEqual(p1.preset.params, { maxImages: 4 });
    assert.equal(p1.preset.stopPoint, 'characterSheet');
    assert.deepEqual(p1.preset.lockedAssets, ['ar1']);

    // Saving with no baseVersion appends version 2.
    const second = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-presets', headers: auth, payload: { name: '阿遥设定', packageIds: ['builtin.character'] } });
    assert.equal(second.statusCode, 201, second.body);
    assert.equal(second.json().preset.version, 2);
    // A stale baseVersion is refused with the current revision so the client can merge.
    const stale = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-presets', headers: auth, payload: { name: '阿遥设定', baseVersion: 1, packageIds: ['builtin.style'] } });
    assert.equal(stale.statusCode, 200, stale.body);
    assert.equal(stale.json().merged, true);
    assert.equal(stale.json().preset.version, 2);
    assert.deepEqual(stale.json().preset.packageIds, ['builtin.character']);

    const all = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-presets', headers: auth })).json();
    assert.equal(all.presets.length, 2);
    assert.equal(all.presets[0].version, 2, 'newest revision first');
    // Preset revisions are append-only at the database level.
    await assert.rejects(() => db.query("UPDATE skill_preset_revision SET name = 'x' WHERE id = ?", [p1.preset.id]), /append-only/);
    await assert.rejects(() => db.query('DELETE FROM skill_preset_revision WHERE id = ?', [p1.preset.id]), /append-only/);
    // A reviewer cannot save presets.
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    const reviewer = await createUserViaApi(inject, 'skreviewer', { password: 'skreviewer-pass-1' });
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + reviewer.id, payload: { role: 'reviewer' } })).statusCode, 201);
    const rv = await loginViaApi(app, 'skreviewer', 'skreviewer-pass-1');
    const denied = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-presets', headers: { authorization: 'Bearer ' + rv.token }, payload: { basePreset: 'shoot' } });
    assert.equal(denied.statusCode, 403, denied.body);
  } finally {
    await cleanup();
  }
});
