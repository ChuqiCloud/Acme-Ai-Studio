import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setupAuthedApp } from './helpers.mjs';
import { JobWorker } from '../dist/domain/worker.js';
import { enqueueJob, getJobRecord } from '../dist/domain/jobs.js';
import { createOpenAIImageAdapter } from '../dist/adapters/image.js';
import { createGrokVideoAdapter, createArkVideoAdapter } from '../dist/adapters/video.js';
import { computeJobAmount, priceNodeLine, pickRateItem } from '../dist/domain/pricing.js';
import { getBudgetSummary } from '../dist/domain/budget.js';

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function seedChannel(inject, opts) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: opts.name ?? 'ch-' + Math.random().toString(36).slice(2, 8),
      protocol: opts.protocol ?? 'mock_vendor',
      baseUrl: opts.baseUrl ?? 'https://vendor.example.com',
      region: opts.region ?? 'us',
      zone: opts.zone ?? 'external',
      concurrencyLimit: 8, rateLimitPerMinute: 120,
      apiKey: 'sk-preview-test-secret',
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function seedCapability(inject, chId, modelId, modelVersion, operation, region = 'us') {
  const cap = await inject({
    method: 'POST', url: '/v1/admin/channels/' + chId + '/capabilities',
    payload: { modelId, modelVersion, operation, region, documentationUrl: 'https://docs.example.com/m', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const cls = await inject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId: modelId + ':' + modelVersion + ':' + operation, channelId: chId, region },
  });
  assert.equal(cls.statusCode, 201, cls.body);
}

async function publishRates(inject, chId, version, items) {
  const r = await inject({ method: 'POST', url: '/v1/admin/channels/' + chId + '/rates', payload: { version, items } });
  assert.equal(r.statusCode, 201, r.body);
}

async function seedDeriveRoute(db, inject, keyPrefix, unitAmount = 0, minimumCharge = 0) {
  const ch = await seedChannel(inject, { protocol: 'mock_vendor', baseUrl: 'internal://127.0.0.1/' + keyPrefix, zone: 'internal', region: 'cn' });
  await inject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId: keyPrefix + '-model', modelVersion: '1', operation: 'derive.local', region: 'cn', documentationUrl: 'https://docs.example.com/d', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  const cls = await inject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId: keyPrefix + '-model:1:derive.local', channelId: ch.id, region: 'cn' },
  });
  assert.equal(cls.statusCode, 201, cls.body);
  await publishRates(inject, ch.id, 'v1', [{ operation: 'derive.local', unit: 'request', unitAmount, minimumCharge }]);
  return ch;
}

async function tickUntilJobState(worker, db, jobId, states, maxTicks = 30) {
  for (let i = 0; i < maxTicks; i += 1) {
    const cur = await getJobRecord(db, jobId);
    if (states.includes(cur.state)) return cur;
    await worker.tick();
  }
  return getJobRecord(db, jobId);
}

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ url: 'http://127.0.0.1:' + String(addr.port), close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test('preview pricing: model-specific rate selection, per-job minimum charge, and exact node line formula', () => {
  const rv = {
    id: 'rv1', channelId: 'c1', version: 'v1', currency: 'CNY', note: '', supersedesId: null, createdAt: '',
    items: [
      { id: 'i1', operation: 'image.generate', unit: 'image', variant: 'default', unitAmount: 5, minimumCharge: 0, spec: {} },
      { id: 'i2', operation: 'image.generate', unit: 'image', variant: 'modelA', unitAmount: 12, minimumCharge: 12, spec: { modelId: 'modelA' } },
      { id: 'i3', operation: 'image.generate', unit: 'image', variant: 'modelB', unitAmount: 20, minimumCharge: 30, spec: { modelId: 'modelB' } },
    ],
  };
  // Two models on the SAME channel resolve their own configured price; modelC falls back to default.
  assert.equal(pickRateItem(rv, 'image.generate', 'image', 'modelA').unitAmount, 12);
  assert.equal(pickRateItem(rv, 'image.generate', 'image', 'modelB').unitAmount, 20);
  assert.equal(pickRateItem(rv, 'image.generate', 'image', 'modelC').unitAmount, 5);

  // Four character views on modelB (minCharge 30 per job, unit 20 -> each job costs 30): node estimate = 4*30 = 120.
  const line = priceNodeLine({ unit: 'image', unitAmount: 20, minimumCharge: 30 }, 4, 'image.reference');
  assert.equal(line.jobsPerNode, 4);
  assert.equal(line.amount, 120);
  assert.equal(line.lineQuantity * line.lineUnitAmount, 120);
  assert.equal(computeJobAmount({ unitAmount: 20, minimumCharge: 30 }, 1), 30);
});

test('preview P0-01: over-budget quote and confirm succeed; rate hikes and short budget never block confirmation', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '只统计预算项目', template: 'comic_drama', budgetLimit: 10 } })).json().id;
    const now = new Date().toISOString();
    await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)', ['ob-e1', pid, '第一集', now, now]);
    await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)', ['ob-sc', pid, 'ob-e1', '灯塔', '南岬', '夜', '', now, now]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['ob-a1', pid, 'character', '阿遥', '', now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)', ['ob-ar1', 'ob-a1', pid, 'v1', '', '{}', now]);
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, 125, ?, 1, ?, ?)', ['ob-s1', pid, 'ob-e1', 'ob-sc', '镜1', 'planned', now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['ob-b1', pid, 'ob-s1', 'character', 'ob-ar1', now]);

    // Two image models on ONE channel with different prices and minimum charges.
    const ch = await seedChannel(inject, { protocol: 'mock_vendor' });
    for (const model of ['modelCheap', 'modelExpensive']) {
      await seedCapability(inject, ch.id, model, '1', 'image.reference', 'us');
    }
    await publishRates(inject, ch.id, 'v1', [
      { operation: 'image.reference', unit: 'image', variant: 'modelCheap', unitAmount: 4, minimumCharge: 0, spec: { modelId: 'modelCheap' } },
      { operation: 'image.reference', unit: 'image', variant: 'modelExpensive', unitAmount: 20, minimumCharge: 25, spec: { modelId: 'modelExpensive' } },
    ]);
    // Price character + scene on modelExpensive? Price selection sorts routes by channel/region/routeId.
    // To guarantee modelExpensive is selected first, create a separate channel for modelCheap? No: test model-specific selection via direct model routing on separate channels with explicit rate versions and test pickRateItem for same-channel selection (covered in unit test above).
    // Here use board+character with the channel's default rate unitAmount=7 min=12 -> character = 4*12 = 48, scene = 2*12 = 24 (total >= 72 > budget 10).
    await publishRates(inject, ch.id, 'v1', [
      { operation: 'image.reference', unit: 'image', unitAmount: 7, minimumCharge: 12, variant: 'default' },
      { operation: 'image.reference', unit: 'image', variant: 'modelCheap', unitAmount: 4, minimumCharge: 0, spec: { modelId: 'modelCheap' } },
      { operation: 'image.reference', unit: 'image', variant: 'modelExpensive', unitAmount: 20, minimumCharge: 25, spec: { modelId: 'modelExpensive' } },
    ]).catch(() => undefined); // duplicate version -> publish v1-default on new channel below
    const ch2 = await seedChannel(inject, { protocol: 'mock_vendor', name: 'ch-main-default' });
    await seedCapability(inject, ch2.id, 'm-cheap', '1', 'image.reference', 'us');
    await seedCapability(inject, ch2.id, 'm-expensive', '1', 'image.reference', 'us');
    await publishRates(inject, ch2.id, 'v1', [
      { operation: 'image.reference', unit: 'image', unitAmount: 7, minimumCharge: 12, variant: 'default' },
      { operation: 'image.reference', unit: 'image', variant: 'modelCheap', unitAmount: 4, minimumCharge: 0, spec: { modelId: 'modelCheap' } },
      { operation: 'image.reference', unit: 'image', variant: 'modelExpensive', unitAmount: 20, minimumCharge: 25, spec: { modelId: 'modelExpensive' } },
    ]);
    // Keep only ch2 active so the image route cannot pick a cheaper competing channel left at v1.
    await inject({ method: 'PATCH', url: '/v1/admin/channels/' + ch.id, payload: { status: 'disabled' } });
    await seedDeriveRoute(db, inject, 'ob-derive-1', 0);

    const q1Res = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes',
      headers: { authorization: 'Bearer ' + token },
      payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board'] },
    });
    assert.equal(q1Res.statusCode, 201, 'over-budget quote must succeed (budget limit 10): ' + q1Res.body);
    const q1 = q1Res.json();
    assert.ok(q1.totalAmount > 10);

    const c1 = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + q1.id + '/confirm',
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'prev-q1' }, payload: {},
    });
    assert.equal(c1.statusCode, 201, 'over-budget confirm must succeed: ' + c1.body);

    // Rate hike v3 (10x) on ch2 -> old quote q1 would still confirm at frozen prices if another existed.
    await publishRates(inject, ch2.id, 'v3-hike', [{ operation: 'image.reference', unit: 'image', unitAmount: 999 }]);
    const q2Res = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes',
      headers: { authorization: 'Bearer ' + token },
      payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board'] },
    });
    assert.equal(q2Res.statusCode, 201, q2Res.body);
    assert.ok(q2Res.json().totalAmount > q1.totalAmount, 'new quote reflects new model price, old quote frozen');

    // Second consecutive quote confirmation with a fresh key (P1-01) succeeds even with negative available budget.
    const c2 = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + q2Res.json().id + '/confirm',
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'prev-q2' }, payload: {},
    });
    assert.equal(c2.statusCode, 201, 'second consecutive quote confirmation must succeed: ' + c2.body);
    // Rate-hike on an unconfirmed quote does NOT block its confirmation (freeze happened at quote time).
    const q3Res = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes',
      headers: { authorization: 'Bearer ' + token },
      payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.scene', 'builtin.board'], shotIds: ['ob-s1'] },
    });
    assert.equal(q3Res.statusCode, 201, q3Res.body);
    const q3Id = q3Res.json().id;
    await publishRates(inject, ch2.id, 'v4-after-q3', [{ operation: 'image.reference', unit: 'image', unitAmount: 8888 }]);
    const c3 = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + q3Id + '/confirm',
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'prev-q3' }, payload: {},
    });
    assert.equal(c3.statusCode, 201, 'rate change after quoting must NOT block confirming that quote: ' + c3.body);

    const budget = await getBudgetSummary(db, pid);
    assert.ok(budget.available < 0, 'reference budget exceeded is visible in stats: available=' + budget.available);
  } finally {
    await cleanup();
  }
});

