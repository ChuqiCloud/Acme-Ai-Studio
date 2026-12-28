import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { JobWorker } from '../dist/domain/worker.js';
import { createHttpVendorAdapter } from '../dist/mock-vendor/adapter.js';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { claimNextJob, enqueueJob, getJobRecord, markJobCollecting, resolveUnknownJob } from '../dist/domain/jobs.js';

async function withEnv(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'acme-worker-'));
  const db = createSqliteDatabase(join(dir, 'jobs.sqlite'));
  await db.migrate();
  await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pw1', 'worker 项目', 500)");
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const address = mock.app.server.address();
  const baseUrl = 'http://127.0.0.1:' + String(address.port);
  mock.core.publicBaseUrl = baseUrl;
  try {
    await fn({ db, mock, baseUrl });
  } finally {
    await mock.app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const clock = (startMs = Date.parse('2026-12-28T12:00:00.000Z')) => {
  let current = startMs;
  return {
    now: () => new Date(current),
    advance(ms) { current += ms; },
    set(ms) { current = ms; },
    get ms() { return current; },
  };
};

function makeWorker(db, baseUrl, clockRef, extra = {}) {
  const adapter = createHttpVendorAdapter({ baseUrl, timeoutMs: 2000 });
  return new JobWorker({
    database: db,
    workerId: 'worker-a',
    adapter,
    leaseMs: 10_000,
    pollDelayMs: 0,
    pollBackoffMs: 500,
    retryBaseMs: 1000,
    collectRetryBaseMs: 1000,
    maxAttempts: 5,
    now: clockRef.now,
    ...extra,
  });
}

/** Ticks a worker while advancing the fake clock between ticks so backoff schedules become due. */
async function drain(worker, c, { stepMs = 2000, max = 30 } = {}) {
  const outcomes = [];
  let processed = 0;
  for (let i = 0; i < max; i += 1) {
    const tick = await worker.tick();
    processed += tick.processed;
    outcomes.push(...tick.outcomes);
    if (tick.processed === 0) {
      // try once more after time passes, in case of scheduled backoff, then stop when still idle
      c.advance(stepMs);
      const again = await worker.tick();
      if (again.processed === 0) break;
      processed += again.processed;
      outcomes.push(...again.outcomes);
    }
    c.advance(stepMs);
  }
  return { processed, outcomes };
}

test('worker: submit -> accepted -> poll -> collect -> succeeded with verified checksum, one attempt', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 2, resultTtlMs: 60_000 });
    const c = clock();
    const worker = makeWorker(db, baseUrl, c);
    const enq = await worker.enqueue({
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-ok-1',
      payload: { model: 'mock-video', prompt: '海雾中的信号灯', durationSeconds: 5 }, now: c.now(),
    });
    const result = await drain(worker, c);
    assert.ok(result.processed >= 4, 'expected submit, poll, poll, collect steps, got ' + result.processed);
    const job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.attemptNo, 1);
    assert.equal(job.attempts.length, 1);
    assert.equal(job.attempts[0].state, 'accepted');
    assert.ok(job.remoteId);
    assert.ok(job.resultRef && job.resultRef.startsWith('private://jobs/'));
    assert.match(job.resultChecksum, /^[a-f0-9]{64}$/);
    assert.ok(job.completedAt);
    const calls = mock.core.log();
    assert.equal(calls.filter((entry) => entry.op === 'submit').length, 1);
    assert.ok(calls.filter((entry) => entry.op === 'poll').length >= 2);
    assert.equal(calls.filter((entry) => entry.op === 'media' && entry.outcome === 'served').length, 1);
  });
});

test('worker: a retryable rate limit requeues with backoff and succeeds on the next attempt', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'rate_limited', pollsUntilDone: 1 });
    const c = clock();
    const worker = makeWorker(db, baseUrl, c);
    const enq = await worker.enqueue({
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-rate-1',
      payload: { model: 'mock-video', prompt: '限流重试', durationSeconds: 5 }, now: c.now(),
    });
    // First tick: submit gets 429 -> queued with delay 1000ms.
    const first = await worker.tick();
    assert.ok(first.outcomes.includes('retry_scheduled'));
    let job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'queued');
    assert.equal(job.attemptNo, 1);
    assert.equal(job.errorCode, 'RATE_LIMITED');
    assert.equal(job.attempts[0].state, 'failed');
    // Before the backoff elapses nothing is claimable.
    assert.equal((await worker.tick()).processed, 0);
    // Vendor recovers; advance past the backoff and drain.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1 });
    c.advance(1500);
    await drain(worker, c);
    job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.attemptNo, 2);
    assert.equal(job.attempts.length, 2);
    assert.deepEqual(job.attempts.map((a) => a.state), ['failed', 'accepted']);
  });
});

