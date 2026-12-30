import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone resumable upload (P4-03): part boundaries and resume arithmetic must equal the server's
 * (server/src/domain/media.ts) and the driver must reuse a matching in-progress session, skip
 * accepted parts, stop cleanly on cancel and be replay-safe on completion.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-upload-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const name of ['uploadPlan', 'uploadDriver']) {
  const source = readFileSync(join(libDir, name + '.ts'), 'utf8');
  const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  const code = transpiled.code.replaceAll("'./uploadPlan'", "'./uploadPlan.mjs'").replaceAll('\"./uploadPlan\"', '\"./uploadPlan.mjs\"');
  writeFileSync(join(dir, name + '.mjs'), code, 'utf8');
}
const plan = await import(pathToFileURL(join(dir, 'uploadPlan.mjs')).href);
const driver = await import(pathToFileURL(join(dir, 'uploadDriver.mjs')).href);

test('P4-03 upload plan: part arithmetic matches the server (last part may be shorter)', () => {
  assert.equal(plan.MAX_PART_BYTES, 4 * 1024 * 1024);
  assert.equal(plan.partByteLength(10, 4, 3, 1), 4);
  assert.equal(plan.partByteLength(10, 4, 3, 3), 2);
  assert.equal(plan.partByteLength(10, 4, 3, 4), 0);
  assert.equal(plan.partByteLength(10, 4, 3, 0), 0);
  assert.equal(plan.partByteLength(8, 4, 2, 2), 4);
  assert.equal(plan.partOffset(4, 1), 0);
  assert.equal(plan.partOffset(4, 3), 8);
  const state = plan.resumeState(10, 4, 3, [1]);
  assert.deepEqual(state.uploadedParts, [1]);
  assert.deepEqual(state.missingParts, [2, 3]);
  assert.equal(state.receivedBytes, 4);
  assert.equal(state.percent, 40);
  const full = plan.resumeState(10, 4, 3, [1, 2, 3]);
  assert.deepEqual(full.missingParts, []);
  assert.equal(full.percent, 100);
  const bogus = plan.resumeState(10, 4, 3, [0, 4, 99, 1.5, 2]);
  assert.deepEqual(bogus.uploadedParts, [2], 'out-of-range and non-integer part numbers are ignored');
  assert.equal(plan.resumeState(0, 4, 0, []).percent, 0);
});

test('P4-03 upload plan: candidate pre-flight applies the server allowlist and size cap', () => {
  assert.deepEqual(plan.checkUploadCandidate({ name: 'a.png', contentType: 'image/png', byteSize: 10 }), { ok: true, contentType: 'image/png' });
  assert.deepEqual(plan.checkUploadCandidate({ name: 'a.png', contentType: 'image/png; charset=binary', byteSize: 10 }), { ok: true, contentType: 'image/png' });
  assert.equal(plan.checkUploadCandidate({ name: 'a.bin', contentType: null, byteSize: 10 }).contentType, 'application/octet-stream');
  assert.equal(plan.checkUploadCandidate({ name: 'a.bin', contentType: 'application/x-msdownload', byteSize: 10 }).reason, 'unsupported_type');
  assert.equal(plan.checkUploadCandidate({ name: 'a.png', contentType: 'image/png', byteSize: 0 }).reason, 'empty');
  assert.equal(plan.checkUploadCandidate({ name: 'a.png', contentType: 'image/png', byteSize: plan.MAX_UPLOAD_BYTES + 1 }).reason, 'too_large');
  assert.equal(plan.contentTypeForName('PHOTO.JPG'), 'image/jpeg');
  assert.equal(plan.contentTypeForName('noext'), 'application/octet-stream');
  assert.equal(plan.formatBytes(512), '512 B');
  assert.equal(plan.formatBytes(2048), '2.0 KB');
  assert.equal(plan.formatBytes(3 * 1024 * 1024), '3.0 MB');
});

