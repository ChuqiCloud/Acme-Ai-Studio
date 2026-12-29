import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Resumable upload driver (task P4-02) transpiled alongside its plan helper: the WebView must
 * reuse a matching in-progress session, skip accepted parts and leave the session behind on cancel.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'upload-driver-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const planCode = (await transform(readFileSync(join(root, 'src', 'lib', 'uploadPlan.ts'), 'utf8'), { loader: 'ts', format: 'esm', target: 'es2022' })).code;
writeFileSync(join(dir, 'uploadPlan.mjs'), planCode, 'utf8');
const driverCode = (await transform(readFileSync(join(root, 'src', 'lib', 'uploadDriver.ts'), 'utf8'), { loader: 'ts', format: 'esm', target: 'es2022' })).code
  .replaceAll('./uploadPlan', './uploadPlan.mjs').replaceAll("./uploadPlan\"", "./uploadPlan.mjs\"");
writeFileSync(join(dir, 'uploadDriver.mjs'), driverCode, 'utf8');
const driver = await import(pathToFileURL(join(dir, 'uploadDriver.mjs')).href);

const CHECKSUM = 'a'.repeat(64);
const PARTS = { 1: 'AAAA', 2: 'BBBB', 3: 'CC' };

function makeSource(over = {}) {
  const reads = [];
  return {
    reads,
    source: {
      name: 'clip.mp4', byteSize: 10, chunkSize: 4, totalChunks: 3, checksum: CHECKSUM, contentType: 'video/mp4',
      async readPart(partNo) {
        reads.push(partNo);
        return { content_base64: PARTS[partNo], checksum: 'c' + partNo };
      },
      ...over,
    },
  };
}

function makeApi(initial = [], over = {}) {
  const calls = { uploads: 0, uploadSession: [], create: [], put: [], complete: [] };
  const sessions = new Map();
  for (const session of initial) sessions.set(session.id, { ...session, uploadedParts: [...session.uploadedParts] });
  const api = {
    calls,
    sessions,
    async uploads() { calls.uploads += 1; return { uploads: [...sessions.values()].map((s) => ({ ...s })) }; },
    async uploadSession(projectId, uploadId) { calls.uploadSession.push(uploadId); return { upload: { ...sessions.get(uploadId) } }; },
    async createUploadSession(projectId, input) {
      calls.create.push(input);
      const id = 'up-' + (sessions.size + 1);
      const session = { id, status: 'in_progress', name: input.name, byteSize: input.byteSize, chunkSize: input.chunkSize ?? 4194304, totalChunks: Math.ceil(input.byteSize / (input.chunkSize ?? 4194304)), checksum: input.checksum ?? null, uploadedParts: [], receivedBytes: 0 };
      sessions.set(id, session);
      return { ...session };
    },
    async putUploadPart(projectId, uploadId, partNo, input) {
      calls.put.push({ partNo, input });
      const session = sessions.get(uploadId);
      if (!session.uploadedParts.includes(partNo)) session.uploadedParts.push(partNo);
      return { upload: { ...session, uploadedParts: [...session.uploadedParts] }, part: { partNo }, replayed: false };
    },
    async completeUpload(projectId, uploadId) {
      calls.complete.push(uploadId);
      return { upload: { ...sessions.get(uploadId), status: 'completed' }, fileId: 'f1', mediaObjectId: 'm1', checksum: CHECKSUM, byteSize: 10, replayed: false };
    },
    ...over,
  };
  return api;
}

function sessionRow(over = {}) {
  return { id: 'up-0', status: 'in_progress', name: 'clip.mp4', byteSize: 10, chunkSize: 4, totalChunks: 3, checksum: CHECKSUM, uploadedParts: [], receivedBytes: 0, ...over };
}

test('P4-02 upload driver: fresh upload sends every part in order and completes', async () => {
  const { source, reads } = makeSource();
  const api = makeApi([]);
  const phases = [];
  const result = await driver.runResumableUpload({ projectId: 'p1', source, api, onProgress: (p) => phases.push(p) });

  assert.deepEqual(reads, [1, 2, 3]);
  assert.equal(api.calls.create.length, 1);
  assert.deepEqual(api.calls.create[0], { name: 'clip.mp4', contentType: 'video/mp4', byteSize: 10, chunkSize: 4, checksum: CHECKSUM });
  assert.deepEqual(api.calls.put.map((p) => p.partNo), [1, 2, 3]);
  assert.deepEqual(api.calls.put[0].input, { contentBase64: 'AAAA', checksum: 'c1' });
  assert.deepEqual(api.calls.complete, ['up-1']);
  assert.equal(result.upload.status, 'completed');
  assert.equal(phases[0].phase, 'matching');
  assert.equal(phases[0].resumed, false);
  const uploading = phases.filter((p) => p.phase === 'uploading');
  assert.deepEqual(uploading.map((p) => p.uploadedParts.length), [0, 1, 2, 3]);
  assert.equal(uploading.at(-1).percent, 100);
  assert.deepEqual(uploading.map((p) => p.receivedBytes), [0, 4, 8, 10]);
  assert.equal(phases.at(-2).phase, 'completing');
  assert.equal(phases.at(-1).phase, 'done');
});

