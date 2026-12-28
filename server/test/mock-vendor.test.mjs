import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';

async function start() {
  const { app, core } = createMockVendorApp();
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  core.publicBaseUrl = address;
  return { app, core, url: address };
}

const submit = (url, body) => fetch(url + '/v1/videos/generations', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('accept -> poll running -> done -> signed media matches checksum', async () => {
  const { app, url } = await start();
  try {
    const res = await submit(url, { model: 'mock-video-1', prompt: '灯塔亮了' });
    assert.equal(res.status, 202);
    const { request_id } = await res.json();
    assert.match(request_id, /^req_/);

    const first = await (await fetch(url + '/v1/videos/' + request_id)).json();
    assert.equal(first.status, 'running');
    const second = await (await fetch(url + '/v1/videos/' + request_id)).json();
    assert.equal(second.status, 'done');

    const media = await fetch(second.result.media_url);
    assert.equal(media.status, 200);
    const bytes = Buffer.from(await media.arrayBuffer());
    const checksum = createHash('sha256').update(bytes).digest('hex');
    assert.equal(checksum, second.result.checksum);
    assert.equal(bytes.length, second.result.bytes);
  } finally {
    await app.close();
  }
});

test('rate limit, rejection and timeout return explicit vendor errors without creating jobs', async () => {
  const { app, url, core } = await start();
  try {
    for (const [mode, status, code, expectedJobs] of [
      ['rate_limited', 429, 'RATE_LIMITED', 0],
      ['reject', 422, 'CONTENT_REJECTED', 0],
      ['timeout', 504, 'GATEWAY_TIMEOUT', 0],
    ]) {
      await fetch(url + '/v1/admin/behavior', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }),
      });
      const res = await submit(url, { model: 'mock-video-1', prompt: 'x' });
      assert.equal(res.status, status);
      const body = await res.json();
      assert.equal(body.error.code, code);
      assert.equal(core.jobsSnapshot().length, expectedJobs);
    }
  } finally {
    await app.close();
  }
});

test('lost acceptance leaves an upstream job the caller must reconcile instead of resubmitting', async () => {
  const { app, url } = await start();
  try {
    await fetch(url + '/v1/admin/behavior', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'lost_acceptance' }),
    });
    const res = await submit(url, { model: 'mock-video-1', prompt: '受理已发生但响应丢失' });
    assert.equal(res.status, 504);
    const jobs = await (await fetch(url + '/v1/admin/jobs')).json();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].state, 'running');
  } finally {
    await app.close();
  }
});

test('expired result URL returns 410 and media becomes unavailable', async () => {
  const { app, url } = await start();
  try {
    const created = await (await fetch(url + '/v1/admin/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request: { model: 'm', prompt: 'p' }, pollsUntilDone: 0, resultTtlMs: -1 }),
    })).json();
    const poll = await fetch(url + '/v1/videos/' + created.request_id);
    assert.equal(poll.status, 410);
    const body = await poll.json();
    assert.equal(body.status, 'expired');
    assert.equal(body.error.code, 'RESULT_EXPIRED');
    const jobs = await (await fetch(url + '/v1/admin/jobs')).json();
    assert.equal(jobs[0].state, 'expired');
    // Direct download of the derived signed URL must also fail once expired.
    const token = createHash('sha256').update('media:' + created.request_id).digest('hex').slice(0, 24);
    const media = await fetch(url + '/media/' + token);
    assert.equal(media.status, 410);
    // Repeated polls after expiry must stay 410 instead of regressing to running.
    const again = await fetch(url + '/v1/videos/' + created.request_id);
    assert.equal(again.status, 410);
    assert.equal((await again.json()).status, 'expired');
  } finally {
    await app.close();
  }
});

test('queued jobs can be cancelled once; finished jobs refuse cancellation', async () => {
  const { app, url } = await start();
  try {
    const created = await (await submit(url, { model: 'm', prompt: 'p' })).json();
    const cancel = await fetch(url + '/v1/videos/' + created.request_id + '/cancel', { method: 'POST' });
    assert.equal(cancel.status, 200);
    assert.equal((await cancel.json()).status, 'cancelled');
    const poll = await (await fetch(url + '/v1/videos/' + created.request_id)).json();
    assert.equal(poll.status, 'cancelled');
    const again = await fetch(url + '/v1/videos/' + created.request_id + '/cancel', { method: 'POST' });
    assert.equal(again.status, 409);

    const done = await (await fetch(url + '/v1/admin/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request: { model: 'm', prompt: 'p' }, pollsUntilDone: 0 }),
    })).json();
    await fetch(url + '/v1/videos/' + done.request_id);
    const late = await fetch(url + '/v1/videos/' + done.request_id + '/cancel', { method: 'POST' });
    assert.equal(late.status, 409);
  } finally {
    await app.close();
  }
});

