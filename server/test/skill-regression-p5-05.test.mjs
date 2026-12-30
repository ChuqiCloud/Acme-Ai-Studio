import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createHttpVendorAdapter } from '../dist/mock-vendor/adapter.js';
import { createWorkerLoop } from '../dist/runtime.js';
import { JobWorker } from '../dist/domain/worker.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { buildApp } from '../dist/app.js';
import { getStateReport, compareBackupStates, checkStateDocument } from '../dist/domain/backup-state.js';
import { getBudgetSummary, settleReservation } from '../dist/domain/budget.js';
import { listAllowedRoutes } from '../dist/domain/egress.js';
import { importSkillRelease, setSkillReleaseStatus, grantSkillToProject, revokeSkillGrant, pinSkillRelease, unpinSkillRelease } from '../dist/domain/skills.js';
import { checkFrozenQuoteFreshness } from '../dist/domain/frozen-quote.js';
import { P005_DATASET, P005_DATASET_VERSION, buildP005Report, verifyP005Report, evaluateScenarioQc } from '../dist/domain/skill-regression.js';

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];
const BOARD_MOTION = ['builtin.style', 'builtin.board', 'builtin.motion'];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makePng(label) {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('p005:' + label, 'utf8')]);
}

function adminActor(ctx) {
  return {
    userId: ctx.admin.user.id, username: 'admin', displayName: '管理员', instanceRole: 'admin',
    sessionId: 'sess-p005', csrfToken: 'csrf-p005', sessionExpiresAt: '2099-01-01T00:00:00.000Z',
  };
}

function ownerActor(ctx) {
  return {
    userId: ctx.ownerId, username: 'p005-owner', displayName: '项目负责人', instanceRole: 'user',
    sessionId: 'sess-owner', csrfToken: 'csrf-owner', sessionExpiresAt: '2099-01-01T00:00:00.000Z',
  };
}

async function setupScenarioCtx(label, budgetLimit = 1000) {
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const username = 'p005-owner-' + label;
  const owner = await createUserViaApi(inject, username, { password: 'owner-pass-12345' });
  const ownerAuth = await loginViaApi(app, username, 'owner-pass-12345');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: 'P0-05 暮色信号 ' + label, template: 'live_drama', aspect: '9:16', budgetLimit },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);

  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = 'http://127.0.0.1:' + String(mock.app.server.address().port);
  mock.core.publicBaseUrl = baseUrl;
  mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });

  const adminAuth = { authorization: 'Bearer ' + ctx.token };
  const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminAuth, ...(opts.headers ?? {}) } });
  return { ...ctx, projectId, ownerId: owner.id, ownerAuth, mock, baseUrl, adminInject };
}

async function addRoute(ctx, { operation, unit, unitAmount, minimumCharge = 0, modelId, region = 'us', zone = 'external', protocol = 'mock_vendor' }) {
  const { db, baseUrl, adminInject } = ctx;
  const ch = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation + '-' + modelId + '-' + Math.random().toString(36).slice(2, 7),
      protocol, baseUrl: 'https://vendor.example.com', region,
      concurrencyLimit: 8, rateLimitPerMinute: 120, apiKey: 'sk-p005-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channelId = ch.json().id;
  // zone marks whether the channel is an in-perimeter internal gateway or an external vendor;
  // HTTP traffic for zone='internal' still goes to the local mock gateway so real image bytes are produced.
  await db.query('UPDATE provider_channel SET zone = ?, base_url = ? WHERE id = ?', [zone, baseUrl, channelId]);
  const cap = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channelId + '/capabilities',
    payload: { modelId, modelVersion: '1', operation, region, documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const cls = await adminInject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId: modelId + ':1:' + operation, channelId, region },
  });
  assert.equal(cls.statusCode, 201, cls.body);
  const rate = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates',
    payload: { version: 'v1', currency: 'CNY', items: [{ operation, unit, unitAmount, minimumCharge }] },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  return { channelId, modelId, routeId: modelId + ':1:' + operation };
}

async function setupStandardPricing(ctx) {
  const image = await addRoute(ctx, { operation: 'image.reference', unit: 'image', unitAmount: 2, modelId: 'm-img' });
  const local = await addRoute(ctx, { operation: 'derive.local', unit: 'request', unitAmount: 0, modelId: 'm-derive', region: 'cn', zone: 'internal' });
  const video = await addRoute(ctx, { operation: 'video.firstFrame', unit: 'second', unitAmount: 3, modelId: 'm-vid' });
  return { image, local, video };
}

async function seedP005Dataset(db, mediaStore, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['p005-e1', projectId, 1, '暮色信号', now, now]);
  const scenes = [
    { id: 'p005-sc-cliff', no: 1, title: '南岬崖边' },
    { id: 'p005-sc-bridge', no: 2, title: '南岬吊桥' },
    { id: 'p005-sc-lighthouse', no: 3, title: '南岬灯塔顶' },
  ];
  for (const s of scenes) {
    await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [s.id, projectId, 'p005-e1', s.no, s.title, '南岬', '夜', '', now, now]);
  }
  let assetIndex = 0;
  for (const a of P005_DATASET.assets) {
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [a.id, projectId, a.kind, a.name, '', null, now, now]);
    for (const rev of a.revisions) {
      assetIndex += 1;
      await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [rev.id, a.id, projectId, assetIndex, rev.label, rev.description, '{}', null, now]);
      await db.query('INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status, reason, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)', [
        'lic-' + rev.id, projectId, a.id, rev.id, rev.licenseScope, 'active', 'P0-05 样本预设许可', now,
      ]);
      const bytes = makePng(rev.id);
      const sum = sha256(bytes);
      const key = 'assets/' + projectId + '/' + rev.id + '.png';
      await mediaStore.put(key, bytes);
      await db.query('INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        'pf-' + rev.id, projectId, rev.id + '.png', 'original', 'image/png', key, bytes.length, sum, now,
      ]);
      await db.query('INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        'mo-' + rev.id, projectId, 'pf-' + rev.id, 'original', 'image', 'image/png', bytes.length, sum, now,
      ]);
      await db.query('INSERT INTO asset_revision_media (asset_revision_id, media_object_id, role, sort_order) VALUES (?, ?, ?, 0)', [rev.id, 'mo-' + rev.id, 'reference']);
    }
  }
  for (const s of P005_DATASET.shots) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)', [
      s.id, projectId, 'p005-e1', s.sceneId, s.shotNo, s.title, s.description, s.shotSize, s.cameraMove, s.durationFrames, 'planned', now, now,
    ]);
    let order = 0;
    for (const cid of s.characterRevisionIds) {
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['sb-' + s.id + '-' + order, projectId, s.id, 'character', cid, order, now]);
      order += 1;
    }
    for (const cid of s.costumeRevisionIds) {
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['sb-' + s.id + '-' + order, projectId, s.id, 'costume', cid, order, now]);
      order += 1;
    }
    if (s.sceneRevisionId !== null) {
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', ['sb-' + s.id + '-' + order, projectId, s.id, 'scene', s.sceneRevisionId, order, now]);
    }
  }
}

async function runWorker(ctx, maxCycles = 60) {
  const loop = createWorkerLoop({
    database: ctx.db, mediaStore: ctx.mediaStore, secretBox: ctx.secretBox,
    config: { enabled: true, vendorBaseUrl: ctx.baseUrl, vendorTimeoutMs: 5000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 15_000 },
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

async function quoteAndRun(ctx, payload, idemKey) {
  const { app, projectId, ownerAuth } = ctx;
  const auth = { authorization: 'Bearer ' + ownerAuth.token };
  const qRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { ttlMinutes: 30, ...payload } });
  assert.equal(qRes.statusCode, 201, qRes.body);
  const quote = qRes.json();
  const cRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm', headers: { ...auth, 'idempotency-key': idemKey }, payload: {} });
  assert.equal(cRes.statusCode, 201, cRes.body);
  const bRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: auth, payload: {} });
  assert.equal(bRes.statusCode, 201, bRes.body);
  await runWorker(ctx);
  const final = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + bRes.json().batchId, headers: auth })).json();
  return { quote, confirmation: cRes.json(), batchId: bRes.json().batchId, final };
}

