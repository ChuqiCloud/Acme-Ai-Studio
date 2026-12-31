import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { loadMigrations } from '../dist/db/migrate.js';

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'acme-eol-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

test('loadMigrations normalizes CRLF to LF for both SQL execution and checksums', async () => {
  await withDir(async (dir) => {
    const lf = 'CREATE TABLE eol_probe (id INTEGER PRIMARY KEY, name TEXT);\nINSERT INTO eol_probe (id, name) VALUES (1, \'a\');\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    const lfDir = join(dir, 'lf');
    const crlfDir = join(dir, 'crlf');
    await mkdir(lfDir, { recursive: true });
    await mkdir(crlfDir, { recursive: true });
    await writeFile(join(lfDir, '0001_test.sql'), lf, 'utf8');
    await writeFile(join(crlfDir, '0001_test.sql'), crlf, 'utf8');
    const a = await loadMigrations(lfDir);
    const b = await loadMigrations(crlfDir);
    assert.equal(a[0].checksum, b[0].checksum);
    assert.equal(a[0].sql, b[0].sql);
    assert.equal(a[0].crlfChecksum, sha(crlf));
    assert.equal(b[0].crlfChecksum, sha(crlf));
  });
});

test('SQLite accepts legacy CRLF-stored schema_migrations checksum, upgrades it to LF, and still rejects real SQL tampering', async () => {
  await withDir(async (dir) => {
    const dbPath = join(dir, 'eol.sqlite');
    const migDir = join(dir, 'migrations');
    await mkdir(migDir, { recursive: true });
    const lf = 'CREATE TABLE crlf_demo (id INTEGER PRIMARY KEY, v TEXT);\n';
    await writeFile(join(migDir, '0001_init.sql'), lf.replace(/\n/g, '\r\n'), 'utf8');

    const db = createSqliteDatabase(dbPath);
    try {
      await db.migrate(migDir);
      // Simulate a database whose schema_migrations checksums were recorded from LF text (or vice versa)
      const lfHash = sha(lf);
      const crlfHash = sha(lf.replace(/\n/g, '\r\n'));
      await db.query('UPDATE schema_migrations SET checksum = ? WHERE version = ?', [lfHash, '0001_init']);

      // Now files on disk are LF, DB holds LF hash -> skipped cleanly
      await writeFile(join(migDir, '0001_init.sql'), lf, 'utf8');
      const r1 = await db.migrate(migDir);
      assert.deepEqual(r1.skipped, ['0001_init']);

      // Simulate legacy DB that recorded CRLF hash while installed files are LF (exact bug from v0.2.1-preview.1)
      await db.query('UPDATE schema_migrations SET checksum = ? WHERE version = ?', [crlfHash, '0001_init']);
      const r2 = await db.migrate(migDir);
      assert.deepEqual(r2.skipped, ['0001_init'], 'CRLF-stored checksum with identical LF content must be accepted');
      const row = await db.query('SELECT checksum FROM schema_migrations WHERE version = ?', ['0001_init']);
      assert.equal(row.rows[0].checksum, lfHash, 'schema_migrations row upgraded to canonical LF hash');

      // Real content tampering must still abort startup
      await writeFile(join(migDir, '0001_init.sql'), 'CREATE TABLE crlf_demo (id INTEGER PRIMARY KEY, v TEXT); -- changed\n', 'utf8');
      await assert.rejects(() => db.migrate(migDir), /checksum changed/);
    } finally {
      await db.close();
    }
  });
});
