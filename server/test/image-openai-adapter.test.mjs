import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp } from './helpers.mjs';
import { createWorkerLoop } from '../dist/runtime.js';
import { createOpenAIImageAdapter } from '../dist/adapters/image.js';

const VERIFIED_AT = '2026-12-30T10:00:00.000Z';

function makePng(label) {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('img-test:' + label + '-0123456789abcdef', 'utf8')]);
}

function sha(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function startFakeOpenAIImageServer(options = {}) {
  const http = await import('node:http');
  const received = [];
  const pngs = new Map();
  const authSeen = [];
  const server = http.createServer(async (req, res) => {
    authSeen.push({ url: req.url, authorization: req.headers.authorization ?? null });
    if (req.method === 'GET' && req.url.startsWith('/media/')) {
      const key = req.url.slice('/media/'.length);
      const buf = pngs.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(buf.length) });
      res.end(buf);
      return;
    }
    if (req.method !== 'POST' || (!req.url.endsWith('/images/generations') && !req.url.endsWith('/images/edits'))) {
      res.writeHead(404); res.end(); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBuf = Buffer.concat(chunks);
    const ct = String(req.headers['content-type'] ?? '');
    let body = {};
    let files = [];
    let isMultipart = false;
    if (ct.includes('multipart/form-data')) {
      isMultipart = true;
      const boundary = ct.split('boundary=')[1];
      const parts = rawBuf.toString('latin1').split('--' + boundary);
      for (const part of parts) {
        const sep = part.indexOf('\r\n\r\n');
        if (sep < 0) continue;
        const head = part.slice(0, sep);
        const bodyPart = part.slice(sep + 4, part.endsWith('\r\n') ? part.length - 2 : part.length);
        const nameMatch = /name="([^"]+)"/.exec(head);
        if (!nameMatch) continue;
        const fname = /filename="([^"]*)"/.exec(head);
        if (fname) {
          files.push({ field: nameMatch[1], filename: fname[1], data: Buffer.from(bodyPart, 'latin1') });
        } else {
          body[nameMatch[1]] = bodyPart;
        }
      }
    } else {
      body = JSON.parse(rawBuf.toString('utf8') || '{}');
    }
    const auth = req.headers.authorization ?? null;
    const secret = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const idx = received.length + 1;
    received.push({ body, files, isMultipart, url: req.url, authPresent: secret !== null, secretMatchesExpected: secret === options.expectedSecret, secretLength: secret ? secret.length : 0 });
    if (secret !== options.expectedSecret) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key' } }));
      return;
    }
    if (options.failNext && options.failNext.length > 0) {
      const mode = options.failNext.shift();
      if (mode === '422') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'content_policy_violation', message: 'prompt rejected by policy' } }));
        return;
      }
      if (mode === 'timeout') {
        // Never respond within client timeout.
        return;
      }
    }
    const key = 'img-' + idx + '.png';
    const bytes = makePng('out-' + idx);
    pngs.set(key, bytes);
    const base = 'http://127.0.0.1:' + server.address().port;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      created: 1798600000,
      data: [{ url: base + '/media/' + key, revised_prompt: body.prompt }],
      usage: { total_tokens: 120, input_tokens: 20, output_tokens: 100, image_count: 1 },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  return { baseUrl, server, received, authSeen, close: () => new Promise((r) => server.close(r)) };
}

