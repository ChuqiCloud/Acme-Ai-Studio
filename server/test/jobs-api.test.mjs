import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { bootstrap } from './helpers.mjs';
import { claimNextJob, markJobAcceptanceUnknown } from '../dist/domain/jobs.js';

async function setup() {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  await db.query("INSERT INTO project (id, name, template, budget_limit) VALUES ('p-jobs', '接口作业项目', 'live_drama', 100)");
  const app = buildApp({ logger: false, database: db });
  const admin = await bootstrap(app);
  await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES ('p-jobs', ?, 'owner')", [admin.user.id]);
  const inject = (opts) => app.inject({ ...opts, headers: { authorization: 'Bearer ' + admin.token, ...(opts.headers ?? {}) } });
  return { db, app, inject };
}

test('jobs API: enqueue is idempotent, jobs are readable/listed, queued jobs cancel, unknown acceptance reconciles', async () => {
  const { db, app, inject } = await setup();
  try {
    // Enqueue (201) + replay (200) + conflict (409) + validation (400).
    const created = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs',
      payload: { idempotencyKey: 'api-job-1', kind: 'video.generate', payload: { prompt: '海雾', durationSeconds: 5 } },
    });
    assert.equal(created.statusCode, 201);
    const body = created.json();
    assert.equal(body.replayed, false);
    assert.equal(body.job.state, 'queued');
    assert.ok(body.outboxId);
    const replay = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs',
      payload: { idempotencyKey: 'api-job-1', kind: 'video.generate', payload: { durationSeconds: 5, prompt: '海雾' } },
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().job.id, body.job.id);
    const conflict = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs',
      payload: { idempotencyKey: 'api-job-1', kind: 'video.generate', payload: { prompt: '改过的' } },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, 'CONFLICT');
    const invalid = await inject({ method: 'POST', url: '/v1/projects/p-jobs/jobs', payload: { kind: 'video.generate' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'VALIDATION_FAILED');
    const badPayload = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs',
      payload: { idempotencyKey: 'api-job-bad', kind: 'video.generate', payload: [1, 2] },
    });
    assert.equal(badPayload.statusCode, 400);
    const missingProject = await inject({
      method: 'POST', url: '/v1/projects/no-such/jobs',
      payload: { idempotencyKey: 'k', kind: 'video.generate' },
    });
    assert.equal(missingProject.statusCode, 404);
    assert.equal(missingProject.json().error.code, 'NOT_FOUND');

    // Outbox row exists and is readable (unclaimed, intentionally not drained in this API test).
    const outboxList = await inject({ method: 'GET', url: '/v1/admin/outbox?pending=true&limit=10' });
    assert.equal(outboxList.statusCode, 200);
    const messages = outboxList.json().messages;
    assert.ok(messages.length >= 1);
    assert.equal(messages[0].topic, 'job.enqueue');
    const outboxOne = await inject({ method: 'GET', url: '/v1/admin/outbox/' + body.outboxId });
    assert.equal(outboxOne.statusCode, 200);
    assert.equal(outboxOne.json().payload.jobId, body.job.id);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/outbox/999999' })).statusCode, 404);

    // Read job with attempts.
    const read = await inject({ method: 'GET', url: '/v1/jobs/' + body.job.id });
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().id, body.job.id);
    assert.deepEqual(read.json().attempts, []);
    assert.equal((await inject({ method: 'GET', url: '/v1/jobs/no-such' })).statusCode, 404);

    // Second job is cancelled while still queued; cancelling a dispatched/unknown job conflicts.
    const second = (await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs',
      payload: { idempotencyKey: 'api-job-2', kind: 'video.generate', payload: { prompt: '取消我' } },
    })).json();
    const cancelled = await inject({ method: 'POST', url: '/v1/projects/p-jobs/jobs/' + second.job.id + '/cancel', payload: { reason: 'stop' } });
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().state, 'cancelled');

    // Drive the first job to acceptance_unknown directly, then reconcile via HTTP.
    const claim = await claimNextJob(db, { workerId: 'api-test', leaseMs: 5000 });
    assert.equal(claim?.job.id, body.job.id);
    await markJobAcceptanceUnknown(db, { jobId: body.job.id, leaseToken: claim.leaseToken, code: 'SUBMIT_UNKNOWN', message: 'timeout' });
    const cancelledUnknown = await inject({ method: 'POST', url: '/v1/projects/p-jobs/jobs/' + body.job.id + '/cancel', payload: {} });
    assert.equal(cancelledUnknown.statusCode, 409);
    const reconcileInvalid = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs/' + body.job.id + '/reconcile', payload: { resolution: 'adopted' },
    });
    assert.equal(reconcileInvalid.statusCode, 400);
    const reconciled = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs/' + body.job.id + '/reconcile',
      payload: { resolution: 'adopted', remoteId: 'req_api_1', note: 'vendor console' },
    });
    assert.equal(reconciled.statusCode, 200);
    assert.equal(reconciled.json().state, 'accepted');
    assert.equal(reconciled.json().remoteId, 'req_api_1');
    const reconcileAgain = await inject({
      method: 'POST', url: '/v1/projects/p-jobs/jobs/' + body.job.id + '/reconcile', payload: { resolution: 'failed' },
    });
    assert.equal(reconcileAgain.statusCode, 409);

    // List with state filter and pagination.
    const list = await inject({ method: 'GET', url: '/v1/projects/p-jobs/jobs?limit=1' });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().jobs.length, 1);
    assert.ok(list.json().nextCursor);
    const list2 = await inject({ method: 'GET', url: '/v1/projects/p-jobs/jobs?limit=10&after=' + list.json().nextCursor });
    assert.equal(list2.json().jobs.length, 1);
    assert.equal(list2.json().nextCursor, null);
    const accepted = await inject({ method: 'GET', url: '/v1/projects/p-jobs/jobs?state=accepted' });
    assert.deepEqual(accepted.json().jobs.map((j) => j.id), [body.job.id]);
    const badState = await inject({ method: 'GET', url: '/v1/projects/p-jobs/jobs?state=nope' });
    assert.equal(badState.statusCode, 400);

    // Admin recover + cleanup accept explicit now/retention and return summaries.
    const recover = await inject({ method: 'POST', url: '/v1/admin/jobs/recover', payload: { now: '2099-01-01T00:00:00.000Z' } });
    assert.equal(recover.statusCode, 200);
    assert.equal(typeof recover.json().recoveredCount, 'number');
    const cleanup = await inject({
      method: 'POST', url: '/v1/admin/jobs/cleanup',
      payload: { now: '2099-01-01T00:00:00.000Z', retentionMs: 1000, outboxRetentionMs: 1000 },
    });
    assert.equal(cleanup.statusCode, 200);
    assert.equal(typeof cleanup.json().jobsDeleted, 'number');
    assert.equal(typeof cleanup.json().outboxDeleted, 'number');
  } finally {
    await app.close();
    await db.close();
  }
});
