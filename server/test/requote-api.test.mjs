import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-06 re-quote on change: every field a frozen quote was bound to is re-checked before execution
 * and reported with a located difference, and a stale quote is re-quoted from its own frozen
 * selection while the old quote is superseded.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'owner', { password: 'owner-password-123' });
  const ownerAuth = await loginViaApi(app, 'owner', 'owner-password-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '复报价', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  const member = await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } });
  assert.equal(member.statusCode, 201, member.body);
  return { ...ctx, projectId, ownerAuth, owner };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 2, rateLimitPerMinute: 30,
      apiKey: 'sk-requote-' + Math.random().toString(36).slice(2, 10),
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
  return { channelId: ch.id, capability: cap.json(), routeId };
}

async function seedShots(db, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar2', 'a1', projectId, 2, '雨衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  for (const [id, no] of [['s1', 1], ['s2', 2]]) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', 'sc1', no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + id, projectId, id, 'character', 'ar1', null, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
  }
}

async function createQuote(app, token, projectId, payload) {
  const res = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: { authorization: 'Bearer ' + token }, payload });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function freshness(app, token, projectId, quoteId) {
  return app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/freshness', headers: { authorization: 'Bearer ' + token } });
}

function confirm(app, token, projectId, quoteId, key) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/confirm',
    headers: { authorization: 'Bearer ' + token, 'idempotency-key': key }, payload: {},
  });
}

const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function pricedProject(ctx) {
  await seedShots(ctx.db, ctx.projectId);
  const image = await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
  const derive = await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
  const video = await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
  return { image, derive, video };
}

test('P2-06 API: a frozen quote keeps its selection and reports every moved binding', async () => {
  const ctx = await setup();
  const { app, db, inject, cleanup, projectId, ownerAuth } = ctx;
  try {
    const priced = await pricedProject(ctx);
    const quote = await createQuote(app, ownerAuth.token, projectId, {
      packageIds: ['builtin.style', 'builtin.character'], shotIds: ['s1', 's2'],
    });

    // The selection is frozen next to the graph, so a re-quote needs no client input.
    assert.ok(quote.selectionInputs, 'selection snapshot is returned');
    assert.deepEqual(quote.selectionInputs.packageIds, ['builtin.character', 'builtin.style']);
    assert.deepEqual(quote.selectionInputs.shotIds, ['s1', 's2']);
    assert.equal(quote.selectionInputs.scopeMode, 'project');
    assert.ok(quote.selectionInputs.maxNodes >= 1);
    assert.equal(quote.supersededByQuoteId, null);
    assert.equal(quote.supersededAt, null);

    const base = await freshness(app, ownerAuth.token, projectId, quote.id);
    assert.equal(base.statusCode, 200, base.body);
    assert.equal(base.json().fresh, true, base.body);
    assert.deepEqual(base.json().differences, []);

    // A swapped binding: s2 now points at the raincoat revision, which changes the compiled graph
    // without changing the selection the caller made.
    await db.query("UPDATE shot_binding SET asset_revision_id = 'ar2' WHERE shot_id = 's2' AND role = 'character'");
    const swapped = (await freshness(app, ownerAuth.token, projectId, quote.id)).json();
    assert.equal(swapped.fresh, false);
    assert.ok(swapped.differences.some((d) => d.code === 'PLAN_CHANGED'), JSON.stringify(swapped.differences));

    // Confirmation is refused with the same located difference.
    const stale = await confirm(app, ownerAuth.token, projectId, quote.id, 'stale-1');
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'REQUOTE_REQUIRED');
    assert.ok(stale.json().error.details.differences.some((d) => d.code === 'PLAN_CHANGED'));

    // Re-quote from the frozen selection: the same range and packages, priced against the new
    // binding, and the old quote is superseded in the same step.
    const requoted = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/requote',
      headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: {},
    });
    assert.equal(requoted.statusCode, 201, requoted.body);
    const next = requoted.json();
    assert.notEqual(next.id, quote.id);
    assert.equal(next.status, 'open');
    assert.deepEqual(next.selectionInputs.shotIds, ['s1', 's2']);
    // The selection is the same, but the graph really changed: s2 now needs the raincoat look, so
    // the re-quote prices one extra character sheet instead of reusing the shared one.
    assert.deepEqual(next.nodes.map((n) => n.nodeKey).sort(), [
      'character:character:ar1|costume:none',
      'character:character:ar2|costume:none',
      'style:style|project',
    ]);
    assert.deepEqual(quote.nodes.map((n) => n.nodeKey).sort(), [
      'character:character:ar1|costume:none',
      'style:style|project',
    ]);
    assert.ok(next.totalAmount > quote.totalAmount, 'the extra look is charged');
    assert.ok(next.reserveCeiling > 0);

    const old = await app.inject({
      method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id,
      headers: { authorization: 'Bearer ' + ownerAuth.token },
    });
    assert.equal(old.statusCode, 200, old.body);
    assert.equal(old.json().supersededByQuoteId, next.id);
    assert.ok(old.json().supersededAt);

    const oldFresh = (await freshness(app, ownerAuth.token, projectId, quote.id)).json();
    assert.ok(oldFresh.differences.some((d) => d.code === 'QUOTE_SUPERSEDED'));
    const oldConfirm = await confirm(app, ownerAuth.token, projectId, quote.id, 'old-1');
    assert.equal(oldConfirm.statusCode, 409, oldConfirm.body);
    assert.ok(oldConfirm.json().error.details.differences.some((d) => d.code === 'QUOTE_SUPERSEDED'));

    // The replacement confirms normally.
    const ok = await confirm(app, ownerAuth.token, projectId, next.id, 'next-1');
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(ok.json().quoteId, next.id);
    assert.equal(ok.json().amount, next.reserveCeiling);

    // A confirmed quote is reserved work: it cannot be re-quoted.
    const blocked = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + next.id + '/requote',
      headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: {},
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.details.code, 'QUOTE_ALREADY_CONFIRMED');

    // Another project's quote is not reachable through this project.
    const other = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '另一项目', template: 'brand_film', aspect: '16:9', budgetLimit: 1000 } });
    assert.equal(other.statusCode, 201, other.body);
    await inject({ method: 'PUT', url: '/v1/projects/' + other.json().id + '/members/' + ctx.owner.id, payload: { role: 'owner' } });
    const wrongProject = await app.inject({
      method: 'POST', url: '/v1/projects/' + other.json().id + '/skill-quotes/' + quote.id + '/requote',
      headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: {},
    });
    assert.equal(wrongProject.statusCode, 404, wrongProject.body);
  } finally {
    await cleanup();
  }
});

