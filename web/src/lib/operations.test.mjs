import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tsSource = readFileSync(join(root, 'src', 'lib', 'operations.ts'), 'utf8');
const transpiled = await transform(tsSource, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'ops-test-'));
const modulePath = join(dir, 'operations.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const ops = await import(pathToFileURL(modulePath).href);

const baseOverview = () => ({
  version: '2026-12-30.p5-04', generatedAt: '2026-12-30T12:00:00.000Z', databaseKind: 'postgres', status: 'ok',
  thresholds: { queueLagP95Ms: 60000, queueBacklogMax: 50, pendingReviewCountMax: 0, collectionFailures24hMax: 10, expiredLinks24hMax: 10, backupWarnHours: 24, backupCriticalHours: 48 },
  queue: { byState: { queued: 2 }, totalJobs: 4, dueQueued: 2, scheduledQueued: 0, leasedJobs: 0, oldestQueuedAgeMs: 5000, waitP50Ms: 2000, waitP95Ms: 4000, waitMaxMs: 5000, acceptanceUnknown: 0, activeLeasesExpired: 0, outboxPending: 0, outboxOldestAgeMs: null, byChannel: [], sampleStuckJobs: [] },
  costs: { byBasis: {}, totalCharges: 1, totalBilledAmount: 1250, currency: 'CNY', pendingReview: { count: 0, estimatedUnits: 0, estimatedRiskAmount: 0, maxRisk: 0 }, unreservedChannelJobs: { count: 0 }, budgets: { totalProjects: 1, overBudgetProjects: 0, tightProjects: 0, samples: [] } },
  collection: { collectingNow: 0, oldestCollectingAgeMs: null, failures24h: 0, failuresByCode: {}, expiredLinksTotal: 0, expiredLinks24h: 0, expiredLinkSamples: [], failedTransferSamples: [] },
  storage: { mediaDir: '/data/media', mediaObjectFiles: 3, mediaBytes: 2048, mediaBytesHuman: '2.0 KiB', sqliteDbBytes: null, disk: { path: '/data/media', totalBytes: 1000, freeBytes: 500, usedBytes: 500, freeRatio: 0.5, freeHuman: '500 B', totalHuman: '1000 B' }, status: 'ok' },
  backups: { backupDir: '/ops/state', found: true, lastBackupPath: 'backup-a', lastBackupAt: '2026-12-30T11:00:00.000Z', ageMs: 3600000, ageHours: 1, manifestVerified: true, status: 'fresh' },
  recovery: { rpoTargetHours: 24, rtoReady: true, blockingJobs: 0, remoteInFlight: 0, unclosedUnknownAcceptance: 0 },
  alerts: [],
});

test('P5-04 ops formatting and six baseline cards render healthy baselines', () => {
  assert.equal(ops.formatOpsDuration(null), '—');
  assert.equal(ops.formatOpsDuration(500), '500 毫秒');
  assert.equal(ops.formatOpsDuration(1500), '1.5 秒');
  assert.equal(ops.formatOpsDuration(90000), '1.5 分钟');
  assert.equal(ops.formatOpsMoney(1250, 'CNY'), 'CNY 12.50');
  assert.equal(ops.formatOpsMoney(-50), '-CNY 0.50');
  assert.equal(ops.opsStatusLabel('ok'), '运行正常');
  assert.equal(ops.opsStatusChipClass('critical'), 'chip crit');

  const cards = ops.opsCards(baseOverview());
  assert.equal(cards.length, 6);
  assert.deepEqual(cards.map((c) => c.key), ['queue', 'cost', 'collection', 'storage', 'backup', 'recovery']);
  assert.ok(cards.every((c) => c.tone === 'ok'));
  // Booked count excludes pending_review rows; falls back to totalCharges when omitted.
  const withPending = baseOverview();
  withPending.costs.totalCharges = 3; withPending.costs.bookedCharges = 1; withPending.costs.totalBilledAmount = 150;
  assert.ok(ops.opsCards(withPending).find((c) => c.key === 'cost').lines[0].includes('入账 1 笔'));
  withPending.costs.bookedCharges = undefined;
  assert.ok(ops.opsCards(withPending).find((c) => c.key === 'cost').lines[0].includes('入账 3 笔'));
});

test('P5-04 ops cards and alert ordering reflect queue/cost/collection/storage/backup/recovery breaches', () => {
  const o = baseOverview();
  o.status = 'critical';
  o.queue.dueQueued = 200; o.queue.waitP95Ms = 300000;
  o.costs.pendingReview.count = 5; o.costs.pendingReview.estimatedRiskAmount = 50000; o.costs.budgets.overBudgetProjects = 1;
  o.collection.failures24h = 40; o.collection.failuresByCode = { COLLECT_THREW: 40 }; o.collection.expiredLinks24h = 15;
  o.storage.status = 'critical'; o.storage.disk.freeRatio = 0.04;
  o.backups.status = 'missing'; o.backups.manifestVerified = false;
  o.recovery.rtoReady = false; o.recovery.unclosedUnknownAcceptance = 3; o.recovery.blockingJobs = 5;
  const cards = ops.opsCards(o);
  assert.deepEqual(cards.map((c) => c.tone), ['critical', 'critical', 'critical', 'critical', 'critical', 'warning']);

  o.alerts = [
    { code: 'BACKUP_MISSING', severity: 'warning', category: 'backup', message: 'm', remedy: 'r', details: {} },
    { code: 'B_INFO', severity: 'info', category: 'queue', message: 'm', remedy: 'r', details: {} },
    { code: 'A_CRIT', severity: 'critical', category: 'cost', message: 'm', remedy: 'r', details: {} },
    { code: 'C_CRIT', severity: 'critical', category: 'queue', message: 'm', remedy: 'r', details: {} },
  ];
  const sorted = ops.sortOpsAlerts(o.alerts);
  assert.deepEqual(sorted.map((a) => a.code), ['A_CRIT', 'C_CRIT', 'BACKUP_MISSING', 'B_INFO']);
  assert.equal(ops.opsCategoryLabel('collection'), '转存失败');
  assert.equal(ops.opsCategoryLabel('storage'), '存储余量');
});
