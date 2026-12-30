import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { buildApp } from '../dist/app.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { bootstrap, createUserViaApi, loginViaApi, bearer } from './helpers.mjs';
import { getOperationsOverview, OPS_BASELINE_VERSION } from '../dist/domain/operations.js';

const NOW = new Date('2026-12-30T12:00:00.000Z');
const iso = (msAgo) => new Date(NOW.getTime() - msAgo).toISOString();

async function makeMediaFixture(dir) {
  const mediaDir = join(dir, 'media');
  mkdirSync(join(mediaDir, 'projects', 'p1'), { recursive: true });
  writeFileSync(join(mediaDir, 'projects', 'p1', 'a.bin'), Buffer.alloc(1024, 1));
  writeFileSync(join(mediaDir, 'projects', 'p1', 'b.bin'), Buffer.alloc(2048, 2));
  return mediaDir;
}

function writeSummaryBackup(backupDir, { ageHours = 1, verified = true } = {}) {
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(backupDir, 'latest-backup.json'), JSON.stringify({
    createdAt: new Date(NOW.getTime() - ageHours * 3_600_000).toISOString(),
    lastBackupDirName: 'backup-20261230T100000Z',
    acmeVersion: '0.2.0',
    manifestSha256: 'a'.repeat(64),
    manifestVerified: verified,
  }));
}

