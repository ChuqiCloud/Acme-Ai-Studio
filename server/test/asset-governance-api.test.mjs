import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P3-03 governance API: licence changes and finalization are append-only ledgers on immutable
 * asset revisions. The latest licence row is effective; a reviewer can inspect but never write;
 * internal-only revisions are blocked on external routes and allowed on internal ones.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'govowner', { password: 'govowner-pass-123' });
  const ownerAuth = await loginViaApi(app, 'govowner', 'govowner-pass-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '资产治理', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  return { ...ctx, projectId, ownerAuth, owner };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      zone: opts.zone, concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-gov-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  const modelVersion = opts.modelVersion ?? '1';
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion, operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':' + modelVersion + ':' + operation, channelId: ch.id, region: opts.region ?? 'us' } })).statusCode, 201);
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: opts.rateVersion ?? 'v1', currency: 'CNY', items },
  })).statusCode, 201);
}

async function seedShots(db, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar2', 'a1', projectId, 2, '雨夜斗篷', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s1', projectId, 'e1', 'sc1', 1, '镜头1', '', 'wide', 'static', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-s1', projectId, 's1', 'character', 'ar1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-s1', projectId, 's1', 'scene', 'sr1', null, now]);
}

async function pricedProject(ctx) {
  await seedShots(ctx.db, ctx.projectId);
  await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
  await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
  await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
}

function auth(token) { return { authorization: 'Bearer ' + token }; }

async function confirmChain(app, token, projectId, extra = {}) {
  const quoteRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(token),
    payload: { packageIds: CHAIN, ttlMinutes: 30, ...extra },
  });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();
  const confRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
    headers: { ...auth(token), 'idempotency-key': 'gov-' + quote.id }, payload: {},
  });
  assert.equal(confRes.statusCode, 201, confRes.body);
  return { quote, confirmation: confRes.json() };
}

test('P3-03 API: licence and finalization append only and the latest row is effective', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const first = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'internal_only', reason: '仅限内网' },
    });
    assert.equal(first.statusCode, 201, first.body);
    const row1 = first.json();
    assert.equal(row1.scope, 'internal_only');
    assert.equal(row1.status, 'active');
    assert.equal(row1.sequence, 1);
    assert.equal(row1.implicit, false);
    assert.equal(row1.reason, '仅限内网');
    assert.ok(row1.id && row1.createdAt);

    const second = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'external_allowed', status: 'revoked', reason: '授权到期' },
    });
    assert.equal(second.statusCode, 201, second.body);
    assert.equal(second.json().sequence, 2);

    const gov = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/governance', headers: auth(ownerAuth.token) })).json();
    assert.equal(gov.licenses.length, 2, 'both rows are kept');
    assert.equal(gov.licenses.filter((row) => row.effective).length, 1, 'exactly one row is effective per revision');
    assert.equal(gov.licenses.find((row) => row.effective).sequence, 2);
    assert.equal(gov.licenses.find((row) => row.effective).status, 'revoked');
    const rev1 = gov.revisions.find((rev) => rev.revisionId === 'ar1');
    assert.equal(rev1.effectiveLicense.status, 'revoked');
    assert.equal(rev1.effectiveLicense.sequence, 2);
    assert.equal(rev1.isFinal, false);
    const rev2 = gov.revisions.find((rev) => rev.revisionId === 'ar2');
    assert.equal(rev2.effectiveLicense.implicit, true, 'a revision with no explicit row keeps the default licence');
    assert.equal(rev2.effectiveLicense.scope, 'external_allowed');
    assert.equal(rev2.effectiveLicense.status, 'active');
    assert.equal(gov.finalRevisionId, null);

    // Finalize ar2, then ar1: generations increase, the latest generation is the final revision.
    const fin1 = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar2/finalize',
      headers: auth(ownerAuth.token), payload: { note: '定稿' },
    });
    assert.equal(fin1.statusCode, 201, fin1.body);
    assert.equal(fin1.json().generation, 1);
    assert.equal(fin1.json().assetRevisionId, 'ar2');
    const fin2 = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/finalize',
      headers: auth(ownerAuth.token), payload: {},
    });
    assert.equal(fin2.statusCode, 201, fin2.body);
    assert.equal(fin2.json().generation, 2);
    const after = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/governance', headers: auth(ownerAuth.token) })).json();
    assert.equal(after.finalRevisionId, 'ar1');
    assert.equal(after.finalGeneration, 2);
    assert.equal(after.finalizations.length, 2);
    assert.equal(after.revisions.find((rev) => rev.revisionId === 'ar1').isFinal, true);
    assert.equal(after.revisions.find((rev) => rev.revisionId === 'ar2').isFinal, false);

    // The project-wide summary agrees with the single-asset view.
    const list = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-governance', headers: auth(ownerAuth.token) })).json();
    const summary = list.assets.find((entry) => entry.assetId === 'a1');
    assert.equal(summary.finalRevisionId, 'ar1');
    assert.equal(summary.finalGeneration, 2);
    assert.equal(summary.revisions.length, 2);

    // The decisions were audited as project events.
    const events = await db.query("SELECT type FROM project_event WHERE project_id = ? AND type IN ('asset.license_changed', 'asset.finalized')", [projectId]);
    assert.equal(events.rows.filter((r) => r.type === 'asset.license_changed').length, 2);
    assert.equal(events.rows.filter((r) => r.type === 'asset.finalized').length, 2);

    // The immutable history still rejects tampering at the database layer.
    await assert.rejects(() => db.query("UPDATE asset_revision_license SET status = 'active' WHERE id = ?", [row1.id]), /append-only|immutable/i);
    await assert.rejects(() => db.query("DELETE FROM asset_finalization WHERE id = ?", [fin1.json().id]), /append-only|immutable/i);

    // Validation: unknown scope / status and a revision from another asset are rejected.
    const badScope = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'everywhere' },
    });
    assert.equal(badScope.statusCode, 400);
    assert.equal(badScope.json().error.code, 'VALIDATION_FAILED');
    const badStatus = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'external_allowed', status: 'paused' },
    });
    assert.equal(badStatus.statusCode, 400);
    const wrongAsset = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/ascene/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'external_allowed' },
    });
    assert.equal(wrongAsset.statusCode, 404);
  } finally {
    await cleanup();
  }
});

