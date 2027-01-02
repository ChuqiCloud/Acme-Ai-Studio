import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/** Bottom tab navigation helpers (preview.17), tested without any React Native runtime. */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'bottomTabs.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'mobile-bottomtabs-test-'));
const modulePath = join(dir, 'bottomTabs.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const tabs = await import(pathToFileURL(modulePath).href);

test('preview.17 bottom tabs: five fixed tabs in order 首页/项目/创作/素材/我的', () => {
  assert.equal(tabs.BOTTOM_TABS.length, 5);
  assert.deepEqual(tabs.BOTTOM_TABS.map((t) => t.key), ['home', 'projects', 'create', 'assets', 'me']);
  assert.deepEqual(tabs.BOTTOM_TABS.map((t) => t.label), ['首页', '项目', '创作', '素材', '我的']);
  for (const t of tabs.BOTTOM_TABS) {
    assert.ok(typeof t.icon === 'string' && t.icon.length > 0, 'tab ' + t.key + ' has an icon');
  }
  assert.equal(tabs.isBottomTabKey('home'), true);
  assert.equal(tabs.isBottomTabKey('unknown'), false);
});

test('preview.17 bottom tabs: screens and deep links map to the owning tab', () => {
  assert.equal(tabs.tabForScreen('home'), 'home');
  assert.equal(tabs.tabForScreen('projects'), 'projects');
  assert.equal(tabs.tabForScreen('shots'), 'projects');
  assert.equal(tabs.tabForScreen('shot'), 'projects');
  assert.equal(tabs.tabForScreen('multi-review'), 'projects');
  assert.equal(tabs.tabForScreen('create'), 'create');
  assert.equal(tabs.tabForScreen('remote-create'), 'create');
  assert.equal(tabs.tabForScreen('upload'), 'create');
  assert.equal(tabs.tabForScreen('assets'), 'assets');
  assert.equal(tabs.tabForScreen('me'), 'me');
  assert.equal(tabs.tabForScreen('notifications'), 'me');
  assert.equal(tabs.tabForScreen('sync'), 'me');
  assert.equal(tabs.tabForScreen('mystery'), 'home');
});

test('preview.17 bottom tabs: formatTimecode uses HH:MM:SS:FF with nominal fps', () => {
  assert.equal(tabs.formatTimecode(0, 24, 1), '00:00:00:00');
  assert.equal(tabs.formatTimecode(25, 24, 1), '00:00:01:01');
  assert.equal(tabs.formatTimecode(150, 24, 1), '00:00:06:06');
  assert.equal(tabs.formatTimecode(86400, 24, 1), '01:00:00:00');
  assert.equal(tabs.formatTimecode(125, 25, 1), '00:00:05:00');
  assert.equal(tabs.formatTimecode(90, 30000, 1001), '00:00:03:00');
  assert.equal(tabs.formatTimecode(-5, 24, 1), '00:00:00:00');
  assert.equal(tabs.formatTimecode(25, 0, 0), '00:00:01:01', 'invalid fps falls back to 24/1');
});

test('preview.17 bottom tabs: shotReviewProgress counts approved/rejected/pending/needsRecheck', () => {
  const rows = [
    { needsRecheck: false, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 1 },
    { needsRecheck: false, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 0 },
    { needsRecheck: false, latestDecision: { decision: 'rejected' }, blockingAnnotationCount: 0, annotationCount: 0 },
    { needsRecheck: false, latestDecision: null, blockingAnnotationCount: 1, annotationCount: 2 },
    { needsRecheck: false, latestDecision: null, blockingAnnotationCount: 0, annotationCount: 0 },
    { needsRecheck: true, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 0 },
  ];
  const progress = tabs.shotReviewProgress(rows);
  assert.deepEqual(progress, { total: 6, approved: 2, rejected: 1, pending: 2, needsRecheck: 1 });
  assert.deepEqual(tabs.shotReviewProgress([]), { total: 0, approved: 0, rejected: 0, pending: 0, needsRecheck: 0 });
  assert.equal(tabs.mediaKindLabel('all'), '全部');
  assert.equal(tabs.mediaKindLabel('image'), '图片');
  assert.equal(tabs.mediaKindLabel('video'), '视频');
  assert.equal(tabs.mediaKindLabel('audio'), '音频');
});
