import test from 'node:test';
import assert from 'node:assert/strict';
import { JobWorker } from '../dist/domain/worker.js';
import { claimNextJob, markJobAccepted, markJobCollecting, finishJob } from '../dist/domain/jobs.js';
import { repairStrandedBatchNodes } from '../dist/domain/batch-run.js';
import { appendOutbox } from '../dist/domain/outbox.js';

/**
 * P2-07 worker mirror: a job that reaches a terminal state settles the batch node that owns it, so
 * a batch never stays `submitting` after its job is done. A failed node blocks only its dependants,
 * a succeeded node keeps its private result, and a crash between the job write and the mirror is
 * repaired by the next recovery pass.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'bwowner', { password: 'bwowner-pass-123' });
  const ownerAuth = await loginViaApi(app, 'bwowner', 'bwowner-pass-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '批次回写', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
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
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-batchworker-' + Math.random().toString(36).slice(2, 10),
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

async function confirmedBatch(app, token, projectId, opts = {}) {
  const quoteRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(token),
    payload: { packageIds: CHAIN, ttlMinutes: 30, ...(opts.externalInputs === undefined ? {} : { externalInputs: opts.externalInputs }) },
  });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();
  const confRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
    headers: { ...auth(token), 'idempotency-key': 'bw-' + quote.id }, payload: {},
  });
  assert.equal(confRes.statusCode, 201, confRes.body);
  const batchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: auth(token), payload: {} });
  assert.equal(batchRes.statusCode, 201, batchRes.body);
  return batchRes.json();
}

function stubAdapter() {
  return {
    async submit(job) { return { kind: 'accepted', remoteId: 'remote-' + job.id }; },
    async poll(remoteId) { return { kind: 'done', downloadUrl: 'https://vendor.example.com/result/' + remoteId }; },
    async collect(input) {
      return { kind: 'collected', artifact: { ref: 'private://jobs/' + input.jobId, checksum: 'c'.repeat(64) } };
    },
  };
}

function makeWorker(db, adapter) {
  return new JobWorker({
    database: db,
    workerId: 'worker-batch',
    adapter,
    leaseMs: 10_000,
    pollDelayMs: 0,
    pollBackoffMs: 500,
    retryBaseMs: 1000,
    collectRetryBaseMs: 1000,
    maxAttempts: 5,
  });
}

async function readBatch(app, token, projectId, batchId) {
  const res = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batchId, headers: auth(token) });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

test('P2-07 worker: a finished job settles its batch node and the next node is scheduled', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const batch = await confirmedBatch(app, ownerAuth.token, projectId);
    const batchId = batch.batchId;
    // Fail nothing: drive the whole batch through the worker until no job is left.
    const worker = makeWorker(db, stubAdapter());
    const run = await worker.runUntilIdle(80);
    assert.ok(run.processed > 0, 'the worker processed jobs');

    const final = await readBatch(app, ownerAuth.token, projectId, batchId);
    assert.equal(final.status, 'completed', JSON.stringify(final.counts));
    assert.equal(final.produced, final.total, 'every node produced a candidate');
    assert.equal(final.pending, 0, 'no node is left submitting or ready');
    for (const node of final.nodes) {
      assert.equal(node.state, 'succeeded', node.nodeKey + ' should be succeeded');
      assert.ok(node.resultRef && node.resultRef.startsWith('private://jobs/'), 'resultRef is the private reference: ' + node.nodeKey);
      assert.match(node.resultChecksum, /^[a-f0-9]{64}$/);
    }
    // P3-11: one job per output unit. character sheet = 4 units, scene = 2, the rest 1 each.
    const unitJobs = await db.query('SELECT job_id, state, result_ref, result_checksum FROM batch_node_job WHERE batch_id = ? ORDER BY node_key, unit_index', [batchId]);
    assert.equal(unitJobs.rows.length, 10, 'one job per output unit');
    assert.equal(unitJobs.rows.every((r) => r.state === 'succeeded'), true);
    const jobs = await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId]);
    assert.equal(Number(jobs.rows[0].n), 10, 'one job per output unit');
    // The node result is its first unit's job result, and every unit produced an artifact.
    for (const node of final.nodes) {
      const job = await db.query('SELECT state, result_ref, result_checksum FROM job WHERE id = ?', [node.jobId]);
      assert.equal(job.rows[0].state, 'succeeded');
      assert.equal(job.rows[0].result_ref, node.resultRef);
      assert.equal(job.rows[0].result_checksum, node.resultChecksum);
    }
    const lineage = await db.query('SELECT COUNT(*) AS n FROM artifact_lineage WHERE batch_id = ?', [batchId]);
    assert.equal(Number(lineage.rows[0].n), 10, 'every unit registered an artifact');
  } finally {
    await cleanup();
  }
});

test('P2-07 worker: a failed job settles the node, blocks its dependants and keeps the rest', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const batch = await confirmedBatch(app, ownerAuth.token, projectId);
    const batchId = batch.batchId;
    // The storyboard node (board) fails; every other node succeeds.
    const adapter = {
      async submit(job) { return { kind: 'accepted', remoteId: 'remote-' + job.id }; },
      async poll(remoteId) {
        const jobId = remoteId.replace('remote-', '');
        const node = await db.query('SELECT skill_package_id FROM batch_node WHERE job_id = ?', [jobId]);
        if (node.rows[0]?.skill_package_id === 'builtin.board') {
          return { kind: 'failed', code: 'VENDOR_REJECTED', message: 'storyboard rejected' };
        }
        return { kind: 'done', downloadUrl: 'https://vendor.example.com/result/' + remoteId };
      },
      async collect(input) {
        return { kind: 'collected', artifact: { ref: 'private://jobs/' + input.jobId, checksum: 'd'.repeat(64) } };
      },
    };
    const worker = makeWorker(db, adapter);
    await worker.runUntilIdle(80);

    const final = await readBatch(app, ownerAuth.token, projectId, batchId);
    assert.equal(final.status, 'partial', JSON.stringify(final.counts));
    const board = final.nodes.find((n) => n.skillPackageId === 'builtin.board');
    assert.equal(board.state, 'failed');
    assert.equal(board.errorCode, 'VENDOR_REJECTED');
    const motion = final.nodes.filter((n) => n.skillPackageId === 'builtin.motion');
    assert.ok(motion.length > 0);
    for (const node of motion) {
      assert.equal(node.state, 'blocked', node.nodeKey + ' is blocked by the failed storyboard');
      assert.ok(node.blockedReason.startsWith('DEPENDENCY_NOT_AVAILABLE:'), node.blockedReason);
    }
    const produced = final.nodes.filter((n) => n.state === 'succeeded');
    assert.ok(produced.length > 0, 'siblings that succeeded keep their candidates');
    for (const node of produced) assert.ok(node.resultRef && node.resultRef.startsWith('private://jobs/'));
    assert.equal(final.nodes.some((n) => n.state === 'submitting' || n.state === 'ready'), false, 'no node is left waiting');
  } finally {
    await cleanup();
  }
});

test('P2-07 repair: a node stranded by a crash is settled from its terminal job', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const batch = await confirmedBatch(app, ownerAuth.token, projectId);
    const batchId = batch.batchId;
    // Drive one root job to a terminal state without the worker's mirror, exactly as a crash would.
    const now = new Date();
    // Each step re-claims the job exactly as a worker does, because every transition releases the lease.
    const claimFor = async (jobId) => {
      for (let i = 0; i < 30; i += 1) {
        const claimed = await claimNextJob(db, { workerId: 'crashed-worker', leaseMs: 10_000, now });
        if (!claimed) break;
        if (claimed.job.id === jobId) return claimed;
      }
      throw new Error('job ' + jobId + ' was not claimable again');
    };
    const rootRows = await db.query("SELECT job_id FROM batch_node WHERE batch_id = ? AND state = 'submitting' ORDER BY ordinal LIMIT 1", [batchId]);
    const jobId = rootRows.rows[0].job_id;
    const first = await claimFor(jobId);
    await markJobAccepted(db, { jobId, leaseToken: first.leaseToken, remoteId: 'remote-crash', pollDelayMs: 0, now });
    const second = await claimFor(jobId);
    await markJobCollecting(db, { jobId, leaseToken: second.leaseToken, now });
    const third = await claimFor(jobId);
    await finishJob(db, { jobId, leaseToken: third.leaseToken, terminalState: 'succeeded', resultRef: 'private://jobs/crash', resultChecksum: 'e'.repeat(64), now });
    // The batch node still says submitting: nothing has mirrored the job yet.
    const before = await readBatch(app, ownerAuth.token, projectId, batchId);
    assert.equal(before.nodes.find((n) => n.jobId === jobId).state, 'submitting');

    const repaired = await repairStrandedBatchNodes(db, { now });
    assert.deepEqual(repaired.repaired, [jobId]);

    const after = await readBatch(app, ownerAuth.token, projectId, batchId);
    const node = after.nodes.find((n) => n.jobId === jobId);
    assert.equal(node.state, 'succeeded');
    assert.equal(node.resultRef, 'private://jobs/crash');
    assert.equal(node.resultChecksum, 'e'.repeat(64));
    // Repairing twice is free, and the next node was scheduled.
    const again = await repairStrandedBatchNodes(db, { now });
    assert.deepEqual(again.repaired, []);
    assert.equal(after.nodes.some((n) => n.state === 'submitting' && n.jobId !== jobId), true, 'a dependant was scheduled');
  } finally {
    await cleanup();
  }
});

test('P3-03 worker: a revoked asset licence blocks the node and nothing is sent to the vendor', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const batch = await confirmedBatch(app, ownerAuth.token, projectId, { externalInputs: { characterSheet: 'ar1' } });
    const revoked = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'external_allowed', status: 'revoked', reason: '授权到期' },
    });
    assert.equal(revoked.statusCode, 201, revoked.body);
    assert.equal(revoked.json().status, 'revoked');
    const gov = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/assets/a1/governance', headers: auth(ownerAuth.token) })).json();
    assert.equal(gov.licenses.length, 1);
    assert.equal(gov.licenses[0].effective, true);
    assert.equal(gov.revisions[0].effectiveLicense.status, 'revoked');

    let submits = 0;
    const base = stubAdapter();
    const adapter = { ...base, async submit(job) { submits += 1; return base.submit(job); } };
    const worker = makeWorker(db, adapter);
    await worker.runUntilIdle(80);

    const final = await readBatch(app, ownerAuth.token, projectId, batch.batchId);
    const assetNodes = (await db.query("SELECT node_key FROM quote_input WHERE quote_id = ? AND source = 'asset'", [batch.quoteId])).rows.map((r) => r.node_key);
    assert.ok(assetNodes.length > 0, 'the batch has a node reading the asset');
    for (const node of final.nodes.filter((n) => assetNodes.includes(n.nodeKey))) {
      assert.equal(node.state, 'blocked', node.nodeKey + ' must be blocked');
      assert.equal(node.blockedReason, 'ASSET_LICENSE_REVOKED', node.nodeKey + ' reason');
    }
    assert.equal(final.nodes.some((n) => assetNodes.includes(n.nodeKey) && n.state === 'succeeded'), false, 'no node reading the revoked asset succeeds');
    const succeededUnits = await db.query("SELECT COUNT(*) AS n FROM batch_node_job WHERE batch_id = ? AND state = 'succeeded'", [batch.batchId]);
    assert.equal(submits, Number(succeededUnits.rows[0].n), 'only unit jobs that do not read the revoked asset reach the vendor');
    const blockedJobs = await db.query("SELECT state, error_code FROM job WHERE project_id = ? AND state = 'rejected'", [projectId]);
    assert.ok(blockedJobs.rows.length > 0, 'the asset node job was rejected');
    assert.equal(blockedJobs.rows.every((r) => r.error_code === 'ASSET_LICENSE_REVOKED'), true);
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    assert.ok(budget.held > 0, 'blocking keeps the hold instead of refunding it');
  } finally {
    await cleanup();
  }
});

test('P3-03 worker: internal_only licence blocks external routes before any vendor call', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const batch = await confirmedBatch(app, ownerAuth.token, projectId, { externalInputs: { characterSheet: 'ar1' } });
    const internal = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/a1/revisions/ar1/license',
      headers: auth(ownerAuth.token), payload: { scope: 'internal_only' },
    });
    assert.equal(internal.statusCode, 201, internal.body);
    let submits = 0;
    const base = stubAdapter();
    const adapter = { ...base, async submit(job) { submits += 1; return base.submit(job); } };
    const worker = makeWorker(db, adapter);
    await worker.runUntilIdle(120);
    const final = await readBatch(app, ownerAuth.token, projectId, batch.batchId);
    const assetNodes = (await db.query("SELECT node_key FROM quote_input WHERE quote_id = ? AND source = 'asset'", [batch.quoteId])).rows.map((r) => r.node_key);
    assert.ok(assetNodes.length > 0, 'the batch has a node reading the asset');
    for (const node of final.nodes.filter((n) => assetNodes.includes(n.nodeKey))) {
      assert.equal(node.state, 'blocked', node.nodeKey + ' must be blocked');
      assert.equal(node.blockedReason, 'ASSET_LICENSE_EXTERNAL_BLOCKED', node.nodeKey + ' reason');
    }
    assert.equal(final.nodes.some((n) => assetNodes.includes(n.nodeKey) && n.state === 'succeeded'), false, 'an internal-only asset is never sent over an external route');
    const succeededUnits = await db.query("SELECT COUNT(*) AS n FROM batch_node_job WHERE batch_id = ? AND state = 'succeeded'", [batch.batchId]);
    assert.equal(submits, Number(succeededUnits.rows[0].n), 'only unit jobs that do not read the internal-only asset reach the vendor');
    const rejected = await db.query("SELECT error_code FROM job WHERE project_id = ? AND state = 'rejected'", [projectId]);
    assert.ok(rejected.rows.length > 0, 'the asset node job was rejected');
    assert.equal(rejected.rows.every((r) => r.error_code === 'ASSET_LICENSE_EXTERNAL_BLOCKED'), true);
  } finally {
    await cleanup();
  }
});

test('P2-05 outbox: a worker tick consumes batch.confirm and starts the reserved batch without a client dispatch call', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(ownerAuth.token),
      payload: { packageIds: CHAIN, ttlMinutes: 30 },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    const confRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
      headers: { ...auth(ownerAuth.token), 'idempotency-key': 'outbox-' + quote.id }, payload: {},
    });
    assert.equal(confRes.statusCode, 201, confRes.body);
    const confirmation = confRes.json();

    // Confirming alone creates no batch row: the intent sits in the outbox until a worker drains it.
    const before = await db.query('SELECT COUNT(*) AS n FROM batch WHERE project_id = ?', [projectId]);
    assert.equal(Number(before.rows[0].n), 0, 'confirmation only writes the outbox intent');
    const pending = await db.query("SELECT id, topic, attempts, dispatched_at FROM outbox WHERE topic = 'batch.confirm'");
    assert.equal(pending.rows.length, 1);
    assert.equal(pending.rows[0].dispatched_at, null);

    const worker = makeWorker(db, stubAdapter());
    const run = await worker.runUntilIdle(120);
    assert.ok(run.processed > 0, 'the worker processed the started jobs');

    // The outbox row is acknowledged, and exactly one batch exists for the quote.
    const delivered = await db.query("SELECT dispatched_at, attempts, last_error FROM outbox WHERE topic = 'batch.confirm'");
    assert.equal(delivered.rows.length, 1);
    assert.ok(delivered.rows[0].dispatched_at, 'the batch.confirm row was acknowledged');
    assert.equal(Number(delivered.rows[0].attempts), 0, 'no retry was needed');
    assert.equal(delivered.rows[0].last_error, null);
    const batches = await db.query('SELECT id, created_by, reservation_id FROM batch WHERE project_id = ?', [projectId]);
    assert.equal(batches.rows.length, 1, 'exactly one batch was created by the worker');
    assert.equal(batches.rows[0].reservation_id, confirmation.reservationId);
    assert.equal(batches.rows[0].created_by, ctx.owner.id, 'created_by is the confirming actor');

    const final = await readBatch(app, ownerAuth.token, projectId, batches.rows[0].id);
    assert.equal(final.quoteId, quote.id);
    assert.equal(final.status, 'completed', JSON.stringify(final.counts));
    assert.equal(final.produced, final.total, 'every node produced a candidate');
    assert.equal(final.total, confirmation.nodeCount, 'the worker batch has the confirmed node count');

    // The client's own dispatch call, arriving late, reads the same batch back instead of creating a second.
    const late = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch',
      headers: auth(ownerAuth.token), payload: {},
    });
    assert.equal(late.statusCode, 200, late.body);
    assert.equal(late.json().batchId, batches.rows[0].id);
    const stillOne = await db.query('SELECT COUNT(*) AS n FROM batch WHERE project_id = ?', [projectId]);
    assert.equal(Number(stillOne.rows[0].n), 1, 'the late dispatch call creates no second batch');
  } finally {
    await cleanup();
  }
});

test('P2-05 outbox: a malformed batch.confirm payload fails and backs off without creating a batch', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const poisoned = await db.transaction((tx) => appendOutbox(tx, {
      topic: 'batch.confirm', payload: { projectId }, dedupeKey: 'poison-batch-confirm-' + projectId, now: new Date(),
    }));
    let errors = 0;
    const worker = new JobWorker({
      database: db, workerId: 'worker-outbox-poison', adapter: stubAdapter(), leaseMs: 10_000,
      maxAttempts: 5, onError: () => { errors += 1; },
    });
    const summary = await worker.drainOutbox();
    assert.equal(summary.failed, 1, 'the malformed message failed');
    assert.equal(summary.delivered, 0);
    const row = await db.query('SELECT attempts, dispatched_at, available_at, last_error FROM outbox WHERE id = ?', [poisoned.id]);
    assert.equal(Number(row.rows[0].attempts), 1);
    assert.equal(row.rows[0].dispatched_at, null, 'a failed message is not acknowledged');
    assert.ok(row.rows[0].available_at, 'a retry was scheduled with backoff');
    assert.match(String(row.rows[0].last_error), /projectId and quoteId/);
    assert.ok(errors === 0, 'drainOutbox reports failures in its summary, not through onError');
    const batches = await db.query('SELECT COUNT(*) AS n FROM batch WHERE project_id = ?', [projectId]);
    assert.equal(Number(batches.rows[0].n), 0, 'no batch was created from a malformed payload');

    // A valid quote id with a different project id is refused the same way and leaves the quote untouched.
    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(ownerAuth.token),
      payload: { packageIds: CHAIN, ttlMinutes: 30 },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    const confRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
      headers: { ...auth(ownerAuth.token), 'idempotency-key': 'mismatch-' + quote.id }, payload: {},
    });
    assert.equal(confRes.statusCode, 201, confRes.body);
    const real = await db.query("SELECT id FROM outbox WHERE topic = 'batch.confirm' AND dedupe_key LIKE 'batch.confirm:%'");
    assert.equal(real.rows.length, 1);
    const mismatched = await db.query('UPDATE outbox SET payload = ? WHERE id = ? RETURNING id', [
      JSON.stringify({ projectId: 'some-other-project', quoteId: quote.id }), real.rows[0].id,
    ]);
    assert.ok(mismatched.rows[0], 'the payload was rewritten for the probe');
    const second = await worker.drainOutbox();
    assert.equal(second.failed, 1, 'a project mismatch fails the message');
    const after = await db.query('SELECT attempts, dispatched_at, last_error FROM outbox WHERE id = ?', [real.rows[0].id]);
    assert.equal(Number(after.rows[0].attempts), 1);
    assert.equal(after.rows[0].dispatched_at, null);
    assert.match(String(after.rows[0].last_error), /does not match the frozen quote/);
    const countAfter = await db.query('SELECT COUNT(*) AS n FROM batch WHERE project_id = ?', [projectId]);
    assert.equal(Number(countAfter.rows[0].n), 0, 'a mismatched project creates no batch');
  } finally {
    await cleanup();
  }
});

test('P2-05 outbox: a demoted confirmer still gets the batch created, and every node is blocked at submit', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId } = ctx;
  try {
    await pricedProject(ctx);
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    const editor = await createUserViaApi(ctx.inject, 'bwoutboxeditor', { password: 'bwoutbox-pass-123' });
    assert.equal((await ctx.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editor.id, payload: { role: 'editor' } })).statusCode, 201);
    const editorAuth = await loginViaApi(app, 'bwoutboxeditor', 'bwoutbox-pass-123');
    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(editorAuth.token),
      payload: { packageIds: CHAIN, ttlMinutes: 30 },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    const confRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
      headers: { ...auth(editorAuth.token), 'idempotency-key': 'outbox-revoked-' + quote.id }, payload: {},
    });
    assert.equal(confRes.statusCode, 201, confRes.body);
    // The editor is demoted before any worker drains the outbox.
    assert.equal((await ctx.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editor.id, payload: { role: 'reviewer' } })).statusCode, 200);

    const delivered = await makeWorker(db, stubAdapter()).drainOutbox();
    assert.equal(delivered.delivered, 1, 'the batch.confirm row is consumed despite the demotion');
    const batches = await db.query('SELECT id, created_by FROM batch WHERE project_id = ?', [projectId]);
    assert.equal(batches.rows.length, 1, 'the batch still exists');
    assert.equal(batches.rows[0].created_by, editor.id, 'created_by stays the confirming actor');

    let submits = 0;
    const base = stubAdapter();
    const adapter = { ...base, async submit(job) { submits += 1; return base.submit(job); } };
    await makeWorker(db, adapter).runUntilIdle(80);
    const final = await readBatch(app, ctx.ownerAuth.token, projectId, batches.rows[0].id);
    assert.equal(final.total, confRes.json().nodeCount);
    assert.equal(submits, 0, 'a demoted confirmer cannot have pending work submitted');
    assert.ok(final.nodes.length > 0);
    assert.equal(final.nodes.every((n) => n.state === 'blocked'), true, JSON.stringify(final.nodes.map((n) => [n.nodeKey, n.state])));
    assert.ok(final.nodes.some((n) => n.blockedReason === 'PERMISSION_REVOKED'), 'the root node is blocked by the revoked role');
  } finally {
    await cleanup();
  }
});

test('P3-03 worker: revoking the confirming member permission blocks pending nodes', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId } = ctx;
  try {
    await pricedProject(ctx);
    const { createUserViaApi, loginViaApi } = await import('./helpers.mjs');
    const editor = await createUserViaApi(ctx.inject, 'bweditor', { password: 'bweditor-pass-123' });
    assert.equal((await ctx.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editor.id, payload: { role: 'editor' } })).statusCode, 201);
    const editorAuth = await loginViaApi(app, 'bweditor', 'bweditor-pass-123');
    const batch = await confirmedBatch(app, editorAuth.token, projectId);
    assert.equal((await ctx.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + editor.id, payload: { role: 'reviewer' } })).statusCode, 200);

    let submits = 0;
    const base = stubAdapter();
    const adapter = { ...base, async submit(job) { submits += 1; return base.submit(job); } };
    const worker = makeWorker(db, adapter);
    await worker.runUntilIdle(80);
    const final = await readBatch(app, ctx.ownerAuth.token, projectId, batch.batchId);
    assert.equal(submits, 0, 'a demoted confirmer cannot have pending work submitted');
    assert.equal(final.nodes.every((n) => n.state === 'blocked'), true, JSON.stringify(final.nodes.map((n) => [n.nodeKey, n.state])));
    assert.ok(final.nodes.some((n) => n.blockedReason === 'PERMISSION_REVOKED'), 'a root node is blocked by the revoked permission');
    assert.equal(final.nodes.some((n) => n.state === 'succeeded'), false, 'no node succeeded after the confirmer was demoted');
    const jobs = await db.query('SELECT state FROM job WHERE project_id = ?', [projectId]);
    assert.equal(jobs.rows.every((r) => r.state === 'rejected'), true);
  } finally {
    await cleanup();
  }
});
