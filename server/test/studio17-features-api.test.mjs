import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { buildApp } from '../dist/app.js';
import { createChannel, createCapability, publishRateVersion } from '../dist/domain/channels.js';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';
import { buildRuleFindings, buildVoiceFindings, compareVoiceProfiles } from '../dist/domain/continuity-qc.js';
import { createEpisode, createScene, createShot, createAsset, createScriptRevision } from '../dist/domain/content.js';
import { createCutRevision } from '../dist/domain/cut-timeline.js';

async function insertMedia(db, projectId, userId, kind, name, ext) {
  const fileId = randomUUID();
  const moId = randomUUID();
  const nowIso = new Date().toISOString();
  const ct = kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'audio/wav';
  const bytes = Buffer.from('fake-local-bytes-' + name);
  const storageKey = 'projects/' + projectId + '/test/' + fileId + '.' + ext;
  await db.query(
    'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [fileId, projectId, name, 'original', ct, storageKey, bytes.length, createHash('sha256').update(bytes).digest('hex'), userId, nowIso],
  );
  await db.query(
    'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [moId, projectId, fileId, 'original', kind, ct, bytes.length, createHash('sha256').update(bytes).digest('hex'), userId, nowIso],
  );
  return { mediaObjectId: moId, fileId };
}

async function makeSuite() {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-s17-media-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 11));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox });
  const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: 'Admin' } });
  const headers = { authorization: 'Bearer ' + boot.json().token };
  const actor = { userId: boot.json().user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: 'Preview17测试片', template: 'comic_drama', aspect: '16:9', budgetLimit: 100000 } })).json();
  const ep = await createEpisode(db, { projectId: proj.id, episodeNo: 1, title: '第一集' });
  const sc = await createScene(db, { projectId: proj.id, episodeId: ep.id, sceneNo: 1, title: '码头夜雾', location: '码头', timeOfDay: '夜' });
  const shots = [];
  for (let i = 0; i < 4; i++) {
    shots.push(await createShot(db, actor, {
      projectId: proj.id, episodeId: ep.id, sceneId: sc.id, shotNo: i + 1, title: '镜头' + (i + 1),
      description: '码头夜景镜头 ' + (i + 1), durationFrames: 100, status: 'planned',
    }));
  }
  const call = (method, url, payload) => app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });
  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { db, app, headers, call, actor, proj, ep, sc, shots, secretBox, mediaStore, cleanup };
}