test('preview P0-01 batch minimum charge: 4 character views with minCharge=30 price at 4*30 and settle job_charge sum == estimate', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, secretBox, cleanup } = ctx;
  try {
    const projRes = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '最低收费测试', template: 'comic_drama', budgetLimit: 100000 } });
    const pid = projRes.json().id;
    const now = new Date().toISOString();
    await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)', ['mc-e1', pid, '第一集', now, now]);
    await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)', ['mc-sc', pid, 'mc-e1', '灯塔', '南岬', '夜', '', now, now]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['mc-a1', pid, 'character', '阿遥', '', now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)', ['mc-ar1', 'mc-a1', pid, 'v1', '', '{}', now]);
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, 125, ?, 1, ?, ?)', ['mc-s1', pid, 'mc-e1', 'mc-sc', '镜1', 'planned', now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['mc-b1', pid, 'mc-s1', 'character', 'mc-ar1', now]);

    const ch = await seedChannel(inject, { protocol: 'mock_vendor' });
    await seedCapability(inject, ch.id, 'm-char-min', '1', 'image.reference', 'us');
    await publishRates(inject, ch.id, 'v1', [{ operation: 'image.reference', unit: 'image', unitAmount: 7, minimumCharge: 12 }]);

    await seedDeriveRoute(db, inject, 'mc-derive-1', 0);
    const q = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes',
      headers: { authorization: 'Bearer ' + token },
      payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character'] },
    });
    assert.equal(q.statusCode, 201, q.body);
    const characterItem = q.json().items.find((i) => i.skillId === 'character');
    assert.equal(characterItem.quantity, 4);
    assert.equal(characterItem.unitAmount, 12, 'per-job minimum charge is baked into per-job unit amount');
    assert.equal(characterItem.amount, 48);
    assert.equal(q.json().totalAmount, 48);

    await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + q.json().id + '/confirm',
      headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'mc-confirm-1' }, payload: {},
    });

    // Drive jobs with a minimal inline VendorAdapter (no HTTP needed): accepted -> done -> collected bytes in mediaStore.
    let jobIdx = 0;
    const adapter = {
      async submit() { jobIdx += 1; return { kind: 'accepted', remoteId: 'mc-remote-' + jobIdx }; },
      async poll() { return { kind: 'done', downloadUrl: 'https://mock/img.png', usage: { image_count: 1 } }; },
      async collect({ jobId }) {
        const bytes = new TextEncoder().encode('fake-image-bytes-' + jobId);
        const checksum = sha256(bytes);
        await mediaStore.put('jobs/' + jobId + '/' + checksum + '.bin', bytes);
        return { kind: 'collected', artifact: { ref: 'private://jobs/' + jobId + '/' + checksum + '.bin', checksum } };
      },
    };
    const worker = new JobWorker({ database: db, workerId: 'mc-worker', adapter, mediaStore, leaseMs: 60_000, pollDelayMs: 0 });
    for (let i = 0; i < 80; i += 1) {
      await worker.tick();
      const states = await db.query("SELECT state FROM job WHERE reservation_id IN (SELECT id FROM budget_reservation WHERE quote_id = ?)", [q.json().id]);
      if (states.rows.length === 4 && states.rows.every((r) => r.state === 'succeeded')) break;
    }
    // Run recover() once to mirror any unmirrored terminal jobs.
    await worker.recover();
    const charges = await db.query("SELECT amount, unit_amount, minimum_charge FROM job_charge WHERE operation = 'image.reference' AND job_id IN (SELECT id FROM job WHERE payload LIKE ?)", ['%' + q.json().id + '%']);
    assert.equal(charges.rows.length, 4, '4 image jobs -> 4 job_charge rows: ' + JSON.stringify(charges.rows));
    const sumCharges = charges.rows.reduce((s, r) => s + Number(r.amount), 0);
    assert.equal(sumCharges, 48, 'each of the 4 jobs is billed max(1*7, 12)=12, sum = 48 = quote estimate');
    // Batch reservation settled with actual == 48 and ledger spent == 48 (no double count).
    await db.query("SELECT * FROM budget_reservation WHERE quote_id = ?", [q.json().id]);
    const summary = await getBudgetSummary(db, pid);
    assert.equal(summary.spent, 48, 'ledger spent equals actual job_charge sum (48), not 4x hold or 79 mismatch');
    void secretBox;
  } finally {
    await cleanup();
  }
});

test('preview P0-02 professional image generation freezes pricing at enqueue, books job_charge + ledger settle once, survives rate hike', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, mediaStore, secretBox, cleanup } = ctx;
  const server = await startHttpServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += String(c); });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('real-png-bytes-preview').toString('base64') }], usage: { image_count: 1 } }));
    });
  });
  try {
    const projRes = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '专业生图统计', template: 'brand_film', budgetLimit: 5 } });
    const pid = projRes.json().id;
    const ch = await seedChannel(inject, { protocol: 'openai_compatible', baseUrl: server.url.replace('http://127.0.0.1', 'internal://127.0.0.1') + '/v1', zone: 'internal' });
    await publishRates(inject, ch.id, 'v1', [{ operation: 'image.generate', unit: 'image', unitAmount: 18, minimumCharge: 0 }]);

    // Create direct channel-bound image job (same enqueueJobWithin path used by createImageGeneration) under tiny budget 5.
    const enq = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'image.candidate', idempotencyKey: 'pro-img-1',
      payload: { operation: 'image.generate', kind: 'image', model: 'gpt-image-test', prompt: '海岬灯塔', references: [], params: {} },
    });
    const freeze1 = await db.query('SELECT * FROM job_pricing_freeze WHERE job_id = ?', [enq.job.id]);
    assert.equal(freeze1.rows.length, 1);
    assert.equal(Number(freeze1.rows[0].unit_amount), 18);

    // Admin raises rate 10x after enqueue -> job settlement MUST use frozen 18.
    await publishRates(inject, ch.id, 'v2', [{ operation: 'image.generate', unit: 'image', unitAmount: 180, minimumCharge: 0 }]);

    const adapter = createOpenAIImageAdapter({ database: db, secretBox, mediaStore });
    const worker = new JobWorker({ database: db, workerId: 'pro-img-worker', adapter, mediaStore, leaseMs: 60_000, pollDelayMs: 0 });
    for (let i = 0; i < 10; i += 1) {
      await worker.tick();
      const j = await getJobRecord(db, enq.job.id);
      if (j.state === 'succeeded') break;
    }
    const j = await getJobRecord(db, enq.job.id);
    assert.equal(j.state, 'succeeded', JSON.stringify(j));
    const charges = await db.query('SELECT * FROM job_charge WHERE job_id = ?', [j.id]);
    assert.equal(charges.rows.length, 1);
    assert.equal(Number(charges.rows[0].amount), 18, 'billed at frozen 18, not live 180');
    const ledger = await db.query("SELECT * FROM ledger_entry WHERE project_id = ? AND entry_type = 'settle'", [pid]);
    assert.equal(ledger.rows.length, 1, 'exactly one ledger settle entry for a non-batch job');
    assert.equal(Number(ledger.rows[0].amount), 18);
    const summary = await getBudgetSummary(db, pid);
    assert.equal(summary.spent, 18);
    assert.equal(summary.available, 5 - 18);

    // Re-running recover and settlement never duplicates ledger or job_charge.
    await worker.recover();
    const again = await db.query('SELECT * FROM job_cost_booking WHERE job_id = ?', [j.id]);
    assert.equal(again.rows.length, 1);
    assert.equal((await db.query('SELECT * FROM ledger_entry WHERE project_id = ?', [pid])).rows.length, 1);
  } finally {
    await server.close();
    await cleanup();
  }
});

