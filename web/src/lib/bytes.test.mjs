import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/** Byte helpers for the desktop bridge (task P4-02): base64 round-trips and size formatting. */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'bytes.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'bytes-test-'));
const modulePath = join(dir, 'bytes.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const bytes = await import(pathToFileURL(modulePath).href);

test('P4-02 bytes: base64 round-trips including empty, binary and multi-chunk input', () => {
  assert.equal(bytes.bytesToBase64(new Uint8Array([])), '');
  assert.equal(bytes.bytesToBase64(new Uint8Array([104, 105])), 'aGk=');
  const binary = new Uint8Array(70000);
  for (let index = 0; index < binary.length; index += 1) binary[index] = index % 256;
  const encoded = bytes.bytesToBase64(binary);
  const decoded = bytes.base64ToBytes(encoded);
  assert.equal(decoded.length, binary.length);
  assert.equal(decoded[0], 0);
  assert.equal(decoded[69999], 69999 % 256);
  const sample = bytes.base64ToBytes('aGVsbG8=');
  assert.deepEqual([...sample], [104, 101, 108, 108, 111]);
  assert.throws(() => bytes.base64ToBytes('***not-base64***'));
  const text = '修复审片同步 v0.2.0';
  assert.equal(bytes.base64ToText(bytes.bytesToBase64(new TextEncoder().encode(text))), text);
});

test('P4-02 bytes: formatBytes switches units and rejects bad input', () => {
  assert.equal(bytes.formatBytes(0), '0 B');
  assert.equal(bytes.formatBytes(1023), '1023 B');
  assert.equal(bytes.formatBytes(1024), '1.0 KB');
  assert.equal(bytes.formatBytes(1536), '1.5 KB');
  assert.equal(bytes.formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(bytes.formatBytes(2 * 1024 * 1024 * 1024), '2.00 GB');
  assert.equal(bytes.formatBytes(-1), '—');
  assert.equal(bytes.formatBytes(Number.NaN), '—');
});