test('NLE: tracks, partial clip transforms, mix, NL edit preview (no mutation) and apply (new revision + overlay remap)', async () => {
  const s = await makeSuite();
  try {
    const rev1 = await createCutRevision(s.db, s.actor, s.proj.id, {
      fpsNum: 24, fpsDen: 1, note: '初始粗剪',
      clips: s.shots.map((sh, i) => ({ key: 'k' + i, shotId: sh.id, inFrame: 0, outFrame: 100, durationFrames: 100 })),
    });
    const clipId0 = rev1.clips[0].id;
    const aud = await insertMedia(s.db, s.proj.id, s.actor.userId, 'audio', 'bgm.wav', 'wav');
    const vid = await insertMedia(s.db, s.proj.id, s.actor.userId, 'video', 'overlay.mp4', 'mp4');

    const music = await s.call('POST', '/v1/projects/' + s.proj.id + '/nle/items', {
      trackKind: 'music', mediaObjectId: aud.mediaObjectId, label: '环境配乐', startFrame: 0, endFrame: 200, volume: 0.5,
    });
    assert.equal(music.statusCode, 201, music.body);
    const musicId = music.json().item.id;

    const ov = await s.call('POST', '/v1/projects/' + s.proj.id + '/nle/items', {
      trackKind: 'video_overlay', mediaObjectId: vid.mediaObjectId, label: '片头Logo', startFrame: 0, endFrame: 72, widthPct: 0.25,
    });
    assert.equal(ov.statusCode, 201, ov.body);
    const ovId = ov.json().item.id;

    // Audio track rejects image media
    const img = await insertMedia(s.db, s.proj.id, s.actor.userId, 'image', 'pic.png', 'png');
    const badAudio = await s.call('POST', '/v1/projects/' + s.proj.id + '/nle/items', { trackKind: 'music', mediaObjectId: img.mediaObjectId });
    assert.equal(badAudio.statusCode, 400);

    // Partial clip transform preserves prior fields
    const tf1 = await s.call('PUT', '/v1/projects/' + s.proj.id + '/nle/clips/' + clipId0 + '/transform', { volume: 0.6, muted: true });
    assert.equal(tf1.statusCode, 200, tf1.body);
    const tf2 = await s.call('PUT', '/v1/projects/' + s.proj.id + '/nle/clips/' + clipId0 + '/transform', { fadeInFrames: 12 });
    assert.equal(tf2.json().transform.volume, 0.6);
    assert.equal(tf2.json().transform.muted, true);
    assert.equal(tf2.json().transform.fadeInFrames, 12);

    const mixRes = await s.call('PUT', '/v1/projects/' + s.proj.id + '/nle/mix', { normalizeDialogue: true, musicVolume: 0.5, transitionKind: 'fade' });
    assert.equal(mixRes.statusCode, 200, mixRes.body);

    // Patch & delete item
    const patched = await s.call('PATCH', '/v1/projects/' + s.proj.id + '/nle/items/' + musicId, { volume: 0.25, muted: true });
    assert.equal(patched.json().item.volume, 0.25);
    assert.equal(patched.json().item.muted, true);

    // Preview NL edit: "删除前面1秒，删除第3段，统一对白音量" at 24fps -> removes 24f from clip 1 (76f left) + drops 1x100f -> 276f
    const prev = await s.call('POST', '/v1/projects/' + s.proj.id + '/nle/nl-edit', { instruction: '删除前面1秒，删除第3段，对白音量统一', apply: false });
    assert.equal(prev.statusCode, 200, prev.body);
    assert.equal(prev.json().supported, true);
    assert.equal(prev.json().baseRevisionNo, 1);
    assert.equal(prev.json().newTotalFrames, 276, JSON.stringify(prev.json().clipChanges));
    assert.equal(prev.json().mixPatch.normalizeDialogue, true);
    const stillRev = (await s.call('GET', '/v1/projects/' + s.proj.id + '/nle')).json();
    assert.equal(stillRev.revisionId, rev1.id, 'preview never creates a revision');
    assert.equal(stillRev.items.length, 2);

    // Apply NL edit -> new revision R2, old R1 untouched
    const applied = await s.call('POST', '/v1/projects/' + s.proj.id + '/nle/nl-edit', { instruction: '删除前面1秒，删除第3段，对白音量统一', apply: true });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.ok(applied.json().newRevisionId && applied.json().newRevisionId !== rev1.id);
    assert.equal(applied.json().newRevisionNo, 2);

    const oldTl = (await s.call('GET', '/v1/projects/' + s.proj.id + '/nle?revisionId=' + rev1.id)).json();
    assert.equal(oldTl.items.length, 2, 'old revision keeps its own side-table items');
    assert.equal(oldTl.clips.length, 4);

    const newTl = (await s.call('GET', '/v1/projects/' + s.proj.id + '/nle')).json();
    assert.equal(newTl.revisionId, applied.json().newRevisionId);
    assert.equal(newTl.clips.length, 3);
    assert.equal(newTl.mix.normalizeDialogue, true);
    assert.ok(newTl.items.some((it) => it.id === ovId || it.mediaObjectId === vid.mediaObjectId), 'overlay on kept range is remapped onto new revision');

    const del = await s.call('DELETE', '/v1/projects/' + s.proj.id + '/nle/items/' + musicId);
    assert.equal(del.statusCode, 200);
  } finally {
    await s.cleanup();
  }
});

