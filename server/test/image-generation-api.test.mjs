import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';
import { JobWorker } from '../dist/domain/worker.js';
import { repairImageCandidates } from '../dist/domain/image-generation.js';
import { createHttpVendorAdapter } from '../dist/mock-vendor/adapter.js';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';

const VERIFIED_AT = '2026-12-29T08:00:00.000Z';
const b64 = (text) => Buffer.from(text).toString('base64');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function auth(token) { return { authorization: 'Bearer ' + token }; }

async function addChannel(inject, opts = {}) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'img-' + Math.random().toString(36).slice(2, 7),
      protocol: opts.protocol ?? 'mock_vendor',
      baseUrl: opts.baseUrl ?? 'https://image.vendor.example.com',
      region: opts.region ?? 'cn',
      concurrencyLimit: 2, rateLimitPerMinute: 30,
      apiKey: 'sk-image-test-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function addCapability(inject, channelId, opts) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels/' + channelId + '/capabilities',
    payload: {
      modelId: opts.modelId ?? 'seedream', modelVersion: opts.modelVersion ?? '1', operation: opts.operation,
      region: opts.region ?? 'cn', documentationUrl: 'https://docs.example.com/image',
      status: opts.status ?? 'enabled', lastVerifiedAt: VERIFIED_AT,
      passedTests: opts.passedTests ?? [], limits: opts.limits ?? {},
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const cap = res.json();
  const cls = await inject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId: cap.modelId + ':' + cap.modelVersion + ':' + cap.operation, channelId, region: cap.region },
  });
  assert.equal(cls.statusCode, 201, cls.body);
  return cap;
}

async function uploadImage(inject, projectId, name, text) {
  const bytes = Buffer.from(text);
  const created = await inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/uploads',
    payload: { name, contentType: 'image/png', byteSize: bytes.length, chunkSize: 1024 * 1024, checksum: sha(bytes) },
  });
  assert.equal(created.statusCode, 201, created.body);
  const upload = created.json();
  for (let part = 1; part <= upload.totalChunks; part += 1) {
    const start = (part - 1) * upload.chunkSize;
    const chunk = bytes.subarray(start, start + upload.chunkSize);
    const put = await inject({
      method: 'PUT', url: '/v1/projects/' + projectId + '/uploads/' + upload.id + '/parts/' + part,
      payload: { contentBase64: chunk.toString('base64'), checksum: sha(chunk) },
    });
    assert.ok(put.statusCode === 201 || put.statusCode === 200, put.body);
  }
  const done = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/uploads/' + upload.id + '/complete' });
  assert.ok(done.statusCode === 201 || done.statusCode === 200, done.body);
  return done.json();
}

