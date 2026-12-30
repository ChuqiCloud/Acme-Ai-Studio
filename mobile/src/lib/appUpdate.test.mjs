import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone update policy (P4-05): the app version matches app.json, semver ordering handles
 * prereleases, /health/live parsing drops malformed policies, and the evaluator yields
 * required (below minVersion), optional (below latestVersion) or ok.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-update-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const source = readFileSync(join(libDir, 'appUpdate.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
writeFileSync(join(dir, 'appUpdate.mjs'), transpiled.code, 'utf8');
const update = await import(pathToFileURL(join(dir, 'appUpdate.mjs')).href);

test('P4-05 mobile update: APP_VERSION tracks app.json and semver comparison is exact', () => {
  const appJson = JSON.parse(readFileSync(new URL('../../app.json', import.meta.url), 'utf8'));
  assert.equal(update.APP_VERSION, appJson.expo.version);
  assert.equal(update.compareVersions('0.1.0', '0.1.0'), 0);
  assert.equal(update.compareVersions('0.1.0', '0.2.0'), -1);
  assert.equal(update.compareVersions('1.0.0', '0.9.9'), 1);
  assert.equal(update.compareVersions('0.1.0-beta.2', '0.1.0'), -1, 'prerelease sorts before release');
  assert.equal(update.compareVersions('0.1.0-beta.2', '0.1.0-beta.10'), -1);
  assert.equal(update.compareVersions('0.1.0+build5', '0.1.0'), 0, 'build metadata is ignored');
  assert.equal(update.compareVersions('0.1', '0.1.0'), null);
  assert.equal(update.compareVersions('01.0.0', '1.0.0'), null);
});

test('P4-05 mobile update: health parsing and required/optional/ok assessment', () => {
  const health = update.parseHealthLive({
    status: 'ok', version: '0.1.0', requestId: 'r1',
    clientPolicy: { mobile: { minVersion: '0.2.0', latestVersion: '0.3.0', downloadUrl: 'https://studio.example/download' }, desktop: { latestVersion: 'bad' } },
  });
  assert.equal(health.version, '0.1.0');
  assert.equal(health.clientPolicy.mobile.minVersion, '0.2.0');
  assert.equal(health.clientPolicy.desktop, undefined, 'invalid channel policy is dropped');
  const required = update.evaluateUpdatePolicy('0.1.0', health.clientPolicy.mobile);
  assert.equal(required.state, 'required');
  assert.equal(required.downloadUrl, 'https://studio.example/download');
  const optional = update.evaluateUpdatePolicy('0.2.0', health.clientPolicy.mobile);
  assert.equal(optional.state, 'optional');
  assert.equal(optional.latestVersion, '0.3.0');
  const current = update.evaluateUpdatePolicy('0.3.0', health.clientPolicy.mobile);
  assert.equal(current.state, 'ok');
  assert.equal(update.evaluateUpdatePolicy('0.1.0', undefined).state, 'ok');
  assert.equal(update.parseHealthLive({ status: 'degraded' }), null);
  assert.equal(update.parseHealthLive(null), null);
});
