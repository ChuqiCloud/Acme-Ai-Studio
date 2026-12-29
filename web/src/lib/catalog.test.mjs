import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * The capability catalog rules decide what an administrator sees on the P3-06 panel. They are
 * tested against the same TypeScript the app compiles: the source is transpiled with the
 * esbuild copy Vite already depends on, written to a temp module and imported.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'catalog.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'catalog-test-'));
const modulePath = join(dir, 'catalog.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const catalog = await import(pathToFileURL(modulePath).href);

function row(combos) {
  return {
    channelId: 'ch-1', channelName: 'Ark', protocol: 'ark_video', channelStatus: 'active',
    capabilityId: 'cap-1', modelId: 'seedance', modelVersion: 'v1', operation: 'video.generate', region: 'cn',
    capabilityStatus: 'pending_verification', lastVerifiedAt: null, passedTests: [], combos,
  };
}

function combo(overrides) {
  return {
    combo: 'text', description: 'text', tokens: ['text_to_video'], supported: true, status: 'never',
    lastRunId: null, lastRunAt: null, adapterVersion: null, suiteVersion: null, verified: false, cases: [],
    ...overrides,
  };
}

test('status and protocol labels cover every advertised capability status', () => {
  for (const status of ['pending_verification', 'trial', 'enabled', 'paused', 'retired']) {
    assert.equal(typeof catalog.CAPABILITY_STATUS_LABEL[status], 'string');
    assert.ok(catalog.CAPABILITY_STATUS_TONE[status]);
  }
  assert.equal(catalog.CAPABILITY_STATUS_LABEL.enabled, '已启用');
  assert.equal(catalog.protocolLabel('ark_video'), 'Seedance / Ark (ark_video)');
  assert.equal(catalog.protocolLabel('unknown_proto'), 'unknown_proto');
  assert.equal(catalog.comboStatusLabel('passed'), '通过');
  assert.equal(catalog.comboStatusLabel('failed'), '失败');
  assert.equal(catalog.comboStatusLabel('never'), '未运行');
});

test('contractSummary counts only supported combinations toward progress', () => {
  const summary = catalog.contractSummary(row([
    combo({ combo: 'text', status: 'passed', verified: true }),
    combo({ combo: 'first_frame', status: 'failed' }),
    combo({ combo: 'first_last_frame', supported: false }),
    combo({ combo: 'multi_reference', status: 'never' }),
  ]));
  assert.deepEqual(summary, { total: 4, supported: 3, passed: 1, failed: 1, never: 1, verified: 1 });
});

test('fullyVerified requires every supported combination to be passed and verified', () => {
  assert.equal(catalog.fullyVerified(row([combo({ status: 'passed', verified: true })])), true);
  assert.equal(catalog.fullyVerified(row([combo({ status: 'passed', verified: true }), combo({ combo: 'x', supported: false })])), true);
  assert.equal(catalog.fullyVerified(row([combo({ status: 'passed', verified: false })])), false);
  assert.equal(catalog.fullyVerified(row([combo({ status: 'failed', verified: false })])), false);
  assert.equal(catalog.fullyVerified(row([combo({ supported: false })])), false);
  assert.equal(catalog.fullyVerified(row([])), false);
});

test('caseCounts tallies per-case outcomes and tolerates an empty suite', () => {
  assert.deepEqual(catalog.caseCounts({ cases: [{ name: 'a', status: 'passed', detail: '' }, { name: 'b', status: 'failed', detail: '' }, { name: 'c', status: 'skipped', detail: '' }, { name: 'd', status: 'passed', detail: '' }] }), { passed: 2, failed: 1, skipped: 1 });
  assert.deepEqual(catalog.caseCounts({ cases: [] }), { passed: 0, failed: 0, skipped: 0 });
});
