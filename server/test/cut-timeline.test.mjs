import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, createUserViaApi, loginViaApi } from './helpers.mjs';

/**
 * P3-08 rough cut: append-only cut revisions, clip order independent of shot number, head/tail
 * trims, explicit shortage resolution, clip vs sequence subtitle cues, SRT and media manifest.
 */
const VERIFIED_AT = '2026-12-29T08:00:00.000Z';
const auth = (token) => ({ authorization: 'Bearer ' + token });

async function addImageChannel(inject) {
  const ch = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: { name: 'cut-' + Math.random().toString(36).slice(2, 7), protocol: 'mock_vendor', baseUrl: 'https://cut.vendor.example.com', region: 'cn', concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-cut-' + Math.random().toString(36).slice(2, 10) },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channel = ch.json();
  const cap = await inject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
    payload: { modelId: 'seedream', modelVersion: '1', operation: 'image.generate', region: 'cn', documentationUrl: 'https://docs.example.com/image', status: 'enabled', lastVerifiedAt: VERIFIED_AT, passedTests: ['text_to_image'], limits: { maxVariants: 2 } },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const cls = await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'seedream:1:image.generate', channelId: channel.id, region: 'cn' } });
  assert.equal(cls.statusCode, 201, cls.body);
  return { route: { channelId: channel.id, modelId: 'seedream', modelVersion: '1', region: 'cn' } };
}

async function markCandidateReady(db, projectId, candidateId) {
  const bytes = Buffer.from('CUT:' + candidateId);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const fileId = 'file-' + candidateId;
  const mediaId = 'media-' + candidateId;
  await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image/png', ?, ?, ?)", [fileId, projectId, 'frame.png', 'projects/' + projectId + '/jobs/' + checksum + '.bin', bytes.length, checksum]);
  await db.query("INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum) VALUES (?, ?, ?, 'original', 'image', 'image/png', ?, ?)", [mediaId, projectId, fileId, bytes.length, checksum]);
  await db.query("UPDATE image_candidate SET status = 'ready', media_object_id = ?, file_id = ?, checksum = ?, content_type = 'image/png', byte_size = ?, completed_at = ? WHERE id = ?", [mediaId, fileId, checksum, bytes.length, new Date().toISOString(), candidateId]);
}

