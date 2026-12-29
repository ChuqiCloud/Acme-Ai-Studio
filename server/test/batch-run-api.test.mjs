import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-07 batch dispatch and progress: a confirmed quote becomes one batch, nodes are scheduled in
 * dependency order, a failure blocks only its dependants while successful candidates are kept, a
 * re-dispatch enqueues nothing twice, and cancelling stops only work that has not been submitted
 * (with no refund promise).
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'browner', { password: 'browner-pass-123' });
  const ownerAuth = await loginViaApi(app, 'browner', 'browner-pass-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '批次运行', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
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
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-batchrun-' + Math.random().toString(36).slice(2, 10),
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
  return { channelId: ch.id };
}

async function seedShots(db, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  for (const [id, no] of [['s1', 1]]) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', 'sc1', no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + id, projectId, id, 'character', 'ar1', null, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
  }
}

async function pricedProject(ctx) {
  await seedShots(ctx.db, ctx.projectId);
  await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
  await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
  await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
}

function auth(token) { return { authorization: 'Bearer ' + token }; }

async function confirmedChain(app, token, projectId, payload = {}) {
  const quoteRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(token),
    payload: { packageIds: CHAIN, ttlMinutes: 30, ...payload },
  });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();
  const confRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
    headers: { ...auth(token), 'idempotency-key': 'br-' + quote.id }, payload: {},
  });
  assert.equal(confRes.statusCode, 201, confRes.body);
  return { quote, confirmation: confRes.json() };
}

function startBatch(app, token, projectId, quoteId) {
  return app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/batch', headers: auth(token), payload: {} });
}

function settle(app, token, projectId, batchId, nodeKey, payload) {
  return app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/batches/' + batchId + '/nodes/' + encodeURIComponent(nodeKey) + '/settle', headers: auth(token), payload });
}

test('P2-07 API: a confirmed batch schedules in dependency order and reports整批 progress', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote, confirmation } = await confirmedChain(app, ownerAuth.token, projectId);
    const started = await startBatch(app, ownerAuth.token, projectId, quote.id);
    assert.equal(started.statusCode, 201, started.body);
    const batch = started.json();
    assert.equal(batch.version, '2026-12-28.p2-07');
    assert.equal(batch.status, 'running');
    assert.equal(batch.total, confirmation.nodes.length);
    assert.equal(batch.reservationId, confirmation.reservationId);
    assert.equal(batch.nodes.length, batch.total);
    // Only roots are ready; anything with a frozen dependency waits.
    const ready = batch.nodes.filter((n) => n.state === 'submitting');
    const waiting = batch.nodes.filter((n) => n.state === 'pending');
    assert.ok(ready.length > 0, 'a root node was dispatched');
    assert.ok(waiting.length > 0, 'a dependent node waits');
    assert.equal(ready.every((n) => n.dependsOn.length === 0), true, 'only roots are ready');
    assert.equal(waiting.every((n) => n.dependsOn.length > 0), true, 'every waiting node has a dependency');
    // A ready node got exactly one queued job; a pending one got none.
    for (const node of ready) assert.ok(node.jobId, 'a ready node has a job: ' + node.nodeKey);
    for (const node of waiting) assert.equal(node.jobId, null, 'a waiting node has no job yet: ' + node.nodeKey);
    const jobs = await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId]);
    assert.equal(Number(jobs.rows[0].n), ready.length, 'one job per ready node, not one per node');
    // Output ordinals and shot bindings survive the dispatch so a candidate can be written back.
    assert.equal(batch.nodes.some((n) => n.outputSlot === 'boardFrame'), true);
    assert.equal(batch.nodes.every((n) => typeof n.outputIndex === 'number'), true);

    // Re-dispatching the same quote reads the same batch and enqueues nothing.
    const again = await startBatch(app, ownerAuth.token, projectId, quote.id);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().batchId, batch.batchId);
    const jobs2 = await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId]);
    assert.equal(Number(jobs2.rows[0].n), ready.length, 'a re-dispatch enqueues no duplicate job');
    const batches = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches', headers: auth(ownerAuth.token) })).json().batches;
    assert.equal(batches.length, 1, 'one quote owns one batch');
  } finally {
    await cleanup();
  }
});

