import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPostgresDatabase } from './db/postgres.js';
import { createSqliteDatabase } from './db/sqlite.js';
import { createLocalMediaStore } from './media/store.js';
import { createSecretBoxFromEnv } from './secrets.js';

const config = loadConfig();
const database =
  config.database.kind === 'postgres'
    ? createPostgresDatabase(config.database.url)
    : createSqliteDatabase(config.database.path);

const report = await database.migrate();
if (report.applied.length > 0) console.log('applied migrations: ' + report.applied.join(', '));

const mediaStore = createLocalMediaStore(config.mediaStorageDir);
const secretBox = createSecretBoxFromEnv();

const app = buildApp({
  logLevel: config.logLevel,
  database,
  mediaStore,
  secretBox,
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
  } finally {
    await database.close().catch(() => undefined);
  }
  process.exit(0);
};
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

await app.listen({ host: config.host, port: config.port });
app.log.info({ database: database.kind, mediaStorageDir: config.mediaStorageDir, ...(database.kind === 'sqlite' ? { sqlitePath: database.path } : {}) }, 'database ready');
