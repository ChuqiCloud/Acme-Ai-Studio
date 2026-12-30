import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';

/**
 * P4-04 offline review drafts: idempotent annotation/decision writes keyed by a client id,
 * and version guards (expectedCandidateVersion / expectedLatestCandidateVersion) so a draft
 * written offline against an old version is refused with 409 REVIEW_VERSION_CHANGED instead
 * of being silently attached to a newer version.
 */
const VERIFIED_AT = '2026-12-29T08:00:00.000Z';
const auth = (token) => ({ authorization: 'Bearer ' + token });

async function addImageChannel(inject) {
  const ch = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'off-' + Math.random().toString(36).slice(2, 7), protocol: 'mock_vendor', baseUrl: 'https://off.vendor.example.com', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-off-' + Math.random().toString(36).slice(2, 10) },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channel = ch.json();
  const cap = await inject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
    payload: { modelId: 'seedream', modelVersion: '1', operation: 'image.generate', region: 'cn', documentationUrl: 'https://docs.example.com/image', status: 'enabled', lastVerifiedAt: VERIFIED_AT, passedTests: ['text_to_image', 'param:variants'], limits: { maxVariants: 2 } },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const cls = await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'seedream:1:image.generate', channelId: channel.id, region: 'cn' } });
  assert.equal(cls.statusCode, 201, cls.body);
  return { route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } };
}

async function markCandidateReady(db, projectId, candidateId) {
  const bytes = Buffer.from('OFF:' + candidateId);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const fileId = 'file-' + candidateId;
  const mediaId = 'media-' + candidateId;
  await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image/png', ?, ?, ?)", [fileId, projectId, 'frame.png', 'projects/' + projectId + '/jobs/' + checksum + '.bin', bytes.length, checksum]);
  await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, projectId, fileId, bytes.length, checksum]);
  await db.query("UPDATE image_candidate SET status = 'ready', media_object_id = ?, file_id = ?, checksum = ?, content_type = 'image/png', byte_size = ?, completed_at = ? WHERE id = ?", [mediaId, fileId, checksum, bytes.length, new Date().toISOString(), candidateId]);
}

test('P4-04 offline: clientAnnotationId replays once, rejects a reused key with different content, and never duplicates notifications', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'offalice', { password: 'offalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'offalice', 'offalice-pass-1');
    const bob = await createUserViaApi(inject, 'offbob', { password: 'offbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'offbob', 'offbob-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '离线项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...auth(bobAuth.token), ...(opts.headers ?? {}) } });
    const shot = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '雾夜', shotNo: 1, durationFrames: 100 } })).json();
    const { route } = await addImageChannel(inject);
    const gen = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '雾夜远景', candidates: 1, route, shotId: shot.id } })).json();
    const cand = gen.candidates[0].id;
    await markCandidateReady(db, project.id, cand);

    const base = { scope: 'candidate', shotId: shot.id, candidateId: cand, sourceFrame: 8, body: '离线写的批注', blocking: true, expectedAdoptionId: null, expectedCandidateVersion: 1, expectedLatestCandidateVersion: 1, clientAnnotationId: 'draft-ann-1' };
    const first = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: base });
    assert.equal(first.statusCode, 201, first.body);
    const firstBody = first.json();
    assert.equal(firstBody.replayed, false);
    assert.equal(firstBody.annotation.clientAnnotationId, 'draft-ann-1');
    assert.equal(firstBody.notificationIds.length, 2);

    // Exact retry: same row, replayed=true, no new notification and no new ord.
    const retry = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: base });
    assert.equal(retry.statusCode, 200, retry.body);
    const retryBody = retry.json();
    assert.equal(retryBody.replayed, true);
    assert.equal(retryBody.annotation.id, firstBody.annotation.id);
    assert.equal(retryBody.annotation.ord, firstBody.annotation.ord);
    assert.deepEqual(retryBody.notificationIds, []);
    const state = (await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/review' })).json();
    assert.equal(state.annotations.length, 1, 'a replayed draft does not create a second annotation');

    // Same key with different body is refused, not silently overwritten.
    const reused = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { ...base, body: '改过的内容' } });
    assert.equal(reused.statusCode, 409, reused.body);
    assert.equal(reused.json().error.details.code, 'REVIEW_IDEMPOTENCY_KEY_REUSED');

    // The same key from another author is a separate namespace (unique per project + author).
    const otherAuthor = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { ...base, body: '编辑自己的草稿' } });
    assert.equal(otherAuthor.statusCode, 201, otherAuthor.body);
    assert.equal(otherAuthor.json().replayed, false);
    assert.notEqual(otherAuthor.json().annotation.id, firstBody.annotation.id);

    // Validation: a blank or oversized key is refused before any write.
    const blankKey = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { ...base, clientAnnotationId: '   ', body: '新内容' } });
    assert.equal(blankKey.statusCode, 400, blankKey.body);
    assert.equal(blankKey.json().error.details.field, 'clientAnnotationId');
    const longKey = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { ...base, clientAnnotationId: 'k'.repeat(201), body: '新内容' } });
    assert.equal(longKey.statusCode, 400, longKey.body);

    // Without a client key (web) the response is still 201 / replayed false and the field is null.
    const plain = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot.id, candidateId: cand, sourceFrame: 9, body: '网页批注' } });
    assert.equal(plain.statusCode, 201, plain.body);
    assert.equal(plain.json().replayed, false);
    assert.equal(plain.json().annotation.clientAnnotationId, null);
  } finally {
    await cleanup();
  }
});

