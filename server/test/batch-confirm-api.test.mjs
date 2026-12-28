import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-05 batch confirmation API: one frozen quote is confirmed once, in one transaction, which
 * reserves its ceiling, writes the ledger reserve entry and appends the dispatch intent to the
 * outbox. The same idempotency key replays; any moved binding, expired quote or short budget is
 * refused with the located differences instead of running on stale terms.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup(budgetLimit = 100000) {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'owner', { password: 'owner-password-123' });
  const editor = await createUserViaApi(inject, 'editor', { password: 'editor-password-123' });
  const reviewer = await createUserViaApi(inject, 'reviewer', { password: 'reviewer-password-123' });
  const outsider = await createUserViaApi(inject, 'outsider', { password: 'outsider-password-123' });
  const ownerAuth = await loginViaApi(app, 'owner', 'owner-password-123');
  const editorAuth = await loginViaApi(app, 'editor', 'editor-password-123');
  const reviewerAuth = await loginViaApi(app, 'reviewer', 'reviewer-password-123');
  const outsiderAuth = await loginViaApi(app, 'outsider', 'outsider-password-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '暮色信号', template: 'brand_film', aspect: '16:9', budgetLimit },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  for (const [user, role] of [[owner, 'owner'], [editor, 'editor'], [reviewer, 'reviewer']]) {
    const member = await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + user.id, payload: { role } });
    assert.equal(member.statusCode, 201, member.body);
  }
  return { ...ctx, projectId, ownerAuth, editorAuth, reviewerAuth, outsiderAuth, owner, editor, reviewer, outsider };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 2, rateLimitPerMinute: 30,
      apiKey: 'sk-batch-' + Math.random().toString(36).slice(2, 10),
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
    payload: { version: opts.rateVersion ?? 'v1', currency: opts.currency ?? 'CNY', items },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  return { channel: ch, channelId: ch.id, routeId };
}

async function seedShots(db, projectId, prefix = '') {
  const now = new Date().toISOString();
  const p = (name) => prefix + name;
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [p('e1'), projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('sc1'), projectId, p('e1'), 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [p('a1'), projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('ar1'), p('a1'), projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [p('ascene'), projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('sr1'), p('ascene'), projectId, 1, '夜', '', '{}', null, now]);
  for (const [rawId, no] of [['s1', 1], ['s3', 3]]) {
    const id = p(rawId);
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, p('e1'), p('sc1'), no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', [p('b-') + rawId, projectId, id, 'character', p('ar1'), null, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', [p('bs-') + rawId, projectId, id, 'scene', p('sr1'), null, now]);
  }
}

async function createQuote(app, token, projectId, payload = { packageIds: CHAIN }) {
  const res = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: { authorization: 'Bearer ' + token }, payload });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function confirm(app, token, projectId, quoteId, key, extra = {}) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/confirm',
    headers: { authorization: 'Bearer ' + token, ...(key === undefined ? {} : { 'idempotency-key': key }) },
    payload: extra,
  });
}

async function seedPricedProject(ctx) {
  await seedShots(ctx.db, ctx.projectId);
  const derive = await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
  const image = await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
  const video = await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
  return { derive, image, video };
}