test('P5-04 operations overview: reports queue, pending-review cost, collection failures, storage and backup freshness with alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-ops-'));
  const db = createSqliteDatabase(join(dir, 'ops.sqlite'));
  await db.migrate();
  try {
    const mediaDir = await makeMediaFixture(dir);
    const backupDir = join(dir, 'ops-summary');
    writeSummaryBackup(backupDir, { ageHours: 2 });

    await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('p-ops', '运维项目', 1000), ('p-broke', '超支项目', 50)");
    // 4 queued jobs (2 due with lag, 2 scheduled in the future), 1 acceptance_unknown, 1 collecting, 1 expired result.
    const jobs = [
      { id: 'j-q1', state: 'queued', next: iso(120_000), created: iso(180_000), err: null, ch: null, done: null },
      { id: 'j-q2', state: 'queued', next: iso(30_000), created: iso(60_000), err: null, ch: null, done: null },
      { id: 'j-q3', state: 'queued', next: iso(-60_000), created: iso(10_000), err: null, ch: null, done: null },
      { id: 'j-u1', state: 'acceptance_unknown', next: iso(0), created: iso(300_000), err: 'GATEWAY_TIMEOUT', ch: null, done: null },
      { id: 'j-c1', state: 'collecting', next: iso(0), created: iso(400_000), err: null, ch: null, done: null },
      { id: 'j-e1', state: 'expired', next: iso(0), created: iso(500_000), err: 'RESULT_EXPIRED', ch: 'ch-ops', done: iso(10 * 60_000) },
    ];
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-ops', 'ops-ch', 'mock_vendor', 'https://v.example.com', 'us', 'external', 2, 30)");
    for (const j of jobs) {
      const remoteId = ['accepted', 'collecting', 'succeeded'].includes(j.state) ? 'remote-' + j.id : null;
      await db.query(
        'INSERT INTO job (id, project_id, channel_id, kind, idempotency_key, state, remote_id, payload, input_digest, next_run_at, error_code, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [j.id, 'p-ops', j.ch, 'video.generate', 'k-' + j.id, j.state, remoteId, '{}', 'd'.repeat(64), j.next, j.err, j.created, j.created, j.done],
      );
    }
    // job_charge rows: 1 upstream_usage billed 100, 2 pending_review (amount 0, units*unit_amount risk = 45+60=105).
    await db.query(
      "INSERT INTO job_charge (id, project_id, job_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis, evidence, created_at) VALUES " +
      "('jc1', 'p-ops', 'j-c1', 'ch-ops', 'm', 'video.firstFrame', 'second', 5, 20, 0, 100, 'CNY', 'upstream_usage', '{}', ?), " +
      "('jc2', 'p-ops', 'j-e1', 'ch-ops', 'm', 'video.firstFrame', 'second', 9, 5, 0, 0, 'CNY', 'pending_review', '{}', ?), " +
      "('jc3', 'p-ops', 'j-u1', 'ch-ops', 'm', 'video.firstFrame', 'second', 12, 5, 0, 0, 'CNY', 'pending_review', '{}', ?)",
      [iso(5000), iso(4000), iso(3000)],
    );
    // Outbox row never dispatched.
    await db.query("INSERT INTO outbox (id, topic, payload, created_at, available_at, attempts, dedupe_key) VALUES (101, 'job.enqueue', '{}', ?, ?, 0, 'dk-ops-1')", [iso(600_000), iso(600_000)]);

    const ov = await getOperationsOverview(db, { now: NOW, mediaStorageDir: mediaDir, stateDir: backupDir });
    assert.equal(ov.version, OPS_BASELINE_VERSION);
    assert.equal(ov.databaseKind, 'sqlite');
    assert.equal(ov.queue.byState.queued, 3);
    assert.equal(ov.queue.dueQueued, 2, 'two queued jobs are already due');
    assert.equal(ov.queue.scheduledQueued, 1, 'one queued job scheduled in the future');
    assert.equal(ov.queue.waitP95Ms, 120_000, 'p95 queue wait over due queued jobs is 120s');
    assert.equal(ov.queue.acceptanceUnknown, 1);
    assert.equal(ov.queue.outboxPending, 1);

    assert.equal(ov.costs.byBasis.upstream_usage.amount, 100);
    assert.equal(ov.costs.pendingReview.count, 2);
    assert.equal(ov.costs.pendingReview.estimatedRiskAmount, 105, 'pending review risk = sum(units*unit_amount), not booked amount');
    assert.equal(ov.costs.bookedCharges, 1, 'bookedCharges excludes zero-amount pending_review rows');
    const prAlert = ov.alerts.find((a) => a.code === 'PENDING_REVIEW_CHARGES');
    assert.ok(prAlert && prAlert.message.includes('CNY 1.05'), 'alert formats minor units as major currency units: ' + (prAlert && prAlert.message));
    assert.equal(ov.costs.unreservedChannelJobs.count, 1, 'jobs with channel_id and no reservation reported');

    assert.equal(ov.collection.expiredLinksTotal, 1);
    assert.equal(ov.collection.expiredLinks24h, 1);
    assert.equal(ov.collection.expiredLinkSamples[0].id, 'j-e1');

    assert.equal(ov.storage.mediaObjectFiles, 2);
    assert.equal(ov.storage.mediaBytes, 1024 + 2048);
    assert.ok(ov.storage.disk !== null && ov.storage.disk.freeBytes > 0 && ov.storage.disk.freeRatio > 0);
    assert.ok(ov.storage.disk.freeBytes <= ov.storage.disk.totalBytes);

    assert.equal(ov.backups.status, 'fresh');
    assert.equal(ov.backups.manifestVerified, true);
    assert.ok(ov.backups.ageHours >= 1.99 && ov.backups.ageHours <= 2.01);
    assert.equal(ov.recovery.unclosedUnknownAcceptance, 1);

    // Alert expectations: pending review (>0), acceptance_unknown (>0) -> status warning (unless another critical).
    const codes = ov.alerts.map((a) => a.code);
    assert.ok(codes.includes('PENDING_REVIEW_CHARGES'), 'expected PENDING_REVIEW_CHARGES in ' + JSON.stringify(codes));
    assert.ok(codes.includes('ACCEPTANCE_UNKNOWN_PENDING'), 'expected ACCEPTANCE_UNKNOWN_PENDING in ' + JSON.stringify(codes));
    assert.ok(codes.includes('QUEUE_LAG_HIGH') || codes.includes('QUEUE_LAG_CRITICAL'), 'expected queue lag alert');
    assert.ok(!codes.includes('BACKUP_MISSING'));

    // Stale backup (30h) -> warning BACKUP_STALE; ancient backup (50h) or unverified manifest -> critical.
    writeSummaryBackup(backupDir, { ageHours: 30 });
    const ovStale = await getOperationsOverview(db, { now: NOW, mediaStorageDir: mediaDir, stateDir: backupDir });
    assert.equal(ovStale.backups.status, 'stale');
    assert.ok(ovStale.alerts.some((a) => a.code === 'BACKUP_STALE' && a.severity === 'warning'));

    writeSummaryBackup(backupDir, { ageHours: 50 });
    const ovCrit = await getOperationsOverview(db, { now: NOW, mediaStorageDir: mediaDir, stateDir: backupDir });
    assert.equal(ovCrit.backups.status, 'critical');
    assert.equal(ovCrit.status, 'critical');
    assert.ok(ovCrit.alerts.some((a) => a.code === 'BACKUP_CRITICAL_STALE' && a.severity === 'critical'));

    // Missing backup dir -> BACKUP_MISSING critical alert.
    const ovMissing = await getOperationsOverview(db, { now: NOW, mediaStorageDir: mediaDir, stateDir: join(dir, 'no-such-backup') });
    assert.equal(ovMissing.backups.status, 'missing');
    assert.equal(ovMissing.recovery.rtoReady, false);
    assert.ok(ovMissing.alerts.some((a) => a.code === 'BACKUP_MISSING' && a.severity === 'critical'));

    // Local full backup directory layout (backup-<TS>/manifest.env + 4 files) works too.
    const localState = join(dir, 'local-state');
    const bkName = 'backup-20261230T110000Z';
    const bkPath = join(localState, 'backups', bkName);
    mkdirSync(bkPath, { recursive: true });
    writeFileSync(join(bkPath, 'database.dump'), 'dump');
    writeFileSync(join(bkPath, 'media.tar.gz'), 'tar');
    writeFileSync(join(bkPath, 'state.json'), '{}');
    writeFileSync(join(bkPath, 'config.env'), 'A=B');
    writeFileSync(join(bkPath, 'manifest.env'), [
      'format=1', 'created_at=' + iso(60_000), 'acme_version=0.2.0',
      'file.sha256.database.dump=' + '1'.repeat(64), 'file.sha256.media.tar.gz=' + '2'.repeat(64),
      'file.sha256.state.json=' + '3'.repeat(64), 'file.sha256.config.env=' + '4'.repeat(64), '',
    ].join('\n'));
    // Point at localState (which lacks manifest directly at root): place files under .state root fallback.
    writeFileSync(join(localState, 'latest-backup.env'), 'LAST_BACKUP=' + bkPath + '\nBACKED_UP_AT=' + iso(60_000) + '\n');
    // Remove backups/ subdir reliance by copying manifest check at lastPath (exists).
    const ovLocal = await getOperationsOverview(db, { now: NOW, mediaStorageDir: mediaDir, stateDir: localState });
    assert.equal(ovLocal.backups.manifestVerified, true);
    assert.equal(ovLocal.backups.status, 'fresh');
    assert.equal(ovLocal.recovery.rtoReady, true);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P5-04 storage low-disk and temp-link-expiry thresholds trigger targeted alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-ops-th-'));
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const backupDir = join(dir, 'bk');
    writeSummaryBackup(backupDir, { ageHours: 1 });
    // Override thresholds so this machine's disk looks low and expired links / collection failures fire.
    const ov = await getOperationsOverview(db, {
      now: NOW, mediaStorageDir: dir, stateDir: backupDir,
      thresholds: { freeDiskWarnRatio: 0.9999999, freeDiskCriticalRatio: 0.000001, expiredLinks24hMax: -1, pendingReviewCountMax: -1 },
    });
    // freeDiskCriticalRatio 1e-6 on a real filesystem is false; use warn threshold 1.1 -> critical/warning fires deterministically:
    const ovWarn = await getOperationsOverview(db, {
      now: NOW, mediaStorageDir: dir, stateDir: backupDir,
      thresholds: { freeDiskWarnRatio: 1.1, freeDiskCriticalRatio: 0 },
    });
    assert.equal(ovWarn.storage.status, 'warning');
    assert.ok(ovWarn.alerts.some((a) => a.code === 'STORAGE_LOW'));
    const ovDiskCrit = await getOperationsOverview(db, {
      now: NOW, mediaStorageDir: dir, stateDir: backupDir,
      thresholds: { freeDiskWarnRatio: 2, freeDiskCriticalRatio: 1.1 },
    });
    assert.equal(ovDiskCrit.storage.status, 'critical');
    assert.ok(ovDiskCrit.alerts.some((a) => a.code === 'STORAGE_CRITICAL' && a.severity === 'critical'));
    void ov;

    // Seed 12 expired jobs -> expiredLinks24h fires at threshold 10.
    for (let i = 0; i < 12; i += 1) {
      await db.query(
        "INSERT INTO project (id, name, budget_limit) VALUES ('pe', 'exp', 100) ON CONFLICT (id) DO NOTHING",
      ).catch(() => db.query("INSERT INTO project (id, name, budget_limit) SELECT 'pe', 'exp', 100 WHERE NOT EXISTS (SELECT 1 FROM project WHERE id = 'pe')"));
      await db.query(
        'INSERT INTO job (id, project_id, kind, idempotency_key, state, payload, input_digest, next_run_at, error_code, created_at, updated_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ['ex-' + i, 'pe', 'video.generate', 'ek-' + i, 'expired', '{}', 'd'.repeat(64), iso(0), 'RESULT_EXPIRED', iso(60_000), iso(60_000), iso(60_000)],
      );
    }
    const ovExp = await getOperationsOverview(db, { now: NOW, mediaStorageDir: dir, stateDir: backupDir });
    assert.equal(ovExp.collection.expiredLinks24h, 12);
    assert.ok(ovExp.alerts.some((a) => a.code === 'TEMPORARY_LINKS_EXPIRING'), 'expected TEMPORARY_LINKS_EXPIRING alert');
    assert.ok(ovExp.collection.expiredLinkSamples.length >= 10);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('P5-04 GET /v1/admin/operations/overview HTTP permissions and shape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-ops-http-'));
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = join(dir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const backupDir = join(dir, 'bk');
  writeSummaryBackup(backupDir, { ageHours: 1 });
  const app = buildApp({
    logger: false, database: db, mediaStore: createLocalMediaStore(mediaDir), secretBox: createSecretBox(Buffer.alloc(32, 3)),
    ops: { mediaStorageDir: mediaDir, backupDir, now: () => NOW },
  });
  try {
    const admin = await bootstrap(app);
    await createUserViaApi((opts) => app.inject({ ...opts, headers: { ...bearer(admin.token), ...(opts.headers ?? {}) } }), 'ops-member');
    const memberToken = (await loginViaApi(app, 'ops-member', 'password-12345')).token;

    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/operations/overview' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/operations/overview', headers: bearer(memberToken) })).statusCode, 403);
    const res = await app.inject({ method: 'GET', url: '/v1/admin/operations/overview', headers: bearer(admin.token) });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.version, OPS_BASELINE_VERSION);
    assert.equal(body.databaseKind, 'sqlite');
    assert.ok(Array.isArray(body.alerts));
    assert.equal(body.backups.status, 'fresh');
    assert.equal(body.storage.mediaDir, mediaDir);

    // OpenAPI documents the route and schema.
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    assert.ok(spec.paths['/v1/admin/operations/overview']?.get);
    assert.ok(spec.components.schemas.OperationsOverview);
  } finally {
    await app.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P5-04 operations overview aggregates live PostgreSQL job, charge and outbox rows', { skip: !pgUrl }, async () => {
  const schema = 'acme_ops_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const pg = await import('pg');
  const admin = new pg.default.Pool({ connectionString: pgUrl });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(pgUrl, { options: '-c search_path=' + schema });
  const dir = mkdtempSync(join(tmpdir(), 'acme-ops-pg-'));
  try {
    await db.migrate();
    const mediaDir = join(dir, 'media');
    mkdirSync(mediaDir, { recursive: true });
    writeSummaryBackup(join(dir, 'bk'), { ageHours: 1 });
    await db.query("INSERT INTO project (id, name, budget_limit) VALUES ('p-pg-ops', 'PG 运维', 1000)");
    await db.query(
      "INSERT INTO job (id, project_id, kind, idempotency_key, state, payload, input_digest, next_run_at, created_at, updated_at) VALUES " +
      "('pgj1', 'p-pg-ops', 'video.generate', 'k1', 'queued', '{}', 'd1', now() - interval '5 minutes', now() - interval '10 minutes', now()), " +
      "('pgj2', 'p-pg-ops', 'video.generate', 'k2', 'acceptance_unknown', '{}', 'd2', now(), now(), now())",
    );
    const ov = await getOperationsOverview(db, { now: new Date(), mediaStorageDir: mediaDir, stateDir: join(dir, 'bk') });
    assert.equal(ov.databaseKind, 'postgres');
    assert.equal(ov.queue.byState.queued, 1);
    assert.equal(ov.queue.acceptanceUnknown, 1);
    assert.ok(ov.queue.dueQueued >= 1);
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
