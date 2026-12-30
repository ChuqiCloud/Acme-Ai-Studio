import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * P4-05 client update policy (web): version ordering matches the Rust core, the health payload is
 * parsed defensively, and minVersion forces an upgrade while latestVersion only suggests one.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'appVersion.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'appversion-test-'));
const modulePath = join(dir, 'appVersion.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const mod = await import(pathToFileURL(modulePath).href);

test('P4-05 web version helpers: package version stays in sync and semver ordering matches the core', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(mod.WEB_APP_VERSION, pkg.version);
  assert.equal(mod.compareVersions('0.2.0', '0.1.9'), 1);
  assert.equal(mod.compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(mod.compareVersions('1.0.0+build.5', '1.0.0+build.9'), 0);
  assert.equal(mod.compareVersions('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(mod.compareVersions('1.0.0-rc.2', '1.0.0-rc.10'), -1);
  assert.equal(mod.compareVersions('1.0.0-beta', '1.0.0-alpha'), 1);
  assert.equal(mod.compareVersions('1.0.0-alpha.1', '1.0.0-alpha'), 1);
  assert.equal(mod.compareVersions('1.0', '1.0.0'), null);
  assert.equal(mod.compareVersions('01.0.0', '1.0.0'), null);
  assert.equal(mod.compareVersions('1.0.0-01', '1.0.0'), null);
  assert.equal(mod.isValidVersion('1.2.3-rc.1+sha.5'), true);
  assert.equal(mod.isValidVersion('v1.2.3'), false);
  assert.equal(mod.isValidVersion(123), false);
});

test('P4-05 web update policy: required below minVersion, optional below latestVersion, ok otherwise', () => {
  const policy = { minVersion: '0.2.0', latestVersion: '0.4.0', downloadUrl: 'https://studio.example/downloads/desktop' };
  const required = mod.evaluateUpdatePolicy('0.1.0', policy);
  assert.equal(required.state, 'required');
  assert.equal(required.minVersion, '0.2.0');
  assert.equal(required.latestVersion, '0.4.0');
  assert.equal(required.downloadUrl, 'https://studio.example/downloads/desktop');

  const optional = mod.evaluateUpdatePolicy('0.2.0', policy);
  assert.equal(optional.state, 'optional');
  assert.equal(optional.currentVersion, '0.2.0');

  assert.equal(mod.evaluateUpdatePolicy('0.4.0', policy).state, 'ok');
  assert.equal(mod.evaluateUpdatePolicy('0.5.0', policy).state, 'ok');
  assert.equal(mod.evaluateUpdatePolicy('0.1.0', null).state, 'ok');
  assert.equal(mod.evaluateUpdatePolicy('0.1.0', undefined).state, 'ok');
  // Malformed policy fields are ignored rather than trusted.
  assert.equal(mod.evaluateUpdatePolicy('0.1.0', { minVersion: 'bad', latestVersion: 'also-bad', downloadUrl: 'javascript:alert(1)' }).state, 'ok');
  // A malformed current version never forces or offers an update.
  assert.equal(mod.evaluateUpdatePolicy('dev', policy).state, 'ok');
});

test('P4-05 web health payload: parses version and policy defensively', () => {
  const health = mod.parseHealthLive({
    status: 'ok',
    version: '0.1.0',
    requestId: 'r1',
    clientPolicy: {
      desktop: { minVersion: '0.1.0', latestVersion: '0.2.0', downloadUrl: 'https://studio.example/dl' },
      mobile: { minVersion: 'bad', latestVersion: '0.3.0', downloadUrl: 'ftp://nope' },
    },
  });
  assert.deepEqual(health, {
    status: 'ok',
    version: '0.1.0',
    clientPolicy: {
      desktop: { minVersion: '0.1.0', latestVersion: '0.2.0', downloadUrl: 'https://studio.example/dl' },
      mobile: { latestVersion: '0.3.0' },
    },
  });
  assert.deepEqual(mod.parseHealthLive({ status: 'ok', version: 'nope' }), { status: 'ok' });
  assert.equal(mod.parseHealthLive({ status: 'degraded' }), null);
  assert.equal(mod.parseHealthLive(null), null);
  assert.equal(mod.parseHealthLive('ok'), null);
});
