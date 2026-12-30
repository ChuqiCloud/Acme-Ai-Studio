import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/** Phone pairing helpers shown by the web studio dialog (task P4-03). */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'pairing.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'pairing-test-'));
const modulePath = join(dir, 'pairing.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const pairing = await import(pathToFileURL(modulePath).href);

test('P4-03 web pairing: format and normalize use the six-character unambiguous alphabet', () => {
  assert.equal(pairing.formatPairingCode('ABCDEF'), 'ABC-DEF');
  assert.equal(pairing.formatPairingCode('ABC'), 'ABC');
  assert.equal(pairing.normalizePairingCode('abc - def'), 'ABCDEF');
  assert.equal(pairing.normalizePairingCode('ABCDE'), null, 'too short');
  assert.equal(pairing.normalizePairingCode('ABCDE0'), null, 'zero is not in the alphabet');
  assert.equal(pairing.normalizePairingCode('ABCDE1'), null, 'one is not in the alphabet');
  assert.equal(pairing.normalizePairingCode('OOOOOO'), null, 'letter O is excluded');
  assert.equal(pairing.normalizePairingCode('ZZZZZZ'), 'ZZZZZZ');
});

test('P4-03 web pairing: QR payload is the acme-studio pairing deep link', () => {
  assert.equal(pairing.pairingQrPayload('ABCDEF'), 'acme-studio://pair?code=ABC-DEF');
  assert.equal(pairing.pairingQrPayload('abc-def'), 'acme-studio://pair?code=ABC-DEF');
  assert.equal(pairing.pairingQrPayload('odd'), 'acme-studio://pair?code=odd', 'non-codes pass through unchanged');
});

test('P4-03 web pairing: countdown clamps at zero and formats mm:ss', () => {
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  assert.equal(pairing.pairingSecondsLeft('2026-12-30T00:00:45.000Z', now), 45);
  assert.equal(pairing.pairingSecondsLeft('2026-12-30T00:00:45.001Z', now), 46, 'partial seconds round up');
  assert.equal(pairing.pairingSecondsLeft('2026-12-29T23:59:59.000Z', now), 0, 'past dates clamp to zero');
  assert.equal(pairing.pairingSecondsLeft('not-a-date', now), 0);
  assert.equal(pairing.countdownLabel(0), '0:00');
  assert.equal(pairing.countdownLabel(9), '0:09');
  assert.equal(pairing.countdownLabel(60), '1:00');
  assert.equal(pairing.countdownLabel(119), '1:59');
  assert.equal(pairing.countdownLabel(-5), '0:00');
});

test('P4-03 web pairing: only pending unexpired codes are still live', () => {
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  const later = '2026-12-30T00:02:00.000Z';
  assert.equal(pairing.pairingIsLive('pending', later, now), true);
  assert.equal(pairing.pairingIsLive('claimed', later, now), false);
  assert.equal(pairing.pairingIsLive('cancelled', later, now), false);
  assert.equal(pairing.pairingIsLive('pending', '2026-12-29T23:59:59.000Z', now), false);
  assert.equal(pairing.PAIRING_TTL_SECONDS, 120);
  assert.equal(pairing.PAIRING_POLL_MS, 2000);
});
