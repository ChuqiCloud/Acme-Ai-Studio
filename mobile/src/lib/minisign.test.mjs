import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { transform } from 'esbuild';

const libDir = fileURLToPath(new URL('../../src/lib/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'acme-minisign-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const source = readFileSync(join(libDir, 'minisign.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
writeFileSync(join(dir, 'minisign.mjs'), transpiled.code, 'utf8');
const m = await import(pathToFileURL(join(dir, 'minisign.mjs')).href);

const fxDir = new URL('../../../desktop/core/tests/fixtures/', import.meta.url);
const MANIFEST = readFileSync(new URL('update-manifest.json', fxDir), 'utf8');
const SIG = readFileSync(new URL('update-manifest.json.minisig', fxDir), 'utf8');
const LEGACY_SIG = readFileSync(new URL('update-manifest.legacy.minisig', fxDir), 'utf8');
const PUB = readFileSync(new URL('update-test.pub', fxDir), 'utf8').trim();
const OTHER_PUB = readFileSync(new URL('update-other.pub', fxDir), 'utf8').trim();

// Independent Node crypto implementation (matches Rust minisign-verify behavior).
const nodeCrypto = {
  blake2b64(data) {
    return createHash('blake2b512').update(data).digest();
  },
  ed25519Verify(sig, msg, rawPub) {
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(rawPub)]);
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(msg), key, Buffer.from(sig));
  },
};

test('mobile minisign verifier matches Rust fixtures and fails closed on tampering', () => {
  const ok = m.verifySignedManifest(MANIFEST, SIG, PUB, nodeCrypto);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.manifest.version, '0.2.0');
  assert.equal(ok.manifest.platforms['windows-x86_64'].size, 20);

  const tampered = m.verifySignedManifest(MANIFEST.replace('"0.2.0"', '"9.9.9"'), SIG, PUB, nodeCrypto);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'INVALID_SIGNATURE');

  const wrongKey = m.verifySignedManifest(MANIFEST, SIG, OTHER_PUB, nodeCrypto);
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.code, 'KEY_MISMATCH');

  // Non-prehashed legacy signature (alg 'Ed') must be refused by our prehashed-only verifier.
  const legacy = m.verifySignedManifest(MANIFEST, LEGACY_SIG, PUB, nodeCrypto);
  assert.equal(legacy.ok, false);
});

test('preview sequence and versionCode ordering is exact and prevents downgrades', () => {
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5-preview.1', 6, '0.2.5', 'v0.2.5-preview.2', 7), true);
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5-preview.2', 7, '0.2.5', 'v0.2.5-preview.1', 6), false);
  assert.equal(m.isReleaseNewer('0.2.5', null, 6, '0.2.5', 'v0.2.5-preview.2', 7), true);
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5-preview.1', 6, '0.2.5', 'v0.2.5-preview.1', 6), false);
  assert.equal(m.isReleaseNewer('0.2.4', null, 5, '0.2.5', 'v0.2.5-preview.1', 6), true);
  assert.equal(m.isReleaseNewer('0.2.6', 'v0.2.6', 8, '0.2.5', 'v0.2.5-preview.1', 6), false);
  // Anti-downgrade: never accept a lower versionCode even if tag strings would suggest otherwise.
  assert.equal(m.isReleaseNewer('0.2.5', null, 7, '0.2.5', 'v0.2.5-preview.2', 6), false);
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5-preview.2', 7, '0.2.5', 'v0.2.5-preview.2', 7), false);
  // Preview sequence can still distinguish builds when both sides have tag and versionCode unknown.
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5-preview.1', null, '0.2.5', 'v0.2.5-preview.2', null), true);
  // Stable release is newer than preview of the same native version when versionCode ties.
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5-preview.2', 7, '0.2.5', 'v0.2.5', 7), true);
  assert.equal(m.isReleaseNewer('0.2.5', 'v0.2.5', 7, '0.2.5', 'v0.2.5-preview.2', 7), false);
});
