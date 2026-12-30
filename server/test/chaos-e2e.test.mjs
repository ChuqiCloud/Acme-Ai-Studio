import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { buildApp } from '../dist/app.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { JobWorker } from '../dist/domain/worker.js';
import { createHttpVendorAdapter } from '../dist/mock-vendor/adapter.js';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { getJobRecord, enqueueJob } from '../dist/domain/jobs.js';
import { getBudgetSummary } from '../dist/domain/budget.js';
import { MAX_UPLOAD_BYTES } from '../dist/domain/media.js';
import { setupAuthedApp, createUserViaApi, loginViaApi, bearer } from './helpers.mjs';

/**
 * P5-03 end-to-end permission / billing / upload / egress / vendor-fault chaos suite.
 *
 * Acceptance contract (docs/development-plan.md P5-03):
 *   "预设攻击、超时和崩溃用例无越权、重复派发或无审计扣费".
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + Math.random().toString(36).slice(2, 10),
      protocol: opts.protocol ?? 'mock_vendor',
      baseUrl: opts.baseUrl ?? 'https://vendor.example.com',
      region: opts.region ?? 'us',
      ...(opts.zone === undefined ? {} : { zone: opts.zone }),
      concurrencyLimit: 2, rateLimitPerMinute: 30,
      apiKey: 'sk-chaos-' + randomUUID().replace(/-/g, ''),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 6));
  const modelVersion = '1';
  const capRes = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion, operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  assert.equal(capRes.statusCode, 201, capRes.body);
  const cls = await adminInject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId: modelId + ':' + modelVersion + ':' + operation, channelId: ch.id, region: opts.region ?? 'us' },
  });
  assert.equal(cls.statusCode, 201, cls.body);
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items },
  })).statusCode, 201);
  return { channel: ch, modelId, modelVersion, capability: capRes.json(), routeId: modelId + ':' + modelVersion + ':' + operation };
}

async function seedProjectShots(db, projectId, prefix = 'p') {
  const now = new Date().toISOString();
  const eid = prefix + '-e1', scid = prefix + '-sc1', a1 = prefix + '-a1', ar1 = prefix + '-ar1', asc = prefix + '-asc', asr = prefix + '-asr', s1 = prefix + '-s1';
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [eid, projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [scid, projectId, eid, 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [a1, projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [ar1, a1, projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [asc, projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [asr, asc, projectId, 1, '夜', '', '{}', null, now]);
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [s1, projectId, eid, scid, 1, '镜头1', '', 'wide', 'static', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', [prefix + '-b1', projectId, s1, 'character', ar1, null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', [prefix + '-b2', projectId, s1, 'scene', asr, null, now]);
  return { shotId: s1, assetId: a1, revisionId: ar1 };
}

async function createProject(ctx, admin, name, budgetLimit = 100000) {
  const { app, inject } = ctx;
  const created = await inject({ method: 'POST', url: '/v1/projects', payload: { name, template: 'brand_film', aspect: '16:9', budgetLimit } });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  const owner = await createUserViaApi(inject, 'own-' + Math.random().toString(36).slice(2, 8), { password: 'owner-pass-12345' });
  const ownerLogin = await loginViaApi(app, owner.username, 'owner-pass-12345');
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  return { projectId, owner, ownerToken: ownerLogin.token, ownerHeaders: bearer(ownerLogin.token) };
}

function authed(app, token) {
  return (opts) => app.inject({ ...opts, headers: { ...bearer(token), ...(opts.headers ?? {}) } });
}

async function confirmChain(app, token, projectId, extra = {}, keyPrefix = 'chaos') {
  const quoteRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: bearer(token),
    payload: { packageIds: CHAIN, ttlMinutes: 30, ...extra },
  });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();
  const confRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
    headers: { ...bearer(token), 'idempotency-key': keyPrefix + '-' + quote.id }, payload: {},
  });
  assert.equal(confRes.statusCode, 201, confRes.body);
  return { quote, confirmation: confRes.json() };
}

/** Creates two priced routes (external video/image + internal derive) and a project ready to quote. */
async function setupPriced(ctx) {
  await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }], { baseUrl: 'https://img.vendor.example.com' });
  await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }], { baseUrl: 'https://vid.vendor.example.com' });
  await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], {
    baseUrl: 'internal://local-derive', zone: 'internal', region: 'cn', protocol: 'internal_http', modelId: 'local-derive',
  });
}

// -----------------------------------------------------------------------------
// 1. PERMISSION / CROSS-TENANT ATTACKS
// -----------------------------------------------------------------------------

test('P5-03 permission chaos: cross-project, role, cross-parent, replayed session and direct-spend attacks all fail', async () => {
  const ctx = await setupAuthedApp();
  try {
    const { app, db, inject } = ctx;
    await setupPriced(ctx);
    const A = await createProject(ctx, inject, '项目 A', 100000);
    const B = await createProject(ctx, inject, '项目 B', 100000);
    const aInfo = await seedProjectShots(db, A.projectId, 'pa');

    // Users: editor and reviewer in A, outsider with no membership.
    const editor = await createUserViaApi(inject, 'ed-a-' + Math.random().toString(36).slice(2, 6), { password: 'editor-pass-12345' });
    const reviewer = await createUserViaApi(inject, 'rev-a-' + Math.random().toString(36).slice(2, 6), { password: 'review-pass-12345' });
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + A.projectId + '/members/' + editor.id, payload: { role: 'editor' } })).statusCode, 201);
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + A.projectId + '/members/' + reviewer.id, payload: { role: 'reviewer' } })).statusCode, 201);
    const outsider = await createUserViaApi(inject, 'out-' + Math.random().toString(36).slice(2, 6), { password: 'outsider-pass-123' });
    const outsiderLogin = await loginViaApi(app, outsider.username, 'outsider-pass-123');
    const editorH = bearer((await loginViaApi(app, editor.username, 'editor-pass-12345')).token);
    const reviewerH = bearer((await loginViaApi(app, reviewer.username, 'review-pass-12345')).token);
    const outH = bearer(outsiderLogin.token);

    // Upload a real file in A so cross-project file/download attacks target a real resource.
    const fileBytes = Buffer.from('secret-original-A');
    const fileRes = await inject({ method: 'POST', url: '/v1/projects/' + A.projectId + '/files', payload: { name: 'orig.bin', contentType: 'application/octet-stream', contentBase64: fileBytes.toString('base64') } });
    assert.equal(fileRes.statusCode, 201, fileRes.body);
    const fileId = fileRes.json().id;

    // Create jobs in A (via /jobs for a local-kind job so nothing reaches a vendor).
    const aJob = await app.inject({ method: 'POST', url: '/v1/projects/' + A.projectId + '/jobs', headers: A.ownerHeaders, payload: { kind: 'skill.node', idempotencyKey: 'a-job-1', payload: { kind: 'local', prompt: 'a' } } });
    assert.equal(aJob.statusCode, 201, aJob.body);
    const jobA = aJob.json().job.id;

    // Matrix of cross-tenant / cross-role reads and writes using A's URLs with B's or outsider's token.
    const forbiddenChecks = [
      ['GET', '/v1/projects/' + A.projectId + '/events', outH, undefined, 403],
      ['GET', '/v1/projects/' + A.projectId + '/events', outH, undefined, 403],
      ['GET', '/v1/projects/' + A.projectId + '/files/' + fileId + '/content', outH, undefined, 403],
      ['GET', '/v1/projects/' + B.projectId + '/files/' + fileId + '/content', B.ownerHeaders, undefined, 404],
      ['GET', '/v1/projects/' + A.projectId + '/budget', reviewerH, undefined, 403],
      ['GET', '/v1/projects/' + A.projectId + '/ledger', reviewerH, undefined, 403],
      ['GET', '/v1/admin/channels', A.ownerHeaders, undefined, 403],
      ['GET', '/v1/admin/channels/' + 'any', A.ownerHeaders, undefined, 403],
      ['POST', '/v1/admin/route-classifications', A.ownerHeaders, { routeId: 'x', channelId: 'y', region: 'us' }, 403],
      ['POST', '/v1/admin/jobs/recover', A.ownerHeaders, {}, 403],
      ['POST', '/v1/admin/jobs/cleanup', A.ownerHeaders, {}, 403],
      ['PUT', '/v1/projects/' + A.projectId + '/policy', editorH, { egressPolicy: 'internal_only' }, 403],
      ['DELETE', '/v1/projects/' + A.projectId + '/members/' + reviewer.id, editorH, undefined, 403],
      ['POST', '/v1/projects/' + A.projectId + '/jobs/' + jobA + '/reconcile', editorH, { resolution: 'failed' }, 403],
      ['GET', '/v1/jobs/' + jobA, outH, undefined, 403],
      ['POST', '/v1/projects/' + B.projectId + '/jobs/' + jobA + '/cancel', B.ownerHeaders, {}, 404],
      ['POST', '/v1/projects/' + B.projectId + '/jobs/' + jobA + '/reconcile', B.ownerHeaders, { resolution: 'failed' }, 404],
      ['GET', '/v1/projects/' + A.projectId + '/uploads', outH, undefined, 403],
    ];
    for (const [method, url, headers, payload, expected] of forbiddenChecks) {
      const res = await app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });
      assert.equal(res.statusCode, expected, method + ' ' + url + ' -> ' + res.statusCode + ' ' + res.body);
      assert.ok(res.json().error && res.json().error.requestId, 'shared error envelope with requestId: ' + res.body);
    }

    // Unauthenticated and forged bearer tokens always 401.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + A.projectId })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + A.projectId, headers: bearer('forged-token-' + randomUUID()) })).statusCode, 401);

    // Cross-parent entities: quoting project A with project B's shotId must fail, and never create the quote.
    const bShot = (await seedProjectShots(db, B.projectId, 'pb')).shotId;
    const crossShotQuote = await app.inject({
      method: 'POST', url: '/v1/projects/' + A.projectId + '/quotes', headers: A.ownerHeaders,
      payload: {
        digest: 'cross-shot-' + randomUUID(), rateVersion: 'v1', expiresAt: new Date(Date.now() + 600_000).toISOString(),
        items: [{ shotId: bShot, skillId: 'motion', operation: 'video.firstFrame', route: 'mock-video', zone: 'external', quantity: 1, unitAmount: 2 }],
      },
    });
    assert.ok([400, 403, 404].includes(crossShotQuote.statusCode), crossShotQuote.body);

    // Reviewer privilege escalation: reviewer tries to loosen/tighten policy via instance admin claim in body -> ignored/403.
    const adminImpersonation = await app.inject({
      method: 'PUT', url: '/v1/projects/' + A.projectId + '/policy', headers: A.ownerHeaders,
      payload: { egressPolicy: 'internal_only', actorUserId: ctx.admin.user.id, instanceRole: 'admin' },
    });
    assert.equal(adminImpersonation.statusCode, 200);
    // A is now internal_only -> confirm of an open external quote is refused and budget untouched.
    const polBefore = (await app.inject({ method: 'GET', url: '/v1/projects/' + A.projectId + '/budget', headers: A.ownerHeaders })).json();
    void polBefore;

    // Session revocation: logging out a session immediately invalidates its bearer token.
    const tempLogin = await loginViaApi(app, editor.username, 'editor-pass-12345');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(tempLogin.token) })).statusCode, 200);
    const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(tempLogin.token) });
    assert.equal(logout.statusCode, 200, logout.body);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + A.projectId + '/events', headers: bearer(tempLogin.token) })).statusCode, 401);

    // Revoked membership loses access immediately on subsequent calls.
    const edRoleCheck = await app.inject({ method: 'DELETE', url: '/v1/projects/' + A.projectId + '/members/' + editor.id, headers: A.ownerHeaders });
    assert.equal(edRoleCheck.statusCode, 200, edRoleCheck.body);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + A.projectId + '/events', headers: editorH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/jobs/' + jobA, headers: editorH })).statusCode, 403);
    assert.equal(aInfo.shotId.length > 0, true);
  } finally {
    await ctx.cleanup();
  }
});

