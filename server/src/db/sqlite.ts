import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Database, DbExecutor, QueryResult } from './database.js';
import { defaultSqliteMigrationsDir, loadMigrations, type MigrationReport } from './migrate.js';

export interface SqliteDatabase extends Database {
  kind: 'sqlite';
  path: string;
  migrate(dir?: string): Promise<MigrationReport>;
  ping(): Promise<'ok' | 'unavailable'>;
  close(): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export function isMemoryPath(path: string): boolean {
  return path === ':memory:' || path.startsWith('file::memory:');
}

export function createSqliteDatabase(path: string): SqliteDatabase {
  if (!isMemoryPath(path)) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  if (!isMemoryPath(path)) db.exec('PRAGMA journal_mode = WAL');

  // node:sqlite shares one connection; serialize all access so a transaction is never interleaved
  // with another request's statements.
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T> | T): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  const runQuery = <T>(sql: string, params: unknown[] = []): QueryResult<T> => {
    const raw = db.prepare(sql).all(...(params as SQLInputValue[])) as Array<Record<string, unknown>>;
    // node:sqlite returns null-prototype rows; normalize to plain objects for callers and JSON.
    return { rows: raw.map((row) => ({ ...row })) as unknown as T[] };
  };

  const migrate = async (dir: string = defaultSqliteMigrationsDir()): Promise<MigrationReport> => {
    const files = await loadMigrations(dir);
    const report: MigrationReport = { applied: [], skipped: [] };
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`);
    const knownRows = db.prepare('SELECT version, checksum FROM schema_migrations').all() as Array<{ version: string; checksum: string }>;
    const known = new Map(knownRows.map((row) => [row.version, row.checksum]));
    for (const file of files) {
      const previous = known.get(file.version);
      if (previous !== undefined) {
        if (previous === file.checksum) {
          report.skipped.push(file.version);
          continue;
        }
        // Accept legacy CRLF-only checksum and rewrite it to canonical LF checksum.
        if (previous === file.crlfChecksum) {
          db.prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?').run(file.checksum, file.version);
          report.skipped.push(file.version);
          continue;
        }
        throw new Error(`migration ${file.version} checksum changed; refusing to continue`);
      }
      // SQLite table rebuilds (DROP TABLE + RENAME in the 0006 migration) must not fire
      // ON DELETE CASCADE on child tables; foreign keys are validated explicitly before commit.
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(file.sql);
        const violations = db.prepare('PRAGMA foreign_key_check').all() as Array<Record<string, unknown>>;
        if (violations.length > 0) {
          throw new Error('migration ' + file.version + ' left foreign key violations: ' + JSON.stringify(violations.slice(0, 5)));
        }
        db.prepare('INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)').run(file.version, file.checksum);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
      report.applied.push(file.version);
    }
    return report;
  };

  return {
    kind: 'sqlite',
    path,
    migrate,
    async ping() {
      try {
        db.prepare('SELECT 1 AS ok').get();
        return 'ok';
      } catch {
        return 'unavailable';
      }
    },
    async close() {
      db.close();
    },
    query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      return serialize(() => runQuery<T>(sql, params));
    },
    transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      return serialize(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const tx: DbExecutor = {
            kind: 'sqlite',
            async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
              return runQuery<R>(sql, params);
            },
          };
          const result = await fn(tx);
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
    },
  };
}
