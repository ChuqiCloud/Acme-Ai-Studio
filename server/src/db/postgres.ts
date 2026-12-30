import type pg from 'pg';
import type { PoolClient } from 'pg';
import type { Database, DbExecutor, QueryResult } from './database.js';
import { translatePlaceholders } from './database.js';
import { defaultMigrationsDir, runMigrations, type MigrationReport } from './migrate.js';
import { createPool, ping, type Pool } from './pool.js';

export interface PostgresDatabase extends Database {
  kind: 'postgres';
  url: string;
  pool: Pool;
  migrate(dir?: string): Promise<MigrationReport>;
  ping(): Promise<'ok' | 'unavailable'>;
  close(): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

function clientExecutor(client: PoolClient): DbExecutor {
  return {
    kind: 'postgres',
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      const result = await client.query(translatePlaceholders(sql), params);
      return { rows: result.rows as unknown as T[] };
    },
  };
}

export function createPostgresDatabase(databaseUrl: string, options: pg.PoolConfig = {}): PostgresDatabase {
  const pool = createPool(databaseUrl, options);
  return {
    kind: 'postgres',
    url: databaseUrl,
    pool,
    migrate: (dir: string = defaultMigrationsDir()) => runMigrations(pool, dir),
    ping: () => ping(pool),
    async close() {
      await pool.end();
    },
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      const result = await pool.query(translatePlaceholders(sql), params);
      return { rows: result.rows as unknown as T[] };
    },
    async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(clientExecutor(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