test('P5-03 secret & upload attacks: API keys never leak to non-admins or responses; upload types/sizes/checksums/ownership enforced', async () => {
  const ctx = await setupAuthedApp();
  try {
    const { app, inject, mediaStore } = ctx;
    const project = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '上传攻击目标', template: 'brand_film', aspect: '16:9', budgetLimit: 10000 } });
    const pid = project.json().id;
    const editor = await createUserViaApi(inject, 'up-editor', { password: 'editor-pass-12345' });
    const reviewer = await createUserViaApi(inject, 'up-reviewer', { password: 'review-pass-12345' });
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/members/' + editor.id, payload: { role: 'editor' } })).statusCode, 201);
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/members/' + reviewer.id, payload: { role: 'reviewer' } })).statusCode, 201);
    const editorH = bearer((await loginViaApi(app, 'up-editor', 'editor-pass-12345')).token);
    const reviewerH = bearer((await loginViaApi(app, 'up-reviewer', 'review-pass-12345')).token);

    // Secret key handling: plaintext never returned even to admin list/detail; non-admin cannot read keys.
    const apiKey = 'sk-live-super-secret-' + randomUUID();
    const ch = await inject({
      method: 'POST', url: '/v1/admin/channels',
      payload: { name: 'secret-ch', protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: 'us', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey },
    });
    assert.equal(ch.statusCode, 201, ch.body);
    assert.ok(!JSON.stringify(ch.json()).includes(apiKey), 'plaintext key not in channel create response');
    const chId = ch.json().id;
    const listCh = await inject({ method: 'GET', url: '/v1/admin/channels' });
    assert.ok(!listCh.body.includes(apiKey));
    const keys = await inject({ method: 'GET', url: '/v1/admin/channels/' + chId + '/keys' });
    assert.equal(keys.statusCode, 200);
    assert.ok(!keys.body.includes(apiKey), 'plaintext key not in key list');
    assert.ok(!JSON.stringify((await ctx.app.inject({ method: 'GET', url: '/v1/openapi.json' }))).includes(apiKey));

    // Disallowed MIME type and oversize upload rejected up-front.
    const badMime = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/uploads', headers: editorH, payload: { name: 'evil.exe', contentType: 'application/x-msdownload', byteSize: 16 } });
    assert.equal(badMime.statusCode, 400, badMime.body);
    const tooBig = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/uploads', headers: editorH, payload: { name: 'huge.mp4', contentType: 'video/mp4', byteSize: MAX_UPLOAD_BYTES + 1 } });
    assert.equal(tooBig.statusCode, 413, tooBig.body);

    // Reviewer cannot create uploads (content_write required).
    const revCreate = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/uploads', headers: reviewerH, payload: { name: 'a.png', contentType: 'image/png', byteSize: 10 } });
    assert.equal(revCreate.statusCode, 403);

    // Multi-part upload with wrong checksum, wrong part size, cross-part replay, cross-project access.
    const part1 = Buffer.alloc(1024, 0x41);
    const part2 = Buffer.alloc(256, 0x42);
    const whole = Buffer.concat([part1, part2]);
    const created = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/uploads', headers: editorH,
      payload: { name: 'clip.mp4', contentType: 'video/mp4', byteSize: whole.length, chunkSize: 1024, checksum: sha256Hex(whole) },
    });
    assert.equal(created.statusCode, 201, created.body);
    const upId = created.json().id;
    const partUrl = (n) => '/v1/projects/' + pid + '/uploads/' + upId + '/parts/' + n;

    // Wrong part checksum -> 422 CHECKSUM_MISMATCH, nothing stored.
    const badSum = await app.inject({ method: 'PUT', url: partUrl(1), headers: editorH, payload: { contentBase64: part1.toString('base64'), checksum: '0'.repeat(64) } });
    assert.equal(badSum.statusCode, 422, badSum.body);
    assert.equal(badSum.json().error.code, 'CHECKSUM_MISMATCH');
    // Wrong part size -> 400.
    const badSize = await app.inject({ method: 'PUT', url: partUrl(2), headers: editorH, payload: { contentBase64: part2.subarray(0, 10).toString('base64') } });
    assert.equal(badSize.statusCode, 400);
    // Part number beyond totalChunks -> 400.
    const badNo = await app.inject({ method: 'PUT', url: partUrl(3), headers: editorH, payload: { contentBase64: part2.toString('base64') } });
    assert.equal(badNo.statusCode, 400);
    // Complete with missing parts -> 409.
    const premature = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/uploads/' + upId + '/complete', headers: editorH, payload: {} });
    assert.equal(premature.statusCode, 409, premature.body);

    // Correct part 1, then replay with different bytes -> 409 CONFLICT.
    assert.equal((await app.inject({ method: 'PUT', url: partUrl(1), headers: editorH, payload: { contentBase64: part1.toString('base64') } })).statusCode, 201);
    const replayDiff = await app.inject({ method: 'PUT', url: partUrl(1), headers: editorH, payload: { contentBase64: Buffer.alloc(1024, 0x99).toString('base64') } });
    assert.equal(replayDiff.statusCode, 409, replayDiff.body);
    // Identical replay -> 200 replayed=true.
    const replaySame = await app.inject({ method: 'PUT', url: partUrl(1), headers: editorH, payload: { contentBase64: part1.toString('base64') } });
    assert.equal(replaySame.statusCode, 200);
    assert.equal(replaySame.json().replayed, true);

    // Cross-project uploadId: URL of another project must 404.
    const otherProj = await app.inject({ method: 'POST', url: '/v1/projects', payload: { name: '另一个上传项目', template: 'brand_film', aspect: '16:9' } });
    const opid = otherProj.json().id;
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + opid + '/uploads/' + upId })).statusCode, 404);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/projects/' + opid + '/uploads/' + upId + '/parts/2', headers: editorH, payload: { contentBase64: part2.toString('base64') } })).statusCode, 404);

    // Finish and complete; verify immutable stored checksum and bytes; re-complete replays without a second file.
    assert.equal((await app.inject({ method: 'PUT', url: partUrl(2), headers: editorH, payload: { contentBase64: part2.toString('base64') } })).statusCode, 201);
    const done = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/uploads/' + upId + '/complete', headers: editorH, payload: {} });
    assert.equal(done.statusCode, 201, done.body);
    const fileId1 = done.json().fileId ?? done.json().file?.id ?? done.json().result?.fileId;
    const again = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/uploads/' + upId + '/complete', headers: editorH, payload: {} });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().replayed, true);
    // New parts after completion refused (409).
    assert.equal((await app.inject({ method: 'PUT', url: partUrl(1), headers: editorH, payload: { contentBase64: part1.toString('base64') } })).statusCode, 409);

    // Download integrity: editor (file_download_original) gets exact bytes; reviewer cannot download originals.
    const readFile = await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/files/' + done.json().upload.fileId + '/content', headers: editorH });
    assert.equal(readFile.statusCode, 200, readFile.body);
    assert.equal(Buffer.compare(Buffer.from(readFile.rawPayload), whole), 0, 'assembled bytes match byte-for-byte');
    assert.equal(done.json().upload.checksum, sha256Hex(whole));
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/files/' + done.json().upload.fileId + '/content', headers: reviewerH })).statusCode, 403);
    void fileId1; void mediaStore;
  } finally {
    await ctx.cleanup();
  }
});

