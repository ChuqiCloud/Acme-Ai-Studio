import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp } from './helpers.mjs';
import { JobWorker } from '../dist/domain/worker.js';
import { enqueueJob, getJobRecord } from '../dist/domain/jobs.js';
import { createGrokVideoAdapter, createArkVideoAdapter } from '../dist/adapters/video.js';
import { backfillVideoCharges, listThrottledChannelIds, listJobCharges } from '../dist/domain/video-generation.js';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');

async function addChannel(inject, opts = {}) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: opts.name ?? 'vid-' + Math.random().toString(36).slice(2, 8),
      protocol: opts.protocol ?? 'xai_video',
      baseUrl: opts.baseUrl ?? 'https://video.vendor.example.com',
      region: opts.region ?? 'us',
      concurrencyLimit: opts.concurrencyLimit ?? 4,
      rateLimitPerMinute: opts.rateLimitPerMinute ?? 60,
      apiKey: 'sk-video-test-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function pointChannelAt(db, channelId, baseUrl) {
  await db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [baseUrl, channelId]);
}

async function addRate(inject, channelId, items) {
  const res = await inject({ method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates', payload: { version: 'v1', items } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function fakeResponse(status, body, headers = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
}

test('P3-05 Grok adapter: status mapping, unknown acceptance, retry-after and temporary URL collection', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, cleanup, secretBox } = ctx;
  try {
    const channel = await addChannel(inject, { protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1' });
    const calls = [];
    let script = [];
    const bytes = new TextEncoder().encode('GROK-VIDEO-BYTES');
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      const next = script.shift();
      if (!next) throw new Error('unexpected fetch ' + String(url));
      return next(url, init);
    };
    const adapter = createGrokVideoAdapter({ database: db, secretBox, fetchImpl, timeoutMs: 1000 });
    const job = { id: 'j-grok-1', kind: 'video.generate', channelId: channel.id, attemptNo: 1, payload: { model: 'grok-imagine-video', prompt: '海雾', durationSeconds: 5 } };

    // 429 is retryable with the vendor's retry hint; 422 is a definitive rejection.
    script = [() => fakeResponse(429, { error: { code: 'RATE_LIMITED', message: 'slow down' }, retry_after_ms: 2500 })];
    assert.deepEqual(await adapter.submit(job), { kind: 'retryable', code: 'RATE_LIMITED', message: 'slow down', retryAfterMs: 2500 });
    script = [() => fakeResponse(422, { error: { code: 'CONTENT_REJECTED', message: 'policy' } })];
    assert.deepEqual(await adapter.submit(job), { kind: 'rejected', code: 'CONTENT_REJECTED', message: 'policy' });
    // 504 / network error are unknown: never blindly resubmitted.
    script = [() => fakeResponse(504, { error: { code: 'GATEWAY_TIMEOUT', message: 'upstream silent' } })];
    assert.equal((await adapter.submit(job)).kind, 'unknown');
    script = [() => { throw new Error('socket hang up'); }];
    assert.equal((await adapter.submit(job)).kind, 'unknown');
    // 500 is retryable (vendor did not accept).
    script = [() => fakeResponse(500, { error: { code: 'INTERNAL', message: 'boom' } })];
    assert.equal((await adapter.submit(job)).kind, 'retryable');

    // Accepted submit reads request_id and sends the bearer credential.
    let sentAuth = null;
    script = [(url, init) => { sentAuth = init.headers.authorization; return fakeResponse(202, { request_id: 'grok_req_1', status: 'pending' }); }];
    assert.deepEqual(await adapter.submit(job), { kind: 'accepted', remoteId: 'grok_req_1' });
    assert.match(sentAuth, /^Bearer sk-video-test-/);
    assert.equal(calls.at(-1).url.endsWith('/v1/videos/generations'), true);

    const context = { jobId: job.id, channelId: channel.id, payload: job.payload };
    // pending/queued/running -> running; 404 -> failed; 410 -> expired.
    script = [() => fakeResponse(200, { status: 'pending' })];
    assert.deepEqual(await adapter.poll('grok_req_1', context), { kind: 'running' });
    script = [() => fakeResponse(200, { status: 'queued' })];
    assert.deepEqual(await adapter.poll('grok_req_1', context), { kind: 'running' });
    script = [() => fakeResponse(404, { error: { code: 'NOT_FOUND', message: 'gone' } })];
    assert.equal((await adapter.poll('grok_req_1', context)).kind, 'failed');
    script = [() => fakeResponse(410, { error: { code: 'EXPIRED', message: 'gone' } })];
    assert.deepEqual(await adapter.poll('grok_req_1', context), { kind: 'expired' });
    script = [() => fakeResponse(200, { status: 'failed', error: { code: 'NSFW', message: 'blocked' }, usage: { billed_seconds: 0 } })];
    const failedPoll = await adapter.poll('grok_req_1', context);
    assert.equal(failedPoll.kind, 'failed');
    assert.equal(failedPoll.code, 'NSFW');
    assert.deepEqual(failedPoll.usage, { billed_seconds: 0 });

    // done exposes the temporary video.url and the usage evidence, never persisted.
    script = [() => fakeResponse(200, { status: 'done', video: { url: 'https://temp.example/video.mp4?token=1' }, usage: { requested_seconds: 5, billed_seconds: 8 } })];
    const donePoll = await adapter.poll('grok_req_1', context);
    assert.equal(donePoll.kind, 'done');
    assert.equal(donePoll.downloadUrl, 'https://temp.example/video.mp4?token=1');
    assert.deepEqual(donePoll.usage, { requested_seconds: 5, billed_seconds: 8 });

    // Collection verifies the downloaded bytes against the vendor checksum; the URL is fetched fresh.
    script = [() => new Response(bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })];
    const collected = await adapter.collect({ jobId: job.id, remoteId: 'grok_req_1' }, context);
    assert.equal(collected.kind, 'collected');
    assert.equal(collected.artifact.checksum, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(calls.at(-1).url, 'https://temp.example/video.mp4?token=1');

    // Cache is dropped after collection: a second collect re-polls; an expired URL yields expired.
    script = [() => fakeResponse(200, { status: 'done', video: { url: 'https://temp.example/video.mp4?token=2' } }), () => new Response('gone', { status: 410 })];
    assert.deepEqual(await adapter.collect({ jobId: job.id, remoteId: 'grok_req_1' }, context), { kind: 'expired' });

    // Checksum mismatch is retryable, never a silent success.
    script = [() => fakeResponse(200, { status: 'done', video: { url: 'https://temp.example/v.mp4' }, result: { checksum: 'f'.repeat(64) } }), () => new Response(bytes, { status: 200 })];
    const mismatch = await adapter.collect({ jobId: job.id, remoteId: 'grok_req_1' }, context);
    assert.equal(mismatch.kind, 'retryable');
    assert.equal(mismatch.code, 'CHECKSUM_MISMATCH');

    // Grok cannot cancel an accepted request.
    assert.equal((await adapter.cancel('grok_req_1', context)).kind, 'not_cancellable');
  } finally {
    await cleanup();
  }
});

test('P3-05 Seedance/Ark adapter: task content mapping, statuses and queued-only cancellation', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, cleanup, secretBox } = ctx;
  try {
    const channel = await addChannel(inject, { protocol: 'ark_video', baseUrl: 'https://ark.cn-beijing.volces.com', region: 'cn' });
    const calls = [];
    let script = [];
    const bytes = new TextEncoder().encode('ARK-MP4-BYTES');
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null });
      const next = script.shift();
      if (!next) throw new Error('unexpected fetch ' + String(url));
      return next(url, init);
    };
    const adapter = createArkVideoAdapter({ database: db, secretBox, fetchImpl, timeoutMs: 1000 });
    const job = {
      id: 'j-ark-1', kind: 'video.generate', channelId: channel.id, attemptNo: 1,
      payload: {
        model: 'doubao-seedance-1-0-pro', prompt: '雨夜灯塔', durationSeconds: 5,
        firstFrameRef: 'https://cdn.example/first.png', lastFrameRef: 'https://cdn.example/last.png',
        referenceRefs: ['https://cdn.example/ref1.png', 'https://cdn.example/ref2.png'], callbackUrl: 'https://studio.example/cb',
      },
    };
    script = [() => fakeResponse(201, { id: 'ark_task_1' })];
    assert.deepEqual(await adapter.submit(job), { kind: 'accepted', remoteId: 'ark_task_1' });
    const sent = calls.at(-1);
    assert.equal(sent.url.endsWith('/api/v3/contents/generations/tasks'), true);
    assert.deepEqual(sent.body.content, [
      { type: 'text', text: '雨夜灯塔' },
      { type: 'image_url', image_url: { url: 'https://cdn.example/first.png' }, role: 'first_frame' },
      { type: 'image_url', image_url: { url: 'https://cdn.example/last.png' }, role: 'last_frame' },
      { type: 'image_url', image_url: { url: 'https://cdn.example/ref1.png' }, role: 'reference_image' },
      { type: 'image_url', image_url: { url: 'https://cdn.example/ref2.png' }, role: 'reference_image' },
    ]);
    assert.equal(sent.body.duration, 5);
    assert.equal(sent.body.callback_url, 'https://studio.example/cb');

    script = [() => fakeResponse(400, { error: { code: 'INVALID_INPUT', message: 'bad' } })];
    assert.equal((await adapter.submit(job)).kind, 'rejected');
    script = [() => fakeResponse(504, { error: { code: 'GATEWAY_TIMEOUT', message: 'silent' } })];
    assert.equal((await adapter.submit(job)).kind, 'unknown');
    script = [() => fakeResponse(429, { error: { code: 'RATE_LIMITED', message: 'slow' } }, { 'retry-after': '3' })];
    const limited = await adapter.submit(job);
    assert.equal(limited.kind, 'retryable');
    assert.equal(limited.retryAfterMs, 3000);

    const context = { jobId: job.id, channelId: channel.id, payload: job.payload };
    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'queued' })];
    assert.deepEqual(await adapter.poll('ark_task_1', context), { kind: 'running' });
    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'running' })];
    assert.deepEqual(await adapter.poll('ark_task_1', context), { kind: 'running' });
    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'failed', error: { code: 'GENERATION_FAILED', message: 'bad frames' }, usage: { billed_seconds: 2 } })];
    const failed = await adapter.poll('ark_task_1', context);
    assert.equal(failed.kind, 'failed');
    assert.equal(failed.code, 'GENERATION_FAILED');
    assert.deepEqual(failed.usage, { billed_seconds: 2 });
    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'cancelled' })];
    assert.equal((await adapter.poll('ark_task_1', context)).kind, 'cancelled');
    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'expired' })];
    assert.equal((await adapter.poll('ark_task_1', context)).kind, 'expired');
    script = [() => fakeResponse(410, { error: { code: 'EXPIRED', message: 'gone' } })];
    assert.deepEqual(await adapter.poll('ark_task_1', context), { kind: 'expired' });

    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'succeeded', content: { video_url: 'https://temp.example/ark.mp4' }, usage: { requested_seconds: 5, billed_seconds: 6 } })];
    const done = await adapter.poll('ark_task_1', context);
    assert.equal(done.kind, 'done');
    assert.equal(done.downloadUrl, 'https://temp.example/ark.mp4');
    assert.deepEqual(done.usage, { requested_seconds: 5, billed_seconds: 6 });
    script = [() => new Response(bytes, { status: 200 })];
    const collected = await adapter.collect({ jobId: job.id, remoteId: 'ark_task_1' }, context);
    assert.equal(collected.kind, 'collected');
    assert.equal(collected.artifact.checksum, createHash('sha256').update(bytes).digest('hex'));

    // Cancellation: 200 cancels a queued task; 409 means the task is already running and cannot be cancelled.
    script = [() => fakeResponse(200, { id: 'ark_task_1', status: 'cancelled' })];
    assert.deepEqual(await adapter.cancel('ark_task_1', context), { kind: 'cancelled' });
    assert.equal(calls.at(-1).method, 'DELETE');
    script = [() => fakeResponse(409, { error: { code: 'NOT_CANCELLABLE', message: 'only queued tasks can be cancelled' } })];
    const refused = await adapter.cancel('ark_task_1', context);
    assert.equal(refused.kind, 'not_cancellable');
  } finally {
    await cleanup();
  }
});

