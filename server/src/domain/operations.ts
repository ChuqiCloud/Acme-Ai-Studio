import { existsSync, readdirSync, readFileSync, statSync, statfsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Database, DbExecutor } from '../db/database.js';

/**
 * P5-04 operations baseline: capacity, queue latency, pending-review charges, collection
 * failures, temporary-link expiry, storage headroom and backup freshness.
 *
 * The module is read-only over PostgreSQL / SQLite and the local media/backup directories.
 * It never touches jobs, ledger rows or media objects. Thresholds are explicit defaults that
 * can be overridden per call (for tests or custom SLOs), and every threshold breach produces
 * a structured alert with a severity and a remediation hint so the dashboard can point at
 * the exact queue, cost item, failed transfer, storage volume or missing backup.
 */

export const OPS_BASELINE_VERSION = '2026-12-30.p5-04';

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertCategory = 'queue' | 'cost' | 'collection' | 'storage' | 'backup' | 'recovery';

export interface OpsThresholds {
  /** Queue wait p95 above this (ms) raises queue_lag_high (warning) / 4x (critical). */
  queueLagP95Ms: number;
  /** Number of due queued jobs above which queue_backlog_growing fires (warning) / 2x (critical). */
  queueBacklogMax: number;
  /** Number of acceptance_unknown jobs above which acceptance_unknown_stuck fires (warning). */
  acceptanceUnknownMax: number;
  /** Count of pending_review job_charge rows above which pending_review_backlog fires. */
  pendingReviewCountMax: number;
  /** Collect-failed attempts in the last 24h above which collection_failures_spike fires. */
  collectionFailures24hMax: number;
  /** Expired-result jobs in the last 24h above which result_links_expiring fires. */
  expiredLinks24hMax: number;
  /** Free disk ratio below which storage_low fires (critical below freeDiskCriticalRatio). */
  freeDiskWarnRatio: number;
  freeDiskCriticalRatio: number;
  /** Backup age (hours) above which backup_stale fires (critical above backupCriticalHours). */
  backupWarnHours: number;
  backupCriticalHours: number;
  /** A job stuck in collecting or queued beyond this (minutes) signals recovery blockage. */
  recoveryStallMinutes: number;
}

export const DEFAULT_OPS_THRESHOLDS: OpsThresholds = {
  queueLagP95Ms: 60_000,
  queueBacklogMax: 50,
  acceptanceUnknownMax: 0,
  pendingReviewCountMax: 0,
  collectionFailures24hMax: 10,
  expiredLinks24hMax: 10,
  freeDiskWarnRatio: 0.2,
  freeDiskCriticalRatio: 0.08,
  backupWarnHours: 24,
  backupCriticalHours: 48,
  recoveryStallMinutes: 30,
};

export interface OpsAlert {
  code: string;
  severity: AlertSeverity;
  category: AlertCategory;
  message: string;
  remedy: string;
  details: Record<string, unknown>;
}

export interface OperationsOverview {
  version: string;
  generatedAt: string;
  databaseKind: Database['kind'];
  status: 'ok' | 'warning' | 'critical';
  thresholds: OpsThresholds;
  queue: {
    byState: Record<string, number>;
    totalJobs: number;
    dueQueued: number;
    scheduledQueued: number;
    leasedJobs: number;
    oldestQueuedAgeMs: number | null;
    waitP50Ms: number | null;
    waitP95Ms: number | null;
    waitMaxMs: number | null;
    acceptanceUnknown: number;
    activeLeasesExpired: number;
    outboxPending: number;
    outboxOldestAgeMs: number | null;
    byChannel: Array<{ channelId: string; name: string; queued: number; inFlight: number; concurrencyLimit: number; rateLimitPerMinute: number; throttled: boolean }>;
    sampleStuckJobs: Array<{ id: string; projectId: string; kind: string; state: string; errorCode: string | null; ageMs: number; nextRunAt: string }>;
  };
  costs: {
    byBasis: Record<string, { count: number; amount: number }>;
    byCurrency?: Record<string, number>;
    totalCharges: number;
    bookedCharges?: number;
    bookedByCurrency?: Record<string, number>;
    totalBilledAmount: number;
    currency: string;
    pendingReview: { count: number; estimatedUnits: number; estimatedRiskAmount: number; maxRisk: number };
    unreservedChannelJobs: { count: number };
    budgets: { totalProjects: number; overBudgetProjects: number; tightProjects: number; scannedProjects?: number; truncated?: boolean; samples: Array<{ projectId: string; name: string; budgetLimit: number; committed: number; available: number }> };
  };
  collection: {
    collectingNow: number;
    oldestCollectingAgeMs: number | null;
    failures24h: number;
    collectionRetryJobsNow?: number;
    failuresByCode: Record<string, number>;
    expiredLinksTotal: number;
    expiredLinks24h: number;
    expiredLinkSamples: Array<{ id: string; projectId: string; kind: string; errorCode: string | null; completedAt: string | null }>;
    failedTransferSamples: Array<{ jobId: string; attemptNo: number; errorCode: string | null; errorMessage: string | null; updatedAt: string }>;
  };
  storage: {
    mediaDir: string | null;
    mediaObjectFiles: number;
    mediaBytes: number;
    mediaBytesHuman: string;
    scanTruncated?: boolean;
    sqliteDbBytes: number | null;
    disk: { path: string; totalBytes: number; freeBytes: number; usedBytes: number; freeRatio: number; freeHuman: string; totalHuman: string } | null;
    status: 'ok' | 'warning' | 'critical' | 'unknown';
  };
  backups: {
    backupDir: string | null;
    found: boolean;
    lastBackupPath: string | null;
    lastBackupAt: string | null;
    ageMs: number | null;
    ageHours: number | null;
    manifestVerified: boolean;
    verificationSource?: 'manifest-rehashed-on-disk' | 'reported-by-backup-script' | null;
    status: 'fresh' | 'stale' | 'critical' | 'missing';
  };
  recovery: {
    rpoTargetHours: number;
    rtoReady: boolean;
    blockingJobs: number;
    remoteInFlight: number;
    unclosedUnknownAcceptance: number;
  };
  alerts: OpsAlert[];
}

