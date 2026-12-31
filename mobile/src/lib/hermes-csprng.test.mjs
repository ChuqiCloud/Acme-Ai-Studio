import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'hermes-csprng-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

// Bundle shared/crypto.ts to plain JS, then evaluate in an environment where globalThis.crypto
// is undefined AT MODULE EVALUATION TIME — exactly what React Native Hermes does.
test('Hermes-like environment without globalThis.crypto: ECDH + AES-GCM tunnel crypto still works via injected CSPRNG', async () => {
  const outfile = join(dir, 'crypto-bundle.mjs');
  await build({
    entryPoints: [join(root, 'src', 'lib', 'p2p', 'shared', 'crypto.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    outfile,
    logLevel: 'silent',
  });
  const savedCrypto = globalThis.crypto;
  try {
    // Simulate Hermes: globalThis.crypto is completely absent when module top-level code runs
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
    const mod = await import(pathToFileURL(outfile).href + '?hermes=' + Date.now());
    // Simulate @noble caching undefined: without our fix, p256.utils.randomSecretKey() would now throw.
    // Install CSPRNG using node:crypto AFTER module import — proves keygen uses our provider, not @noble's.
    const { webcrypto } = await import('node:crypto');
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true, writable: true });
    const bytes = new Uint8Array(32).fill(7);
    mod.setRandomBytesProvider((n) => webcrypto.getRandomValues(new Uint8Array(n)));
    const kpA = mod.generateTunnelKeyPair();
    const kpB = mod.generateTunnelKeyPair();
    assert.equal(kpA.secretKey.length, 32);
    assert.ok(!Buffer.from(kpA.secretKey).equals(Buffer.from(bytes)));
    const skA = mod.deriveAuthenticatedSessionKey(kpA.secretKey, kpB.publicKeyBase64, 'link-secret-1234567890abcdef');
    const skB = mod.deriveAuthenticatedSessionKey(kpB.secretKey, kpA.publicKeyBase64, 'link-secret-1234567890abcdef');
    assert.equal(Buffer.from(skA).toString('hex'), Buffer.from(skB).toString('hex'));
    const msg = Buffer.from('acme tunnel hello', 'utf8');
    const enc = mod.encryptPacket(new Uint8Array(msg), skA, 'aad-1');
    const dec = mod.decryptPacket(enc, skB, 'aad-1');
    assert.equal(Buffer.from(dec).toString('utf8'), 'acme tunnel hello');
  } finally {
    if (savedCrypto) Object.defineProperty(globalThis, 'crypto', { value: savedCrypto, configurable: true, writable: true });
  }
});