test('P2-07 API: a failed node blocks only its dependants and keeps the successful candidates', async () => {
  const ctx = await setup();
  const { app, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote } = await confirmedChain(app, ownerAuth.token, projectId);
    const batch = (await startBatch(app, ownerAuth.token, projectId, quote.id)).json();
    const batchId = batch.batchId;
    // Settle the whole chain successfully, one node at a time, in a dependency-safe order.
    let current = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batchId, headers: auth(ownerAuth.token) })).json();
    let guard = 0;
    while (current.nodes.some((n) => n.state === 'submitting') && guard < 40) {
      guard += 1;
      const next = current.nodes.find((n) => n.state === 'submitting');
      const res = await settle(app, ownerAuth.token, projectId, batchId, next.nodeKey, {
        state: 'succeeded', resultRef: 'media/' + next.nodeKey, resultChecksum: 'a'.repeat(64),
      });
      assert.equal(res.statusCode, 200, res.body);
      current = res.json();
    }
    assert.equal(current.status, 'completed');
    assert.equal(current.produced, current.total);
    assert.equal(current.progress, 1);
    assert.equal(current.completedAt !== null, true);

    // A second batch over the same graph, where the storyboard (board) fails: its video must block,
    // the unrelated style/brief nodes must still finish, and a produced candidate is kept.
    const second = await confirmedChain(app, ownerAuth.token, projectId, { externalInputs: { characterSheet: 'ar1' } });
    const b2 = (await startBatch(app, ownerAuth.token, projectId, second.quote.id)).json();
    let state = b2;
    guard = 0;
    while (guard < 40) {
      guard += 1;
      const ready = state.nodes.find((n) => n.state === 'submitting');
      if (ready === undefined) break;
      const failing = ready.skillPackageId === 'builtin.board';
      const res = await settle(app, ownerAuth.token, projectId, state.batchId, ready.nodeKey, failing
        ? { state: 'failed', errorCode: 'VENDOR_REJECTED' }
        : { state: 'succeeded', resultRef: 'media/' + ready.nodeKey, resultChecksum: 'b'.repeat(64) });
      assert.equal(res.statusCode, 200, res.body);
      state = res.json();
    }
    assert.equal(state.status, 'partial', 'a mixed outcome is partial, not failed: ' + JSON.stringify(state.counts));
    assert.ok(state.produced > 0, 'the successful candidates are kept');
    const motion = state.nodes.filter((n) => n.skillPackageId === 'builtin.motion');
    assert.ok(motion.length > 0, 'the video nodes exist');
    assert.equal(motion.every((n) => n.state === 'blocked'), true, 'the video is blocked, not failed: ' + JSON.stringify(motion.map((n) => [n.nodeKey, n.state])));
    assert.equal(motion.every((n) => typeof n.blockedReason === 'string' && n.blockedReason.startsWith('DEPENDENCY_NOT_AVAILABLE')), true);
    assert.equal(motion.every((n) => n.jobId === null), true, 'a blocked node never got a job');
    assert.equal(state.nodes.filter((n) => n.state === 'succeeded').every((n) => n.resultRef !== null), true, 'produced nodes keep their result reference');
    // Settling a succeeded node again is a no-op, and a blocked node cannot be resettled.
    const produced = state.nodes.find((n) => n.state === 'succeeded');
    const dup = await settle(app, ownerAuth.token, projectId, state.batchId, produced.nodeKey, { state: 'failed', errorCode: 'LATE' });
    assert.equal(dup.statusCode, 200, dup.body);
    const dupState = dup.json();
    assert.equal(dupState.nodes.find((n) => n.nodeKey === produced.nodeKey).state, 'succeeded', 'a duplicate report cannot withdraw a produced candidate');
    const blockedRes = await settle(app, ownerAuth.token, projectId, state.batchId, motion[0].nodeKey, { state: 'succeeded', resultRef: 'x' });
    assert.equal(blockedRes.statusCode, 409, blockedRes.body);
    assert.equal(blockedRes.json().error.details.code, 'BATCH_NODE_SETTLED');
  } finally {
    await cleanup();
  }
});