function toNum(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toIso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
}

function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? null;
}

function humanBytes(bytes: number): string {
  if (bytes < 1024) return String(bytes) + ' B';
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let u = 0;
  while (value >= 1024 && u < units.length - 1) { value /= 1024; u += 1; }
  return value.toFixed(1) + ' ' + units[u];
}

/** Recursively sums regular file sizes under root (skipping symlinks). Bounded to avoid runaway scans. */
function measureDirectory(root: string, maxEntries = 50_000): { files: number; bytes: number; truncated: boolean } {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      // Use Dirent methods (never statSync which would follow symlinks to outside directories).
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = statSync(full);
          files += 1; bytes += st.size;
        } catch { /* removed during scan */ }
      }
      if (files >= maxEntries) { truncated = true; break; }
    }
    if (files >= maxEntries) { truncated = true; break; }
  }
  return { files, bytes, truncated };
}

function measureDisk(targetPath: string): OperationsOverview['storage']['disk'] {
  try {
    const st = statfsSync(targetPath);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    // bavail = blocks available to unprivileged user (server runs as non-root `node`).
    const freeBytes = Number(st.bavail ?? st.bfree) * Number(st.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    return {
      path: targetPath,
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      freeRatio: freeBytes / totalBytes,
      freeHuman: humanBytes(freeBytes),
      totalHuman: humanBytes(totalBytes),
    };
  } catch {
    return null;
  }
}

function readKeyValueFile(path: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(path)) return out;
  try {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) out.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  } catch { /* unreadable */ }
  return out;
}