test('Model compare: 2-4 routes, batch confirmation card (0 spend before approve), cancel path and slot rate/adopt guard', async () => {
  const s = await makeSuite();
  try {
    const chA = await createChannel(s.db, s.actor, s.secretBox, { name: 'Mock绘图A', protocol: 'mock_vendor', baseUrl: 'https://mock-a.local', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60 });
    const chB = await createChannel(s.db, s.actor, s.secretBox, { name: 'Mock绘图B', protocol: 'mock_vendor', baseUrl: 'https://mock-b.local', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60 });
    for (const [ch, mid] of [[chA, 'mock-img-a'], [chB, 'mock-img-b']]) {
      await createCapability(s.db, s.actor, ch.id, { modelId: mid, modelVersion: 'v1', operation: 'image.generate', region: 'cn', status: 'enabled', documentationUrl: 'https://docs.local/' + mid, lastVerifiedAt: new Date().toISOString(), passedTests: ['image.generate'], limits: {} });
      await s.db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES (?, ?, ?, ?, ?, ?)', [randomUUID(), mid + ':v1:image.generate', ch.id, 'cn', 'external', s.actor.userId]);
      await publishRateVersion(s.db, s.actor, ch.id, { version: 'r1-' + mid, currency: 'CNY', items: [{ operation: 'image.generate', unit: 'image', variant: 'default', unitAmount: 15, minimumCharge: 15 }] });
    }

    const routesRes = await s.call('GET', '/v1/projects/' + s.proj.id + '/compare-routes?kind=image');
    assert.equal(routesRes.statusCode, 200, routesRes.body);
    const routes = routesRes.json().routes.filter((r) => r.modelId.startsWith('mock-img-'));
    assert.equal(routes.length, 2);

    const oneModel = await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares', { kind: 'image', prompt: '灯塔夜景', models: [{ channelId: chA.id, modelId: 'mock-img-a' }] });
    assert.equal(oneModel.statusCode, 400);
    assert.equal(oneModel.json().error.details.code, 'COMPARE_MODEL_COUNT');

    const beforeLedger = (await s.db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [s.proj.id])).rows[0].n;
    const prep = await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares', {
      kind: 'image', prompt: '雾港灯塔夜景', ratio: '16:9', shotId: s.shots[0].id,
      models: [{ channelId: chA.id, modelId: 'mock-img-a' }, { channelId: chB.id, modelId: 'mock-img-b' }],
    });
    assert.equal(prep.statusCode, 201, prep.body);
    const sess = prep.json().session;
    assert.equal(sess.status, 'quoted');
    assert.equal(sess.slots.length, 2);
    assert.ok(sess.conversationId);
    assert.ok(sess.slots.every((sl) => sl.operation === 'image.generate'), 'slots use image.generate when no references');

    const afterPrepLedger = (await s.db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [s.proj.id])).rows[0].n;
    assert.equal(Number(afterPrepLedger), Number(beforeLedger), '0 ledger spend before confirmation');

    const cancel = await s.call('POST', '/v1/conversations/' + sess.conversationId + '/actions/' + prep.json().actionRequest.id + '/decision', { decision: 'cancel' });
    assert.equal(cancel.statusCode, 200, cancel.body);
    const afterCancel = (await s.call('GET', '/v1/projects/' + s.proj.id + '/model-compares/' + sess.id)).json();
    assert.equal(afterCancel.status, 'cancelled');
    const genCount = Number((await s.db.query('SELECT COUNT(*) AS n FROM image_generation WHERE project_id = ?', [s.proj.id])).rows[0].n);
    assert.equal(genCount, 0, 'cancelled compare batch never submits any generation');

    const slotId = afterCancel.slots[0].id;
    const rated = await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares/' + sess.id + '/slots/' + slotId + '/rate', { rating: 4, note: '构图不错' });
    assert.equal(rated.statusCode, 200, rated.body);
    assert.equal(rated.json().slots[0].rating, 4);

    const adoptPending = await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares/' + sess.id + '/slots/' + slotId + '/adopt', {});
    assert.equal(adoptPending.statusCode, 400);
  } finally {
    await s.cleanup();
  }
});