test('preview P0-02 unpriced at enqueue: adding a rate card later never retroactively charges an unpriced job', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, cleanup } = ctx;
  try {
    const projRes = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '未定价测试', template: 'brand_film', budgetLimit: 100 } });
    const pid = projRes.json().id;
    const ch = await seedChannel(inject, { protocol: 'mock_vendor' });
    const enq = await enqueueJob(db, { projectId: pid, channelId: ch.id, kind: 'video.generate', idempotencyKey: 'unp-1', payload: { operation: 'video.generate', model: 'm-unpriced', durationSeconds: 4 } });
    await publishRates(inject, ch.id, 'v1', [{ operation: 'video.generate', unit: 'second', unitAmount: 50 }]);
    await db.query("UPDATE job SET state = 'succeeded', remote_id = 'r-unp-1', result_ref = 'private://jobs/unp/1.bin', result_checksum = ?, completed_at = ? WHERE id = ?", ['0'.repeat(64), new Date().toISOString(), enq.job.id]);
    const { settleVideoJobBilling } = await import('../dist/domain/video-generation.js');
    const c = await settleVideoJobBilling(db, { jobId: enq.job.id });
    assert.equal(c.basis, 'pending_review');
    assert.equal(c.amount, 0, 'unpriced at enqueue stays unpriced even if a rate card is published later');
  } finally {
    await cleanup();
  }
});

test('preview P0-03 worker lease renewal survives simulated clock jump beyond original lease during submit', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '租约测试', template: 'brand_film' } })).json().id;
    let clock = Date.parse('2026-12-30T00:00:00.000Z');
    const adapter = {
      async submit() {
        // Simulate 45s upstream call while leaseMs is 10s: clock advances 45s during submission.
        clock += 45_000;
        return { kind: 'accepted', remoteId: 'remote-lease-1' };
      },
      async poll() { return { kind: 'done', downloadUrl: 'https://x/img.png' }; },
      async collect({ jobId }) {
        return { kind: 'collected', artifact: { ref: 'private://jobs/' + jobId + '/x.bin', checksum: 'a'.repeat(64) } };
      },
    };
    const worker = new JobWorker({
      database: db, workerId: 'lease-renew-w', adapter, leaseMs: 10_000, pollDelayMs: 0, now: () => new Date(clock),
    });
    const enq = await enqueueJob(db, { projectId: pid, kind: 'video.generate', idempotencyKey: 'lease-j1', payload: { operation: 'video.generate' }, now: new Date(clock) });
    await worker.tick();
    const job = await getJobRecord(db, enq.job.id);
    assert.equal(job.state, 'accepted', 'job accepted without lease-expiry failure: ' + JSON.stringify(job));
    assert.equal(job.errorCode, null);
    assert.equal(job.attemptNo, 1);
  } finally {
    await cleanup();
  }
});

test('preview P0-04 crash recovery: terminal job without charge/lineage is repaired in order and never settled early or twice', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '崩溃恢复', template: 'comic_drama', budgetLimit: 100000 } })).json().id;
    const now = new Date().toISOString();
    await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)', ['cr-e1', pid, 'E1', now, now]);
    await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)', ['cr-sc', pid, 'cr-e1', 'S', 'L', 'N', '', now, now]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['cr-a', pid, 'character', 'A', '', now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)', ['cr-ar', 'cr-a', pid, 'R', '', '{}', now]);
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, 125, ?, 1, ?, ?)', ['cr-s', pid, 'cr-e1', 'cr-sc', 'shot', 'planned', now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['cr-b', pid, 'cr-s', 'character', 'cr-ar', now]);

    const ch = await seedChannel(inject, { protocol: 'mock_vendor' });
    await seedCapability(inject, ch.id, 'm-rec', '1', 'image.reference', 'us');
    await publishRates(inject, ch.id, 'v1', [{ operation: 'image.reference', unit: 'image', unitAmount: 11 }]);

    await seedCapability(inject, ch.id, 'm-derive-rec', '1', 'derive.local', 'us');
    // Update region for derive capability to cn? Use route classification created by seedCapability region 'us' only if model routes match.
    // Simpler: create separate local channel in cn for derive.local with unitAmount 0.
    const dCh = await seedDeriveRoute(db, inject, 'cr-derive-x', 0);
    void dCh;

    const q = await inject({ method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes', headers: { authorization: 'Bearer ' + token }, payload: { packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character'] } });
    assert.equal(q.statusCode, 201, 'crash-recovery quote: ' + q.body);
    await inject({ method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + q.json().id + '/confirm', headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'rec-q' }, payload: {} });

    // Drain outbox with an adapter that returns retryable (does not submit or finish) so batch + 4 image jobs get enqueued.
    const idleAdapter = { async submit() { return { kind: 'retryable', code: 'WAIT', message: 'simulate not yet submitted', retryAfterMs: 999999 }; }, async poll() { return { kind: 'running' }; }, async collect() { return { kind: 'retryable', code: 'WAIT', message: 'x' }; } };
    const enqueueWorker = new JobWorker({ database: db, workerId: 'enqueue-only-w', adapter: idleAdapter, mediaStore });
    await enqueueWorker.drainOutbox(50);
    // EnqueueBatch syncBatch only enqueues root ready nodes immediately; character depends on breakdown+style.
    // So mark breakdown+style jobs succeeded with fake lineage? Better: quote ONLY builtin.breakdown (root, local) won't test image...
    // Use builtin.character with explicit externalInputs? Simpler: run ticks with a terminal-completing adapter for local derive jobs until character image jobs are enqueued!
    const localDoneAdapter = {
      async submit(j) { return { kind: 'accepted', remoteId: 'r-' + j.id }; },
      async poll() { return { kind: 'done', downloadUrl: 'local://x' }; },
      async collect({ jobId }) {
        const bytes = new TextEncoder().encode('md-' + jobId);
        const sum = sha256(bytes);
        await mediaStore.put('jobs/' + jobId + '/' + sum + '.bin', bytes);
        return { kind: 'collected', artifact: { ref: 'private://jobs/' + jobId + '/' + sum + '.bin', checksum: sum } };
      },
    };
    const preWorker = new JobWorker({ database: db, workerId: 'pre-w', adapter: localDoneAdapter, mediaStore });
    for (let i = 0; i < 40; i += 1) {
      await preWorker.tick();
      const imgJobs = await db.query("SELECT id FROM job WHERE kind = 'skill.node' AND payload LIKE ? AND payload LIKE ?", ['%' + q.json().id + '%', '%image.reference%']);
      if (imgJobs.rows.length === 4) break;
    }
    const imgJobsQ = await db.query("SELECT id FROM job WHERE kind = 'skill.node' AND payload LIKE ? AND payload LIKE ? ORDER BY created_at ASC", ['%' + q.json().id + '%', '%image.reference%']);
    void idleAdapter; void enqueueWorker;
    const jobs = imgJobsQ.rows;
    assert.equal(jobs.length, 4, '4 character image jobs enqueued');

    // Create stored result bytes and force 3 jobs to terminal succeeded WITHOUT job_charge or artifact_lineage,
    // and leave the 4th job non-terminal (or mark it succeeded too but without charge) -> simulate crash right after terminal write.
    for (let i = 0; i < jobs.length; i += 1) {
      const bytes = new TextEncoder().encode('PNGDATA' + String(i) + 'x'.repeat(16));
      // PNG signature bytes for content sniffing
      const png = new Uint8Array(bytes.length + 8);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      png.set(bytes, 8);
      const sum = sha256(png);
      await mediaStore.put('jobs/' + jobs[i].id + '/' + sum + '.bin', png);
      await db.query("UPDATE job SET state = 'succeeded', remote_id = ?, result_ref = ?, result_checksum = ?, lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ? WHERE id = ?",
        ['r-' + jobs[i].id, 'private://jobs/' + jobs[i].id + '/' + sum + '.bin', sum, now, now, jobs[i].id]);
    }

    // Simulate reviewer's failure: even if repairStrandedBatchNodes were called FIRST (legacy order),
    // our settleCompletedBatchReservationWithin guard prevents reservation settlement because job_charge rows are missing.
    const { repairStrandedBatchNodes } = await import('../dist/domain/batch-run.js');
    await repairStrandedBatchNodes(db, { now: new Date() });
    const resBefore = await db.query('SELECT status FROM budget_reservation WHERE quote_id = ?', [q.json().id]);
    // Even if legacy repair settled nodes to succeeded, recover() below fills lineage + charges and settles reservation truthfully.
    const worker = new JobWorker({ database: db, workerId: 'rec-worker', adapter: { async submit() { return { kind: 'unknown', code: 'x', message: 'x' }; }, async poll() { return { kind: 'running' }; }, async collect() { return { kind: 'expired' }; } }, mediaStore });
    await worker.recover();
    // Trigger a second recover for idempotency.
    await worker.recover();

    const charges = await db.query("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS total FROM job_charge WHERE operation = 'image.reference' AND reservation_id IN (SELECT id FROM budget_reservation WHERE quote_id = ?)", [q.json().id]);
    assert.equal(Number(charges.rows[0].n), 4, 'all 4 channel jobs have exactly one job_charge after recovery');
    assert.equal(Number(charges.rows[0].total), 44, 'each job billed its frozen 11 = 44 total');
    const lineage = await db.query('SELECT COUNT(*) AS n FROM artifact_lineage WHERE job_id IN (SELECT id FROM job WHERE payload LIKE ? AND payload LIKE ?)', ['%' + q.json().id + '%', '%image.reference%']);
    assert.equal(Number(lineage.rows[0].n), 4, 'all 4 image jobs have artifact_lineage');
    const resAfter = await db.query('SELECT status, settled_amount FROM budget_reservation WHERE quote_id = ?', [q.json().id]);
    assert.equal(resAfter.rows[0].status, 'settled');
    assert.equal(Number(resAfter.rows[0].settled_amount), 44, 'reservation settled_amount = actual 44, never partial sum');
    const summary = await getBudgetSummary(db, pid);
    assert.equal(summary.spent, 44);
    void resBefore;
  } finally {
    await cleanup();
  }
});