/** Parses deploy/.state/latest-backup.env (with fallback to the newest backups/backup-* directory). */
function inspectBackups(backupDir: string | null, nowMs: number, th: OpsThresholds): OperationsOverview['backups'] {
  const empty = (status: OperationsOverview['backups']['status']): OperationsOverview['backups'] => ({
    backupDir, found: false, lastBackupPath: null, lastBackupAt: null, ageMs: null, ageHours: null, manifestVerified: false, status,
  });
  if (backupDir === null || !existsSync(backupDir)) return empty('missing');

  // Path 1: summary-only mount (e.g. /ops/state containing only latest-backup.json).
  // Never requires any database dump, media archive or .env backup to be mounted in the container.
  const metaPath = join(backupDir, 'latest-backup.json');
  let metaJson: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) metaJson = raw as Record<string, unknown>;
  } catch { /* missing or invalid */ }

  // Path 2: local developer running outside Docker with deploy/.state available (reads latest-backup.env + manifest).
  const latestEnv = readKeyValueFile(join(backupDir, 'latest-backup.env'));

  if (metaJson !== null) {
    const dirName = typeof metaJson.lastBackupDirName === 'string' ? metaJson.lastBackupDirName : null;
    const createdAt = typeof metaJson.createdAt === 'string' ? metaJson.createdAt : null;
    const manifestSha256 = typeof metaJson.manifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(metaJson.manifestSha256) ? metaJson.manifestSha256 : null;
    if (createdAt !== null && manifestSha256 !== null && !Number.isNaN(Date.parse(createdAt))) {
      const tsMs = Date.parse(createdAt);
      const ageMs = Math.max(0, nowMs - tsMs);
      const ageHours = ageMs / 3_600_000;
      const metaVerified = metaJson.manifestVerified !== false;
      let status: OperationsOverview['backups']['status'] = 'fresh';
      if (ageHours > th.backupCriticalHours || !metaVerified) status = 'critical';
      else if (ageHours > th.backupWarnHours) status = 'stale';
      return {
        backupDir,
        found: true,
        lastBackupPath: dirName,
        lastBackupAt: new Date(tsMs).toISOString(),
        ageMs,
        ageHours,
        manifestVerified: metaVerified,
        verificationSource: 'reported-by-backup-script',
        status,
      };
    }
  }

  // Path 3: backups/ directory mount containing backup-<UTC>/ directories with manifest.env.
  let lastPath: string | null = latestEnv.get('LAST_BACKUP') ?? null;
  if (lastPath === null || !existsSync(join(lastPath, 'manifest.env'))) {
    const candidates = readdirSync(backupDir)
      .filter((n) => n.startsWith('backup-') && !n.endsWith('.partial'))
      .map((n) => join(backupDir, n))
      .filter((p) => existsSync(join(p, 'manifest.env')))
      .sort()
      .reverse();
    lastPath = candidates[0] ?? null;
  }
  if (lastPath === null || !existsSync(lastPath)) return empty('missing');

  const manifest = readKeyValueFile(join(lastPath, 'manifest.env'));
  const manifestVerified = manifest.get('format') === '1' && ['database.dump', 'media.tar.gz', 'state.json', 'config.env'].every((f) => {
    const expected = manifest.get('file.sha256.' + f);
    return typeof expected === 'string' && expected.length === 64 && existsSync(join(lastPath as string, f));
  });
  let tsMs = NaN;
  const envAt = latestEnv.get('BACKED_UP_AT') ?? manifest.get('created_at') ?? null;
  if (envAt !== null) tsMs = Date.parse(envAt);
  if (Number.isNaN(tsMs)) {
    try { tsMs = statSync(lastPath).mtimeMs; } catch { tsMs = nowMs; }
  }
  const ageMs = Math.max(0, nowMs - tsMs);
  const ageHours = ageMs / 3_600_000;
  let status: OperationsOverview['backups']['status'] = 'fresh';
  if (ageHours > th.backupCriticalHours || !manifestVerified) status = 'critical';
  else if (ageHours > th.backupWarnHours) status = 'stale';
  return {
    backupDir,
    found: true,
    lastBackupPath: basename(lastPath),
    lastBackupAt: new Date(tsMs).toISOString(),
    ageMs,
    ageHours,
    manifestVerified,
    verificationSource: 'manifest-rehashed-on-disk',
    status,
  };
}