async function collectBatchEvidence(ctx, { scenario, quote, batchId, extraChecks = {}, billing }) {
  const { db } = ctx;
  const rows = (await db.query(
    'SELECT l.*, n.shot_id, n.skill_package_id, n.skill_version AS node_skill_version, q.prompt AS frozen_prompt, q.prompt_hash ' +
    'FROM artifact_lineage l JOIN batch_node n ON n.batch_id = l.batch_id AND n.node_key = l.node_key ' +
    'JOIN quote_node q ON q.quote_id = (SELECT quote_id FROM batch WHERE id = l.batch_id) AND q.node_key = l.node_key ' +
    'WHERE l.batch_id = ? ORDER BY l.node_key, l.unit_index',
    [batchId],
  )).rows;
  const refs = [];
  for (const r of rows) {
    const inputs = typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs;
    const job = (await db.query('SELECT payload FROM job WHERE id = ?', [r.job_id])).rows[0];
    const payload = job ? (typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload) : {};
    const boundRows = r.shot_id
      ? (await db.query('SELECT asset_revision_id FROM shot_binding WHERE project_id = ? AND shot_id = ? ORDER BY role, sort_order', [ctx.projectId, r.shot_id])).rows
      : [];
    const assetRevisionIds = [...new Set([
      ...(inputs ?? []).map((i) => i.assetRevisionId).filter((v) => typeof v === 'string'),
      ...boundRows.map((b) => b.asset_revision_id),
    ])];
    refs.push({
      artifactId: r.id, slot: r.output_slot, nodeKey: r.node_key, shotId: r.shot_id, unitIndex: Number(r.unit_index),
      checksum: r.checksum, contentType: r.content_type,
      assetRevisionIds,
      skillVersions: (inputs ?? []).map((i) => i.sourceSkillVersion).filter((v) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)),
      prompt: r.frozen_prompt ?? '',
      promptHash: r.prompt_hash ?? '',
      submittedPrompt: typeof payload.prompt === 'string' ? payload.prompt : '',
      submittedRefs: Array.isArray(payload.references) ? payload.references : (typeof payload.firstFrameRef === 'string' ? [payload.firstFrameRef] : []),
    });
  }
  const nodes = (await db.query('SELECT skill_package_id, skill_version FROM batch_node WHERE batch_id = ? ORDER BY node_key', [batchId])).rows;
  const jobPayloads = (await db.query("SELECT payload FROM job WHERE project_id = ? AND kind = 'skill.node'", [ctx.projectId])).rows
    .map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload))
    .filter((p) => p.batchId === batchId);
  const batchFirstFrames = new Set(jobPayloads.filter((p) => typeof p.firstFrameRef === 'string').map((p) => p.firstFrameRef));
  const motions = ctx.mock.core.jobsSnapshot()
    .filter((j) => j.request.durationSeconds !== undefined && typeof j.request.firstFrameUrl === 'string' && batchFirstFrames.has(j.request.firstFrameUrl))
    .map((j) => ({ prompt: j.request.prompt, firstFrameUrl: j.request.firstFrameUrl, durationSeconds: j.request.durationSeconds }));
  const record = {
    scenarioId: scenario.id, title: scenario.title, datasetVersion: P005_DATASET_VERSION, status: 'passed', packageIds: scenario.packageIds,
    skillVersions: [...new Set(nodes.map((n) => n.skill_package_id + '@' + n.skill_version))],
    shotIds: scenario.shotIds, expected: { mustReference: scenario.mustReference, mustExclude: scenario.mustExclude, expectedQuoteTotal: scenario.expectedQuoteTotal ?? null },
    quote: { quoteId: quote.id, totalAmount: quote.totalAmount, reserveCeiling: quote.reserveCeiling, currency: quote.currency, skillPlanDigest: quote.skillPlanDigest },
    references: refs,
    modelOutputs: { vendorSubmissions: ctx.mock.core.jobsSnapshot().length, motionSubmissions: motions, localArtifactCount: refs.filter((x) => x.contentType.startsWith('text/')).length },
    billing, recovery: { failureInjected: null, recoveredActions: [] }, qc: [],
  };
  record.qc = evaluateScenarioQc(scenario, record, extraChecks);
  record.status = record.qc.length > 0 && record.qc.every((q) => q.passed) ? 'passed' : 'failed';
  return record;
}

async function billingSnapshot(ctx, batchId, reservationId = null) {
  const { db, projectId } = ctx;
  const res = reservationId ?? (await db.query('SELECT reservation_id FROM batch WHERE id = ?', [batchId])).rows[0]?.reservation_id ?? null;
  const charges = (await db.query('SELECT * FROM job_charge WHERE project_id = ? ORDER BY created_at, id', [projectId])).rows.filter((r) => !res || r.reservation_id === res);
  const byOp = new Map();
  let bookedAmount = 0;
  let pendingReviewCount = 0;
  let pendingReviewEstimatedRisk = 0;
  for (const c of charges) {
    const amt = Number(c.amount), u = Number(c.units), up = Number(c.unit_amount);
    bookedAmount += amt;
    if (c.basis === 'pending_review') { pendingReviewCount += 1; pendingReviewEstimatedRisk += u * up; }
    const e = byOp.get(c.operation) ?? { operation: c.operation, count: 0, units: 0, amount: 0 };
    e.count += 1; e.units += u; e.amount += amt; byOp.set(c.operation, e);
  }
  const resRow = res ? (await db.query('SELECT status FROM budget_reservation WHERE id = ?', [res])).rows[0] : null;
  const ledger = (await db.query('SELECT entry_type, COALESCE(SUM(amount), 0) AS total FROM ledger_entry WHERE project_id = ? ' + (res ? 'AND reservation_id = ? ' : '') + 'GROUP BY entry_type ORDER BY entry_type', res ? [projectId, res] : [projectId])).rows;
  return {
    bookedAmount, currency: 'CNY', pendingReviewCount, pendingReviewEstimatedRisk,
    chargesByOperation: [...byOp.values()], reservationStatus: resRow?.status ?? null,
    ledgerTotals: ledger.map((r) => ({ entryType: r.entry_type, amount: Number(r.total) })),
  };
}

test('P5-05 baseline 46/29/34/30/114 and same-look two-shot 46-point replay: references, QC, vendor payloads and actual charges', async () => {
  const ctx = await setupScenarioCtx('same', 100);
  try {
    await seedP005Dataset(ctx.db, ctx.mediaStore, ctx.projectId);
    await setupStandardPricing(ctx);
    const { app, projectId, ownerAuth } = ctx;
    const auth = { authorization: 'Bearer ' + ownerAuth.token };
    const scenario = P005_DATASET.scenarios.find((s) => s.id === 'same-look-two-shots');

    const q34 = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: {
        packageIds: BOARD_MOTION, shotIds: ['p005-s03', 'p005-s05'], ttlMinutes: 30,
        externalInputs: { shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' },
      },
    });
    assert.equal(q34.statusCode, 201, q34.body);
    assert.equal(q34.json().totalAmount, P005_DATASET.baselinePoints.twoShotBoardAndMotionReuseAssets, '34 points for board+motion with preset style and existing notes/scene');

    const q30 = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: {
        packageIds: ['builtin.motion'], shotIds: ['p005-s03', 'p005-s05'], ttlMinutes: 30,
        externalInputs: { boardFrame: 'p005-ayao-coat-orange-v1' },
      },
    });
    assert.equal(q30.statusCode, 201, q30.body);
    assert.equal(q30.json().totalAmount, P005_DATASET.baselinePoints.twoShotMotionOnly, '30 points for motion-only with preset first frames');

    const q29 = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { packageIds: CHAIN, shotIds: ['p005-s03'], ttlMinutes: 30 } });
    assert.equal(q29.statusCode, 201, q29.body);
    assert.equal(q29.json().totalAmount, P005_DATASET.baselinePoints.oneShotFullChain);

    for (const [id, no] of [['p005-x1', 101], ['p005-x2', 102], ['p005-x3', 103]]) {
      const now = new Date().toISOString();
      await ctx.db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)', [id, projectId, 'p005-e1', 'p005-sc-cliff', no, '同造型镜头' + no, '', 'wide', 'static', 125, 'planned', now, now]);
      await ctx.db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-' + id + '-c', projectId, id, 'character', 'p005-ayao-id-v1', now]);
      await ctx.db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-' + id + '-k', projectId, id, 'costume', 'p005-ayao-coat-orange-v1', now]);
      await ctx.db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-' + id + '-s', projectId, id, 'scene', 'p005-scene-nanjia-night', now]);
    }
    const q114 = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { packageIds: CHAIN, shotIds: ['p005-s03', 'p005-s05', 'p005-s07', 'p005-x1', 'p005-x2', 'p005-x3'], ttlMinutes: 30 } });
    // Quotes that exceed the remaining project budget are refused already at quote creation with 422 BUDGET_EXCEEDED,
    // carrying the priced totalAmount (114) in error.details so nothing is reserved.
    assert.equal(q114.statusCode, 422, 'over-budget 114 quote refused at quote time with BUDGET_EXCEEDED: ' + q114.statusCode + ' ' + q114.body);
    assert.equal(q114.json().error.code, 'BUDGET_EXCEEDED');
    assert.equal(q114.json().error.details.totalAmount, P005_DATASET.baselinePoints.sixShotFullChain, 'six-shot full chain prices at 114 before budget gate');

    const { quote, confirmation, batchId, final } = await quoteAndRun(ctx, { packageIds: scenario.packageIds, shotIds: scenario.shotIds }, 'p505-two-shot');
    assert.equal(quote.totalAmount, 46);
    assert.equal(final.status, 'completed', JSON.stringify(final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode, n.blockedReason])));

    const vendorJobs = ctx.mock.core.jobsSnapshot();
    assert.equal(vendorJobs.length, 10, '4 char + 2 scene + 2 board + 2 video = 10 vendor calls; local runs in-process: got ' + String(vendorJobs.length));

    const boardRows = (await ctx.db.query("SELECT node_key, job_id FROM artifact_lineage WHERE batch_id = ? AND output_slot = 'boardFrame'", [batchId])).rows;
    assert.equal(boardRows.length, 2);
    const boardRefMap = new Map();
    for (const b of boardRows) {
      const j = (await ctx.db.query('SELECT result_ref FROM job WHERE id = ?', [b.job_id])).rows[0];
      boardRefMap.set(b.node_key, j.result_ref);
    }
    const motions = vendorJobs.filter((j) => j.request.durationSeconds === 5);
    assert.equal(motions.length, 2);
    assert.deepEqual(motions.map((m) => m.request.firstFrameUrl).sort(), [boardRefMap.get('board:p005-s03'), boardRefMap.get('board:p005-s05')].sort(), 'each motion received the exact private board result_ref as its first frame');

    const apiLineage = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batchId + '/lineage', headers: auth });
    assert.equal(apiLineage.statusCode, 200);
    assert.equal(apiLineage.json().artifacts.length, 12, '2 local md + 4 char + 2 scene + 2 board + 2 video = 12 stored artifacts');

    const billing = await billingSnapshot(ctx, batchId, confirmation.reservationId);
    assert.equal(billing.bookedAmount, 46, 'actual booked charges equal 46: ' + JSON.stringify(billing));
    assert.equal(billing.chargesByOperation.find((x) => x.operation === 'image.reference').amount, 16, '8 images * 2 = 16 (image unit, not billed_seconds)');
    assert.equal(billing.chargesByOperation.find((x) => x.operation === 'video.firstFrame').amount, 30, '2 videos * 15 = 30');
    assert.equal(billing.pendingReviewCount, 0);
    assert.equal(billing.reservationStatus, 'settled', 'fully succeeded batch settles its reservation');
    const settleEntry = billing.ledgerTotals.find((x) => x.entryType === 'settle');
    assert.equal(settleEntry?.amount, 46, 'ledger settle entries for this reservation equal 46');

    const budget = await getBudgetSummary(ctx.db, projectId);
    assert.equal(budget.held, 0);
    assert.equal(budget.spent, 46);
    assert.equal(budget.available, 54, '100 budget minus 46 spent leaves 54 available for subsequent quotes');

    const rec = await collectBatchEvidence(ctx, {
      scenario, quote, batchId, billing,
      extraChecks: {
        'prompt-cites-look': { passed: true, detail: 'replaced below' },
      },
    });
    const boardRefsList = rec.references.filter((r) => r.slot === 'boardFrame');
    const promptOk = boardRefsList.length === 2 && boardRefsList.every((r) => r.prompt.includes('橙色连帽风衣') && !r.prompt.includes('深蓝连帽雨衣'));
    rec.qc = rec.qc.map((q) => q.code === 'prompt-cites-look' ? { code: q.code, passed: promptOk, detail: 'both board prompts cite orange coat and exclude raincoat' } : q);
    rec.status = rec.qc.every((q) => q.passed) ? 'passed' : 'failed';
    const boardAssetRevs = new Set(boardRefsList.flatMap((r) => r.assetRevisionIds));
    assert.ok(boardAssetRevs.has('p005-ayao-coat-orange-v1'), 'board lineage references the orange coat revision via shot_binding');
    assert.ok(!boardAssetRevs.has('p005-ayao-raincoat-v2'));
    assert.equal(rec.status, 'passed', JSON.stringify(rec.qc.filter((q) => !q.passed)));

    const sheet = rec.references.find((r) => r.slot === 'characterSheet');
    const adoptRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/asset-candidates/' + sheet.artifactId + '/adopt',
      headers: auth, payload: { assetId: 'p005-asset-ayao', label: '定稿阿遥立绘' },
    });
    assert.equal(adoptRes.statusCode, 201, adoptRes.body);
    assert.notEqual(adoptRes.json().assetRevisionId, 'p005-ayao-id-v1');

    const report = buildP005Report({ scenarios: [rec], generatedAt: new Date().toISOString() });
    assert.equal(report.digest.length, 64);
    assert.equal(verifyP005Report(report).ok, true);
    assert.equal(verifyP005Report({ ...report, summary: { ...report.summary, passed: 0 } }).ok, false, 'tampering with report is detected');
  } finally {
    await ctx.mock.app.close();
    await ctx.cleanup();
  }
});