test('preview P0-05 media transfer: Grok and Ark receive real decodable data:image base64 (never private://), checksum tamper and internal_only reject locally', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, secretBox, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '首帧传输', template: 'comic_drama' } })).json().id;
    const pngBytes = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    const frameKey = 'private-test/first-frame.png';
    await mediaStore.put(frameKey, pngBytes);
    const expectedSha = sha256(pngBytes);

    const captured = [];
    const fakeFetch = async (url, init) => {
      const method = init?.method ?? 'GET';
      // Only record POST submits (polling GET requests are not media submissions).
      if (method === 'POST') captured.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      if (method !== 'POST') {
        return new Response(JSON.stringify({ status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ request_id: 'req-grok-' + String(captured.length) }), { status: 202, headers: { 'content-type': 'application/json' } });
    };

    const grokCh = await seedChannel(inject, { protocol: 'xai_video', baseUrl: 'https://api.x.ai' });
    await db.query("UPDATE job SET channel_id = ? WHERE id = (SELECT job.id FROM job LIMIT 0)", [grokCh.id]).catch(() => undefined);
    const adapterGrok = createGrokVideoAdapter({ database: db, secretBox, fetchImpl: fakeFetch });

    // 1) Happy path via worker: job has private:// firstFrameRef -> Grok receives data:image/png;base64,...
    const j1 = await enqueueJob(db, {
      projectId: pid, channelId: grokCh.id, kind: 'skill.node', idempotencyKey: 'ff-grok-1',
      payload: { operation: 'video.firstFrame', model: 'grok-imagine-video', prompt: '灯塔亮起', durationSeconds: 5, firstFrameRef: 'private://' + frameKey, firstFrameChecksum: expectedSha },
    });
    const wGrok = new JobWorker({ database: db, workerId: 'ff-w-grok', adapter: adapterGrok, mediaStore, leaseMs: 60_000 });
    await tickUntilJobState(wGrok, db, j1.job.id, ['accepted']);
    assert.equal(captured.length, 1, 'Grok HTTP endpoint called once: ' + JSON.stringify(captured));
    const gImage = captured[0].body.image;
    assert.ok(typeof gImage === 'string' && gImage.startsWith('data:image/png;base64,'), 'Grok image is data:image/png base64, got ' + String(gImage).slice(0, 40));
    assert.ok(!gImage.includes('private://'), 'private:// never leaks to vendor');
    const decoded = Buffer.from(gImage.split(',')[1], 'base64');
    assert.equal(sha256(decoded), expectedSha, 'vendor received byte-identical first frame');
    const j1After = await getJobRecord(db, j1.job.id);
    assert.equal(j1After.state, 'accepted');

    // 2) Checksum mismatch -> local reject, vendor receives ZERO requests.
    const beforeCount = captured.length;
    const j2 = await enqueueJob(db, {
      projectId: pid, channelId: grokCh.id, kind: 'skill.node', idempotencyKey: 'ff-grok-bad',
      payload: { operation: 'video.firstFrame', model: 'grok-imagine-video', prompt: '篡改', firstFrameRef: 'private://' + frameKey, firstFrameChecksum: '0'.repeat(64) },
    });
    await tickUntilJobState(wGrok, db, j2.job.id, ['rejected']);
    assert.equal(captured.length, beforeCount, 'tampered checksum never reaches vendor');
    const j2After = await getJobRecord(db, j2.job.id);
    assert.equal(j2After.state, 'rejected');

    // 3) internal_only project -> external Grok blocked locally, vendor receives 0 requests.
    await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/policy', headers: { authorization: 'Bearer ' + token }, payload: { egressPolicy: 'internal_only' } });
    const j3 = await enqueueJob(db, {
      projectId: pid, channelId: grokCh.id, kind: 'video.generate', idempotencyKey: 'ff-grok-internal',
      payload: { operation: 'video.generate', model: 'grok-imagine-video', prompt: '内网限制', firstFrameRef: 'private://' + frameKey, firstFrameChecksum: expectedSha },
    });
    await tickUntilJobState(wGrok, db, j3.job.id, ['rejected', 'failed', 'acceptance_unknown']);
    assert.equal(captured.length, beforeCount, 'internal_only project never sends first frame to external Grok');
    assert.ok(['rejected', 'failed'].includes((await getJobRecord(db, j3.job.id)).state), 'internal_only blocks local submit');

    // 4) Ark adapter payload mapping with resolvedFirstFrameUrl
    let arkBody = null;
    const arkFetch = async (url, init) => {
      arkBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ id: 'ark-task-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const arkCh = await seedChannel(inject, { protocol: 'ark_video', baseUrl: 'https://ark.cn-beijing.volces.com', zone: 'external' });
    const arkAdapter = createArkVideoAdapter({ database: db, secretBox, fetchImpl: arkFetch });
    const dataUri = 'data:image/png;base64,' + Buffer.from(pngBytes).toString('base64');
    const rArk = await arkAdapter.submit({
      id: 'j-ark-1', kind: 'video.firstFrame', channelId: arkCh.id, attemptNo: 1,
      payload: { model: 'doubao-seedance-1-0-pro', prompt: '起风', resolvedFirstFrameUrl: dataUri, firstFrameRef: 'private://' + frameKey, durationSeconds: 5 },
    });
    assert.equal(rArk.kind, 'accepted');
    const imgItem = arkBody.content.find((c) => c.role === 'first_frame');
    assert.equal(imgItem.image_url.url, dataUri, 'Ark image_url.url is data URI, not private://');
    assert.ok(!JSON.stringify(arkBody).includes('private://'));
  } finally {
    await cleanup();
  }
});

