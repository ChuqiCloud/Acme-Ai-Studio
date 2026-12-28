import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { loadConfig, DEFAULT_SQLITE_PATH } from '../dist/config.js';
import { defaultSqliteMigrationsDir } from '../dist/db/migrate.js';

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'acme-sqlite-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('sqlite: migrations apply once, are idempotent, and create skeleton tables', async () => {
  await withDir(async (dir) => {
    const db = createSqliteDatabase(join(dir, 'local.sqlite'));
    try {
      const first = await db.migrate();
      assert.deepEqual(first.applied, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content']);
      assert.deepEqual(first.skipped, []);
      const second = await db.migrate();
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content']);

      const tables = await db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
      const names = tables.rows.map((row) => row.name);
      assert.ok(names.includes('schema_migrations'));
      assert.ok(names.includes('outbox'));
      assert.ok(names.includes('job'));
      assert.ok(names.includes('job_attempt'));
      assert.ok(names.includes('app_user'));
      assert.ok(names.includes('auth_session'));
      assert.ok(names.includes('project_member'));
      assert.ok(names.includes('project_event'));
      assert.ok(names.includes('project_file'));
      for (const table of ['episode', 'scene', 'script_revision', 'script_paragraph', 'shot_revision', 'shot_source_span', 'shot_binding', 'asset', 'asset_revision', 'asset_revision_media', 'media_object']) {
        assert.ok(names.includes(table), 'missing P1-03 table ' + table);
      }
      const versions = await db.query('SELECT version FROM schema_migrations ORDER BY version');
      assert.deepEqual(versions.rows.map((row) => row.version), ['0001_init', '0002_p1_domain', '0003_p1_jobs', '0004_p1_identity', '0005_p1_content']);
    } finally {
      await db.close();
    }
  });
});

test('sqlite: upgrade keeps existing data and a changed checksum aborts startup', async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, 'upgrade.sqlite');
    const migDir = join(dir, 'migrations');
    await mkdir(migDir, { recursive: true });
    await copyFile(join(defaultSqliteMigrationsDir(), '0001_init.sql'), join(migDir, '0001_init.sql'));
    await writeFile(join(migDir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id INTEGER PRIMARY KEY);\n');

    const db = createSqliteDatabase(dbPath);
    try {
      const first = await db.migrate(migDir);
      assert.deepEqual(first.applied, ['0001_init', '0002_extra']);
      await db.query("INSERT INTO outbox (topic, payload) VALUES ('demo', '{\"n\":1}')");

      await writeFile(join(migDir, '0003_more.sql'), 'ALTER TABLE extra_probe ADD COLUMN label TEXT;\n');
      const upgrade = await db.migrate(migDir);
      assert.deepEqual(upgrade.applied, ['0003_more']);
      assert.deepEqual(upgrade.skipped, ['0001_init', '0002_extra']);
      const rows = await db.query('SELECT topic, payload FROM outbox');
      assert.deepEqual(rows.rows, [{ topic: 'demo', payload: '{"n":1}' }]);

      await writeFile(join(migDir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id INTEGER PRIMARY KEY); -- tampered\n');
      await assert.rejects(() => db.migrate(migDir), /checksum changed/);
      const versions = await db.query('SELECT version FROM schema_migrations ORDER BY version');
      assert.deepEqual(versions.rows.map((row) => row.version), ['0001_init', '0002_extra', '0003_more']);
      // The outbox row must still hold plain string payload after reopen.
      await db.close();
      const again = createSqliteDatabase(dbPath);
      try {
        const persisted = await again.query('SELECT topic FROM outbox');
        assert.deepEqual(persisted.rows, [{ topic: 'demo' }]);
      } finally {
        await again.close();
      }
    } finally {
      // db may already be closed
      await db.close().catch(() => undefined);
    }
  });
});

test('sqlite: the database file is created on disk and survives reopen', async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, 'nested', 'acme.sqlite');
    const db = createSqliteDatabase(dbPath);
    await db.migrate();
    await db.close();
    const reopened = createSqliteDatabase(dbPath);
    try {
      assert.equal(await reopened.ping(), 'ok');
      const row = await reopened.query('SELECT COUNT(*) AS n FROM schema_migrations');
      assert.equal(Number(row.rows[0].n), 5);
    } finally {
      await reopened.close();
    }
  });
});

test('config: postgres when DATABASE_URL is a pg url, sqlite by default or via sqlite: url / SQLITE_PATH', () => {
  assert.deepEqual(loadConfig({}).database, { kind: 'sqlite', path: DEFAULT_SQLITE_PATH });
  assert.deepEqual(loadConfig({ DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db' }).database, { kind: 'postgres', url: 'postgres://u:p@127.0.0.1:5432/db' });
  assert.deepEqual(loadConfig({ DATABASE_URL: 'postgresql://u:p@host/db' }).database.kind, 'postgres');
  assert.deepEqual(loadConfig({ DATABASE_URL: 'sqlite:./dev.sqlite' }).database, { kind: 'sqlite', path: './dev.sqlite' });
  assert.deepEqual(loadConfig({ DATABASE_URL: 'sqlite://./dev.sqlite' }).database, { kind: 'sqlite', path: './dev.sqlite' });
  assert.deepEqual(loadConfig({ SQLITE_PATH: 'D:\\data\\acme.sqlite' }).database, { kind: 'sqlite', path: 'D:\\data\\acme.sqlite' });
  // Explicit pg URL wins over SQLITE_PATH.
  assert.equal(loadConfig({ DATABASE_URL: 'postgres://x', SQLITE_PATH: 'x.sqlite' }).database.kind, 'postgres');
  assert.equal(loadConfig({ DATABASE_URL: 'sqlite::memory:' }).database.kind, 'sqlite');
});
