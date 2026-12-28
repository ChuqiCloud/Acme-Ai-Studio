import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, ping, type Pool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';

const config = loadConfig();
let pool: Pool | null = null;
let checkDatabase: (() => Promise<'ok' | 'unavailable'>) | undefined;

if (config.databaseUrl) {
  pool = createPool(config.databaseUrl);
  const report = await runMigrations(pool);
  if (report.applied.length > 0) console.log('applied migrations: ' + report.applied.join(', '));
  const activePool = pool;
  checkDatabase = () => ping(activePool);
}

const app = buildApp({
  logLevel: config.logLevel,
  ...(checkDatabase ? { checkDatabase } : {}),
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
  } finally {
    if (pool) await pool.end().catch(() => undefined);
  }
  process.exit(0);
};
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

await app.listen({ host: config.host, port: config.port });
