import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setupAuthedApp, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';

const sha256Base64 = (base64) => createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

test('media API: chunked upload, resume, checksum mismatch, completion and derivatives with permissions', async () => {
  const { db, app, inject, cleanup } = await setupAuthedApp();
  try {
    const project = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '暮色信号', template: 'live_drama', budgetLimit: 100 } })).json();
    const alice = await createUserViaApi(inject, 'alice', { displayName: '剪辑' });
    const bob = await createUserViaApi(inject, 'bob', { displayName: '审片人' });
    const carol = await createUserViaApi(inject, 'carol', { displayName: '路人' });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + bob.id, payload: { role: 'reviewer' } });
    const aliceHeaders = bearer((await loginViaApi(app, 'alice')).token);
    const bobHeaders = bearer((await loginViaApi(app, 'bob')).token);
    const carolHeaders = bearer((await loginViaApi(app, 'carol')).token);
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...aliceHeaders, ...(opts.headers ?? {}) } });
    const asBob = (opts) => app.inject({ ...opts, headers: { ...bobHeaders, ...(opts.headers ?? {}) } });
    const asCarol = (opts) => app.inject({ ...opts, headers: { ...carolHeaders, ...(opts.headers ?? {}) } });
    const base = '/v1/projects/' + project.id;

    // Anonymous is 401; non-members are 403 on every upload and derivative route.
    assert.equal((await app.inject({ method: 'GET', url: base + '/uploads' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: base + '/uploads', payload: { name: 'a.mp4', contentType: 'video/mp4', byteSize: 10 } })).statusCode, 401);
    assert.equal((await asCarol({ method: 'GET', url: base + '/uploads' })).statusCode, 403);
    assert.equal((await asCarol({ method: 'POST', url: base + '/uploads', payload: { name: 'a.mp4', contentType: 'video/mp4', byteSize: 10 } })).statusCode, 403);
    assert.equal((await asCarol({ method: 'GET', url: base + '/uploads/whatever' })).statusCode, 403);
    assert.equal((await asCarol({ method: 'GET', url: base + '/media-objects/whatever/derivatives' })).statusCode, 403);

    // Reviewer reads resume state but cannot create uploads, push parts, complete or add derivatives.
    assert.equal((await asBob({ method: 'GET', url: base + '/uploads' })).statusCode, 200);
    assert.equal((await asBob({ method: 'POST', url: base + '/uploads', payload: { name: 'a.mp4', contentType: 'video/mp4', byteSize: 10 } })).statusCode, 403);

    // Upload plan validation: unknown type and too-large files are rejected.
    const badType = await asAlice({ method: 'POST', url: base + '/uploads', payload: { name: 'virus.exe', contentType: 'application/x-msdownload', byteSize: 10 } });
    assert.equal(badType.statusCode, 400);
    assert.equal(badType.json().error.code, 'VALIDATION_FAILED');
    const tooBig = await asAlice({ method: 'POST', url: base + '/uploads', payload: { name: 'huge.mov', contentType: 'video/quicktime', byteSize: 512 * 1024 * 1024 + 1 } });
    assert.equal(tooBig.statusCode, 413);
    assert.equal(tooBig.json().error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(tooBig.json().error.details.maxBytes, 512 * 1024 * 1024);
    const tooBigChunk = await asAlice({ method: 'POST', url: base + '/uploads', payload: { name: 'a.mp4', contentType: 'video/mp4', byteSize: 10, chunkSize: 4 * 1024 * 1024 + 1 } });
    assert.equal(tooBigChunk.statusCode, 400);

    // Request bodies above the route limit are rejected with the shared envelope and 413 code.
    const hugeBody = await asAlice({ method: 'POST', url: base + '/uploads', payload: { name: 'x'.repeat(1100 * 1024), contentType: 'video/mp4', byteSize: 10 } });
    assert.equal(hugeBody.statusCode, 413);
    assert.equal(hugeBody.json().error.code, 'PAYLOAD_TOO_LARGE');
    assert.ok(hugeBody.json().error.requestId);

    // Start a 3-part upload (10 bytes, 4-byte chunks) with the whole-file checksum.
    const content = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const p1 = content.subarray(0, 4);
    const p2 = content.subarray(4, 8);
    const p3 = content.subarray(8, 10);
    const wholeChecksum = createHash('sha256').update(content).digest('hex');
    const createRes = await asAlice({
      method: 'POST', url: base + '/uploads',
      payload: { name: 'scene-01.mov', contentType: 'video/quicktime; codecs=hvc1', byteSize: 10, chunkSize: 4, checksum: wholeChecksum },
    });
    assert.equal(createRes.statusCode, 201);
    const upload = createRes.json();
    assert.equal(upload.status, 'in_progress');
    assert.equal(upload.contentType, 'video/quicktime');
    assert.equal(upload.totalChunks, 3);
    assert.deepEqual(upload.missingParts, [1, 2, 3]);
    assert.equal(upload.createdBy, alice.id);
    assert.equal((await asBob({ method: 'GET', url: base + '/uploads/' + upload.id })).statusCode, 200);
    assert.equal((await asAlice({ method: 'GET', url: base + '/uploads/nope' })).statusCode, 404);
    assert.equal((await asAlice({ method: 'GET', url: base + '/uploads?limit=1' })).json().uploads.length, 1);

    // Reviewer cannot push parts or complete; editor can. Wrong size and bad checksum are rejected.
    assert.equal((await asBob({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(p1) } })).statusCode, 403);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(p1.subarray(0, 3)) } })).statusCode, 400);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/9', payload: { contentBase64: b64(p1) } })).statusCode, 400);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/abc', payload: { contentBase64: b64(p1) } })).statusCode, 400);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: 'not base64!!' } })).statusCode, 400);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: {} })).statusCode, 400);
    const badPart = await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(p1), checksum: 'a'.repeat(64) } });
    assert.equal(badPart.statusCode, 422);
    assert.equal(badPart.json().error.code, 'CHECKSUM_MISMATCH');

    // Push part 1, replay it (200), and conflict on different bytes for part 1 (409).
    const put1 = await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(p1), checksum: sha256Base64(b64(p1)) } });
    assert.equal(put1.statusCode, 201);
    assert.equal(put1.json().replayed, false);
    assert.equal(put1.json().part.partNo, 1);
    assert.deepEqual(put1.json().upload.uploadedParts, [1]);
    assert.deepEqual(put1.json().upload.missingParts, [2, 3]);
    assert.equal(put1.json().upload.receivedBytes, 4);
    const replay1 = await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(p1) } });
    assert.equal(replay1.statusCode, 200);
    assert.equal(replay1.json().replayed, true);
    const conflict1 = await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(Buffer.from([9, 9, 9, 9])) } });
    assert.equal(conflict1.statusCode, 409);
    assert.equal(conflict1.json().error.code, 'CONFLICT');

    // Completing while parts are missing: 409 UPLOAD_INCOMPLETE with the resume state.
    const incomplete = await asAlice({ method: 'POST', url: base + '/uploads/' + upload.id + '/complete' });
    assert.equal(incomplete.statusCode, 409);
    assert.equal(incomplete.json().error.code, 'CONFLICT');
    assert.equal(incomplete.json().error.details.code, 'UPLOAD_INCOMPLETE');
    assert.deepEqual(incomplete.json().error.details.missingParts, [2, 3]);
    // Resume state is readable by the reviewer too.
    const resume = (await asBob({ method: 'GET', url: base + '/uploads/' + upload.id })).json();
    assert.deepEqual(resume.upload.uploadedParts, [1]);
    assert.deepEqual(resume.upload.missingParts, [2, 3]);
    assert.equal(resume.media, null);

    // Upload remaining parts and complete; replay returns 200 with the same ids.
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/2', payload: { contentBase64: b64(p2) } })).statusCode, 201);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/3', payload: { contentBase64: b64(p3) } })).statusCode, 201);
    const done = await asAlice({ method: 'POST', url: base + '/uploads/' + upload.id + '/complete' });
    assert.equal(done.statusCode, 201);
    const result = done.json();
    assert.equal(result.replayed, false);
    assert.equal(result.byteSize, 10);
    assert.equal(result.checksum, wholeChecksum);
    assert.equal(result.upload.status, 'completed');
    assert.deepEqual(result.upload.missingParts, []);
    const replayDone = await asAlice({ method: 'POST', url: base + '/uploads/' + upload.id + '/complete' });
    assert.equal(replayDone.statusCode, 200);
    assert.equal(replayDone.json().replayed, true);
    assert.equal(replayDone.json().fileId, result.fileId);
    assert.equal(replayDone.json().mediaObjectId, result.mediaObjectId);
    // Parts are gone: pushing another part or aborting is 409.
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(p1) } })).statusCode, 409);
    assert.equal((await asAlice({ method: 'POST', url: base + '/uploads/' + upload.id + '/abort' })).statusCode, 409);
    const detail = (await asBob({ method: 'GET', url: base + '/uploads/' + upload.id })).json();
    assert.equal(detail.media.id, result.mediaObjectId);
    assert.equal(detail.media.byteSize, 10);

    // The completed file is downloadable through the normal project file route with the stored bytes.
    // Editor downloads the original; reviewer never gets originals (403); non-member gets 403.
    const download = await asAlice({ method: 'GET', url: base + '/files/' + result.fileId + '/content' });
    assert.equal(download.statusCode, 200);
    assert.equal(download.headers['content-type'], 'video/quicktime');
    assert.equal(download.headers['x-content-checksum'], wholeChecksum);
    assert.deepEqual(Array.from(download.rawPayload), Array.from(content));
    assert.equal((await asBob({ method: 'GET', url: base + '/files/' + result.fileId + '/content' })).statusCode, 403);
    assert.equal((await asCarol({ method: 'GET', url: base + '/files/' + result.fileId + '/content' })).statusCode, 403);
    const files = (await asBob({ method: 'GET', url: base + '/files' })).json();
    assert.ok(files.files.some((f) => f.id === result.fileId && f.byteSize === 10 && f.checksum === wholeChecksum));

    // 422 on whole-file checksum mismatch: upload stays in progress and nothing is stored.
    const mismatch = (await asAlice({
      method: 'POST', url: base + '/uploads',
      payload: { name: 'broken.mp4', contentType: 'video/mp4', byteSize: 5, chunkSize: 5, checksum: 'f'.repeat(64) },
    })).json();
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + mismatch.id + '/parts/1', payload: { contentBase64: b64(Buffer.from([1, 2, 3, 4, 5])) } })).statusCode, 201);
    const mismatchRes = await asAlice({ method: 'POST', url: base + '/uploads/' + mismatch.id + '/complete' });
    assert.equal(mismatchRes.statusCode, 422);
    assert.equal(mismatchRes.json().error.code, 'CHECKSUM_MISMATCH');
    assert.equal(mismatchRes.json().error.details.code, 'UPLOAD_CHECKSUM_MISMATCH');
    assert.equal(mismatchRes.json().error.details.actualChecksum, createHash('sha256').update(Buffer.from([1, 2, 3, 4, 5])).digest('hex'));
    assert.equal((await asBob({ method: 'GET', url: base + '/uploads/' + mismatch.id })).json().upload.status, 'in_progress');
    assert.ok(!(await asBob({ method: 'GET', url: base + '/files' })).json().files.some((f) => f.name === 'broken.mp4'));

    // Abort drops parts; abort is idempotent and the aborted upload can no longer receive parts or complete.
    const abortRes = await asAlice({ method: 'POST', url: base + '/uploads/' + mismatch.id + '/abort' });
    assert.equal(abortRes.statusCode, 200);
    assert.equal(abortRes.json().upload.status, 'aborted');
    assert.deepEqual(abortRes.json().upload.uploadedParts, []);
    assert.equal((await asAlice({ method: 'POST', url: base + '/uploads/' + mismatch.id + '/abort' })).statusCode, 200);
    assert.equal((await asAlice({ method: 'PUT', url: base + '/uploads/' + mismatch.id + '/parts/1', payload: { contentBase64: b64(Buffer.from([1, 2, 3, 4, 5])) } })).statusCode, 409);
    assert.equal((await asAlice({ method: 'POST', url: base + '/uploads/' + mismatch.id + '/complete' })).statusCode, 409);

    // Derivative upload is rejected by a reviewer; editor creates an immutable thumbnail and playback proxy.
    const mediaId = result.mediaObjectId;
    const thumbBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const proxyBytes = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50, 1, 2, 3]);
    assert.equal((await asBob({ method: 'POST', url: base + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'thumbnail', contentType: 'image/png', contentBase64: b64(thumbBytes) } })).statusCode, 403);
    assert.equal((await asAlice({ method: 'POST', url: base + '/media-objects/no-such-media/derivatives', payload: { kind: 'thumbnail', contentType: 'image/png', contentBase64: b64(thumbBytes) } })).statusCode, 404);
    const wrongKind = await asAlice({ method: 'POST', url: base + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'thumbnail', contentType: 'video/mp4', contentBase64: b64(thumbBytes) } });
    assert.equal(wrongKind.statusCode, 400);
    const badKind = await asAlice({ method: 'POST', url: base + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'poster', contentType: 'image/png', contentBase64: b64(thumbBytes) } });
    assert.equal(badKind.statusCode, 400);
    const thumbRes = await asAlice({ method: 'POST', url: base + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'thumbnail', contentType: 'image/png', contentBase64: b64(thumbBytes), width: 320, height: 180 } });
    assert.equal(thumbRes.statusCode, 201);
    const thumb = thumbRes.json();
    assert.equal(thumb.kind, 'thumbnail');
    assert.equal(thumb.checksum, createHash('sha256').update(thumbBytes).digest('hex'));
    assert.equal(thumb.byteSize, thumbBytes.length);
    assert.equal('storageKey' in thumb, false);
    const duplicateThumb = await asAlice({ method: 'POST', url: base + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'thumbnail', contentType: 'image/png', contentBase64: b64(thumbBytes) } });
    assert.equal(duplicateThumb.statusCode, 409);
    assert.equal(duplicateThumb.json().error.code, 'CONFLICT');
    const proxyRes = await asAlice({ method: 'POST', url: base + '/media-objects/' + mediaId + '/derivatives', payload: { kind: 'playback_proxy', contentType: 'video/mp4', contentBase64: b64(proxyBytes), width: 960, height: 540 } });
    assert.equal(proxyRes.statusCode, 201);
    const proxy = proxyRes.json();
    const derivatives = (await asBob({ method: 'GET', url: base + '/media-objects/' + mediaId + '/derivatives' })).json();
    assert.deepEqual(derivatives.derivatives.map((d) => d.kind), ['playback_proxy', 'thumbnail']);
    assert.equal((await asBob({ method: 'GET', url: base + '/media-objects/no-such-media/derivatives' })).statusCode, 404);

    // Derivative content: thumbnail is a preview image (reviewer needs read only); the playback proxy
    // needs file_download (reviewer has it, non-member does not; cross-project lookup is 404).
    const thumbContent = await asBob({ method: 'GET', url: base + '/media-objects/' + mediaId + '/derivatives/' + thumb.id + '/content' });
    assert.equal(thumbContent.statusCode, 200);
    assert.equal(thumbContent.headers['content-type'], 'image/png');
    assert.equal(thumbContent.headers['x-content-checksum'], thumb.checksum);
    assert.equal(thumbContent.headers['cache-control'], 'private, no-store');
    assert.deepEqual(Array.from(thumbContent.rawPayload), Array.from(thumbBytes));
    const proxyContent = await asBob({ method: 'GET', url: base + '/media-objects/' + mediaId + '/derivatives/' + proxy.id + '/content' });
    assert.equal(proxyContent.statusCode, 200);
    assert.equal(proxyContent.headers['content-type'], 'video/mp4');
    assert.deepEqual(Array.from(proxyContent.rawPayload), Array.from(proxyBytes));
    assert.equal((await asAlice({ method: 'GET', url: base + '/media-objects/' + mediaId + '/derivatives/' + thumb.id + '/content' })).statusCode, 200);
    assert.equal((await asCarol({ method: 'GET', url: base + '/media-objects/' + mediaId + '/derivatives/' + thumb.id + '/content' })).statusCode, 403);
    assert.equal((await asBob({ method: 'GET', url: base + '/media-objects/' + mediaId + '/derivatives/nope/content' })).statusCode, 404);

    // Events feed includes upload completion, file and derivative events.
    const events = (await asBob({ method: 'GET', url: base + '/events?limit=200' })).json();
    const types = events.events.map((e) => e.type);
    for (const expected of ['project.created', 'file.created', 'media.created', 'media.derivative_created']) {
      assert.ok(types.includes(expected), 'missing event ' + expected);
    }
  } finally {
    await cleanup();
  }
});

