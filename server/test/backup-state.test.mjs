import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import {
  BACKUP_STATE_VERSION,
  LEGACY_BACKUP_STATE_VERSION,
  LEGACY_STATE_SECTIONS,
  STATE_SECTIONS,
  canonicalJson,
  checkStateDocument,
  compareBackupStates,
  getStateReport,
} from '../dist/domain/backup-state.js';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = '2026-12-30T00:00:00.000Z';
const sha = (value) => createHash('sha256').update(value).digest('hex');

async function seed(db, mediaStore) {
  const stored = Buffer.from('stored-video-bytes');
  const thumb = Buffer.from('thumb-bytes');
  const part = Buffer.from('part-one');
  await mediaStore.put('files/stored.bin', new Uint8Array(stored));
  await mediaStore.put('derivatives/thumb.bin', new Uint8Array(thumb));
  await mediaStore.put('uploads/part-1.bin', new Uint8Array(part));

  await db.query(
    "INSERT INTO project (id, name, template, aspect, status, budget_limit, created_at, updated_at) VALUES ('proj-1', '备份演练', 'brand_film', '16:9', 'active', 100000, ?, ?)",
    [NOW, NOW],
  );
  await db.query(
    "INSERT INTO shot (id, project_id, shot_no, title, description, duration_frames, status, lock_version, created_at, updated_at) VALUES ('shot-1', 'proj-1', 1, '第一镜', '', 125, 'planned', 1, ?, ?)",
    [NOW, NOW],
  );
  await db.query(
    "INSERT INTO shot (id, project_id, shot_no, title, description, duration_frames, status, lock_version, created_at, updated_at) VALUES ('shot-2', 'proj-1', 2, '第二镜', '', 125, 'planned', 1, ?, ?)",
    [NOW, NOW],
  );

  const inline = Buffer.from('inline-script');
  await db.query(
    "INSERT INTO project_file (id, project_id, name, media_kind, content_type, content, byte_size, checksum, created_at) VALUES ('file-inline', 'proj-1', 'script.txt', 'original', 'text/plain', ?, ?, ?, ?)",
    [new Uint8Array(inline), inline.length, sha(inline), NOW],
  );
  await db.query(
    "INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_at) VALUES ('file-stored', 'proj-1', 'video.mp4', 'original', 'video/mp4', 'files/stored.bin', ?, ?, ?)",
    [stored.length, sha(stored), NOW],
  );
  await db.query(
    "INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_at) VALUES ('mo-1', 'proj-1', 'file-stored', 'original', 'video', 'video/mp4', ?, ?, ?)",
    [stored.length, sha(stored), NOW],
  );
  await db.query(
    "INSERT INTO media_derivative (id, project_id, media_object_id, kind, content_type, byte_size, checksum, storage_key, created_at) VALUES ('deriv-1', 'proj-1', 'mo-1', 'thumbnail', 'image/png', ?, ?, 'derivatives/thumb.bin', ?)",
    [thumb.length, sha(thumb), NOW],
  );
  await db.query(
    "INSERT INTO upload_session (id, project_id, name, media_kind, content_type, byte_size, chunk_size, total_chunks, status, created_at, updated_at) VALUES ('up-1', 'proj-1', 'resume.mp4', 'original', 'video/mp4', 9, 4, 3, 'in_progress', ?, ?)",
    [NOW, NOW],
  );
  await db.query(
    "INSERT INTO upload_part (upload_id, part_no, byte_size, checksum, storage_key, created_at) VALUES ('up-1', 1, ?, ?, 'uploads/part-1.bin', ?)",
    [part.length, sha(part), NOW],
  );

  await db.query(
    "INSERT INTO quote (id, project_id, status, currency, total_amount, reserve_ceiling, reserved_amount, digest, rate_version, expires_at, created_at) VALUES ('quote-1', 'proj-1', 'confirmed', 'CNY', 600, 1000, 600, 'digest-1', 'v1', ?, ?)",
    [NOW, NOW],
  );
  await db.query(
    "INSERT INTO budget_reservation (id, project_id, quote_id, idempotency_key, amount, status, settled_amount, created_at, updated_at) VALUES ('res-1', 'proj-1', 'quote-1', 'idem-1', 600, 'settled', 600, ?, ?)",
    [NOW, NOW],
  );
  await db.query(
    "INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, currency, note, created_at) VALUES ('le-1', 'proj-1', 'res-1', 'quote-1', 'reserve', 600, 'CNY', '', ?)",
    [NOW],
  );
  await db.query(
    "INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, currency, note, created_at) VALUES ('le-2', 'proj-1', 'res-1', 'quote-1', 'release', -600, 'CNY', '', ?)",
    [NOW],
  );
  await db.query(
    "INSERT INTO ledger_entry (id, project_id, reservation_id, quote_id, entry_type, amount, currency, note, created_at) VALUES ('le-3', 'proj-1', 'res-1', 'quote-1', 'settle', 600, 'CNY', '', ?)",
    [NOW],
  );

  await db.query(
    "INSERT INTO job (id, project_id, reservation_id, kind, idempotency_key, state, payload, input_digest, attempt_no, remote_id, result_ref, result_checksum, next_run_at, completed_at, created_at, updated_at) VALUES ('job-1', 'proj-1', 'res-1', 'video_generation', 'idem-job-1', 'succeeded', '{}', 'in-1', 1, 'remote-1', 'private://files/stored.bin', ?, ?, ?, ?, ?)",
    [sha(stored), NOW, NOW, NOW, NOW],
  );
  await db.query(
    "INSERT INTO job (id, project_id, reservation_id, kind, idempotency_key, state, payload, input_digest, attempt_no, remote_id, next_run_at, created_at, updated_at) VALUES ('job-2', 'proj-1', NULL, 'video_generation', 'idem-job-2', 'accepted', '{}', 'in-2', 1, 'remote-2', ?, ?, ?)",
    [NOW, NOW, NOW],
  );
  await db.query(
    "INSERT INTO job (id, project_id, reservation_id, kind, idempotency_key, state, payload, input_digest, attempt_no, next_run_at, created_at, updated_at) VALUES ('job-3', 'proj-1', NULL, 'image_generation', 'idem-job-3', 'queued', '{}', 'in-3', 0, ?, ?, ?)",
    [NOW, NOW, NOW],
  );
  await db.query(
    "INSERT INTO job_attempt (id, job_id, attempt_no, input_digest, state, remote_id, created_at, updated_at) VALUES ('att-1', 'job-1', 1, 'in-1', 'accepted', 'remote-1', ?, ?)",
    [NOW, NOW],
  );
  await db.query(
    "INSERT INTO job_charge (id, project_id, job_id, reservation_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis, evidence, created_at) VALUES ('charge-1', 'proj-1', 'job-1', 'res-1', 'ch-1', 'm-1', 'video', 'second', 5, 120, 0, 600, 'CNY', 'upstream_usage', '{}', ?)",
    [NOW],
  );
  return { stored, thumb, part };
}