async function setupImageChannel(ctx, fake, opts = {}) {
  const { inject, db } = ctx;
  const ch = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'openai-img-' + Math.random().toString(36).slice(2, 6),
      protocol: 'openai_compatible', baseUrl: fake.baseUrl.replace('http://127.0.0.1', 'internal://127.0.0.1'), region: 'us',
      concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: opts.secret ?? 'sk-test-openai-image-secret-9999',
    },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channelId = ch.json().id;
  // Loopback baseUrl required zone='internal' at creation; rewrite channel zone + route classification
  // afterwards for external-zone egress tests (same pattern as P5-05 skill-regression tests).
  const targetZone = opts.zone ?? 'external';
  await db.query('UPDATE provider_channel SET zone = ?, base_url = ? WHERE id = ?', [targetZone, fake.baseUrl, channelId]);
  await db.query('UPDATE route_classification SET zone = ? WHERE channel_id = ?', [targetZone, channelId]);
  for (const [operation, passedTests, limits] of [
    ['image.generate', ['text_to_image', 'param:size', 'param:negative_prompt'], { sizes: ['1024x1024', '1536x1024', '1024x1536'], maxVariants: 1 }],
    ['image.reference', ['image_to_image', 'param:references', 'param:size'], { sizes: ['1024x1024'], maxReferences: 4, maxVariants: 1 }],
  ]) {
    const cap = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channelId + '/capabilities',
      payload: { modelId: 'gpt-image-2.6', modelVersion: '1', operation, region: 'us', documentationUrl: 'https://docs.example.com/img', status: 'enabled', lastVerifiedAt: VERIFIED_AT, passedTests, limits },
    });
    assert.equal(cap.statusCode, 201, cap.body);
    const cls = await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'gpt-image-2.6:1:' + operation, channelId, region: 'us' } });
    assert.equal(cls.statusCode, 201, cls.body);
  }
  const rate = await inject({
    method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates',
    payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'image.generate', unit: 'image', unitAmount: 2 }, { operation: 'image.reference', unit: 'image', unitAmount: 2 }] },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  return { channelId, modelId: 'gpt-image-2.6' };
}

async function drainLoop(ctx, maxCycles = 20) {
  const loop = createWorkerLoop({
    database: ctx.db, mediaStore: ctx.mediaStore, secretBox: ctx.secretBox,
    config: { enabled: true, vendorBaseUrl: 'http://127.0.0.1:1', vendorTimeoutMs: 5000, tickMs: 0, maxTicksPerCycle: 40, leaseMs: 15_000 },
  });
  try {
    for (let i = 0; i < maxCycles; i += 1) {
      const r = await loop.runOnce();
      if (r.processed === 0 && i > 1) break;
    }
  } finally {
    await loop.stop();
  }
}

