import test from 'node:test';
import assert from 'node:assert/strict';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';

const VERIFIED_AT = '2026-12-29T08:00:00.000Z';

async function addChannel(inject, opts = {}) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: opts.name ?? 'contract-' + Math.random().toString(36).slice(2, 8),
      protocol: opts.protocol ?? 'ark_video',
      baseUrl: opts.baseUrl ?? 'https://ark.cn-beijing.volces.com',
      region: opts.region ?? 'cn',
      concurrencyLimit: 4, rateLimitPerMinute: 60,
      apiKey: 'sk-contract-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function addCapability(inject, channelId, opts) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels/' + channelId + '/capabilities',
    payload: {
      modelId: opts.modelId ?? 'doubao-seedance-1-0-pro', modelVersion: opts.modelVersion ?? '250528',
      operation: opts.operation ?? 'video.generate', region: opts.region ?? 'cn',
      documentationUrl: 'https://docs.example.com/contract',
      status: opts.status ?? 'pending_verification',
      ...(opts.status === undefined || opts.status === 'pending_verification' ? {} : { lastVerifiedAt: opts.lastVerifiedAt ?? VERIFIED_AT }),
      ...(opts.passedTests === undefined ? {} : { passedTests: opts.passedTests }),
      ...(opts.limits === undefined ? {} : { limits: opts.limits }),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

function fetchRecorder(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body });
    return handler(String(url), init, calls.length);
  };
  return { calls, fetchImpl };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('P3-06 contract admin: definitions, matrix, run a passing combination over real routes and trace versions', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup, secretBox } = ctx;
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '契约项目', template: 'live_drama' } })).json();
    const channel = await addChannel(inject, { protocol: 'ark_video' });
    const cap = await addCapability(inject, channel.id, { operation: 'video.generate' });

    // A plain member cannot read or run contracts.
    const bob = await createUserViaApi(inject, 'contractbob', { password: 'contractbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'contractbob', 'contractbob-pass-1');
    const asBob = (opts) => app.inject({ ...opts, headers: { authorization: 'Bearer ' + bobAuth.token, ...(opts.headers ?? {}) } });
    assert.equal((await asBob({ method: 'GET', url: '/v1/admin/contracts/definitions' })).statusCode, 403);
    assert.equal((await asBob({ method: 'GET', url: '/v1/admin/contracts/matrix' })).statusCode, 403);
    assert.equal((await asBob({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/contracts/run', payload: { operation: 'video.generate', inputCombination: 'text' } })).statusCode, 403);

    // Definitions list every operation x input combination with tokens and adapter versions.
    const defs = await inject({ method: 'GET', url: '/v1/admin/contracts/definitions' });
    assert.equal(defs.statusCode, 200, defs.body);
    const defBody = defs.json();
    assert.equal(defBody.suiteVersion, '2026-12-29.p3-06');
    assert.equal(typeof defBody.adapterVersions.ark_video, 'string');
    const videoDef = defBody.operations.find((op) => op.operation === 'video.generate');
    assert.deepEqual(videoDef.combos.map((c) => c.combo), ['text', 'first_frame', 'first_last_frame', 'multi_reference']);
    assert.ok(videoDef.combos.find((c) => c.combo === 'first_last_frame').protocols.includes('ark_video'));
    assert.ok(!videoDef.combos.find((c) => c.combo === 'multi_reference').protocols.includes('xai_video'));

    // Matrix before any run: all combos are 'never', nothing is verified.
    const before = (await inject({ method: 'GET', url: '/v1/admin/contracts/matrix?channelId=' + channel.id })).json();
    assert.equal(before.rows.length, 1);
    assert.equal(before.rows[0].capabilityId, cap.id);
    assert.ok(before.rows[0].combos.every((c) => c.status === 'never' && c.verified === false));

    // A combination not supported by the protocol is rejected before any vendor call.
    const unsupported = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/contracts/run', payload: { operation: 'video.generate', inputCombination: 'nope' } });
    assert.equal(unsupported.statusCode, 400, unsupported.body);
    assert.equal(unsupported.json().error.details.code, 'UNKNOWN_COMBINATION');

    // Run the first_frame combination against a real HTTP mock vendor (ark protocol).
    const vendor = createMockVendorApp();
    const vendorUrl = await vendor.app.listen({ port: 0, host: '127.0.0.1' });
    vendor.core.publicBaseUrl = vendorUrl;
    try {
      await db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [vendorUrl, channel.id]);
      vendor.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000, billedSecondsOverride: 5 });
      const run = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/contracts/run', payload: { operation: 'video.generate', inputCombination: 'first_frame' } });
      assert.equal(run.statusCode, 200, run.body);
      const result = run.json();
      assert.equal(result.run.status, 'passed', JSON.stringify(result.run.cases));
      assert.equal(result.run.operation, 'video.generate');
      assert.equal(result.run.inputCombination, 'first_frame');
      assert.equal(result.run.adapterVersion, 'ark-video/2026-12-29.p3-05');
      assert.equal(result.run.suiteVersion, '2026-12-29.p3-06');
      assert.ok(result.run.cases.some((c) => c.name === 'submit' && c.status === 'passed'));
      assert.ok(result.run.cases.some((c) => c.name === 'poll' && c.detail.includes('done')));
      assert.ok(result.run.cases.some((c) => c.name === 'artifact_collected' && c.status === 'passed'));
      // Passing merges only the combination's tokens and stamps lastVerifiedAt.
      assert.deepEqual(result.capability.passedTests, ['image_to_video']);
      assert.deepEqual(result.capability.lastVerifiedAt, result.run.createdAt);
      assert.equal(result.capability.status, 'pending_verification', 'a contract run does not enable a capability by itself');
      assert.equal(result.capabilityPaused, false);

      // The matrix now shows this combination passed with versions and cases, and the others never.
      const after = (await inject({ method: 'GET', url: '/v1/admin/contracts/matrix?channelId=' + channel.id })).json();
      const row = after.rows[0];
      const ff = row.combos.find((c) => c.combo === 'first_frame');
      assert.equal(ff.status, 'passed');
      assert.equal(ff.lastRunId, result.run.id);
      assert.equal(ff.adapterVersion, 'ark-video/2026-12-29.p3-05');
      assert.equal(ff.suiteVersion, '2026-12-29.p3-06');
      assert.equal(ff.verified, true);
      assert.ok(ff.cases.length > 0);
      assert.equal(row.combos.find((c) => c.combo === 'text').status, 'never');
      assert.equal(row.combos.find((c) => c.combo === 'text').verified, false);
      assert.deepEqual(row.passedTests, ['image_to_video']);
      assert.equal(row.lastVerifiedAt, result.run.createdAt);

      // Runs are listed newest first and readable by id.
      const runs = (await inject({ method: 'GET', url: '/v1/admin/contracts/runs?channelId=' + channel.id })).json();
      assert.equal(runs.runs.length, 1);
      assert.equal(runs.runs[0].id, result.run.id);
      const one = await inject({ method: 'GET', url: '/v1/admin/contracts/runs/' + result.run.id });
      assert.equal(one.statusCode, 200);
      assert.equal(one.json().status, 'passed');
    } finally {
      await vendor.app.close();
    }
  } finally {
    await cleanup();
  }
});