test('P3-04 catalog: only routes and parameters that passed real verification are offered', async () => {
  const ctx = await setupAuthedApp();
  const { app, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'imgalice', { password: 'imgalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'imgalice', 'imgalice-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '图像项目', template: 'comic_drama' } })).json();
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } })).statusCode, 201);
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });

    const channel = await addChannel(inject);
    // Text-to-image passed only prompt + params size/seed/variants; image-to-image was never verified.
    await addCapability(inject, channel.id, {
      operation: 'image.generate', passedTests: ['text_to_image', 'param:size', 'param:seed', 'param:variants'],
      limits: { sizes: ['1024x1024', '1280x720'], maxVariants: 2 },
    });
    await addCapability(inject, channel.id, { operation: 'image.reference', passedTests: [], limits: {} });

    const catalog = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/image-capabilities' });
    assert.equal(catalog.statusCode, 200, catalog.body);
    const routes = catalog.json().routes;
    assert.equal(routes.length, 1, 'only the verified operation is offered: ' + JSON.stringify(routes));
    assert.equal(routes[0].operation, 'image.generate');
    assert.equal(routes[0].routeId, 'seedream:1:image.generate');
    assert.deepEqual(routes[0].parameters.supported, ['prompt', 'seed', 'size', 'variants']);
    assert.equal(routes[0].parameters.supported.includes('negativePrompt'), false, 'unverified parameter never shown');
    assert.deepEqual(routes[0].parameters.sizes, ['1024x1024', '1280x720']);
    assert.equal(routes[0].parameters.maxVariants, 2);
    assert.equal(routes[0].verifiedAt, VERIFIED_AT);

    // Creating against the unverified image-to-image operation is refused with the located code.
    const refused = await asAlice({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.reference', prompt: '换个姿势', references: ['m1'], route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } },
    });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error.details.code, 'IMAGE_CAPABILITY_NOT_VERIFIED');

    // An unverified parameter on a verified operation is refused too.
    const badParam = await asAlice({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.generate', prompt: '灯塔夜景', negativePrompt: '模糊', route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } },
    });
    assert.equal(badParam.statusCode, 400, badParam.body);
    assert.equal(badParam.json().error.details.code, 'IMAGE_PARAM_NOT_VERIFIED');
    assert.equal(badParam.json().error.details.param, 'negativePrompt');

    const badSize = await asAlice({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.generate', prompt: '灯塔夜景', params: { size: '512x512' }, route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } },
    });
    assert.equal(badSize.statusCode, 400);
    assert.equal(badSize.json().error.details.code, 'IMAGE_PARAM_INVALID');

    const badVariants = await asAlice({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.generate', prompt: '灯塔夜景', candidates: 3, route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } },
    });
    assert.equal(badVariants.statusCode, 400);
    assert.equal(badVariants.json().error.details.code, 'IMAGE_PARAM_INVALID');

    // Reviewer cannot create; outsider cannot even read the catalog.
    const bob = await createUserViaApi(inject, 'imgbob', { password: 'imgbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'imgbob', 'imgbob-pass-1');
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/image-capabilities', headers: auth(bobAuth.token) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', headers: auth(bobAuth.token), payload: { operation: 'image.generate', prompt: 'x', route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } } })).statusCode, 403);
    const carol = await createUserViaApi(inject, 'imgcarol', { password: 'imgcarol-pass-1' });
    const carolAuth = await loginViaApi(app, 'imgcarol', 'imgcarol-pass-1');
    const outsider = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/image-generations', headers: auth(carolAuth.token) });
    assert.equal(outsider.statusCode, 403);
    void carol;
  } finally {
    await cleanup();
  }
});

