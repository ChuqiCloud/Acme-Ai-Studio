export type DatabaseConfig =
  | { kind: 'postgres'; url: string }
  | { kind: 'sqlite'; path: string };

export interface WorkerConfig {
  /** Off by default: an instance without vendor credentials must not claim jobs. */
  enabled: boolean;
  /** Vendor base URL the adapter talks to (the deterministic mock vendor in tests and demos). */
  vendorBaseUrl: string;
  vendorTimeoutMs: number;
  /** Delay between two ticks of the run loop. */
  tickMs: number;
  /** Jobs one tick may drive; the loop stops early when a tick processes nothing. */
  maxTicksPerCycle: number;
  leaseMs: number;
}

/** P4-05 update policy for one client channel; every field is optional and omitted when unset. */
export interface ClientChannelPolicy {
  minVersion?: string;
  latestVersion?: string;
  downloadUrl?: string;
}

export interface ClientPolicy {
  desktop?: ClientChannelPolicy;
  mobile?: ClientChannelPolicy;
}

export interface Config {
  host: string;
  port: number;
  logLevel: string;
  database: DatabaseConfig;
  mediaStorageDir: string;
  worker: WorkerConfig;
  /** Advertised on GET /health/live; undefined when no client policy environment variable is set. */
  clientPolicy: ClientPolicy | undefined;
}

export const SERVER_VERSION = '0.1.0';
export const DEFAULT_SQLITE_PATH = '.studio/acme.sqlite';
export const DEFAULT_MEDIA_STORAGE_DIR = '.studio/media';
/** Upload parts arrive base64 in JSON; one 4 MiB part is ~5.6 MiB of base64 plus the envelope. */
export const MEDIA_BODY_LIMIT_BYTES = 8 * 1024 * 1024;

function int(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = int(value, fallback);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeSqlitePath(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return DEFAULT_SQLITE_PATH;
  // sqlite://./dev.db -> ./dev.db ; sqlite:///tmp/x.db -> /tmp/x.db
  const withoutSlashes = trimmed.startsWith('//') ? trimmed.slice(2) : trimmed;
  return withoutSlashes.length === 0 ? DEFAULT_SQLITE_PATH : withoutSlashes;
}

const CLIENT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function clientVersion(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return CLIENT_VERSION_PATTERN.test(trimmed) ? trimmed : undefined;
}

function clientDownloadUrl(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  if (trimmed.length === 0 || /[\s\u0000-\u001f]/.test(trimmed)) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined;
}

function channelPolicy(env: NodeJS.ProcessEnv, channel: 'DESKTOP' | 'MOBILE'): ClientChannelPolicy | undefined {
  const minVersion = clientVersion(env['ACME_MIN_' + channel + '_VERSION']);
  const latestVersion = clientVersion(env['ACME_LATEST_' + channel + '_VERSION']);
  const downloadUrl = clientDownloadUrl(env['ACME_DOWNLOAD_' + channel + '_URL']);
  const policy: ClientChannelPolicy = {};
  if (minVersion !== undefined) policy.minVersion = minVersion;
  if (latestVersion !== undefined) policy.latestVersion = latestVersion;
  if (downloadUrl !== undefined) policy.downloadUrl = downloadUrl;
  return Object.keys(policy).length === 0 ? undefined : policy;
}

/** P4-05: malformed versions or non-http(s) download links are ignored, never advertised. */
function parseClientPolicy(env: NodeJS.ProcessEnv): ClientPolicy | undefined {
  const desktop = channelPolicy(env, 'DESKTOP');
  const mobile = channelPolicy(env, 'MOBILE');
  const policy: ClientPolicy = {};
  if (desktop !== undefined) policy.desktop = desktop;
  if (mobile !== undefined) policy.mobile = mobile;
  return Object.keys(policy).length === 0 ? undefined : policy;
}

/**
 * Database selection:
 * 1. DATABASE_URL starting with sqlite: -> local SQLite at the given path (sqlite::memory: allowed)
 * 2. DATABASE_URL other scheme        -> PostgreSQL (online / CI path)
 * 3. SQLITE_PATH                      -> local SQLite at the given path
 * 4. otherwise                        -> local SQLite at .studio/acme.sqlite
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let database: DatabaseConfig;
  const url = env.DATABASE_URL?.trim();
  if (url && url.length > 0) {
    if (/^sqlite:/i.test(url)) {
      database = { kind: 'sqlite', path: normalizeSqlitePath(url.replace(/^sqlite:/i, '')) };
    } else {
      database = { kind: 'postgres', url };
    }
  } else if (env.SQLITE_PATH && env.SQLITE_PATH.trim().length > 0) {
    database = { kind: 'sqlite', path: env.SQLITE_PATH.trim() };
  } else {
    database = { kind: 'sqlite', path: DEFAULT_SQLITE_PATH };
  }
  const baseUrl = env.VENDOR_BASE_URL?.trim() ?? '';
  return {
    host: env.HOST ?? '127.0.0.1',
    port: int(env.PORT, 8787),
    logLevel: env.LOG_LEVEL ?? 'info',
    database,
    mediaStorageDir: env.MEDIA_STORAGE_DIR && env.MEDIA_STORAGE_DIR.trim().length > 0 ? env.MEDIA_STORAGE_DIR.trim() : DEFAULT_MEDIA_STORAGE_DIR,
    clientPolicy: parseClientPolicy(env),
    worker: {
      // A worker is opt-in: without a vendor base URL there is nothing it could safely submit to,
      // and a stray instance must never claim a job it cannot finish.
      enabled: env.WORKER_ENABLED === '1' || (env.WORKER_ENABLED === undefined && baseUrl.length > 0),
      vendorBaseUrl: baseUrl,
      vendorTimeoutMs: int(env.VENDOR_TIMEOUT_MS, 5000),
      tickMs: positiveInt(env.WORKER_TICK_MS, 1000),
      maxTicksPerCycle: positiveInt(env.WORKER_MAX_TICKS, 20),
      leaseMs: positiveInt(env.WORKER_LEASE_MS, 180_000),
    },
  };
}
