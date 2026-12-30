import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupAuthedApp, createUserViaApi, loginViaApi, bootstrap, bearer } from './helpers.mjs';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { buildApp } from '../dist/app.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';

/**
 * P4-03 device pairing + single-shot review preview.
 * Pairing codes are one-time, expire, are stored only as a sha256 digest, and claiming opens an
 * ordinary revocable session with the same permissions as the issuing user.
 */
const auth = (token) => ({ authorization: 'Bearer ' + token });

function b64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

test('P4-03 pairing: create a one-time code, claim it once for a revocable session with the same permissions', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'pairalice', { password: 'pairalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'pairalice', 'pairalice-pass-1');
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });

    // Anonymous callers cannot issue or list pairing codes.
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/pairing-codes' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/pairing-codes' })).statusCode, 401);

    // Issue: six unambiguous characters, dash-formatted display code, ~2 minute TTL.
    const issued = await asAlice({ method: 'POST', url: '/v1/auth/pairing-codes' });
    assert.equal(issued.statusCode, 201, issued.body);
    const first = issued.json().pairing;
    assert.match(first.code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal(first.displayCode, first.code.slice(0, 3) + '-' + first.code.slice(3));
    const ttl = Date.parse(first.expiresAt) - Date.parse(first.createdAt);
    assert.equal(ttl, 2 * 60 * 1000);
    assert.equal(ttl >= 1000 && ttl <= 10 * 60 * 1000, true);

    // Bad ttl is rejected.
    const badTtl = await asAlice({ method: 'POST', url: '/v1/auth/pairing-codes', payload: { ttlMs: 999 } });
    assert.equal(badTtl.statusCode, 400);
    assert.equal(badTtl.json().error.details.code, 'PAIRING_INVALID');

    // Issuing a second code cancels the first pending one: only the newest can be claimed.
    const issued2 = await asAlice({ method: 'POST', url: '/v1/auth/pairing-codes' });
    const second = issued2.json().pairing;
    const staleClaim = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', payload: { code: first.code } });
    assert.equal(staleClaim.statusCode, 401);
    assert.equal(staleClaim.json().error.details.code, 'PAIRING_CODE_INVALID');

    // Claim accepts lowercase and a cosmetic dash; response is the same AuthResult shape.
    const typed = second.code.slice(0, 3).toLowerCase() + '-' + second.code.slice(3).toLowerCase();
    const claimed = await app.inject({
      method: 'POST', url: '/v1/auth/pairing/claim',
      payload: { code: typed, deviceName: '导演的 iPhone', platform: 'ios' },
    });
    assert.equal(claimed.statusCode, 200, claimed.body);
    const session = claimed.json();
    assert.ok(session.token && session.csrfToken);
    assert.equal(session.user.id, alice.id);
    assert.equal(session.session.userId, alice.id);
    assert.equal(session.pairing.deviceName, '导演的 iPhone');
    assert.equal(session.pairing.devicePlatform, 'ios');
    assert.notEqual(session.session.id, aliceAuth.session.id);

    // The phone token is an ordinary session: works on /v1/auth/me and only has alice's (non-member) access.
    const me = await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(session.token) });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.username, 'pairalice');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects', headers: auth(session.token) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects', headers: auth(session.token), payload: { name: 'x' } })).statusCode, 201);

    // The code is single-use: replaying it is rejected.
    const replay = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', payload: { code: second.code, platform: 'android' } });
    assert.equal(replay.statusCode, 401);
    assert.equal(replay.json().error.details.code, 'PAIRING_CODE_INVALID');

    // Garbage codes are rejected the same way (no shape oracle).
    for (const bad of ['', 'ABC', 'AAAAAA0', 'OOOOOO', 42, null]) {
      const res = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', payload: { code: bad } });
      assert.equal(res.statusCode, 401, 'bad code ' + JSON.stringify(bad));
      assert.equal(res.json().error.details.code, 'PAIRING_CODE_INVALID');
    }

    // Stored row never contains the plaintext code or its hash is sha256 of the plaintext.
    const rows = await db.query('SELECT * FROM device_pairing');
    const claimedRow = rows.rows.find((r) => r.id === second.id);
    assert.equal(claimedRow.status, 'claimed');
    assert.equal(claimedRow.code_hash, createHash('sha256').update(second.code).digest('hex'));
    assert.equal(JSON.stringify(rows.rows).includes(second.code), false);
    assert.equal(claimedRow.session_id, session.session.id);

    // Listing shows status and device, never the code.
    const listed = await asAlice({ method: 'GET', url: '/v1/auth/pairing-codes' });
    assert.equal(listed.statusCode, 200);
    const row = listed.json().pairings.find((p) => p.id === second.id);
    assert.equal(row.status, 'claimed');
    assert.equal(row.deviceName, '导演的 iPhone');
    assert.equal(row.devicePlatform, 'ios');
    assert.equal(JSON.stringify(listed.json()).includes(second.code), false);
    const cancelled = listed.json().pairings.find((p) => p.id === first.id);
    assert.equal(cancelled.status, 'cancelled');
    const one = await asAlice({ method: 'GET', url: '/v1/auth/pairing-codes/' + second.id });
    assert.equal(one.statusCode, 200);
    assert.equal(one.json().pairing.id, second.id);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/auth/pairing-codes/nope' })).statusCode, 404);

    // Alice cannot see Bob's pairing rows.
    const bob = await createUserViaApi(inject, 'pairbob', { password: 'pairbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'pairbob', 'pairbob-pass-1');
    const bobGet = await app.inject({ method: 'GET', url: '/v1/auth/pairing-codes/' + second.id, headers: auth(bobAuth.token) });
    assert.equal(bobGet.statusCode, 404);
    void bob;

    // Revocation: logging out the phone session makes its token 401 while alice's web session stays valid.
    const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: auth(session.token) });
    assert.equal(logout.statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(session.token) })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: auth(aliceAuth.token) })).statusCode, 200);
  } finally {
    await cleanup();
  }
});

