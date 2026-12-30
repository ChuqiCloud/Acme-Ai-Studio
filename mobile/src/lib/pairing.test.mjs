import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Pairing code input rules (P4-03). The phone normalizes a typed or scanned code with the same
 * alphabet as the server: no 0/O, no 1/I/L, six characters, case and dashes tolerated.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'pairing.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'mobile-pairing-test-'));
const modulePath = join(dir, 'pairing.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const pairing = await import(pathToFileURL(modulePath).href);

test('P4-03 pairing: normalize tolerates case, spaces and dashes but rejects ambiguous characters', () => {
  assert.equal(pairing.normalizePairingCode('abc-def'), 'ABCDEF');
  assert.equal(pairing.normalizePairingCode(' ABC DEF '), 'ABCDEF');
  assert.equal(pairing.normalizePairingCode('ab-cd-ef'), 'ABCDEF');
  assert.equal(pairing.normalizePairingCode('ABCDE'), null, 'five characters are not a code');
  assert.equal(pairing.normalizePairingCode('ABCDEFG'), null, 'seven characters are not a code');
  assert.equal(pairing.normalizePairingCode('AAAAA0'), null, '0 is not in the alphabet');
  assert.equal(pairing.normalizePairingCode('AAAAAI'), null, 'I is not in the alphabet');
  assert.equal(pairing.normalizePairingCode('AAAAAL'), null, 'L is not in the alphabet');
  assert.equal(pairing.normalizePairingCode('AAAAAO'), null, 'O is not in the alphabet');
  assert.equal(pairing.normalizePairingCode(''), null);
});

test('P4-03 pairing: formatting and live prefix check match the six-character code', () => {
  assert.equal(pairing.formatPairingCode('ABCDEF'), 'ABC-DEF');
  assert.equal(pairing.formatPairingCode('ABC'), 'ABC');
  assert.equal(pairing.isPairingCodePrefix('ab'), true);
  assert.equal(pairing.isPairingCodePrefix('abc-def'), true);
  assert.equal(pairing.isPairingCodePrefix('abcdefg'), false, 'a seventh character stops input');
  assert.equal(pairing.isPairingCodePrefix('AB0'), false, '0 is rejected while typing');
  assert.equal(pairing.isPairingCodePrefix(''), true);
});

test('P4-03 pairing: QR payloads are the bare code or a URL carrying code=', () => {
  assert.equal(pairing.pairingCodeFromQrPayload('ABC-DEF'), 'ABCDEF');
  assert.equal(pairing.pairingCodeFromQrPayload('abcdef'), 'ABCDEF');
  assert.equal(pairing.pairingCodeFromQrPayload('acme-studio://pair?code=ABC-DEF'), 'ABCDEF');
  assert.equal(pairing.pairingCodeFromQrPayload('https://studio.example/pair?code=abc%2Ddef&x=1'), 'ABCDEF');
  assert.equal(pairing.pairingCodeFromQrPayload('acme-studio://pair?x=1&code=GHJ-KMN'), 'GHJKMN');
  assert.equal(pairing.pairingCodeFromQrPayload('https://studio.example/pair'), null);
  assert.equal(pairing.pairingCodeFromQrPayload('https://studio.example/pair?code=OOOOOO'), null, 'O is not in the pairing alphabet');
  assert.equal(pairing.pairingCodeFromQrPayload('   '), null);
  assert.equal(pairing.pairingCodeFromQrPayload(''), null);
});

test('P4-03 pairing: countdown to expiry clamps at zero', () => {
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  assert.equal(pairing.pairingSecondsLeft('2026-12-30T00:02:00.000Z', now), 120);
  assert.equal(pairing.pairingSecondsLeft('2026-12-30T00:00:01.200Z', now), 2, 'rounds up partial seconds');
  assert.equal(pairing.pairingSecondsLeft('2026-12-30T00:00:00.000Z', now), 0);
  assert.equal(pairing.pairingSecondsLeft('2026-12-29T23:59:00.000Z', now), 0);
  assert.equal(pairing.pairingSecondsLeft('not-a-date', now), 0);
});
