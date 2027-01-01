import { buildApp } from './app.js';
import { loadConfig, SERVER_VERSION } from './config.js';
import { createPostgresDatabase } from './db/postgres.js';
import { createSqliteDatabase } from './db/sqlite.js';
import { createLocalMediaStore } from './media/store.js';
import { createSecretBoxFromEnv } from './secrets.js';
import { createWorkerLoop } from './runtime.js';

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
  version: SERVER_VERSION,
  clientPolicy: config.clientPolicy,
  logLevel: config.logLevel,
  database,
  mediaStore,
  secretBox,
  ops: { mediaStorageDir: config.mediaStorageDir },
});

// A confirmed batch only moves when something drives the queue. The loop is opt-in (VENDOR_BASE_URL
// or WORKER_ENABLED=1); without a vendor to call an instance claims nothing.
const workerLoop = config.worker.enabled
  ? createWorkerLoop({
      database,
      mediaStore,
      secretBox,
      config: config.worker,
      log: (level, message, details) => app.log[level](details ?? {}, message),
    })
  : null;
if (workerLoop !== null) {
  const recovery = await workerLoop.start();
  const { registerWorkerWakeHandler } = await import('./domain/jobs.js');
  registerWorkerWakeHandler(() => { workerLoop.wake(); });;
  app.log.info({ recovered: recovery.recovered, repairedBatchNodes: recovery.repairedBatchNodes }, 'worker loop started');
} else {
  app.log.info({}, 'worker loop disabled (set VENDOR_BASE_URL or WORKER_ENABLED=1 to enable)');
}

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  try {
    if (workerLoop !== null) await workerLoop.stop();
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