test('Model compare full execution against LOCAL mock_vendor: approve once -> parallel routes -> worker renders -> ready -> adopt to shot', async (t) => {
  const s = await makeSuite();
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = 'http://127.0.0.1:' + String(mock.app.server.address().port);
  mock.core.publicBaseUrl = baseUrl;
  mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 0, resultTtlMs: 60_000 });
  try {
    const channels = [];
    for (const [name, mid, price] of [['Mock甲', 'mock-alpha', 11], ['Mock乙', 'mock-beta', 22]]) {
      const ch = await createChannel(s.db, s.actor, s.secretBox, { name, protocol: 'mock_vendor', baseUrl: 'https://mock-upstream.local', region: 'us', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-local-mock-123456' });
      await s.db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [baseUrl, ch.id]);
      await createCapability(s.db, s.actor, ch.id, { modelId: mid, modelVersion: 'v1', operation: 'image.generate', region: 'us', status: 'enabled', documentationUrl: 'https://docs.local/' + mid, lastVerifiedAt: new Date().toISOString(), passedTests: ['text_to_image'], limits: {} });
      const rcRes = await s.call('POST', '/v1/admin/route-classifications', { routeId: mid + ':v1:image.generate', channelId: ch.id, region: 'us' });
      assert.equal(rcRes.statusCode, 201, 'route classification: ' + rcRes.body);
      await publishRateVersion(s.db, s.actor, ch.id, { version: 'rv-' + mid, currency: 'CNY', items: [{ operation: 'image.generate', unit: 'image', variant: 'default', unitAmount: price, minimumCharge: price }] });
      channels.push({ channelId: ch.id, modelId: mid });
    }

    const prep = await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares', {
      kind: 'image', prompt: '雾港夜航灯塔首帧', ratio: '16:9', shotId: s.shots[0].id, models: channels,
    });
    assert.equal(prep.statusCode, 201, prep.body);
    const sessId = prep.json().session.id;
    const convId = prep.json().session.conversationId;
    const actionId = prep.json().actionRequest.id;

    // Approve once -> dispatches BOTH slots to their own exact channelId
    const dec = await s.call('POST', '/v1/conversations/' + convId + '/actions/' + actionId + '/decision', { decision: 'approve' });
    assert.equal(dec.statusCode, 200, dec.body);

    let cur = (await s.call('GET', '/v1/projects/' + s.proj.id + '/model-compares/' + sessId)).json();
    assert.ok(cur.slots.every((sl) => sl.status === 'submitted' || sl.status === 'ready'), 'both slots submitted in parallel: ' + JSON.stringify(cur.slots.map((x) => [x.status, x.errorMessage])));
    assert.ok(cur.slots[0].generationId && cur.slots[1].generationId && cur.slots[0].generationId !== cur.slots[1].generationId);
    // Verify channel matching: slot 1 went to channel A, slot 2 went to channel B
    const gA = (await s.db.query('SELECT channel_id, model_id FROM image_generation WHERE id = ?', [cur.slots[0].generationId])).rows[0];
    const gB = (await s.db.query('SELECT channel_id, model_id FROM image_generation WHERE id = ?', [cur.slots[1].generationId])).rows[0];
    assert.equal(gA.channel_id, channels[0].channelId);
    assert.equal(gB.channel_id, channels[1].channelId);

    // Run local worker loop to process all image jobs against the local mock vendor
    const loop = createWorkerLoop({ database: s.db, mediaStore: s.mediaStore, secretBox: s.secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 5000, tickMs: 0, maxTicksPerCycle: 60, leaseMs: 10_000 } });
    for (let i = 0; i < 20; i += 1) {
      const cyc = await loop.runOnce();
      cur = (await s.call('GET', '/v1/projects/' + s.proj.id + '/model-compares/' + sessId)).json();
      if (cur.status === 'completed' || cur.status === 'partial' || cur.status === 'failed') break;
      if (cyc.processed === 0) await new Promise((r) => setTimeout(r, 50));
    }
    await loop.stop();
    cur = (await s.call('GET', '/v1/projects/' + s.proj.id + '/model-compares/' + sessId)).json();
    assert.equal(cur.status, 'completed', 'session completed: ' + JSON.stringify(cur.slots.map((x) => [x.status, x.errorMessage])));
    assert.ok(cur.slots.every((sl) => sl.status === 'ready' && sl.candidateId && sl.fileId), 'all slots ready with candidateId & fileId');

    // Rate + adopt slot 2 -> writes shot_adoption on target shot
    await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares/' + sessId + '/slots/' + cur.slots[1].id + '/rate', { rating: 5 });
    const adoptedRes = await s.call('POST', '/v1/projects/' + s.proj.id + '/model-compares/' + sessId + '/slots/' + cur.slots[1].id + '/adopt', {});
    assert.equal(adoptedRes.statusCode, 200, adoptedRes.body);
    const afterAdopt = adoptedRes.json();
    assert.equal(afterAdopt.slots.find((x) => x.id === cur.slots[1].id).adopted, true);
    assert.equal(afterAdopt.slots.find((x) => x.id === cur.slots[0].id).adopted, false, 'only one slot marked adopted');
    const adoptRow = (await s.db.query('SELECT candidate_id FROM shot_adoption WHERE shot_id = ? ORDER BY sequence DESC LIMIT 1', [s.shots[0].id])).rows[0];
    assert.equal(adoptRow?.candidate_id, cur.slots[1].candidateId, 'winning candidate adopted onto target shot');
  } finally {
    await mock.app.close().catch(() => undefined);
    await s.cleanup();
  }
});

