import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { runMigrations, loadMigrations, defaultMigrationsDir } from '../dist/db/migrate.js';

const url = process.env.DATABASE_URL;

test('migrations apply once, are idempotent, and create the skeleton tables', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const first = await runMigrations(pool);
    assert.deepEqual(first.applied, ['0001_init']);
    assert.deepEqual(first.skipped, []);
    const second = await runMigrations(pool);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, ['0001_init']);

    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    );
    const names = tables.rows.map((row) => row.table_name);
    assert.ok(names.includes('schema_migrations'));
    assert.ok(names.includes('outbox'));

    const applied = await pool.query('SELECT version FROM schema_migrations');
    assert.deepEqual(applied.rows.map((row) => row.version), ['0001_init']);
  } finally {
    await pool.end();
  }
});

test('a modified migration checksum aborts startup without re-applying', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const dir = await mkdtemp(join(tmpdir(), 'acme-migrations-'));
  try {
    await copyFile(join(defaultMigrationsDir(), '0001_init.sql'), join(dir, '0001_init.sql'));
    await writeFile(join(dir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id int);\n');
    const report = await runMigrations(pool, dir);
    assert.deepEqual(report.applied, ['0002_extra']);

    await writeFile(join(dir, '0002_extra.sql'), 'CREATE TABLE extra_probe (id int); -- tampered\n');
    const loaded = await loadMigrations(dir);
    assert.equal(loaded.length, 2);
    await assert.rejects(() => runMigrations(pool, dir), /checksum changed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await pool.end();
  }
});
