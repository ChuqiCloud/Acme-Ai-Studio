import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp } from './helpers.mjs';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';

/**
 * P3-13 continuity, locked assets, impact preview, partial repair and version lookup.
 *
 * Scenario: two shots, s1 binds a character look and a scene, s2 is an empty shot. A full setup
 * chain runs once. Changing the coat (a new costume revision bound to s1) must point at s1's
 * board frame and video take and leave the empty shot untouched. A repair plan re-does only the
 * ticked node (the board frame) and freezes the others as reused, so the repair batch runs one
 * job; the old cut revision still replays.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'cowner', { password: 'cowner-pass-12345' });
  const ownerAuth = await loginViaApi(app, 'cowner', 'cowner-pass-12345');
  const created = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '连续性与返修', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 } });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  return { ...ctx, projectId, ownerAuth };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7), protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-cont-' + Math.random().toString(36).slice(2, 10) },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities', payload: { modelId, modelVersion: '1', operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT } })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':1:' + operation, channelId: ch.id, region: opts.region ?? 'us' } })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates', payload: { version: 'v1', currency: 'CNY', items } })).statusCode, 201);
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
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s2', projectId, 'e1', 'sc1', 2, '镜头2 空镜', '', 'wide', 'static', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-s1', projectId, 's1', 'character', 'ar1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-s1', projectId, 's1', 'scene', 'sr1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['bs-s2', projectId, 's2', 'scene', 'sr1', null, now]);
}

test('P3-13 full flow: setting card, impact preview, locked asset, partial repair and old cut replay', async () => {
  const ctx = await setup();
  const { app, db, inject, projectId, ownerAuth, mediaStore, secretBox } = ctx;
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
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm', headers: { ...auth, 'idempotency-key': 'p313-' + quote.id }, payload: {} })).statusCode, 201);
    const batchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: auth, payload: {} });
    assert.equal(batchRes.statusCode, 201, batchRes.body);
    const batch = batchRes.json();
    const loop = createWorkerLoop({ database: db, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 10_000 } });
    for (let i = 0; i < 25; i += 1) {
      const cycle = await loop.runOnce();
      if (cycle.processed === 0) break;
    }
    await loop.stop();
    const final = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batch.batchId, headers: auth })).json();
    assert.equal(final.status, 'completed', JSON.stringify(final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode, n.blockedReason])));

    // 1. Setting card: revisions, bound shots and produced setup artifacts.
    const cardRes = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/setting-card', headers: auth });
    assert.equal(cardRes.statusCode, 200, cardRes.body);
    const card = cardRes.json();
    assert.equal(card.assetId, 'a1');
    assert.equal(card.revisions.length, 1);
    assert.equal(card.shots.length, 1);
    assert.equal(card.shots[0].shotId, 's1');
    assert.ok(card.shots[0].boardArtifactIds.length === 1, 'shot s1 has a produced board frame');
    assert.ok(card.shots[0].videoArtifactIds.length === 1, 'shot s1 has a produced video take');
    assert.ok(card.producedArtifacts.length === 4, 'the four character sheet views were produced from this asset');

    // 2. Impact preview: changing the coat touches only shot s1; the empty shot s2 is unaffected.
    const impactRes = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/impact?revisionId=ar1', headers: auth });
    assert.equal(impactRes.statusCode, 200, impactRes.body);
    const impact = impactRes.json();
    assert.deepEqual(impact.affectedShots.map((s) => s.shotId), ['s1']);
    assert.ok(impact.affectedShots[0].boardArtifactIds.length === 1);
    assert.ok(impact.affectedShots[0].videoArtifactIds.length === 1);
    assert.deepEqual(impact.unaffectedEmptyShotIds, ['s2'], 'the empty shot is explicitly unaffected');
    assert.equal(impact.affectedShots.some((s) => s.shotId === 's2'), false);

    // 3. Lock a1 to revision ar1: binding another revision is refused with ASSET_LOCKED.
    const now = new Date().toISOString();
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar2', 'a1', projectId, 2, '蓝色风衣', '', '{}', null, now]);
    const lockRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/lock', headers: auth, payload: { revisionId: 'ar1', reason: '已定稿' } });
    assert.equal(lockRes.statusCode, 201, lockRes.body);
    const shot = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/shots/s1', headers: auth })).json();
    const patchBody = { expectedLockVersion: shot.lockVersion, bindings: [{ assetRevisionId: 'ar2', role: 'character', sortOrder: 0 }, { assetRevisionId: 'sr1', role: 'scene', sortOrder: 1 }] };
    const lockedPatch = await app.inject({ method: 'PATCH', url: '/v1/projects/' + projectId + '/shots/s1', headers: auth, payload: patchBody });
    assert.equal(lockedPatch.statusCode, 409, lockedPatch.body);
    assert.equal(lockedPatch.json().error.details.code, 'ASSET_LOCKED');
    const unlockRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/unlock', headers: auth, payload: { reason: '换风衣' } });
    assert.equal(unlockRes.statusCode, 201, unlockRes.body);
    const unlock = unlockRes.json();
    assert.equal(unlock.action, 'unlock');
    assert.equal(unlock.sequence, 2);
    const locks = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-locks?assetId=a1', headers: auth })).json();
    assert.equal(locks.locks.length, 2, 'the ledger keeps both decisions');

    // 4. Rebind s1 to the new blue coat (ar2).
    const rebound = await app.inject({ method: 'PATCH', url: '/v1/projects/' + projectId + '/shots/s1', headers: auth, payload: patchBody });
    assert.equal(rebound.statusCode, 200, rebound.body);

    // 5. Repair plan: source is the new revision; only the board frame of s1 is ticked to redo.
    //    The video take is frozen as reused (its first frame must come from the reused board).
    const motionKey = 'motion:s1';
    const boardKey = 'board:s1';
    const planRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/repair-plans', headers: auth,
      payload: { sourceKind: 'asset_revision', sourceId: 'ar2', baseQuoteId: quote.id, selectedNodeKeys: [boardKey], reason: '换成蓝色风衣' },
    });
    assert.equal(planRes.statusCode, 201, planRes.body);
    const plan = planRes.json();
    assert.equal(plan.sourceKind, 'asset_revision');
    assert.equal(plan.assetRevisionId, 'ar2');
    assert.deepEqual(plan.selectedNodeKeys, [boardKey]);
    assert.ok(typeof plan.repairQuoteId === 'string' && plan.repairQuoteId.length > 0, 'a repair quote was created');
    const byKey = new Map(plan.nodes.map((n) => [n.nodeKey, n]));
    assert.equal(byKey.get(boardKey).action, 'redo');
    assert.equal(byKey.get(motionKey).action, 'reuse');
    assert.equal(byKey.get(motionKey).prompt, null);
    assert.ok(typeof byKey.get(motionKey).sourceArtifactId === 'string');

    // 6. The repair quote re-prices only the ticked node.
    const repairQuoteRes = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + plan.repairQuoteId, headers: auth });
    assert.equal(repairQuoteRes.statusCode, 200, repairQuoteRes.body);
    const repairQuote = repairQuoteRes.json();
    assert.deepEqual(repairQuote.nodes.map((n) => n.nodeKey), [boardKey], 'only the ticked node is in the repair quote');
    assert.equal(repairQuote.totalAmount, 7, 'the repair total is exactly the ticked node price');
    assert.equal(repairQuote.reuseInputs.length >= 1, true, 'the reused upstream outputs are frozen on the quote');
    const boardInputs = repairQuote.inputs.filter((e) => e.nodeKey === boardKey);
    assert.ok(boardInputs.some((e) => e.slot === 'styleGuide' && e.source === 'skill'), 'the board frame keeps its frozen upstream inputs');
    const repairBoard = repairQuote.nodes.find((n) => n.nodeKey === boardKey);
    const baseBoard = quote.nodes.find((n) => n.nodeKey === boardKey);
    assert.match(repairBoard.prompt, /蓝色风衣/, 'the ticked board frame prompt is rebuilt from the current bindings');
    assert.notEqual(repairBoard.promptHash, baseBoard.promptHash, 'the rebuilt prompt has a new hash');

    // 7. Confirm, dispatch and run the repair: only the ticked board frame is executed.
    const jobsBefore = Number((await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId])).rows[0].n);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + plan.repairQuoteId + '/confirm', headers: { ...auth, 'idempotency-key': 'p313r-' + plan.id }, payload: {} })).statusCode, 201);
    const repairBatchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + plan.repairQuoteId + '/batch', headers: auth, payload: {} });
    assert.equal(repairBatchRes.statusCode, 201, repairBatchRes.body);
    const repairBatch = repairBatchRes.json();
    const loop2 = createWorkerLoop({ database: db, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 40, leaseMs: 10_000 } });
    for (let i = 0; i < 10; i += 1) {
      const cycle = await loop2.runOnce();
      if (cycle.processed === 0) break;
    }
    await loop2.stop();
    const repairFinal = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + repairBatch.batchId, headers: auth })).json();
    assert.equal(repairFinal.status, 'completed', JSON.stringify(repairFinal.nodes.map((n) => [n.nodeKey, n.state, n.errorCode, n.blockedReason])));
    assert.equal(repairFinal.produced, 1, 'only the ticked board frame was produced');
    const jobsAfter = Number((await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId])).rows[0].n);
    assert.equal(jobsAfter - jobsBefore, 1, 'one job ran for the repair');
    const repairArtifacts = (await db.query('SELECT node_key, output_slot, id FROM artifact_lineage WHERE batch_id = ?', [repairBatch.batchId])).rows;
    assert.equal(repairArtifacts.length, 1);
    assert.equal(repairArtifacts[0].node_key, boardKey);
    // The new board frame lineage still records the reused styleGuide output checksum as its input.
    const newBoard = repairArtifacts[0];
    const newInputs = await db.query('SELECT inputs FROM artifact_lineage WHERE id = ?', [newBoard.id]);
    const parsedInputs = typeof newInputs.rows[0].inputs === 'string' ? JSON.parse(newInputs.rows[0].inputs) : newInputs.rows[0].inputs;
    const styleInput = parsedInputs.find((i) => i.slot === 'styleGuide');
    assert.ok(styleInput !== undefined && typeof styleInput.resolvedChecksum === 'string', 'reused style input is recorded with its checksum');
    assert.equal(styleInput.source, 'skill');

    // 8. Artifact version lookup: the board node now has two versions, the old one plus the redo.
    const versionsRes = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/artifact-versions?nodeKey=' + encodeURIComponent(boardKey), headers: auth });
    assert.equal(versionsRes.statusCode, 200, versionsRes.body);
    const versions = versionsRes.json().versions;
    assert.equal(versions.length, 2, 'the board node has its original and its repaired version');
    assert.equal(versions[0].batchId, batch.batchId);
    assert.equal(versions[1].batchId, repairBatch.batchId);
    assert.equal(versions[1].quoteId, plan.repairQuoteId);
    assert.ok(typeof versions[1].fileId === 'string' && versions[1].fileId.length > 0, 'a produced version exposes its file for the comparison preview');

    // 8b. The impact preview and the repair plan share one base batch: the newest batch covering s1.
    //     After the partial repair only the board node was re-run, so only board:s1 is offered.
    const impactAfter = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/impact?revisionId=ar2', headers: auth })).json();
    assert.deepEqual(impactAfter.affectedShots.map((s) => s.shotId), ['s1']);
    assert.deepEqual(impactAfter.affectedShots[0].affectedNodeKeys, [boardKey], 'only nodes of the newest base batch are offered');
    // A revision that belongs to another asset is refused rather than silently previewed.
    const wrongRevision = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/impact?revisionId=sr1', headers: auth });
    assert.equal(wrongRevision.statusCode, 404, wrongRevision.body);
    assert.equal(wrongRevision.json().error.code, 'NOT_FOUND');

    // 9. Old cut revision still replays: create a cut, then read it back unchanged after the repair.
    const cutRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/cut/revisions', headers: auth,
      payload: { fpsNum: 25, fpsDen: 1, clips: [{ shotId: 's1', inFrame: 0, outFrame: 75, durationFrames: 75, shortageAction: 'hold' }], note: '旧剪辑' },
    });
    assert.equal(cutRes.statusCode, 201, cutRes.body);
    const cut = cutRes.json();
    const replay = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/cut/revisions/' + cut.id, headers: auth });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().clips.length, 1);
    assert.equal(replay.json().clips[0].shotId, 's1');
    assert.equal(replay.json().clips[0].outFrame, 75);
    assert.equal(replay.json().revisionNo, 1);

    // 10. A repair plan cannot tick a node that is not affected.
    const badPlan = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/repair-plans', headers: auth,
      payload: { sourceKind: 'asset_revision', sourceId: 'ar2', selectedNodeKeys: ['board:s2'] },
    });
    assert.equal(badPlan.statusCode, 400, badPlan.body);
    assert.equal(badPlan.json().error.details.code, 'REPAIR_NODE_NOT_AFFECTED');
  } finally {
    await mock.app.close();
    await ctx.cleanup();
  }
});