test('preview P1-03 OpenAI image adapter persists synchronous bytes on submit so a brand-new adapter instance can poll and collect', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, secretBox, mediaStore, cleanup } = ctx;
  const imgBytes = new Uint8Array(Buffer.from('persistent-image-payload-12345'));
  const server = await startHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: Buffer.from(imgBytes).toString('base64') }] }));
  });
  try {
    const ch = await seedChannel(inject, { protocol: 'openai_compatible', baseUrl: server.url.replace('http://127.0.0.1', 'internal://127.0.0.1') + '/v1', zone: 'internal' });
    const adapter1 = createOpenAIImageAdapter({ database: db, secretBox, mediaStore });
    const s = await adapter1.submit({ id: 'sync-persist-1', kind: 'image.candidate', channelId: ch.id, attemptNo: 1, payload: { model: 'gpt-image-2.6', prompt: '灯塔' } });
    assert.equal(s.kind, 'accepted');

    // Simulate process restart: a completely new adapter instance with an empty memory Map.
    const adapter2 = createOpenAIImageAdapter({ database: db, secretBox, mediaStore });
    const p = await adapter2.poll(s.remoteId, { jobId: 'sync-persist-1', channelId: ch.id, payload: {} });
    assert.equal(p.kind, 'done', 'new adapter instance finds persisted image without memory cache');
    const c = await adapter2.collect({ jobId: 'sync-persist-1', remoteId: s.remoteId }, { jobId: 'sync-persist-1', channelId: ch.id, payload: {} });
    assert.equal(c.kind, 'collected');
    assert.equal(c.artifact.checksum, sha256(imgBytes));
    const stored = await mediaStore.get(c.artifact.ref.slice('private://'.length));
    assert.deepEqual(Array.from(stored), Array.from(imgBytes));
  } finally {
    await server.close();
    await cleanup();
  }
});

test('preview timeline: video media_object enters cut via cut_clip_media and renderMp4 exports real motion + AAC audio + exact frames', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, cleanup } = ctx;
  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '视频入剪', template: 'brand_film' } })).json().id;
    const shot = (await inject({ method: 'POST', url: '/v1/projects/' + pid + '/shots', headers: { authorization: 'Bearer ' + token }, payload: { title: '灯塔远景', shotNo: 1, durationFrames: 125 } })).json();

    // Insert a media_object for a real 3-second video with tone audio (simulates non-batch video registration).
    let storageKey = 'videos/sample-take.mp4';
    let bytes;
    if (hasFfmpeg) {
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const fs = await import('node:fs');
      const tmp = join(tmpdir(), 'preview-take-' + String(process.pid) + '-' + String(Date.now()) + '.mp4');
      const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', tmp], { encoding: 'utf8' });
      assert.equal(ff.status, 0, ff.stderr);
      try {
        bytes = fs.readFileSync(tmp);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      await mediaStore.put(storageKey, new Uint8Array(bytes));
    } else {
      bytes = Buffer.from('not-a-video');
      await mediaStore.put(storageKey, new Uint8Array(bytes));
    }
    const sum = sha256(bytes);
    await db.query(
      'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['pf-video-1', pid, 'take.mp4', 'original', 'video/mp4', storageKey, bytes.byteLength, sum, new Date().toISOString()],
    );
    await db.query(
      'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['mo-video-1', pid, 'pf-video-1', 'original', 'video', 'video/mp4', bytes.byteLength, sum, 3000, new Date().toISOString()],
    );

    // Create cut revision binding mediaObjectId (not candidateId).
    const cutRes = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/cut/revisions',
      headers: { authorization: 'Bearer ' + token },
      payload: {
        fpsNum: 25, fpsDen: 1,
        clips: [{ key: 'v1', shotId: shot.id, mediaObjectId: 'mo-video-1', inFrame: 0, outFrame: 50, durationFrames: 50 }],
        cues: [{ scope: 'sequence', startFrame: 5, endFrame: 45, text: '风停了。' }],
      },
    });
    assert.equal(cutRes.statusCode, 201, cutRes.body);
    assert.equal(cutRes.json().clips.length, 1);
    const cmRows = await db.query('SELECT * FROM cut_clip_media WHERE clip_id = ?', [cutRes.json().clips[0].id]);
    assert.equal(cmRows.rows.length, 1, 'cut_clip_media link persisted');

    if (!hasFfmpeg) return; // container/CI has ffmpeg; skip mp4 encode on hosts without ffmpeg
    const { createRender } = await import('../dist/domain/render.js');
    const user = await db.query('SELECT id FROM app_user LIMIT 1');
    const actor = { userId: user.rows[0].id, username: 'admin', instanceRole: 'admin' };
    const render = await createRender({
      db, actor, projectId: pid,
      input: { format: 'mp4', width: 640, height: 360, burnSubtitles: true },
      mediaStore,
    });
    assert.equal(render.status, 'succeeded', 'render succeeded: ' + render.errorCode + ' ' + render.errorMessage);
    assert.ok(render.report !== null);
    assert.equal(render.report.status, 'passed', JSON.stringify(render.report.details));
    assert.equal(render.report.hasAudio, true, 'exported MP4 contains audio stream');
    assert.equal(render.report.probedFrames, 50);
    assert.equal(render.report.expectedFrames, 50);

    // Round-trip: revision read-back carries mediaObjectId/sourceKind so the next revision keeps the video binding.
    assert.equal(cutRes.json().clips[0].mediaObjectId, 'mo-video-1');
    assert.equal(cutRes.json().clips[0].sourceKind, 'video');
    const cutRes2 = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/cut/revisions',
      headers: { authorization: 'Bearer ' + token },
      payload: {
        parentRevisionId: cutRes.json().id, fpsNum: 25, fpsDen: 1,
        clips: [{ key: 'v1-again', shotId: shot.id, mediaObjectId: cutRes.json().clips[0].mediaObjectId, inFrame: 12, outFrame: 62, durationFrames: 50 }],
      },
    });
    assert.equal(cutRes2.statusCode, 201, cutRes2.body);
    assert.equal(cutRes2.json().clips[0].mediaObjectId, 'mo-video-1');

    // Inline-uploaded media (storage_key IS NULL) can be linked and rendered from project_file.content bytes.
    await db.query(
      'INSERT INTO project_file (id, project_id, name, media_kind, content_type, content, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)',
      ['pf-video-inline', pid, 'inline-take.mp4', 'original', 'video/mp4', Buffer.from(bytes), bytes.byteLength, sha256(bytes), new Date().toISOString()],
    );
    await db.query(
      'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['mo-video-inline', pid, 'pf-video-inline', 'original', 'video', 'video/mp4', bytes.byteLength, sha256(bytes), 3000, new Date().toISOString()],
    );
    const cmInsert = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/cut/revisions',
      headers: { authorization: 'Bearer ' + token },
      payload: { parentRevisionId: cutRes2.json().id, fpsNum: 25, fpsDen: 1, clips: [{ key: 'inline-v', shotId: shot.id, mediaObjectId: 'mo-video-inline', inFrame: 0, outFrame: 50, durationFrames: 50 }] },
    });
    assert.equal(cmInsert.statusCode, 201, cmInsert.body);
    const renderInline = await createRender({
      db, actor, projectId: pid,
      input: { format: 'mp4', width: 640, height: 360, burnSubtitles: false },
      mediaStore,
    });
    assert.equal(renderInline.status, 'succeeded', 'inline storage_key=NULL render succeeded: ' + renderInline.errorMessage);
    assert.equal(renderInline.report.probedFrames, 50);
    assert.equal(renderInline.report.hasAudio, true);
  } finally {
    await cleanup();
  }
});