test('worker: rejected is terminal and never polled or retried', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'reject' });
    const c = clock();
    const worker = makeWorker(db, baseUrl, c);
    const enq = await worker.enqueue({
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-rej-1',
      payload: { model: 'mock-video', prompt: '被拒绝的内容' }, now: c.now(),
    });
    await drain(worker, c, { max: 5 });
    const job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'rejected');
    assert.equal(job.errorCode, 'CONTENT_REJECTED');
    assert.equal(job.attemptNo, 1);
    assert.ok(job.completedAt);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1);
    assert.equal(mock.core.log().filter((e) => e.op === 'poll').length, 0);
    assert.equal((await worker.tick()).processed, 0);
  });
});

test('worker: lost acceptance parks as acceptance_unknown, is never resubmitted, and can adopt the seeded remote handle', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'lost_acceptance', pollsUntilDone: 1 });
    const c = clock();
    const worker = makeWorker(db, baseUrl, c);
    const enq = await worker.enqueue({
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-unknown-1',
      payload: { model: 'mock-video', prompt: '网关超时但上游已受理', durationSeconds: 5 }, now: c.now(),
    });
    await worker.tick();
    let job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'acceptance_unknown');
    assert.equal(job.remoteId, null);
    assert.equal(job.errorCode, 'GATEWAY_TIMEOUT');
    assert.equal(job.attempts[0].state, 'unknown');
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1);
    // Further ticks never resubmit it, even after time passes.
    for (let i = 0; i < 5; i += 1) {
      c.advance(60_000);
      assert.equal((await worker.tick()).processed, 0);
    }
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1);

    // Operator finds the vendor job (the mock seeded one) and adopts its remote handle.
    const vendorJobs = mock.core.jobsSnapshot();
    assert.equal(vendorJobs.length, 1);
    const remoteId = vendorJobs[0].requestId;
    const adopted = await resolveUnknownJob(db, { projectId: 'pw1', jobId: job.id, resolution: 'adopted', remoteId, note: 'found via vendor list', now: c.now() });
    assert.equal(adopted.state, 'accepted');
    // The worker now finishes it without a new submit.
    await drain(worker, c);
    job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.remoteId, remoteId);
    assert.equal(job.attempts.length, 1, 'adopting does not start a new attempt');
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1);
  });
});

test('worker: a worker killed while submitting is recovered as acceptance_unknown; a killed poller resumes polling', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 2 });
    const c = clock();
    // Worker-1 claims the job and dies before sending the submit request.
    const enq = await enqueueJob(db, {
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-kill-1',
      payload: { model: 'mock-video', prompt: '受理前被杀', durationSeconds: 5 }, now: c.now(),
    });
    const claimed = await claimNextJob(db, { workerId: 'worker-dead', leaseMs: 1000, now: c.now() });
    assert.equal(claimed?.job.id, enq.job.id);
    assert.equal(claimed?.job.state, 'submitting');
    // After the lease expires the job parks as acceptance_unknown instead of being blindly resubmitted.
    c.advance(5000);
    const worker = makeWorker(db, baseUrl, c);
    assert.equal((await worker.tick()).processed, 0, 'unknown acceptance is not auto-retried');
    let job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'acceptance_unknown');
    assert.equal(job.errorCode, 'LEASE_EXPIRED');
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 0);
    // Operator confirms the vendor has no such job -> requeue explicitly.
    const requeued = await resolveUnknownJob(db, { projectId: 'pw1', jobId: job.id, resolution: 'not_accepted', note: 'checked vendor console', now: c.now() });
    assert.equal(requeued.state, 'queued');
    await drain(worker, c);
    job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.attemptNo, 2);
    assert.equal(job.attempts.length, 2);

    // Second job: accepted, then the worker dies while holding the polling lease.
    c.advance(10_000);
    const enq2 = await enqueueJob(db, {
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-kill-2',
      payload: { model: 'mock-video', prompt: '受理后被杀', durationSeconds: 5 }, now: c.now(),
    });
    const w1 = makeWorker(db, baseUrl, c, { workerId: 'worker-1' });
    const t1 = await w1.tick();
    assert.ok(t1.outcomes.includes('accepted'));
    let job2 = await getJobRecord(db, enq2.job.id);
    assert.equal(job2.state, 'accepted');
    assert.ok(job2.remoteId);
    const remoteId = job2.remoteId;
    // worker-1 claims the accepted job then dies (no completion recorded).
    const deadPoll = await claimNextJob(db, { workerId: 'worker-dead', leaseMs: 1000, now: c.now() });
    assert.equal(deadPoll?.job.id, enq2.job.id);
    c.advance(5000);
    const w2 = makeWorker(db, baseUrl, c, { workerId: 'worker-2' });
    await drain(w2, c);
    job2 = await getJobRecord(db, enq2.job.id);
    assert.equal(job2.state, 'succeeded');
    assert.equal(job2.remoteId, remoteId);
    assert.equal(job2.attempts.length, 1, 'resuming a poll does not create another submission attempt');
    // No duplicate submit: one per job.
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 2);

    // Third job: dies while collecting (remote handle persisted, media not yet stored).
    c.advance(10_000);
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1 });
    const enq3 = await enqueueJob(db, {
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-kill-3',
      payload: { model: 'mock-video', prompt: '转存中被杀', durationSeconds: 5 }, now: c.now(),
    });
    const w3 = makeWorker(db, baseUrl, c, { workerId: 'worker-3' });
    assert.ok((await w3.tick()).outcomes.includes('accepted'));
    assert.ok((await w3.tick()).outcomes.includes('collecting'));
    // worker-3 claimed the collecting job (or a later step) and never finished.
    const collectJob = await getJobRecord(db, enq3.job.id);
    assert.ok(collectJob.state === 'collecting' || collectJob.state === 'succeeded');
    if (collectJob.state === 'collecting') {
      const deadCollect = await claimNextJob(db, { workerId: 'worker-dead', leaseMs: 1000, now: c.now() });
      assert.equal(deadCollect?.job.id, enq3.job.id);
      c.advance(5000);
      const w4 = makeWorker(db, baseUrl, c, { workerId: 'worker-4' });
      await drain(w4, c);
    }
    const job3 = await getJobRecord(db, enq3.job.id);
    assert.equal(job3.state, 'succeeded');
    assert.equal(job3.attempts.length, 1);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 3);
  });
});