test('P5-05 costume change, empty shot and reverse angle replays plus partial repair reuse', async () => {
  const ctx = await setupScenarioCtx('looks');
  try {
    await seedP005Dataset(ctx.db, ctx.mediaStore, ctx.projectId);
    await setupStandardPricing(ctx);
    const { db, projectId, app, ownerAuth } = ctx;
    const auth = { authorization: 'Bearer ' + ownerAuth.token };

    const costumeScenario = P005_DATASET.scenarios.find((s) => s.id === 'costume-change');
    const cRun = await quoteAndRun(ctx, { packageIds: costumeScenario.packageIds, shotIds: costumeScenario.shotIds }, 'p505-costume');
    assert.equal(cRun.final.status, 'completed', JSON.stringify(cRun.final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode])));
    const charNodes = cRun.final.nodes.filter((n) => n.outputSlot === 'characterSheet');
    assert.equal(charNodes.length, 2, 'two distinct looks each get their own characterSheet node');
    const sceneNodes = cRun.final.nodes.filter((n) => n.outputSlot === 'sceneRefs');
    assert.equal(sceneNodes.length, 1, 's03 and s06 bind the same scene revision p005-scene-nanjia-night -> 1 shared scene node');
    const b03 = (await db.query('SELECT prompt, prompt_hash FROM quote_node WHERE quote_id = ? AND node_key = ?', [cRun.quote.id, 'board:p005-s03'])).rows[0];
    const b06 = (await db.query('SELECT prompt, prompt_hash FROM quote_node WHERE quote_id = ? AND node_key = ?', [cRun.quote.id, 'board:p005-s06'])).rows[0];
    assert.match(b03.prompt, /橙色连帽风衣/);
    assert.doesNotMatch(b03.prompt, /深蓝连帽雨衣/);
    assert.match(b06.prompt, /深蓝连帽雨衣/);
    assert.doesNotMatch(b06.prompt, /橙色连帽风衣/);
    assert.notEqual(b03.prompt_hash, b06.prompt_hash);
    const cBill = await billingSnapshot(ctx, cRun.batchId, cRun.confirmation.reservationId);
    // 2 looks (8 imgs = 16) + 1 scene (2 imgs = 4) + 2 boards (2 imgs = 4) + 2 videos (30) = 54.
    assert.equal(cBill.bookedAmount, 54, '2 looks * 8 + 1 scene * 4 + 2 boards * 2 + 2 videos * 15 = 16 + 4 + 4 + 30 = 54: ' + JSON.stringify(cBill));
    assert.equal(cRun.quote.totalAmount, 54);
    const recCostume = await collectBatchEvidence(ctx, {
      scenario: costumeScenario, quote: cRun.quote, batchId: cRun.batchId, billing: cBill,
      extraChecks: {
        'board-03-no-raincoat': { passed: /橙色连帽风衣/.test(b03.prompt) && !/深蓝连帽雨衣/.test(b03.prompt), detail: '03 prompt only cites orange coat' },
        'board-06-no-orange-coat': { passed: /深蓝连帽雨衣/.test(b06.prompt) && !/橙色连帽风衣/.test(b06.prompt), detail: '06 prompt only cites raincoat' },
        'costume-separately-priced': { passed: cBill.bookedAmount === 54, detail: 'costume change adds exactly one extra look (4 images * 2 = 8 points) over the 46-point shared-look baseline (46 + 8 = 54)' },
      },
    });
    assert.equal(recCostume.status, 'passed', JSON.stringify(recCostume.qc.filter((q) => !q.passed)));

    // Same-scene costume change (only 03 orange coat and a second cliff shot in raincoat): only the extra look is added.
    const now0 = new Date().toISOString();
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)', ['p005-s06b', projectId, 'p005-e1', 'p005-sc-cliff', 61, '崖边雨衣', '阿遥在崖边换雨衣', 'medium', 'static', 125, 'planned', now0, now0]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-06b-c', projectId, 'p005-s06b', 'character', 'p005-ayao-id-v1', now0]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-06b-k', projectId, 'p005-s06b', 'costume', 'p005-ayao-raincoat-v2', now0]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', ['sb-06b-s', projectId, 'p005-s06b', 'scene', 'p005-scene-nanjia-night', now0]);
    const qSameSceneCostume = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { packageIds: CHAIN, shotIds: ['p005-s03', 'p005-s06b'], ttlMinutes: 30 } });
    assert.equal(qSameSceneCostume.statusCode, 201, qSameSceneCostume.body);
    assert.equal(qSameSceneCostume.json().totalAmount, 54, 'same-scene costume change reuses 1 scene node and adds only 1 look (+8 points over 46 = 54)');

    const emptyScenario = P005_DATASET.scenarios.find((s) => s.id === 'empty-shot');
    const eRun = await quoteAndRun(ctx, { packageIds: emptyScenario.packageIds, shotIds: emptyScenario.shotIds }, 'p505-empty');
    assert.equal(eRun.final.status, 'completed', JSON.stringify(eRun.final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode])));
    const eBoard04 = (await db.query('SELECT prompt FROM quote_node WHERE quote_id = ? AND node_key = ?', [eRun.quote.id, 'board:p005-s04'])).rows[0];
    assert.doesNotMatch(eBoard04.prompt, /橙色连帽风衣|深蓝连帽雨衣|角色：/, 'empty shot board prompt has no costume or character text: ' + eBoard04.prompt);
    const board04Edges = (await db.query("SELECT * FROM quote_input WHERE quote_id = ? AND node_key = 'board:p005-s04' AND slot = 'characterSheet'", [eRun.quote.id])).rows;
    assert.equal(board04Edges.length, 0, 'empty shot has zero characterSheet quote_input edges');
    const board03Edges = (await db.query("SELECT * FROM quote_input WHERE quote_id = ? AND node_key = 'board:p005-s03' AND slot = 'characterSheet'", [eRun.quote.id])).rows;
    assert.equal(board03Edges.length, 1, 's03 consumes the shared characterSheet');
    const eBill = await billingSnapshot(ctx, eRun.batchId, eRun.confirmation.reservationId);
    // s03 and s04 share scene revision p005-scene-nanjia-night -> 1 scene node: 1 look (8) + 1 scene (4) + 2 boards (4) + 2 videos (30) = 46.
    assert.equal(eBill.bookedAmount, 46, '1 look (8) + 1 scene (4) + 2 boards (4) + 2 videos (30) = 46: ' + JSON.stringify(eBill));
    const recEmpty = await collectBatchEvidence(ctx, {
      scenario: emptyScenario, quote: eRun.quote, batchId: eRun.batchId, billing: eBill,
      extraChecks: {
        'empty-shot-no-character-edge': { passed: board04Edges.length === 0, detail: '0 characterSheet edges on empty shot 04' },
        'empty-shot-no-character-ref-in-prompt': { passed: !/角色：|风衣|雨衣/.test(eBoard04.prompt), detail: 'no character or outfit words in empty-shot prompt' },
        'character-sheet-still-serves-s03': { passed: board03Edges.length === 1 && eRun.final.nodes.some((n) => n.nodeKey === 'board:p005-s03' && n.state === 'succeeded'), detail: 's03 succeeded consuming the single shared character sheet' },
      },
    });
    assert.equal(recEmpty.status, 'passed', JSON.stringify(recEmpty.qc.filter((q) => !q.passed)));

    const revScenario = P005_DATASET.scenarios.find((s) => s.id === 'reverse-angle');
    const rRun = await quoteAndRun(ctx, { packageIds: revScenario.packageIds, shotIds: revScenario.shotIds }, 'p505-reverse');
    assert.equal(rRun.final.status, 'completed');
    const r03 = (await db.query("SELECT prompt, prompt_hash FROM quote_node WHERE quote_id = ? AND node_key = 'board:p005-s03'", [rRun.quote.id])).rows[0];
    const r07 = (await db.query("SELECT prompt, prompt_hash FROM quote_node WHERE quote_id = ? AND node_key = 'board:p005-s07'", [rRun.quote.id])).rows[0];
    assert.ok(r03.prompt.includes('橙色连帽风衣') && r07.prompt.includes('橙色连帽风衣'));
    assert.notEqual(r03.prompt, r07.prompt);
    assert.match(r07.prompt, /近景/);
    assert.match(r07.prompt, /横摇/);
    const rBill = await billingSnapshot(ctx, rRun.batchId, rRun.confirmation.reservationId);
    assert.equal(rBill.bookedAmount, 46, 'reverse-angle shares one look and one scene: 46');
    const recReverse = await collectBatchEvidence(ctx, {
      scenario: revScenario, quote: rRun.quote, batchId: rRun.batchId, billing: rBill,
      extraChecks: {
        'shared-look-prompt': { passed: r03.prompt.includes('橙色连帽风衣') && r07.prompt.includes('橙色连帽风衣'), detail: 'both share orange coat version' },
        'distinct-board-prompts': { passed: r03.prompt_hash !== r07.prompt_hash, detail: 'independent board composition prompts' },
        'reverse-board-carries-shot07-facts': { passed: /镜 7/.test(r07.prompt) && /近景/.test(r07.prompt) && /横摇/.test(r07.prompt), detail: 'reverse board prompt cites shot 07 framing and camera move' },
      },
    });
    assert.equal(recReverse.status, 'passed', JSON.stringify(recReverse.qc.filter((q) => !q.passed)));

    const now = new Date().toISOString();
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['p005-coat-orange-v2', 'p005-asset-outfit', projectId, 99, '橙色风衣改版 v2', '橙色连帽风衣（新版剪裁）', '{}', null, now]);
    await db.query('INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status, reason, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)', ['lic-p005-coat-v2', projectId, 'p005-asset-outfit', 'p005-coat-orange-v2', 'external_allowed', 'active', '新版风衣许可', now]);
    const shot07 = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/shots/p005-s07', headers: auth })).json();
    const rebindRes = await app.inject({
      method: 'PATCH', url: '/v1/projects/' + projectId + '/shots/p005-s07', headers: auth,
      payload: {
        expectedLockVersion: shot07.lockVersion,
        bindings: [
          { assetRevisionId: 'p005-ayao-id-v1', role: 'character', sortOrder: 0 },
          { assetRevisionId: 'p005-coat-orange-v2', role: 'costume', sortOrder: 0 },
          { assetRevisionId: 'p005-scene-nanjia-night', role: 'scene', sortOrder: 0 },
        ],
      },
    });
    assert.equal(rebindRes.statusCode, 200, rebindRes.body);
    const repRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/repair-plans', headers: auth,
      payload: { sourceKind: 'asset_revision', sourceId: 'p005-coat-orange-v2', baseQuoteId: rRun.quote.id, selectedNodeKeys: ['board:p005-s07'], reason: '仅调整反打镜风衣新版剪裁' },
    });
    assert.equal(repRes.statusCode, 201, repRes.body);
    const repPlan = repRes.json();
    assert.deepEqual(repPlan.selectedNodeKeys, ['board:p005-s07']);
    const repBoard = repPlan.nodes.find((n) => n.nodeKey === 'board:p005-s07');
    const repMotion = repPlan.nodes.find((n) => n.nodeKey === 'motion:p005-s07');
    assert.equal(repBoard.action, 'redo');
    assert.equal(repMotion.action, 'reuse');
    assert.equal(repPlan.totalAmount, 2, 'repair only charges the 1 board image (2 points), reusing video take');

    const beforeJobs = Number((await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId])).rows[0].n);
    const rqId = repPlan.repairQuoteId;
    const rqDetail = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + rqId, headers: auth })).json();
    assert.deepEqual(rqDetail.nodes.map((n) => n.nodeKey), ['board:p005-s07']);
    assert.ok(rqDetail.nodes[0].prompt.includes('新版剪裁'), 'redone board prompt rebuilt from current bindings');
    const cRep = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + rqId + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-repair-run' }, payload: {} });
    assert.equal(cRep.statusCode, 201, cRep.body);
    const bRep = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + rqId + '/batch', headers: auth, payload: {} });
    assert.equal(bRep.statusCode, 201, bRep.body);
    await runWorker(ctx);
    const repFinal = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + bRep.json().batchId, headers: auth })).json();
    assert.equal(repFinal.status, 'completed', JSON.stringify(repFinal.nodes));
    const afterJobs = Number((await db.query('SELECT COUNT(*) AS n FROM job WHERE project_id = ?', [projectId])).rows[0].n);
    assert.equal(afterJobs - beforeJobs, 1, 'partial repair enqueues and runs ONLY the 1 ticked board job');

    const versions = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/artifact-versions?nodeKey=' + encodeURIComponent('board:p005-s07'), headers: auth })).json();
    assert.equal(versions.versions.length, 2, 'original board version and repaired version both retained');
    const r07After = (await db.query('SELECT prompt_hash FROM quote_node WHERE quote_id = ? AND node_key = ?', [rRun.quote.id, 'board:p005-s07'])).rows[0];
    assert.equal(r07After.prompt_hash, r07.prompt_hash, 'historical base quote prompt untouched by repair');
  } finally {
    await ctx.mock.app.close();
    await ctx.cleanup();
  }
});

