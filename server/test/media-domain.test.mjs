import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { createLocalMediaStore, ObjectExistsError, ObjectIntegrityError } from '../dist/media/store.js';
import { DomainError } from '../dist/domain/errors.js';
import { bootstrapAdmin, createUser, login, authenticateToken } from '../dist/domain/identity.js';
import { createProject, listProjectEvents } from '../dist/domain/projects.js';
import { listMediaObjects } from '../dist/domain/content.js';
import {
  MAX_UPLOAD_BYTES,
  MAX_PART_BYTES,
  abortUploadSession,
  completeUploadSession,
  createMediaDerivative,
  createUploadSession,
  getMediaDerivativeWithKey,
  getUploadSession,
  getUploadWithMedia,
  listMediaDerivatives,
  listUploadSessions,
  putUploadPart,
} from '../dist/domain/media.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isDomain = (code) => (e) => e instanceof DomainError && e.code === code;

const capture = async (fn) => {
  try { await fn(); } catch (e) { return e; }
  throw new Error('expected rejection');
};

/**
 * Shared P1-04 contract on SQLite and PostgreSQL: chunked uploads, resume state, integrity
 * checks, immutable stored originals in the media object store, and immutable derivatives.
 */
async function runMediaContract(db, label) {
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-media-' + label + '-'));
  const store = createLocalMediaStore(mediaDir);
  try {
    const adminAuth = await bootstrapAdmin(db, { username: 'admin', password: 'admin-pass-1234', displayName: '管理员' });
    const admin = await authenticateToken(db, adminAuth.token);
    const alice = await createUser(db, { username: 'alice', password: 'alice-pass-1234', displayName: '阿遥' });
    const aliceAuth = await login(db, { username: 'alice', password: 'alice-pass-1234' });
    const aliceActor = await authenticateToken(db, aliceAuth.token);
    const project = await createProject(db, admin, { name: '暮色信号', template: 'live_drama', budgetLimit: 100 });
    const other = await createProject(db, admin, { name: '另一个项目' });

    // ---------- object store primitives ----------
    await store.put('probe/a.bin', new Uint8Array([1, 2, 3]));
    assert.deepEqual(Array.from(await store.get('probe/a.bin')), [1, 2, 3]);
    await assert.rejects(() => store.put('probe/a.bin', new Uint8Array([9])), (e) => e instanceof ObjectExistsError, label + ': store refuses overwrite');
    assert.deepEqual(Array.from(await store.get('probe/a.bin')), [1, 2, 3]);
    assert.equal(await store.get('probe/missing.bin'), null);
    await store.put('probe/p1', new Uint8Array([1, 2]));
    await store.put('probe/p2', new Uint8Array([3, 4, 5]));
    const assembled = await store.assemble(['probe/p1', 'probe/p2'], 'probe/assembled', { byteSize: 5, checksum: sha256(new Uint8Array([1, 2, 3, 4, 5])) });
    assert.equal(assembled.byteSize, 5);
    assert.deepEqual(Array.from(await store.get('probe/assembled')), [1, 2, 3, 4, 5]);
    await assert.rejects(
      () => store.assemble(['probe/p1', 'probe/p2'], 'probe/bad-size', { byteSize: 4, checksum: null }),
      (e) => e instanceof ObjectIntegrityError,
      label + ': size mismatch rejected',
    );
    assert.equal(await store.get('probe/bad-size'), null, label + ': failed assemble leaves no object');
    await assert.rejects(
      () => store.assemble(['probe/p1', 'probe/p2'], 'probe/bad-checksum', { byteSize: 5, checksum: '0'.repeat(64) }),
      (e) => e instanceof ObjectIntegrityError && e.actualChecksum === sha256(new Uint8Array([1, 2, 3, 4, 5])),
      label + ': checksum mismatch rejected',
    );
    assert.equal(await store.get('probe/bad-checksum'), null);
    await assert.rejects(() => store.put('../escape.bin', new Uint8Array([1])), /invalid object key/);
    await store.delete('probe/missing.bin');
    await store.delete('probe/a.bin');
    assert.equal(await store.get('probe/a.bin'), null);

    // ---------- upload session validation ----------
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: 'x.bin', contentType: 'application/x-msdownload', byteSize: 10 }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: 'x.bin', contentType: 'application/octet-stream', byteSize: MAX_UPLOAD_BYTES + 1 }), isDomain('PAYLOAD_TOO_LARGE'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: 'x.bin', contentType: 'application/octet-stream', byteSize: 0 }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: 'x.bin', contentType: 'application/octet-stream', byteSize: 10, chunkSize: MAX_PART_BYTES + 1 }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: 'x.bin', contentType: 'application/octet-stream', byteSize: 10, checksum: 'abc' }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: 'x.bin', contentType: 'application/octet-stream', byteSize: 10, mediaKind: 'temp' }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: project.id, name: '  ', contentType: 'application/octet-stream', byteSize: 10 }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createUploadSession(db, admin, { projectId: 'no-such-project', name: 'x.bin', contentType: 'application/octet-stream', byteSize: 10 }), isDomain('NOT_FOUND'));

    // ---------- chunked upload: plan, parts, resume state, idempotent replay ----------
    const content = new Uint8Array(Array.from({ length: 10 }, (_, i) => i + 1)); // 1..10
    const part1 = content.subarray(0, 4);
    const part2 = content.subarray(4, 8);
    const part3 = content.subarray(8, 10);
    const wholeChecksum = sha256(content);
    const upload = await createUploadSession(db, admin, {
      projectId: project.id, name: 'scene-01.mov', contentType: 'video/quicktime', byteSize: 10, chunkSize: 4, checksum: wholeChecksum.toUpperCase(),
    });
    assert.equal(upload.status, 'in_progress');
    assert.equal(upload.totalChunks, 3);
    assert.equal(upload.checksum, wholeChecksum, label + ': checksum stored lower-case');
    assert.deepEqual(upload.uploadedParts, []);
    assert.deepEqual(upload.missingParts, [1, 2, 3]);
    assert.equal(upload.receivedBytes, 0);
    assert.equal(upload.mediaKind, 'original');

    // Part validation: wrong size, out-of-range part number, bad checksum, non-bytes.
    await assert.rejects(() => putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: new Uint8Array(3) }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 4, content: part1 }), isDomain('VALIDATION_FAILED'));
    const badPartChecksum = await capture(() => putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: part1, checksum: '1'.repeat(64) }));
    assert.ok(badPartChecksum instanceof DomainError && badPartChecksum.code === 'CHECKSUM_MISMATCH');
    assert.equal(badPartChecksum.details.partNo, 1);
    await assert.rejects(() => putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: 'not-bytes' }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => putUploadPart(db, store, { projectId: other.id, uploadId: upload.id, partNo: 1, content: part1 }), isDomain('NOT_FOUND'));

    // Upload part 1 and 2; an interrupted client resumes by reading missingParts.
    const p1 = await putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: part1, checksum: sha256(part1) });
    assert.equal(p1.replayed, false);
    assert.equal(p1.part.checksum, sha256(part1));
    assert.equal(p1.part.byteSize, 4);
    await putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 2, content: part2 });
    const mid = await getUploadSession(db, project.id, upload.id);
    assert.deepEqual(mid.uploadedParts, [1, 2]);
    assert.deepEqual(mid.missingParts, [3]);
    assert.equal(mid.receivedBytes, 8);
    assert.deepEqual((await listUploadSessions(db, project.id)).map((u) => u.id), [upload.id]);
    assert.deepEqual(await listUploadSessions(db, other.id), []);
    await assert.rejects(() => getUploadSession(db, other.id, upload.id), isDomain('NOT_FOUND'));
    // Two concurrent readers on different projects cannot reach this upload; other project cannot complete or abort it.
    await assert.rejects(() => completeUploadSession(db, store, admin, { projectId: other.id, uploadId: upload.id }), isDomain('NOT_FOUND'));
    await assert.rejects(() => abortUploadSession(db, store, { projectId: other.id, uploadId: upload.id }), isDomain('NOT_FOUND'));

    // Re-sending the identical part is idempotent; different bytes for the same part conflict.
    const replay = await putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: part1 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.part.checksum, sha256(part1));
    await assert.rejects(() => putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: new Uint8Array([9, 9, 9, 9]) }), isDomain('CONFLICT'));
    assert.deepEqual((await getUploadSession(db, project.id, upload.id)).uploadedParts, [1, 2]);

    // Upload parts are immutable rows and immutable objects while the upload is in progress.
    await assert.rejects(() => db.query('UPDATE upload_part SET byte_size = 99 WHERE upload_id = ? AND part_no = 1', [upload.id]), /immutable/i, label + ': upload_part rows cannot be modified');
    await assert.rejects(() => store.put('projects/' + project.id + '/uploads/' + upload.id + '/parts/1', new Uint8Array([7, 7, 7, 7])), (e) => e instanceof ObjectExistsError);

    // Completing with missing parts is 409 UPLOAD_INCOMPLETE with the missing list; nothing is stored.
    const incomplete = await capture(() => completeUploadSession(db, store, admin, { projectId: project.id, uploadId: upload.id }));
    assert.ok(incomplete instanceof DomainError && incomplete.code === 'CONFLICT', label + ': incomplete completion is conflict');
    assert.equal(incomplete.details.code, 'UPLOAD_INCOMPLETE');
    assert.deepEqual(incomplete.details.missingParts, [3]);
    assert.deepEqual(incomplete.details.uploadedParts, [1, 2]);
    assert.equal((await listMediaObjects(db, project.id)).length, 0);

    // Resume: upload only the missing part, then complete.
    const p3 = await putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 3, content: part3 });
    assert.equal(p3.part.byteSize, 2);
    assert.deepEqual(p3.upload.missingParts, []);
    const completed = await completeUploadSession(db, store, admin, { projectId: project.id, uploadId: upload.id });
    assert.equal(completed.replayed, false);
    assert.equal(completed.checksum, wholeChecksum);
    assert.equal(completed.byteSize, 10);
    assert.equal(completed.upload.status, 'completed');
    assert.equal(completed.upload.fileId, completed.fileId);
    assert.equal(completed.upload.mediaObjectId, completed.mediaObjectId);
    assert.deepEqual(completed.upload.uploadedParts, [], label + ': parts are cleared after completion');
    assert.deepEqual(completed.upload.missingParts, [], label + ': completed uploads have no missing parts');
    assert.equal(completed.upload.receivedBytes, 0);
    assert.ok(completed.upload.completedAt);

    // Replaying completion returns the same result and does not create duplicate rows.
    const completedAgain = await completeUploadSession(db, store, admin, { projectId: project.id, uploadId: upload.id });
    assert.equal(completedAgain.replayed, true);
    assert.equal(completedAgain.fileId, completed.fileId);
    assert.equal(completedAgain.mediaObjectId, completed.mediaObjectId);
    assert.equal(completedAgain.checksum, wholeChecksum);
    // Parts and part objects are gone; no more parts are accepted.
    const partRows = await db.query('SELECT COUNT(*) AS n FROM upload_part WHERE upload_id = ?', [upload.id]);
    assert.equal(Number(partRows.rows[0].n), 0);
    assert.equal(await store.get('projects/' + project.id + '/uploads/' + upload.id + '/parts/1'), null);
    await assert.rejects(() => putUploadPart(db, store, { projectId: project.id, uploadId: upload.id, partNo: 1, content: part1 }), isDomain('CONFLICT'));
    await assert.rejects(() => abortUploadSession(db, store, { projectId: project.id, uploadId: upload.id }), isDomain('CONFLICT'));

    // Whole-file integrity: the database keeps metadata only and the object store holds the bytes.
    const fileRow = await db.query('SELECT id, project_id, name, media_kind, content_type, content, storage_key, byte_size, checksum FROM project_file WHERE id = ?', [completed.fileId]);
    const file = fileRow.rows[0];
    assert.equal(file.content, null, label + ': upload bytes are never stored in project_file');
    assert.ok(typeof file.storage_key === 'string' && file.storage_key.includes(completed.fileId));
    assert.equal(Number(file.byte_size), 10);
    assert.equal(file.checksum, wholeChecksum);
    const storedBytes = await store.get(file.storage_key);
    assert.deepEqual(Array.from(storedBytes), Array.from(content));
    const withMedia = await getUploadWithMedia(db, project.id, upload.id);
    assert.equal(withMedia.media.id, completed.mediaObjectId);
    assert.equal(withMedia.media.kind, 'video');
    assert.equal(withMedia.media.mediaKind, 'original');
    assert.equal(withMedia.media.contentType, 'video/quicktime');
    assert.equal(withMedia.media.checksum, wholeChecksum);
    assert.equal(withMedia.media.byteSize, 10);
    assert.equal((await listMediaObjects(db, project.id)).length, 1);
    // Original references are immutable rows: no UPDATE, no replacement INSERT.
    await assert.rejects(() => db.query('UPDATE project_file SET storage_key = ? WHERE id = ?', ['tampered', completed.fileId]), /immutable/i, label + ': project_file rows cannot be modified');
    await assert.rejects(() => db.query('UPDATE media_object SET checksum = ? WHERE id = ?', ['0'.repeat(64), completed.mediaObjectId]), /immutable/i);

    // A second upload of identical bytes creates new immutable rows and a new object; the first stays intact.
    const second = await createUploadSession(db, admin, { projectId: project.id, name: 'scene-01-copy.mov', contentType: 'video/quicktime', byteSize: 10, chunkSize: 10 });
    assert.equal(second.totalChunks, 1);
    await putUploadPart(db, store, { projectId: project.id, uploadId: second.id, partNo: 1, content });
    const secondDone = await completeUploadSession(db, store, aliceActor, { projectId: project.id, uploadId: second.id });
    assert.notEqual(secondDone.fileId, completed.fileId);
    assert.notEqual(secondDone.mediaObjectId, completed.mediaObjectId);
    assert.equal(secondDone.checksum, wholeChecksum);
    assert.deepEqual(Array.from(await store.get(file.storage_key)), Array.from(content), label + ': original object is not overwritten');
    assert.deepEqual(Array.from(await store.get((await db.query('SELECT storage_key FROM project_file WHERE id = ?', [secondDone.fileId])).rows[0].storage_key)), Array.from(content));
    assert.equal((await listUploadSessions(db, project.id)).filter((u) => u.status === 'completed').length, 2);

    // ---------- checksum mismatch on completion: 422, upload stays in progress, nothing stored ----------
    const badChecksum = 'f'.repeat(64);
    const mismatchUpload = await createUploadSession(db, admin, {
      projectId: project.id, name: 'broken.mp4', contentType: 'video/mp4', byteSize: 5, chunkSize: 2, checksum: badChecksum,
    });
    const mismatchBytes = new Uint8Array([1, 2, 3, 4, 5]);
    await putUploadPart(db, store, { projectId: project.id, uploadId: mismatchUpload.id, partNo: 1, content: mismatchBytes.subarray(0, 2) });
    await putUploadPart(db, store, { projectId: project.id, uploadId: mismatchUpload.id, partNo: 2, content: mismatchBytes.subarray(2, 4) });
    await putUploadPart(db, store, { projectId: project.id, uploadId: mismatchUpload.id, partNo: 3, content: mismatchBytes.subarray(4, 5) });
    const mismatch = await capture(() => completeUploadSession(db, store, admin, { projectId: project.id, uploadId: mismatchUpload.id }));
    assert.ok(mismatch instanceof DomainError && mismatch.code === 'CHECKSUM_MISMATCH', label + ': mismatch is 422 CHECKSUM_MISMATCH');
    assert.equal(mismatch.details.code, 'UPLOAD_CHECKSUM_MISMATCH');
    assert.equal(mismatch.details.expectedChecksum, badChecksum);
    assert.equal(mismatch.details.actualChecksum, sha256(mismatchBytes));
    assert.equal(mismatch.details.actualBytes, 5);
    const still = await getUploadSession(db, project.id, mismatchUpload.id);
    assert.equal(still.status, 'in_progress', label + ': failed completion keeps parts for inspection');
    assert.deepEqual(still.uploadedParts, [1, 2, 3]);
    assert.equal((await listMediaObjects(db, project.id)).length, 2, label + ': no media object created on mismatch');
    const mismatchFiles = await db.query('SELECT COUNT(*) AS n FROM project_file WHERE name = ?', ['broken.mp4']);
    assert.equal(Number(mismatchFiles.rows[0].n), 0);

    // Aborting drops parts and part objects; abort is idempotent; aborted uploads refuse parts and completion.
    const aborted = await abortUploadSession(db, store, { projectId: project.id, uploadId: mismatchUpload.id });
    assert.equal(aborted.status, 'aborted');
    assert.deepEqual(aborted.uploadedParts, []);
    assert.equal(await store.get('projects/' + project.id + '/uploads/' + mismatchUpload.id + '/parts/1'), null);
    const abortedAgain = await abortUploadSession(db, store, { projectId: project.id, uploadId: mismatchUpload.id });
    assert.equal(abortedAgain.status, 'aborted');
    await assert.rejects(() => completeUploadSession(db, store, admin, { projectId: project.id, uploadId: mismatchUpload.id }), isDomain('CONFLICT'));
    await assert.rejects(() => putUploadPart(db, store, { projectId: project.id, uploadId: mismatchUpload.id, partNo: 1, content: new Uint8Array(2) }), isDomain('CONFLICT'));

    // Whole-file checksum is optional: without it the server computes and records the sha256.
    const noChecksum = await createUploadSession(db, admin, { projectId: project.id, name: 'no-checksum.bin', contentType: 'application/octet-stream', byteSize: 3 });
    assert.equal(noChecksum.checksum, null);
    assert.equal(noChecksum.chunkSize, 3);
    assert.equal(noChecksum.totalChunks, 1);
    await putUploadPart(db, store, { projectId: project.id, uploadId: noChecksum.id, partNo: 1, content: new Uint8Array([7, 8, 9]) });
    const noChecksumDone = await completeUploadSession(db, store, admin, { projectId: project.id, uploadId: noChecksum.id });
    assert.equal(noChecksumDone.checksum, sha256(new Uint8Array([7, 8, 9])));
    assert.equal(noChecksumDone.upload.checksum, sha256(new Uint8Array([7, 8, 9])));

    // ---------- derivatives: thumbnails and playback proxies ----------
    const thumbBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const thumb = await createMediaDerivative(db, store, admin, {
      projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'thumbnail', contentType: 'image/png', content: thumbBytes, width: 640, height: 360,
    });
    assert.equal(thumb.kind, 'thumbnail');
    assert.equal(thumb.contentType, 'image/png');
    assert.equal(thumb.byteSize, thumbBytes.length);
    assert.equal(thumb.checksum, sha256(thumbBytes));
    assert.equal(thumb.width, 640);
    assert.equal(thumb.height, 360);
    await assert.rejects(
      () => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'thumbnail', contentType: 'image/png', content: thumbBytes }),
      (e) => e instanceof DomainError && e.code === 'CONFLICT' && e.details.kind === 'thumbnail',
      label + ': one thumbnail per media object',
    );
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'thumbnail', contentType: 'video/mp4', content: thumbBytes }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'playback_proxy', contentType: 'image/png', content: thumbBytes }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'poster', contentType: 'image/png', content: thumbBytes }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'thumbnail', contentType: 'image/png', content: new Uint8Array(0) }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'playback_proxy', contentType: 'video/mp4', content: thumbBytes, width: 0 }), isDomain('VALIDATION_FAILED'));
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: 'no-such-media', kind: 'thumbnail', contentType: 'image/png', content: thumbBytes }), isDomain('NOT_FOUND'));
    await assert.rejects(() => createMediaDerivative(db, store, admin, { projectId: other.id, mediaObjectId: completed.mediaObjectId, kind: 'playback_proxy', contentType: 'video/mp4', content: thumbBytes }), isDomain('NOT_FOUND'));

    // Playback proxies accept video/audio types; derivatives are stored in the object store, not in the row.
    const proxyBytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
    const proxy = await createMediaDerivative(db, store, aliceActor, {
      projectId: project.id, mediaObjectId: completed.mediaObjectId, kind: 'playback_proxy', contentType: 'video/mp4', content: proxyBytes, width: 960, height: 540,
    });
    assert.equal(proxy.contentType, 'video/mp4');
    const list = await listMediaDerivatives(db, project.id, completed.mediaObjectId);
    assert.deepEqual(list.map((d) => d.kind), ['playback_proxy', 'thumbnail']);
    assert.ok(!('storageKey' in list[0]), label + ': storage keys are never exposed in listings');
    const withKey = await getMediaDerivativeWithKey(db, project.id, completed.mediaObjectId, proxy.id);
    assert.deepEqual(Array.from(await store.get(withKey.storageKey)), Array.from(proxyBytes));
    const withThumbKey = await getMediaDerivativeWithKey(db, project.id, completed.mediaObjectId, thumb.id);
    assert.deepEqual(Array.from(await store.get(withThumbKey.storageKey)), Array.from(thumbBytes));
    await assert.rejects(() => getMediaDerivativeWithKey(db, other.id, completed.mediaObjectId, proxy.id), isDomain('NOT_FOUND'));
    await assert.rejects(() => getMediaDerivativeWithKey(db, project.id, completed.mediaObjectId, 'no-such-derivative'), isDomain('NOT_FOUND'));
    await assert.rejects(() => listMediaDerivatives(db, project.id, 'no-such-media'), isDomain('NOT_FOUND'));
    await assert.rejects(() => listMediaDerivatives(db, other.id, completed.mediaObjectId), isDomain('NOT_FOUND'));

    // Derivative rows are immutable and the object store refuses to overwrite the derivative object.
    const derivativeRow = await db.query('SELECT content FROM media_derivative WHERE id = ?', [proxy.id]).catch(() => ({ rows: [] }));
    assert.equal(derivativeRow.rows.length === 0 ? undefined : derivativeRow.rows[0].content, undefined, label + ': derivative rows keep no inline bytes');
    await assert.rejects(() => db.query('UPDATE media_derivative SET width = 99 WHERE id = ?', [proxy.id]), /immutable/i, label + ': media_derivative rows cannot be modified');
    await assert.rejects(() => db.query('INSERT INTO media_derivative (id, project_id, media_object_id, kind, content_type, byte_size, checksum, storage_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [proxy.id, project.id, completed.mediaObjectId, 'thumbnail', 'image/png', 1, sha256(new Uint8Array([1])), 'k']), /immutable|unique|duplicate|primary/i);
    await assert.rejects(() => store.put(withKey.storageKey, new Uint8Array([1, 2])), (e) => e instanceof ObjectExistsError, label + ': derivative object is immutable');
    // Audio derivative types are accepted for playback proxies too.
    const audio = await createUploadSession(db, admin, { projectId: project.id, name: 'voice.wav', contentType: 'audio/wav', byteSize: 4 });
    await putUploadPart(db, store, { projectId: project.id, uploadId: audio.id, partNo: 1, content: new Uint8Array([1, 1, 1, 1]) });
    const audioDone = await completeUploadSession(db, store, admin, { projectId: project.id, uploadId: audio.id });
    assert.equal((await getUploadWithMedia(db, project.id, audio.id)).media.kind, 'audio');
    const audioProxy = await createMediaDerivative(db, store, admin, { projectId: project.id, mediaObjectId: audioDone.mediaObjectId, kind: 'playback_proxy', contentType: 'audio/mp4', content: new Uint8Array([2, 2, 2]) });
    assert.equal(audioProxy.kind, 'playback_proxy');

    // Database shape guards: completed session rows must reference a file and media object.
    await assert.rejects(
      () => db.query("INSERT INTO upload_session (id, project_id, name, media_kind, content_type, byte_size, chunk_size, total_chunks, status) VALUES (?, ?, 'bad', 'original', 'image/png', 1, 1, 1, 'completed')", [randomUUID(), project.id]),
      /check|constraint/i,
      label + ': completed session without a file is rejected by the schema',
    );
    await assert.rejects(
      () => db.query("INSERT INTO upload_session (id, project_id, name, media_kind, content_type, byte_size, chunk_size, total_chunks, file_id) VALUES (?, ?, 'bad', 'original', 'image/png', 1, 1, 1, ?)", [randomUUID(), project.id, completed.fileId]),
      /check|constraint/i,
      label + ': in-progress session with a file id is rejected by the schema',
    );

    // Events feed records the uploaded file, media object and derivatives.
    const events = await listProjectEvents(db, { projectId: project.id, limit: 200 });
    const types = events.events.map((e) => e.type);
    for (const expected of ['project.created', 'file.created', 'media.created', 'media.derivative_created']) {
      assert.ok(types.includes(expected), label + ': missing event ' + expected);
    }
    assert.ok(events.events.some((e) => e.type === 'media.derivative_created' && e.payload.derivativeId === thumb.id && e.payload.kind === 'thumbnail'));
  } finally {
    await rm(mediaDir, { recursive: true, force: true });
  }
}

test('sqlite: P1-04 chunked uploads, resume, integrity and derivatives contract', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runMediaContract(db, 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P1-04 chunked uploads, resume, integrity and derivatives contract', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_media_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runMediaContract(db, 'postgres');
  } finally {
    await db.close().catch(() => undefined);
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