test('P3-03 API: a reviewer can read governance but cannot change it, and a non-member sees FORBIDDEN', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth, inject } = ctx;
  try {
    await pricedProject(ctx);
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    const reviewer = await createUserViaApi(inject, 'govreviewer', { password: 'govreviewer-pass-123' });
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + reviewer.id, payload: { role: 'reviewer' } })).statusCode, 201);
    const reviewerAuth = await loginViaApi(app, 'govreviewer', 'govreviewer-pass-123');
    const outsider = await createUserViaApi(inject, 'govoutsider', { password: 'govoutsider-pass-123' });
    const outsiderAuth = await loginViaApi(app, 'govoutsider', 'govoutsider-pass-123');
    const avoided = await createUserViaApi(inject, 'govavoided', { password: 'govavoided-pass-123' });
    void outsider;

    const read = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/governance', headers: auth(reviewerAuth.token) });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().revisions.length, 2);
    const listRead = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-governance', headers: auth(reviewerAuth.token) });
    assert.equal(listRead.statusCode, 200, listRead.body);

    const writeLicense = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(reviewerAuth.token), payload: { scope: 'revoked' },
    });
    assert.equal(writeLicense.statusCode, 403, writeLicense.body);
    assert.equal(writeLicense.json().error.code, 'FORBIDDEN');
    const writeFinal = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/finalize',
      headers: auth(reviewerAuth.token), payload: {},
    });
    assert.equal(writeFinal.statusCode, 403, writeFinal.body);

    const outsiderRead = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/asset-governance', headers: auth(outsiderAuth.token) });
    assert.equal(outsiderRead.statusCode, 403, outsiderRead.body);
    assert.equal(outsiderRead.json().error.code, 'FORBIDDEN');

    // The rejected attempts wrote nothing: no licence row and no finalization row exist.
    const licenses = await db.query('SELECT COUNT(*) AS n FROM asset_revision_license WHERE project_id = ?', [projectId]);
    const finals = await db.query('SELECT COUNT(*) AS n FROM asset_finalization WHERE project_id = ?', [projectId]);
    assert.equal(Number(licenses.rows[0].n), 0);
    assert.equal(Number(finals.rows[0].n), 0);

    // An editor may append a licence decision.
    const editor = await createUserViaApi(inject, 'goveditor', { password: 'goveditor-pass-123' });
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editor.id, payload: { role: 'editor' } })).statusCode, 201);
    const editorAuth = await loginViaApi(app, 'goveditor', 'goveditor-pass-123');
    const written = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(editorAuth.token), payload: { scope: 'internal_only' },
    });
    assert.equal(written.statusCode, 201, written.body);
    assert.equal(written.json().actorUserId, editor.id);
    void avoided;
  } finally {
    await cleanup();
  }
});

