import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Deep links and notification targets (P4-03): a notification tap must land on the exact shot
 * and candidate it names, and malformed links must resolve to null rather than a blank screen.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-deeplink-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const name of ['deepLink', 'notifications']) {
  const source = readFileSync(join(libDir, name + '.ts'), 'utf8');
  const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
  const code = transpiled.code.replaceAll("'./deepLink'", "'./deepLink.mjs'").replaceAll('\"./deepLink\"', '\"./deepLink.mjs\"');
  writeFileSync(join(dir, name + '.mjs'), code, 'utf8');
}
const deepLink = await import(pathToFileURL(join(dir, 'deepLink.mjs')).href);
const notifications = await import(pathToFileURL(join(dir, 'notifications.mjs')).href);

test('P4-03 deep links: custom scheme, universal link and Expo Go paths all parse', () => {
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://pair?code=ABC-DEF'), { kind: 'pair', code: 'ABC-DEF' });
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://pair'), { kind: 'pair', code: null });
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://notifications'), { kind: 'notifications' });
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://shot/proj-1/shot-9'), { kind: 'shot', projectId: 'proj-1', shotId: 'shot-9', candidateId: null });
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://shot/proj-1/shot-9?candidate=cand-2'), { kind: 'shot', projectId: 'proj-1', shotId: 'shot-9', candidateId: 'cand-2' });
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://project/proj-1/shot/shot-9?candidate=cand-2'), { kind: 'shot', projectId: 'proj-1', shotId: 'shot-9', candidateId: 'cand-2' });
  assert.deepEqual(deepLink.parseDeepLink('https://studio.example/shot/proj-1/shot-9?candidate=cand-2'), { kind: 'shot', projectId: 'proj-1', shotId: 'shot-9', candidateId: 'cand-2' });
  assert.deepEqual(deepLink.parseDeepLink('exp://127.0.0.1:8081/--/shot/proj-1/shot-9'), { kind: 'shot', projectId: 'proj-1', shotId: 'shot-9', candidateId: null });
  assert.deepEqual(deepLink.parseDeepLink('exp://127.0.0.1:8081/--/pair?code=ABC-DEF'), { kind: 'pair', code: 'ABC-DEF' });
  assert.deepEqual(deepLink.parseDeepLink('acme-studio://shot/proj%201/shot%2F9'), { kind: 'shot', projectId: 'proj 1', shotId: 'shot/9', candidateId: null });
});

test('P4-03 deep links: malformed or unrelated URLs return null', () => {
  assert.equal(deepLink.parseDeepLink(null), null);
  assert.equal(deepLink.parseDeepLink(undefined), null);
  assert.equal(deepLink.parseDeepLink(''), null);
  assert.equal(deepLink.parseDeepLink('not a url'), null);
  assert.equal(deepLink.parseDeepLink('acme-studio://'), null);
  assert.equal(deepLink.parseDeepLink('acme-studio://unknown/route'), null);
  assert.equal(deepLink.parseDeepLink('acme-studio://shot/only-project'), null, 'a shot link needs both project and shot');
  assert.equal(deepLink.parseDeepLink('acme-studio://project/p1/other/s1'), null);
});

test('P4-03 deep links: notification payloads map to their shot and back to a path', () => {
  const target = deepLink.deepLinkForNotification({ projectId: 'proj-1', payload: { shotId: 'shot-9', candidateId: 'cand-2' } });
  assert.deepEqual(target, { kind: 'shot', projectId: 'proj-1', shotId: 'shot-9', candidateId: 'cand-2' });
  assert.equal(deepLink.pathForTarget(target), '/shot/proj-1/shot-9?candidate=cand-2');
  assert.equal(deepLink.deepLinkForNotification({ projectId: null, payload: { shotId: 'shot-9' } }), null);
  assert.equal(deepLink.deepLinkForNotification({ projectId: 'proj-1', payload: {} }), null);
  const noCandidate = deepLink.deepLinkForNotification({ projectId: 'proj-1', payload: { shotId: 'shot-9' } });
  assert.equal(deepLink.pathForTarget(noCandidate), '/shot/proj-1/shot-9');
  assert.equal(deepLink.pathForTarget({ kind: 'pair', code: 'ABC-DEF' }), '/pair?code=ABC-DEF');
  assert.equal(deepLink.pathForTarget({ kind: 'pair', code: null }), '/pair');
  assert.equal(deepLink.pathForTarget({ kind: 'notifications' }), '/notifications');
});

test('P4-03 inbox helpers: unread counts, local reads and response data ids', () => {
  const base = { projectId: 'p', recipientUserId: 'u', payload: {}, actorUserId: null, createdAt: '2026-12-30T00:00:00.000Z' };
  const rows = [
    { ...base, id: 'n1', kind: 'review.assigned', readAt: null },
    { ...base, id: 'n2', kind: 'review.decided', readAt: '2026-12-30T00:01:00.000Z' },
    { ...base, id: 'n3', kind: 'review.version_changed', readAt: null },
  ];
  assert.equal(notifications.unreadCount(rows), 2);
  const merged = notifications.applyLocalReads(rows, new Set(['n1']), '2026-12-30T00:02:00.000Z');
  assert.equal(merged[0].readAt, '2026-12-30T00:02:00.000Z');
  assert.equal(merged[2].readAt, null);
  assert.equal(merged[1].readAt, '2026-12-30T00:01:00.000Z', 'an already-read row keeps its original timestamp');
  assert.equal(notifications.unreadCount(merged), 1);
  assert.deepEqual(notifications.notificationTapTarget({ ...rows[0], payload: { shotId: 's1' } }), { kind: 'shot', projectId: 'p', shotId: 's1', candidateId: null });
  assert.equal(notifications.notificationTapTarget(rows[0]), null);
  assert.equal(notifications.notificationIdFromResponseData({ notificationId: 'n9' }), 'n9');
  assert.equal(notifications.notificationIdFromResponseData({}), null);
  assert.equal(notifications.notificationIdFromResponseData(null), null);
});