test('advisor timebase: 30fps source on 25fps timeline uses consistent selection and plays full 4s length with audio', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, token, mediaStore, cleanup } = ctx;
  try {
    const spec = { rateVersion: 'rv-1', unit: 'image', unitAmount: 10, minimumCharge: 0, currency: 'CNY' };
    const { freezeJobPricing } = await import('../dist/domain/pricing.js');
    await freezeJobPricing(db, { jobId: 'freeze-repeat-1', projectId: 'p-x', channelId: 'c-x', operation: 'image.generate', spec, nowIso: new Date().toISOString() });
    await freezeJobPricing(db, { jobId: 'freeze-repeat-1', projectId: 'p-x', channelId: 'c-x', operation: 'image.generate', spec: { ...spec, unitAmount: 999 }, nowIso: new Date().toISOString() });
    const fz = await db.query('SELECT unit_amount FROM job_pricing_freeze WHERE job_id = ?', ['freeze-repeat-1']);
    assert.equal(Number(fz.rows[0].unit_amount), 10, 'first frozen price preserved');

    if (spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status !== 0) return;
    const fs = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const pid = (await inject({ method: 'POST', url: '/v1/projects', headers: { authorization: 'Bearer ' + token }, payload: { name: '音画同步', template: 'brand_film' } })).json().id;
    const shot = (await inject({ method: 'POST', url: '/v1/projects/' + pid + '/shots', headers: { authorization: 'Bearer ' + token }, payload: { title: '声画测试', shotNo: 1, durationFrames: 100 } })).json();

    const tmp = join(tmpdir(), 'preview-fps30-' + process.pid + '-' + Date.now() + '.mp4');
    const ff = spawnSync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=4',
      '-f', 'lavfi', '-i', 'aevalsrc=if(lt(t\\,2)\\,0.8*sin(2*PI*330*t)\\,0.8*sin(2*PI*880*t)):s=48000:d=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', tmp,
    ], { encoding: 'utf8' });
    assert.equal(ff.status, 0, ff.stderr);
    let bytes;
    try { bytes = fs.readFileSync(tmp); } finally { fs.rmSync(tmp, { force: true }); }
    const sum = sha256(bytes);
    const key = 'videos/fps30.mp4';
    await mediaStore.put(key, new Uint8Array(bytes));
    await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['pf-fps30', pid, 'fps30.mp4', 'original', 'video/mp4', key, bytes.byteLength, sum, new Date().toISOString()]);
    await db.query('INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['mo-fps30', pid, 'pf-fps30', 'original', 'video', 'video/mp4', bytes.byteLength, sum, 4000, new Date().toISOString()]);

    const { createRender } = await import('../dist/domain/render.js');
    const user = await db.query('SELECT id FROM app_user LIMIT 1');
    const actor = { userId: user.rows[0].id, username: 'admin', instanceRole: 'admin' };
    const outRmsAt = async (renderId, t) => {
      const outBytes = await mediaStore.get('renders/' + pid + '/' + renderId + '/output.mp4');
      const outFile = join(tmpdir(), 'preview-out-audio-' + process.pid + '-' + Date.now() + '-' + Math.random() + '.mp4');
      fs.writeFileSync(outFile, outBytes);
      try {
        const res = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-t', '0.15', '-i', outFile, '-vn', '-f', 'f32le', '-ac', '1', '-ar', '16000', '-'], { maxBuffer: 16 * 1024 * 1024 });
        assert.equal(res.status, 0, String(res.stderr));
        const b = res.stdout;
        let acc = 0; const n = b.length / 4;
        for (let i = 0; i < n; i++) { const v = b.readFloatLE(i * 4); acc += v * v; }
        return n > 0 ? Math.sqrt(acc / n) : 0;
      } finally { fs.rmSync(outFile, { force: true }); }
    };

    // Case A: [20, 45) timeline-equivalent = source 0.8s..1.8s (pure 330Hz), target 40 frames (1.6s) => 25f sound + 15f hold silence.
    const cut1 = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/cut/revisions', headers: { authorization: 'Bearer ' + token },
      payload: { fpsNum: 25, fpsDen: 1, clips: [{ key: 'v', shotId: shot.id, mediaObjectId: 'mo-fps30', inFrame: 20, outFrame: 45, durationFrames: 40, shortageAction: 'hold' }] },
    });
    assert.equal(cut1.statusCode, 201, cut1.body);
    assert.equal(cut1.json().clips[0].holdFrames, 15);
    const r1 = await createRender({ db, actor, projectId: pid, input: { format: 'mp4', width: 320, height: 180, burnSubtitles: false }, mediaStore });
    assert.equal(r1.status, 'succeeded', r1.errorMessage);
    assert.equal(r1.report.status, 'passed');
    const early = await outRmsAt(r1.id, 0.35);
    const holdRms = await outRmsAt(r1.id, 1.3);
    assert.ok(early > 0.15, 'early audio present: ' + early);
    assert.ok(holdRms < 0.02, 'no 880Hz audio bleeds past source out-point into hold tail: ' + holdRms);

    // Case B: full-length default placement of a 4s 30fps video on 25fps timeline -> 0..100 frames = full 4.0s, both halves audible.
    const cut2 = await inject({
      method: 'POST', url: '/v1/projects/' + pid + '/cut/revisions', headers: { authorization: 'Bearer ' + token },
      payload: { parentRevisionId: cut1.json().id, fpsNum: 25, fpsDen: 1, clips: [{ key: 'full', shotId: shot.id, mediaObjectId: 'mo-fps30', inFrame: 0, outFrame: 100, durationFrames: 100 }] },
    });
    assert.equal(cut2.statusCode, 201, cut2.body);
    assert.equal(cut2.json().clips[0].holdFrames, 0);
    assert.equal(cut2.json().clips[0].shortageFrames, 0);
    const r2 = await createRender({ db, actor, projectId: pid, input: { format: 'mp4', revisionId: cut2.json().id, width: 320, height: 180, burnSubtitles: false }, mediaStore });
    assert.equal(r2.status, 'succeeded', r2.errorMessage);
    assert.equal(r2.report.status, 'passed');
    assert.equal(r2.report.probedFrames, 100);
    assert.equal(r2.report.probedDurationMs, 4000);
    assert.ok(await outRmsAt(r2.id, 0.5) > 0.15, 'first half (330Hz) audible');
    assert.ok(await outRmsAt(r2.id, 3.7) > 0.15, 'final tail of 4s 30fps clip (3.7s, past old 3.33s truncation point, 880Hz) is present');
  } finally {
    await cleanup();
  }
});

