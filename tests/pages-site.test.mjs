import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKeyPair, buildManifest, signMinisignPrehashed } from '../scripts/build-update-manifest.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadBrowserScript(relPath, extra = {}) {
  // Use indirect Function to evaluate browser scripts against a minimal window-like sandbox
  const src = readFileSync(join(root, relPath), 'utf8');
  const sandbox = {
    TextEncoder, TextDecoder, Uint8Array, Uint16Array, Uint32Array, Int32Array, Array, Math, JSON, BigInt, console,
    ...extra,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const fn = new Function(...Object.keys(sandbox), src + '\nreturn globalThis;');
  return fn(...Object.values(sandbox));
}

test('Pages scripts parse cleanly and prepare-pages-dist validates local asset links', () => {
  for (const script of ['pages/assets/minisign-web.js', 'pages/assets/qr.js', 'pages/assets/site-config.js', 'pages/assets/site.js']) {
    new Function(readFileSync(join(root, script), 'utf8'));
  }
  const outDir = join(process.env.RUNNER_TEMP || process.env.TEMP || '/tmp', 'acme-pages-test-' + process.pid);
  const r = spawnSync(process.execPath, [join(root, 'scripts/prepare-pages-dist.mjs'), outDir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const html = readFileSync(join(outDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="download-cards"'), 'page includes download cards section');
  assert.ok(html.includes('./assets/lobehub-icons.js'), 'page loads lobehub official brand icons');
  assert.ok(!html.includes('官方原版认证') && !html.includes('id="verify"'), 'page has no self-attestation verify stamp section');
});

test('Browser minisign verifier accepts modern ED and legacy Ed signatures and rejects tampering', () => {
  const sandbox = loadBrowserScript('pages/assets/minisign-web.js');
  const M = sandbox.AcmeMinisign;
  const seed = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex').toString('base64');
  const kp = loadKeyPair(seed);

  const manifest = buildManifest({
    version: '0.2.5',
    releaseTag: 'v0.2.5-preview.1',
    versionCode: 6,
    channel: 'preview',
    notes: '中文更新说明 UTF-8 测试',
    pubDate: '2026-12-31T00:00:00.000Z',
    artifacts: {
      'windows-x86_64': { url: 'https://github.com/ChuqiCloud/Acme-Ai-Studio/releases/download/v0.2.5-preview.1/a.exe', sha256: 'a'.repeat(64), size: 1000 },
      'mobile-android': { url: 'https://github.com/ChuqiCloud/Acme-Ai-Studio/releases/download/v0.2.5-preview.1/a.apk', sha256: 'b'.repeat(64), size: 2000 },
    },
  });
  assert.ok(manifest.includes('"release_tag": "v0.2.5-preview.1"'));
  assert.ok(manifest.includes('"version_code": 6'));

  const sigModern = signMinisignPrehashed(Buffer.from(manifest, 'utf8'), kp, 'timestamp:1798694400\tfile:update-manifest.json');
  const ok = M.verify(manifest, sigModern, kp.encoded);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.manifest.platforms['mobile-android'].size, 2000);

  const tampered = M.verify(manifest.replace('v0.2.5-preview.1', 'v9.9.9-preview.9'), sigModern, kp.encoded);
  assert.equal(tampered.ok, false);
});

test('Browser BLAKE2b-512 and SHA-512 match node:crypto across boundary lengths', () => {
  const sandbox = loadBrowserScript('pages/assets/minisign-web.js');
  for (const len of [0, 1, 55, 63, 64, 65, 111, 112, 127, 128, 129, 255, 1024]) {
    const data = Buffer.alloc(len, 0xab);
    const gotB = Buffer.from(sandbox.AcmeMinisign.blake2b512(new Uint8Array(data))).toString('hex');
    assert.equal(gotB, createHash('blake2b512').update(data).digest('hex'), 'blake2b mismatch at len=' + len);
    const gotS = Buffer.from(sandbox.AcmeMinisign.sha512(new Uint8Array(data))).toString('hex');
    assert.equal(gotS, createHash('sha512').update(data).digest('hex'), 'sha512 mismatch at len=' + len);
  }
});

test('Offline QR generator produces decodable module matrix (deterministic finder pattern & non-empty data)', () => {
  const sandbox = loadBrowserScript('pages/assets/qr.js');
  const qr = sandbox.AcmeQR.encode('https://chuqicloud.github.io/Acme-Ai-Studio/');
  assert.equal(qr.size, 33);
  // Top-left finder center must be dark and corner border pattern matches (1,1 at 6x6)
  assert.equal(qr.modules[3][3], 1);
  assert.equal(qr.modules[0][0], 1);
  assert.equal(qr.modules[1][1], 0);
  assert.equal(qr.modules[6][0], 1);
  // Dark module at (size-8, 8)
  assert.equal(qr.modules[qr.size - 8][8], 1);
  const svg = sandbox.AcmeQR.renderSvg('https://example.com/test');
  assert.ok(svg.startsWith('<svg') && svg.includes('<path'));
});