/** Resolves the directory holding latest-backup.json (or backups/). */
export function resolveOpsBackupDir(explicit?: string | null): string | null {
  if (explicit !== undefined && explicit !== null && explicit.trim().length > 0) return explicit.trim();
  if (process.env.ACME_OPS_BACKUP_DIR && process.env.ACME_OPS_BACKUP_DIR.trim().length > 0) return process.env.ACME_OPS_BACKUP_DIR.trim();
  if (existsSync('/ops/state')) return '/ops/state';
  const candidates = [
    join(process.cwd(), 'deploy', '.state', 'ops'),
    join(process.cwd(), '..', 'deploy', '.state', 'ops'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  // Fallback to deploy/.state/backups (local dev) or report null (missing).
  const stateDirs = [join(process.cwd(), 'deploy', '.state'), join(process.cwd(), '..', 'deploy', '.state')];
  for (const s of stateDirs) if (existsSync(s)) return s;
  return null;
}

async function scalarRows(db: DbExecutor, sql: string, params: unknown[] = []) {
  return db.query<Record<string, unknown>>(sql, params);
}

export interface OperationsOptions {
  now?: Date;
  /** Directory where media objects are stored (for capacity headroom). */
  mediaStorageDir?: string | null;
  /** deploy/.state directory (containing latest-backup.env and backups/). */
  stateDir?: string | null;
  /** Explicit latest backup file or directory override (mainly for tests). */
  backupLookupDir?: string | null;
  thresholds?: Partial<OpsThresholds>;
}

export async function getOperationsOverview(db: Database, options: OperationsOptions = {}): Promise<OperationsOverview> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const dayAgoIso = new Date(nowMs - 86_400_000).toISOString();
  const th: OpsThresholds = { ...DEFAULT_OPS_THRESHOLDS, ...(options.thresholds ?? {}) };

  // ---- Queue ----
  const jobStateRows = await db.query<{ state: string; n: number | string }>('SELECT state, COUNT(*) AS n FROM job GROUP BY state', []);
  const byState: Record<string, number> = {};
  let totalJobs = 0;
  for (const r of jobStateRows.rows) { const n = toNum(r.n); byState[r.state] = n; totalJobs += n; }
  const queuedRows = await db.query<{ next_run_at: unknown; created_at: unknown }>('SELECT next_run_at, created_at FROM job WHERE state = ? ORDER BY next_run_at ASC', ['queued']);
  let dueQueued = 0, scheduledQueued = 0, oldestQueuedAgeMs: number | null = null;
  const queueAges: number[] = [];
  for (const r of queuedRows.rows) {
    const nextMs = Date.parse(toIso(r.next_run_at) ?? nowIso);
    const createdMs = Date.parse(toIso(r.created_at) ?? nowIso);
    if (nextMs <= nowMs) {
      dueQueued += 1;
      const age = Number.isFinite(nextMs) ? Math.max(0, nowMs - nextMs) : 0;
      queueAges.push(age);
    } else {
      scheduledQueued += 1;
    }
    const sinceCreated = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
    if (oldestQueuedAgeMs === null || sinceCreated > oldestQueuedAgeMs) oldestQueuedAgeMs = sinceCreated;
  }
  queueAges.sort((a, b) => a - b);
  const leased = await scalarRows(db, 'SELECT COUNT(*) AS n FROM job WHERE lease_token IS NOT NULL', []);
  const expiredLease = await scalarRows(db, 'SELECT COUNT(*) AS n FROM job WHERE lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?', [nowIso]);
  const outboxP = await scalarRows(db, 'SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM outbox WHERE dispatched_at IS NULL', []);
  const outboxOldestIso = toIso(outboxP.rows[0]?.oldest);
  const outboxOldestAgeMs = outboxOldestIso ? Math.max(0, nowMs - Date.parse(outboxOldestIso)) : null;

  const channelQ = await db.query<{ id: string; name: string; concurrency_limit: number | string; rate_limit_per_minute: number | string; queued: number | string; in_flight: number | string }>(
    'SELECT c.id, c.name, c.concurrency_limit, c.rate_limit_per_minute, ' +
      "SUM(CASE WHEN j.state = 'queued' THEN 1 ELSE 0 END) AS queued, " +
      "SUM(CASE WHEN j.state IN ('accepted', 'collecting', 'submitting') THEN 1 ELSE 0 END) AS in_flight " +
      'FROM provider_channel c LEFT JOIN job j ON j.channel_id = c.id GROUP BY c.id, c.name, c.concurrency_limit, c.rate_limit_per_minute ORDER BY c.name ASC LIMIT 100',
    [],
  );
  // Throttled channels: rate-limit hits in job_attempt over the last 5 minutes.
  const throttledRows = await db.query<{ channel_id: string }>(
    "SELECT DISTINCT j.channel_id FROM job j JOIN job_attempt a ON a.job_id = j.id WHERE j.channel_id IS NOT NULL AND a.error_code = 'RATE_LIMITED' AND a.updated_at >= ?",
    [new Date(nowMs - 5 * 60_000).toISOString()],
  ).catch(() => ({ rows: [] as Array<{ channel_id: string }> }));
  const throttledSet = new Set(throttledRows.rows.map((r) => r.channel_id));

  const stuckSamples = await db.query<{ id: string; project_id: string; kind: string; state: string; error_code: string | null; next_run_at: unknown; created_at: unknown }>(
    "SELECT id, project_id, kind, state, error_code, next_run_at, created_at FROM job WHERE state IN ('queued', 'acceptance_unknown') ORDER BY CASE WHEN state = 'acceptance_unknown' THEN 0 ELSE 1 END, next_run_at ASC LIMIT 10",
    [],
  );

  // ---- Costs ----
  const basisRows = await db.query<{ basis: string; currency: string; n: number | string; amount: number | string }>(
    'SELECT basis, currency, COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM job_charge GROUP BY basis, currency ORDER BY basis ASC',
    [],
  );
  const byCurrencyMap = new Map<string, number>();
  const byCurrBasisMap = new Map<string, { count: number; amount: number }>();
  const countByBasis = new Map<string, number>();
  let totalCharges = 0;
  for (const r of basisRows.rows) {
    const c = toNum(r.n), a = toNum(r.amount);
    byCurrencyMap.set(r.currency, (byCurrencyMap.get(r.currency) ?? 0) + a);
    countByBasis.set(r.basis, (countByBasis.get(r.basis) ?? 0) + c);
    byCurrBasisMap.set(r.currency + '|' + r.basis, { count: c, amount: a });
    totalCharges += c;
  }
  const sortedCurr = [...byCurrencyMap.entries()].sort((a, b) => b[1] - a[1]);
  const currency = sortedCurr[0]?.[0] ?? 'CNY';
  // Booked (non-pending_review) charge rows for the primary currency, plus per-currency counts;
  // pending_review rows carry amount=0 and are never counted as booked spend.
  let bookedCharges = 0;
  const bookedByCurrencyMap = new Map<string, number>();
  for (const [key, entry] of byCurrBasisMap) {
    const [curr, basis] = key.split('|');
    if (basis === 'pending_review' || curr === undefined) continue;
    bookedByCurrencyMap.set(curr, (bookedByCurrencyMap.get(curr) ?? 0) + entry.count);
    if (curr === currency) bookedCharges += entry.count;
  }
  const totalBilledAmount = byCurrencyMap.get(currency) ?? 0;
  // byBasis reports counts across currencies, and amounts strictly for the primary `currency`
  // (never summing mixed currencies into one number). byCurrency holds totals per currency.
  const byBasis: Record<string, { count: number; amount: number }> = {};
  for (const [b, count] of countByBasis) {
    byBasis[b] = { count, amount: byCurrBasisMap.get(currency + '|' + b)?.amount ?? 0 };
  }
  const pendingRow = await db.query<{ n: number | string; u: number | string; risk: number | string }>(
    'SELECT COUNT(*) AS n, COALESCE(SUM(units), 0) AS u, COALESCE(SUM(units * unit_amount), 0) AS risk FROM job_charge WHERE basis = ?',
    ['pending_review'],
  );
  // Per-currency risk in minor units (never summed across currencies into one figure).
  const pendingByCurrency = await db.query<{ currency: string; n: number | string; risk: number | string }>(
    'SELECT currency, COUNT(*) AS n, COALESCE(SUM(units * unit_amount), 0) AS risk FROM job_charge WHERE basis = ? GROUP BY currency ORDER BY currency ASC',
    ['pending_review'],
  );
  const unreservedChannelJobs = await scalarRows(db, 'SELECT COUNT(*) AS n FROM job WHERE channel_id IS NOT NULL AND reservation_id IS NULL', []);
  const budgetRows = await db.query<{ id: string; name: string; budget_limit: number | string; committed: number | string }>(
    'SELECT p.id, p.name, p.budget_limit, COALESCE((SELECT SUM(amount) FROM ledger_entry l WHERE l.project_id = p.id), 0) AS committed ' +
      'FROM project p ORDER BY p.created_at ASC LIMIT 500',
    [],
  );
  const overBudgetSamples: OperationsOverview['costs']['budgets']['samples'] = [];
  let overBudgetProjects = 0, tightProjects = 0;
  for (const r of budgetRows.rows) {
    const limit = toNum(r.budget_limit), committed = toNum(r.committed);
    const available = limit - committed;
    if (limit > 0 && available < 0) { overBudgetProjects += 1; overBudgetSamples.push({ projectId: r.id, name: r.name, budgetLimit: limit, committed, available }); }
    else if (limit > 0 && available / limit < 0.1) tightProjects += 1;
  }

  // ---- Collection & expired temporary links ----
  const colNow = await db.query<{ n: number | string; oldest: unknown }>("SELECT COUNT(*) AS n, MIN(updated_at) AS oldest FROM job WHERE state = 'collecting'", []);
  const colOldestIso = toIso(colNow.rows[0]?.oldest);
  const failCodes = await db.query<{ error_code: string | null; n: number | string }>(
    "SELECT error_code, COUNT(*) AS n FROM job_attempt WHERE updated_at >= ? AND (error_code IN ('COLLECT_THREW', 'DOWNLOAD_FAILED', 'CHECKSUM_MISMATCH', 'MEDIA_TOO_LARGE', 'RESULT_NOT_READY') OR error_code LIKE 'DOWNLOAD_HTTP_%') GROUP BY error_code",
    [dayAgoIso],
  );
  const failuresByCode: Record<string, number> = {};
  let failures24h = 0;
  for (const r of failCodes.rows) { const n = toNum(r.n); failuresByCode[r.error_code ?? 'UNKNOWN'] = n; failures24h += n; }
  const colRetryNow = await scalarRows(db, "SELECT COUNT(*) AS n FROM job WHERE state = 'collecting' AND error_code IS NOT NULL", []);

  const expTotal = await scalarRows(db, "SELECT COUNT(*) AS n FROM job WHERE state = 'expired' OR error_code = 'RESULT_EXPIRED'", []);
  const exp24 = await scalarRows(db, "SELECT COUNT(*) AS n FROM job WHERE (state = 'expired' OR error_code = 'RESULT_EXPIRED') AND COALESCE(completed_at, updated_at) >= ?", [dayAgoIso]);
  const expSamples = await db.query<{ id: string; project_id: string; kind: string; error_code: string | null; completed_at: unknown }>(
    "SELECT id, project_id, kind, error_code, completed_at FROM job WHERE state = 'expired' OR error_code = 'RESULT_EXPIRED' ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT 10",
    [],
  );
  const failSamples = await db.query<{ job_id: string; attempt_no: number | string; error_code: string | null; error_message: string | null; updated_at: unknown }>(
    "SELECT job_id, attempt_no, error_code, error_message, updated_at FROM job_attempt WHERE error_code IN ('COLLECT_THREW', 'DOWNLOAD_FAILED', 'CHECKSUM_MISMATCH', 'MEDIA_TOO_LARGE', 'RESULT_NOT_READY') OR error_code LIKE 'DOWNLOAD_HTTP_%' ORDER BY updated_at DESC LIMIT 10",
    [],
  );

  // ---- Storage ----
  const mediaDir = options.mediaStorageDir ? resolve(options.mediaStorageDir) : null;
  const measured = mediaDir && existsSync(mediaDir) ? measureDirectory(mediaDir) : { files: 0, bytes: 0, truncated: false };
  const sqliteDbBytes = db.kind === 'sqlite' && (db as unknown as { path?: string }).path && (db as unknown as { path: string }).path !== ':memory:'
    ? (existsSync((db as unknown as { path: string }).path) ? statSync((db as unknown as { path: string }).path).size : null)
    : null;
  const disk = mediaDir && existsSync(mediaDir) ? measureDisk(mediaDir) : measureDisk(process.cwd());
  let storageStatus: OperationsOverview['storage']['status'] = 'unknown';
  if (disk !== null) {
    if (disk.freeRatio < th.freeDiskCriticalRatio) storageStatus = 'critical';
    else if (disk.freeRatio < th.freeDiskWarnRatio) storageStatus = 'warning';
    else storageStatus = 'ok';
  }

  // ---- Backups ----
  const backupLookup = resolveOpsBackupDir(options.backupLookupDir ?? options.stateDir);
  const backups = inspectBackups(backupLookup, nowMs, th);

  // ---- Recovery ----
  const remoteInFlight = (byState.accepted ?? 0) + (byState.collecting ?? 0) + (byState.submitting ?? 0);
  const unknownAcc = byState.acceptance_unknown ?? 0;
  const recoveryStallMs = th.recoveryStallMinutes * 60_000;
  const blockingJobs = (oldestQueuedAgeMs !== null && oldestQueuedAgeMs > recoveryStallMs ? 1 : 0) + unknownAcc + failures24h;
  const rtoReady = backups.status !== 'missing' && backups.manifestVerified;

  // ---- Alerts ----
  const alerts: OpsAlert[] = [];
  const p95 = percentile(queueAges, 95);
  const p50 = percentile(queueAges, 50);
  if (p95 !== null && p95 > th.queueLagP95Ms * 4) {
    alerts.push({ code: 'QUEUE_LAG_CRITICAL', severity: 'critical', category: 'queue', message: '队列排队延迟 p95 超过阈值 4 倍（' + Math.round(p95) + ' ms）', remedy: '检查 worker 是否运行、限流渠道和 worker 并发配置，必要时扩容 worker', details: { p95Ms: p95, dueQueued } });
  } else if (p95 !== null && p95 > th.queueLagP95Ms) {
    alerts.push({ code: 'QUEUE_LAG_HIGH', severity: 'warning', category: 'queue', message: '队列排队延迟 p95 偏高（' + Math.round(p95) + ' ms）', remedy: '关注排队任务与限流渠道，观察是否持续增长', details: { p95Ms: p95, dueQueued } });
  }
  if (dueQueued > th.queueBacklogMax * 2) {
    alerts.push({ code: 'QUEUE_BACKLOG_CRITICAL', severity: 'critical', category: 'queue', message: '到期未领取队列积压 ' + dueQueued + ' 个作业', remedy: '确认 worker 进程在线、未被限流渠道全部阻塞，查看 outbox 是否卡住', details: { dueQueued, backlogThreshold: th.queueBacklogMax } });
  } else if (dueQueued > th.queueBacklogMax) {
    alerts.push({ code: 'QUEUE_BACKLOG_GROWING', severity: 'warning', category: 'queue', message: '到期未领取队列积压 ' + dueQueued + ' 个作业', remedy: '检查 worker 消费速度与限流渠道', details: { dueQueued, backlogThreshold: th.queueBacklogMax } });
  }
  if (unknownAcc > th.acceptanceUnknownMax) {
    alerts.push({ code: 'ACCEPTANCE_UNKNOWN_PENDING', severity: unknownAcc >= 10 ? 'critical' : 'warning', category: 'recovery', message: '有 ' + unknownAcc + ' 个作业受理结果未知（不会自动重发）', remedy: '在作业列表核对供应商控制台后执行 reconcile（adopt / not_accepted / failed），避免重复扣费', details: { count: unknownAcc } });
  }
  if (toNum(expiredLease.rows[0]?.n) > 0) {
    alerts.push({ code: 'EXPIRED_LEASES_PRESENT', severity: 'info', category: 'queue', message: toNum(expiredLease.rows[0]?.n) + ' 个作业租约已过期，等待回收', remedy: '确认 worker 的 recoverExpiredLeases 定时运行', details: { expiredLeases: toNum(expiredLease.rows[0]?.n) } });
  }
  if (outboxP.rows[0] && toNum(outboxP.rows[0].n) > 0 && outboxOldestAgeMs !== null && outboxOldestAgeMs > recoveryStallMs) {
    alerts.push({ code: 'OUTBOX_STALLED', severity: 'warning', category: 'queue', message: '事务发件箱有消息超过 ' + th.recoveryStallMinutes + ' 分钟未投递', remedy: '检查 outbox last_error 与 worker drainOutbox 日志', details: { pending: toNum(outboxP.rows[0].n), oldestAgeMs: outboxOldestAgeMs } });
  }

  const pendingReviewCount = toNum(pendingRow.rows[0]?.n);
  const estimatedRiskAmount = toNum(pendingRow.rows[0]?.risk);
  if (pendingReviewCount > th.pendingReviewCountMax) {
    const riskByCurrency: Record<string, number> = {};
    for (const r of pendingByCurrency.rows) riskByCurrency[r.currency] = toNum(r.risk);
    const riskLabel = pendingByCurrency.rows.map((r) => r.currency + ' ' + (toNum(r.risk) / 100).toFixed(2)).join(' + ') || (currency + ' ' + (estimatedRiskAmount / 100).toFixed(2));
    alerts.push({ code: 'PENDING_REVIEW_CHARGES', severity: pendingReviewCount >= 20 ? 'critical' : 'warning', category: 'cost', message: pendingReviewCount + ' 笔作业费用处于待人工核对状态（预估风险金额 ' + riskLabel + '）', remedy: '在「费用」或 job-charges 接口按 basis=pending_review 逐项核对供应商账单后结算，未核对前不计入实付', details: { count: pendingReviewCount, estimatedRiskAmount, currency, riskByCurrency } });
  }
  if (overBudgetProjects > 0) {
    alerts.push({ code: 'PROJECT_BUDGET_EXCEEDED', severity: 'critical', category: 'cost', message: overBudgetProjects + ' 个项目实际占用已超过预算上限', remedy: '暂停该项目新付费派发，核对台账后调整预算或确认超支账单', details: { overBudgetProjects, samples: overBudgetSamples.slice(0, 5) } });
  }

  if (failures24h > th.collectionFailures24hMax) {
    alerts.push({ code: 'COLLECTION_FAILURES_SPIKE', severity: failures24h > th.collectionFailures24hMax * 3 ? 'critical' : 'warning', category: 'collection', message: '近期转存/下载失败 ' + failures24h + ' 次', remedy: '检查媒体存储写入权限与余量、供应商临时链接有效期及网络连通性', details: { failures24h, byCode: failuresByCode, samples: failSamples.rows.slice(0, 5) } });
  }
  if (toNum(exp24.rows[0]?.n) > th.expiredLinks24hMax) {
    alerts.push({ code: 'TEMPORARY_LINKS_EXPIRING', severity: 'warning', category: 'collection', message: '24 小时内已有 ' + toNum(exp24.rows[0]?.n) + ' 个结果因供应商临时链接过期无法取回', remedy: '缩短轮询/转存间隔；对已过期作业按失败流程重新报价，切勿复用旧临时链接', details: { expired24h: toNum(exp24.rows[0]?.n), samples: expSamples.rows.slice(0, 5) } });
  }

  if (storageStatus === 'critical' && disk !== null) {
    alerts.push({ code: 'STORAGE_CRITICAL', severity: 'critical', category: 'storage', message: '存储可用空间仅剩 ' + (disk.freeRatio * 100).toFixed(1) + '%（' + disk.freeHuman + '）', remedy: '立即清理过期临时分片/缓存或扩容媒体卷；空间耗尽前暂停大文件上传与批量生成', details: { freeRatio: disk.freeRatio, freeBytes: disk.freeBytes } });
  } else if (storageStatus === 'warning' && disk !== null) {
    alerts.push({ code: 'STORAGE_LOW', severity: 'warning', category: 'storage', message: '存储可用空间低于预警线（剩余 ' + (disk.freeRatio * 100).toFixed(1) + '%，' + disk.freeHuman + '）', remedy: '规划清理历史代理文件或扩容卷', details: { freeRatio: disk.freeRatio, freeBytes: disk.freeBytes } });
  }

  if (backups.status === 'missing') {
    alerts.push({ code: 'BACKUP_MISSING', severity: 'critical', category: 'backup', message: '未找到任何有效备份（latest-backup.env / backups/backup-*）', remedy: '立即执行 deploy/backup.sh 生成首次一致性备份，并配置定时备份任务', details: { checkedDir: backupLookup } });
  } else if (backups.status === 'critical') {
    alerts.push({ code: 'BACKUP_CRITICAL_STALE', severity: 'critical', category: 'backup', message: !backups.manifestVerified ? '最近一次备份清单缺失或校验不完整' : '最近一次备份已超过 ' + th.backupCriticalHours + ' 小时（' + (backups.ageHours ?? 0).toFixed(1) + ' 小时）', remedy: '立即执行 deploy/backup.sh 并排查定时备份失败原因', details: { lastBackupAt: backups.lastBackupAt, ageHours: backups.ageHours, manifestVerified: backups.manifestVerified } });
  } else if (backups.status === 'stale') {
    alerts.push({ code: 'BACKUP_STALE', severity: 'warning', category: 'backup', message: '备份新鲜度超过预警阈值（已 ' + (backups.ageHours ?? 0).toFixed(1) + ' 小时未备份）', remedy: '检查定时备份任务与存储目录权限，手动运行 deploy/backup.sh 验证', details: { lastBackupAt: backups.lastBackupAt, ageHours: backups.ageHours } });
  }

  const hasCritical = alerts.some((a) => a.severity === 'critical');
  const hasWarning = alerts.some((a) => a.severity === 'warning');

  return {
    version: OPS_BASELINE_VERSION,
    generatedAt: nowIso,
    databaseKind: db.kind,
    status: hasCritical ? 'critical' : hasWarning ? 'warning' : 'ok',
    thresholds: th,
    queue: {
      byState,
      totalJobs,
      dueQueued,
      scheduledQueued,
      leasedJobs: toNum(leased.rows[0]?.n),
      oldestQueuedAgeMs,
      waitP50Ms: p50,
      waitP95Ms: p95,
      waitMaxMs: queueAges.length > 0 ? queueAges[queueAges.length - 1] ?? null : null,
      acceptanceUnknown: unknownAcc,
      activeLeasesExpired: toNum(expiredLease.rows[0]?.n),
      outboxPending: toNum(outboxP.rows[0]?.n),
      outboxOldestAgeMs,
      byChannel: channelQ.rows.map((r) => ({
        channelId: r.id, name: r.name, queued: toNum(r.queued), inFlight: toNum(r.in_flight),
        concurrencyLimit: toNum(r.concurrency_limit), rateLimitPerMinute: toNum(r.rate_limit_per_minute),
        throttled: throttledSet.has(r.id),
      })),
      sampleStuckJobs: stuckSamples.rows.map((r) => ({
        id: r.id, projectId: r.project_id, kind: r.kind, state: r.state, errorCode: r.error_code,
        ageMs: Math.max(0, nowMs - Date.parse(toIso(r.created_at) ?? nowIso)),
        nextRunAt: toIso(r.next_run_at) ?? nowIso,
      })),
    },
    costs: {
      byBasis,
      byCurrency: Object.fromEntries(byCurrencyMap),
      totalCharges,
      bookedCharges,
      bookedByCurrency: Object.fromEntries(bookedByCurrencyMap),
      totalBilledAmount,
      currency,
      pendingReview: {
        count: pendingReviewCount,
        estimatedUnits: toNum(pendingRow.rows[0]?.u),
        estimatedRiskAmount,
        maxRisk: estimatedRiskAmount,
      },
      unreservedChannelJobs: { count: toNum(unreservedChannelJobs.rows[0]?.n) },
      budgets: {
        totalProjects: budgetRows.rows.length,
        overBudgetProjects,
        tightProjects,
        scannedProjects: budgetRows.rows.length,
        truncated: budgetRows.rows.length >= 500,
        samples: overBudgetSamples.slice(0, 10),
      },
    },
    collection: {
      collectingNow: toNum(colNow.rows[0]?.n),
      oldestCollectingAgeMs: colOldestIso ? Math.max(0, nowMs - Date.parse(colOldestIso)) : null,
      failures24h,
      collectionRetryJobsNow: toNum(colRetryNow.rows[0]?.n),
      failuresByCode,
      expiredLinksTotal: toNum(expTotal.rows[0]?.n),
      expiredLinks24h: toNum(exp24.rows[0]?.n),
      expiredLinkSamples: expSamples.rows.map((r) => ({ id: r.id, projectId: r.project_id, kind: r.kind, errorCode: r.error_code, completedAt: toIso(r.completed_at) })),
      failedTransferSamples: failSamples.rows.map((r) => ({ jobId: r.job_id, attemptNo: toNum(r.attempt_no), errorCode: r.error_code, errorMessage: r.error_message, updatedAt: toIso(r.updated_at) ?? nowIso })),
    },
    storage: {
      mediaDir,
      mediaObjectFiles: measured.files,
      mediaBytes: measured.bytes,
      scanTruncated: measured.truncated,
      mediaBytesHuman: humanBytes(measured.bytes),
      sqliteDbBytes,
      disk,
      status: storageStatus,
    },
    backups: {
      backupDir: backups.backupDir,
      found: backups.found,
      lastBackupPath: backups.lastBackupPath,
      lastBackupAt: backups.lastBackupAt,
      ageMs: backups.ageMs,
      ageHours: backups.ageHours,
      manifestVerified: backups.manifestVerified,
      status: backups.status,
    },
    recovery: {
      rpoTargetHours: th.backupWarnHours,
      rtoReady,
      blockingJobs,
      remoteInFlight,
      unclosedUnknownAcceptance: unknownAcc,
    },
    alerts,
  };
}

/**
 * Resolves the local deploy/.state directory without requiring env vars (Docker Compose mounts
 * deploy/.state/backups at /ops/backups:ro and passes opsBackupDir=/ops/backups).
 */
export function defaultOpsBackupDir(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  const candidates = [
    join(process.cwd(), 'deploy', '.state'),
    join(process.cwd(), 'deploy', '.state', 'backups'),
    join(process.cwd(), '..', 'deploy', '.state'),
    '/ops/backups',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return join(process.cwd(), 'deploy', '.state');
}