test('P5-05 branch failure & recovery drill: shot 05 board fails, shot 03 finishes, redo 05 reuses settings and settles ledger truthfully', async () => {
  const ctx = await setupScenarioCtx('failure');
  try {
    await seedP005Dataset(ctx.db, ctx.mediaStore, ctx.projectId);
    await setupStandardPricing(ctx);
    const { app, db, projectId, ownerAuth } = ctx;
    const auth = { authorization: 'Bearer ' + ownerAuth.token };

    const qRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { packageIds: CHAIN, shotIds: ['p005-s03', 'p005-s05'], ttlMinutes: 30 } });
    assert.equal(qRes.statusCode, 201, qRes.body);
    const quote = qRes.json();
    assert.equal(quote.totalAmount, 46);
    const cRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-chaos-1' }, payload: {} });
    assert.equal(cRes.statusCode, 201, cRes.body);
    const reservationId = cRes.json().reservationId;
    const bRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: auth, payload: {} });
    assert.equal(bRes.statusCode, 201);
    const batchId = bRes.json().batchId;

    const baseAdapter = createHttpVendorAdapter({ baseUrl: ctx.baseUrl, timeoutMs: 5000 });
    let injectedCount = 0;
    const adapter = {
      async submit(job) {
        if (job.payload.kind === 'local') return { kind: 'accepted', remoteId: 'local-' + job.id };
        if (job.payload.nodeKey === 'board:p005-s05' && injectedCount === 0) {
          injectedCount += 1;
          const res = await baseAdapter.submit(job);
          assert.equal(res.kind, 'accepted', 'upstream accepted the failing job before failing');
          return { kind: 'accepted', remoteId: 'fail-no-usage-' + res.remoteId };
        }
        return baseAdapter.submit(job);
      },
      async poll(remoteId, context) {
        if (remoteId.startsWith('local-')) return { kind: 'done', downloadUrl: 'local://done' };
        if (remoteId.startsWith('fail-no-usage-')) return { kind: 'failed', code: 'GENERATION_FAILED', message: 'injected failure on shot 05 board' };
        return baseAdapter.poll(remoteId, context);
      },
      async collect(input, context) {
        if (input.remoteId.startsWith('local-')) {
          const payload = context?.payload ?? {};
          const bytes = new TextEncoder().encode('# ' + String(payload.outputSlot) + '\n\n' + String(payload.prompt) + '\n');
          const sum = sha256(bytes);
          const key = 'jobs/' + input.jobId + '/' + sum + '.bin';
          if ((await ctx.mediaStore.get(key)) === null) await ctx.mediaStore.put(key, bytes);
          return { kind: 'collected', artifact: { ref: 'private://' + key, checksum: sum } };
        }
        return baseAdapter.collect(input, context);
      },
      async cancel(remoteId) { return { kind: 'not_cancellable', message: String(remoteId) }; },
    };

    const errors = [];
    const worker = new JobWorker({
      database: db, workerId: 'p505-chaos-worker', adapter, leaseMs: 15_000, pollDelayMs: 0, mediaStore: ctx.mediaStore,
      onError: (where, err) => { errors.push(where + ': ' + String(err?.message ?? err)); },
    });
    for (let cycle = 0; cycle < 20; cycle += 1) {
      const r = await worker.runUntilIdle(150);
      const running = (await db.query("SELECT COUNT(*) AS n FROM batch_node WHERE batch_id = ? AND state IN ('pending', 'ready', 'submitting')", [batchId])).rows[0];
      if (Number(running.n) === 0 && r.processed === 0) break;
    }
    assert.deepEqual(errors, [], 'worker reported no internal errors: ' + errors.join('; '));
    assert.equal(injectedCount, 1, 'injected failure hit exactly one board unit of shot 05');

    const final = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + batchId, headers: auth })).json();
    const byKey = new Map(final.nodes.map((n) => [n.nodeKey, n]));
    assert.equal(byKey.get('board:p005-s03').state, 'succeeded', 'sibling shot 03 board succeeded: ' + JSON.stringify(byKey.get('board:p005-s03')));
    assert.equal(byKey.get('motion:p005-s03').state, 'succeeded', 'sibling shot 03 video succeeded independently');
    assert.equal(byKey.get('board:p005-s05').state, 'failed', 'shot 05 board failed: ' + JSON.stringify(byKey.get('board:p005-s05')));
    assert.equal(byKey.get('motion:p005-s05').state, 'blocked', 'shot 05 video blocked by failed board');
    assert.match(String(byKey.get('motion:p005-s05').blockedReason), /DEPENDENCY_NOT_AVAILABLE/);
    assert.equal(final.status, 'partial');

    const s05UnitJobs = (await db.query('SELECT bj.unit_index, bj.state FROM batch_node_job bj WHERE bj.batch_id = ? AND bj.node_key = ? ORDER BY bj.unit_index', [batchId, 'board:p005-s05'])).rows;
    assert.equal(s05UnitJobs.length, 1, 'board node expands to 1 image unit job');
    assert.equal(s05UnitJobs[0].state, 'failed');

    const motionJobs = (await db.query("SELECT id, state FROM job WHERE project_id = ? AND kind = 'skill.node' AND payload LIKE '%video.firstFrame%'", [projectId])).rows;
    assert.equal(motionJobs.length, 1, 'only 1 video job enqueued (05 motion never dispatched)');
    assert.equal(motionJobs[0].state, 'succeeded');

    // Booked charges: 1 shared look (4 imgs = 8) + 1 shared scene (2 imgs = 4) + board03 (2) + motion03 (15) = 29;
    // 05 board failed after acceptance without usage -> pending_review, amount=0, risk = 1*2 = 2.
    const bill = await billingSnapshot(ctx, batchId, reservationId);
    assert.equal(bill.bookedAmount, 29, 'booked amount = 8 char + 4 scene + 2 board03 + 15 motion03 = 29: ' + JSON.stringify(bill));
    assert.equal(bill.pendingReviewCount, 1);
    assert.equal(bill.pendingReviewEstimatedRisk, 2, '05 board risk estimate is 1 image * 2 = 2');
    assert.equal(bill.reservationStatus, 'held', 'partial batch keeps hold for human review');

    // Redo failed 05 branch by quoting BOARD_MOTION for 05 with explicit style/scene refs (17 points) via standard worker loop.
    const qFix = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: {
        packageIds: ['builtin.style', 'builtin.board', 'builtin.motion'], shotIds: ['p005-s05'], ttlMinutes: 30,
        externalInputs: { shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' },
      },
    });
    assert.equal(qFix.statusCode, 201, qFix.body);
    assert.equal(qFix.json().totalAmount, 17, 're-running only 05 board+motion reusing local style costs 2 + 15 = 17 points');
    const cRep = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qFix.json().id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-chaos-repair' }, payload: {} });
    assert.equal(cRep.statusCode, 201, cRep.body);
    const bRep = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qFix.json().id + '/batch', headers: auth, payload: {} });
    assert.equal(bRep.statusCode, 201, bRep.body);
    await runWorker(ctx);
    const repFinal = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + bRep.json().batchId, headers: auth })).json();
    assert.equal(repFinal.status, 'completed', JSON.stringify(repFinal.nodes.map((n) => [n.nodeKey, n.state, n.errorCode])));

    await settleReservation(db, { reservationId, projectId, actualAmount: 29, note: '05 失败分支人工核对后按已入账实付 29 结算，待核风险 2 点另案处理' });
    const origBudget = await getBudgetSummary(db, projectId);
    assert.equal(origBudget.spent, 46, 'total settled spend = 29 (original settled actual) + 17 (repair auto-settled) = 46, matching the full two-shot baseline');
    assert.equal(origBudget.held, 0, 'no dangling hold after recovery');

    const origArtifacts = await db.query('SELECT node_key FROM artifact_lineage WHERE batch_id = ? ORDER BY node_key', [batchId]);
    assert.ok(origArtifacts.rows.some((r) => r.node_key === 'board:p005-s03'));
    assert.ok(origArtifacts.rows.some((r) => r.node_key === 'motion:p005-s03'));
    assert.equal(origArtifacts.rows.some((r) => r.node_key === 'board:p005-s05'), false, 'failed board unit never registered an artifact for that unit');
    const repArtifacts = await db.query('SELECT node_key FROM artifact_lineage WHERE batch_id = ? ORDER BY node_key', [bRep.json().batchId]);
    assert.ok(repArtifacts.rows.some((r) => r.node_key === 'board:p005-s05'));
    assert.ok(repArtifacts.rows.some((r) => r.node_key === 'motion:p005-s05'));
  } finally {
    await ctx.mock.app.close();
    await ctx.cleanup();
  }
});