test('Skill Studio: 12 categories, core visual-asset-prep skill, toggle settings, DAG blueprint CRUD & preflight', async () => {
  const s = await makeSuite();
  try {
    const st = await s.call('GET', '/v1/projects/' + s.proj.id + '/skill-studio');
    assert.equal(st.statusCode, 200, st.body);
    const data = st.json();
    assert.equal(data.categories.length, 12, '12 categories');
    assert.ok(data.coreSkill && data.coreSkill.title, 'core visual asset prep skill present');
    assert.ok(Array.isArray(data.items) && data.items.length >= 6, 'builtin skills listed in studio');
    const firstPkg = data.items[0].packageId;

    const off = await s.call('PUT', '/v1/projects/' + s.proj.id + '/skill-studio/settings', { packageId: firstPkg, enabled: false });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json().items.find((x) => x.packageId === firstPkg).enabled, false);

    // Unknown package rejected cleanly
    const badToggle = await s.call('PUT', '/v1/projects/' + s.proj.id + '/skill-studio/settings', { packageId: 'nonexistent.pkg', enabled: true });
    assert.equal(badToggle.statusCode, 404);

    // Blueprint CRUD
    const bp = await s.call('POST', '/v1/projects/' + s.proj.id + '/skill-studio/blueprints', {
      name: '标准出片流水线', category: 'storyboard',
      graph: {
        nodes: [{ id: 'n1', packageId: data.items[0].packageId, label: '节点1' }, { id: 'n2', packageId: data.items[1].packageId, label: '节点2' }],
        edges: [{ from: 'n1', to: 'n2' }],
      },
    });
    assert.equal(bp.statusCode, 201, bp.body);
    const bpId = bp.json().blueprint.id;

    // Reject dangling edge
    const badBp = await s.call('POST', '/v1/projects/' + s.proj.id + '/skill-studio/blueprints', {
      name: '坏图', graph: { nodes: [{ id: 'n1', packageId: data.items[0].packageId }], edges: [{ from: 'n1', to: 'missing' }] },
    });
    assert.equal(badBp.statusCode, 400);

    // Preflight: empty selection -> ready false, EMPTY_SELECTION, never charges
    const pEmpty = await s.call('POST', '/v1/projects/' + s.proj.id + '/skill-studio/preflight', { packageIds: [] });
    assert.equal(pEmpty.statusCode, 200);
    assert.equal(pEmpty.json().ready, false);
    assert.equal(pEmpty.json().issues[0].code, 'EMPTY_SELECTION');

    // Preflight blueprint: returns structured result (ready or informative issues, never throws)
    const pBp = await s.call('POST', '/v1/projects/' + s.proj.id + '/skill-studio/preflight', { blueprintId: bpId, packageIds: [] });
    assert.equal(pBp.statusCode, 200, pBp.body);
    assert.equal(typeof pBp.json().ready, 'boolean');
    assert.ok(Array.isArray(pBp.json().issues));

    const del = await s.call('DELETE', '/v1/projects/' + s.proj.id + '/skill-studio/blueprints/' + bpId);
    assert.equal(del.statusCode, 200);
  } finally {
    await s.cleanup();
  }
});

