import { loadConfig } from '../config.js';
import { compareBackupStates, checkStateDocument, getStateReport } from '../domain/backup-state.js';
import { createLocalMediaStore } from '../media/store.js';
import { createPostgresDatabase } from './postgres.js';
import { createSqliteDatabase } from './sqlite.js';

/**
 * P5-02 backup verification CLI, run inside the server container:
 *   node dist/db/backup-check.js            print the state report JSON
 *   node dist/db/backup-check.js check      validate a report from stdin (exit 1 on problems)
 *   node dist/db/backup-check.js compare    compare {"expected":...,"actual":...} from stdin
 */

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    console.error(label + ' is not valid JSON');
    process.exit(1);
  }
}

const mode = process.argv[2] ?? 'report';

if (mode === 'check') {
  const doc = parseJson(await readStdin(), 'state document');
  const result = checkStateDocument(doc);
  if (result.ok) {
    console.log('OK');
    process.exit(0);
  }
  console.log('FAIL ' + result.problems.join('; '));
  process.exit(1);
} else if (mode === 'compare') {
  const raw = parseJson(await readStdin(), 'comparison input');
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  if (record === null || record.expected === undefined || record.actual === undefined) {
    console.error('compare expects {"expected":...,"actual":...}');
    process.exit(1);
  }
  const result = compareBackupStates(record.expected, record.actual);
  if (result.match) {
    console.log(result.unverifiedSections.length > 0 ? 'MATCH (unverified: ' + result.unverifiedSections.join(',') + ')' : 'MATCH');
    process.exit(0);
  }
  console.log('MISMATCH ' + result.differences.join(','));
  process.exit(1);
} else if (mode === 'report') {
  const config = loadConfig();
  const database =
    config.database.kind === 'postgres'
      ? createPostgresDatabase(config.database.url)
      : createSqliteDatabase(config.database.path);
  try {
    const mediaStore = createLocalMediaStore(config.mediaStorageDir);
    const report = await getStateReport(database, mediaStore);
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error('backup state report failed: ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally {
    await database.close().catch(() => undefined);
  }
} else {
  console.error('unknown mode: ' + mode + ' (expected report, check or compare)');
  process.exit(1);
}