/** In-memory fake server for the resumable upload driver. */
function fakeServer(options) {
  const sessions = new Map();
  const calls = [];
  const failed = new Set();
  let seq = 0;
  const make = (s) => ({ ...s, uploadedParts: [...s.uploadedParts] });
  return {
    sessions, calls,
    api: {
      async uploads(projectId) { calls.push(['uploads', projectId]); return { uploads: [...sessions.values()].map(make) }; },
      async createUploadSession(projectId, input) {
        calls.push(['create', input.name]);
        const id = 'u' + (++seq);
        const chunkSize = input.chunkSize ?? input.byteSize;
        const session = {
          id, projectId, name: input.name, mediaKind: 'original', contentType: input.contentType,
          byteSize: input.byteSize, chunkSize, totalChunks: Math.ceil(input.byteSize / chunkSize),
          checksum: input.checksum ?? null, status: 'in_progress', fileId: null, mediaObjectId: null, createdBy: 'u',
          createdAt: 'now', updatedAt: 'now', completedAt: null, uploadedParts: [], missingParts: [], receivedBytes: 0,
        };
        sessions.set(id, session);
        return make(session);
      },
      async uploadSession(projectId, uploadId) { calls.push(['session', uploadId]); return { upload: make(sessions.get(uploadId)) }; },
      async putUploadPart(projectId, uploadId, partNo, input) {
        calls.push(['put', partNo]);
        if (options?.failOnPart === partNo && !failed.has(partNo)) { failed.add(partNo); throw new Error('network down'); }
        const s = sessions.get(uploadId);
        if (!s.uploadedParts.includes(partNo)) s.uploadedParts.push(partNo);
        return { upload: make(s), part: { uploadId, partNo, byteSize: input.contentBase64.length, checksum: 'c', createdAt: 'now' }, replayed: false };
      },
      async completeUpload(projectId, uploadId) {
        calls.push(['complete', uploadId]);
        const s = sessions.get(uploadId);
        s.status = 'completed';
        return { upload: make(s), fileId: 'f1', mediaObjectId: 'm1', checksum: 'abc', byteSize: s.byteSize, replayed: false };
      },
    },
  };
}

function makeSource(byteSize, chunkSize) {
  const totalChunks = Math.ceil(byteSize / chunkSize);
  return {
    name: 'photo.png', contentType: 'image/png', byteSize, chunkSize, totalChunks, checksum: 'a'.repeat(64),
    async readPart(partNo) { return { contentBase64: 'PART' + partNo, checksum: 'h' + partNo }; },
  };
}

test('P4-03 upload driver: a fresh upload sends every part once and completes', async () => {
  const server = fakeServer();
  const phases = [];
  const result = await driver.runResumableUpload({
    projectId: 'p1', source: makeSource(10, 4), api: server.api,
    onProgress: (p) => phases.push(p.phase + ':' + p.percent),
  });
  assert.equal(result.fileId, 'f1');
  assert.deepEqual(server.calls.filter((c) => c[0] === 'put').map((c) => c[1]), [1, 2, 3]);
  assert.ok(phases.includes('matching:0'));
  assert.ok(phases.includes('uploading:40'));
  assert.equal(phases[phases.length - 1], 'done:100');
});

test('P4-03 upload driver: an interrupted upload resumes and skips accepted parts', async () => {
  const server = fakeServer({ failOnPart: 2 });
  await assert.rejects(() => driver.runResumableUpload({ projectId: 'p1', source: makeSource(10, 4), api: server.api }));
  assert.deepEqual(server.calls.filter((c) => c[0] === 'put').map((c) => c[1]), [1, 2]);
  const resumedPhases = [];
  let resumedFlag = false;
  const result = await driver.runResumableUpload({
    projectId: 'p1', source: makeSource(10, 4), api: server.api,
    onProgress: (p) => { resumedPhases.push(p); if (p.resumed) resumedFlag = true; },
  });
  assert.equal(result.fileId, 'f1');
  assert.equal(resumedFlag, true, 'the driver reuses the in-progress session instead of creating a new one');
  assert.equal(server.calls.filter((c) => c[0] === 'create').length, 1);
  assert.deepEqual(server.calls.filter((c) => c[0] === 'put').map((c) => c[1]), [1, 2, 2, 3], 'part 1 is skipped on resume');
  const firstUploading = resumedPhases.find((p) => p.phase === 'uploading');
  assert.deepEqual(firstUploading.uploadedParts, [1]);
});

test('P4-03 upload driver: cancelling keeps the server session resumable', async () => {
  const server = fakeServer();
  const controller = new AbortController();
  await assert.rejects(
    () => driver.runResumableUpload({
      projectId: 'p1', source: makeSource(10, 4), api: server.api, signal: controller.signal,
      onProgress: (p) => { if (p.phase === 'uploading' && p.percent >= 40) controller.abort(); },
    }),
    (error) => error instanceof driver.UploadCancelledError && error.uploadId !== null,
  );
  assert.equal(server.sessions.get('u1').status, 'in_progress', 'cancel leaves the session in progress');
  assert.equal(server.calls.filter((c) => c[0] === 'complete').length, 0);
});
