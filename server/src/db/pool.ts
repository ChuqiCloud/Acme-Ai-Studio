import pg from 'pg';

export type Pool = pg.Pool;

export function createPool(databaseUrl: string, options: pg.PoolConfig = {}): Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    ...options,
  });
}

export async function ping(pool: Pool): Promise<'ok' | 'unavailable'> {
  try {
    await pool.query('SELECT 1');
    return 'ok';
  } catch {
    return 'unavailable';
  }
}