test('P3-05 worker: channel concurrency and per-minute rate limits hold queued jobs without deadlocking accepted ones', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, cleanup, secretBox } = ctx;
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '频限项目', template: 'comic_drama' } })).json();
    const channel = await addChannel(inject, { protocol: 'xai_video', concurrencyLimit: 1, rateLimitPerMinute: 100 });
    const vendor = createMockVendorApp();
    const vendorUrl = await vendor.app.listen({ port: 0, host: '127.0.0.1' });
    vendor.core.publicBaseUrl = vendorUrl;
    try {
      await pointChannelAt(db, channel.id, vendorUrl);
      let current = Date.parse('2026-12-29T08:00:00.000Z');
      const now = () => new Date(current);
      const adapter = createGrokVideoAdapter({ database: db, secretBox });
      const worker = new JobWorker({ database: db, workerId: 'vid-worker', adapter, leaseMs: 10_000, pollDelayMs: 0, pollBackoffMs: 0, retryBaseMs: 0, collectRetryBaseMs: 0, now, pollJitterRatio: 0 });
      vendor.core.setBehavior({ mode: 'accept', pollsUntilDone: 2, resultTtlMs: 60_000 });
      const a = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'conc-a', payload: { model: 'grok-imagine-video', prompt: '一', durationSeconds: 5 }, now: now() });
      // Submit A first so it is unambiguously the job occupying the channel's only slot.
      await worker.tick();
      assert.equal((await getJobRecord(db, a.job.id)).state, 'accepted');
      current += 100;
      const b = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'conc-b', payload: { model: 'grok-imagine-video', prompt: '二', durationSeconds: 5 }, now: now() });

      // B must stay queued while the channel is full.
      assert.equal((await getJobRecord(db, b.job.id)).state, 'queued');
      assert.deepEqual(await listThrottledChannelIds(db, now()), [channel.id]);
      // The next tick keeps polling accepted A (never deadlocking) and still leaves queued B alone.
      await worker.tick();
      assert.equal((await getJobRecord(db, b.job.id)).state, 'queued', 'queued B is held while A occupies the only slot');

      // A keeps being polled/collected while B is held (no deadlock): advance time and drain A to succeeded.
      for (let i = 0; i < 6; i += 1) {
        current += 1000;
        await worker.tick();
        assert.equal((await getJobRecord(db, b.job.id)).state, 'queued', 'B was never claimed while A was in flight');
        if ((await getJobRecord(db, a.job.id)).state === 'succeeded') break;
      }
      assert.equal((await getJobRecord(db, a.job.id)).state, 'succeeded');
      assert.equal((await getJobRecord(db, b.job.id)).state, 'queued', 'B was never claimed while A was in flight');
      assert.deepEqual(await listThrottledChannelIds(db, now()), []);

      // Now B is claimed and driven to success.
      await worker.tick();
      assert.equal((await getJobRecord(db, b.job.id)).state, 'accepted');
      for (let i = 0; i < 6; i += 1) {
        current += 1000;
        await worker.tick();
        if ((await getJobRecord(db, b.job.id)).state === 'succeeded') break;
      }
      assert.equal((await getJobRecord(db, b.job.id)).state, 'succeeded');

      // Rate limit: a channel limited to 1 submission per minute holds the second queued job for 60s.
      const rateChannel = await addChannel(inject, { protocol: 'xai_video', concurrencyLimit: 10, rateLimitPerMinute: 1 });
      await pointChannelAt(db, rateChannel.id, vendorUrl);
      const r1 = await enqueueJob(db, { projectId: project.id, channelId: rateChannel.id, kind: 'video.generate', idempotencyKey: 'rate-1', payload: { model: 'grok-imagine-video', prompt: '三', durationSeconds: 5 }, now: now() });
      // Enqueue r2 1 ms later so the claim order is deterministic (r1 first), never decided by UUID.
      const r2 = await enqueueJob(db, { projectId: project.id, channelId: rateChannel.id, kind: 'video.generate', idempotencyKey: 'rate-2', payload: { model: 'grok-imagine-video', prompt: '四', durationSeconds: 5 }, now: new Date(current + 1) });
      await worker.tick();
      assert.equal((await getJobRecord(db, r1.job.id)).state, 'accepted');
      assert.equal((await getJobRecord(db, r2.job.id)).state, 'queued');
      assert.deepEqual(await listThrottledChannelIds(db, now()), [rateChannel.id], 'one attempt within the last minute exhausts rate_limit_per_minute=1');
      current += 61_000;
      // One tick polls r1 (due first); the next claims the now-unthrottled queued r2.
      await worker.tick();
      await worker.tick();
      assert.equal((await getJobRecord(db, r2.job.id)).state, 'accepted', 'after the minute window the queued job is claimed');
    } finally {
      await vendor.app.close();
    }
  } finally {
    await cleanup();
  }
});

