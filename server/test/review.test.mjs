import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';

/**
 * P3-10 review: reviewer assignments, version-pinned annotations, append-only decisions, stale
 * version conflicts and symbolic notifications. An annotation or decision always records the
 * exact candidate version and the adoption pointer it was written against; once the pointer
 * moves, a stale expectedAdoptionId is refused with 409 REVIEW_VERSION_CHANGED.
 */
const VERIFIED_AT = '2026-12-29T08:00:00.000Z';
const auth = (token) => ({ authorization: 'Bearer ' + token });

async function addImageChannel(inject) {
  const ch = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'rev-' + Math.random().toString(36).slice(2, 7), protocol: 'mock_vendor', baseUrl: 'https://rev.vendor.example.com', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-rev-' + Math.random().toString(36).slice(2, 10) },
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
  const bytes = Buffer.from('REV:' + candidateId);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const fileId = 'file-' + candidateId;
  const mediaId = 'media-' + candidateId;
  await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image/png', ?, ?, ?)", [fileId, projectId, 'frame.png', 'projects/' + projectId + '/jobs/' + checksum + '.bin', bytes.length, checksum]);
  await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, projectId, fileId, bytes.length, checksum]);
  await db.query("UPDATE image_candidate SET status = 'ready', media_object_id = ?, file_id = ?, checksum = ?, content_type = 'image/png', byte_size = ?, completed_at = ? WHERE id = ?", [mediaId, fileId, checksum, bytes.length, new Date().toISOString(), candidateId]);
}

