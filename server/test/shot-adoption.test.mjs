import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';

/**
 * P3-07 professional mode backend: shot-linked generations and the append-only adoption pointer.
 * Preview is a client-only selection; adopting a ready candidate appends a pointer row while all
 * candidates and earlier pointers stay intact.
 */
const VERIFIED_AT = '2026-12-29T08:00:00.000Z';
const auth = (token) => ({ authorization: 'Bearer ' + token });

async function addImageChannel(inject) {
  const ch = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'pro-' + Math.random().toString(36).slice(2, 7), protocol: 'mock_vendor', baseUrl: 'https://image.vendor.example.com', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-pro-' + Math.random().toString(36).slice(2, 10) },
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
  return { channelId: channel.id, route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } };
}

/** Marks one pending candidate ready by registering its immutable file + media object (worker mirror). */
async function markCandidateReady(db, projectId, candidateId, index) {
  const bytes = Buffer.from('IMG:' + candidateId);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const fileId = 'file-' + candidateId;
  const mediaId = 'media-' + candidateId;
  await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image/png', ?, ?, ?)", [fileId, projectId, 'image-' + index + '.png', 'projects/' + projectId + '/jobs/' + checksum + '.bin', bytes.length, checksum]);
  await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, projectId, fileId, bytes.length, checksum]);
  await db.query("UPDATE image_candidate SET status = 'ready', media_object_id = ?, file_id = ?, checksum = ?, content_type = 'image/png', byte_size = ?, completed_at = ? WHERE id = ?", [mediaId, fileId, checksum, bytes.length, new Date().toISOString(), candidateId]);
}