async function withDb(fn) {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = mkdtempSync(join(tmpdir(), 'acme-backup-state-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  try {
    return await fn({ db, mediaStore, mediaDir });
  } finally {
    await db.close().catch(() => undefined);
    rmSync(mediaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('backup state report covers schema, projects, shots, files, ledger, charges and jobs with stable digests', async () => {
  await withDb(async ({ db, mediaStore }) => {
    await seed(db, mediaStore);
    const expectedMigrations = readdirSync(join(SERVER_ROOT, 'migrations', 'sqlite')).filter((name) => name.endsWith('.sql')).length;
    const report = await getStateReport(db, mediaStore, { now: new Date('2026-12-30T01:00:00.000Z') });
    assert.equal(report.version, BACKUP_STATE_VERSION);
    assert.equal(report.databaseKind, 'sqlite');
    assert.equal(report.generatedAt, '2026-12-30T01:00:00.000Z');
    assert.equal(report.schema.count, expectedMigrations);
    assert.equal(report.schema.versions.length, expectedMigrations);
    assert.equal(report.projects.count, 1);
    assert.equal(report.shots.count, 2);
    assert.equal(report.files.count, 2);
    assert.equal(report.files.inlineCount, 1);
    assert.equal(report.files.storageCount, 1);
    assert.deepEqual(report.media, { checked: 3, matched: 3, missing: [], mismatched: [] });
    assert.equal(report.ledger.count, 3);
    assert.deepEqual(report.ledger.totals, [{ currency: 'CNY', amount: 600 }]);
    assert.deepEqual(report.ledger.byType, [
      { type: 'release', count: 1, amount: -600 },
      { type: 'reserve', count: 1, amount: 600 },
      { type: 'settle', count: 1, amount: 600 },
    ]);
    assert.equal(report.charges.count, 1);
    assert.equal(report.charges.totalAmount, 600);
    assert.deepEqual(report.charges.totals, [{ currency: 'CNY', amount: 600 }]);
    assert.equal(report.reservations.count, 1);
    assert.equal(report.jobs.count, 3);
    assert.deepEqual(report.jobs.byState, [
      { state: 'accepted', count: 1 },
      { state: 'queued', count: 1 },
      { state: 'succeeded', count: 1 },
    ]);
    assert.equal(report.jobs.remote.count, 2);
    assert.equal(report.jobs.attempts.count, 1);
    assert.equal(report.ok, true);
    assert.deepEqual(checkStateDocument(report), { ok: true, problems: [] });
    assert.equal(STATE_SECTIONS.length, 11);
    assert.equal(report.lineage.artifacts.count, 0);
    assert.ok(report.skills.releases.count >= 6, 'six built-in skill releases seeded');
    assert.deepEqual(compareBackupStates(report, report), { match: true, differences: [], comparedSections: [...STATE_SECTIONS], unverifiedSections: [], legacy: false });
    // Tampering with lineage or skill pins/releases is caught by section comparison.
    const tamperedLineage = { ...report, lineage: { ...report.lineage, artifacts: { count: 99, digest: 'x' } } };
    assert.deepEqual(compareBackupStates(report, tamperedLineage).differences, ['lineage']);
    const tamperedSkills = { ...report, skills: { ...report.skills, pins: { count: 1, digest: 'y' } } };
    assert.deepEqual(compareBackupStates(report, tamperedSkills).differences, ['skills']);

    // Generated time is excluded from comparison; every data section stays identical.
    const second = await getStateReport(db, mediaStore, { now: new Date('2026-12-31T01:00:00.000Z') });
    assert.notEqual(second.generatedAt, report.generatedAt);
    assert.deepEqual(compareBackupStates(report, second).differences, []);
    for (const section of STATE_SECTIONS) {
      assert.equal(canonicalJson(second[section]), canonicalJson(report[section]), section);
    }

    // Changing one shot changes only the shots digest and makes compare report it.
    await db.query("UPDATE shot SET title = '改过的第一镜' WHERE id = 'shot-1'");
    const changed = await getStateReport(db, mediaStore, { now: new Date('2026-12-31T01:00:00.000Z') });
    assert.notEqual(changed.shots.digest, report.shots.digest);
    assert.equal(changed.projects.digest, report.projects.digest);
    assert.equal(changed.ledger.digest, report.ledger.digest);
    assert.deepEqual(compareBackupStates(report, changed).differences, ['shots']);
    await db.query("UPDATE shot SET title = '第一镜' WHERE id = 'shot-1'");
    const restored = await getStateReport(db, mediaStore, { now: new Date('2026-12-31T01:00:00.000Z') });
    assert.equal(restored.shots.digest, report.shots.digest);
  });
});

test('backup state report flags missing and corrupted media objects', async () => {
  await withDb(async ({ db, mediaStore }) => {
    const { stored } = await seed(db, mediaStore);
    await mediaStore.delete('files/stored.bin');
    await mediaStore.delete('uploads/part-1.bin');
    const missing = await getStateReport(db, mediaStore);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.media.missing.sort(), ['project_file:file-stored', 'upload_part:up-1:1']);
    assert.equal(missing.media.mismatched.length, 0);
    assert.equal(missing.media.checked, 3);
    assert.equal(missing.media.matched, 1);
    assert.equal(checkStateDocument(missing).ok, false);

    await mediaStore.put('files/stored.bin', new Uint8Array(Buffer.from('tampered-video-bytes')));
    const corrupted = await getStateReport(db, mediaStore);
    assert.equal(corrupted.ok, false);
    assert.equal(corrupted.media.mismatched.length, 1);
    const mismatch = corrupted.media.mismatched[0];
    assert.equal(mismatch.table, 'project_file');
    assert.equal(mismatch.id, 'file-stored');
    assert.equal(mismatch.key, 'files/stored.bin');
    assert.equal(mismatch.expectedChecksum, sha(stored));
    assert.equal(mismatch.expectedBytes, stored.length);
    assert.notEqual(mismatch.actualChecksum, mismatch.expectedChecksum);
    assert.deepEqual(corrupted.media.missing, ['upload_part:up-1:1']);
    assert.equal(checkStateDocument(corrupted).ok, false);
  });
});

test('state document checks and comparison reject tampered or malformed reports', async () => {
  await withDb(async ({ db, mediaStore }) => {
    await seed(db, mediaStore);
    const report = await getStateReport(db, mediaStore);
    const wrongVersion = { ...report, version: 'old' };
    assert.equal(checkStateDocument(wrongVersion).ok, false);
    const notOk = { ...report, ok: false };
    assert.ok(checkStateDocument(notOk).problems.some((problem) => problem.includes('ok is not true')));
    const missingSection = { ...report };
    delete missingSection.jobs;
    assert.ok(checkStateDocument(missingSection).problems.some((problem) => problem.includes('jobs')));
    assert.equal(checkStateDocument(null).ok, false);
    assert.deepEqual(compareBackupStates(report, null), { match: false, differences: [...STATE_SECTIONS], comparedSections: [], unverifiedSections: [...STATE_SECTIONS], legacy: false });
    const changedJobs = { ...report, jobs: { ...report.jobs, remote: { count: 0, digest: 'x' } } };
    assert.deepEqual(compareBackupStates(report, changedJobs), { match: false, differences: ['jobs'], comparedSections: [...STATE_SECTIONS], unverifiedSections: [], legacy: false });

    // Legacy P5-02 9-section snapshots remain restorable and never silently certify lineage/skills.
    const legacy = { ...report, version: LEGACY_BACKUP_STATE_VERSION };
    delete legacy.lineage;
    delete legacy.skills;
    const chk = checkStateDocument(legacy);
    assert.equal(chk.ok, true);
    assert.equal(chk.legacy, true);
    const cmp = compareBackupStates(legacy, report);
    assert.equal(cmp.match, true);
    assert.equal(cmp.legacy, true);
    assert.deepEqual(cmp.comparedSections, [...LEGACY_STATE_SECTIONS]);
    assert.deepEqual(cmp.unverifiedSections, ['lineage', 'skills']);
    // Unknown versions fail closed.
    assert.equal(compareBackupStates({ ...legacy, version: '1999-unknown' }, report).match, false);
  });
});

test('backup-check CLI reports, checks and compares state over a SQLite database and media directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acme-backup-cli-'));
  const dbPath = join(dir, 'acme.sqlite');
  const mediaDir = join(dir, 'media');
  try {
    const db = createSqliteDatabase(dbPath);
    await db.migrate();
    const mediaStore = createLocalMediaStore(mediaDir);
    await seed(db, mediaStore);
    await db.close();

    const cli = join(SERVER_ROOT, 'dist', 'db', 'backup-check.js');
    const env = { ...process.env, DATABASE_URL: 'sqlite:' + dbPath, MEDIA_STORAGE_DIR: mediaDir, LOG_LEVEL: 'warn' };
    const run = (args, input = '') => spawnSync(process.execPath, [cli, ...args], { cwd: SERVER_ROOT, encoding: 'utf8', input, env });

    const reportRun = run([]);
    assert.equal(reportRun.status, 0, reportRun.stderr);
    const report = JSON.parse(reportRun.stdout);
    assert.equal(report.version, BACKUP_STATE_VERSION);
    assert.equal(report.ok, true);
    assert.equal(report.shots.count, 2);
    assert.equal(report.media.checked, 3);

    const checkRun = run(['check'], reportRun.stdout);
    assert.equal(checkRun.status, 0, checkRun.stderr);
    assert.equal(checkRun.stdout.trim(), 'OK');

    const matchRun = run(['compare'], JSON.stringify({ expected: report, actual: { ...report, generatedAt: '2030-01-01T00:00:00.000Z' } }));
    assert.equal(matchRun.status, 0, matchRun.stderr);
    assert.equal(matchRun.stdout.trim(), 'MATCH');
    const legacyDoc = { ...report, version: LEGACY_BACKUP_STATE_VERSION };
    delete legacyDoc.lineage;
    delete legacyDoc.skills;
    const legacyMatch = run(['compare'], JSON.stringify({ expected: legacyDoc, actual: report }));
    assert.equal(legacyMatch.status, 0);
    assert.equal(legacyMatch.stdout.trim(), 'MATCH (unverified: lineage,skills)');
    assert.equal(run(['check'], JSON.stringify(legacyDoc)).status, 0);

    const mismatchRun = run(['compare'], JSON.stringify({
      expected: report,
      actual: { ...report, shots: { count: report.shots.count, digest: 'different' } },
    }));
    assert.equal(mismatchRun.status, 1);
    assert.equal(mismatchRun.stdout.trim(), 'MISMATCH shots');

    const badCheck = run(['check'], JSON.stringify({ ...report, ok: false }));
    assert.equal(badCheck.status, 1);
    assert.match(badCheck.stdout, /^FAIL /);

    const unknownMode = run(['nope']);
    assert.equal(unknownMode.status, 1);
    assert.match(unknownMode.stderr, /unknown mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