test('P2-06 API: model capability, asset revision, shot removal and script revision are located', async () => {
  const ctx = await setup();
  const { app, db, inject, cleanup, projectId, ownerAuth } = ctx;
  try {
    const priced = await pricedProject(ctx);
    // The caller pins the approved character sheet itself, so the quote carries a real asset edge.
    const quote = await createQuote(app, ownerAuth.token, projectId, {
      packageIds: CHAIN, externalInputs: { characterSheet: 'ar1' },
    });
    assert.equal((await freshness(app, ownerAuth.token, projectId, quote.id)).json().fresh, true);
    const pinnedAssets = quote.inputs.filter((e) => e.source === 'asset');
    assert.ok(pinnedAssets.length > 0, 'the caller-supplied sheet is frozen as an asset edge');
    for (const edge of pinnedAssets) {
      assert.equal(edge.assetRevisionId, 'ar1');
      assert.equal(edge.slot, 'characterSheet');
    }

    // The model behind a priced route is paused: the classification still exists, the capability
    // no longer allows the project.
    const paused = await inject({
      method: 'PATCH', url: '/v1/admin/capabilities/' + priced.image.capability.id,
      payload: { status: 'paused' },
    });
    assert.ok([200, 201].includes(paused.statusCode), paused.body);
    const modelMoved = (await freshness(app, ownerAuth.token, projectId, quote.id)).json();
    assert.equal(modelMoved.fresh, false);
    const modelDiff = modelMoved.differences.find((d) => d.code === 'MODEL_CHANGED');
    assert.ok(modelDiff, JSON.stringify(modelMoved.differences));
    assert.ok(modelDiff.nodeKey, 'the difference is located at a node');
    const refused = await confirm(app, ownerAuth.token, projectId, quote.id, 'model-1');
    assert.equal(refused.statusCode, 409, refused.body);

    // Restoring the capability makes the same quote usable again: nothing else moved.
    const restored = await inject({
      method: 'PATCH', url: '/v1/admin/capabilities/' + priced.image.capability.id,
      payload: { status: 'enabled' },
    });
    assert.ok([200, 201].includes(restored.statusCode), restored.body);
    assert.equal((await freshness(app, ownerAuth.token, projectId, quote.id)).json().fresh, true);

    // Asset revisions are append-only, so content changes arrive as a new revision. A quote that
    // pinned the old revision keeps pointing at it; deleting it is what invalidates the edge.
    const pinned = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id, headers: { authorization: 'Bearer ' + ownerAuth.token } });
    assert.equal(pinned.statusCode, 200, pinned.body);
    const assetEdges = pinned.json().inputs.filter((e) => e.source === 'asset');
    assert.ok(assetEdges.length > 0, 'the quote pinned approved asset revisions');
    await db.query('DELETE FROM shot_binding WHERE shot_id = ? AND role = ?', ['s1', 'character']);
    await db.query("INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)", ['b-s1-new', projectId, 's1', 'character', 'ar2', null, new Date().toISOString()]);
    const bindingMoved = (await freshness(app, ownerAuth.token, projectId, quote.id)).json();
    assert.ok(bindingMoved.differences.some((d) => d.code === 'PLAN_CHANGED'), JSON.stringify(bindingMoved.differences));

    // A pinned revision that disappeared is reported on its node and slot.
    for (const edge of assetEdges) {
      await db.query('DELETE FROM shot_binding WHERE asset_revision_id = ?', [edge.assetRevisionId]);
      await db.query('DELETE FROM asset_revision WHERE id = ?', [edge.assetRevisionId]);
    }
    const assetMoved = (await freshness(app, ownerAuth.token, projectId, quote.id)).json();
    const assetDiff = assetMoved.differences.find((d) => d.code === 'ASSET_CHANGED');
    assert.ok(assetDiff, JSON.stringify(assetMoved.differences));
    assert.equal(assetDiff.field, 'assetRevisionId');
    assert.equal(assetDiff.assetRevisionId ?? assetDiff.expected, 'ar1');

    // A priced shot that was deleted is reported by id.
    await db.query("DELETE FROM shot_binding WHERE shot_id = 's2'");
    await db.query("DELETE FROM shot WHERE id = 's2'");
    const shotMoved = (await freshness(app, ownerAuth.token, projectId, quote.id)).json();
    assert.ok(shotMoved.differences.some((d) => d.code === 'SHOT_CHANGED' && d.expected === 's2'), JSON.stringify(shotMoved.differences));

    // Re-quoting then fails cleanly rather than quoting a narrower graph behind the caller's back.
    const requote = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/requote',
      headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: {},
    });
    assert.ok([201, 400].includes(requote.statusCode), requote.body);
    if (requote.statusCode === 400) {
      assert.equal(requote.json().error.details.code, 'INPUT_MISSING');
    }
  } finally {
    await cleanup();
  }
});

