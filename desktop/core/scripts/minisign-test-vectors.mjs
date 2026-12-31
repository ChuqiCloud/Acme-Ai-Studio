// Test-only minisign-compatible vectors for desktop/core/tests/update_tests.rs (P4-05).
// The seeds below are public test material and must never be used to sign real installers.
// Run: node desktop/core/scripts/minisign-test-vectors.mjs
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function keyPair(seedText) {
  const seed = createHash('sha256').update(seedText).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = spki.subarray(spki.length - 32);
  const keyId = createHash('sha256').update('acme-key-id:' + seedText).digest().subarray(0, 8);
  const encoded = Buffer.concat([Buffer.from('ED'), keyId, publicKey]).toString('base64');
  return { privateKey, publicKey, keyId, encoded };
}

function signMinisign(data, kp, prehashed, comment) {
  const alg = Buffer.from(prehashed ? 'ED' : 'Ed');
  const message = prehashed ? createHash('blake2b512').update(data).digest() : data;
  const sig = sign(null, message, kp.privateKey);
  const globalSig = sign(null, Buffer.concat([sig, Buffer.from(comment, 'utf8')]), kp.privateKey);
  return [
    'untrusted comment: signature from acme test key',
    Buffer.concat([alg, kp.keyId, sig]).toString('base64'),
    'trusted comment: ' + comment,
    globalSig.toString('base64'),
  ].join('\n') + '\n';
}

const artifact = Buffer.from('acme-installer-bytes');
const artifactSha256 = sha256Hex(artifact);
const manifest = JSON.stringify({
  version: '0.2.0',
  notes: '修复审片同步并改进日志脱敏',
  pub_date: '2026-12-30T08:00:00Z',
  platforms: {
    'windows-x86_64': {
      url: 'https://studio.example/downloads/AcmeAIStudio_0.2.0_x64-setup.exe',
      sha256: artifactSha256,
      size: artifact.length,
    },
    'linux-x86_64': {
      url: 'https://studio.example/downloads/AcmeAIStudio_0.2.0_amd64.deb',
      sha256: artifactSha256,
      size: artifact.length,
    },
  },
}, null, 2) + '\n';

const primary = keyPair('acme-desktop-update-test-key-v1');
const other = keyPair('acme-desktop-update-other-key-v1');
const comment = 'timestamp:1798598400\tfile:latest.json';
const manifestBytes = Buffer.from(manifest, 'utf8');

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures');
mkdirSync(fixtures, { recursive: true });
writeFileSync(join(fixtures, 'update-manifest.json'), manifest, 'utf8');
writeFileSync(join(fixtures, 'update-manifest.json.minisig'), signMinisign(manifestBytes, primary, true, comment), 'utf8');
writeFileSync(join(fixtures, 'update-manifest.legacy.minisig'), signMinisign(manifestBytes, primary, false, comment), 'utf8');
writeFileSync(join(fixtures, 'update-test.pub'), primary.encoded + '\n', 'utf8');
writeFileSync(join(fixtures, 'update-other.pub'), other.encoded + '\n', 'utf8');
// Preview-to-preview upgrade fixture: native version stays 0.2.5 while preview number advances.
const previewManifest = JSON.stringify({
  version: '0.2.5',
  release_tag: 'v0.2.5-preview.2',
  version_code: 6,
  channel: 'preview',
  notes: '预览版序号递进测试',
  pub_date: '2026-12-31T08:00:00Z',
  platforms: {
    'windows-x86_64': {
      url: 'https://studio.example/downloads/AcmeAIStudio_0.2.5_windows-x86_64-setup.exe',
      sha256: artifactSha256,
      size: artifact.length,
    },
    'mobile-android': {
      url: 'https://studio.example/downloads/AcmeAIStudio_0.2.5_android.apk',
      sha256: artifactSha256,
      size: artifact.length,
      version_code: 6,
    },
  },
}, null, 2) + '\n';
writeFileSync(join(fixtures, 'update-preview2-manifest.json'), previewManifest, 'utf8');
writeFileSync(join(fixtures, 'update-preview2-manifest.json.minisig'), signMinisign(Buffer.from(previewManifest, 'utf8'), primary, true, 'timestamp:1798694400\tfile:update-manifest.json'), 'utf8');

console.log(JSON.stringify({
  artifactSha256,
  artifactSize: artifact.length,
  publicKey: primary.encoded,
  otherPublicKey: other.encoded,
  manifestSha256: sha256Hex(manifestBytes),
}, null, 2));
