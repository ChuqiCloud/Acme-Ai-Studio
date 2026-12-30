import type { MigrationReport } from './migrate.js';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
}

/** SQL uses '?' placeholders on both drivers; the PostgreSQL adapter rewrites them to $1..$n. */
export interface DbExecutor {
  /** Driver kind when known (present on Database and transaction-scoped executors). */
  readonly kind?: 'sqlite' | 'postgres';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Database extends DbExecutor {
  kind: 'sqlite' | 'postgres';
  migrate(dir?: string): Promise<MigrationReport>;
  ping(): Promise<'ok' | 'unavailable'>;
  transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function translatePlaceholders(sql: string): string {
  let out = '';
  let index = 0;
  let single = false;
  let double = false;
  for (const ch of sql) {
    if (ch === "'" && !double) single = !single;
    else if (ch === '"' && !single) double = !double;
    if (ch === '?' && !single && !double) {
      index += 1;
      out += '$' + index;
    } else {
      out += ch;
    }
  }
  return out;
}
