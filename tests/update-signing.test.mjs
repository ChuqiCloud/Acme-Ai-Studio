import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { loadKeyPair, signMinisignPrehashed, buildManifest } from '../scripts/build-update-manifest.mjs';

test('Minisign update signing: produces prehashed Ed25519 signature accepted by minisign-verify format rules', () => {
  const seed = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex').toString('base64');
  const kp = loadKeyPair(seed);
  const manifest = buildManifest({
    version: '0.2.0',
    notes: 'preview',
    pubDate: '2026-12-30T00:00:00.000Z',
    artifacts: { 'windows-x86_64': { url: 'https://github.com/ChuqiCloud/Acme-Ai-Studio/releases/download/v0.2.0-preview.1/app.exe', sha256: 'a'.repeat(64), size: 123 } },
  });
  const minisig = signMinisignPrehashed(Buffer.from(manifest, 'utf8'), kp, 'timestamp:1798598400\tfile:update-manifest.json');
  const lines = minisig.trim().split('\n');
  assert.equal(lines.length, 4);
  assert.ok(lines[2].startsWith('trusted comment: '));

  // Independent verification (not reusing our signing helper logic blindly):
  const pkBin = Buffer.from(kp.encoded, 'base64');
  assert.equal(pkBin.length, 42);
  assert.equal(pkBin.subarray(0, 2).toString('ascii'), 'ED');
  assert.ok(pkBin.subarray(2, 10).equals(kp.keyId));
  const rawPub = pkBin.subarray(10, 42);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), rawPub]);
  const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  const bin1 = Buffer.from(lines[1], 'base64');
  assert.equal(bin1.subarray(0, 2).toString('ascii'), 'ED');
  assert.ok(bin1.subarray(2, 10).equals(kp.keyId));
  const sig = bin1.subarray(10);
  const globalSig = Buffer.from(lines[3], 'base64');
  const digest = createHash('blake2b512').update(Buffer.from(manifest, 'utf8')).digest();
  assert.ok(cryptoVerify(null, digest, publicKey, sig), 'ed25519 over blake2b512(manifest) verifies');
  const trustedBody = lines[2].slice('trusted comment: '.length);
  assert.ok(cryptoVerify(null, Buffer.concat([sig, Buffer.from(trustedBody, 'utf8')]), publicKey, globalSig), 'global signature over sig || trusted_comment verifies');

  // Tampered manifest fails signature check.
  const tamperedDigest = createHash('blake2b512').update(Buffer.from(manifest.replace('0.2.0', '9.9.9'), 'utf8')).digest();
  assert.equal(cryptoVerify(null, tamperedDigest, publicKey, sig), false);
});