test('P3-06 contract failure: a failing run records a failed run, grants no tokens, and pauses an enabled capability', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup, secretBox } = ctx;
  try {
    const channel = await addChannel(inject, { protocol: 'xai_video', region: 'us', baseUrl: 'https://api.x.ai/v1' });
    const cap = await addCapability(inject, channel.id, {
      modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us',
      status: 'enabled', passedTests: ['text_to_video'], lastVerifiedAt: '2026-12-28T00:00:00.000Z',
    });
    // A channel with protocol xai_video rejects first_last_frame before calling the vendor.
    const unsupported = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/contracts/run', payload: { operation: 'video.generate', inputCombination: 'first_last_frame' } });
    assert.equal(unsupported.statusCode, 400);
    assert.equal(unsupported.json().error.details.code, 'UNSUPPORTED_COMBINATION');

    // Run first_frame once but the vendor rejects the probe: run fails, tokens stay, capability pauses.
    const oldFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/v1/videos/generations')) {
        calls += 1;
        return jsonResponse(422, { error: { code: 'CONTENT_REJECTED', message: 'blocked by policy' } });
      }
      return oldFetch(url, init);
    };
    try {
      const failed = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/contracts/run', payload: { operation: 'video.generate', inputCombination: 'first_frame', maxPolls: 1, pollIntervalMs: 0 } });
      assert.equal(failed.statusCode, 200, failed.body);
      const body = failed.json();
      assert.equal(body.run.status, 'failed');
      assert.ok(body.run.cases.some((c) => c.name === 'submit' && c.status === 'failed' && c.detail.includes('CONTENT_REJECTED')), JSON.stringify(body.run.cases));
      assert.equal(body.capability.status, 'paused', 'a failed channel/capability is paused so it stops being offered');
      assert.equal(body.capabilityPaused, true);
      assert.deepEqual(body.capability.passedTests, ['text_to_video'], 'no tokens granted on failure');
      assert.equal(body.capability.lastVerifiedAt, '2026-12-28T00:00:00.000Z', 'lastVerifiedAt unchanged on failure');
      assert.equal(calls, 1);
    } finally {
      globalThis.fetch = oldFetch;
    }

    // The paused capability is no longer offered in the image/route resolution and matrix shows the failure.
    const matrix = (await inject({ method: 'GET', url: '/v1/admin/contracts/matrix?channelId=' + channel.id })).json();
    const ff = matrix.rows[0].combos.find((c) => c.combo === 'first_frame');
    assert.equal(ff.status, 'failed');
    assert.equal(ff.verified, false);
    assert.equal(matrix.rows[0].capabilityStatus, 'paused');
    assert.equal(ff.cases.find((c) => c.name === 'submit').status, 'failed');

    // A second (failing) run appends a new row: the earlier failed run stays intact (append-only).
    const runs = (await inject({ method: 'GET', url: '/v1/admin/contracts/runs?channelId=' + channel.id })).json();
    assert.equal(runs.runs.length, 1);
    // noPause keeps a diagnostic run from changing status.
    const oldFetch2 = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/v1/videos/generations')) return jsonResponse(422, { error: { code: 'CONTENT_REJECTED', message: 'still blocked' } });
      return oldFetch2(url, init);
    };
    try {
      const dry = await inject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/contracts/run', payload: { operation: 'video.generate', inputCombination: 'first_frame', noPause: true } });
      assert.equal(dry.json().run.status, 'failed');
      assert.equal(dry.json().capabilityPaused, false);
      assert.equal(dry.json().capability.status, 'paused');
    } finally {
      globalThis.fetch = oldFetch2;
    }
    const runs2 = (await inject({ method: 'GET', url: '/v1/admin/contracts/runs?channelId=' + channel.id })).json();
    assert.equal(runs2.runs.length, 2, 'runs are append-only history');
    assert.ok(runs2.runs.every((r) => r.status === 'failed'));
  } finally {
    await cleanup();
  }
});