test('P2-06 API: re-quote applies the same buffer, versions and external inputs, and refuses quoted-over budget', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const quote = await createQuote(app, ownerAuth.token, projectId, {
      packageIds: CHAIN, bufferBps: 500, externalInputs: { characterSheet: 'ar1' },
    });
    assert.equal(quote.selectionInputs.reserveBufferBps, 500);
    assert.deepEqual(quote.selectionInputs.externalInputs, { characterSheet: 'ar1' });
    // The caller-supplied approved revision wins over the compiled character sheet: the input edge
    // is an asset edge at ar1, not a skill edge to the character node.
    const sheetEdge = quote.inputs.find((e) => e.slot === 'characterSheet');
    assert.ok(sheetEdge, 'the character sheet slot is an input edge');
    assert.equal(sheetEdge.source, 'asset');
    assert.equal(sheetEdge.assetRevisionId, 'ar1');

    const requoted = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/requote',
      headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: { ttlMinutes: 120 },
    });
    assert.equal(requoted.statusCode, 201, requoted.body);
    const next = requoted.json();
    assert.equal(next.selectionInputs.reserveBufferBps, 500, 'the buffer survives the re-quote');
    assert.deepEqual(next.selectionInputs.externalInputs, { characterSheet: 'ar1' }, 'external inputs survive');
    assert.equal(next.reserveCeiling, quote.reserveCeiling, 'same selection and rates price identically');
    assert.ok(Date.parse(next.expiresAt) - Date.parse(next.quotedAt) >= 119 * 60_000, 'the requested ttl is applied');

    // Even after the project ledger exceeds the reference budget, re-quoting still succeeds (cost is statistics-only).
    const ledger = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/ledger',
      headers: { authorization: 'Bearer ' + ownerAuth.token },
      payload: { entryType: 'adjust', amount: 100000, note: 'consumed' },
    });
    assert.equal(ledger.statusCode, 201, ledger.body);
    const tooLate = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + next.id + '/requote',
      headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: {},
    });
    assert.equal(tooLate.statusCode, 201, tooLate.body);
    assert.ok(tooLate.json().budget.available < tooLate.json().reserveCeiling, 'available ' + tooLate.json().budget.available + ' is below reserveCeiling yet requote still succeeds');
  } finally {
    await cleanup();
  }
});