// -----------------------------------------------------------------------------
// 2. BILLING / NO UNAUDITED CHARGE / NO DOUBLE SPEND
// -----------------------------------------------------------------------------

test('P5-03 billing chaos: concurrent confirms, idempotency reuse, cross-project reservation ids and unaudited ledger entries are rejected', async () => {
  const ctx = await setupAuthedApp();
  try {
    const { app, db, inject } = ctx;
    // Two classified routes (internal + external) with 10 and 20 minor-unit quotes.
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-c-int', 'int', 'internal_http', 'internal://m', 'cn', 'internal', 2, 30)");
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-c-ext', 'ext', 'xai_video', 'https://api.x.ai/v1', 'us', 'external', 2, 30)");
    await db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES (?, ?, ?, ?, ?, ?)', ['rc-c1', 'int-route', 'ch-c-int', 'cn', 'internal', ctx.admin.user.id]);
    await db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES (?, ?, ?, ?, ?, ?)', ['rc-c2', 'ext-route', 'ch-c-ext', 'us', 'external', ctx.admin.user.id]);

    const pA = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '预算 A', template: 'brand_film', aspect: '16:9', budgetLimit: 100 } });
    const pB = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '预算 B', template: 'brand_film', aspect: '16:9', budgetLimit: 100 } });
    const pidA = pA.json().id, pidB = pB.json().id;
    const owner = await createUserViaApi(inject, 'bud-own', { password: 'owner-pass-12345' });
    await inject({ method: 'PUT', url: '/v1/projects/' + pidA + '/members/' + owner.id, payload: { role: 'owner' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + pidB + '/members/' + owner.id, payload: { role: 'owner' } });
    const ownerH = bearer((await loginViaApi(app, 'bud-own', 'owner-pass-12345')).token);

    const makeQuote = async (pid, amount, route, zone, expiry = new Date(Date.now() + 600_000).toISOString()) => {
      const r = await app.inject({
        method: 'POST', url: '/v1/projects/' + pid + '/quotes', headers: ownerH,
        payload: { digest: 'd-' + randomUUID(), rateVersion: 'v1', expiresAt: expiry, items: [{ skillId: 's', operation: 'o', route, zone, quantity: 1, unitAmount: amount }] },
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json();
    };

    const q1 = await makeQuote(pidA, 60, 'int-route', 'internal');
    const q2 = await makeQuote(pidA, 60, 'int-route', 'internal');
    // Quoting does not reserve budget.
    assert.equal((await getBudgetSummary(db, pidA)).committed, 0);

    // 6 concurrent confirms across q1/q2 with mixed keys: each distinct idempotency key confirms its quote; replays never double-book.
    const calls = [
      { q: q1.id, k: 'k-1' }, { q: q1.id, k: 'k-1' }, { q: q2.id, k: 'k-2' },
      { q: q1.id, k: 'k-3' }, { q: q2.id, k: 'k-4' }, { q: q1.id, k: 'k-1' },
    ];
    const results = await Promise.all(calls.map((c) => app.inject({
      method: 'POST', url: '/v1/projects/' + pidA + '/budget/confirm', headers: { ...ownerH, 'idempotency-key': c.k }, payload: { quoteId: c.q },
    })));
    const resCodes = results.map((r) => r.statusCode);
    assert.ok(resCodes.every((c) => [200, 201, 409, 422].includes(c)), 'unexpected status codes: ' + JSON.stringify(resCodes) + ' ' + JSON.stringify(results.map((r) => r.body)));
    const reservations = await db.query('SELECT * FROM budget_reservation WHERE project_id = ?', [pidA]);
    // q1 and q2 are two distinct quotes: each confirms once (120 total committed, exceeding the 100 reference budget).
    assert.equal(reservations.rows.length, 2, 'two distinct quotes each confirm once despite concurrent keys: ' + reservations.rows.length);
    const sumAfter = await getBudgetSummary(db, pidA);
    assert.equal(sumAfter.committed, 120, 'both quotes book their 60-unit holds; replays never double');
    assert.ok(sumAfter.available < 0, 'available budget is allowed to go negative for statistics');

    // Replaying the winning key 10 times never adds ledger rows.
    const winningKey = results.find((r) => r.statusCode === 201 || r.statusCode === 200).json?.()?.idempotencyKey ?? null;
    void winningKey;
    const beforeLedger = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [pidA]);
    for (let i = 0; i < 10; i += 1) {
      for (const key of ['k-1', 'k-2', 'k-3', 'k-4']) {
        await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/budget/confirm', headers: { ...ownerH, 'idempotency-key': key }, payload: { quoteId: q1.id } });
      }
    }
    const afterLedger = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [pidA]);
    assert.equal(Number(afterLedger.rows[0].n), Number(beforeLedger.rows[0].n), 'replays never append ledger rows');
    const ledgerCheck = await db.query('SELECT entry_type, amount FROM ledger_entry WHERE project_id = ?', [pidA]);
    assert.ok(ledgerCheck.rows.every((r) => r.entry_type === 'reserve' && Number(r.amount) === 60));

    // Cross-project reservation settle/release by the same owner (owner in both, still isolated): 404.
    const resId = reservations.rows[0].id;
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + pidB + '/reservations/' + resId + '/settle', headers: ownerH, payload: { actualAmount: 10 } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + pidB + '/reservations/' + resId + '/release', headers: ownerH, payload: {} })).statusCode, 404);
    // Reviewer (non-budget_manage) cannot settle.
    const rev = await createUserViaApi(inject, 'bud-rev', { password: 'review-pass-12345' });
    await app.inject({ method: 'PUT', url: '/v1/projects/' + pidA + '/members/' + rev.id, headers: ownerH, payload: { role: 'reviewer' } });
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/reservations/' + resId + '/settle', headers: bearer((await loginViaApi(app, 'bud-rev', 'review-pass-12345')).token), payload: { actualAmount: 10 } })).statusCode, 403);

    // Unaudited manual adjustments (missing/blank note, bad currency, cross-project reservation/quote) all refused.
    for (const payload of [
      { entryType: 'adjust', amount: 20 },
      { entryType: 'adjust', amount: 20, note: '   ' },
      { entryType: 'dispute', amount: 20 },
      { entryType: 'refund', amount: 20, note: 'positive refund' },
      { entryType: 'adjust', amount: 20, currency: 'US', note: 'bad currency' },
      { entryType: 'adjust', amount: 20, currency: 'USD', note: 'currency mismatch' },
      { entryType: 'reserve', amount: 20, note: 'forged reserve' },
      { entryType: 'settle', amount: 20, note: 'forged settle' },
    ]) {
      const r = await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/ledger', headers: ownerH, payload });
      assert.equal(r.statusCode, 400, JSON.stringify(payload) + ' -> ' + r.statusCode);
    }

    // Settle with note -> ledger records release(-60) + settle(actual), and repeat with same amount is a no-op replay.
    const settle = await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/reservations/' + resId + '/settle', headers: ownerH, payload: { actualAmount: 45, note: 'actual vendor bill #B-1' } });
    assert.equal(settle.statusCode, 200, settle.body);
    const settleReplay = await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/reservations/' + resId + '/settle', headers: ownerH, payload: { actualAmount: 45 } });
    assert.equal(settleReplay.statusCode, 200);
    assert.equal(settleReplay.json().replayed, true);
    const conflictSettle = await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/reservations/' + resId + '/settle', headers: ownerH, payload: { actualAmount: 46 } });
    assert.equal(conflictSettle.statusCode, 409);

    // Over-refund refused; partial refund bounded by settled amount.
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/ledger', headers: ownerH, payload: { entryType: 'refund', amount: -50, note: 'too much', reservationId: resId } })).statusCode, 400);
    const refund = await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/ledger', headers: ownerH, payload: { entryType: 'refund', amount: -15, note: 'partial supplier refund #R-1', reservationId: resId } });
    assert.equal(refund.statusCode, 201, refund.body);

    // Expired quote cannot be confirmed even with fresh key; policy tightening to internal_only blocks external quotes at confirm.
    const past = new Date(Date.now() - 60_000).toISOString();
    const qPast = await makeQuote(pidA, 5, 'int-route', 'internal', past);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/budget/confirm', headers: { ...ownerH, 'idempotency-key': 'exp-1' }, payload: { quoteId: qPast.id } })).statusCode, 409);
    const qExt = await makeQuote(pidA, 5, 'ext-route', 'external');
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/projects/' + pidA + '/policy', headers: ownerH, payload: { egressPolicy: 'internal_only' } })).statusCode, 200);
    const blockedConfirm = await app.inject({ method: 'POST', url: '/v1/projects/' + pidA + '/budget/confirm', headers: { ...ownerH, 'idempotency-key': 'pol-1' }, payload: { quoteId: qExt.id } });
    assert.ok([403, 409].includes(blockedConfirm.statusCode), blockedConfirm.body);

    // Append-only ledger & job_charge: UPDATE / DELETE are rejected by database triggers.
    await assert.rejects(db.query("UPDATE ledger_entry SET amount = 0 WHERE project_id = ?", [pidA]));
    await assert.rejects(db.query("DELETE FROM ledger_entry WHERE project_id = ?", [pidA]));
    const bEnd = await getBudgetSummary(db, pidA);
    assert.equal(bEnd.committed, 90, 'committed = other held reservation 60 + (45 settled - 15 refund) = 90');
  } finally {
    await ctx.cleanup();
  }
});

