import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export interface MigrationFile {
  version: string;
  /** SHA-256 of canonical LF-normalized SQL text. */
  checksum: string;
  /** Legacy SHA-256 of CRLF text (older Windows autocrlf builds stored this; accepted once then migrated to LF). */
  crlfChecksum: string;
  sql: string;
}

export function defaultMigrationsDir(): string {
  // Bundled desktop builds point ACME_MIGRATIONS_DIR at the packaged migrations directory.
  const override = process.env.ACME_MIGRATIONS_DIR?.trim();
  if (override) return override;
  // src/db -> ../../migrations at dev time; dist/db -> ../../migrations after tsc build.
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
}

export function defaultSqliteMigrationsDir(): string {
  return join(defaultMigrationsDir(), 'sqlite');
}

export async function loadMigrations(dir: string = defaultMigrationsDir()): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    const raw = await readFile(join(dir, name), 'utf8');
    const sql = raw.replace(/\r\n/g, '\n');
    const checksum = createHash('sha256').update(sql, 'utf8').digest('hex');
    const crlfChecksum = createHash('sha256').update(sql.replace(/\n/g, '\r\n'), 'utf8').digest('hex');
    files.push({ version: name.replace(/\.sql$/, ''), checksum, crlfChecksum, sql });
  }
  return files;
}

export interface MigrationReport {
  applied: string[];
  skipped: string[];
}

/**
 * Applies pending .sql migrations in filename order. Each migration runs in its own transaction
 * under an advisory lock, together with its schema_migrations row. A changed checksum aborts startup.
 */
export async function runMigrations(pool: pg.Pool, dir: string = defaultMigrationsDir()): Promise<MigrationReport> {
  const files = await loadMigrations(dir);
  const client = await pool.connect();
  const report: MigrationReport = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock(hashtext(\'acme_migrations\'))');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const existing = await client.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations');
    const appliedByVersion = new Map(existing.rows.map((row) => [row.version, row.checksum]));
    for (const file of files) {
      const known = appliedByVersion.get(file.version);
      if (known !== undefined) {
        if (known === file.checksum) {
          report.skipped.push(file.version);
          continue;
        }
        // EOL-only normalization: a previous build stored the hash of CRLF bytes for identical SQL.
        if (known === file.crlfChecksum) {
          await client.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [file.checksum, file.version]);
          report.skipped.push(file.version);
          continue;
        }
        throw new Error(`migration ${file.version} checksum changed; refusing to continue`);
      }
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [file.version, file.checksum]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      report.applied.push(file.version);
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext(\'acme_migrations\'))');
    } catch {
      // connection may already be broken; nothing else to release
    }
    client.release();
  }
  return report;
}