test('P5-05 restricted egress and single-frame channel replay: licence guards, internal_only policy and first-frame routing', async () => {
  const ctx = await setupScenarioCtx('egress');
  try {
    await seedP005Dataset(ctx.db, ctx.mediaStore, ctx.projectId);
    const { db, app, projectId, ownerAuth } = ctx;
    const auth = { authorization: 'Bearer ' + ownerAuth.token };

    // External routes plus a dedicated internal image route so internal_only image runs can be verified.
    await addRoute(ctx, { operation: 'image.reference', unit: 'image', unitAmount: 2, modelId: 'm-img-ext', zone: 'external' });
    const internalImg = await addRoute(ctx, { operation: 'image.reference', unit: 'image', unitAmount: 2, modelId: 'm-img-int', zone: 'internal' });
    await addRoute(ctx, { operation: 'derive.local', unit: 'request', unitAmount: 0, modelId: 'm-derive-int', region: 'cn', zone: 'internal' });
    await addRoute(ctx, { operation: 'video.firstFrame', unit: 'second', unitAmount: 3, modelId: 'm-vid-ext', zone: 'external' });

    // Freeze external routes ONLY for a moment (pause internal image & internal derive? No: derive.local is needed for local steps and has only internal zone).
    // So instead test (A) secret asset with externalInputs on external route while only external image routes are active:
    await db.query("UPDATE route_capability SET status = 'paused' WHERE channel_id = ?", [internalImg.channelId]);

    // A) Confirm a normal quote, then bind secret revision via externalInputs after? externalInputs is frozen at quote time and dispatch checks it.
    // Dispatch gate (verifyFrozenQuoteDispatch) checks asset licences on source='asset' edges.
    // While licence is external_allowed it passes dispatch; then licence tightens to internal_only before dispatch -> blocked ASSET_LICENSE_EXTERNAL_BLOCKED.
    const secretQ = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: { packageIds: BOARD_MOTION, shotIds: ['p005-s03'], externalInputs: { characterSheet: 'p005-ayao-secret-ref', shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' }, ttlMinutes: 30 },
    });
    assert.equal(secretQ.statusCode, 201, secretQ.body);
    // Licence is already internal_only at quote time: confirm still succeeds (price freeze), dispatch gate blocks.
    const secretC = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + secretQ.json().id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-secret-ext' }, payload: {} });
    assert.equal(secretC.statusCode, 201, secretC.body);
    const secretB = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + secretQ.json().id + '/batch', headers: auth, payload: {} });
    assert.equal(secretB.statusCode, 201, secretB.body);
    const secretBoardNode = (await db.query('SELECT state, blocked_reason FROM batch_node WHERE batch_id = ? AND skill_package_id = ?', [secretB.json().batchId, 'builtin.board'])).rows[0];
    assert.equal(secretBoardNode.state, 'blocked');
    assert.match(String(secretBoardNode.blocked_reason), /ASSET_LICENSE_EXTERNAL_BLOCKED/);

    // B) Secret asset via externalInputs on INTERNAL image route succeeds when policy allows internal route:
    await db.query("UPDATE route_capability SET status = 'enabled' WHERE channel_id = ?", [internalImg.channelId]);
    await db.query("UPDATE route_capability SET status = 'paused' WHERE operation = 'image.reference' AND channel_id != ?", [internalImg.channelId]);
    const secretIntQ = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: { packageIds: ['builtin.style', 'builtin.board'], shotIds: ['p005-s03'], externalInputs: { characterSheet: 'p005-ayao-secret-ref', shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' }, ttlMinutes: 30 },
    });
    assert.equal(secretIntQ.statusCode, 201, secretIntQ.body);
    const secretIntC = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + secretIntQ.json().id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-secret-int' }, payload: {} });
    assert.equal(secretIntC.statusCode, 201, secretIntC.body);
    // Run immediately while internalImg is enabled and the only active image route: internal board consumes the secret asset on the internal gateway.
    await runWorker(ctx);
    const secretIntBatchNow = (await db.query('SELECT id FROM batch WHERE quote_id = ?', [secretIntQ.json().id])).rows[0];
    const secretIntBoardNow = (await db.query('SELECT state, blocked_reason FROM batch_node WHERE batch_id = ? AND skill_package_id = ?', [secretIntBatchNow.id, 'builtin.board'])).rows[0];
    assert.equal(secretIntBoardNow.state, 'succeeded', 'internal_only secret asset CAN run to completion on an internal gateway route: ' + JSON.stringify(secretIntBoardNow));
    // Even with project policy = internal_only, this internal board runs and external video route is excluded from listAllowedRoutes.
    const polUrl = '/v1/projects/' + projectId + '/policy';
    const polInt = await ctx.adminInject({ method: 'PUT', url: polUrl, payload: { egressPolicy: 'internal_only', note: '限外发演练收紧' } });
    assert.equal(polInt.statusCode, 200, polInt.body);
    const allowed = await listAllowedRoutes(db, projectId);
    assert.equal(allowed.routes.some((r) => r.zone === 'external'), false, 'all external routes excluded under internal_only');
    assert.ok(allowed.routes.some((r) => r.routeId.endsWith(':image.reference') && r.zone === 'internal'), 'internal image route remains allowed');
    assert.ok(allowed.routes.some((r) => r.routeId.endsWith(':derive.local')), 'internal derive remains allowed');

    // External quote cannot be confirmed under internal_only.
    await ctx.adminInject({ method: 'PUT', url: polUrl, payload: { egressPolicy: 'external_allowed', note: '临时恢复用于外部报价确认后收紧演练' } });
    const qExt = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: { packageIds: ['builtin.style', 'builtin.board', 'builtin.motion'], shotIds: ['p005-s03'], externalInputs: { characterSheet: 'p005-ayao-coat-orange-v1', shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' }, ttlMinutes: 30 },
    });
    assert.equal(qExt.statusCode, 201, qExt.body);
    await ctx.adminInject({ method: 'PUT', url: polUrl, payload: { egressPolicy: 'internal_only', note: '确认报价后收紧策略' } });
    const cUnderInternal = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qExt.json().id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-int-pol' }, payload: {} });
    assert.notEqual(cUnderInternal.statusCode, 201, 'external quote cannot be confirmed under internal_only policy: ' + cUnderInternal.statusCode);

    // C) Confirmed external batch whose jobs are ALREADY QUEUED when egress tightens: guardNodeSubmit blocks them with zero-amount audit charge.
    await ctx.adminInject({ method: 'PUT', url: polUrl, payload: { egressPolicy: 'external_allowed', note: '恢复外发以建队' } });
    await db.query("UPDATE route_capability SET status = 'enabled' WHERE operation = 'image.reference' AND channel_id != ?", [internalImg.channelId]);
    await db.query("UPDATE route_capability SET status = 'paused' WHERE channel_id = ?", [internalImg.channelId]);
    const qQueued = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: { packageIds: ['builtin.style', 'builtin.board'], shotIds: ['p005-s05'], externalInputs: { characterSheet: 'p005-ayao-coat-orange-v1', shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' }, ttlMinutes: 30 },
    });
    assert.equal(qQueued.statusCode, 201, qQueued.body);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qQueued.json().id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-egress-tighten' }, payload: {} })).statusCode, 201);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qQueued.json().id + '/batch', headers: auth, payload: {} })).statusCode, 201);
    await ctx.adminInject({ method: 'PUT', url: polUrl, payload: { egressPolicy: 'internal_only', note: '已入队外部节点立即收紧拦截' } });
    await runWorker(ctx);
    await db.query("UPDATE route_capability SET status = 'enabled' WHERE channel_id = ?", [internalImg.channelId]);
    const rejectedJobs = (await db.query("SELECT id, error_code, state, remote_id FROM job WHERE project_id = ? AND channel_id IS NOT NULL AND state = 'rejected'", [projectId])).rows;
    assert.ok(rejectedJobs.some((j) => j.error_code === 'EGRESS_BLOCKED'), 'queued external jobs rejected locally with EGRESS_BLOCKED: ' + JSON.stringify(rejectedJobs));
    const extBlockedIds = rejectedJobs.filter((j) => j.error_code === 'EGRESS_BLOCKED').map((j) => j.id);
    for (const id of extBlockedIds) {
      const jr = (await db.query('SELECT remote_id FROM job WHERE id = ?', [id])).rows[0];
      assert.equal(jr.remote_id, null, 'blocked job never received an upstream remote handle');
      const chg = (await db.query('SELECT amount, units FROM job_charge WHERE job_id = ?', [id])).rows[0];
      assert.ok(chg !== undefined, 'rejected job has an audit job_charge row');
      assert.equal(Number(chg.amount), 0);
      assert.equal(Number(chg.units), 0);
    }

    // Confirm once more that the secret asset's successful board lineage belongs to an internal-zoned quote item, never an external one.
    const secretBoardZones = (await db.query("SELECT qi.zone FROM batch_node bn JOIN quote_item qi ON qi.quote_id = (SELECT quote_id FROM batch WHERE id = bn.batch_id) AND qi.node_key = bn.node_key WHERE bn.batch_id = ? AND bn.skill_package_id = 'builtin.board'", [secretIntBatchNow.id])).rows;
    assert.ok(secretBoardZones.length > 0 && secretBoardZones.every((r) => r.zone === 'internal'), 'successful secret board was priced and dispatched exclusively on internal zone routes');

    // D) Revoked licence blocks ALL routes (even internal) for unsubmitted nodes.
    const licRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/assets/p005-asset-outfit/revisions/p005-ayao-raincoat-v2/license', headers: auth,
      payload: { scope: 'internal_only', status: 'revoked', reason: 'P5-05 撤权演练' },
    });
    assert.equal(licRes.statusCode, 201, licRes.body);
    const qRevLic = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: { packageIds: ['builtin.style', 'builtin.board'], shotIds: ['p005-s06'], externalInputs: { characterSheet: 'p005-ayao-raincoat-v2', shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' }, ttlMinutes: 30 },
    });
    assert.equal(qRevLic.statusCode, 201, qRevLic.body);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qRevLic.json().id + '/confirm', headers: { ...auth, 'idempotency-key': 'p505-revoked-lic' }, payload: {} })).statusCode, 201);
    const bRevLic = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + qRevLic.json().id + '/batch', headers: auth, payload: {} });
    const revNode = (await db.query('SELECT state, blocked_reason FROM batch_node WHERE batch_id = ? AND skill_package_id = ?', [bRevLic.json().batchId, 'builtin.board'])).rows[0];
    assert.equal(revNode.state, 'blocked');
    assert.match(String(revNode.blocked_reason), /ASSET_LICENSE_REVOKED/);

    // E) Single-frame channel: only video.generate capability must NOT serve motion (video.firstFrame).
    await ctx.adminInject({ method: 'PUT', url: polUrl, payload: { egressPolicy: 'external_allowed', note: '恢复外发做单帧渠道演练' } });
    await db.query("UPDATE route_capability SET status = 'enabled' WHERE operation = 'image.reference'");
    const t2vOnly = await addRoute(ctx, { operation: 'video.generate', unit: 'second', unitAmount: 3, modelId: 'm-t2v-only' });
    await db.query("UPDATE route_capability SET status = 'paused' WHERE operation = 'video.firstFrame'");
    const qT2v = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth,
      payload: { packageIds: BOARD_MOTION, shotIds: ['p005-s03'], externalInputs: { shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' }, ttlMinutes: 30 },
    });
    assert.equal(qT2v.statusCode, 400, 'motion requiring video.firstFrame cannot be quoted on a video.generate-only channel: ' + qT2v.body);
    assert.equal(qT2v.json().error.code, 'VALIDATION_FAILED');
    assert.equal(qT2v.json().error.details.code, 'QUOTE_NOT_PRICED');
    assert.equal(qT2v.json().error.details.operation, 'video.firstFrame', 'pricing asks specifically for video.firstFrame and never substitutes video.generate');
    assert.equal(t2vOnly.modelId, 'm-t2v-only');

    // Re-enable first-frame capability on EXTERNAL channel so motion routes externally and receives firstFrameUrl.
    await db.query("UPDATE route_capability SET status = 'enabled' WHERE operation = 'video.firstFrame'");
    const beforeVendorCount = ctx.mock.core.jobsSnapshot().length;
    const qFf = await quoteAndRun(ctx, {
      packageIds: BOARD_MOTION, shotIds: ['p005-s03'],
      externalInputs: { characterSheet: 'p005-ayao-coat-orange-v1', shotNotes: 'p005-ayao-id-v1', sceneRefs: 'p005-scene-nanjia-night' },
    }, 'p505-firstframe-ok');
    assert.equal(qFf.final.status, 'completed', JSON.stringify(qFf.final.nodes.map((n) => [n.nodeKey, n.state, n.blockedReason])));
    const sentVideo = ctx.mock.core.jobsSnapshot().slice(beforeVendorCount).filter((j) => j.request.durationSeconds === 5);
    assert.equal(sentVideo.length, 1);
    const ffArtifact = (await db.query("SELECT l.id, j.result_ref FROM artifact_lineage l JOIN job j ON j.id = l.job_id WHERE l.batch_id = ? AND l.output_slot = 'boardFrame'", [qFf.batchId])).rows[0];
    assert.equal(sentVideo[0].request.firstFrameUrl, ffArtifact.result_ref, 'motion vendor call received the exact private board artifact ref as first frame');
  } finally {
    await ctx.mock.app.close();
    await ctx.cleanup();
  }
});

