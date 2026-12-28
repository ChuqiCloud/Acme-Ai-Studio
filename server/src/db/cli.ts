import { loadConfig } from '../config.js';
import { createPostgresDatabase } from './postgres.js';
import { createSqliteDatabase } from './sqlite.js';

const config = loadConfig();
const database =
  config.database.kind === 'postgres'
    ? createPostgresDatabase(config.database.url)
    : createSqliteDatabase(config.database.path);
try {
  const report = await database.migrate();
  console.log(JSON.stringify({ engine: database.kind, ...(database.kind === 'sqlite' ? { path: database.path } : {}), ...report }));
} finally {
  await database.close();
}