test('P2-05 API: one confirmation reserves the whole batch, replays and refuses a second key or another quote', async () => {
  const ctx = await setup();
  const { app, db, inject, cleanup, projectId, ownerAuth } = ctx;
  try {
    await seedPricedProject(ctx);
    const quote = await createQuote(app, ownerAuth.token, projectId, { packageIds: CHAIN, bufferBps: 1000 });
    assert.ok(quote.totalAmount > 0);
    const summed = quote.items.reduce((acc, it) => acc + it.amount, 0);
    assert.equal(quote.totalAmount, summed, 'total is the exact sum of the priced items');
    assert.ok(quote.reserveCeiling > quote.totalAmount);

    const created = await confirm(app, ownerAuth.token, projectId, quote.id, 'batch-key-1', { note: '第一轮确认' });
    assert.equal(created.statusCode, 201, created.body);
    const batch = created.json();
    assert.equal(batch.version, '2026-12-28.p2-05');
    assert.equal(batch.quoteId, quote.id);
    assert.equal(batch.idempotencyKey, 'batch-key-1');
    assert.equal(batch.status, 'held');
    assert.equal(batch.replayed, false);
    assert.equal(batch.amount, quote.reserveCeiling);
    assert.equal(batch.currency, 'CNY');
    assert.equal(batch.quoteDigest, quote.digest);
    assert.equal(batch.skillPlanDigest, quote.skillPlanDigest);
    assert.equal(batch.skillCompileVersion, quote.skillCompileVersion);
    assert.equal(batch.policyVersion, quote.policyVersion);
    assert.equal(batch.permissionVersion, quote.permissionVersion);
    assert.equal(batch.egressPolicy, quote.egressPolicy);
    assert.equal(batch.actorUserId, quote.actorUserId);
    assert.equal(batch.expiresAt, quote.expiresAt);
    assert.equal(batch.nodeCount, quote.nodes.length);
    assert.deepEqual(batch.shotIds, quote.shotIds);
    // Dispatch order: ordinals ascending, each node carries the exact priced route and ceiling.
    const ordinals = batch.nodes.map((n) => n.ordinal);
    assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b));
    for (const node of batch.nodes) {
      const item = quote.items.find((i) => i.nodeKey === node.nodeKey);
      assert.ok(item, 'every node has a priced item: ' + node.nodeKey);
      assert.equal(node.route, item.route);
      assert.equal(node.modelId, item.modelId);
      assert.equal(node.modelVersion, item.modelVersion);
      assert.equal(node.channelId, item.channelId);
      assert.equal(node.region, item.region);
      assert.equal(node.maxStepAmount, item.amount);
    }
    const styleNode = batch.nodes.find((n) => n.nodeKey === 'style:style|project');
    assert.ok(styleNode.inputs.some((e) => e.source === 'project'));
    const boardNode = batch.nodes.find((n) => n.nodeKey.startsWith('board:'));
    assert.ok(boardNode.dependsOn.length > 0, 'board depends on upstream nodes');
    assert.ok(boardNode.inputs.some((e) => e.source === 'skill'));

    // The reservation, the ledger hold and the outbox intent are all committed together.
    assert.equal(batch.outboxIds.length, 1);
    const outbox = await db.query("SELECT id, topic, payload, dedupe_key FROM outbox WHERE topic = 'batch.confirm'");
    assert.equal(outbox.rows.length, 1);
    assert.equal(String(outbox.rows[0].id), batch.outboxIds[0]);
    assert.equal(outbox.rows[0].dedupe_key, 'batch.confirm:' + batch.reservationId + ':2026-12-28.p2-05');
    const payloadText = typeof outbox.rows[0].payload === 'string' ? outbox.rows[0].payload : JSON.stringify(outbox.rows[0].payload);
    const payload = JSON.parse(payloadText);
    assert.equal(payload.quoteId, quote.id);
    assert.equal(payload.quoteDigest, quote.digest);
    assert.equal(payload.reservationId, batch.reservationId);
    assert.equal(payload.nodeCount, batch.nodeCount);
    assert.ok(payload.submitDigest.length === 64);
    assert.ok(!/sk-batch|apiKey|api_key|Bearer/.test(payloadText), 'outbox payload never carries a credential');

    const ledger = await db.query("SELECT entry_type, amount, reservation_id, quote_id FROM ledger_entry WHERE project_id = ?", [projectId]);
    assert.equal(ledger.rows.length, 1);
    assert.equal(ledger.rows[0].entry_type, 'reserve');
    assert.equal(Number(ledger.rows[0].amount), quote.reserveCeiling);
    assert.equal(ledger.rows[0].reservation_id, batch.reservationId);
    assert.equal(ledger.rows[0].quote_id, quote.id);
    assert.equal(batch.budget.held, quote.reserveCeiling);
    assert.equal(batch.budget.committed, quote.reserveCeiling);
    assert.equal(batch.budget.available, 100000 - quote.reserveCeiling);

    const quoteRow = await db.query('SELECT status, reserved_amount FROM quote WHERE id = ?', [quote.id]);
    assert.equal(quoteRow.rows[0].status, 'confirmed');
    assert.equal(Number(quoteRow.rows[0].reserved_amount), quote.reserveCeiling);

    // Replay: the same key returns the same reservation, with no second ledger entry or outbox row.
    const replay = await confirm(app, ownerAuth.token, projectId, quote.id, 'batch-key-1');
    assert.equal(replay.statusCode, 200, replay.body);
    const replayed = replay.json();
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.reservationId, batch.reservationId);
    assert.equal(replayed.amount, batch.amount);
    assert.deepEqual(replayed.outboxIds, batch.outboxIds);
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = ?', [projectId])).rows[0].n, 1);
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [projectId])).rows[0].n, 1);
    assert.equal((await db.query("SELECT COUNT(*) AS n FROM outbox WHERE topic = 'batch.confirm'")).rows[0].n, 1);

    // The same key against another quote is a conflict, never a silent second charge.
    const other = await createQuote(app, ownerAuth.token, projectId);
    const reused = await confirm(app, ownerAuth.token, projectId, other.id, 'batch-key-1');
    assert.equal(reused.statusCode, 409, reused.body);
    assert.equal(reused.json().error.details.code, 'IDEMPOTENCY_KEY_REUSED');

    // A second key against an already confirmed quote is refused too.
    const second = await confirm(app, ownerAuth.token, projectId, quote.id, 'batch-key-2');
    assert.equal(second.statusCode, 409, second.body);
    assert.equal(second.json().error.details.code, 'QUOTE_ALREADY_CONFIRMED');
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = ?', [projectId])).rows[0].n, 1);

    // A reconnecting client restores the batch by key.
    const restored = await app.inject({
      method: 'GET', url: '/v1/projects/' + projectId + '/batch-confirmations/batch-key-1',
      headers: { authorization: 'Bearer ' + ownerAuth.token },
    });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(restored.json().reservationId, batch.reservationId);
    assert.equal(restored.json().replayed, true);
    assert.equal(restored.json().nodes.length, batch.nodeCount);
    assert.deepEqual(restored.json().outboxIds, batch.outboxIds, 'a reconnecting client sees the same dispatch row');

    const missing = await app.inject({
      method: 'GET', url: '/v1/projects/' + projectId + '/batch-confirmations/no-such-key',
      headers: { authorization: 'Bearer ' + ownerAuth.token },
    });
    assert.equal(missing.statusCode, 404, missing.body);
  } finally {
    await cleanup();
  }
});

