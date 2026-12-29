import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'mediaCache.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'media-cache-test-'));
const modulePath = join(dir, 'mediaCache.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const { MediaCache } = await import(pathToFileURL(modulePath).href);

function blob(size) {
  return new Blob([new Uint8Array(size).fill(1)]);
}

test('P4-01 media cache dedupes concurrent loads and serves repeats from cache', async () => {
  const cache = new MediaCache({ maxEntries: 4, maxBytes: 100 });
  let calls = 0;
  const fetcher = async () => { calls += 1; await Promise.resolve(); return blob(10); };
  const [a, b] = await Promise.all([cache.load('p:f1', fetcher), cache.load('p:f1', fetcher)]);
  assert.equal(calls, 1, 'two concurrent consumers share one request');
  assert.equal(a.size, 10);
  assert.equal(b.size, 10);
  const c = await cache.load('p:f1', fetcher);
  assert.equal(calls, 1, 'a repeat read never hits the network');
  assert.equal(c.size, 10);
  assert.equal(cache.stats.misses, 1);
  assert.equal(cache.stats.hits, 1, 'the cached hit is counted');
});

test('P4-01 media cache evicts least-recently-used entries by count and by bytes', async () => {
  let tick = 0;
  const cache = new MediaCache({ maxEntries: 2, maxBytes: 100, now: () => (tick += 1) });
  await cache.load('a', async () => blob(10));
  await cache.load('b', async () => blob(10));
  assert.ok(cache.peek('a') !== null);
  // Touch 'a' so 'b' becomes the least recently used.
  cache.get('a');
  await cache.load('c', async () => blob(10));
  assert.equal(cache.count, 2);
  assert.ok(cache.peek('a') !== null, 'recently used entry survives');
  assert.equal(cache.peek('b'), null, 'least recently used entry is evicted');
  assert.ok(cache.peek('c') !== null);

  const small = new MediaCache({ maxEntries: 10, maxBytes: 25 });
  await small.load('x', async () => blob(10));
  await small.load('y', async () => blob(10));
  await small.load('z', async () => blob(10));
  assert.equal(small.bytes, 20, 'byte budget evicts the oldest entries');
  assert.equal(small.peek('x'), null);
  assert.ok(small.peek('y') !== null && small.peek('z') !== null);
  await small.load('huge', async () => blob(40));
  assert.equal(small.peek('huge'), null, 'a blob larger than the whole budget is not cached');
  assert.equal(small.bytes, 20);
});

test('P4-01 media cache recovers after a failed fetch and reports stats', async () => {
  const cache = new MediaCache({ maxEntries: 4, maxBytes: 100 });
  let attempt = 0;
  const flaky = async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('network down');
    return blob(5);
  };
  await assert.rejects(() => cache.load('k', flaky), /network down/);
  assert.equal(cache.count, 0);
  const ok = await cache.load('k', flaky);
  assert.equal(ok.size, 5);
  assert.equal(cache.count, 1);
  assert.deepEqual(cache.stats, { count: 1, bytes: 5, hits: 0, misses: 2, evictions: 0 });
  cache.clear();
  assert.equal(cache.count, 0);
  assert.equal(cache.bytes, 0);
  // Overwriting an existing key replaces its byte accounting instead of double-counting.
  cache.set('same', blob(10));
  cache.set('same', blob(4));
  assert.equal(cache.bytes, 4);
});