test('P3-04 generation: reference order is frozen, candidates append and failures never overwrite the original', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup, mediaStore } = ctx;
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '图生图', template: 'brand_film' } })).json();
    const channel = await addChannel(inject);
    await addCapability(inject, channel.id, {
      operation: 'image.reference',
      passedTests: ['image_to_image', 'param:references', 'param:negative_prompt', 'param:seed', 'param:variants'],
      limits: { maxReferences: 3, maxVariants: 2 },
    });
    const route = { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' };

    const first = await uploadImage(inject, project.id, 'front.png', 'ORIGINAL-FRONT-IMAGE');
    const second = await uploadImage(inject, project.id, 'scene.png', 'ORIGINAL-SCENE-IMAGE');
    assert.ok(first.mediaObjectId && second.mediaObjectId);
    const originalChecksum = sha(Buffer.from('ORIGINAL-FRONT-IMAGE'));

    // No references on image.reference is refused; non-image reference is refused; cross-project ref is refused.
    const noRef = await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.reference', prompt: '换景', route } });
    assert.equal(noRef.statusCode, 400);
    assert.equal(noRef.json().error.details.code, 'INPUT_MISSING');
    const tooMany = await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.reference', prompt: '换景', references: [first.mediaObjectId, second.mediaObjectId, first.mediaObjectId, second.mediaObjectId], route } });
    assert.equal(tooMany.statusCode, 400);
    assert.equal(tooMany.json().error.details.code, 'IMAGE_PARAM_INVALID');
    const missingRef = await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.reference', prompt: '换景', references: ['nope'], route } });
    assert.equal(missingRef.statusCode, 400);
    assert.equal(missingRef.json().error.details.code, 'REFERENCE_NOT_FOUND');

    const orderA = await inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.reference', prompt: '雨夜灯塔', negativePrompt: '低清晰度', references: [first.mediaObjectId, second.mediaObjectId], params: { seed: 42 }, candidates: 2, route },
    });
    assert.equal(orderA.statusCode, 201, orderA.body);
    const genA = orderA.json();
    assert.deepEqual(genA.referenceIds, [first.mediaObjectId, second.mediaObjectId]);
    assert.equal(genA.baseMediaObjectId, first.mediaObjectId);
    assert.deepEqual(genA.params, { seed: 42 });
    assert.equal(genA.negativePrompt, '低清晰度');
    assert.equal(genA.candidates.length, 2);
    assert.equal(genA.candidates[0].status, 'pending');
    assert.equal(genA.route.zone, 'external');
    assert.equal(genA.requestHash.length, 64);

    // Swapping reference order changes the frozen request hash; same order gives the same hash.
    const orderB = await inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.reference', prompt: '雨夜灯塔', negativePrompt: '低清晰度', references: [second.mediaObjectId, first.mediaObjectId], params: { seed: 42 }, candidates: 2, route },
    });
    assert.equal(orderB.statusCode, 201, orderB.body);
    assert.notEqual(orderB.json().requestHash, genA.requestHash);
    const again = await inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.reference', prompt: '雨夜灯塔', negativePrompt: '低清晰度', references: [first.mediaObjectId, second.mediaObjectId], params: { seed: 42 }, candidates: 2, route },
    });
    assert.equal(again.json().requestHash, genA.requestHash);
    assert.notEqual(again.json().id, genA.id, 'a new explicit request appends a new generation');

    // Drive the two candidates of genA through a real HTTP mock vendor: candidate 0 succeeds, 1 fails.
    const vendor = createMockVendorApp();
    const vendorUrl = await vendor.app.listen({ port: 0, host: '127.0.0.1' });
    vendor.core.publicBaseUrl = vendorUrl;
    try {
      const adapter = createHttpVendorAdapter({
        baseUrl: vendorUrl,
        store: async ({ jobId, checksum, bytes }) => {
          assert.ok(bytes.byteLength > 0);
          const key = 'jobs/' + jobId + '/' + checksum + '.bin';
          if ((await mediaStore.get(key)) === null) await mediaStore.put(key, bytes);
          return { ref: 'private://' + key };
        },
      });
      const worker = new JobWorker({ database: db, workerId: 'img-worker', adapter, leaseMs: 10_000, pollDelayMs: 0, pollBackoffMs: 0, retryBaseMs: 0, collectRetryBaseMs: 0, maxAttempts: 2, mediaStore });
      // First candidate succeeds; second is scripted to fail after acceptance.
      const firstJob = genA.candidates[0].jobId;
      const stub = {
        async submit(job) {
          if (job.payload.candidateIndex === 1) {
            await fetch(vendorUrl + '/v1/admin/behavior', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'generation_failed' }) });
          } else {
            await fetch(vendorUrl + '/v1/admin/behavior', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'accept' }) });
          }
          return adapter.submit(job);
        },
        poll: (id) => adapter.poll(id),
        collect: (input) => adapter.collect(input),
      };
      const driving = new JobWorker({ database: db, workerId: 'img-worker-2', adapter: stub, leaseMs: 10_000, pollDelayMs: 0, pollBackoffMs: 0, retryBaseMs: 0, collectRetryBaseMs: 0, maxAttempts: 2, mediaStore });
      void firstJob;
      await driving.runUntilIdle(80);
      // Reset vendor behavior so the other generations finish cleanly if claimed later.
      await fetch(vendorUrl + '/v1/admin/behavior', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'accept' }) });

      const settled = await inject({ method: 'GET', url: '/v1/projects/' + project.id + '/image-generations/' + genA.id });
      assert.equal(settled.statusCode, 200, settled.body);
      const gen = settled.json();
      assert.equal(gen.status, 'partial', 'one candidate ready and one failed is partial: ' + JSON.stringify(gen.candidates));
      assert.equal(gen.candidates[0].status, 'ready');
      assert.equal(gen.candidates[1].status, 'failed');
      assert.ok(gen.candidates[0].mediaObjectId, 'ready candidate has a new immutable media object');
      assert.notEqual(gen.candidates[0].mediaObjectId, first.mediaObjectId);
      assert.equal(gen.candidates[0].checksum.length, 64);
      assert.equal(gen.candidates[0].contentType, 'image/png');
      assert.ok(gen.candidates[1].errorCode);

      // The recovered file is its own immutable object under jobs/, not the original upload.
      const fileRow = await db.query('SELECT storage_key, checksum, content_type FROM project_file WHERE id = ?', [gen.candidates[0].fileId]);
      assert.match(fileRow.rows[0].storage_key, /^jobs\//);
      assert.equal(fileRow.rows[0].content_type, 'image/png');
      assert.notEqual(fileRow.rows[0].checksum, originalChecksum);
      const storedBytes = await mediaStore.get(fileRow.rows[0].storage_key);
      assert.ok(storedBytes && storedBytes.byteLength > 0);

      // The referenced originals are untouched: same media object, same checksum, same bytes.
      const originals = await db.query('SELECT id, checksum FROM media_object WHERE project_id = ? AND id IN (?, ?) ORDER BY id', [project.id, first.mediaObjectId, second.mediaObjectId]);
      assert.equal(originals.rows.length, 2);
      assert.equal(originals.rows.find((row) => row.id === first.mediaObjectId).checksum, originalChecksum);
      assert.equal(sha(await mediaStore.get('projects/' + project.id + '/originals/' + first.fileId)), originalChecksum);

      // A ready candidate is final: re-settling is a no-op and the schema refuses rewriting it.
      const repaired = await repairImageCandidates(db, { mediaStore });
      const readyCountBefore = await db.query("SELECT COUNT(*) AS n FROM image_candidate WHERE generation_id = ? AND status = 'ready'", [genA.id]);
      assert.equal(Number(readyCountBefore.rows[0].n), 1);
      assert.ok(Array.isArray(repaired.repaired));
      await assert.rejects(() => db.query("UPDATE image_candidate SET status = 'failed' WHERE id = ?", [gen.candidates[0].id]), /immutable|ready/i);
      await assert.rejects(() => db.query('UPDATE image_generation SET prompt = ? WHERE id = ?', ['改提示词', genA.id]), /immutable/i);

      // Wait: the other two generations (orderB, again) still had pending candidates — finish them.
      await worker.runUntilIdle(120);
      const list = await inject({ method: 'GET', url: '/v1/projects/' + project.id + '/image-generations' });
      assert.equal(list.statusCode, 200);
      assert.ok(list.json().generations.length >= 3);
      assert.ok(list.json().generations.every((item) => item.candidates.every((c) => c.jobId !== null)));
    } finally {
      await vendor.app.close();
    }
  } finally {
    await cleanup();
  }
});