test('worker: retryable failures exhaust maxAttempts into terminal failed, not acceptance_unknown', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'rate_limited' });
    const c = clock();
    const enq = await enqueueJob(db, {
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-exhaust-1',
      payload: { model: 'mock-video', prompt: '一直限流', durationSeconds: 5 }, now: c.now(),
    });
    const worker = new JobWorker({
      database: db, workerId: 'worker-a', adapter: createHttpVendorAdapter({ baseUrl, timeoutMs: 2000 }),
      leaseMs: 10_000, pollDelayMs: 0, retryBaseMs: 1000, maxAttempts: 3, now: c.now,
    });
    for (let i = 0; i < 8; i += 1) {
      await worker.tick();
      c.advance(10_000);
    }
    const job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'failed');
    assert.equal(job.errorCode, 'RETRY_EXHAUSTED');
    assert.equal(job.attemptNo, 3);
    assert.equal(job.attempts.length, 3);
    assert.ok(job.attempts.every((a) => a.state === 'failed'));
    assert.ok(job.completedAt);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 3);
    assert.equal((await worker.tick()).processed, 0);
  });
});

test('worker: collection transiently fails then succeeds within one submission attempt', async () => {
  await withEnv(async ({ db, mock, baseUrl }) => {
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1 });
    const c = clock();
    const enq = await enqueueJob(db, {
      projectId: 'pw1', kind: 'video.generate', idempotencyKey: 'w-collect-1',
      payload: { model: 'mock-video', prompt: '转存重试', durationSeconds: 5 }, now: c.now(),
    });
    const real = createHttpVendorAdapter({ baseUrl, timeoutMs: 2000 });
    let collectCalls = 0;
    const flaky = {
      submit: (job) => real.submit(job),
      poll: (remoteId) => real.poll(remoteId),
      collect: async (input) => {
        collectCalls += 1;
        if (collectCalls === 1) return { kind: 'retryable', code: 'DOWNLOAD_FAILED', message: 'connection reset' };
        return real.collect(input);
      },
    };
    const worker = new JobWorker({
      database: db, workerId: 'worker-a', adapter: flaky, leaseMs: 10_000,
      pollDelayMs: 0, pollBackoffMs: 500, collectRetryBaseMs: 1000, now: c.now,
    });
    // Advance clock to a point where the job has failed its first collection attempt.
    let sawRetry = false;
    for (let i = 0; i < 12 && !sawRetry; i += 1) {
      await worker.tick();
      const current = await getJobRecord(db, enq.job.id);
      if (current.state === 'collecting' && current.errorCode === 'DOWNLOAD_FAILED') sawRetry = true;
      c.advance(1000);
    }
    assert.ok(sawRetry, 'first collection attempt should fail transiently');
    let job = await getJobRecord(db, enq.job.id);
    assert.equal(job.attempts.length, 1);
    c.advance(2000);
    await drain(worker, c);
    job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'succeeded');
    assert.equal(collectCalls, 2);
    assert.equal(job.attempts.length, 1, 'collection retries stay within one submission attempt');
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1);
  });
});