test('P3-07 adoption: pointer is append-only, preview never writes, conflicts are explicit', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'proalice', { password: 'proalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'proalice', 'proalice-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '专业模式项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });

    const shot1 = (await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '雾中海岬', shotNo: 1, shotSize: 'wide', cameraMove: 'static', durationFrames: 120 } })).json();
    const shot2 = (await inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '灯塔亮起', shotNo: 2 } })).json();
    const { route } = await addImageChannel(inject);

    // A generation linked to shot1 with two variants; unlinked generation cannot be adopted by any shot.
    const gen1 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '雾港全景，灯塔', candidates: 2, route, shotId: shot1.id } })).json();
    assert.equal(gen1.candidates.length, 2);
    const gen2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '灯塔第二次亮起', candidates: 1, route, shotId: shot1.id } })).json();
    const loose = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '未关联镜头', candidates: 1, route } })).json();
    const missingShot = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: 'x', route, shotId: 'no-such-shot' } });
    assert.equal(missingShot.statusCode, 404);
    assert.equal(missingShot.json().error.details.code, 'SHOT_NOT_FOUND');

    // Before any candidate is ready: both shot1 generations are pending and nothing is adopted.
    const proBefore = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/pro-shots' });
    assert.equal(proBefore.statusCode, 200, proBefore.body);
    const s1Before = proBefore.json().shots.find((s) => s.shotId === shot1.id);
    assert.equal(s1Before.current, null);
    assert.equal(s1Before.candidates.length, 3);
    assert.ok(s1Before.candidates.every((c) => c.reviewState === 'pending'));
    assert.deepEqual(s1Before.counts, { total: 3, ready: 0, pending: 3, failed: 0, adopted: 0, unsaved: 0 });
    // Unlinked generation is not part of any shot's history.
    assert.equal(proBefore.json().shots.every((s) => s.candidates.every((c) => c.generationId !== loose.id)), true);
    // Version numbers increase in creation order: V1 = gen1, V2 = gen2.
    assert.deepEqual(Array.from(new Set(s1Before.candidates.map((c) => c.version))), [1, 2]);

    // A pending candidate cannot be adopted.
    const early = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: gen1.candidates[0].id } });
    assert.equal(early.statusCode, 400, early.body);
    assert.equal(early.json().error.details.code, 'CANDIDATE_NOT_READY');

    await markCandidateReady(db, project.id, gen1.candidates[0].id, 0);
    await markCandidateReady(db, project.id, gen1.candidates[1].id, 1);
    await markCandidateReady(db, project.id, gen2.candidates[0].id, 0);

    // Reading the pro table is not adoption: a ready candidate is still pending review, pointer null.
    const proReady = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/pro-shots' });
    const s1Ready = proReady.json().shots.find((s) => s.shotId === shot1.id);
    assert.equal(s1Ready.current, null, 'preview/read never writes an adoption');
    assert.equal(s1Ready.candidates.find((c) => c.id === gen1.candidates[0].id).reviewState, 'pending');
    assert.deepEqual(s1Ready.counts, { total: 3, ready: 3, pending: 0, failed: 0, adopted: 0, unsaved: 3 });

    // A candidate from a generation not linked to shot2 is refused for shot2.
    const wrongShot = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot2.id + '/adoption', payload: { candidateId: gen1.candidates[0].id } });
    assert.equal(wrongShot.statusCode, 400, wrongShot.body);
    assert.equal(wrongShot.json().error.details.code, 'CANDIDATE_NOT_IN_SHOT');
    // The loose generation's candidate is refused for shot1.
    await markCandidateReady(db, project.id, loose.candidates[0].id, 0);
    const looseAdopt = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: loose.candidates[0].id } });
    assert.equal(looseAdopt.statusCode, 400, looseAdopt.body);
    assert.equal(looseAdopt.json().error.details.code, 'CANDIDATE_NOT_IN_SHOT');

    // Adopt gen1 candidate 0 as the first pointer.
    const adopt1 = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: gen1.candidates[0].id, note: '第一版可用' } });
    assert.equal(adopt1.statusCode, 201, adopt1.body);
    const first = adopt1.json();
    assert.equal(first.adoption.candidateId, gen1.candidates[0].id);
    assert.equal(first.adoption.sequence, 1);
    assert.equal(first.adoption.previousAdoptionId, null);
    assert.equal(first.previous, null);
    assert.equal(first.state.current.id, first.adoption.id);
    const adoptedCand = first.state.candidates.find((c) => c.id === gen1.candidates[0].id);
    assert.equal(adoptedCand.reviewState, 'adopted');
    assert.equal(first.state.candidates.find((c) => c.id === gen1.candidates[1].id).reviewState, 'pending');
    assert.equal(first.state.candidates.find((c) => c.id === gen2.candidates[0].id).reviewState, 'pending');
    assert.equal(first.state.counts.adopted, 1);
    assert.equal(first.state.counts.unsaved, 2);

    // Adopting the same candidate again is refused rather than appending duplicate history.
    const again = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: gen1.candidates[0].id } });
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(again.json().error.details.code, 'ADOPTION_UNCHANGED');

    // A stale expectedAdoptionId refuses the switch; the right one succeeds and appends sequence 2.
    const stale = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: gen2.candidates[0].id, expectedAdoptionId: 'someone-else' } });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.details.code, 'ADOPTION_CONFLICT');
    const adopt2 = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: gen2.candidates[0].id, expectedAdoptionId: first.adoption.id } });
    assert.equal(adopt2.statusCode, 201, adopt2.body);
    const second = adopt2.json();
    assert.equal(second.adoption.sequence, 2);
    assert.equal(second.adoption.previousAdoptionId, first.adoption.id);
    assert.equal(second.previous.candidateId, gen1.candidates[0].id);
    assert.equal(second.state.history.length, 2);
    assert.equal(second.state.history[0].candidateId, gen1.candidates[0].id, 'old pointer row stays untouched');
    assert.equal(second.state.history[0].id, first.adoption.id);
    assert.equal(second.state.candidates.find((c) => c.id === gen1.candidates[0].id).reviewState, 'replaced', 'the old adopted candidate is now replaced, not pending');
    assert.equal(second.state.candidates.find((c) => c.id === gen2.candidates[0].id).reviewState, 'adopted');

    // Adopting an older candidate back is allowed and appends sequence 3 (pointer moves, history stays).
    const back = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', payload: { candidateId: gen1.candidates[0].id } });
    assert.equal(back.statusCode, 201, back.body);
    assert.equal(back.json().adoption.sequence, 3);
    assert.equal(back.json().state.history.length, 3);
    assert.equal(back.json().state.candidates.find((c) => c.id === gen2.candidates[0].id).reviewState, 'replaced');

    // Reviewer can read the state but cannot adopt; an outsider cannot read the pro table.
    const bob = await createUserViaApi(inject, 'probob', { password: 'probob-pass-1' });
    const bobAuth = await loginViaApi(app, 'probob', 'probob-pass-1');
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const readAsBob = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', headers: auth(bobAuth.token) });
    assert.equal(readAsBob.statusCode, 200, readAsBob.body);
    assert.equal(readAsBob.json().history.length, 3);
    const adoptAsBob = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots/' + shot1.id + '/adoption', headers: auth(bobAuth.token), payload: { candidateId: gen1.candidates[1].id } });
    assert.equal(adoptAsBob.statusCode, 403);
    const carol = await createUserViaApi(inject, 'procarol', { password: 'procarol-pass-1' });
    const carolAuth = await loginViaApi(app, 'procarol', 'procarol-pass-1');
    void carol;
    const outsider = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/pro-shots', headers: auth(carolAuth.token) });
    assert.equal(outsider.statusCode, 403);

    // Schema refuses rewriting or deleting any adoption row.
    await assert.rejects(() => db.query("UPDATE shot_adoption SET candidate_id = 'x' WHERE id = ?", [first.adoption.id]), /append-only|immutable/i);
    await assert.rejects(() => db.query('DELETE FROM shot_adoption WHERE id = ?', [first.adoption.id]), /append-only|immutable/i);
    await assert.rejects(() => db.query('DELETE FROM shot_generation WHERE shot_id = ?', [shot1.id]), /append-only|immutable/i);
  } finally {
    await cleanup();
  }
});