test('media API: cross-project upload and derivative ids never resolve from another project', async () => {
  const { db, app, inject, cleanup } = await setupAuthedApp();
  try {
    const p1 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '项目一' } })).json();
    const p2 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '项目二' } })).json();
    const alice = await createUserViaApi(inject, 'alice', { displayName: '编辑' });
    await inject({ method: 'PUT', url: '/v1/projects/' + p1.id + '/members/' + alice.id, payload: { role: 'editor' } });
    const aliceHeaders = bearer((await loginViaApi(app, 'alice')).token);
    const asAlice = (opts) => app.inject({ ...opts, headers: { ...aliceHeaders, ...(opts.headers ?? {}) } });

    const upload = (await asAlice({ method: 'POST', url: '/v1/projects/' + p1.id + '/uploads', payload: { name: 'a.png', contentType: 'image/png', byteSize: 4, chunkSize: 4 } })).json();
    const bytes = Buffer.from([1, 2, 3, 4]);
    assert.equal((await asAlice({ method: 'PUT', url: '/v1/projects/' + p1.id + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(bytes) } })).statusCode, 201);
    const done = (await asAlice({ method: 'POST', url: '/v1/projects/' + p1.id + '/uploads/' + upload.id + '/complete' })).json();
    const thumb = (await asAlice({ method: 'POST', url: '/v1/projects/' + p1.id + '/media-objects/' + done.mediaObjectId + '/derivatives', payload: { kind: 'thumbnail', contentType: 'image/png', contentBase64: b64(bytes) } })).json();

    // Non-member of p1 cannot read or write p1 through p2 routes (403); the p2 owner sees 404 for p1 ids.
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p2.id + '/uploads' })).statusCode, 403);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id })).statusCode, 403);
    assert.equal((await asAlice({ method: 'PUT', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(bytes) } })).statusCode, 403);
    assert.equal((await asAlice({ method: 'POST', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id + '/complete' })).statusCode, 403);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p2.id + '/media-objects/' + done.mediaObjectId + '/derivatives' })).statusCode, 403);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id })).statusCode, 404);
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id + '/parts/1', payload: { contentBase64: b64(bytes) } })).statusCode, 404);
    assert.equal((await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id + '/complete' })).statusCode, 404);
    assert.equal((await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/uploads/' + upload.id + '/abort' })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/media-objects/' + done.mediaObjectId + '/derivatives' })).statusCode, 404);
    assert.equal((await inject({ method: 'POST', url: '/v1/projects/' + p2.id + '/media-objects/' + done.mediaObjectId + '/derivatives', payload: { kind: 'playback_proxy', contentType: 'video/mp4', contentBase64: b64(bytes) } })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/media-objects/' + done.mediaObjectId + '/derivatives/' + thumb.id + '/content' })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/projects/' + p2.id + '/files/' + done.fileId + '/content' })).statusCode, 404);

    // p1 data is untouched and still readable by its editor.
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p1.id + '/uploads/' + upload.id })).json().upload.status, 'completed');
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p1.id + '/media-objects/' + done.mediaObjectId + '/derivatives/' + thumb.id + '/content' })).statusCode, 200);
    assert.equal((await asAlice({ method: 'GET', url: '/v1/projects/' + p1.id + '/files/' + done.fileId + '/content' })).statusCode, 200);
  } finally {
    await cleanup();
  }
});
