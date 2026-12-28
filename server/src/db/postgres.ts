import { defaultMigrationsDir, runMigrations, type MigrationReport } from './migrate.js';
import { createPool, ping, type Pool } from './pool.js';

export interface PostgresDatabase {
  kind: 'postgres';
  url: string;
  pool: Pool;
  migrate(dir?: string): Promise<MigrationReport>;
  ping(): Promise<'ok' | 'unavailable'>;
  close(): Promise<void>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export function createPostgresDatabase(databaseUrl: string): PostgresDatabase {
  const pool = createPool(databaseUrl);
  return {
    kind: 'postgres',
    url: databaseUrl,
    pool,
    migrate: (dir: string = defaultMigrationsDir()) => runMigrations(pool, dir),
    ping: () => ping(pool),
    async close() {
      await pool.end();
    },
    async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const result = await pool.query(sql, params);
      return { rows: result.rows as T[] };
    },
  };
}
