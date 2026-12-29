import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/** Upload plan helpers shared with the server part arithmetic (task P4-02). */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'uploadPlan.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'upload-plan-test-'));
const modulePath = join(dir, 'uploadPlan.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const plan = await import(pathToFileURL(modulePath).href);

test('P4-02 upload plan: part byte lengths and out-of-range parts', () => {
  assert.equal(plan.partByteLength(10, 4, 3, 1), 4);
  assert.equal(plan.partByteLength(10, 4, 3, 2), 4);
  assert.equal(plan.partByteLength(10, 4, 3, 3), 2);
  assert.equal(plan.partByteLength(10, 4, 3, 0), 0);
  assert.equal(plan.partByteLength(10, 4, 3, 4), 0);
  assert.equal(plan.partByteLength(10, 4, 3, 1.5), 0);
  assert.equal(plan.partByteLength(8, 4, 2, 2), 4);
});

test('P4-02 upload plan: resume state lists missing parts, bytes and percent', () => {
  const fresh = plan.resumeState(10, 4, 3, []);
  assert.deepEqual(fresh.missingParts, [1, 2, 3]);
  assert.deepEqual(fresh.uploadedParts, []);
  assert.equal(fresh.receivedBytes, 0);
  assert.equal(fresh.totalBytes, 10);
  assert.equal(fresh.percent, 0);

  const partial = plan.resumeState(10, 4, 3, [3, 1, 99, 0, 1]);
  assert.deepEqual(partial.uploadedParts, [1, 3], 'sorted, deduped and bounded by totalChunks');
  assert.deepEqual(partial.missingParts, [2]);
  assert.equal(partial.receivedBytes, 6, 'part 3 is the short tail part');
  assert.equal(partial.percent, 60);

  const done = plan.resumeState(10, 4, 3, [1, 2, 3]);
  assert.deepEqual(done.missingParts, []);
  assert.equal(done.percent, 100);
  assert.equal(done.receivedBytes, 10);

  const empty = plan.resumeState(0, 4, 0, []);
  assert.equal(empty.percent, 0, 'zero-byte input never divides by zero');
});

test('P4-02 upload plan: grant paths, base names and content types', () => {
  assert.equal(plan.joinGrantPath('C:\\media', 'a.mp4'), 'C:\\media\\a.mp4');
  assert.equal(plan.joinGrantPath('C:\\media\\', 'a.mp4'), 'C:\\media\\a.mp4');
  assert.equal(plan.joinGrantPath('/home/u/media', 'a.mp4'), '/home/u/media/a.mp4');
  assert.equal(plan.joinGrantPath('/home/u/media/', 'a.mp4'), '/home/u/media/a.mp4');
  assert.equal(plan.baseName('C:\\media\\clip.mp4'), 'clip.mp4');
  assert.equal(plan.baseName('/home/u/clip.mp4'), 'clip.mp4');
  assert.equal(plan.baseName('plain.txt'), 'plain.txt');
  assert.equal(plan.baseName(''), '');

  assert.equal(plan.contentTypeForName('clip.mp4'), 'video/mp4');
  assert.equal(plan.contentTypeForName('CLIP.MP4'), 'video/mp4');
  assert.equal(plan.contentTypeForName('still.png'), 'image/png');
  assert.equal(plan.contentTypeForName('photo.jpeg'), 'image/jpeg');
  assert.equal(plan.contentTypeForName('track.mp3'), 'audio/mpeg');
  assert.equal(plan.contentTypeForName('bundle.zip'), 'application/zip');
  assert.equal(plan.contentTypeForName('README'), 'application/octet-stream');
  assert.equal(plan.contentTypeForName('made.up.ext'), 'application/octet-stream');
});