test('P3-04 repair: a candidate stranded by a crash is settled from its terminal job', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup, mediaStore } = ctx;
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '修复', template: 'comic_drama' } })).json();
    const channel = await addChannel(inject);
    await addCapability(inject, channel.id, { operation: 'image.generate', passedTests: ['text_to_image'], limits: {} });
    const created = await inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/image-generations',
      payload: { operation: 'image.generate', prompt: '海边灯塔', route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } },
    });
    assert.equal(created.statusCode, 201, created.body);
    const gen = created.json();
    // Simulate a worker that finished the job row (stored bytes under jobs/) but crashed before mirroring.
    const jobId = gen.candidates[0].jobId;
    const key = 'jobs/' + jobId + '/' + 'a'.repeat(64) + '.bin';
    await mediaStore.put(key, Buffer.from('COLLECTED-IMAGE-BYTES'));
    const now = new Date().toISOString();
    await db.query("UPDATE job SET state = 'succeeded', remote_id = 'req_x', result_ref = ?, result_checksum = ?, completed_at = ? WHERE id = ?", ['private://' + key, 'a'.repeat(64), now, jobId]);
    const before = await inject({ method: 'GET', url: '/v1/projects/' + project.id + '/image-generations/' + gen.id });
    assert.equal(before.json().status, 'pending');
    assert.equal(before.json().candidates[0].status, 'pending');

    const repaired = await repairImageCandidates(db, { mediaStore, now: new Date() });
    assert.deepEqual(repaired.repaired, [jobId]);
    const after = await inject({ method: 'GET', url: '/v1/projects/' + project.id + '/image-generations/' + gen.id });
    assert.equal(after.json().status, 'succeeded');
    assert.equal(after.json().candidates[0].status, 'ready');
    assert.equal(after.json().candidates[0].checksum, 'a'.repeat(64));
    const second = await repairImageCandidates(db, { mediaStore });
    assert.deepEqual(second.repaired, [], 'repair is idempotent');
  } finally {
    await cleanup();
  }
});