test('P4-04 offline: a draft pinned to an old candidate version is refused with 409 REVIEW_VERSION_CHANGED and never re-anchored', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'offveralice', { password: 'offveralice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'offveralice', 'offveralice-pass-1');
    const bob = await createUserViaApi(inject, 'offverbob', { password: 'offverbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'offverbob', 'offverbob-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '离线版本项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...auth(bobAuth.token), ...(opts.headers ?? {}) } });
    const shot = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '灯塔', shotNo: 1, durationFrames: 100 } })).json();
    const { route } = await addImageChannel(inject);
    const gen1 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '灯塔 V1', candidates: 1, route, shotId: shot.id } })).json();
    const v1 = gen1.candidates[0].id;
    await markCandidateReady(db, project.id, v1);

    // The offline draft pins V1 as the latest version. Then the shot gets V2.
    const gen2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '灯塔 V2', candidates: 1, route, shotId: shot.id } })).json();
    const v2 = gen2.candidates[0].id;
    await markCandidateReady(db, project.id, v2);

    // Stale latest-version guard on annotation -> 409, nothing written, draft can be retried later.
    const staleAnn = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot.id, candidateId: v1, sourceFrame: 5, body: '离线批注 V1', expectedCandidateVersion: 1, expectedLatestCandidateVersion: 1, clientAnnotationId: 'draft-ver-ann' } });
    assert.equal(staleAnn.statusCode, 409, staleAnn.body);
    assert.equal(staleAnn.json().error.details.code, 'REVIEW_VERSION_CHANGED');
    assert.equal(staleAnn.json().error.details.expectedLatestCandidateVersion, 1);
    assert.equal(staleAnn.json().error.details.currentLatestCandidateVersion, 2);
    const afterStale = (await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/review' })).json();
    assert.equal(afterStale.annotations.length, 0, 'a refused offline draft is not stored');

    // A revised latest-version guard succeeds and keeps the annotation pinned to the candidate it names (v1).
    const acceptedAnn = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot.id, candidateId: v1, sourceFrame: 5, body: '离线批注 V1', expectedCandidateVersion: 1, expectedLatestCandidateVersion: 2, clientAnnotationId: 'draft-ver-ann' } });
    assert.equal(acceptedAnn.statusCode, 201, acceptedAnn.body);
    assert.equal(acceptedAnn.json().annotation.candidateVersion, 1, 'the annotation stays on the version it was written against');
    // The same key still replays after the version guard changed.
    const replayAfterRevise = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot.id, candidateId: v1, sourceFrame: 5, body: '离线批注 V1', expectedCandidateVersion: 1, expectedLatestCandidateVersion: 2, clientAnnotationId: 'draft-ver-ann' } });
    assert.equal(replayAfterRevise.statusCode, 200, replayAfterRevise.body);
    assert.equal(replayAfterRevise.json().replayed, true);

    // Candidate version guard: wrong expectedCandidateVersion is a 409 before any write.
    const staleCand = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot.id, candidateId: v2, sourceFrame: 0, body: '标错版本', expectedCandidateVersion: 1 } });
    assert.equal(staleCand.statusCode, 409, staleCand.body);
    assert.equal(staleCand.json().error.details.code, 'REVIEW_VERSION_CHANGED');
    assert.equal(staleCand.json().error.details.currentCandidateVersion, 2);

    // Non-positive guards are validation errors, not 409s.
    const badGuard = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot.id, candidateId: v2, sourceFrame: 0, body: '非法版本', expectedCandidateVersion: 0 } });
    assert.equal(badGuard.statusCode, 400, badGuard.body);
    assert.equal(badGuard.json().error.details.field, 'expectedCandidateVersion');

    // Decision idempotency + version guard.
    const decBase = { candidateId: v2, decision: 'approved', expectedAdoptionId: null, expectedCandidateVersion: 2, expectedLatestCandidateVersion: 2, clientDecisionId: 'draft-dec-1' };
    const decFirst = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot.id + '/review-decisions', payload: decBase });
    assert.equal(decFirst.statusCode, 201, decFirst.body);
    assert.equal(decFirst.json().replayed, false);
    assert.equal(decFirst.json().decision.clientDecisionId, 'draft-dec-1');
    const decRetry = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot.id + '/review-decisions', payload: decBase });
    assert.equal(decRetry.statusCode, 200, decRetry.body);
    assert.equal(decRetry.json().replayed, true);
    assert.equal(decRetry.json().decision.id, decFirst.json().decision.id);
    assert.deepEqual(decRetry.json().notificationIds, []);
    const reusedDec = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot.id + '/review-decisions', payload: { ...decBase, decision: 'rejected', reason: '换结论' } });
    assert.equal(reusedDec.statusCode, 409, reusedDec.body);
    assert.equal(reusedDec.json().error.details.code, 'REVIEW_IDEMPOTENCY_KEY_REUSED');
    const staleDecVersion = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot.id + '/review-decisions', payload: { candidateId: v2, decision: 'approved', expectedCandidateVersion: 1, clientDecisionId: 'draft-dec-2' } });
    assert.equal(staleDecVersion.statusCode, 409, staleDecVersion.body);
    assert.equal(staleDecVersion.json().error.details.code, 'REVIEW_VERSION_CHANGED');
    assert.equal(staleDecVersion.json().error.details.expectedCandidateVersion, 1);
    const state = (await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/review' })).json();
    assert.equal(state.decisions.length, 1, 'replays and refused drafts never add decision rows');
  } finally {
    await cleanup();
  }
});
