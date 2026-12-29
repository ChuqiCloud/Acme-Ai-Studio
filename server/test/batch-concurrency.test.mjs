import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { buildApp } from '../dist/app.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { settleBatchNode } from '../dist/domain/batch-run.js';

/**
 * P2-07 concurrent settlement. Settling a node reads the whole batch, derives readiness and enqueues
 * the children that became ready. Two siblings finishing at the same moment must not both do that
 * work: they would each see the same child as ready and rewrite it twice, which double-counts the
 * node's attempt and can enqueue it twice. The batch header row is the serialisation point
 * (FOR UPDATE on PostgreSQL; SQLite serialises on its single connection), and this is exactly the
 * case the local SQLite driver cannot prove, so the PostgreSQL variant runs in CI.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function makeApp(db, mediaDir) {
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox });
  const { bootstrap, createUserViaApi, loginViaApi, bearer } = await import('./helpers.mjs');
  const admin = await bootstrap(app);
  const inject = (opts) => app.inject({ ...opts, headers: { ...bearer(admin.token), ...(opts.headers ?? {}) } });
  return { app, inject, admin, createUserViaApi, loginViaApi };
}

async function priceRoute(inject, operation, items, opts = {}) {
  const channel = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-conc-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  assert.equal((await inject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion: '1', operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  })).statusCode, 201);
  assert.equal((await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':1:' + operation, channelId: ch.id, region: opts.region ?? 'us' } })).statusCode, 201);
  assert.equal((await inject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items },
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

/** Builds a real confirmed batch through the public API on whichever driver is under test. */
async function confirmedBatch(db, app, inject, createUserViaApi, loginViaApi) {
  const owner = await createUserViaApi(inject, 'conowner', { password: 'conowner-pass-123' });
  const ownerAuth = await loginViaApi(app, 'conowner', 'conowner-pass-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '并发批次', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  await seedShots(db, projectId);
  await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
  await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
  await priceRoute(inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
  const auth = { authorization: 'Bearer ' + ownerAuth.token };
  const quoteRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
    payload: { packageIds: CHAIN, ttlMinutes: 30 },
  });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();
  assert.equal((await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
    headers: { ...auth, 'idempotency-key': 'conc-' + quote.id }, payload: {},
  })).statusCode, 201);
  const batchRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: auth, payload: {} });
  assert.equal(batchRes.statusCode, 201, batchRes.body);
  return { batch: batchRes.json(), projectId, token: ownerAuth.token };
}

async function runConcurrency(db, mediaDir) {
  const { app, inject, createUserViaApi, loginViaApi } = await makeApp(db, mediaDir);
  try {
    const { batch, projectId, token } = await confirmedBatch(db, app, inject, createUserViaApi, loginViaApi);
    void token;
    const submitting = batch.nodes.filter((n) => n.state === 'submitting');
    assert.ok(submitting.length >= 2, 'the batch has at least two roots to settle concurrently: ' + JSON.stringify(batch.counts));

    // Settle every root node in parallel. Each call re-reads the shared batch and would enqueue the
    // children twice if the batch were not serialised.
    const results = await Promise.all(submitting.map((node, index) => settleBatchNode(db, {
      projectId, batchId: batch.batchId, nodeKey: node.nodeKey, state: 'succeeded',
      resultRef: 'private://jobs/conc/' + index, resultChecksum: 'a'.repeat(64),
    })));
    assert.equal(results.filter((r) => r !== null && r !== undefined).length, submitting.length);

    const nodes = await db.query(
      "SELECT node_key, state, job_id, attempt_count FROM batch_node WHERE batch_id = ? ORDER BY ordinal",
      [batch.batchId],
    );
    const withJob = nodes.rows.filter((n) => n.job_id !== null);
    // The real assertion: no node was rewritten twice, so each dispatched node ran exactly once.
    for (const node of withJob) {
      assert.equal(Number(node.attempt_count), 1, 'node ' + node.node_key + ' was dispatched once, not ' + String(node.attempt_count));
    }
    const jobCount = await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId]);
    const unitJobs = await db.query('SELECT COUNT(*) AS n FROM batch_node_job WHERE batch_id = ?', [batch.batchId]);
    assert.equal(Number(jobCount.rows[0].n), Number(unitJobs.rows[0].n), 'one job row per unit job');
    assert.ok(Number(jobCount.rows[0].n) > withJob.length, 'multi-unit nodes expanded into extra unit jobs');
    const settled = nodes.rows.filter((n) => n.state === 'succeeded');
    assert.equal(settled.length, submitting.length, 'every concurrently settled node is succeeded');
    const progressed = nodes.rows.filter((n) => n.state === 'submitting' || n.state === 'ready');
    assert.ok(progressed.length > 0, 'the children became schedulable, so the batch moved on');

    // Settling the same nodes again is a no-op: no extra job, no extra attempt.
    const again = await settleBatchNode(db, {
      projectId, batchId: batch.batchId, nodeKey: submitting[0].nodeKey, state: 'succeeded',
      resultRef: 'private://jobs/conc/again', resultChecksum: 'b'.repeat(64),
    });
    assert.ok(again !== null);
    const after = await db.query('SELECT attempt_count FROM batch_node WHERE batch_id = ? AND node_key = ?', [batch.batchId, submitting[0].nodeKey]);
    assert.equal(Number(after.rows[0].attempt_count), 1);
    const jobsAfter = await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId]);
    assert.equal(Number(jobsAfter.rows[0].n), Number(jobCount.rows[0].n), 'a duplicate settlement enqueues nothing');
  } finally {
    await app.close();
  }
}

test('sqlite: P2-07 concurrent settlement dispatches each node exactly once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-batchconc-'));
  const db = createSqliteDatabase(join(dir, 'batch.sqlite'));
  try {
    await db.migrate();
    await runConcurrency(db, join(dir, 'media'));
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P2-07 concurrent sibling settlement dispatches each node exactly once', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_batch_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const pg = await import('pg');
  const admin = new pg.default.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  const dir = await mkdtemp(join(tmpdir(), 'acme-batchconc-pg-'));
  try {
    await db.migrate();
    await runConcurrency(db, join(dir, 'media'));
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