test('P2-05 API: authority and input checks', async () => {
  const ctx = await setup();
  const { app, cleanup, projectId, ownerAuth, reviewerAuth, outsiderAuth, editorAuth } = ctx;
  try {
    await seedPricedProject(ctx);
    const quote = await createQuote(app, ownerAuth.token, projectId);

    const anonymous = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
      headers: { 'idempotency-key': 'anon' }, payload: {},
    });
    assert.equal(anonymous.statusCode, 401, anonymous.body);

    const reviewer = await confirm(app, reviewerAuth.token, projectId, quote.id, 'rev-1');
    assert.equal(reviewer.statusCode, 403, reviewer.body);
    const outsider = await confirm(app, outsiderAuth.token, projectId, quote.id, 'out-1');
    assert.equal(outsider.statusCode, 403, outsider.body);

    const noKey = await confirm(app, ownerAuth.token, projectId, quote.id, undefined, {});
    assert.equal(noKey.statusCode, 400, noKey.body);
    assert.equal(noKey.json().error.details.code, 'IDEMPOTENCY_KEY_REQUIRED');
    const badNote = await confirm(app, ownerAuth.token, projectId, quote.id, 'note-1', { note: 5 });
    assert.equal(badNote.statusCode, 400, badNote.body);

    const nowhere = await confirm(app, ownerAuth.token, projectId, 'no-such-quote', 'nowhere-1');
    assert.equal(nowhere.statusCode, 404, nowhere.body);

    // The editor has budget_confirm, but the quote was frozen by the owner: the authority snapshot
    // in the quote belongs to that actor, so the editor must get its own quote instead.
    const editor = await confirm(app, editorAuth.token, projectId, quote.id, 'edit-1');
    assert.equal(editor.statusCode, 409, editor.body);
    assert.equal(editor.json().error.details.code, 'ACTOR_MISMATCH');

    // Two users with the same role are still distinct actors: a second editor cannot inherit the
    // first one's frozen authority either.
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    const editor2 = await createUserViaApi(ctx.inject, 'editor2', { password: 'editor2-password-123' });
    const member = await ctx.inject({
      method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editor2.id, payload: { role: 'editor' },
    });
    assert.equal(member.statusCode, 201, member.body);
    const editor2Auth = await loginViaApi(app, 'editor2', 'editor2-password-123');
    assert.equal(ctx.editorAuth.token.length > 0 && editor2Auth.token !== ctx.editorAuth.token, true);
    const sameRole = await confirm(app, editor2Auth.token, projectId, quote.id, 'edit2-1');
    assert.equal(sameRole.statusCode, 409, sameRole.body);
    assert.equal(sameRole.json().error.details.code, 'ACTOR_MISMATCH');

    // The generic quote path must not be able to reserve a frozen graph quote: it would skip the
    // freshness re-check and the outbox intent that the batch endpoint writes.
    const generic = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/budget/confirm',
      headers: { authorization: 'Bearer ' + ownerAuth.token, 'idempotency-key': 'generic-1' },
      payload: { quoteId: quote.id },
    });
    assert.equal(generic.statusCode, 409, generic.body);
    assert.equal(generic.json().error.details.code, 'FROZEN_QUOTE_REQUIRES_BATCH_CONFIRMATION');

    // Nothing was reserved by any refused attempt.
    const n = await ctx.db.query('SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = ?', [projectId]);
    assert.equal(Number(n.rows[0].n), 0);
  } finally {
    await cleanup();
  }
});