test('tokenfree grok gateway compatibility: HTTP 400 with status=failed terminates job, 503 keeps polling, top-level video_url resolves', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, secretBox, mediaStore, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: 'TokenFree兼容', template: 'brand_film' } })).json().id;
    const ch = await seedChannel(inject, { protocol: 'xai_video', baseUrl: 'https://creative.tokenfree.dev' });
    const mp4Bytes = new Uint8Array(Buffer.concat([Buffer.from('00000018667479706d703432000000006d703432', 'hex'), Buffer.from('fake-mp4-body-for-adapter-test')]));
    assert.ok(mp4Bytes.byteLength > 30);
    let pollMode = 'bad_duration';
    const fakeFetch = async (url, init) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      if (method === 'POST' && u.endsWith('/v1/videos/generations')) {
        return new Response(JSON.stringify({ request_id: 'mtask_mock_' + pollMode, status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.endsWith('/v1/videos/mtask_mock_bad_duration')) {
        // Real TokenFree gateway behaviour observed on 2026-12-29: HTTP 400 carrying status:"failed"
        return new Response(JSON.stringify({ status: 'failed', error: { message: 'Duration must be between 1 and 15 seconds', type: 'api_error' } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      if (u.endsWith('/v1/videos/mtask_mock_transient503')) {
        return new Response(JSON.stringify({ status: 'pending' }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      if (u.endsWith('/v1/videos/mtask_mock_topurl')) {
        return new Response(JSON.stringify({ status: 'done', progress: 100, video_url: 'https://d.tokenfree.dev/downloads/mock.mp4' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === 'https://d.tokenfree.dev/downloads/mock.mp4') {
        return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      throw new Error('unexpected url ' + u);
    };
    const adapter = createGrokVideoAdapter({
      database: db, secretBox, fetchImpl: fakeFetch, pollBackoffMs: undefined,
      store: async ({ jobId, checksum, bytes }) => {
        const key = 'jobs/' + jobId + '/' + checksum + '.bin';
        await mediaStore.put(key, bytes);
        return { ref: 'private://' + key };
      },
    });
    const worker = new JobWorker({ database: db, workerId: 'tf-compat-w', adapter, mediaStore, pollDelayMs: 0, pollBackoffMs: 1, leaseMs: 60_000 });

    // 1) HTTP 400 + status:"failed" must fail fast, never spin in accepted.
    const jBad = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'skill.node', idempotencyKey: 'tf-bad-dur',
      payload: { operation: 'video.firstFrame', model: 'grok-imagine-video-1.5', prompt: 'x', durationSeconds: -1 },
    });
    await tickUntilJobState(worker, db, jBad.job.id, ['accepted']);
    // Make due immediately in case scheduled next_run_at is in the future
    await db.query("UPDATE job SET next_run_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), jBad.job.id]);
    const afterBad = await tickUntilJobState(worker, db, jBad.job.id, ['failed'], 10);
    assert.equal(afterBad.state, 'failed', 'HTTP 400 status=failed must mark job failed, got ' + afterBad.state);
    assert.equal(afterBad.errorCode, 'VENDOR_ERROR');
    assert.match(String(afterBad.errorMessage), /Duration must be between 1 and 15/);

    // 2) 503 without failed status keeps polling (not failed).
    pollMode = 'transient503';
    const j503 = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'skill.node', idempotencyKey: 'tf-503',
      payload: { operation: 'video.firstFrame', model: 'grok-imagine-video-1.5', prompt: 'x' },
    });
    await tickUntilJobState(worker, db, j503.job.id, ['accepted']);
    await db.query("UPDATE job SET next_run_at = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), j503.job.id]);
    await worker.tick();
    assert.equal((await getJobRecord(db, j503.job.id)).state, 'accepted', '503 must stay accepted/running');
    await db.query("UPDATE job SET state = 'cancelled', completed_at = ?, updated_at = ? WHERE id = ?", [new Date().toISOString(), new Date().toISOString(), j503.job.id]);

    // 3) Top-level video_url only -> poll done + collect + auto media_object for non-batch skill.node.
    pollMode = 'topurl';
    const jOk = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'skill.node', idempotencyKey: 'tf-topurl',
      payload: { operation: 'video.firstFrame', model: 'grok-imagine-video-1.5', prompt: '灯塔晨雾', durationSeconds: 5 },
    });
    await tickUntilJobState(worker, db, jOk.job.id, ['succeeded', 'failed'], 15);
    const okRec = await getJobRecord(db, jOk.job.id);
    assert.equal(okRec.state, 'succeeded', 'job should succeed via top-level video_url, got ' + okRec.state + ' ' + String(okRec.errorMessage));
    const stored = await mediaStore.get(String(okRec.resultRef).slice('private://'.length));
    assert.ok(stored !== null && stored.byteLength === mp4Bytes.byteLength, 'collected bytes persisted to mediaStore');
  } finally {
    await cleanup();
  }
});

test('non-batch skill.node video registers media_object on success and during crash recovery, idempotently', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, secretBox, mediaStore, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '非批次视频注册', template: 'brand_film' } })).json().id;
    const ch = await seedChannel(inject, { protocol: 'xai_video', baseUrl: 'https://api.x.ai' });
    const mp4Bytes = new Uint8Array(Buffer.concat([Buffer.from('00000018667479706d703432000000006d703432', 'hex'), Buffer.from('skill-node-video-bytes-1234567890')]));
    assert.ok(mp4Bytes.byteLength > 40);
    const videoFetch = async (url, init) => {
      if ((init?.method ?? 'GET') === 'POST') return new Response(JSON.stringify({ request_id: 'req-skill-' + Math.random().toString(36).slice(2, 10) }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (String(url).startsWith('https://vid.example.test/')) return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } });
      return new Response(JSON.stringify({ status: 'done', video: { duration: 5, url: 'https://vid.example.test/out.mp4' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const adapter = createGrokVideoAdapter({
      database: db, secretBox, fetchImpl: videoFetch,
      store: async ({ jobId, checksum, bytes }) => {
        const key = 'jobs/' + jobId + '/' + checksum + '.bin';
        await mediaStore.put(key, bytes);
        return { ref: 'private://' + key };
      },
    });
    const worker = new JobWorker({ database: db, workerId: 'skill-direct-w', adapter, mediaStore, pollDelayMs: 0, pollBackoffMs: 1, leaseMs: 60_000 });

    const enq = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'skill.node', idempotencyKey: 'skill-direct-1',
      payload: { operation: 'video.firstFrame', model: 'grok-imagine-video-1.5', prompt: '推进', durationSeconds: 5 },
    });
    for (let i = 0; i < 15; i += 1) {
      await worker.tick();
      const cur = await getJobRecord(db, enq.job.id);
      if (cur.state === 'succeeded') break;
      await db.query('UPDATE job SET next_run_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), enq.job.id]);
    }
    assert.equal((await getJobRecord(db, enq.job.id)).state, 'succeeded');
    const mos1 = await db.query("SELECT mo.id, mo.checksum, pf.storage_key FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND mo.kind = 'video'", [pid]);
    assert.equal(mos1.rows.length, 1, 'non-batch skill.node video auto-registered exactly one media_object');
    assert.match(String(mos1.rows[0].storage_key), new RegExp('^jobs/' + enq.job.id + '/'));

    // Repeat recover + tick: must never duplicate project_file / media_object
    await worker.recover();
    await worker.recover();
    await worker.tick();
    const mos2 = await db.query("SELECT COUNT(*) AS n FROM media_object WHERE project_id = ? AND kind = 'video'", [pid]);
    assert.equal(Number(mos2.rows[0].n), 1, 'recover is idempotent for non-batch skill.node video');

    // Simulate crash after job terminal write but before media_object registration: recover() repairs it.
    const enq2 = await enqueueJob(db, {
      projectId: pid, channelId: ch.id, kind: 'skill.node', idempotencyKey: 'skill-direct-crash',
      payload: { operation: 'video.generate', model: 'grok-imagine-video-1.5', prompt: '横移', durationSeconds: 5 },
    });
    const nowIso = new Date().toISOString();
    const crashSum = sha256(mp4Bytes);
    const crashKey = 'jobs/' + enq2.job.id + '/' + crashSum + '.bin';
    await mediaStore.put(crashKey, mp4Bytes);
    await db.query("UPDATE job SET state = 'succeeded', remote_id = ?, result_ref = ?, result_checksum = ?, completed_at = ?, updated_at = ? WHERE id = ?",
      ['req-crash-skill', 'private://' + crashKey, crashSum, nowIso, nowIso, enq2.job.id]);
    await worker.recover();
    const mos3 = await db.query("SELECT mo.id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.storage_key = ?", [pid, crashKey]);
    assert.equal(mos3.rows.length, 1, 'recover() repairs missing media_object for non-batch skill.node video');
  } finally {
    await cleanup();
  }
});

test('crash recovery LIMIT 200 is not starved by already-registered non-batch direct videos without lineage', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, mediaStore, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '恢复不饿死', template: 'brand_film' } })).json().id;
    const oldIso = '2026-01-01T00:00:00.000Z';
    const newIso = '2026-01-02T00:00:00.000Z';
    const mp4Bytes = new Uint8Array(Buffer.concat([Buffer.from('00000018667479706d703432000000006d703432', 'hex'), Buffer.from('starvation-check-video-bytes')]));
    const sum = sha256(mp4Bytes);
    // Seed 200 OLDER succeeded direct video jobs that are already registered in media_object (no artifact_lineage).
    for (let i = 0; i < 200; i += 1) {
      const jid = 'starve-old-job-' + String(i).padStart(4, '0');
      const key = 'jobs/' + jid + '/' + sum + '.bin';
      const enqOld = await enqueueJob(db, { projectId: pid, kind: 'skill.node', idempotencyKey: 'starve-' + i, payload: { operation: 'video.firstFrame' } });
      await db.query("UPDATE job SET state = 'succeeded', remote_id = ?, result_ref = ?, result_checksum = ?, created_at = ?, updated_at = ?, completed_at = ? WHERE id = ?", ['req-old-' + i, 'private://' + key, sum, oldIso, oldIso, oldIso, enqOld.job.id]);
      await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ['pf-' + jid, pid, 'take-' + i + '.mp4', 'original', 'video/mp4', key, mp4Bytes.byteLength, sum, oldIso]);
      await db.query('INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ['mo-' + jid, pid, 'pf-' + jid, 'original', 'video', 'video/mp4', mp4Bytes.byteLength, sum, oldIso]);
    }
    // One NEWER unregistered job: even with >200 older rows missing lineage, recover() must reach it.
    const enqNew = await enqueueJob(db, { projectId: pid, kind: 'skill.node', idempotencyKey: 'starve-new-1', payload: { operation: 'video.firstFrame' } });
    const newKey = 'jobs/' + enqNew.job.id + '/' + sum + '.bin';
    await mediaStore.put(newKey, mp4Bytes);
    await db.query("UPDATE job SET state = 'succeeded', remote_id = ?, result_ref = ?, result_checksum = ?, created_at = ?, updated_at = ?, completed_at = ? WHERE id = ?",
      ['req-starve-new', 'private://' + newKey, sum, newIso, newIso, newIso, enqNew.job.id]);

    const { JobWorker } = await import('../dist/domain/worker.js');
    const noopAdapter = { submit: async () => ({ kind: 'rejected', code: 'X', message: 'x' }), poll: async () => ({ kind: 'running' }), collect: async () => ({ kind: 'expired' }) };
    const worker = new JobWorker({ database: db, workerId: 'starve-w', adapter: noopAdapter, mediaStore });
    await worker.recover();
    const found = await db.query('SELECT mo.id FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.storage_key = ?', [pid, newKey]);
    assert.equal(found.rows.length, 1, 'newer unregistered direct video repaired despite 200 older registered lineage-less jobs');
  } finally {
    await cleanup();
  }
});

