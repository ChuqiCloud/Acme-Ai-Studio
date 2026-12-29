import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';
import { loadConfig } from '../dist/config.js';
import { claimNextJob, markJobAccepted, markJobCollecting, finishJob, enqueueJob } from '../dist/domain/jobs.js';
import { repairStrandedBatchNodes } from '../dist/domain/batch-run.js';

/**
 * P1-08 worker runtime: the domain worker is passive, so a real instance needs the loop that ticks
 * it. These tests drive the loop against the mock vendor over HTTP: a job must actually move to a
 * terminal state with a stored artifact, and a silent start must still repair work stranded by a
 * previous process.
 */

async function withEnv(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'acme-runtime-'));
  const db = createSqliteDatabase(join(dir, 'runtime.sqlite'));
  await db.migrate();
  await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pw1', 'runtime 项目', 500)");
  const media = createLocalMediaStore(join(dir, 'media'));
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.app.server.address();
  const baseUrl = 'http://127.0.0.1:' + String(address.port);
  mock.core.publicBaseUrl = baseUrl;
  try {
    await fn({ db, media, mock, baseUrl, dir });
  } finally {
    await mock.app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('P1-08 runtime: the worker loop drives a queued job to succeeded and stores the artifact', async () => {
  await withEnv(async ({ db, media, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
    const config = {
      enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 2000,
      tickMs: 0, maxTicksPerCycle: 20, leaseMs: 10_000,
    };
    const loop = createWorkerLoop({ database: db, mediaStore: media, config });
    const enqueued = await enqueueJob(db, {
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'runtime-ok-1',
      payload: { model: 'mock-video', prompt: '海雾中的信号灯', durationSeconds: 5 },
    });
    const cycle = await loop.runOnce();
    assert.ok(cycle.processed > 0, 'the loop processed the job: ' + JSON.stringify(cycle.outcomes));

    // Several cycles can be needed: submit, poll and collect are separate ticks.
    for (let i = 0; i < 10; i += 1) await loop.runOnce();
    const row = await db.query('SELECT state, result_ref, result_checksum FROM job WHERE id = ?', [enqueued.job.id]);
    assert.equal(row.rows[0].state, 'succeeded', JSON.stringify(row.rows[0]));
    const ref = row.rows[0].result_ref;
    assert.ok(ref.startsWith('private://jobs/'), 'the artifact reference is private: ' + ref);
    assert.match(row.rows[0].result_checksum, /^[a-f0-9]{64}$/);
    // The bytes really landed in the media store under the referenced key.
    const stored = await media.get(ref.replace('private://', ''));
    assert.ok(stored !== null && stored.byteLength > 0, 'the collected bytes are stored privately');
    assert.equal(mock.core.log().filter((entry) => entry.op === 'submit').length, 1, 'submitted exactly once');
    await loop.stop();
  });
});

test('P1-08 runtime: start repairs a node stranded by a crashed process before ticking', async () => {
  await withEnv(async ({ db, media, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
    // A batch node pointing at a job that is already terminal, as a crash would leave it.
    const nowIso0 = new Date().toISOString();
    await db.query(
      "INSERT INTO quote (id, project_id, status, currency, total_amount, reserve_ceiling, reserved_amount, digest, rate_version, expires_at, created_at) VALUES ('q1', 'pw1', 'confirmed', 'CNY', 500, 500, 0, ?, 'v1', ?, ?)",
      ['0'.repeat(64), nowIso0, nowIso0],
    );
    await db.query("INSERT INTO batch (id, project_id, quote_id, status, total_nodes, created_at, updated_at) VALUES ('b1', 'pw1', 'q1', 'running', 1, ?, ?)", [nowIso0, nowIso0]);
    const enqueued = await enqueueJob(db, {
      projectId: 'pw1', kind: 'skill.node', idempotencyKey: 'batch:b1:n1',
      payload: { model: 'mock-video', prompt: 'stranded', durationSeconds: 5 },
    });
    const now = new Date();
    const first = await claimNextJob(db, { workerId: 'crashed', leaseMs: 10_000, now });
    assert.equal(first.job.id, enqueued.job.id);
    await markJobAccepted(db, { jobId: enqueued.job.id, leaseToken: first.leaseToken, remoteId: 'remote-stranded', pollDelayMs: 0, now });
    const second = await claimNextJob(db, { workerId: 'crashed', leaseMs: 10_000, now });
    await markJobCollecting(db, { jobId: enqueued.job.id, leaseToken: second.leaseToken, now });
    const third = await claimNextJob(db, { workerId: 'crashed', leaseMs: 10_000, now });
    await finishJob(db, { jobId: enqueued.job.id, leaseToken: third.leaseToken, terminalState: 'succeeded', resultRef: 'private://jobs/stranded', resultChecksum: 'f'.repeat(64), now });
    await db.query(
      "INSERT INTO batch_node (batch_id, node_key, project_id, ordinal, skill_package_id, skill_release_id, skill_version, output_slot, output_index, max_step_amount, state, job_id, created_at, updated_at) VALUES ('b1', 'n1', 'pw1', 0, 'builtin.board', 'r1', '1', 'boardFrame', 0, 500, 'submitting', ?, ?, ?)",
      [enqueued.job.id, now.toISOString(), now.toISOString()],
    );
    const before = await db.query("SELECT state FROM batch_node WHERE batch_id = 'b1' AND node_key = 'n1'");
    assert.equal(before.rows[0].state, 'submitting');

    const config = {
      enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 2000,
      tickMs: 0, maxTicksPerCycle: 5, leaseMs: 10_000,
    };
    const loop = createWorkerLoop({ database: db, mediaStore: media, config });
    const recovery = await loop.start();
    assert.equal(recovery.repairedBatchNodes, 1, 'the stranded node was repaired at start');
    const after = await db.query("SELECT state, result_ref FROM batch_node WHERE batch_id = 'b1' AND node_key = 'n1'");
    assert.equal(after.rows[0].state, 'succeeded');
    assert.equal(after.rows[0].result_ref, 'private://jobs/stranded');
    await loop.stop();
    assert.equal(loop.running, false);

    // The repair is idempotent: a second pass finds nothing left to do.
    const again = await repairStrandedBatchNodes(db, { now });
    assert.deepEqual(again.repaired, []);
  });
});

test('P1-08 runtime: the loop is opt-in and stays off without a vendor URL', () => {
  const off = loadConfig({});
  assert.equal(off.worker.enabled, false, 'no VENDOR_BASE_URL means no worker');
  assert.equal(off.worker.vendorBaseUrl, '');
  const on = loadConfig({ VENDOR_BASE_URL: 'https://vendor.example.com', VENDOR_TIMEOUT_MS: '9000', WORKER_TICK_MS: '250' });
  assert.equal(on.worker.enabled, true);
  assert.equal(on.worker.vendorTimeoutMs, 9000);
  assert.equal(on.worker.tickMs, 250);
  assert.equal(loadConfig({ WORKER_ENABLED: '0', VENDOR_BASE_URL: 'https://vendor.example.com' }).worker.enabled, false);
  // A bad numeric value falls back instead of producing a busy loop with a zero delay.
  assert.equal(loadConfig({ WORKER_TICK_MS: '0' }).worker.tickMs, 1000);
  assert.equal(loadConfig({ WORKER_TICK_MS: 'abc' }).worker.tickMs, 1000);
});