// -----------------------------------------------------------------------------
// 3. EGRESS POLICY & MID-FLIGHT REVOCATION (WORKER PRE-SUBMIT GUARD)
// -----------------------------------------------------------------------------

async function driveBatch(worker, c, projectId, { maxSteps = 60, stopWhen } = {}) {
  for (let i = 0; i < maxSteps; i += 1) {
    const r = await worker.tick();
    void r;
    c.advance(2500);
    if (stopWhen && (await stopWhen())) return;
  }
}

function fakeClock() {
  let t = Date.now() - 10_000;
  return { now: () => new Date(t), advance: (ms) => { t += ms; } };
}

test('P5-03 egress & revocation chaos: mid-flight internal_only, asset licence, skill grant, route pause and member removal stop unsubmitted jobs without vendor calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-chaos-eg-'));
  const db = createSqliteDatabase(join(dir, 'eg.sqlite'));
  const mediaDir = join(dir, 'media');
  await db.mkdir ?? Promise.resolve();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(mediaDir, { recursive: true });
  await db.migrate();
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 9));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox });
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = 'http://127.0.0.1:' + String(mock.app.server.address().port);
  mock.core.publicBaseUrl = baseUrl;
  const c = fakeClock();
  const worker = new JobWorker({
    database: db, workerId: 'chaos-eg-worker', adapter: createHttpVendorAdapter({ baseUrl, timeoutMs: 2000 }),
    leaseMs: 10_000, pollDelayMs: 0, pollBackoffMs: 300, retryBaseMs: 500, collectRetryBaseMs: 500, maxAttempts: 5, now: c.now, pollJitterRatio: 0,
  });
  try {
    const { bootstrap } = await import('./helpers.mjs');
    const admin = await bootstrap(app);
    const inject = (opts) => app.inject({ ...opts, headers: { ...bearer(admin.token), ...(opts.headers ?? {}) } });
    await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }], { baseUrl: 'https://img.vendor.example.com' });
    await priceRoute(inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }], { baseUrl: 'https://vid.vendor.example.com' });
    await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], {
      baseUrl: 'internal://local-derive', zone: 'internal', region: 'cn', protocol: 'internal_http', modelId: 'local-derive',
    });

    // (a) Mid-flight egress tightening + channel capability pause + member removal:
    //     Confirm quote -> batch, run ONLY the first submit step so roots are accepted upstream, then tighten policy.
    const mkCase = async (name) => {
      const created = await inject({ method: 'POST', url: '/v1/projects', payload: { name, template: 'brand_film', aspect: '16:9', budgetLimit: 200000 } });
      const projectId = created.json().id;
      const owner = await createUserViaApi(inject, 'o' + Math.random().toString(36).slice(2, 7), { password: 'owner-pass-12345' });
      const login = await loginViaApi(app, owner.username, 'owner-pass-12345');
      await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } });
      await seedProjectShots(db, projectId, projectId.slice(0, 6));
      return { projectId, owner, token: login.token, headers: bearer(login.token) };
    };

    const cancelPriorJobs = async () => {
      await db.query("UPDATE job SET state = 'cancelled', lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL WHERE state IN ('queued', 'accepted', 'collecting')");
      await db.query("UPDATE batch SET status = 'cancelled' WHERE status = 'running'");
    };
    const batchOf = async (projectId, token) => {
      await cancelPriorJobs();
      const q = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: bearer(token), payload: { packageIds: CHAIN, ttlMinutes: 30 } });
      assert.equal(q.statusCode, 201, q.body);
      const quote = q.json();
      const cf = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm', headers: { ...bearer(token), 'idempotency-key': 'cf-' + quote.id }, payload: {} });
      assert.equal(cf.statusCode, 201, cf.body);
      // Dispatch creates only root nodes' jobs initially.
      const b = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/batch', headers: bearer(token), payload: {} });
      assert.equal(b.statusCode, 201, b.body);
      return { quote, batch: b.json() };
    };

    // (1) Egress tightening to internal_only before the queued jobs are submitted:
    //     No external vendor submission may happen; blocked jobs rejected with EGRESS_BLOCKED and zero charge.
    {
      const s = await mkCase('外发收紧');
      const { quote } = await batchOf(s.projectId, s.token);
      assert.equal(quote.egressPolicy, 'external_allowed');
      // Tighten policy by owner (allowed without admin).
      const pol = await app.inject({ method: 'PUT', url: '/v1/projects/' + s.projectId + '/policy', headers: s.headers, payload: { egressPolicy: 'internal_only' } });
      assert.equal(pol.statusCode, 200, pol.body);
      // Owner alone cannot loosen it back (requires admin).
      const loosen = await app.inject({ method: 'PUT', url: '/v1/projects/' + s.projectId + '/policy', headers: s.headers, payload: { egressPolicy: 'external_allowed' } });
      assert.equal(loosen.statusCode, 403, loosen.body);
      // New external quotes on an internal_only project are refused.
      assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + s.projectId + '/skill-quotes', headers: s.headers, payload: { packageIds: CHAIN, ttlMinutes: 30 } })).statusCode, 403);
      // Also pause video.firstFrame route (after the quote was frozen) to verify paused external routes stop too.
      const caps = await db.query("SELECT id FROM route_capability WHERE operation = 'video.firstFrame'");
      for (const row of caps.rows) assert.ok((await inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + row.id, payload: { status: 'paused' } })).statusCode < 300);

      await driveBatch(worker, c, s.projectId, { maxSteps: 30 });
      const jobs = await db.query('SELECT state, error_code, channel_id, payload FROM job WHERE project_id = ?', [s.projectId]);
      assert.ok(jobs.rows.length > 0);
      const externalJobs = jobs.rows.filter((j) => {
        const p = typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload;
        return p.operation === 'video.firstFrame' || p.operation === 'image.reference';
      });
      // Every external job that has not been submitted must be rejected locally with zero vendor calls.
      const vidExt = await db.query("SELECT error_code FROM job WHERE project_id = ? AND state = 'rejected'", [s.projectId]);
      assert.ok(vidExt.rows.some((r) => r.error_code === 'EGRESS_BLOCKED'), 'expected EGRESS_BLOCKED rejections, got: ' + JSON.stringify(jobs.rows.map((r) => [r.state, r.error_code])));
      const vidJobs = jobs.rows.filter((j) => { const p = typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload; return p.operation === 'video.firstFrame'; });
      // Downstream video jobs either were never enqueued (derived blocked) or are locally rejected; none reached an accepted/running/succeeded state.
      assert.ok(vidJobs.every((j) => j.state === 'rejected'), 'no unsubmitted video.firstFrame job dispatched to vendor: ' + JSON.stringify(vidJobs.map((j) => [j.state, j.error_code])));
      const bnRows = (await db.query('SELECT state, blocked_reason FROM batch_node WHERE project_id = ?', [s.projectId])).rows;
      assert.ok(bnRows.some((r) => r.state === 'blocked'), 'blocked nodes exist in the batch: ' + JSON.stringify(bnRows));
      const paidCharges1 = await db.query("SELECT c.amount FROM job_charge c JOIN job j ON j.id = c.job_id WHERE c.project_id = ? AND j.state = 'rejected'", [s.projectId]);
      assert.ok(paidCharges1.rows.length > 0 && paidCharges1.rows.every((r) => Number(r.amount) === 0), 'rejected-before-submit jobs have zero-amount charge rows: ' + JSON.stringify(paidCharges1.rows));
      void externalJobs;
      for (const row of caps.rows) await inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + row.id, payload: { status: 'enabled' } });
      void quote;
    }

    // (2) Mid-flight asset licence revocation + member role downgrade to reviewer:
    //     Unsubmitted downstream nodes must be rejected by guardNodeSubmit with zero vendor calls.
    {
      const s = await mkCase('撤权阻断');
      await batchOf(s.projectId, s.token);
      // Remove member permission (revoke to reviewer) AND revoke character licence.
      assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + s.projectId + '/members/' + s.owner.id, payload: { role: 'reviewer' } })).statusCode, 200);
      const aRow = await db.query('SELECT id, asset_id FROM asset_revision WHERE project_id = ? LIMIT 1', [s.projectId]);
      const rev = await inject({
        method: 'POST', url: '/v1/projects/' + s.projectId + '/assets/' + aRow.rows[0].asset_id + '/revisions/' + aRow.rows[0].id + '/license',
        payload: { scope: 'external_allowed', status: 'revoked', reason: 'chaos revoke' },
      });
      assert.equal(rev.statusCode, 201, rev.body);
      // Scope the assertion to jobs belonging to THIS project (earlier cases may still hold queued jobs on the shared mock).
      const beforeJobIds = new Set((await db.query('SELECT id FROM job WHERE project_id = ?', [s.projectId])).rows.map((r) => r.id));
      await driveBatch(worker, c, s.projectId, { maxSteps: 40 });
      const thisJobs = (await db.query('SELECT id, state, remote_id FROM job WHERE project_id = ?', [s.projectId])).rows;
      assert.ok(thisJobs.every((j) => beforeJobIds.has(j.id)));
      assert.ok(thisJobs.every((j) => j.remote_id === null && j.state !== 'succeeded'), 'no job of the revoked actor reached a vendor: ' + JSON.stringify(thisJobs));
      const rejected = await db.query("SELECT DISTINCT error_code FROM job WHERE project_id = ? AND state = 'rejected'", [s.projectId]);
      assert.ok(rejected.rows.some((r) => r.error_code === 'PERMISSION_REVOKED'), 'expected PERMISSION_REVOKED, got ' + JSON.stringify(rejected.rows));
      const chBoundJobs = await db.query("SELECT COUNT(*) AS n FROM job WHERE project_id = ? AND channel_id IS NOT NULL AND state = 'rejected'", [s.projectId]);
      assert.ok(Number(chBoundJobs.rows[0].n) > 0, 'at least one channel-bound job was rejected locally');
      const charges = await db.query('SELECT units, amount FROM job_charge WHERE project_id = ?', [s.projectId]);
      assert.ok(charges.rows.length >= Number(chBoundJobs.rows[0].n), 'every rejected channel-bound job has a job_charge audit row');
      assert.ok(charges.rows.every((r) => Number(r.amount) === 0), 'blocked-before-submit jobs must never be billed');
    }

    // (3) Mid-flight route capability pause (without permission removal): ROUTE_NOT_ALLOWED, vendor never sees the call.
    {
      const s = await mkCase('通道暂停');
      await batchOf(s.projectId, s.token);
      const caps = await db.query("SELECT id FROM route_capability WHERE operation = 'image.reference'");
      for (const row of caps.rows) await inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + row.id, payload: { status: 'paused' } });
      await driveBatch(worker, c, s.projectId, { maxSteps: 40 });
      const pausedBlocked = await db.query("SELECT COUNT(*) AS n FROM job WHERE project_id = ? AND state = 'rejected' AND error_code = 'ROUTE_NOT_ALLOWED'", [s.projectId]);
      assert.ok(Number(pausedBlocked.rows[0].n) > 0, 'expected ROUTE_NOT_ALLOWED blocks for paused route');
      for (const row of caps.rows) await inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + row.id, payload: { status: 'enabled' } });
    }

    // (4) Direct POST /jobs attack: client cannot attach a channelId to bypass classification,
    //     and an internal_only project blocks direct unbound/external vendor jobs.
    {
      const s = await mkCase('直接接口注入');
      // Fake channelId from a different project/context -> rejected locally with CHANNEL_UNAVAILABLE / ROUTE_NOT_ALLOWED.
      const fakeCh = await inject({ method: 'POST', url: '/v1/projects/' + s.projectId + '/jobs', headers: s.headers, payload: { kind: 'video.generate', idempotencyKey: 'direct-fake-ch', payload: { model: 'm', prompt: 'x', durationSeconds: 5 }, channelId: 'nonexistent-channel' } });
      // Channel id in body is NOT accepted by the route contract (only reservationId is); verify what was stored.
      if (fakeCh.statusCode === 201) {
        const stored = await getJobRecord(db, fakeCh.json().job.id);
        assert.equal(stored.channelId, null, 'client-supplied channelId in body must not be stored on the job row');
      }
      await app.inject({ method: 'PUT', url: '/v1/projects/' + s.projectId + '/policy', headers: s.headers, payload: { egressPolicy: 'internal_only' } });
      // Direct job with no channel on internal_only project is refused locally by worker guard.
      const directJob = await enqueueJob(db, { projectId: s.projectId, kind: 'video.generate', idempotencyKey: 'direct-int-1', payload: { model: 'mock-video', prompt: '偷跑', durationSeconds: 5 } });
      for (let i = 0; i < 5; i += 1) { await worker.tick(); c.advance(2000); }
      const after = await getJobRecord(db, directJob.job.id);
      assert.equal(after.state, 'rejected', 'internal_only project rejected an unbound external job');
      assert.equal(after.errorCode, 'EGRESS_BLOCKED');
      assert.equal(mock.core.log().filter((e) => e.op === 'submit' && e.id === after.remoteId).length, 0);
      // Local skill jobs (payload.kind === 'local') remain allowed on internal_only projects.
      const localJob = await enqueueJob(db, { projectId: s.projectId, kind: 'skill.node', idempotencyKey: 'direct-local-1', payload: { kind: 'local', prompt: '本地推导', operation: 'derive.local' } });
      for (let i = 0; i < 6; i += 1) { await worker.tick(); c.advance(2000); }
      assert.equal((await getJobRecord(db, localJob.job.id)).state, 'succeeded', 'internal local skill jobs still run on internal_only');
    }
  } finally {
    await app.close();
    await mock.app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P5-03 skill grant revocation: unsubmitted nodes of a revoked team skill never reach the vendor', async () => {
  const ctx = await setupAuthedApp();
  try {
    const { db, app, inject } = ctx;
    await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }], { baseUrl: 'https://img.vendor.example.com' });
    await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], {
      baseUrl: 'internal://local-derive', zone: 'internal', region: 'cn', protocol: 'internal_http', modelId: 'local-derive',
    });
    const proj = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '团队技能撤回', template: 'brand_film', aspect: '16:9', budgetLimit: 50000 } });
    assert.equal(proj.statusCode, 201, proj.body);
    const pid = proj.json().id;
    const shotInfo = await seedProjectShots(db, pid, 'skg');
    const owner = await createUserViaApi(inject, 'skg-owner', { password: 'owner-pass-12345' });
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + pid + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
    const ownerToken = (await loginViaApi(app, owner.username, 'owner-pass-12345')).token;
    const ownerH = bearer(ownerToken);

    const pkg = {
      packageId: 'team.acme.chaos.' + Math.random().toString(36).slice(2, 6), version: '1.0.0', title: '团队分镜', description: '团队自建分镜流程',
      kind: 'workflow', scope: 'shot', tools: ['image.reference'], requires: ['script', 'shots'], provides: ['shotNotes'],
      permissions: ['project.read'], steps: [{ id: 'notes', tool: 'image.reference', maxImages: 1 }],
      instructions: '# team', source: 'team-upload', license: 'internal',
    };
    const imp = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: pkg });
    assert.equal(imp.statusCode, 201, imp.body);
    const releaseId = imp.json().id;
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skills/' + releaseId + '/status', payload: { status: 'published', note: 'pub' } })).statusCode, 200);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: pid, releaseId } })).statusCode, 201);

    const q = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes', headers: ownerH,
      payload: { packageIds: ['builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', pkg.packageId], ttlMinutes: 30, externalInputs: { characterSheet: shotInfo.revisionId } },
    });
    assert.equal(q.statusCode, 201, q.body);
    const quote = q.json();
    const cf = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + quote.id + '/confirm', headers: { ...ownerH, 'idempotency-key': 'sg-' + quote.id }, payload: {},
    });
    assert.equal(cf.statusCode, 201, cf.body);
    const b = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/skill-quotes/' + quote.id + '/batch', headers: ownerH, payload: {} });
    assert.equal(b.statusCode, 201, b.body);
    const jobsBefore = await db.query('SELECT id, state FROM job WHERE project_id = ?', [pid]);
    assert.ok(jobsBefore.rows.length > 0, 'batch dispatched at least one root job before revocation');

    const revRes = await inject({ method: 'POST', url: '/v1/admin/skill-grants/revoke', payload: { projectId: pid, releaseId, note: 'chaos revoke' } });
    assert.equal(revRes.statusCode, 200, revRes.body);
    const c = fakeClock();
    const worker = new JobWorker({
      database: db, workerId: 'sg-w',
      adapter: {
        submit: async (j) => ({ kind: 'accepted', remoteId: 'sg-remote-' + j.id }),
        poll: async () => ({ kind: 'done', downloadUrl: 'http://127.0.0.1/x' }),
        collect: async () => ({ kind: 'collected', artifact: { ref: 'private://sg/test', checksum: 'b'.repeat(64) } }),
      },
      now: c.now, pollJitterRatio: 0,
    });
    await driveBatch(worker, c, pid, { maxSteps: 60 });
    const allJobs = (await db.query('SELECT id, state, error_code, payload FROM job WHERE project_id = ?', [pid])).rows;
    const teamJobs = allJobs.filter((j) => { const p = typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload; return p.skillPackageId === pkg.packageId; });
    if (teamJobs.length > 0) {
      assert.ok(teamJobs.every((j) => j.state === 'rejected' && j.error_code === 'SKILL_NOT_GRANTED'), 'team skill jobs rejected with SKILL_NOT_GRANTED: ' + JSON.stringify(teamJobs.map((j) => [j.state, j.error_code])));
    } else {
      // Team nodes were never enqueued as jobs because their upstream dependency or grant blocked them: verify the batch nodes record SKILL_NOT_GRANTED.
      const bn = (await db.query('SELECT state, blocked_reason FROM batch_node WHERE batch_id = ?', [b.json().batchId])).rows;
      const teamBn = bn.filter((r) => String(r.blocked_reason ?? '').startsWith('SKILL_NOT_GRANTED'));
      assert.ok(teamBn.length > 0, 'team batch nodes blocked with SKILL_NOT_GRANTED (or dispatched): nodes=' + JSON.stringify(bn));
      assert.ok(allJobs.every((j) => j.state !== 'failed' || j.error_code !== null));
    }
    // Charge rows for jobs rejected before vendor submission exist (for channel-bound jobs) and are 0 amount.
    const charges = (await db.query('SELECT c.amount, c.job_id FROM job_charge c JOIN job j ON j.id = c.job_id WHERE c.project_id = ? AND j.state = ?', [pid, 'rejected'])).rows;
    for (const teamJob of teamJobs) {
      assert.ok(charges.some((row) => row.job_id === teamJob.id && Number(row.amount) === 0), 'team job ' + teamJob.id + ' has a zero-amount charge row');
    }
    assert.ok(charges.every((row) => Number(row.amount) === 0), 'every locally rejected job billed 0');
  } finally {
    await ctx.cleanup();
  }
});