test('duplicate callbacks repeat the same event id so receivers can deduplicate', async () => {
  const http = await import('node:http');
  const received = [];
  const receiver = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => { received.push({ header: req.headers['x-mock-event'], signature: req.headers['x-mock-signature'], body: JSON.parse(raw) }); res.end('ok'); });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const port = receiver.address().port;
  const { app, url } = await start();
  try {
    await fetch(url + '/v1/admin/callbacks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:' + port + '/cb', secret: 'ci-secret-value', duplicate: true }),
    });
    const created = await (await submit(url, { model: 'm', prompt: 'p' })).json();
    for (let i = 0; i < 2; i += 1) await fetch(url + '/v1/videos/' + created.request_id);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (received.filter((item) => item.body.status === 'done').length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const doneEvents = received.filter((item) => item.body.status === 'done');
    assert.equal(doneEvents.length, 2);
    assert.equal(doneEvents[0].header, doneEvents[1].header);
    assert.equal(doneEvents[0].body.eventId, doneEvents[1].body.eventId);
    // The shared secret is never echoed; only an HMAC signature header is sent.
    assert.equal(doneEvents[0].body.signature, undefined);
    assert.match(doneEvents[0].signature, /^[0-9a-f]{64}$/);
    assert.equal(doneEvents[0].signature, doneEvents[1].signature);
  } finally {
    await app.close();
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test('generation failure after acceptance reports failed with error code and never exposes media', async () => {
  const { app, url } = await start();
  try {
    const res = await fetch(url + '/v1/admin/behavior', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'generation_failed' }),
    });
    assert.equal((await res.json()).behavior.mode, 'generation_failed');
    const created = await (await submit(url, { model: 'm', prompt: 'p', durationSeconds: 5 })).json();
    let poll;
    for (let i = 0; i < 5; i += 1) {
      poll = await (await fetch(url + '/v1/videos/' + created.request_id)).json();
      if (poll.status === 'failed') break;
    }
    assert.equal(poll.status, 'failed');
    assert.equal(poll.error.code, 'GENERATION_FAILED');
    assert.equal(poll.result, undefined);
  } finally {
    await app.close();
  }
});

test('billed seconds can differ from requested seconds and are reported as usage', async () => {
  const { app, url } = await start();
  try {
    await fetch(url + '/v1/admin/behavior', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ billedSecondsOverride: 8 }),
    });
    const created = await (await submit(url, { model: 'm', prompt: 'p', durationSeconds: 5 })).json();
    const first = await (await fetch(url + '/v1/videos/' + created.request_id)).json();
    assert.equal(first.status, 'running');
    const second = await (await fetch(url + '/v1/videos/' + created.request_id)).json();
    assert.equal(second.status, 'done');
    assert.deepEqual(second.usage, { request_id: created.request_id, requested_seconds: 5, billed_seconds: 8 });
    const usage = await (await fetch(url + '/v1/admin/usage/' + created.request_id)).json();
    assert.equal(usage.billed_seconds, 8);
  } finally {
    await app.close();
  }
});

test('a stale running read after done cannot make the caller regress the job', async () => {
  const { app, url } = await start();
  try {
    await fetch(url + '/v1/admin/behavior', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ staleRunningOnce: true }),
    });
    const created = await (await submit(url, { model: 'm', prompt: 'p' })).json();
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await (await fetch(url + '/v1/videos/' + created.request_id)).json()).status);
    }
    // Default two pending polls: running, done, then one scripted stale running, then done again.
    assert.deepEqual(statuses, ['running', 'done', 'running', 'done']);
  } finally {
    await app.close();
  }
});

test('callbacks are refused for non-loopback destinations and short secrets', async () => {
  const { app, url } = await start();
  try {
    const remote = await fetch(url + '/v1/admin/callbacks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://203.0.113.5/cb', secret: 'long-enough-secret', duplicate: true }),
    });
    assert.equal(remote.status, 400);
    assert.match((await remote.json()).error, /loopback/);

    const short = await fetch(url + '/v1/admin/callbacks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:9/cb', secret: 's', duplicate: true }),
    });
    assert.equal(short.status, 400);
  } finally {
    await app.close();
  }
});

test('callback delivery does not follow redirects to another destination', async () => {
  const http = await import('node:http');
  const escaped = [];
  const target = http.createServer((req, res) => { escaped.push(req.url); res.end('escaped'); });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetPort = target.address().port;
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { location: 'http://127.0.0.1:' + targetPort + '/escaped' });
    res.end();
  });
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const redirectPort = redirector.address().port;
  const { app, url } = await start();
  try {
    const added = await fetch(url + '/v1/admin/callbacks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:' + redirectPort + '/cb', secret: 'redirect-secret-1', duplicate: false }),
    });
    assert.equal(added.status, 200);
    const created = await (await submit(url, { model: 'm', prompt: 'p' })).json();
    for (let i = 0; i < 2; i += 1) await fetch(url + '/v1/videos/' + created.request_id);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const delivered = await (await fetch(url + '/v1/admin/callbacks-delivered')).json();
      if (delivered.some((item) => item.requestId === created.request_id && item.status === 'done')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(escaped.length, 0, 'redirect target must never be contacted');
  } finally {
    await app.close();
    await new Promise((resolve) => redirector.close(resolve));
    await new Promise((resolve) => target.close(resolve));
  }
});