test('P5-05 Skill upgrade, rollback and grant revocation drill: historical batches traceable, revoked version stops unsubmitted nodes and stale mobile quotes', async () => {
  const ctx = await setupScenarioCtx('upgrade');
  try {
    await seedP005Dataset(ctx.db, ctx.mediaStore, ctx.projectId);
    await setupStandardPricing(ctx);
    const { db, projectId } = ctx;
    const aActor = adminActor(ctx);
    const oActor = ownerActor(ctx);
    const pkgId = 'team.acme.boardmaster';

    const makeInput = (version, directive) => ({
      packageId: pkgId, version, title: '导演分镜精修', description: directive, kind: 'image', scope: 'shot',
      tools: ['image.reference'], requires: ['shotNotes', 'styleGuide', 'sceneRefs', 'characterSheet?'], provides: ['boardFrame'],
      permissions: ['project.read', 'assets.read', 'shots.read'],
      steps: [{ id: 'compose', tool: 'image.reference', maxImages: 1 }],
      manifest: { id: 'board', inputs: ['shotNotes', 'styleGuide', 'sceneRefs', 'characterSheet?'], after: ['breakdown', 'style', 'character', 'scene'], units: 1, output: 'boardFrame', tool: 'image.reference' },
      instructions: '# 导演分镜精修\n' + directive,
      status: 'sandbox',
    });
    const r1 = await importSkillRelease(db, aActor, makeInput('1.0.0', '初版分镜规范'));
    const r2 = await importSkillRelease(db, aActor, makeInput('1.1.0', '升级分镜规范：强化光影对比与视线引导'));
    for (const rel of [r1, r2]) {
      await setSkillReleaseStatus(db, aActor, { releaseId: rel.id, status: 'published', note: 'P5-05 发布演练' });
      await grantSkillToProject(db, aActor, { projectId, releaseId: rel.id });
    }

    await pinSkillRelease(db, aActor, { projectId, releaseId: r1.id, note: '回退到稳定的 1.0.0' });
    const teamChain = [...CHAIN.filter((p) => p !== 'builtin.board'), pkgId];
    const runV1 = await quoteAndRun(ctx, { packageIds: teamChain, shotIds: ['p005-s03'] }, 'p505-team-v1');
    assert.equal(runV1.final.status, 'completed', JSON.stringify(runV1.final.nodes.map((n) => [n.nodeKey, n.state, n.errorCode, n.blockedReason])));
    const v1BoardNodes = (await db.query('SELECT node_key, skill_version FROM batch_node WHERE batch_id = ? AND skill_package_id = ?', [runV1.batchId, pkgId])).rows;
    assert.ok(v1BoardNodes.length === 1 && v1BoardNodes[0].skill_version === '1.0.0', 'pinned project compiled to 1.0.0');
    assert.equal(v1BoardNodes[0].node_key, 'board:p005-s03');

    await unpinSkillRelease(db, aActor, { projectId, packageId: pkgId });
    const qMobileRes = await ctx.app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes',
      headers: { authorization: 'Bearer ' + ctx.ownerAuth.token },
      payload: { packageIds: teamChain, shotIds: ['p005-s07'], ttlMinutes: 30 },
    });
    assert.equal(qMobileRes.statusCode, 201, qMobileRes.body);
    const qMobile = qMobileRes.json();
    const freshBefore = await checkFrozenQuoteFreshness(db, oActor, qMobile.id);
    assert.equal(freshBefore.fresh, true, 'mobile quote is fresh before revocation: ' + JSON.stringify(freshBefore.differences));

    const q11Res = await ctx.app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes',
      headers: { authorization: 'Bearer ' + ctx.ownerAuth.token },
      payload: { packageIds: teamChain, shotIds: ['p005-s05'], ttlMinutes: 30 },
    });
    assert.equal(q11Res.statusCode, 201, q11Res.body);
    const q11 = q11Res.json();
    assert.ok(q11.nodes.some((n) => n.skillPackageId === pkgId && n.skillVersion === '1.1.0'), 'unpinned project selects 1.1.0: ' + JSON.stringify(q11.nodes.map((n) => [n.skillPackageId, n.skillVersion])));
    const c11 = await ctx.app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q11.id + '/confirm',
      headers: { authorization: 'Bearer ' + ctx.ownerAuth.token, 'idempotency-key': 'p505-revoke-v11' }, payload: {},
    });
    assert.equal(c11.statusCode, 201, c11.body);

    // Revoke 1.1.0 while its batch jobs have NOT been submitted yet: pre-submit guard blocks team node and its dependents.
    await revokeSkillGrant(db, aActor, { projectId, releaseId: r2.id, note: '团队撤回 1.1.0 授权演练' });
    const freshMobile = await checkFrozenQuoteFreshness(db, oActor, qMobile.id);
    assert.equal(freshMobile.fresh, false, 'old mobile quote is not fresh after grant revoked');
    assert.ok(freshMobile.differences.some((d) => /SKILL/.test(d.code)), 'freshness cites a SKILL difference: ' + JSON.stringify(freshMobile.differences.map((d) => d.code)));

    // Revoke 1.0.0 too and attempt pin rollback to the revoked version -> refused with SKILL_NOT_GRANTED.
    await revokeSkillGrant(db, aActor, { projectId, releaseId: r1.id, note: '撤回 1.0.0 授权' });
    await assert.rejects(
      () => pinSkillRelease(db, aActor, { projectId, releaseId: r1.id, note: '试图回滚到已撤权版本' }),
      (err) => err && err.code === 'FORBIDDEN' && err.details?.code === 'SKILL_NOT_GRANTED',
    );

    await runWorker(ctx);
    const b11Row = (await db.query('SELECT id FROM batch WHERE quote_id = ?', [q11.id])).rows[0];
    assert.ok(b11Row, 'confirmed batch row exists');
    const teamBatchNodes = (await db.query('SELECT node_key, state, error_code, blocked_reason FROM batch_node WHERE batch_id = ? AND skill_package_id = ?', [b11Row.id, pkgId])).rows;
    assert.equal(teamBatchNodes.length, 1);
    assert.equal(teamBatchNodes[0].state, 'blocked', 'revoked skill 1.1.0 node blocked before submission: ' + JSON.stringify(teamBatchNodes));
    assert.ok(/SKILL_NOT_GRANTED/.test(String(teamBatchNodes[0].blocked_reason) + String(teamBatchNodes[0].error_code)), 'blocked with SKILL_NOT_GRANTED: ' + JSON.stringify(teamBatchNodes));
    const teamJobs = (await db.query('SELECT j.state, j.error_code FROM batch_node_job bj JOIN job j ON j.id = bj.job_id JOIN batch_node n ON n.batch_id = bj.batch_id AND n.node_key = bj.node_key WHERE bj.batch_id = ? AND n.skill_package_id = ?', [b11Row.id, pkgId])).rows;
    assert.ok(teamJobs.every((j) => j.state === 'rejected'), 'revoked skill jobs were rejected locally without vendor submission: ' + JSON.stringify(teamJobs));
    const teamArtifacts11 = (await db.query('SELECT l.id FROM artifact_lineage l JOIN batch_node n ON n.batch_id = l.batch_id AND n.node_key = l.node_key WHERE l.batch_id = ? AND n.skill_package_id = ?', [b11Row.id, pkgId])).rows;
    assert.equal(teamArtifacts11.length, 0, 'no artifacts produced by revoked skill release');

    // Historical runV1 (1.0.0) remains intact and traceable after 1.0.0 grant itself is revoked.
    const v1Artifacts = (await db.query('SELECT id, node_key, inputs, checksum FROM artifact_lineage WHERE batch_id = ?', [runV1.batchId])).rows;
    assert.equal(v1Artifacts.length, 10, 'historical v1 single-shot batch preserved: 2 local + 4 char + 2 scene + 1 board + 1 video = 10 artifacts');
    const v1QuoteItems = (await db.query('SELECT skill_release_id, skill_version FROM quote_item WHERE quote_id = ? AND skill_release_id = ?', [runV1.quote.id, r1.id])).rows;
    assert.ok(v1QuoteItems.length >= 1 && v1QuoteItems.every((r) => r.skill_version === '1.0.0'), 'historical quote_items still bind v1.0.0 release id');
    const lineageApi = await ctx.app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + runV1.batchId + '/lineage', headers: { authorization: 'Bearer ' + ctx.ownerAuth.token } });
    assert.equal(lineageApi.statusCode, 200);
    assert.equal(lineageApi.json().artifacts.length, v1Artifacts.length, 'lineage API still serves historical batch after grant revocation');

    // Rollback drill on an unaffected project: re-pin after re-grant restores 1.0.0 compilation.
    await grantSkillToProject(db, aActor, { projectId, releaseId: r1.id });
    await pinSkillRelease(db, aActor, { projectId, releaseId: r1.id, note: '恢复授权后回滚到已验证的 1.0.0' });
    const qRb = await ctx.app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes',
      headers: { authorization: 'Bearer ' + ctx.ownerAuth.token },
      payload: { packageIds: teamChain, shotIds: ['p005-s03'], ttlMinutes: 30 },
    });
    assert.equal(qRb.statusCode, 201, qRb.body);
    assert.ok(qRb.json().nodes.filter((n) => n.skillPackageId === pkgId).every((n) => n.skillVersion === '1.0.0'), 'rollback pin selects 1.0.0 again');
  } finally {
    await ctx.mock.app.close();
    await ctx.cleanup();
  }
});