test('P4-02 upload driver: resumes a matching in-progress session and skips accepted parts', async () => {
  const { source, reads } = makeSource();
  const api = makeApi([sessionRow({ id: 'up-old', uploadedParts: [1, 3] })]);
  const phases = [];
  const result = await driver.runResumableUpload({ projectId: 'p1', source, api, onProgress: (p) => phases.push(p) });

  assert.equal(api.calls.create.length, 0, 'a matching session is reused, not recreated');
  assert.deepEqual(api.calls.uploadSession, ['up-old']);
  assert.deepEqual(reads, [2], 'only the missing part is read from disk');
  assert.deepEqual(api.calls.put.map((p) => p.partNo), [2]);
  assert.equal(api.calls.complete[0], 'up-old');
  assert.equal(result.replayed, false);
  const first = phases.find((p) => p.phase === 'uploading');
  assert.equal(first.resumed, true);
  assert.deepEqual(first.uploadedParts, [1, 3]);
  assert.deepEqual(first.missingParts, [2]);
  assert.equal(first.receivedBytes, 6);
  assert.equal(first.percent, 60);
});

test('P4-02 upload driver: ignores sessions that differ in status, size, chunks or checksum', async () => {
  const mismatches = [
    sessionRow({ id: 'a', status: 'completed' }),
    sessionRow({ id: 'b', status: 'failed' }),
    sessionRow({ id: 'c', name: 'other.mp4' }),
    sessionRow({ id: 'd', byteSize: 11 }),
    sessionRow({ id: 'e', chunkSize: 5 }),
    sessionRow({ id: 'f', totalChunks: 4 }),
    sessionRow({ id: 'g', checksum: 'b'.repeat(64) }),
    sessionRow({ id: 'h', checksum: null }),
  ];
  const { source } = makeSource();
  const api = makeApi(mismatches);
  await driver.runResumableUpload({ projectId: 'p1', source, api });
  assert.equal(api.calls.uploadSession.length, 0);
  assert.equal(api.calls.create.length, 1, 'no compatible session means a new one');
  assert.equal(api.calls.complete[0], 'up-9');
});

test('P4-02 upload driver: cancellation stops the loop and keeps the server session', async () => {
  const controller = new AbortController();
  const reads = [];
  const source = {
    name: 'clip.mp4', byteSize: 10, chunkSize: 4, totalChunks: 3, checksum: CHECKSUM, contentType: 'video/mp4',
    async readPart(partNo) {
      reads.push(partNo);
      if (partNo === 2) controller.abort();
      return { content_base64: PARTS[partNo], checksum: 'c' + partNo };
    },
  };
  const api = makeApi([]);
  await assert.rejects(
    () => driver.runResumableUpload({ projectId: 'p1', source, api, signal: controller.signal }),
    (error) => error instanceof driver.UploadCancelledError && error.uploadId === 'up-1',
  );
  assert.deepEqual(reads, [1, 2], 'part 3 is never read after the abort');
  assert.deepEqual(api.calls.put.map((p) => p.partNo), [1], 'the part read right before abort is not sent');
  assert.equal(api.calls.complete.length, 0, 'a cancelled upload never completes');
  assert.equal(api.sessions.get('up-1').status, 'in_progress', 'the session stays resumable');
  assert.deepEqual(api.sessions.get('up-1').uploadedParts, [1]);
});

test('P4-02 upload driver: an already-aborted signal refuses before creating a session', async () => {
  const controller = new AbortController();
  controller.abort();
  const { source } = makeSource();
  const api = makeApi([]);
  await assert.rejects(
    () => driver.runResumableUpload({ projectId: 'p1', source, api, signal: controller.signal }),
    (error) => error instanceof driver.UploadCancelledError && error.uploadId === null,
  );
  assert.equal(api.calls.uploads, 0, 'no server call happens once the caller already cancelled');
  assert.equal(api.calls.create.length, 0, 'no session is created for an already-cancelled upload');
  assert.equal(api.calls.put.length, 0);
  assert.equal(api.calls.complete.length, 0);
});