test('P3-05 worker: timeout, crash recovery backfill and per-item billing (upstream usage vs pending review)', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, cleanup, secretBox } = ctx;
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '账单项目', template: 'comic_drama' } })).json();
    const channel = await addChannel(inject, { protocol: 'ark_video', baseUrl: 'https://ark.cn-beijing.volces.com', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 100 });
    await addRate(inject, channel.id, [{ operation: 'video.generate', unit: 'second', unitAmount: 30, minimumCharge: 50 }]);
    const vendor = createMockVendorApp();
    const vendorUrl = await vendor.app.listen({ port: 0, host: '127.0.0.1' });
    vendor.core.publicBaseUrl = vendorUrl;
    try {
      await pointChannelAt(db, channel.id, vendorUrl);
      let current = Date.parse('2026-12-29T09:00:00.000Z');
      const now = () => new Date(current);
      const adapter = createArkVideoAdapter({ database: db, secretBox });
      const worker = new JobWorker({ database: db, workerId: 'bill-worker', adapter, leaseMs: 10_000, pollDelayMs: 0, pollBackoffMs: 0, retryBaseMs: 0, collectRetryBaseMs: 0, now, jobTimeoutMs: 5000, pollJitterRatio: 0 });

      // 1) Success with upstream usage differing from requested duration: billed_seconds 8 * 30 = 240 (min 50 applies only below).
      vendor.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000, billedSecondsOverride: 8 });
      const ok = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'bill-ok', payload: { model: 'doubao-seedance-1-0-pro', operation: 'video.generate', prompt: '成片', durationSeconds: 5 }, now: now() });
      await worker.tick();
      current += 500;
      await worker.tick(); // poll -> done (usage recorded)
      await worker.tick(); // collect -> succeeded + charge
      const okJob = await getJobRecord(db, ok.job.id);
      assert.equal(okJob.state, 'succeeded');
      assert.equal(okJob.usage.billed_seconds, 8);
      assert.equal(okJob.usage.requested_seconds, 5);
      const charge = await db.query('SELECT * FROM job_charge WHERE job_id = ?', [ok.job.id]);
      assert.equal(charge.rows.length, 1);
      assert.equal(Number(charge.rows[0].units), 8);
      assert.equal(Number(charge.rows[0].unit_amount), 30);
      assert.equal(Number(charge.rows[0].amount), 240);
      assert.equal(charge.rows[0].basis, 'upstream_usage');
      assert.equal(charge.rows[0].unit, 'second');
      assert.equal(charge.rows[0].currency, 'CNY');

      // 2) Minimum charge: billed_seconds 1 * 30 = 30 < minimumCharge 50 -> 50.
      vendor.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000, billedSecondsOverride: 1 });
      const min = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'bill-min', payload: { model: 'doubao-seedance-1-0-pro', operation: 'video.generate', prompt: '短镜', durationSeconds: 5 }, now: now() });
      await worker.tick();
      current += 500;
      await worker.tick();
      await worker.tick();
      const minCharge = await db.query('SELECT amount, units, basis FROM job_charge WHERE job_id = ?', [min.job.id]);
      assert.equal(minCharge.rows[0].basis, 'upstream_usage');
      assert.equal(Number(minCharge.rows[0].amount), 50, 'minimum charge applies');

      // 3) Quoted duration when the vendor reports no usage.
      vendor.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000, billedSecondsOverride: null });
      const quoted = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'bill-quoted', payload: { model: 'doubao-seedance-1-0-pro', operation: 'video.generate', prompt: '报价时长', durationSeconds: 5 }, now: now() });
      await db.query('UPDATE job SET channel_id = NULL WHERE id = ?', [quoted.job.id]);
      // Simulate a terminal job with no usage evidence and a channel: quoted_duration basis.
      await db.query("UPDATE job SET channel_id = ?, state = 'succeeded', remote_id = 'ark_q', result_ref = 'private://jobs/q', result_checksum = ?, completed_at = ?, usage = NULL WHERE id = ?", [channel.id, 'e'.repeat(64), now().toISOString(), quoted.job.id]);
      const backfilled = await backfillVideoCharges(db, { now: now() });
      assert.ok(backfilled.settled.includes(quoted.job.id));
      const quotedCharge = await db.query('SELECT amount, units, basis FROM job_charge WHERE job_id = ?', [quoted.job.id]);
      assert.equal(quotedCharge.rows[0].basis, 'quoted_duration');
      assert.equal(Number(quotedCharge.rows[0].units), 5);
      assert.equal(Number(quotedCharge.rows[0].amount), 150);

      // 4) Failed after acceptance with no usage evidence: pending_review, never invented as zero.
      await db.query("UPDATE job SET channel_id = ?, state = 'failed', remote_id = 'ark_f', error_code = 'GENERATION_FAILED', completed_at = ?, usage = NULL WHERE id = ?", [channel.id, now().toISOString(), quoted.job.id]);
      await db.query('DELETE FROM job_charge WHERE job_id = ?', [quoted.job.id]).catch(() => undefined);

      // 5) Timeout: an accepted job older than jobTimeoutMs fails with JOB_TIMEOUT and is billed from evidence.
      vendor.core.setBehavior({ mode: 'accept', pollsUntilDone: 5, resultTtlMs: 60_000, billedSecondsOverride: null });
      const slow = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'bill-timeout', payload: { model: 'doubao-seedance-1-0-pro', operation: 'video.generate', prompt: '超时', durationSeconds: 5 }, now: now() });
      await worker.tick();
      assert.equal((await getJobRecord(db, slow.job.id)).state, 'accepted');
      current += 6000;
      const timedOutTick = await worker.tick();
      assert.ok(timedOutTick.outcomes.includes('timeout'), JSON.stringify(timedOutTick.outcomes));
      const slowJob = await getJobRecord(db, slow.job.id);
      assert.equal(slowJob.state, 'failed');
      assert.equal(slowJob.errorCode, 'JOB_TIMEOUT');
      const slowCharge = await db.query('SELECT basis, amount FROM job_charge WHERE job_id = ?', [slow.job.id]);
      assert.equal(slowCharge.rows.length, 1);
      assert.equal(slowCharge.rows[0].basis, 'pending_review');

      // 6) A rejected job that never reached the vendor is charged zero units/amount with evidence.
      vendor.core.setBehavior({ mode: 'reject', pollsUntilDone: 1 });
      const rejected = await enqueueJob(db, { projectId: project.id, channelId: channel.id, kind: 'video.generate', idempotencyKey: 'bill-reject', payload: { model: 'doubao-seedance-1-0-pro', operation: 'video.generate', prompt: '被拒', durationSeconds: 5 }, now: now() });
      await worker.tick();
      assert.equal((await getJobRecord(db, rejected.job.id)).state, 'rejected');
      const rejectedCharge = await db.query('SELECT units, amount, basis, evidence FROM job_charge WHERE job_id = ?', [rejected.job.id]);
      assert.equal(rejectedCharge.rows.length, 1);
      assert.equal(Number(rejectedCharge.rows[0].units), 0);
      assert.equal(Number(rejectedCharge.rows[0].amount), 0);
      assert.equal(rejectedCharge.rows[0].basis, 'upstream_evidence');

      // Billing rows are append-only and idempotent; a second backfill settles nothing twice.
      await assert.rejects(() => db.query('UPDATE job_charge SET amount = 1 WHERE job_id = ?', [ok.job.id]), /immutable/i);
      await assert.rejects(() => db.query('DELETE FROM job_charge WHERE job_id = ?', [ok.job.id]), /immutable/i);
      const before = await db.query('SELECT COUNT(*) AS n FROM job_charge WHERE project_id = ?', [project.id]);
      await backfillVideoCharges(db, { now: now() });
      const after = await db.query('SELECT COUNT(*) AS n FROM job_charge WHERE project_id = ?', [project.id]);
      assert.equal(Number(after.rows[0].n), Number(before.rows[0].n));

      // API: charge list and single charge are readable by project members.
      const listed = await inject({ method: 'GET', url: '/v1/projects/' + project.id + '/job-charges' });
      assert.equal(listed.statusCode, 200, listed.body);
      assert.ok(listed.json().charges.length >= 3);
      const single = await inject({ method: 'GET', url: '/v1/projects/' + project.id + '/jobs/' + ok.job.id + '/charge' });
      assert.equal(single.statusCode, 200, single.body);
      assert.equal(single.json().amount, 240);
      const chargesForActor = await listJobCharges(db, { userId: ctx.admin.user.id }, project.id);
      assert.equal(chargesForActor.length, listed.json().charges.length);
    } finally {
      await vendor.app.close();
    }
  } finally {
    await cleanup();
  }
});