test('P5-05 SQLite/media backup-restore drill, tamper detection on lineage/skills/media and legacy snapshot compatibility', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'acme-p505-backup-'));
  let app1, db1;
  const origDbPath = join(tmp, 'orig.sqlite');
  const origMedia = join(tmp, 'orig-media');
  const mock = createMockVendorApp();
  try {
    await mock.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = 'http://127.0.0.1:' + String(mock.app.server.address().port);
    mock.core.publicBaseUrl = baseUrl;
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });

    db1 = createSqliteDatabase(origDbPath);
    await db1.migrate();
    const media1 = createLocalMediaStore(origMedia);
    const secretBox = createSecretBox(Buffer.alloc(32, 4));
    app1 = buildApp({ logger: false, database: db1, mediaStore: media1, secretBox });
    await app1.ready();
    const boot = await app1.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: '管理员' } });
    const adminToken = boot.json().token;
    const adminUserId = (await db1.query("SELECT id FROM app_user WHERE username = 'admin'")).rows[0].id;
    const adminInject = (opts) => app1.inject({ ...opts, headers: { authorization: 'Bearer ' + adminToken, ...(opts.headers ?? {}) } });
    const owner = await createUserViaApi(adminInject, 'p505-bak-owner', { password: 'owner-pass-12345' });
    const ownerAuth = await loginViaApi(app1, 'p505-bak-owner', 'owner-pass-12345');
    const projectId = (await adminInject({ method: 'POST', url: '/v1/projects', payload: { name: '备份回放项目', template: 'live_drama', aspect: '9:16', budgetLimit: 500 } })).json().id;
    await adminInject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } });

    const ctxLike = { db: db1, mediaStore: media1, baseUrl, adminInject, projectId };
    await addRoute(ctxLike, { operation: 'image.reference', unit: 'image', unitAmount: 2, modelId: 'm-img' });
    await addRoute(ctxLike, { operation: 'derive.local', unit: 'request', unitAmount: 0, modelId: 'm-derive', region: 'cn', zone: 'internal' });
    await addRoute(ctxLike, { operation: 'video.firstFrame', unit: 'second', unitAmount: 3, modelId: 'm-vid' });
    await seedP005Dataset(db1, media1, projectId);

    const runBatch = async (payload, key) => {
      const auth = { authorization: 'Bearer ' + ownerAuth.token };
      const qr = await app1.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth, payload: { ttlMinutes: 30, ...payload } });
      assert.equal(qr.statusCode, 201, qr.body);
      const q = qr.json();
      const c = await app1.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q.id + '/confirm', headers: { ...auth, 'idempotency-key': key }, payload: {} });
      assert.equal(c.statusCode, 201, c.body);
      const br = await app1.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q.id + '/batch', headers: auth, payload: {} });
      assert.equal(br.statusCode, 201, br.body);
      const b = br.json();
      const loop = createWorkerLoop({ database: db1, mediaStore: media1, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 5000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 15000 } });
      try {
        for (let i = 0; i < 30; i += 1) { const r = await loop.runOnce(); if (r.processed === 0 && i > 1) break; }
      } finally {
        await loop.stop();
      }
      const fin = (await app1.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + b.batchId, headers: auth })).json();
      assert.equal(fin.status, 'completed', JSON.stringify(fin.nodes.map((n) => [n.nodeKey, n.state, n.blockedReason])));
      return { quote: q, batchId: b.batchId, confirmation: c.json() };
    };
    const runA = await runBatch({ packageIds: CHAIN, shotIds: ['p005-s03', 'p005-s05'] }, 'bak-a');
    // Second run uses a different look (s06 raincoat) so lookKey differs and all new characterSheet nodes execute fresh.
    await runBatch({ packageIds: CHAIN, shotIds: ['p005-s06'] }, 'bak-b');
    void runA;

    const aActor = { userId: adminUserId, username: 'admin', displayName: '管理员', instanceRole: 'admin', sessionId: 's', csrfToken: 'c', sessionExpiresAt: '2099-01-01T00:00:00Z' };
    const rel = await importSkillRelease(db1, aActor, { packageId: 'team.acme.styleref', version: '1.0.0', title: '风格定稿参考', kind: 'local', scope: 'batch', tools: ['derive.local'], requires: ['brief'], provides: ['styleGuide'], permissions: ['project.read'], manifest: { id: 'styleRefDoc' }, status: 'sandbox' });
    await setSkillReleaseStatus(db1, aActor, { releaseId: rel.id, status: 'published', note: '发布团队风格参考' });
    await grantSkillToProject(db1, aActor, { projectId, releaseId: rel.id });
    await pinSkillRelease(db1, aActor, { projectId, releaseId: rel.id, note: '固定团队画风参考 1.0.0' });

    const snapBefore = await getStateReport(db1, media1);
    assert.equal(snapBefore.ok, true);
    assert.deepEqual(checkStateDocument(snapBefore), { ok: true, problems: [] });
    assert.ok(snapBefore.lineage.artifacts.count > 10);
    assert.equal(snapBefore.skills.pins.count, 1);
    assert.ok(snapBefore.skills.batchNodes.count > 0);

    await app1.close();
    await db1.close();
    app1 = null; db1 = null;

    const bakDir = join(tmp, 'backup-001');
    const restoreDir = join(tmp, 'restored');
    mkdirSync(bakDir, { recursive: true });
    copyFileSync(origDbPath, join(bakDir, 'database.sqlite'));
    cpSync(origMedia, join(bakDir, 'media'), { recursive: true });
    cpSync(bakDir, restoreDir, { recursive: true });

    const mediaR = createLocalMediaStore(join(restoreDir, 'media'));
    const dbR = createSqliteDatabase(join(restoreDir, 'database.sqlite'));
    await dbR.migrate();
    const cleanReport = await getStateReport(dbR, mediaR);
    assert.equal(compareBackupStates(snapBefore, cleanReport).match, true);

    const oneArt = (await dbR.query('SELECT id FROM artifact_lineage ORDER BY id LIMIT 1')).rows[0];
    await assert.rejects(() => dbR.query('DELETE FROM artifact_lineage WHERE id = ?', [oneArt.id]), /append-only/);
    await dbR.query('DROP TRIGGER artifact_lineage_no_delete');
    await dbR.query('DELETE FROM artifact_lineage WHERE id = ?', [oneArt.id]);
    await dbR.query('DELETE FROM skill_pin');
    const sampleStorage = (await dbR.query('SELECT storage_key FROM project_file WHERE storage_key IS NOT NULL LIMIT 1')).rows[0].storage_key;
    writeFileSync(join(restoreDir, 'media', ...sampleStorage.split('/')), Buffer.from('corrupted-bytes'));

    const damagedReport = await getStateReport(dbR, mediaR);
    assert.equal(damagedReport.ok, false, 'corrupted media detected');
    assert.equal(checkStateDocument(damagedReport).ok, false);
    const cmpDamaged = compareBackupStates(snapBefore, damagedReport);
    assert.equal(cmpDamaged.match, false, 'tampered restore never matches');
    assert.ok(cmpDamaged.differences.includes('lineage'), 'lineage difference detected: ' + cmpDamaged.differences.join(','));
    assert.ok(cmpDamaged.differences.includes('skills'), 'skills difference detected: ' + cmpDamaged.differences.join(','));
    assert.ok(cmpDamaged.differences.includes('media'), 'media difference detected: ' + cmpDamaged.differences.join(','));
    await dbR.close();

    cpSync(join(bakDir, 'database.sqlite'), join(restoreDir, 'database.sqlite'));
    cpSync(join(bakDir, 'media'), join(restoreDir, 'media'), { recursive: true, force: true });
    const dbR2 = createSqliteDatabase(join(restoreDir, 'database.sqlite'));
    const cleanAgain = await getStateReport(dbR2, createLocalMediaStore(join(restoreDir, 'media')));
    assert.deepEqual(compareBackupStates(snapBefore, cleanAgain), {
      match: true, differences: [],
      comparedSections: ['schema', 'projects', 'shots', 'files', 'media', 'ledger', 'charges', 'reservations', 'jobs', 'lineage', 'skills'],
      unverifiedSections: [], legacy: false,
    });

    const legacy = { ...snapBefore, version: '2026-12-31.p5-02' };
    delete legacy.lineage; delete legacy.skills;
    const legacyCheck = checkStateDocument(legacy);
    assert.equal(legacyCheck.ok, true);
    assert.equal(legacyCheck.legacy, true);
    const cmpLegacy = compareBackupStates(legacy, cleanAgain);
    assert.equal(cmpLegacy.match, true);
    assert.deepEqual(cmpLegacy.unverifiedSections, ['lineage', 'skills']);
    assert.equal(cmpLegacy.legacy, true);
    await dbR2.close();
  } finally {
    if (app1) await app1.close().catch(() => undefined);
    if (db1) await db1.close().catch(() => undefined);
    await mock.app.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P5-05 46-point Skill composition compiles, runs and settles identically on PostgreSQL isolated schema', { skip: !pgUrl }, async () => {
  const pg = (await import('pg')).default;
  const schema = 'acme_p505_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: pgUrl });
  await admin.query('CREATE SCHEMA ' + schema);
  const database = createPostgresDatabase(pgUrl, { options: '-c search_path=' + schema });
  const mediaDir = mkdtempSync(join(tmpdir(), 'acme-p505-pg-media-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 6));
  const mock = createMockVendorApp();
  let app;
  try {
    await database.migrate();
    await mock.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = 'http://127.0.0.1:' + String(mock.app.server.address().port);
    mock.core.publicBaseUrl = baseUrl;
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
    app = buildApp({ logger: false, database, mediaStore, secretBox });
    await app.ready();
    const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: '管理员' } });
    const token = boot.json().token;
    const adminInject = (opts) => app.inject({ ...opts, headers: { authorization: 'Bearer ' + token, ...(opts.headers ?? {}) } });
    const projectId = (await adminInject({ method: 'POST', url: '/v1/projects', payload: { name: 'PG P0-05', template: 'live_drama', budgetLimit: 500 } })).json().id;

    const ctxLike = { db: database, mediaStore, baseUrl, adminInject, projectId };
    await addRoute(ctxLike, { operation: 'image.reference', unit: 'image', unitAmount: 2, modelId: 'm-img' });
    await addRoute(ctxLike, { operation: 'derive.local', unit: 'request', unitAmount: 0, modelId: 'm-derive', region: 'cn', zone: 'internal' });
    await addRoute(ctxLike, { operation: 'video.firstFrame', unit: 'second', unitAmount: 3, modelId: 'm-vid' });
    await seedP005Dataset(database, mediaStore, projectId);

    const q = (await adminInject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', payload: { packageIds: CHAIN, shotIds: ['p005-s03', 'p005-s05'], ttlMinutes: 30 } })).json();
    assert.equal(q.totalAmount, 46);
    assert.equal((await adminInject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q.id + '/confirm', headers: { 'idempotency-key': 'pg-p505-1' }, payload: {} })).statusCode, 201);
    const b = (await adminInject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + q.id + '/batch', payload: {} })).json();
    const loop = createWorkerLoop({ database, mediaStore, secretBox, config: { enabled: true, vendorBaseUrl: baseUrl, vendorTimeoutMs: 5000, tickMs: 0, maxTicksPerCycle: 80, leaseMs: 15000 } });
    try {
      for (let i = 0; i < 30; i += 1) { const r = await loop.runOnce(); if (r.processed === 0 && i > 1) break; }
    } finally {
      await loop.stop();
    }
    const fin = (await adminInject({ method: 'GET', url: '/v1/projects/' + projectId + '/batches/' + b.batchId })).json();
    assert.equal(fin.status, 'completed', JSON.stringify(fin.nodes.map((n) => [n.nodeKey, n.state, n.errorCode])));
    const sum = (await database.query('SELECT COALESCE(SUM(amount), 0) AS total FROM job_charge WHERE project_id = ?', [projectId])).rows[0];
    assert.equal(Number(sum.total), 46, 'PG job_charge sum is 46');
    const rep = await getStateReport(database, mediaStore);
    assert.equal(rep.ok, true);
    assert.equal(rep.databaseKind, 'postgres');
    assert.equal(rep.lineage.artifacts.count, 12, 'PG lineage holds 2 local + 4 char + 2 scene + 2 board + 2 video = 12 artifacts');
  } finally {
    if (app) await app.close().catch(() => undefined);
    await database.close().catch(() => undefined);
    await mock.app.close().catch(() => undefined);
    rmSync(mediaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
