import test from 'node:test';
import assert from 'node:assert/strict';
import { createUserViaApi, loginViaApi, setupAuthedApp } from './helpers.mjs';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';

/**
 * P4-06 cross-client sync: the PC workspace and the phone read one aggregate (combination,
 * approval scope, setting cards, egress routes, shots to repair). A skill adjustment on the PC
 * makes the quote still open on the phone stale, so confirming it is refused with
 * REQUOTE_REQUIRED/QUOTE_STALE; the phone can then see the re-quoted scope and confirm that.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

async function setup(users = ['owner', 'editor', 'reviewer', 'outsider']) {
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '跨端同步', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  const accounts = {};
  for (const name of users) {
    const user = await createUserViaApi(inject, name, { password: name + '-password-123' });
    const auth = await loginViaApi(app, name, name + '-password-123');
    accounts[name] = { user, auth, headers: { authorization: 'Bearer ' + auth.token } };
  }
  for (const [name, role] of [['owner', 'owner'], ['editor', 'editor'], ['reviewer', 'reviewer']]) {
    if (accounts[name] === undefined) continue;
    const member = await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + accounts[name].user.id, payload: { role } });
    assert.equal(member.statusCode, 201, member.body);
  }
  return { ...ctx, projectId, accounts };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 4, rateLimitPerMinute: 60,
      apiKey: 'sk-sync-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  const modelVersion = opts.modelVersion ?? '1';
  const cap = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion, operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const routeId = modelId + ':' + modelVersion + ':' + operation;
  const cls = await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId, channelId: ch.id, region: opts.region ?? 'us' } });
  assert.equal(cls.statusCode, 201, cls.body);
  const rate = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: opts.rateVersion ?? 'v1', currency: 'CNY', items },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  return { channelId: ch.id, routeId };
}

async function seedShots(db, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  for (const [id, no] of [['s1', 1], ['s2', 2]]) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', 'sc1', no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + id, projectId, id, 'character', 'ar1', null, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
  }
}

const TEAM_PKG = {
  packageId: 'team.acme.sync', version: '1.0.0', title: '同步测试包', kind: 'image', scope: 'shot',
  tools: ['image.reference'], requires: ['identity', 'styleGuide'], provides: ['syncProbe'],
  permissions: ['project.read', 'assets.read'], steps: [{ id: 'one', tool: 'image.reference', maxImages: 1 }],
  instructions: '# sync probe', source: 'team-upload', license: 'internal',
};

async function importAndGrant(inject, projectId, overrides = {}) {
  const imported = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: { ...TEAM_PKG, ...overrides } });
  assert.equal(imported.statusCode, 201, imported.body);
  const release = imported.json();
  const published = await inject({ method: 'POST', url: '/v1/admin/skills/' + release.id + '/status', payload: { status: 'published', note: 'publish' } });
  assert.equal(published.statusCode, 200, published.body);
  const granted = await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId, releaseId: release.id } });
  assert.equal(granted.statusCode, 201, granted.body);
  return release;
}

function overview(app, headers, projectId) {
  return app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/sync-overview', headers });
}

function confirm(app, headers, projectId, quoteId, key) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/confirm',
    headers: { ...headers, 'idempotency-key': key }, payload: {},
  });
}

test('P4-06 API: sync overview shares combination, approval scope and repair shots; a PC skill change blocks the old phone quote', async () => {
  const ctx = await setup();
  const { app, db, inject, cleanup, projectId, accounts } = ctx;
  const owner = accounts.owner;
  const editor = accounts.editor;
  const reviewer = accounts.reviewer;
  const outsider = accounts.outsider;
  try {
    await seedShots(db, projectId);
    await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
    await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    await priceRoute(inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);

    const teamV1 = await importAndGrant(inject, projectId);

    // A rejected decision plus a blocking annotation on s2: s2 is a shot waiting for repair.
    const now = new Date().toISOString();
    await db.query(
      'INSERT INTO image_generation (id, project_id, operation, prompt, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['gen-s2', projectId, 'image.generate', '灯塔夜景', 1, 'r1', 'c1', 'm1', '1', 'us', 'external', 'a'.repeat(64), 'succeeded', now],
    );
    await db.query(
      'INSERT INTO image_candidate (id, generation_id, project_id, candidate_index, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['cand-s2', 'gen-s2', projectId, 0, 'pending', now],
    );
    await db.query(
      'INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['sg-s2', projectId, 's2', 'gen-s2', 1, now],
    );
    await db.query(
      'INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, reason, adoption_id, sequence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['rd-s2', projectId, 's2', 'cand-s2', 1, 'rejected', '光线方向反了', null, 1, now],
    );
    await db.query(
      'INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body, blocking, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['ra-s2', projectId, 1, 'candidate', 's2', 'cand-s2', 1, 0, '灯塔光束要朝左', 1, now],
    );

    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: owner.headers,
      payload: { packageIds: ['builtin.style', 'team.acme.sync'], shotIds: ['s1'], ttlMinutes: 30 },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();

    // Owner view: combination, approval scope, setting cards, egress routes and repair shots.
    const ownerView = await overview(app, owner.headers, projectId);
    assert.equal(ownerView.statusCode, 200, ownerView.body);
    const first = ownerView.json();
    assert.equal(first.version, '2026-12-31.p4-06');
    assert.equal(first.project.id, projectId);
    assert.equal(first.project.role, 'owner');
    assert.equal(first.project.budgetLimit, 100000);
    assert.equal(first.project.egressPolicy, first.egress.egressPolicy);
    assert.equal(first.combination.skills.length, 7, 'six built-ins plus the granted team package');
    const teamSkill = first.combination.skills.find((s) => s.packageId === 'team.acme.sync');
    assert.equal(teamSkill.releaseId, teamV1.id);
    assert.equal(teamSkill.version, '1.0.0');
    assert.equal(teamSkill.pinned, false);
    assert.equal(teamSkill.origin, 'team');
    assert.equal(first.combination.builtinPresets.length, 3);
    assert.deepEqual(first.combination.presets, []);
    assert.equal(first.approvalScope.quoteId, quote.id);
    assert.equal(first.approvalScope.status, 'open');
    assert.equal(first.approvalScope.fresh, true);
    assert.deepEqual(first.approvalScope.differences, []);
    assert.equal(first.approvalScope.canConfirm, true);
    assert.equal(first.approvalScope.canRequote, true);
    assert.deepEqual(first.approvalScope.blockingReasons, []);
    assert.deepEqual(first.approvalScope.shotIds, ['s1']);
    assert.deepEqual(first.approvalScope.shots, [{ shotId: 's1', shotNo: 1, title: '镜头1' }]);
    assert.equal(first.approvalScope.scopeMode, 'project');
    assert.equal(first.approvalScope.totalAmount, quote.totalAmount);
    assert.ok(first.approvalScope.selection.some((s) => s.packageId === 'team.acme.sync' && s.releaseId === teamV1.id));
    assert.equal(first.approvalScope.batchId, null);
    assert.equal(first.settingCards.length, 2);
    const cardA1 = first.settingCards.find((c) => c.assetId === 'a1');
    assert.equal(cardA1.name, '阿遥');
    assert.equal(cardA1.preview, null, 'no setting artifact has been produced yet');
    assert.deepEqual(cardA1.shots.map((s) => s.shotId).sort(), ['s1', 's2']);
    assert.ok(first.egress.routes.length >= 3, 'the priced routes are listed as allowed egress');
    assert.ok(first.egress.routes.every((r) => typeof r.routeId === 'string' && typeof r.channelName === 'string' && typeof r.zone === 'string'));
    assert.deepEqual(first.counts, { skills: 7, settingCards: 2, routes: first.egress.routes.length, repairShots: 1 });
    assert.equal(first.repairShots.length, 1);
    const repairS2 = first.repairShots[0];
    assert.equal(repairS2.shotId, 's2');
    assert.equal(repairS2.shotNo, 2);
    assert.deepEqual(repairS2.reasons, ['rejected', 'blocking_annotation']);
    assert.equal(repairS2.latestDecision, 'rejected');
    assert.equal(repairS2.blockingAnnotationCount, 1);
    assert.equal(repairS2.needsRecheck, false);
    assert.deepEqual(repairS2.repairPlans, []);

    // Reviewer view: same combination, settings, egress and repair shots, but no approval scope.
    const reviewerView = await overview(app, reviewer.headers, projectId);
    assert.equal(reviewerView.statusCode, 200, reviewerView.body);
    const rev = reviewerView.json();
    assert.equal(rev.project.role, 'reviewer');
    assert.equal(rev.approvalScope, null);
    assert.equal(rev.combination.skills.length, 7);
    assert.equal(rev.settingCards.length, 2);
    assert.equal(rev.repairShots.length, 1);
    assert.equal(rev.egress.routes.length, first.egress.routes.length);

    // Editor view: the quote was frozen by the owner, so it is not the editor's approval scope.
    const editorView = (await overview(app, editor.headers, projectId)).json();
    assert.equal(editorView.project.role, 'editor');
    assert.equal(editorView.approvalScope, null);

    // Isolation: outsiders are refused, anonymous callers are 401, unknown projects are 404.
    assert.equal((await overview(app, outsider.headers, projectId)).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/sync-overview' })).statusCode, 401);
    assert.equal((await overview(app, owner.headers, 'no-such-project')).statusCode, 404);
    assert.equal((await confirm(app, reviewer.headers, projectId, quote.id, 'rev-1')).statusCode, 403);

    // PC adjusts the skill combination: v1.1.0 is published and granted, so it becomes effective.
    const teamV11 = await importAndGrant(inject, projectId, { version: '1.1.0', title: '同步测试包 1.1', instructions: '# sync probe v1.1' });
    const adjusted = (await overview(app, owner.headers, projectId)).json();
    const adjustedTeam = adjusted.combination.skills.find((s) => s.packageId === 'team.acme.sync');
    assert.equal(adjustedTeam.releaseId, teamV11.id);
    assert.equal(adjustedTeam.version, '1.1.0');
    assert.equal(adjustedTeam.versions.length, 2);
    assert.equal(adjusted.approvalScope.quoteId, quote.id, 'the open quote is still the latest one');
    assert.equal(adjusted.approvalScope.fresh, false);
    assert.ok(adjusted.approvalScope.differences.some((d) => d.code === 'SKILL_VERSION_CHANGED'), JSON.stringify(adjusted.approvalScope.differences));
    assert.equal(adjusted.approvalScope.canConfirm, false);
    assert.ok(adjusted.approvalScope.blockingReasons.includes('QUOTE_STALE'));
    assert.equal(adjusted.approvalScope.canRequote, true);

    // The old quote still open on the phone is refused when confirmed; nothing is reserved or dispatched.
    const staleConfirm = await confirm(app, owner.headers, projectId, quote.id, 'phone-stale-1');
    assert.equal(staleConfirm.statusCode, 409, staleConfirm.body);
    assert.equal(staleConfirm.json().error.code, 'REQUOTE_REQUIRED');
    assert.equal(staleConfirm.json().error.details.code, 'QUOTE_STALE');
    assert.ok(staleConfirm.json().error.details.differences.some((d) => d.code === 'SKILL_VERSION_CHANGED'));
    assert.equal(Number((await db.query('SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = ?', [projectId])).rows[0].n), 0);
    assert.equal(Number((await db.query('SELECT COUNT(*) AS n FROM batch WHERE project_id = ?', [projectId])).rows[0].n), 0);

    // Re-quote from the frozen selection: the new scope is fresh and confirmable.
    const requoted = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/requote',
      headers: owner.headers, payload: {},
    });
    assert.equal(requoted.statusCode, 201, requoted.body);
    const next = requoted.json();
    assert.notEqual(next.id, quote.id);
    const refreshed = (await overview(app, owner.headers, projectId)).json();
    assert.equal(refreshed.approvalScope.quoteId, next.id);
    assert.equal(refreshed.approvalScope.fresh, true);
    assert.deepEqual(refreshed.approvalScope.differences, []);
    assert.equal(refreshed.approvalScope.canConfirm, true);
    assert.ok(refreshed.approvalScope.selection.some((s) => s.packageId === 'team.acme.sync' && s.releaseId === teamV11.id));

    const confirmed = await confirm(app, owner.headers, projectId, next.id, 'phone-next-1');
    assert.equal(confirmed.statusCode, 201, confirmed.body);
    const afterConfirm = (await overview(app, owner.headers, projectId)).json();
    assert.equal(afterConfirm.approvalScope.quoteId, next.id);
    assert.equal(afterConfirm.approvalScope.status, 'confirmed');
    assert.equal(afterConfirm.approvalScope.canConfirm, false);
    assert.equal(afterConfirm.approvalScope.canRequote, false);
    assert.ok(afterConfirm.approvalScope.blockingReasons.includes('QUOTE_ALREADY_CONFIRMED'));
    assert.equal(afterConfirm.approvalScope.batchId, null, 'confirming reserves budget; dispatch creates the batch');

    const dispatched = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + next.id + '/batch',
      headers: owner.headers, payload: {},
    });
    assert.equal(dispatched.statusCode, 201, dispatched.body);
    const afterDispatch = (await overview(app, owner.headers, projectId)).json();
    assert.equal(afterDispatch.approvalScope.batchId, dispatched.json().batchId);

    // Switching the project to internal_only filters external routes out of the shared egress list.
    const tightened = await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', payload: { egressPolicy: 'internal_only', note: '只允许内部' } });
    assert.equal(tightened.statusCode, 200, tightened.body);
    const internalView = (await overview(app, owner.headers, projectId)).json();
    assert.equal(internalView.egress.egressPolicy, 'internal_only');
    assert.equal(internalView.egress.routes.filter((r) => r.zone === 'external').length, 0);
    assert.equal(internalView.counts.routes, internalView.egress.routes.length);
  } finally {
    await cleanup();
  }
});

test('P4-06 API: setting cards carry the four character sheet views and reviewers can preview them inline', async () => {
  const ctx = await setup(['owner', 'reviewer', 'outsider']);
  const { app, db, inject, projectId, accounts, mediaStore, secretBox } = ctx;
  const owner = accounts.owner;
  const reviewer = accounts.reviewer;
  const outsider = accounts.outsider;
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.app.server.address();
  const baseUrl = 'http://127.0.0.1:' + String(address.port);
  mock.core.publicBaseUrl = baseUrl;
  mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
  try {
    await seedShots(db, projectId);
    const image = await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
    const local = await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    for (const id of [image.channelId, local.channelId]) {
      await db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [baseUrl, id]);
    }
    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: owner.headers,
      payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board'], shotIds: ['s1'], ttlMinutes: 30 },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    assert.equal((await confirm(app, owner.headers, projectId, quote.id, 'sync-batch-' + quote.id)).statusCode, 201);
    const batchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: owner.headers, payload: {} });
    assert.equal(batchRes.statusCode, 201, batchRes.body);
    const batch = batchRes.json();
    const loop = createWorkerLoop({
      database: db, mediaStore, secretBox,
      config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 3000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 10_000 },
    });
    for (let i = 0; i < 25; i += 1) {
      const cycle = await loop.runOnce();
      if (cycle.processed === 0) break;
    }
    await loop.stop();
    const final = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batch.batchId, headers: owner.headers })).json();
    assert.equal(final.status, 'completed', JSON.stringify(final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode, n.blockedReason])));

    // Both clients see the four character sheet views behind the character setting card.
    for (const viewer of [owner, reviewer]) {
      const res = await overview(app, viewer.headers, projectId);
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      const card = body.settingCards.find((c) => c.assetId === 'a1');
      assert.ok(card, 'character setting card is present');
      assert.equal(card.producedArtifacts.length, 4, 'four character sheet views were produced from this asset');
      for (const art of card.producedArtifacts) {
        assert.equal(art.outputSlot, 'characterSheet');
        assert.equal(typeof art.fileId, 'string');
        assert.ok(art.contentType.startsWith('image/'), art.contentType);
      }
      assert.ok(card.preview, 'the card names the image to show inline');
      assert.equal(card.preview.outputSlot, 'characterSheet');
      assert.equal(card.preview.contentType, 'image/png');
      assert.ok(card.producedArtifacts.some((a) => a.artifactId === card.preview.artifactId));
    }

    const ownerCard = (await overview(app, owner.headers, projectId)).json().settingCards.find((c) => c.assetId === 'a1');
    const artifactId = ownerCard.preview.artifactId;
    const fileId = ownerCard.preview.fileId;

    // The reviewer previews the produced sheet inline (read permission), without gaining original downloads.
    const preview = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/setting-artifacts/' + artifactId + '/preview', headers: reviewer.headers });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.equal(preview.headers['cache-control'], 'private, no-store');
    assert.ok(preview.headers['x-preview-kind'] === 'thumbnail' || preview.headers['x-preview-kind'] === 'original');
    assert.ok(preview.rawPayload.length > 0, 'preview returns image bytes');
    const original = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/files/' + fileId + '/content', headers: reviewer.headers });
    assert.equal(original.statusCode, 403, 'the inline preview is not an original-file download');

    // Unknown artifacts and non-members are refused.
    const missing = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/setting-artifacts/no-such/preview', headers: reviewer.headers });
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error.details.code, 'SETTING_ARTIFACT_NOT_FOUND');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/setting-artifacts/' + artifactId + '/preview', headers: outsider.headers })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/setting-artifacts/' + artifactId + '/preview' })).statusCode, 401);
    const other = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '另一个项目' } });
    assert.equal(other.statusCode, 201, other.body);
    const otherId = other.json().id;
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + otherId + '/members/' + owner.user.id, payload: { role: 'owner' } })).statusCode, 201);
    const crossProject = await app.inject({ method: 'GET', url: '/v1/projects/' + otherId + '/setting-artifacts/' + artifactId + '/preview', headers: owner.headers });
    assert.equal(crossProject.statusCode, 404, crossProject.body);
    assert.equal(crossProject.json().error.details.code, 'SETTING_ARTIFACT_NOT_FOUND');

    // A repair plan frozen for the new coat is shared as a shot waiting for repair, with its open repair quote.
    const now = new Date().toISOString();
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar2', 'a1', projectId, 2, '蓝色风衣', '', '{}', null, now]);
    const shot = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/shots/s1', headers: owner.headers })).json();
    const rebound = await app.inject({
      method: 'PATCH', url: '/v1/projects/' + projectId + '/shots/s1', headers: owner.headers,
      payload: { expectedLockVersion: shot.lockVersion, bindings: [{ assetRevisionId: 'ar2', role: 'character', sortOrder: 0 }, { assetRevisionId: 'sr1', role: 'scene', sortOrder: 1 }] },
    });
    assert.equal(rebound.statusCode, 200, rebound.body);
    const planRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/repair-plans', headers: owner.headers,
      payload: { sourceKind: 'asset_revision', sourceId: 'ar2', baseQuoteId: quote.id, selectedNodeKeys: ['board:s1'], reason: '换成蓝色风衣' },
    });
    assert.equal(planRes.statusCode, 201, planRes.body);
    const plan = planRes.json();
    const afterPlan = (await overview(app, reviewer.headers, projectId)).json();
    assert.equal(afterPlan.repairShots.length, 1);
    const shotEntry = afterPlan.repairShots[0];
    assert.equal(shotEntry.shotId, 's1');
    assert.deepEqual(shotEntry.reasons, ['repair_plan']);
    assert.equal(shotEntry.repairPlans.length, 1);
    assert.equal(shotEntry.repairPlans[0].planId, plan.id);
    assert.equal(shotEntry.repairPlans[0].repairQuoteId, plan.repairQuoteId);
    assert.equal(shotEntry.repairPlans[0].quoteStatus, 'open');
    assert.equal(shotEntry.repairPlans[0].batchId, null);
    assert.ok(shotEntry.repairPlans[0].redoNodeKeys.includes('board:s1'));
  } finally {
    await mock.app.close();
    await ctx.cleanup();
  }
});