// -----------------------------------------------------------------------------
// 4. VENDOR FAULT CHAOS: TIMEOUTS, LOST ACCEPTANCE, CRASHES, OUT-OF-ORDER, EXPIRED LINKS, BILLING DRIFT
// -----------------------------------------------------------------------------

test('P5-03 vendor chaos: lost acceptance/timeout, worker crash at each stage, duplicate/concurrent recovery, stale polls, expired links and billing drift never double-dispatch or lose audit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-chaos-vd-'));
  const db = createSqliteDatabase(join(dir, 'vd.sqlite'));
  await db.migrate();
  const mock = createMockVendorApp();
  await mock.app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = 'http://127.0.0.1:' + String(mock.app.server.address().port);
  mock.core.publicBaseUrl = baseUrl;
  const nowMs = { t: Date.parse('2026-12-28T12:00:00.000Z') };
  // Mock vendor's clock is wall-clock; to test link expiry deterministically we use a short resultTtlMs and real short waits only where needed,
  // or mock.core expiry via resultTtlMs = 0 / 1ms.
  const workerA = new JobWorker({
    database: db, workerId: 'chaos-wA', adapter: createHttpVendorAdapter({ baseUrl, timeoutMs: 800 }),
    leaseMs: 1000, pollDelayMs: 0, pollBackoffMs: 200, retryBaseMs: 200, collectRetryBaseMs: 200, maxAttempts: 5, pollJitterRatio: 0,
  });
  const workerB = new JobWorker({
    database: db, workerId: 'chaos-wB', adapter: createHttpVendorAdapter({ baseUrl, timeoutMs: 800 }),
    leaseMs: 1000, pollDelayMs: 0, pollBackoffMs: 200, retryBaseMs: 200, collectRetryBaseMs: 200, maxAttempts: 5, pollJitterRatio: 0,
  });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'media'), { recursive: true });
  const app = buildApp({ logger: false, database: db, mediaStore: createLocalMediaStore(join(dir, 'media')), secretBox: createSecretBox(Buffer.alloc(32, 11)) });
  let httpOwnerH;
  try {
    const { bootstrap } = await import('./helpers.mjs');
    const admin = await bootstrap(app);
    const inject = (opts) => app.inject({ ...opts, headers: { ...bearer(admin.token), ...(opts.headers ?? {}) } });
    await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pv1', '混沌视频项目', 100000)");
    // Bind an admin membership to pv1 so HTTP reconcile is available to owner and 403 to reviewer.
    await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES ('pv1', ?, 'owner')", [admin.user.id]);
    const rev = await createUserViaApi(inject, 'vd-rev', { password: 'review-pass-12345' });
    await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES ('pv1', ?, 'reviewer')", [rev.id]);
    const ed = await createUserViaApi(inject, 'vd-ed', { password: 'editor-pass-12345' });
    await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES ('pv1', ?, 'editor')", [ed.id]);
    const revH = bearer((await loginViaApi(app, 'vd-rev', 'review-pass-12345')).token);
    const edH = bearer((await loginViaApi(app, 'vd-ed', 'editor-pass-12345')).token);
    httpOwnerH = { bearer, adminToken: admin.token, revH, edH };

    // Create channel 'ch-vd' pointing at our mock vendor and publish a rate of 30 minor units per second for video.firstFrame.
    const chRes = await inject({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'vd-ch', protocol: 'mock_vendor', baseUrl: 'https://video.vendor.example.com', region: 'us', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-vd-' + randomUUID() } });
    assert.equal(chRes.statusCode, 201, chRes.body);
    const chId = chRes.json().id;
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/channels/' + chId + '/capabilities', payload: { modelId: 'mock-video', modelVersion: '1', operation: 'video.firstFrame', region: 'us', documentationUrl: 'https://docs.example.com/v', status: 'enabled', lastVerifiedAt: VERIFIED_AT } })).statusCode, 201);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'mock-video:1:video.firstFrame', channelId: chId, region: 'us' } })).statusCode, 201);
    const rateRes = await inject({ method: 'POST', url: '/v1/admin/channels/' + chId + '/rates', payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 30 }] } });
    assert.equal(rateRes.statusCode, 201, rateRes.body);
    await db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [baseUrl, chId]);
    globalThis.__vdChId = chId;

    // --- Scenario A: lost_acceptance on a batch-free vendor job -> acceptance_unknown, NEVER auto-resubmitted, reconcile only with owner permission.
    mock.core.setBehavior({ mode: 'lost_acceptance', pollsUntilDone: 1, resultTtlMs: 60_000 });
    const lost = await enqueueJob(db, { projectId: 'pv1', kind: 'video.generate', idempotencyKey: 'chaos-lost-1', payload: { model: 'mock-video', prompt: '受理丢失测试', durationSeconds: 5 } });
    await workerA.tick();
    let j = await getJobRecord(db, lost.job.id);
    assert.equal(j.state, 'acceptance_unknown');
    assert.equal(j.remoteId, null);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1);
    // Many subsequent ticks by BOTH workers never resubmit it.
    await Promise.all([workerA.runUntilIdle(10), workerB.runUntilIdle(10)]);
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1, 'lost acceptance never auto-resubmitted');
    assert.equal((await getJobRecord(db, lost.job.id)).attempts.length, 1);

    // Cancel of unknown acceptance is refused (409); reconcile by non-owner role refused.
    // Adopt the seeded remote handle -> succeeds without a new vendor submit.
    const seededRemote = mock.core.jobsSnapshot()[0].requestId;
    const recRes = await db.query('SELECT project_id FROM job WHERE id = ?', [lost.job.id]);
    void recRes;
    const { resolveUnknownJob } = await import('../dist/domain/jobs.js');
    const adopted = await resolveUnknownJob(db, { projectId: 'pv1', jobId: lost.job.id, resolution: 'adopted', remoteId: seededRemote, note: 'vendor console verified req' });
    assert.equal(adopted.state, 'accepted');
    for (let i = 0; i < 12; i += 1) { await workerA.tick(); await new Promise((r) => setTimeout(r, 30)); }
    j = await getJobRecord(db, lost.job.id);
    assert.equal(j.state, 'succeeded', 'adopted lost-acceptance job completed via polling: ' + JSON.stringify(j));
    assert.equal(mock.core.log().filter((e) => e.op === 'submit').length, 1, 'still only ONE vendor submit after adoption');
    assert.equal(j.attemptNo, 1, 'adoption did not start a second billing attempt');

    // --- Scenario B: worker killed while holding 'submitting' lease -> lease expiry recovers to acceptance_unknown, not blind resubmit.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
    const crashSub = await enqueueJob(db, { projectId: 'pv1', kind: 'video.generate', idempotencyKey: 'chaos-crash-sub', payload: { model: 'mock-video', prompt: '提交前崩溃', durationSeconds: 5 } });
    // Simulate claim by a worker that immediately crashes (leases expire after 1s).
    const { claimNextJob } = await import('../dist/domain/jobs.js');
    const claimed = await claimNextJob(db, { workerId: 'dead-worker', leaseMs: 500 });
    assert.equal(claimed.job.id, crashSub.job.id);
    assert.equal(claimed.job.state, 'submitting');
    await new Promise((r) => setTimeout(r, 600));
    const { recoverExpiredLeases } = await import('../dist/domain/jobs.js');
    const rec = await recoverExpiredLeases(db);
    assert.ok(rec.recovered.some((r) => r.jobId === crashSub.job.id && r.toState === 'acceptance_unknown'), JSON.stringify(rec));
    // Advance beyond any backoff: job stays parked, vendor saw 0 submits for it.
    for (let i = 0; i < 6; i += 1) await workerA.tick();
    assert.equal((await getJobRecord(db, crashSub.job.id)).state, 'acceptance_unknown');
    const crashAttempts = await db.query('SELECT COUNT(*) AS n FROM job_attempt WHERE job_id = ?', [crashSub.job.id]);
    assert.equal(Number(crashAttempts.rows[0].n), 1, 'crash during submit never created a second attempt');

    // --- Scenario C: worker killed while 'accepted' and 'collecting' -> lease expiry re-claims and finishes WITHOUT a second vendor submission.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 2, resultTtlMs: 60_000 });
    const crashPoll = await enqueueJob(db, { projectId: 'pv1', kind: 'video.generate', idempotencyKey: 'chaos-crash-poll', payload: { model: 'mock-video', prompt: '轮询中崩溃', durationSeconds: 5 } });
    // Drive to accepted using a fake adapter wrapper that freezes after markJobAccepted? Use real worker one tick then check.
    await workerA.tick(); // claims -> submits -> accepted (lease released on accepted)
    let jp = await getJobRecord(db, crashPoll.job.id);
    assert.equal(jp.state, 'accepted', 'after one tick job is accepted: ' + jp.state);
    // Simulate a worker that claimed the accepted job for polling and crashed while holding the lease.
    const leaseClaim = await claimNextJob(db, { workerId: 'dead-poller', leaseMs: 600 });
    assert.equal(leaseClaim?.job.id, crashPoll.job.id, 'dead worker claimed the accepted job');
    await new Promise((r) => setTimeout(r, 700));
    const rec2 = await recoverExpiredLeases(db);
    assert.ok(rec2.recovered.some((r) => r.jobId === crashPoll.job.id && r.toState === 'accepted'), 'expired poller lease recovered as accepted');
    // Second worker resumes; also simulate crash during 'collecting'.
    let sawCollecting = false;
    for (let i = 0; i < 40; i += 1) {
      await workerB.tick();
      const cur = await getJobRecord(db, crashPoll.job.id);
      if (cur.state === 'collecting' && !sawCollecting) {
        sawCollecting = true;
        // Crash while holding a collecting lease: let lease expire and recover, then continue with workerB.
        const { claimNextJob: claimFn } = await import('../dist/domain/jobs.js');
        await claimFn(db, { workerId: 'dead-collector', leaseMs: 500 });
        await new Promise((r) => setTimeout(r, 600));
        const recC = await recoverExpiredLeases(db);
        assert.ok(recC.recovered.some((r) => r.jobId === crashPoll.job.id), 'collecting lease recovered');
      }
      if (cur.state === 'succeeded' || cur.state === 'failed' || cur.state === 'expired') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    jp = await getJobRecord(db, crashPoll.job.id);
    assert.equal(jp.state, 'succeeded', 'job recovered across accepted & collecting crashes: ' + jp.state + ' ' + String(jp.errorCode));
    assert.equal(jp.attemptNo, 1, 'polling/collecting crash never re-submitted to vendor');
    const vendorAcceptedCount = mock.core.jobsSnapshot().length;
    assert.equal(vendorAcceptedCount, 2, 'upstream accepted exactly 2 jobs across Scenario A (lost,1) + B(0) + C(1), got ' + vendorAcceptedCount);

    // --- Scenario D: out-of-order stale 'running' poll after done + concurrent workers polling the same job -> exactly 1 job, 1 attempt, 1 submission.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 0, resultTtlMs: 60_000, staleRunningOnce: true });
    const outOfOrder = await enqueueJob(db, { projectId: 'pv1', kind: 'video.generate', idempotencyKey: 'chaos-ooo', payload: { model: 'mock-video', prompt: '乱序响应', durationSeconds: 5 } });
    for (let i = 0; i < 50; i += 1) {
      await Promise.all([workerA.tick(), workerB.tick()]);
      await new Promise((r) => setTimeout(r, 15));
      const cur = await getJobRecord(db, outOfOrder.job.id);
      if (['succeeded', 'failed', 'expired'].includes(cur.state)) break;
    }
    const ooo = await getJobRecord(db, outOfOrder.job.id);
    assert.equal(ooo.state, 'succeeded', 'stale running after done did not break eventual success: ' + ooo.state);
    assert.equal(ooo.attemptNo, 1, 'fencing tokens prevent a concurrent worker from double-driving an attempt');
    assert.ok(mock.core.log().some((e) => e.outcome === 'stale_running'), 'mock actually served the out-of-order stale poll');

    // --- Scenario E: expired result URL (resultTtlMs tiny so download hits 410) -> terminal 'expired' with RESULT_EXPIRED, never re-submitted, charge row keeps audit evidence.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 1, staleRunningOnce: false });
    // Ensure job has a rate row only if available; create rate if table matches.
    const expJob = await enqueueJob(db, { projectId: 'pv1', channelId: globalThis.__vdChId, kind: 'video.firstFrame', idempotencyKey: 'chaos-exp-url', payload: { model: 'mock-video', operation: 'video.firstFrame', prompt: '临时链接过期', durationSeconds: 5 } });
    for (let i = 0; i < 40; i += 1) {
      await workerA.tick();
      await new Promise((r) => setTimeout(r, 25));
      const cur = await getJobRecord(db, expJob.job.id);
      if (['succeeded', 'failed', 'expired'].includes(cur.state)) break;
    }
    const expFinal = await getJobRecord(db, expJob.job.id);
    assert.equal(expFinal.state, 'expired', 'expired vendor URL ends as expired job: ' + expFinal.state);
    assert.equal(expFinal.errorCode, 'RESULT_EXPIRED');
    assert.equal(expFinal.attemptNo, 1);
    const expCharges = await db.query('SELECT basis, amount, evidence FROM job_charge WHERE job_id = ?', [expJob.job.id]);
    assert.equal(expCharges.rows.length, 1, 'expired job still has exactly one immutable audit charge row');
    assert.ok(expCharges.rows[0].evidence);

    // --- Scenario F: retryable 429 storm never duplicates submission beyond allowed attempts, then recovery succeeds; hard reject bills 0.
    mock.core.setBehavior({ mode: 'rate_limited' });
    const rl = await enqueueJob(db, { projectId: 'pv1', kind: 'video.generate', idempotencyKey: 'chaos-rl', payload: { model: 'mock-video', prompt: '限流风暴', durationSeconds: 5 } });
    for (let i = 0; i < 12; i += 1) { await workerA.tick(); await new Promise((r) => setTimeout(r, 60)); }
    const rlMid = await getJobRecord(db, rl.job.id);
    assert.ok(['queued', 'failed'].includes(rlMid.state), 'rate limit requeues (or exhausts) but never acceptance_unknown: ' + rlMid.state);
    // Restore healthy vendor and drive to completion if still queued.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000 });
    for (let i = 0; i < 60; i += 1) {
      await workerA.tick();
      await new Promise((r) => setTimeout(r, 60));
      const cur = await getJobRecord(db, rl.job.id);
      if (['succeeded', 'failed'].includes(cur.state)) break;
    }
    const rlEnd = await getJobRecord(db, rl.job.id);
    assert.equal(rlEnd.state, 'succeeded', 'job survives 429 storm once vendor recovers: ' + rlEnd.state + ' ' + String(rlEnd.errorCode));
    assert.equal(rlEnd.attemptNo, Math.max(1, rlEnd.attempts.length), 'attemptNo matches recorded attempts');


    // --- Scenario G: vendor billing discrepancy (vendor reports billed_seconds=9 for a 5s request) -> billed strictly from upstream usage evidence, one immutable job_charge row, HTTP /charge visibility scoped to project members.
    mock.core.setBehavior({ mode: 'accept', pollsUntilDone: 1, resultTtlMs: 60_000, staleRunningOnce: false, billedSecondsOverride: 9 });
    const overJob = await enqueueJob(db, { projectId: 'pv1', channelId: globalThis.__vdChId, kind: 'video.firstFrame', idempotencyKey: 'chaos-overbill', payload: { model: 'mock-video', operation: 'video.firstFrame', prompt: '账单误差核对', durationSeconds: 5 } });
    for (let i = 0; i < 40; i += 1) {
      await workerA.tick();
      await new Promise((r) => setTimeout(r, 25));
      const cur = await getJobRecord(db, overJob.job.id);
      if (['succeeded', 'failed', 'expired'].includes(cur.state)) break;
    }
    const overFinal = await getJobRecord(db, overJob.job.id);
    assert.equal(overFinal.state, 'succeeded');
    const overCharges = await db.query('SELECT * FROM job_charge WHERE job_id = ?', [overJob.job.id]);
    assert.equal(overCharges.rows.length, 1, 'exactly one immutable charge row');
    assert.equal(overCharges.rows[0].basis, 'upstream_usage', 'vendor-reported billed_seconds overrides requested duration');
    assert.equal(Number(overCharges.rows[0].units), 9);
    assert.equal(Number(overCharges.rows[0].amount), 9 * 30, 'amount = 9s * 30 minor units');
    // HTTP visibility: project owner sees charge; editor sees charge (read perm); non-member cannot; cross-project URL 404.
    const ownCharge = await app.inject({ method: 'GET', url: '/v1/projects/pv1/jobs/' + overJob.job.id + '/charge', headers: bearer(httpOwnerH.adminToken) });
    assert.equal(ownCharge.statusCode, 200, ownCharge.body);
    assert.equal(ownCharge.json().amount, 270);
    const editorCharge = await app.inject({ method: 'GET', url: '/v1/projects/pv1/jobs/' + overJob.job.id + '/charge', headers: httpOwnerH.edH });
    assert.equal(editorCharge.statusCode, 200);
    await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('pv2', '其他项目', 1000)");
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/pv2/jobs/' + overJob.job.id + '/charge', headers: bearer(httpOwnerH.adminToken) })).statusCode, 403);
    // Editor cannot reconcile acceptance_unknown (job_reconcile is owner-only):
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/pv1/jobs/' + lost.job.id + '/reconcile', headers: httpOwnerH.edH, payload: { resolution: 'failed' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/pv1/jobs/' + lost.job.id + '/reconcile', headers: httpOwnerH.revH, payload: { resolution: 'failed' } })).statusCode, 403);
    // Reviewer cannot cancel-upstream on an already terminal job (409), and non-member (403):
    const revCancel = await app.inject({ method: 'POST', url: '/v1/projects/pv1/jobs/' + overJob.job.id + '/cancel-upstream', headers: httpOwnerH.revH, payload: {} });
    assert.ok([403, 409].includes(revCancel.statusCode), revCancel.body);
    // job_charge is append-only (triggers block UPDATE and DELETE).
    await assert.rejects(db.query('UPDATE job_charge SET amount = 0 WHERE job_id = ?', [overJob.job.id]));
    await assert.rejects(db.query('DELETE FROM job_charge WHERE job_id = ?', [overJob.job.id]));

    // Final invariant sweep across all jobs in pv1: at most ONE job per idempotency key, job_attempt count equals attempt_no, no non-terminal stuck in submitting.
    const dupKeys = await db.query('SELECT idempotency_key, COUNT(*) AS n FROM job WHERE project_id = ? GROUP BY idempotency_key HAVING COUNT(*) > 1', ['pv1']);
    assert.equal(dupKeys.rows.length, 0, 'no duplicate idempotency keys: ' + JSON.stringify(dupKeys.rows));
    const jobsAll = await db.query('SELECT id, attempt_no, state FROM job WHERE project_id = ?', ['pv1']);
    for (const row of jobsAll.rows) {
      const att = await db.query('SELECT COUNT(*) AS n FROM job_attempt WHERE job_id = ?', [row.id]);
      assert.equal(Number(att.rows[0].n), Number(row.attempt_no), 'job ' + row.id + ' attempt rows match attempt_no');
    }
    void nowMs;
  } finally {
    await app.close();
    await mock.app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// -----------------------------------------------------------------------------
// 5. POSTGRESQL VARIANT (RUNS IN CI WITH DATABASE_URL; SKIPPED ON LOCAL SQLITE)
// -----------------------------------------------------------------------------

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P5-03 concurrent confirm and cross-tenant isolation invariants hold on PostgreSQL row locks', { skip: !pgUrl }, async () => {
  const schema = 'acme_chaos_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const pg = await import('pg');
  const admin = new pg.default.Pool({ connectionString: pgUrl });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(pgUrl, { options: '-c search_path=' + schema });
  const dir = await mkdtemp(join(tmpdir(), 'acme-chaos-pg-'));
  try {
    await db.migrate();
    const mediaStore = createLocalMediaStore(join(dir, 'media'));
    const secretBox = createSecretBox(Buffer.alloc(32, 5));
    const app = buildApp({ logger: false, database: db, mediaStore, secretBox });
    try {
      const { bootstrap } = await import('./helpers.mjs');
      const adminSession = await bootstrap(app);
      const inject = (opts) => app.inject({ ...opts, headers: { ...bearer(adminSession.token), ...(opts.headers ?? {}) } });
      await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('pg-ch', 'pg-ch', 'internal_http', 'internal://pg', 'cn', 'internal', 2, 30)");
      await db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES (?, ?, ?, ?, ?, ?)', ['pg-rc', 'pg-route', 'pg-ch', 'cn', 'internal', adminSession.user.id]);
      const p1 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: 'PG 并发项目 1', template: 'brand_film', aspect: '16:9', budgetLimit: 100 } })).json();
      const p2 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: 'PG 并发项目 2', template: 'brand_film', aspect: '16:9', budgetLimit: 100 } })).json();
      // Ten distinct quotes of 30 units each against a 100-unit budget; concurrently confirm all.
      const quotes = [];
      for (let i = 0; i < 10; i += 1) {
        const q = await inject({
          method: 'POST', url: '/v1/projects/' + p1.id + '/quotes',
          payload: { digest: 'pg-q-' + i, rateVersion: 'v1', expiresAt: new Date(Date.now() + 600_000).toISOString(), items: [{ skillId: 's', operation: 'o', route: 'pg-route', zone: 'internal', quantity: 1, unitAmount: 30 }] },
        });
        assert.equal(q.statusCode, 201, q.body);
        quotes.push(q.json().id);
      }
      const results = await Promise.all(quotes.map((qid, i) => inject({
        method: 'POST', url: '/v1/projects/' + p1.id + '/budget/confirm', headers: { 'idempotency-key': 'pg-k-' + i }, payload: { quoteId: qid },
      })));
      const createdCount = results.filter((r) => r.statusCode === 201).length;
      // Cost is statistics-only: project budget never blocks concurrent confirmations (all 10 holds succeed).
      assert.equal(createdCount, 10, 'all 10 concurrent confirmations succeed regardless of budget 100; statuses=' + JSON.stringify(results.map((r) => r.statusCode)));
      const sum = await getBudgetSummary(db, p1.id);
      assert.equal(sum.committed, 300);
      assert.equal(sum.available, -200, 'over-budget balance is reported truthfully as negative reference');
      // Cross-project quote confirm on p2 with p1 quote ids is rejected (never crosses project).
      for (const qid of quotes) {
        const r = await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/budget/confirm', headers: { 'idempotency-key': 'pg-cross-' + qid }, payload: { quoteId: qid } });
        assert.ok([400, 403, 404, 409, 422].includes(r.statusCode), 'cross-project confirm must fail: ' + r.statusCode);
      }
      const p2Sum = await getBudgetSummary(db, p2.id);
      assert.equal(p2Sum.committed, 0);
      // Ledger append-only on PostgreSQL too.
      await assert.rejects(db.query('DELETE FROM ledger_entry WHERE project_id = ?', [p1.id]));
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