test('P4-03 pairing: expired codes, disabled users and rate-limited guessing are all refused', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-pairing-'));
  let nowMs = Date.parse('2026-12-29T08:00:00.000Z');
  const app = buildApp({
    logger: false, database: db, mediaStore: createLocalMediaStore(mediaDir),
    secretBox: createSecretBox(Buffer.alloc(32, 7)), clock: () => new Date(nowMs),
  });
  try {
    const admin = await bootstrap(app);
    const asAdmin = (opts) => app.inject({ ...opts, headers: { ...bearer(admin.token), ...(opts.headers ?? {}) } });
    const alice = await createUserViaApi(asAdmin, 'expalice', { password: 'expalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'expalice', 'expalice-pass-1');
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });

    // Expiry: a code is dead the instant its TTL passes (1 second past issue).
    const shortCode = (await asAlice({ method: 'POST', url: '/v1/auth/pairing-codes', payload: { ttlMs: 1000 } })).json().pairing;
    nowMs += 1001;
    const expired = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', payload: { code: shortCode.code } });
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.json().error.details.code, 'PAIRING_CODE_INVALID');
    const afterExpiry = (await asAlice({ method: 'GET', url: '/v1/auth/pairing-codes/' + shortCode.id })).json().pairing;
    assert.equal(afterExpiry.status, 'cancelled');

    // Disabled issuing account: the code is cancelled and claiming is refused with 403.
    const liveCode = (await asAlice({ method: 'POST', url: '/v1/auth/pairing-codes' })).json().pairing;
    const disable = await asAdmin({ method: 'PATCH', url: '/v1/admin/users/' + alice.id, payload: { status: 'disabled' } });
    assert.equal(disable.statusCode, 200, disable.body);
    const disabledClaim = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', payload: { code: liveCode.code } });
    assert.equal(disabledClaim.statusCode, 403);
    assert.equal(disabledClaim.json().error.code, 'FORBIDDEN');
    const cancelledRow = (await asAdmin({ method: 'GET', url: '/v1/auth/pairing-codes/' + liveCode.id })).statusCode;
    // Admin is not the creator, so admin's own pairing list does not contain alice's row: 404.
    assert.equal(cancelledRow, 404);

    // Rate limit: 20 failed guesses from one address exhaust the window; the 21st is 429 even with a valid code.
    // (Re-enable alice first so a valid code can be issued for the post-limit check.)
    await asAdmin({ method: 'PATCH', url: '/v1/admin/users/' + alice.id, payload: { status: 'active' } });
    const aliceAuth2 = await loginViaApi(app, 'expalice', 'expalice-pass-1');
    const code3 = (await app.inject({ method: 'POST', url: '/v1/auth/pairing-codes', headers: auth(aliceAuth2.token) })).json().pairing;
    const ip = { 'x-forwarded-for': '10.9.9.9' };
    for (let i = 0; i < 20; i += 1) {
      const fail = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', headers: ip, payload: { code: 'ZZZZZZ' } });
      assert.equal(fail.statusCode, 401, 'attempt ' + i);
    }
    const blocked = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', headers: ip, payload: { code: code3.code } });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error.code, 'RATE_LIMITED');
    assert.equal(blocked.json().error.details.code, 'PAIRING_RATE_LIMITED');
    // Other addresses are unaffected, and the valid code still works from a fresh address.
    const fresh = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', headers: { 'x-forwarded-for': '10.9.9.10' }, payload: { code: code3.code } });
    assert.equal(fresh.statusCode, 200, fresh.body);
    // After the window passes the blocked address is allowed again (and the used code is still invalid).
    nowMs += 61_000;
    const afterWindow = await app.inject({ method: 'POST', url: '/v1/auth/pairing/claim', headers: ip, payload: { code: code3.code } });
    assert.equal(afterWindow.statusCode, 401);
    assert.equal(afterWindow.json().error.details.code, 'PAIRING_CODE_INVALID');
  } finally {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('P4-03 review preview: reviewers can display a ready candidate image without original-file download rights', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const reviewer = await createUserViaApi(inject, 'prevrev', { password: 'prevrev-pass-1' });
    const reviewerAuth = await loginViaApi(app, 'prevrev', 'prevrev-pass-1');
    const outsider = await createUserViaApi(inject, 'prevout', { password: 'prevout-pass-1' });
    const outsiderAuth = await loginViaApi(app, 'prevout', 'prevout-pass-1');
    const asReviewer = (opts) => app.inject({ ...opts, headers: { ...auth(reviewerAuth.token), ...(opts.headers ?? {}) } });
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '预览项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + reviewer.id, payload: { role: 'reviewer' } });
    const shot = (await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '预览镜', shotNo: 1, durationFrames: 120 } })).json();

    // Register a ready candidate whose file lives inline (no media store object).
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const fileId = 'file-prev-1';
    const mediaId = 'media-prev-1';
    const candidateId = 'cand-prev-1';
    await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, content, byte_size, checksum) VALUES (?, ?, 'c.png', 'original', 'image/png', ?, ?, ?)", [fileId, project.id, bytes, bytes.length, checksum]);
    await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, project.id, fileId, bytes.length, checksum]);
    await db.query(
      "INSERT INTO image_generation (id, project_id, operation, prompt, negative_prompt, params, reference_ids, candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash, status, created_at) VALUES ('gen-prev-1', ?, 'image.generate', 'p', '', '{}', '[]', 1, 'r', 'c', 'm', '1', 'cn', 'external', ?, 'succeeded', ?)",
      [project.id, 'a'.repeat(64), new Date().toISOString()],
    );
    await db.query("INSERT INTO image_candidate (id, generation_id, project_id, candidate_index, status, created_at) VALUES (?, 'gen-prev-1', ?, 0, 'pending', ?)", [candidateId, project.id, new Date().toISOString()]);
    await db.query("INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence, created_at) VALUES ('sg-prev-1', ?, ?, 'gen-prev-1', 1, ?)", [project.id, shot.id, new Date().toISOString()]);

    // Pending candidate: 404 CANDIDATE_PREVIEW_UNAVAILABLE.
    const pending = await asReviewer({ method: 'GET', url: '/v1/projects/' + project.id + '/review/candidates/' + candidateId + '/preview' });
    assert.equal(pending.statusCode, 404);
    assert.equal(pending.json().error.details.code, 'CANDIDATE_PREVIEW_UNAVAILABLE');

    await db.query("UPDATE image_candidate SET status = 'ready', media_object_id = ?, file_id = ?, checksum = ?, content_type = 'image/png', byte_size = ?, completed_at = ? WHERE id = ?", [mediaId, fileId, checksum, bytes.length, new Date().toISOString(), candidateId]);

    // Reviewer (read + review_write, no file_download_original) gets the image inline; the generic file route stays 403.
    const preview = await asReviewer({ method: 'GET', url: '/v1/projects/' + project.id + '/review/candidates/' + candidateId + '/preview' });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.equal(preview.headers['x-content-checksum'], checksum);
    assert.equal(preview.headers['x-preview-kind'], 'original');
    assert.equal(preview.headers['cache-control'], 'private, no-store');
    assert.deepEqual(Array.from(preview.rawPayload), Array.from(bytes));
    assert.equal((await asReviewer({ method: 'GET', url: '/v1/projects/' + project.id + '/files/' + fileId + '/content' })).statusCode, 403);

    // Non-member and cross-project lookups never resolve; unknown candidate is 404 CANDIDATE_NOT_FOUND.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/review/candidates/' + candidateId + '/preview', headers: auth(outsiderAuth.token) })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/review/candidates/' + candidateId + '/preview' })).statusCode, 401);
    const missing = await asReviewer({ method: 'GET', url: '/v1/projects/' + project.id + '/review/candidates/no-such/preview' });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.details.code, 'CANDIDATE_NOT_FOUND');

    // When an immutable thumbnail derivative exists it is preferred (smaller bytes, x-preview-kind thumbnail).
    const thumbBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]);
    const thumbRes = await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'thumbnail', contentType: 'image/png', contentBase64: b64(thumbBytes), width: 64, height: 64 } });
    assert.equal(thumbRes.statusCode, 201, thumbRes.body);
    const thumbPreview = await asReviewer({ method: 'GET', url: '/v1/projects/' + project.id + '/review/candidates/' + candidateId + '/preview' });
    assert.equal(thumbPreview.statusCode, 200);
    assert.equal(thumbPreview.headers['x-preview-kind'], 'thumbnail');
    assert.equal(thumbPreview.headers['x-content-checksum'], thumbRes.json().checksum);
    assert.deepEqual(Array.from(thumbPreview.rawPayload), Array.from(thumbBytes));
  } finally {
    await cleanup();
  }
});