test('P3-10 review: assignments pin a version, annotations anchor it, decisions go stale on pointer move, notifications stay symbolic', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'revalice', { password: 'revalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'revalice', 'revalice-pass-1');
    const bob = await createUserViaApi(inject, 'revbob', { password: 'revbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'revbob', 'revbob-pass-1');
    const carol = await createUserViaApi(inject, 'revcarol', { password: 'revcarol-pass-1' });
    const dave = await createUserViaApi(inject, 'revdave', { password: 'revdave-pass-1' });
    const daveAuth = await loginViaApi(app, 'revdave', 'revdave-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '审片项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + carol.id, payload: { role: 'reviewer' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...auth(bobAuth.token), ...(opts.headers ?? {}) } });
    const asDave = (opts) => app.inject({ ...opts, headers: { ...auth(daveAuth.token), ...(opts.headers ?? {}) } });

    const shot1 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '雾中海岬', shotNo: 1, durationFrames: 120 } })).json();
    const shot2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '灯塔亮起', shotNo: 2, durationFrames: 100 } })).json();
    const { route } = await addImageChannel(inject);
    const gen1 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '雾港全景', candidates: 2, route, shotId: shot1.id } })).json();
    const gen2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '雾港第二版', candidates: 1, route, shotId: shot1.id } })).json();
    const c10 = gen1.candidates[0].id;
    const c11 = gen1.candidates[1].id;
    const c20 = gen2.candidates[0].id;

    // --- Permissions and validation before any candidate is ready.
    const outsiderGet = await asDave({ method: 'GET', url: '/v1/projects/' + project.id + '/review' });
    assert.equal(outsiderGet.statusCode, 403);
    assert.equal(outsiderGet.json().error.code, 'FORBIDDEN');
    const reviewerAssign = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-assignments', payload: { candidateId: c10, assigneeUserId: bob.id } });
    assert.equal(reviewerAssign.statusCode, 403, reviewerAssign.body);
    const missingShot = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/no-shot/review-assignments', payload: { candidateId: c10, assigneeUserId: bob.id } });
    assert.equal(missingShot.statusCode, 404);
    assert.equal(missingShot.json().error.details.code, 'SHOT_NOT_FOUND');
    const pendingAssign = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-assignments', payload: { candidateId: c10, assigneeUserId: bob.id } });
    assert.equal(pendingAssign.statusCode, 400, pendingAssign.body);
    assert.equal(pendingAssign.json().error.details.code, 'CANDIDATE_NOT_READY');
    await markCandidateReady(db, project.id, c10);
    await markCandidateReady(db, project.id, c11);
    await markCandidateReady(db, project.id, c20);
    const wrongShot = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot2.id + '/review-assignments', payload: { candidateId: c10, assigneeUserId: bob.id } });
    assert.equal(wrongShot.statusCode, 400);
    assert.equal(wrongShot.json().error.details.code, 'CANDIDATE_NOT_IN_SHOT');
    const nonMember = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-assignments', payload: { candidateId: c10, assigneeUserId: dave.id } });
    assert.equal(nonMember.statusCode, 400);
    assert.equal(nonMember.json().error.details.code, 'REVIEW_ASSIGNEE_NOT_MEMBER');
    const badBody = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot1.id, candidateId: c10, sourceFrame: 1, body: '   ' } });
    assert.equal(badBody.statusCode, 400);
    assert.equal(badBody.json().error.details.code, 'REVIEW_INVALID');
    assert.equal(badBody.json().error.details.field, 'body');
    const badScope = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'timeline', body: 'x' } });
    assert.equal(badScope.statusCode, 400);
    assert.equal(badScope.json().error.details.code, 'REVIEW_INVALID');

    // --- Alice (editor) assigns Bob to V1 of shot1. Bob gets a symbolic notification.
    const assign1 = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-assignments', payload: { candidateId: c10, assigneeUserId: bob.id, note: '先看这一版' } });
    assert.equal(assign1.statusCode, 201, assign1.body);
    const a1 = assign1.json();
    assert.equal(a1.assignment.candidateId, c10);
    assert.equal(a1.assignment.candidateVersion, 1);
    assert.equal(a1.assignment.assigneeUserId, bob.id);
    assert.equal(a1.assignment.assigneeUsername, 'revbob');
    assert.equal(a1.assignment.sequence, 1);
    assert.equal(a1.notified, true);
    assert.equal(a1.assignments.length, 1);

    const bobInbox = await asBob({ method: 'GET', url: '/v1/notifications' });
    assert.equal(bobInbox.statusCode, 200, bobInbox.body);
    assert.equal(bobInbox.json().unread, 1);
    const assignedNote = bobInbox.json().notifications[0];
    assert.equal(assignedNote.kind, 'review.assigned');
    assert.equal(assignedNote.payload.shotId, shot1.id);
    assert.equal(assignedNote.payload.candidateId, c10);
    assert.equal(assignedNote.payload.candidateVersion, 1);
    assert.equal(assignedNote.payload.adoptionId, null);
    assert.equal(assignedNote.payload.note, undefined, 'notification payload never carries the assignment note text');
    assert.equal(assignedNote.readAt, null);

    // --- Bob annotates V1 of the candidate; Alice (owner/editor recipient) and Carol get notified, Bob does not notify himself.
    const ann1 = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot1.id, candidateId: c10, sourceFrame: 12, body: '这里要重新打光', blocking: true, expectedAdoptionId: null } });
    assert.equal(ann1.statusCode, 201, ann1.body);
    const a1n = ann1.json();
    assert.equal(a1n.annotation.scope, 'candidate');
    assert.equal(a1n.annotation.candidateId, c10);
    assert.equal(a1n.annotation.candidateVersion, 1);
    assert.equal(a1n.annotation.sourceFrame, 12);
    assert.equal(a1n.annotation.body, '这里要重新打光');
    assert.equal(a1n.annotation.blocking, true);
    assert.equal(a1n.annotation.stale, false);
    assert.equal(a1n.annotation.currentCandidateVersion, 1);
    assert.equal(a1n.annotation.candidateAdopted, false);
    assert.equal(a1n.notificationIds.length, 2, 'the project owner (admin) and the editor Alice are told; Bob the author is not');
    const aliceInbox = (await asAlice({ method: 'GET', url: '/v1/notifications' })).json();
    const annNote = aliceInbox.notifications.find((n) => n.kind === 'review.annotated');
    assert.ok(annNote, 'editor receives review.annotated');
    assert.equal(annNote.actorUserId, bob.id);
    assert.equal(annNote.payload.shotId, shot1.id);
    assert.equal(annNote.payload.annotationId, a1n.annotation.id);
    assert.equal(annNote.payload.body, undefined, 'notification payload never carries annotation text');
    assert.equal(annNote.payload.sourceFrame, 12);

    // Frame bounds and candidate membership are enforced.
    const outOfRange = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot1.id, candidateId: c10, sourceFrame: 120, body: '越界' } });
    assert.equal(outOfRange.statusCode, 400);
    assert.equal(outOfRange.json().error.details.code, 'REVIEW_INVALID');
    assert.equal(outOfRange.json().error.details.field, 'sourceFrame');
    const negativeFrame = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot1.id, candidateId: c10, sourceFrame: -1, body: '负帧' } });
    assert.equal(negativeFrame.statusCode, 400);
    const candidateNotInShot = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot2.id, candidateId: c10, sourceFrame: 0, body: '错镜' } });
    assert.equal(candidateNotInShot.statusCode, 400);
    assert.equal(candidateNotInShot.json().error.details.code, 'CANDIDATE_NOT_IN_SHOT');

    // --- Cut annotation is anchored to the revision and sequence frame.
    const rev = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { fpsNum: 25, fpsDen: 1, clips: [{ key: 'a', shotId: shot1.id, candidateId: c10, durationFrames: 120 }, { key: 'b', shotId: shot2.id, durationFrames: 100 }] } })).json();
    assert.equal(rev.totalFrames, 220);
    const cutAnn = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'cut', cutRevisionId: rev.id, sequenceFrame: 30, body: '第二镜切入太早' } });
    assert.equal(cutAnn.statusCode, 201, cutAnn.body);
    const cutRecord = cutAnn.json().annotation;
    assert.equal(cutRecord.scope, 'cut');
    assert.equal(cutRecord.cutRevisionId, rev.id);
    assert.equal(cutRecord.cutRevisionNo, 1);
    assert.equal(cutRecord.sequenceFrame, 30);
    assert.equal(cutRecord.shotId, null);
    assert.equal(cutRecord.stale, false);
    assert.equal(cutRecord.ord, 2);
    const cutOutOfRange = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'cut', cutRevisionId: rev.id, sequenceFrame: 220, body: '越界' } });
    assert.equal(cutOutOfRange.statusCode, 400);
    assert.equal(cutOutOfRange.json().error.details.code, 'REVIEW_INVALID');
    const cutMissing = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'cut', cutRevisionId: 'no-rev', sequenceFrame: 0, body: 'x' } });
    assert.equal(cutMissing.statusCode, 404);
    assert.equal(cutMissing.json().error.details.code, 'CUT_REVISION_NOT_FOUND');

    // --- Bob (reviewer role) rejects V1 with a reason. Reject without reason is refused.
    const noReason = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c10, decision: 'rejected' } });
    assert.equal(noReason.statusCode, 400);
    assert.equal(noReason.json().error.details.code, 'REVIEW_INVALID');
    assert.equal(noReason.json().error.details.field, 'reason');
    const badDecision = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c10, decision: 'maybe' } });
    assert.equal(badDecision.statusCode, 400);
    const reject1 = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c10, decision: 'rejected', reason: '光源方向反了', expectedAdoptionId: null } });
    assert.equal(reject1.statusCode, 201, reject1.body);
    const d1 = reject1.json();
    assert.equal(d1.decision.decision, 'rejected');
    assert.equal(d1.decision.reason, '光源方向反了');
    assert.equal(d1.decision.candidateVersion, 1);
    assert.equal(d1.decision.adoptionId, null);
    assert.equal(d1.decision.sequence, 1);
    assert.equal(d1.decision.stale, false);
    assert.equal(d1.state.needsRecheck, false);
    assert.equal(d1.state.annotationCount, 1, 'the cut annotation does not belong to the shot');
    assert.equal(d1.state.blockingAnnotationCount, 1);
    assert.equal(d1.notificationIds.length, 2, 'the owner and the editor are told about the decision; the reviewer who made it is not');
    const aliceNotes = (await asAlice({ method: 'GET', url: '/v1/notifications' })).json();
    const decidedNote = aliceNotes.notifications.find((n) => n.kind === 'review.decided');
    assert.ok(decidedNote);
    assert.equal(decidedNote.payload.decision, 'rejected');
    assert.equal(decidedNote.payload.reason, undefined, 'notification payload never carries the decision reason text');

    // --- Alice adopts c10. Bob is told the version changed (still symbolic).
    const adopt1 = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: c10 } });
    assert.equal(adopt1.statusCode, 201, adopt1.body);
    const ptr1 = adopt1.json().adoption.id;
    const bobAfterAdopt = (await asBob({ method: 'GET', url: '/v1/notifications?unreadOnly=true' })).json();
    const changed = bobAfterAdopt.notifications.find((n) => n.kind === 'review.version_changed');
    assert.ok(changed, 'assignee is told about the adoption pointer move');
    assert.equal(changed.payload.candidateId, c10);
    assert.equal(changed.payload.candidateVersion, 1);

    // --- Bob approves c10 against the pointer he now sees. The earlier rejection stays in history.
    const approve1 = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c10, decision: 'approved', expectedAdoptionId: ptr1 } });
    assert.equal(approve1.statusCode, 201, approve1.body);
    const ap1 = approve1.json();
    assert.equal(ap1.decision.adoptionId, ptr1);
    assert.equal(ap1.decision.sequence, 2);
    assert.deepEqual(ap1.decisions.map((d) => d.decision), ['rejected', 'approved'], 'older decisions stay untouched');
    assert.equal(ap1.state.latestDecision.id, ap1.decision.id);

    // An annotation written against the current pointer is fresh and candidateAdopted is true.
    const ann2 = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot1.id, candidateId: c10, sourceFrame: 40, body: '采纳后复看', expectedAdoptionId: ptr1 } });
    assert.equal(ann2.statusCode, 201, ann2.body);
    assert.equal(ann2.json().annotation.candidateAdopted, true);
    assert.equal(ann2.json().annotation.stale, false);
    // A stale expectedAdoptionId (null when the pointer is now ptr1) is a 409.
    const staleAnn = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/review/annotations', payload: { scope: 'candidate', shotId: shot1.id, candidateId: c10, sourceFrame: 41, body: '旧版批注', expectedAdoptionId: null } });
    assert.equal(staleAnn.statusCode, 409, staleAnn.body);
    assert.equal(staleAnn.json().error.details.code, 'REVIEW_VERSION_CHANGED');
    assert.equal(staleAnn.json().error.details.currentAdoptionId, ptr1);
    assert.equal(staleAnn.json().error.details.expectedAdoptionId, null);

    // --- Alice reassigns Bob to V2 (c20); sequence grows and V2 candidateVersion is 2.
    const assign2 = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-assignments', payload: { candidateId: c20, assigneeUserId: bob.id } });
    assert.equal(assign2.statusCode, 201, assign2.body);
    assert.equal(assign2.json().assignment.candidateVersion, 2);
    assert.equal(assign2.json().assignment.sequence, 2);
    assert.equal(assign2.json().assignments.length, 2);

    // Self-assignment by Alice does not notify Alice.
    const genS2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '灯塔近景', candidates: 1, route, shotId: shot2.id } })).json();
    await markCandidateReady(db, project.id, genS2.candidates[0].id);
    const selfAssign = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot2.id + '/review-assignments', payload: { candidateId: genS2.candidates[0].id, assigneeUserId: alice.id } });
    assert.equal(selfAssign.statusCode, 201, selfAssign.body);
    assert.equal(selfAssign.json().notified, false, 'assigning yourself sends no notification');

    // --- Alice moves the pointer to c20 (V2). Decisions and annotations pinned to c10 go stale,
    // and a stale decision for c10 with the old pointer is refused with 409 REVIEW_VERSION_CHANGED.
    const adopt2 = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: c20, expectedAdoptionId: ptr1 } });
    assert.equal(adopt2.statusCode, 201, adopt2.body);
    const ptr2 = adopt2.json().adoption.id;
    const staleDecision = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c10, decision: 'approved', expectedAdoptionId: ptr1 } });
    assert.equal(staleDecision.statusCode, 409, staleDecision.body);
    assert.equal(staleDecision.json().error.details.code, 'REVIEW_VERSION_CHANGED');
    assert.equal(staleDecision.json().error.details.expectedAdoptionId, ptr1);
    assert.equal(staleDecision.json().error.details.currentAdoptionId, ptr2);
    assert.equal(staleDecision.json().error.details.currentCandidateId, c20);
    // A stale pointer expecting null when the pointer has moved to another candidate is also refused.
    const staleNullDecision = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c10, decision: 'approved', expectedAdoptionId: null } });
    assert.equal(staleNullDecision.statusCode, 409, staleNullDecision.body);
    assert.equal(staleNullDecision.json().error.details.code, 'REVIEW_VERSION_CHANGED');
    // A decision for the newly adopted c20 with ptr2 succeeds.
    const approve2 = await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/review-decisions', payload: { candidateId: c20, decision: 'approved', expectedAdoptionId: ptr2 } });
    assert.equal(approve2.statusCode, 201, approve2.body);

    // --- Whole-project review state: stale flags, counts, candidate summaries.
    const stateRes = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/review' });
    assert.equal(stateRes.statusCode, 200, stateRes.body);
    const state = stateRes.json();
    assert.equal(state.projectId, project.id);
    const s1 = state.shots.find((s) => s.shotId === shot1.id);
    assert.equal(s1.shotNo, 1);
    assert.equal(s1.assignment.candidateId, c20, 'latest assignment is the current reviewer pointer');
    assert.equal(s1.assignments.length, 2);
    assert.equal(s1.adoptionId, ptr2);
    assert.equal(s1.adoptedCandidateId, c20);
    assert.equal(s1.adoptedCandidateVersion, 2);
    assert.equal(s1.latestDecision.candidateId, c20);
    assert.equal(s1.needsRecheck, false);
    assert.equal(s1.annotationCount, 2);
    assert.equal(s1.blockingAnnotationCount, 1);
    const oldDecision = s1.decisions.find((d) => d.candidateId === c10 && d.decision === 'rejected');
    assert.equal(oldDecision.stale, true, 'a decision pinned to an earlier candidate is stale after the pointer moved');
    const oldAnn = state.annotations.find((a) => a.id === a1n.annotation.id);
    assert.equal(oldAnn.stale, true, 'a candidate annotation pinned to the earlier candidate is stale');
    assert.equal(oldAnn.candidateAdopted, false);
    assert.equal(oldAnn.currentCandidateVersion, 1);
    const freshAnn = state.annotations.find((a) => a.id === ann2.json().annotation.id);
    assert.equal(freshAnn.stale, true, 'c10 annotation is stale once c20 is adopted');
    assert.equal(state.annotations.find((a) => a.id === cutRecord.id).stale, false, 'cut annotations never go stale');
    assert.equal(state.annotations.length, 3);
    assert.equal(state.counts.assignments, 3);
    assert.equal(state.counts.annotations, 3);
    assert.equal(state.counts.blockingAnnotations, 1);
    assert.equal(state.counts.decisions, 3);
    assert.equal(state.counts.needsRecheck, 0);
    const cand20 = state.candidates.find((c) => c.candidateId === c20);
    assert.equal(cand20.version, 2);
    assert.equal(cand20.adopted, true);
    assert.equal(cand20.needsRecheck, false);
    const cand10 = state.candidates.find((c) => c.candidateId === c10);
    assert.equal(cand10.version, 1);
    assert.equal(cand10.adopted, false);
    assert.equal(cand10.annotationCount, 2);
    assert.equal(cand10.blockingAnnotationCount, 1);
    const s2 = state.shots.find((s) => s.shotId === shot2.id);
    assert.equal(s2.shotNo, 2);
    assert.equal(s2.assignment.assigneeUserId, alice.id);
    assert.equal(s2.annotationCount, 0);
    assert.equal(s2.adoptionId, null);
    assert.equal(s2.latestDecision, null);

    // --- Project events were appended for every review write.
    const events = (await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/events?limit=100' })).json();
    const types = events.events.map((e) => e.type);
    assert.ok(types.includes('review.assigned'));
    assert.ok(types.includes('review.annotated'));
    assert.ok(types.includes('review.decided'));
    assert.ok(types.filter((t) => t === 'review.assigned').length >= 1);
    assert.ok(types.filter((t) => t === 'review.annotated').length >= 3);

    // --- Notification read semantics: own only, idempotent, read-all.
    const markOther = await asBob({ method: 'POST', url: '/v1/notifications/' + assignedNote.id + '/read' });
    assert.equal(markOther.statusCode, 200);
    assert.equal(markOther.json().alreadyRead, false);
    assert.ok(markOther.json().notification.readAt);
    const markAgain = await asBob({ method: 'POST', url: '/v1/notifications/' + assignedNote.id + '/read' });
    assert.equal(markAgain.statusCode, 200);
    assert.equal(markAgain.json().alreadyRead, true);
    const notMine = await asBob({ method: 'POST', url: '/v1/notifications/' + annNote.id + '/read' });
    assert.equal(notMine.statusCode, 404, 'a notification addressed to someone else is not found');
    assert.equal(notMine.json().error.details.code, 'NOTIFICATION_NOT_FOUND');
    const unreadOnly = await asBob({ method: 'GET', url: '/v1/notifications?unreadOnly=true' });
    assert.ok(unreadOnly.json().notifications.every((n) => n.readAt === null));
    const readAll = await asBob({ method: 'POST', url: '/v1/notifications/read-all' });
    assert.equal(readAll.statusCode, 200);
    assert.ok(readAll.json().marked >= 1);
    assert.equal(readAll.json().unread, 0);
    const afterAll = await asBob({ method: 'GET', url: '/v1/notifications' });
    assert.equal(afterAll.json().unread, 0);
    assert.ok(afterAll.json().notifications.every((n) => n.readAt !== null));
    const badLimit = await asBob({ method: 'GET', url: '/v1/notifications?limit=0' });
    assert.equal(badLimit.statusCode, 400);
    const limitCap = await asBob({ method: 'GET', url: '/v1/notifications?limit=201' });
    assert.equal(limitCap.statusCode, 400);

    // --- Database guards: review rows are append-only; notifications cascade only with project.
    await assert.rejects(() => db.query("UPDATE review_assignment SET note = 'x' WHERE id = ?", [a1.assignment.id]), /append-only/i);
    await assert.rejects(() => db.query('DELETE FROM review_assignment WHERE id = ?', [a1.assignment.id]), /append-only/i);
    await assert.rejects(() => db.query("UPDATE review_annotation SET body = 'x' WHERE id = ?", [a1n.annotation.id]), /append-only/i);
    await assert.rejects(() => db.query('DELETE FROM review_annotation WHERE id = ?', [a1n.annotation.id]), /append-only/i);
    await assert.rejects(() => db.query("UPDATE review_decision SET decision = 'approved' WHERE id = ?", [d1.decision.id]), /append-only/i);
    await assert.rejects(() => db.query('DELETE FROM review_decision WHERE id = ?', [d1.decision.id]), /append-only/i);
    await assert.rejects(() => db.query("UPDATE notification SET kind = 'review.decided' WHERE id = ?", [assignedNote.id]), /append-only/i);
    const readRow = await db.query('SELECT read_at FROM notification_read WHERE notification_id = ?', [assignedNote.id]);
    assert.equal(readRow.rows.length, 1, 'notification_read appended exactly once despite repeated read');
    assert.ok(readRow.rows[0].read_at);
    await assert.rejects(() => db.query('DELETE FROM notification_read WHERE notification_id = ?', [assignedNote.id]), /append-only/i);
  } finally {
    await cleanup();
  }
});