test('Storyboard: reorder, split keeps order position & lineage, merge archives sources & hides them from board', async () => {
  const s = await makeSuite();
  try {
    const epId = s.ep.id;
    let board = (await s.call('GET', '/v1/projects/' + s.proj.id + '/storyboard?episodeId=' + epId)).json();
    assert.equal(board.shots.length, 4);
    assert.deepEqual(board.shots.map((x) => x.shotNo), [1, 2, 3, 4]);

    // Reorder [3,1,2,4]
    const reordered = await s.call('PUT', '/v1/projects/' + s.proj.id + '/storyboard/reorder', {
      episodeId: epId, shotIds: [s.shots[2].id, s.shots[0].id, s.shots[1].id, s.shots[3].id],
    });
    assert.equal(reordered.statusCode, 200, reordered.body);
    assert.deepEqual(reordered.json().shots.map((x) => x.shotNo), [3, 1, 2, 4]);

    // Split shot #1 (currently index 1) at frame 40
    const split = await s.call('POST', '/v1/projects/' + s.proj.id + '/shots/' + s.shots[0].id + '/split', { atFrame: 40 });
    assert.equal(split.statusCode, 201, split.body);
    const newShotId = split.json().shot.id;
    board = (await s.call('GET', '/v1/projects/' + s.proj.id + '/storyboard?episodeId=' + epId)).json();
    assert.equal(board.shots.length, 5);
    const srcIdx = board.shots.findIndex((x) => x.id === s.shots[0].id);
    const newIdx = board.shots.findIndex((x) => x.id === newShotId);
    assert.equal(newIdx, srcIdx + 1, 'split shot placed immediately after source shot, not at end');
    assert.equal(board.shots[srcIdx].durationFrames, 40);
    assert.equal(board.shots[newIdx].durationFrames, 60);
    assert.equal(board.shots[newIdx].splitFrom, s.shots[0].id);
    assert.equal(new Set(board.shots.map((x) => x.boardOrder)).size, 5, 'unique boardOrder values');

    // Merge the two split halves back together
    const merged = await s.call('POST', '/v1/projects/' + s.proj.id + '/shots/merge', { shotIds: [s.shots[0].id, newShotId] });
    assert.equal(merged.statusCode, 200, merged.body);
    assert.equal(merged.json().shot.durationFrames, 100);
    board = (await s.call('GET', '/v1/projects/' + s.proj.id + '/storyboard?episodeId=' + epId)).json();
    assert.equal(board.shots.length, 4, 'archived merged source hidden from storyboard');
    assert.ok(!board.shots.some((x) => x.id === newShotId), 'non-anchor archived shot absent');
    assert.equal(new Set(board.shots.map((x) => x.boardOrder)).size, 4, 'boardOrder remains unique after merge');
    assert.deepEqual(board.shots[0].mergedFrom, [newShotId]);
  } finally {
    await s.cleanup();
  }
});

test('Script version compare & restore appends new revision without mutating history', async () => {
  const s = await makeSuite();
  try {
    const r1 = await createScriptRevision(s.db, s.actor, {
      projectId: s.proj.id, episodeId: s.ep.id, title: '初稿',
      paragraphs: [{ paragraphId: 'p1', text: '夜色降临码头。' }, { paragraphId: 'p2', text: '林远走向灯塔。' }],
    });
    const r2 = await createScriptRevision(s.db, s.actor, {
      projectId: s.proj.id, episodeId: s.ep.id, title: '二稿', parentRevisionId: r1.id,
      paragraphs: [{ paragraphId: 'p1', text: '暴雨夜的码头，浓雾锁港。' }, { paragraphId: 'p2', text: '林远走向灯塔。' }, { text: '远处传来一声枪响。' }],
    });

    const cmp = await s.call('GET', '/v1/projects/' + s.proj.id + '/script-revisions/' + r2.id + '/compare?againstRevisionId=' + r1.id);
    assert.equal(cmp.statusCode, 200, cmp.body);
    assert.equal(cmp.json().summary.changed, 1);
    assert.equal(cmp.json().summary.added, 1);
    assert.equal(cmp.json().summary.same, 1);

    const restored = await s.call('POST', '/v1/projects/' + s.proj.id + '/script-revisions/' + r1.id + '/restore', {});
    assert.equal(restored.statusCode, 201, restored.body);
    assert.equal(restored.json().revisionNo, 3);
    assert.equal(restored.json().paragraphs.length, 2);
    assert.equal(restored.json().paragraphs[0].text, '夜色降临码头。');

    const r1After = (await s.call('GET', '/v1/projects/' + s.proj.id + '/script-revisions/' + r1.id)).json();
    assert.equal(r1After.paragraphs[0].text, '夜色降临码头。', 'original R1 unchanged');

    const list = await s.call('GET', '/v1/projects/' + s.proj.id + '/script-revisions?episodeId=' + s.ep.id);
    assert.equal(list.json().revisions.length, 3);
  } finally {
    await s.cleanup();
  }
});