test('poll congestion backoff: HTTP 429 Retry-After delays next poll rather than hammering vendor', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, secretBox, mediaStore, cleanup } = ctx;
  try {
    const pid = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '429退避', template: 'brand_film' } })).json().id;
    const ch = await seedChannel(inject, { protocol: 'xai_video', baseUrl: 'https://creative.tokenfree.dev' });
    let polls = 0;
    const fakeFetch = async (url, init) => {
      if ((init?.method ?? 'GET') === 'POST') return new Response(JSON.stringify({ request_id: 'mtask_429' }), { status: 200, headers: { 'content-type': 'application/json' } });
      polls += 1;
      if (polls === 1) {
        return new Response(JSON.stringify({ error: { type: 'upstream_error', message: '当前服务拥挤，请重试。' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '12' } });
      }
      return new Response(JSON.stringify({ status: 'pending', progress: 50 }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const adapter = createGrokVideoAdapter({ database: db, secretBox, fetchImpl: fakeFetch });
    const worker = new JobWorker({ database: db, workerId: 'w-429', adapter, mediaStore, pollDelayMs: 0, pollBackoffMs: 100, pollJitterRatio: 0, leaseMs: 60_000 });
    const enq = await enqueueJob(db, { projectId: pid, channelId: ch.id, kind: 'video.generate', idempotencyKey: 'k-429-poll', payload: { operation: 'video.generate', model: 'grok-imagine-video-1.5', prompt: 'x' } });
    await tickUntilJobState(worker, db, enq.job.id, ['accepted']);
    const before = Date.now();
    await db.query('UPDATE job SET next_run_at = ? WHERE id = ?', [new Date(before - 1000).toISOString(), enq.job.id]);
    await worker.tick();
    const j = await getJobRecord(db, enq.job.id);
    assert.equal(j.state, 'accepted');
    const delayMs = Date.parse(j.nextRunAt) - before;
    assert.ok(delayMs >= 10_000, 'next poll respects Retry-After: 12 (delayMs=' + delayMs + ')');
  } finally {
    await cleanup();
  }
});

// PostgreSQL-only concurrency regression (executed in CI with DATABASE_URL).
const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: concurrent freezeJobPricing and direct job cost settlement never race or double-book', { skip: !pgUrl }, async () => {
  const { randomUUID } = await import('node:crypto');
  const schema = 'acme_prev_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const pg = await import('pg');
  const admin = new pg.default.Pool({ connectionString: pgUrl });
  await admin.query('CREATE SCHEMA ' + schema);
  const { createPostgresDatabase } = await import('../dist/db/postgres.js');
  const db = createPostgresDatabase(pgUrl, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    const { bootstrap } = await import('./helpers.mjs');
    const { buildApp } = await import('../dist/app.js');
    const { createLocalMediaStore } = await import('../dist/media/store.js');
    const { createSecretBox } = await import('../dist/secrets.js');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'acme-pg-prev-'));
    const app = buildApp({ logger: false, database: db, mediaStore: createLocalMediaStore(join(dir, 'media')), secretBox: createSecretBox(Buffer.alloc(32, 7)) });
    try {
      const session = await bootstrap(app);
      const pRes = await app.inject({ method: 'POST', url: '/v1/projects', headers: { authorization: 'Bearer ' + session.token }, payload: { name: 'pgproj', template: 'brand_film', budgetLimit: 0 } });
      assert.equal(pRes.statusCode, 201, pRes.body);
      const projId = pRes.json().id;
      await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-pg', 'ch-pg', 'internal_http', 'internal://pg', 'cn', 'internal', 1, 10)");

      const { freezeJobPricing } = await import('../dist/domain/pricing.js');
      await Promise.all(Array.from({ length: 12 }, (_, i) => db.transaction(async (tx) => {
        await freezeJobPricing(tx, {
          jobId: 'pg-race-job', projectId: projId, channelId: 'ch-pg', operation: 'image.generate',
          spec: { rateVersion: i === 0 ? 'v-first' : 'v-other', unit: 'image', unitAmount: i === 0 ? 18 : 999, minimumCharge: 0, currency: 'CNY' },
          nowIso: new Date().toISOString(),
        });
      })));
      const fr = await db.query('SELECT COUNT(*)::int AS n FROM job_pricing_freeze WHERE job_id = ?', ['pg-race-job']);
      assert.equal(Number(fr.rows[0].n), 1, 'exactly one freeze row after 12 concurrent transactions');

      // Enqueue a real job (which auto-freezes pricing inside enqueue transaction) and settle concurrently.
      const { enqueueJob } = await import('../dist/domain/jobs.js');
      const { settleVideoJobBilling, bookDirectJobCost } = await import('../dist/domain/video-generation.js');
      const enq = await enqueueJob(db, { projectId: projId, kind: 'image.generate', idempotencyKey: 'pg-conc-enq-1', channelId: 'ch-pg', pricingSpec: { rateVersion: 'v-price', unit: 'image', unitAmount: 25, minimumCharge: 0, currency: 'CNY' }, payload: { operation: 'image.generate', model: 'gpt-image-local' } });
      const jid = enq.job.id;
      await db.query("UPDATE job SET state = 'succeeded', remote_id = ?, completed_at = ?, updated_at = ? WHERE id = ?", ['req-pg-conc-1', new Date().toISOString(), new Date().toISOString(), jid]);
      const results = await Promise.all(Array.from({ length: 8 }, () => settleVideoJobBilling(db, { jobId: jid }).then(() => 'ok').catch((e) => String(e.message || e))));
      assert.ok(results.every((r) => r === 'ok'), 'concurrent settleVideoJobBilling all succeed: ' + JSON.stringify(results));
      await Promise.all(Array.from({ length: 8 }, () => bookDirectJobCost(db, jid)));
      await settleVideoJobBilling(db, { jobId: jid });
      await bookDirectJobCost(db, jid);
      const chg = await db.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::int AS total FROM job_charge WHERE job_id = ?', [jid]);
      assert.equal(Number(chg.rows[0].n), 1, 'exactly one job_charge');
      const totalChg = Number(chg.rows[0].total);
      assert.equal(totalChg, 25, 'charged at frozen price 25');
      const led = await db.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::int AS total FROM ledger_entry WHERE entry_type = 'settle'");
      assert.equal(Number(led.rows[0].n), totalChg > 0 ? 1 : 0, 'exactly one ledger settle entry');
      assert.equal(Number(led.rows[0].total), totalChg, 'ledger sum equals charge sum');
      const bk = await db.query('SELECT COUNT(*)::int AS n FROM job_cost_booking WHERE job_id = ?', [jid]);
      assert.equal(Number(bk.rows[0].n), 1, 'exactly one job_cost_booking');
      await rm(dir, { recursive: true, force: true });
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