test('P2-07 API: cancelling stops only unsubmitted work, keeps produced candidates and promises no refund', async () => {
  const ctx = await setup();
  const { app, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote, confirmation } = await confirmedChain(app, ownerAuth.token, projectId);
    const batch = (await startBatch(app, ownerAuth.token, projectId, quote.id)).json();
    const batchId = batch.batchId;
    // Finish one root so a candidate exists, then cancel the rest.
    const root = batch.nodes.find((n) => n.state === 'submitting');
    const settled = (await settle(app, ownerAuth.token, projectId, batchId, root.nodeKey, {
      state: 'succeeded', resultRef: 'media/' + root.nodeKey, resultChecksum: 'c'.repeat(64),
    })).json();
    assert.equal(settled.nodes.find((n) => n.nodeKey === root.nodeKey).state, 'succeeded');
    const cancelled = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/batches/' + batchId + '/cancel', headers: auth(ownerAuth.token), payload: {} });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    const result = cancelled.json();
    // Work already submitted to a vendor is reported as still running, never claimed as stopped.
    assert.equal(result.cancelledNodes.every((key) => key !== root.nodeKey), true, 'a produced node is never cancelled');
    assert.equal(result.leftRunning.length > 0, true, 'submitted nodes are left running');
    assert.equal(result.nodes.find((n) => n.nodeKey === root.nodeKey).state, 'succeeded', 'the produced candidate survives the cancellation');
    for (const key of result.leftRunning) {
      const node = result.nodes.find((n) => n.nodeKey === key);
      assert.notEqual(node.state, 'cancelled', 'a submitted node is not marked cancelled');
    }
    for (const key of result.cancelledNodes) {
      assert.equal(result.nodes.find((n) => n.nodeKey === key).state, 'cancelled');
    }
    // Cancelling never refunds: the hold is exactly what confirmation reserved.
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    assert.equal(budget.held, confirmation.amount, 'cancellation writes no refund');
    const reservations = await cleanupCheck(ctx, confirmation.reservationId);
    assert.equal(reservations.status, 'held');
    assert.equal(reservations.settledAmount, null);
  } finally {
    await cleanup();
  }
});

async function cleanupCheck(ctx, reservationId) {
  const row = await ctx.db.query('SELECT status, settled_amount FROM budget_reservation WHERE id = ?', [reservationId]);
  return { status: row.rows[0].status, settledAmount: row.rows[0].settled_amount };
}

test('P2-07 API: an unconfirmed quote has no batch, a non-member sees nothing and the schema keeps a succeeded node final', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth, inject } = ctx;
  try {
    await pricedProject(ctx);
    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(ownerAuth.token),
      payload: { packageIds: CHAIN },
    });
    const openQuote = quoteRes.json();
    const refused = await startBatch(app, ownerAuth.token, projectId, openQuote.id);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error.details.code, 'QUOTE_NOT_CONFIRMED');
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    await createUserViaApi(inject, 'brout', { password: 'brout-pass-123' });
    const outsider = await loginViaApi(app, 'brout', 'brout-pass-123');
    const denied = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches', headers: auth(outsider.token) });
    assert.equal(denied.statusCode, 403, denied.body);
    // The database itself refuses to reopen a succeeded node, so a lost worker cannot erase output.
    const row = await db.query('SELECT id FROM project LIMIT 1');
    assert.equal(row.rows.length, 1);
    await db.query('INSERT INTO batch (id, project_id, quote_id, status, total_nodes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['bt-x', projectId, openQuote.id, 'running', 1, new Date().toISOString(), new Date().toISOString()]);
    await db.query('INSERT INTO batch_node (batch_id, node_key, project_id, ordinal, skill_package_id, skill_release_id, skill_version, output_slot, output_index, max_step_amount, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['bt-x', 'n1', projectId, 0, 'builtin.board', 'rel', '1.0.0', 'boardFrame', 0, 100, 'succeeded', new Date().toISOString(), new Date().toISOString()]);
    await assert.rejects(
      () => db.query("UPDATE batch_node SET state = 'cancelled' WHERE batch_id = ? AND node_key = ?", ['bt-x', 'n1']),
      /immutable: a settled batch node cannot change state/,
    );
    // A batch is one per quote: the unique key refuses a second batch for the same quote.
    await assert.rejects(
      () => db.query('INSERT INTO batch (id, project_id, quote_id, status, total_nodes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['bt-y', projectId, openQuote.id, 'running', 0, new Date().toISOString(), new Date().toISOString()]),
      /UNIQUE|batch_quote_unique/i,
    );
  } finally {
    await cleanup();
  }
});