test('Image refs & first-frame adoption: singleton first_frame replaces old, adopts candidate when linked to shot, library dedupes by slot', async () => {
  const s = await makeSuite();
  try {
    const a = await insertMedia(s.db, s.proj.id, s.actor.userId, 'image', 'a.png', 'png');
    const b = await insertMedia(s.db, s.proj.id, s.actor.userId, 'image', 'b.png', 'png');
    const shotId = s.shots[0].id;

    // Missing shotId for first_frame rejected
    const noShot = await s.call('POST', '/v1/projects/' + s.proj.id + '/image-refs', { slot: 'first_frame', mediaObjectId: a.mediaObjectId });
    assert.equal(noShot.statusCode, 400);

    const r1 = await s.call('POST', '/v1/projects/' + s.proj.id + '/image-refs', { shotId, slot: 'first_frame', mediaObjectId: a.mediaObjectId, label: '首帧A' });
    assert.equal(r1.statusCode, 201, r1.body);
    const r2 = await s.call('POST', '/v1/projects/' + s.proj.id + '/image-refs', { shotId, slot: 'first_frame', mediaObjectId: b.mediaObjectId, label: '首帧B' });
    assert.equal(r2.statusCode, 201);

    const listed = (await s.call('GET', '/v1/projects/' + s.proj.id + '/image-refs?shotId=' + shotId)).json();
    const ff = listed.refs.filter((x) => x.slot === 'first_frame');
    assert.equal(ff.length, 1, 'only one active first_frame per shot');
    assert.equal(ff[0].mediaObjectId, b.mediaObjectId);

    await s.call('POST', '/v1/projects/' + s.proj.id + '/image-refs', { slot: 'library', mediaObjectId: a.mediaObjectId, label: '参考图A', tags: ['场景', '夜'] });
    const withLib = (await s.call('GET', '/v1/projects/' + s.proj.id + '/image-refs')).json();
    assert.equal(withLib.library.length, 1);
    assert.deepEqual(withLib.library[0].tags, ['场景', '夜']);
  } finally {
    await s.cleanup();
  }
});

test('Continuity QC gap-fill rules: voice_dsp_mismatch & prop_position_mismatch pure local rules (zero vision calls)', () => {
  const pA = { medianF0Hz: 125, syllablesPerSec: 4.2, brightness: 'dark', genderGuess: 'male', genderConfidence: 'high' };
  const pB = { medianF0Hz: 245, syllablesPerSec: 4.3, brightness: 'bright', genderGuess: 'female', genderConfidence: 'high' };
  const cmp = compareVoiceProfiles(pA, pB);
  assert.equal(cmp.mismatch, true);
  const vf = buildVoiceFindings([
    { a: { shot: { id: 's1', shotNo: 1 }, voice: { source: 'shot_video', label: '镜1配音', profile: pA } },
      b: { shot: { id: 's2', shotNo: 2 }, voice: { source: 'shot_video', label: '镜2配音', profile: pB } } },
  ]);
  assert.equal(vf.length, 1);
  assert.equal(vf[0].category, 'voice');
  assert.equal(vf[0].evidence.rule, 'voice_dsp_mismatch');

  // Same voice -> no false positive
  const sameVoice = buildVoiceFindings([
    { a: { shot: { id: 's1', shotNo: 1 }, voice: { source: 'shot_video', label: '镜1', profile: pA } },
      b: { shot: { id: 's2', shotNo: 2 }, voice: { source: 'shot_video', label: '镜2', profile: pA } } },
  ]);
  assert.equal(sameVoice.length, 0);

  // Prop position/state mismatch between adjacent shots sharing the same prop asset
  const propAsset = 'asset-letter';
  const mkBinding = (attrs) => ({ role: 'prop', assetId: propAsset, assetName: '密信', label: '牛皮纸信封', description: '', attrs });
  const pf = buildRuleFindings([
    { a: { shot: { id: 's1', shotNo: 1 }, bindings: [mkBinding({ hand: 'right', state: 'sealed', position: '口袋' })], primaryFrame: null },
      b: { shot: { id: 's2', shotNo: 2 }, bindings: [mkBinding({ hand: 'left', state: 'opened', position: '桌上' })], primaryFrame: null } },
  ], '16:9');
  const propHit = pf.find((f) => f.evidence.rule === 'prop_position_mismatch');
  assert.ok(propHit, 'prop_position_mismatch finding emitted');
  assert.equal(propHit.category, 'prop');
  assert.equal(propHit.evidence.propAssetId, propAsset);

  // Identical prop state -> no prop false positive
  const pfSame = buildRuleFindings([
    { a: { shot: { id: 's1', shotNo: 1 }, bindings: [mkBinding({ hand: 'right', state: 'sealed' })], primaryFrame: null },
      b: { shot: { id: 's2', shotNo: 2 }, bindings: [mkBinding({ hand: 'right', state: 'sealed' })], primaryFrame: null } },
  ], '16:9');
  assert.equal(pfSame.some((f) => f.evidence.rule === 'prop_position_mismatch'), false);
});