test('P2-05 API: expired, cancelled, rate-changed, policy-changed and short-budget quotes are refused with located differences', async () => {
  const ctx = await setup();
  const { app, db, inject, cleanup, projectId, ownerAuth } = ctx;
  try {
    const priced = await seedPricedProject(ctx);

    // Expired quote.
    const expired = await createQuote(app, ownerAuth.token, projectId);
    await db.query("UPDATE quote SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [expired.id]);
    const exp = await confirm(app, ownerAuth.token, projectId, expired.id, 'exp-1');
    assert.equal(exp.statusCode, 409, exp.body);
    assert.equal(exp.json().error.code, 'REQUOTE_REQUIRED');
    assert.ok(exp.json().error.details.differences.some((d) => d.code === 'QUOTE_EXPIRED'));

    // Cancelled quote.
    const cancelled = await createQuote(app, ownerAuth.token, projectId);
    await db.query("UPDATE quote SET status = 'cancelled' WHERE id = ?", [cancelled.id]);
    const can = await confirm(app, ownerAuth.token, projectId, cancelled.id, 'can-1');
    assert.equal(can.statusCode, 409, can.body);
    assert.equal(can.json().error.details.code, 'QUOTE_NOT_OPEN');

    // Rate card publication moves the frozen version.
    const rateQuote = await createQuote(app, ownerAuth.token, projectId);
    const published = await inject({
      method: 'POST', url: '/v1/admin/channels/' + priced.image.channelId + '/rates',
      payload: { version: 'v2', currency: 'CNY', items: [{ operation: 'image.reference', unit: 'image', unitAmount: 9 }] },
    });
    assert.equal(published.statusCode, 201, published.body);
    const rate = await confirm(app, ownerAuth.token, projectId, rateQuote.id, 'rate-1');
    assert.equal(rate.statusCode, 409, rate.body);
    assert.ok(rate.json().error.details.differences.some((d) => d.code === 'RATE_CHANGED'));

    // Project policy change moves policyVersion, egressPolicy, permissionVersion and routes.
    const policyQuote = await createQuote(app, ownerAuth.token, projectId);
    const policy = await inject({
      method: 'PUT', url: '/v1/projects/' + projectId + '/policy',
      headers: { authorization: 'Bearer ' + ownerAuth.token },
      payload: { egressPolicy: 'internal_only' },
    });
    assert.equal(policy.statusCode, 200, policy.body);
    const pol = await confirm(app, ownerAuth.token, projectId, policyQuote.id, 'pol-1');
    assert.equal(pol.statusCode, 409, pol.body);
    const polCodes = pol.json().error.details.differences.map((d) => d.code);
    assert.ok(polCodes.includes('POLICY_CHANGED'));
    assert.ok(polCodes.includes('EGRESS_POLICY_CHANGED'));
    assert.ok(polCodes.includes('PERMISSION_CHANGED'));
    assert.ok(polCodes.includes('ROUTE_CHANGED'));

    // Short budget: a manual adjustment eats the remaining budget, the quote is blocked with
    // BUDGET_CHANGED (expected = reserveCeiling, actual = available) and nothing is reserved.
    const budgetCtx = await setup(5000);
    try {
      await seedShots(budgetCtx.db, budgetCtx.projectId, 'b-');
      await priceRoute(budgetCtx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
      await priceRoute(budgetCtx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
      await priceRoute(budgetCtx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
      const quote = await createQuote(budgetCtx.app, budgetCtx.ownerAuth.token, budgetCtx.projectId);
      assert.ok(quote.reserveCeiling <= 5000);
      // Leave one minor unit less than the reserve ceiling available: the quote now no longer fits.
      const adjust = await budgetCtx.inject({
        method: 'POST', url: '/v1/projects/' + budgetCtx.projectId + '/ledger',
        payload: { entryType: 'adjust', amount: 5000 - (quote.reserveCeiling - 1), note: 'other work' },
      });
      assert.equal(adjust.statusCode, 201, adjust.body);
      const short = await confirm(budgetCtx.app, budgetCtx.ownerAuth.token, budgetCtx.projectId, quote.id, 'short-1');
      assert.equal(short.statusCode, 409, short.body);
      assert.equal(short.json().error.code, 'REQUOTE_REQUIRED');
      const diff = short.json().error.details.differences.find((d) => d.code === 'BUDGET_CHANGED');
      assert.ok(diff, JSON.stringify(short.json().error.details));
      assert.equal(diff.expected, quote.reserveCeiling);
      const nowBudget = await budgetCtx.inject({
        method: 'GET', url: '/v1/projects/' + budgetCtx.projectId + '/budget',
        headers: { authorization: 'Bearer ' + budgetCtx.ownerAuth.token },
      });
      assert.equal(nowBudget.statusCode, 200, nowBudget.body);
      assert.equal(diff.actual, nowBudget.json().available);
      assert.ok(nowBudget.json().available < quote.reserveCeiling);
      const rows = await budgetCtx.db.query('SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = ?', [budgetCtx.projectId]);
      assert.equal(Number(rows.rows[0].n), 0);
    } finally {
      await budgetCtx.cleanup();
    }
  } finally {
    await cleanup();
  }
});

test('P2-05 API: concurrent double-click with the same key reserves once', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await seedPricedProject(ctx);
    const quote = await createQuote(app, ownerAuth.token, projectId);
    const [a, b] = await Promise.all([
      confirm(app, ownerAuth.token, projectId, quote.id, 'double-click'),
      confirm(app, ownerAuth.token, projectId, quote.id, 'double-click'),
    ]);
    assert.ok([200, 201].includes(a.statusCode), a.body);
    assert.ok([200, 201].includes(b.statusCode), b.body);
    assert.equal(a.json().reservationId, b.json().reservationId);
    assert.deepEqual([a.json().replayed, b.json().replayed].sort(), [false, true]);
    // Both callers see the same dispatch intent, whichever one created it.
    assert.deepEqual(a.json().outboxIds, b.json().outboxIds);
    assert.equal(a.json().outboxIds.length, 1);
    const reservations = await db.query('SELECT COUNT(*) AS n FROM budget_reservation WHERE project_id = ?', [projectId]);
    assert.equal(Number(reservations.rows[0].n), 1);
    const ledger = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [projectId]);
    assert.equal(Number(ledger.rows[0].n), 1);
    const outbox = await db.query("SELECT COUNT(*) AS n FROM outbox WHERE topic = 'batch.confirm'");
    assert.equal(Number(outbox.rows[0].n), 1);
  } finally {
    await cleanup();
  }
});