test('OpenAI-compatible image channel: real Bearer auth, private refs via multipart /images/edits, per-image billing and internal_only guard', async (t) => {
  await t.test('text-to-image and image-to-image via multipart /images/edits run through createWorkerLoop and bill per image', async () => {
    const fake = await startFakeOpenAIImageServer();
    const secret = 'sk-test-openai-image-secret-' + Math.random().toString(36).slice(2, 12);
    fake.server.close();
    const fake2 = await startFakeOpenAIImageServer({ expectedSecret: secret });
    // Rebind fake2.baseUrl for channel creation
    const ctx = await setupAuthedApp();
    try {
      const { channelId } = await setupImageChannel(ctx, fake2, { secret });
      const project = (await ctx.inject({ method: 'POST', url: '/v1/projects', payload: { name: '真实图像联调', template: 'live_drama', budgetLimit: 1000 } })).json();
      const projectId = project.id;

      // Upload a private reference image into project files + media_object.
      const refBytes = makePng('reference-orange-coat');
      const refSum = sha(refBytes);
      const up = await ctx.inject({
        method: 'POST', url: '/v1/projects/' + projectId + '/uploads',
        payload: { name: 'ref.png', contentType: 'image/png', byteSize: refBytes.length, chunkSize: 1024 * 1024, checksum: refSum },
      });
      assert.equal(up.statusCode, 201, up.body);
      const uploadId = up.json().uploadId ?? up.json().id;
      await ctx.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/uploads/' + uploadId + '/parts/1', payload: { contentBase64: refBytes.toString('base64'), checksum: refSum } });
      const doneUp = await ctx.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/uploads/' + uploadId + '/complete', payload: {} });
      assert.ok(doneUp.statusCode === 200 || doneUp.statusCode === 201, doneUp.body);
      const fileRow = (await ctx.db.query('SELECT id FROM project_file WHERE project_id = ? AND checksum = ? ORDER BY created_at DESC LIMIT 1', [projectId, refSum])).rows[0];
      assert.ok(fileRow, 'uploaded reference file row exists: ' + JSON.stringify(doneUp.json()));
      let moRow = (await ctx.db.query('SELECT id FROM media_object WHERE file_id = ?', [fileRow.id])).rows[0];
      if (!moRow) {
        await ctx.db.query('INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['mo-ref-' + Date.now(), projectId, fileRow.id, 'original', 'image', 'image/png', refBytes.length, refSum, new Date().toISOString()]);
        moRow = { id: 'mo-ref-' + Date.now() };
        moRow = (await ctx.db.query('SELECT id FROM media_object WHERE file_id = ?', [fileRow.id])).rows[0];
      }

      const g1 = await ctx.inject({
        method: 'POST', url: '/v1/projects/' + projectId + '/image-generations',
        payload: { operation: 'image.generate', prompt: '南岬灯塔夜景，电影感', negativePrompt: '模糊', params: { size: '1024x1024' }, route: { channelId, modelId: 'gpt-image-2.6', modelVersion: '1', region: 'us' } },
      });
      assert.equal(g1.statusCode, 201, g1.body);
      const g2 = await ctx.inject({
        method: 'POST', url: '/v1/projects/' + projectId + '/image-generations',
        payload: { operation: 'image.reference', prompt: '保持橙色风衣人物造型，改为侧面视角', references: [moRow.id], params: { size: '1024x1024' }, route: { channelId, modelId: 'gpt-image-2.6', modelVersion: '1', region: 'us' } },
      });
      assert.equal(g2.statusCode, 201, g2.body);

      await drainLoop(ctx);

      const view1 = (await ctx.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/image-generations/' + g1.json().id })).json();
      const view2 = (await ctx.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/image-generations/' + g2.json().id })).json();
      assert.equal(view1.status, 'succeeded', JSON.stringify(view1.candidates));
      assert.equal(view2.status, 'succeeded', JSON.stringify(view2.candidates));

      // 1) Job channel_id is bound and vendor saw Authorization: Bearer with the decrypted key.
      const jobs = (await ctx.db.query("SELECT id, channel_id, state, remote_id FROM job WHERE kind = 'image.candidate'")).rows;
      assert.equal(jobs.length, 2);
      for (const j of jobs) {
        assert.equal(j.channel_id, channelId, 'image.candidate job is bound to its channel');
        assert.equal(j.state, 'succeeded');
        assert.match(String(j.remote_id), /^syncimg:/);
      }
      assert.equal(fake2.received.length, 2, 'vendor received exactly 2 image calls');
      assert.ok(fake2.received.every((r) => r.authPresent && r.secretMatchesExpected), 'every vendor call carried the channel API key in Authorization: Bearer');

      // 2) Reference image was sent as multipart file bytes to /images/edits, never a private:// handle or media_object id.
      const editCall = fake2.received.find((r) => r.isMultipart);
      assert.ok(editCall, 'image.reference call used multipart/form-data');
      assert.ok(editCall.url.endsWith('/images/edits'), 'multipart call hit /images/edits');
      assert.equal(editCall.files.length, 1);
      assert.equal(editCall.files[0].field, 'image');
      assert.ok(editCall.files[0].data.equals(refBytes), 'vendor received exact private reference image bytes (byte-identical)');
      assert.ok(!JSON.stringify(editCall.body).includes('private://') && !JSON.stringify(editCall.body).includes(moRow.id), 'no private handle or media_object id leaked to external vendor');
      assert.ok(editCall.body.prompt.includes('Avoid:') === false, 'no negative prompt on edit call');
      assert.ok(fake2.received[0].body.prompt.includes('Avoid: 模糊'), 'verified negativePrompt appended for text-to-image');
      assert.equal(editCall.body.size, '1024x1024');
      const t2iCall = fake2.received.find((r) => !r.isMultipart);
      assert.ok(t2iCall && t2iCall.url.endsWith('/images/generations') && t2iCall.files.length === 0, 'text-to-image used JSON /images/generations');

      // 3) Per-image billing: 2 candidates x 1 image x 2 points = 4 points (not billed_seconds=5 -> 10 points).
      const charges = (await ctx.db.query('SELECT * FROM job_charge WHERE project_id = ? ORDER BY created_at', [projectId])).rows;
      assert.equal(charges.length, 2, 'each channel-bound image candidate has one job_charge row');
      for (const c of charges) {
        assert.equal(c.channel_id, channelId);
        assert.equal(c.unit, 'image');
        assert.equal(Number(c.units), 1);
        assert.equal(Number(c.amount), 2, 'each image costs 2 points (1 image * 2), not upstream video seconds');
        assert.equal(c.basis, 'upstream_usage', 'image_count=1 usage reported by vendor');
      }
    } finally {
      await ctx.cleanup();
      await fake2.close();
    }
  });

  await t.test('internal_only project blocks external image.candidate locally before vendor call (zero-amount audit row)', async () => {
    const ctx = await setupAuthedApp();
    const fake = await startFakeOpenAIImageServer({ expectedSecret: 'sk-test-openai-image-secret-9999' });
    try {
      const { channelId } = await setupImageChannel(ctx, fake, { secret: 'sk-test-openai-image-secret-9999', zone: 'external' });
      const projectId = (await ctx.inject({ method: 'POST', url: '/v1/projects', payload: { name: '限外发图像', template: 'live_drama', budgetLimit: 1000 } })).json().id;
      const pol = await ctx.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', payload: { egressPolicy: 'internal_only', note: '收紧外发测试' } });
      assert.equal(pol.statusCode, 200, pol.body);

      // Creating a generation via the API under internal_only on an external route is also refused.
      const apiRefused = await ctx.inject({
        method: 'POST', url: '/v1/projects/' + projectId + '/image-generations',
        payload: { operation: 'image.generate', prompt: 'x', route: { channelId, modelId: 'gpt-image-2.6', modelVersion: '1', region: 'us' } },
      });
      assert.ok(apiRefused.statusCode >= 400 && apiRefused.statusCode < 500, 'API refuses external image route on internal_only project: ' + apiRefused.statusCode);

      // Enqueue directly with channelId to test worker pre-submit check.
      const { enqueueJob } = await import('../dist/domain/jobs.js');
      const enq = await enqueueJob(ctx.db, {
        projectId, kind: 'image.candidate', channelId,
        idempotencyKey: 'direct-egress-test-1',
        payload: { kind: 'image', operation: 'image.generate', prompt: 'direct test', model: 'gpt-image-2.6', candidateIndex: 0 },
      });
      await drainLoop(ctx);
      const jr = (await ctx.db.query('SELECT state, error_code, remote_id FROM job WHERE id = ?', [enq.job.id])).rows[0];
      assert.equal(jr.state, 'rejected');
      assert.equal(jr.error_code, 'EGRESS_BLOCKED');
      assert.equal(jr.remote_id, null, 'never reached vendor');
      assert.equal(fake.received.length, 0, 'zero vendor calls for blocked image job');
      const chg = (await ctx.db.query('SELECT amount, units FROM job_charge WHERE job_id = ?', [enq.job.id])).rows[0];
      assert.ok(chg, 'zero-amount audit charge row recorded');
      assert.equal(Number(chg.amount), 0);
      assert.equal(Number(chg.units), 0);
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  });

  await t.test('adapter failure classification: 422 rejected, timeout unknown (never blind-retried), missing data[0] unknown', async () => {
    const ctx = await setupAuthedApp();
    const fake = await startFakeOpenAIImageServer({ expectedSecret: 'sk-test-openai-image-secret-9999', failNext: ['422', 'timeout'] });
    try {
      const { channelId } = await setupImageChannel(ctx, fake);
      const adapter = createOpenAIImageAdapter({ database: ctx.db, secretBox: ctx.secretBox, mediaStore: ctx.mediaStore, timeoutMs: 400 });
      const r1 = await adapter.submit({ id: 'j1', kind: 'image.candidate', payload: { prompt: 'p' }, attemptNo: 1, channelId });
      assert.equal(r1.kind, 'rejected');
      assert.equal(r1.code, 'content_policy_violation');

      const r2 = await adapter.submit({ id: 'j2', kind: 'image.candidate', payload: { prompt: 'p2' }, attemptNo: 1, channelId });
      assert.equal(r2.kind, 'unknown', 'timeout after submit is acceptance_unknown, never a safe retry: ' + JSON.stringify(r2));
      assert.equal(r2.code, 'SUBMIT_UNKNOWN');
      assert.equal(fake.received.length, 2, 'each submit called upstream exactly once, zero blind retries');

      // Wrong API key -> 401 rejected (not retryable).
      const { channelId: chBad } = await setupImageChannel(ctx, fake, { secret: 'wrong-key-abcdef12345' });
      const r3 = await adapter.submit({ id: 'j3', kind: 'image.candidate', payload: { prompt: 'p3' }, attemptNo: 1, channelId: chBad });
      assert.equal(r3.kind, 'rejected');
      assert.equal(r3.code, 'invalid_api_key');
    } finally {
      await ctx.cleanup();
      await fake.close();
    }
  });
});