test('P3-03 domain: internal_only allows internal routes while revoked blocks every route', async () => {
  const { checkNodeAssetLicences, getEffectiveLicense } = await import('../dist/domain/asset-governance.js');
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await seedShots(db, projectId);
    const write = (payload) => app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload,
    });
    assert.equal((await write({ scope: 'internal_only' })).statusCode, 201);
    const effective = await getEffectiveLicense(db, projectId, 'ar1');
    assert.equal(effective.scope, 'internal_only');
    assert.equal(effective.implicit, false);
    const internalRoute = await checkNodeAssetLicences(db, { projectId, assetRevisionIds: ['ar1'], routeIsExternal: false });
    assert.equal(internalRoute, null, 'internal_only does not block an internal route');
    const externalRoute = await checkNodeAssetLicences(db, { projectId, assetRevisionIds: ['ar1'], routeIsExternal: true });
    assert.equal(externalRoute.code, 'ASSET_LICENSE_EXTERNAL_BLOCKED');
    assert.equal(externalRoute.live, 'internal_only');
    assert.equal(externalRoute.frozen, 'external_allowed');

    assert.equal((await write({ scope: 'internal_only', status: 'revoked' })).statusCode, 201);
    const blockedInternal = await checkNodeAssetLicences(db, { projectId, assetRevisionIds: ['ar1'], routeIsExternal: false });
    assert.equal(blockedInternal.code, 'ASSET_LICENSE_REVOKED', 'revoked blocks even an internal route');
    // A revision in another project is never consulted (no cross-project leakage).
    const foreign = await checkNodeAssetLicences(db, { projectId: 'other-project', assetRevisionIds: ['ar1'], routeIsExternal: true });
    assert.equal(foreign, null);
  } finally {
    await cleanup();
  }
});

test('P3-03 API: internal_only blocks the asset-reading node at dispatch and restoring clears it', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote, confirmation } = await confirmChain(app, ownerAuth.token, projectId, { externalInputs: { characterSheet: 'ar1' } });
    const before = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/dispatch', headers: auth(ownerAuth.token) })).json();
    assert.deepEqual(before.blocked, []);

    const locked = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'internal_only' },
    });
    assert.equal(locked.statusCode, 201, locked.body);
    const after = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/dispatch', headers: auth(ownerAuth.token) })).json();
    assert.ok(after.blocked.length > 0, 'the node reading the asset is blocked');
    const assetNodeKeys = (await db.query("SELECT node_key FROM quote_input WHERE quote_id = ? AND source = 'asset'", [quote.id])).rows.map((r) => r.node_key);
    const assetBlocked = after.blocked.filter((b) => assetNodeKeys.includes(b.nodeKey));
    assert.ok(assetBlocked.length > 0, 'the asset-reading node is located in the blocked list');
    assert.equal(assetBlocked.every((b) => b.code === 'ASSET_LICENSE_EXTERNAL_BLOCKED' && b.field === 'characterSheet' && b.frozen === 'external_allowed' && b.live === 'internal_only'), true, JSON.stringify(assetBlocked));
    assert.equal(assetBlocked.every((b) => typeof b.remedy === 'string' && b.remedy.length > 0), true);
    // Unaffected upstream nodes stay dispatchable; only the asset reader and its dependants are blocked.
    assert.ok(after.dispatchable.some((n) => !assetNodeKeys.includes(n.nodeKey)));
    assert.equal(after.dispatchable.some((n) => assetNodeKeys.includes(n.nodeKey)), false);
    // The hold and the quote are untouched by the block.
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    assert.equal(budget.held, confirmation.amount);

    // Revoking blocks the same node with the stronger code and wins over internal_only.
    const revoked = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'internal_only', status: 'revoked', reason: '下架' },
    });
    assert.equal(revoked.statusCode, 201, revoked.body);
    const strongest = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/dispatch', headers: auth(ownerAuth.token) })).json();
    const revokedBlocked = strongest.blocked.filter((b) => assetNodeKeys.includes(b.nodeKey));
    assert.ok(revokedBlocked.length > 0);
    assert.equal(revokedBlocked.every((b) => b.code === 'ASSET_LICENSE_REVOKED' && b.field === 'characterSheet' && b.live === 'revoked'), true, JSON.stringify(revokedBlocked));

    // Restoring the licence clears the blockage without a new quote.
    const restored = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'external_allowed', status: 'active', reason: '续期' },
    });
    assert.equal(restored.statusCode, 201, restored.body);
    const clean = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/dispatch', headers: auth(ownerAuth.token) })).json();
    assert.deepEqual(clean.blocked, []);
  } finally {
    await cleanup();
  }
});