test('P3-08 rough cut: revisions append, trims and cues resolve at export', async () => {
  const ctx = await setupAuthedApp();
  const { app, db, inject, cleanup } = ctx;
  try {
    const alice = await createUserViaApi(inject, 'cutalice', { password: 'cutalice-pass-1' });
    const aliceAuth = await loginViaApi(app, 'cutalice', 'cutalice-pass-1');
    const bob = await createUserViaApi(inject, 'cutbob', { password: 'cutbob-pass-1' });
    const bobAuth = await loginViaApi(app, 'cutbob', 'cutbob-pass-1');
    const carol = await createUserViaApi(inject, 'cutcarol', { password: 'cutcarol-pass-1' });
    const carolAuth = await loginViaApi(app, 'cutcarol', 'cutcarol-pass-1');
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '粗剪项目', template: 'comic_drama' } })).json();
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...auth(aliceAuth.token), ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...auth(bobAuth.token), ...(opts.headers ?? {}) } });
    const asCarol = (opts) => app.inject({ ...opts, headers: { ...auth(carolAuth.token), ...(opts.headers ?? {}) } });

    const shot1 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '雾中海岬', shotNo: 1, durationFrames: 120 } })).json();
    const shot2 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '灯塔亮起', shotNo: 2, durationFrames: 100 } })).json();
    const shot3 = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', payload: { title: '林间小路', shotNo: 3, durationFrames: 200 } })).json();

    // An empty project has no cut yet; an outsider cannot even read it.
    const empty = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/cut' });
    assert.equal(empty.statusCode, 200, empty.body);
    assert.equal(empty.json().revision, null);
    assert.deepEqual(empty.json().revisions, []);
    assert.equal((await asCarol({ method: 'GET', url: '/v1/projects/' + project.id + '/cut' })).statusCode, 403);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/no-such/cut' })).statusCode, 404);

    // A generation linked to shot2 gives the first clip a real ready candidate and file.
    const { route } = await addImageChannel(inject);
    const gen = (await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/image-generations', payload: { operation: 'image.generate', prompt: '灯塔', candidates: 1, route, shotId: shot2.id } })).json();
    const cand = gen.candidates[0];
    await markCandidateReady(db, project.id, cand.id);

    // --- Revision 1: order 2, 1, 3 (shot numbers not in timeline order).
    const rev1res = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      fpsNum: 25, fpsDen: 1, note: '初版',
      clips: [
        { key: 'a', shotId: shot2.id, candidateId: cand.id, durationFrames: 100 },
        { key: 'b', shotId: shot1.id, durationFrames: 120 },
        { key: 'c', shotId: shot3.id, durationFrames: 200 },
      ],
      cues: [
        { scope: 'clip', clipKey: 'a', startFrame: 10, endFrame: 60, text: '灯塔亮了' },
        { scope: 'clip', clipKey: 'b', startFrame: 0, endFrame: 30, text: '海风很大' },
        { scope: 'sequence', startFrame: 90, endFrame: 140, text: '跨镜旁白' },
      ],
    } });
    assert.equal(rev1res.statusCode, 201, rev1res.body);
    const rev1 = rev1res.json();
    assert.equal(rev1.revisionNo, 1);
    assert.equal(rev1.parentRevisionId, null);
    assert.equal(rev1.totalFrames, 420);
    assert.deepEqual(rev1.clips.map((c) => c.shotNo), [2, 1, 3]);
    assert.deepEqual(rev1.clips.map((c) => c.clipOrder), [1, 2, 3]);
    assert.deepEqual(rev1.clips.map((c) => c.targetInFrame), [0, 100, 220]);
    assert.deepEqual(rev1.clips.map((c) => c.targetOutFrame), [100, 220, 420]);
    assert.equal(rev1.clips[0].candidateId, cand.id);
    assert.equal(rev1.cues.length, 3);

    const rev2res = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      parentRevisionId: rev1.id, note: '换顺序',
      clips: [
        { key: 'b', shotId: shot1.id, durationFrames: 120 },
        { key: 'a', shotId: shot2.id, candidateId: cand.id, durationFrames: 100 },
        { key: 'c', shotId: shot3.id, durationFrames: 200 },
      ],
      cues: [
        { scope: 'clip', clipKey: 'a', startFrame: 10, endFrame: 60, text: '灯塔亮了' },
        { scope: 'clip', clipKey: 'b', startFrame: 0, endFrame: 30, text: '海风很大' },
        { scope: 'sequence', startFrame: 90, endFrame: 140, text: '跨镜旁白' },
      ],
    } });
    assert.equal(rev2res.statusCode, 201, rev2res.body);
    const rev2 = rev2res.json();
    assert.equal(rev2.revisionNo, 2);
    assert.equal(rev2.parentRevisionId, rev1.id);
    assert.equal(rev2.fpsNum, 25);
    // Clip order changed but shot numbers stayed with their shots; v1 is untouched.
    assert.deepEqual(rev2.clips.map((c) => c.shotNo), [1, 2, 3]);
    assert.deepEqual(rev2.clips.map((c) => c.clipOrder), [1, 2, 3]);
    const old = await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/cut/revisions/' + rev1.id });
    assert.equal(old.statusCode, 200);
    assert.deepEqual(old.json().clips.map((c) => c.shotNo), [2, 1, 3]);

    // --- Trims: shot3 is 200 frames; ask 40..180 (140 frames) with target 100 -> trimmed head and tail.
    const trim = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      parentRevisionId: rev2.id,
      clips: [
        { key: 'b', shotId: shot1.id, inFrame: 20, outFrame: 110, durationFrames: 90 },
        { key: 'a', shotId: shot2.id, candidateId: cand.id, durationFrames: 100 },
        { key: 'c', shotId: shot3.id, inFrame: 40, outFrame: 120, durationFrames: 100, shortageAction: 'shorten' },
      ],
      cues: [{ scope: 'clip', clipKey: 'b', startFrame: 0, endFrame: 30, text: '海风很大' }],
    } });
    assert.equal(trim.statusCode, 201, trim.body);
    const rev3 = trim.json();
    const c0 = rev3.clips[0];
    assert.deepEqual([c0.inFrame, c0.outFrame, c0.durationFrames, c0.shortageFrames, c0.targetInFrame, c0.targetOutFrame], [20, 110, 90, 0, 0, 90]);
    const c2 = rev3.clips[2];
    assert.deepEqual([c2.inFrame, c2.outFrame, c2.durationFrames, c2.shortageFrames, c2.targetInFrame, c2.targetOutFrame], [40, 120, 80, 20, 190, 270]);

    // --- Shortage: target 150 from a 100 frame source must be resolved explicitly.
    const unresolved = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      clips: [{ shotId: shot2.id, durationFrames: 150 }],
    } });
    assert.equal(unresolved.statusCode, 400, unresolved.body);
    assert.equal(unresolved.json().error.details.code, 'CUT_SHORTAGE_UNRESOLVED');
    assert.equal(unresolved.json().error.details.shortageFrames, 50);
    const hold = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      clips: [{ shotId: shot2.id, durationFrames: 150, shortageAction: 'hold' }],
    } });
    assert.equal(hold.statusCode, 201, hold.body);
    const held = hold.json().clips[0];
    assert.deepEqual([held.inFrame, held.outFrame, held.holdFrames, held.durationFrames, held.shortageFrames, held.targetOutFrame], [0, 100, 50, 150, 50, 150]);
    const shorten = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      clips: [{ shotId: shot2.id, durationFrames: 150, shortageAction: 'shorten' }],
    } });
    assert.equal(shorten.statusCode, 201, shorten.body);
    assert.deepEqual([shorten.json().clips[0].durationFrames, shorten.json().totalFrames], [100, 100]);

    // --- Tampering and validation.
    const stale = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      parentRevisionId: rev1.id, clips: [{ shotId: shot1.id }],
    } });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.details.code, 'CUT_CONFLICT');
    const badClip = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [] } });
    assert.equal(badClip.statusCode, 400);
    const missingShot = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ shotId: 'nope' }] } });
    assert.equal(missingShot.statusCode, 404);
    assert.equal(missingShot.json().error.details.code, 'CUT_SHOT_NOT_FOUND');
    const outOfRange = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ shotId: shot2.id, inFrame: 10, outFrame: 150 }] } });
    assert.equal(outOfRange.statusCode, 400);
    assert.equal(outOfRange.json().error.details.code, 'CUT_TRIM_OUT_OF_RANGE');
    const badCand = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ shotId: shot1.id, candidateId: cand.id }] } });
    assert.equal(badCand.statusCode, 400);
    assert.equal(badCand.json().error.details.code, 'CANDIDATE_NOT_IN_SHOT');
    const badCueClip = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ key: 'a', shotId: shot2.id }], cues: [{ scope: 'clip', clipKey: 'zz', startFrame: 0, endFrame: 10, text: 'x' }] } });
    assert.equal(badCueClip.statusCode, 400);
    assert.equal(badCueClip.json().error.details.code, 'CUT_CUE_CLIP_NOT_FOUND');
    const longCue = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ key: 'a', shotId: shot2.id }], cues: [{ scope: 'clip', clipKey: 'a', startFrame: 0, endFrame: 101, text: 'x' }] } });
    assert.equal(longCue.statusCode, 400);
    assert.equal(longCue.json().error.details.code, 'CUT_CUE_OUT_OF_RANGE');
    const seqCueOut = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ key: 'a', shotId: shot2.id }], cues: [{ scope: 'sequence', startFrame: 0, endFrame: 101, text: 'x' }] } });
    assert.equal(seqCueOut.statusCode, 400);
    assert.equal(seqCueOut.json().error.details.code, 'CUT_CUE_OUT_OF_RANGE');
    const newlineText = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ key: 'a', shotId: shot2.id }], cues: [{ scope: 'sequence', startFrame: 0, endFrame: 50, text: '两行\n字幕' }] } });
    assert.equal(newlineText.statusCode, 400);
    assert.equal(newlineText.json().error.details.code, 'CUT_INVALID');

    // --- Reviewer can read revisions and export files, cannot write.
    const state = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/cut' });
    assert.equal(state.statusCode, 200, state.body);
    assert.equal(state.json().revision.revisionNo, 5);
    assert.equal(state.json().revisions.length, 5);
    assert.equal(state.json().revisions[0].revisionNo, 5);
    assert.equal(state.json().revisions[0].clipCount, 1);
    assert.equal(state.json().revisions[0].cueCount, 0);
    assert.equal((await asBob({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: { clips: [{ shotId: shot1.id }] } })).statusCode, 403);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + project.id + '/cut/revisions/missing' })).statusCode, 404);

    // --- SRT: sequence cue at 90..140 frames and clip cue 10..60 inside clip 'a' which starts at 100.
    const srt = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/cut/revisions/' + rev2.id + '/srt' });
    assert.equal(srt.statusCode, 200, srt.body);
    assert.match(srt.headers['content-type'], /application\/x-subrip/);
    assert.match(srt.headers['content-disposition'], /cut-r2\.srt/);
    const expected = [
      '1\r\n00:00:00,000 --> 00:00:01,200\r\n海风很大\r\n',
      '2\r\n00:00:03,600 --> 00:00:05,600\r\n跨镜旁白\r\n',
      '3\r\n00:00:05,200 --> 00:00:07,200\r\n灯塔亮了\r\n',
    ].join('\r\n');
    assert.equal(srt.body, expected);

    // Clip cues follow the clip: in rev1 clip 'a' (shot2) is first (starts 0), so '灯塔亮了' is 10..60 frames.
    const srt1 = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/cut/revisions/' + rev1.id + '/srt' });
    assert.equal(srt1.statusCode, 200);
    assert.ok(srt1.body.includes('1\r\n00:00:00,400 --> 00:00:02,400\r\n灯塔亮了\r\n'), srt1.body);
    assert.ok(srt1.body.includes('2\r\n00:00:03,600 --> 00:00:05,600\r\n跨镜旁白\r\n'), srt1.body);
    assert.ok(srt1.body.includes('3\r\n00:00:04,000 --> 00:00:05,200\r\n海风很大\r\n'), srt1.body);

    // SRT is exact for 25 fps: frame 1 = 40 ms, frame 25 = 1000 ms, no chained rounding.
    const oneFrame = await asAlice({ method: 'POST', url: '/v1/projects/' + project.id + '/cut/revisions', payload: {
      clips: [{ key: 'a', shotId: shot1.id, durationFrames: 3 }],
      cues: [{ scope: 'sequence', startFrame: 1, endFrame: 3, text: '一帧起' }],
    } });
    assert.equal(oneFrame.statusCode, 201);
    const srtTiny = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/cut/revisions/' + oneFrame.json().id + '/srt' });
    assert.equal(srtTiny.body, '1\r\n00:00:00,040 --> 00:00:00,120\r\n一帧起\r\n', srtTiny.body);

    // --- Media manifest: order, source in/out, used file and checksum.
    const manifest = await asBob({ method: 'GET', url: '/v1/projects/' + project.id + '/cut/revisions/' + rev2.id + '/manifest' });
    assert.equal(manifest.statusCode, 200, manifest.body);
    const m = manifest.json();
    assert.equal(m.revisionNo, 2);
    assert.equal(m.totalFrames, 420);
    assert.equal(m.durationMs, 16800);
    assert.equal(m.fpsNum, 25);
    assert.deepEqual(m.clips.map((c) => c.shotNo), [1, 2, 3]);
    assert.equal(m.clips[1].candidateId, cand.id);
    assert.equal(m.clips[1].fileId, 'file-' + cand.id);
    assert.match(m.clips[1].checksum, /^[0-9a-f]{64}$/);
    assert.equal(m.clips[1].contentType, 'image/png');
    assert.equal(m.clips[0].fileId, null);
    assert.equal(m.cues.length, 3);
    assert.equal(m.cues[0].startMs, 0);
    assert.equal(m.cues[1].startMs, 3600);
    assert.deepEqual(m.cues.map((c) => c.scope), ['clip', 'sequence', 'clip']);

    // --- Database guards: snapshots are append-only and cascade only with the project.
    await assert.rejects(() => db.query("UPDATE cut_revision SET note = 'x' WHERE id = ?", [rev1.id]), /append-only/i);
    await assert.rejects(() => db.query("DELETE FROM cut_revision WHERE id = ?", [rev1.id]), /append-only/i);
    await assert.rejects(() => db.query("DELETE FROM cut_clip WHERE revision_id = ?", [rev1.id]), /append-only/i);
    await assert.rejects(() => db.query("DELETE FROM cut_cue WHERE revision_id = ?", [rev1.id]), /append-only/i);
    // Project-level cascade for the cut tables is asserted in domain-schema.test.mjs (clean p2 project).
  } finally {
    await cleanup();
  }
});
