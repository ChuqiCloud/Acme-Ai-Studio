import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';

/**
 * P5-02 backup / restore state snapshot.
 *
 * One deterministic report covers what the restore drill has to prove: shots, file checksums
 * (inline bytes and media objects, including derivatives and upload parts), the append-only
 * ledger and job charges, and job / remote-job state. Section digests stay stable across reads
 * and change whenever the underlying rows change, so `compare` can prove a restored instance
 * matches the backup without diffing entire tables.
 */

export const BACKUP_STATE_VERSION = '2026-12-31.p5-05';
/** P5-02 nine-section snapshot version: still accepted on restore, with new sections reported as unverified. */
export const LEGACY_BACKUP_STATE_VERSION = '2026-12-31.p5-02';

export const LEGACY_STATE_SECTIONS = ['schema', 'projects', 'shots', 'files', 'media', 'ledger', 'charges', 'reservations', 'jobs'] as const;
export const STATE_SECTIONS = [...LEGACY_STATE_SECTIONS, 'lineage', 'skills'] as const;
export type StateSection = (typeof STATE_SECTIONS)[number];

export interface BackupMediaMismatch {
  table: string;
  id: string;
  key: string;
  expectedChecksum: string;
  actualChecksum: string | null;
  expectedBytes: number;
  actualBytes: number | null;
}

export interface BackupStateReport {
  version: string;
  generatedAt: string;
  databaseKind: string;
  schema: { count: number; digest: string; versions: string[] };
  projects: { count: number; digest: string };
  shots: { count: number; digest: string };
  files: { count: number; inlineCount: number; storageCount: number; digest: string };
  media: { checked: number; matched: number; missing: string[]; mismatched: BackupMediaMismatch[] };
  ledger: {
    count: number;
    digest: string;
    totals: Array<{ currency: string; amount: number }>;
    byType: Array<{ type: string; count: number; amount: number }>;
  };
  charges: { count: number; digest: string; totalAmount: number; totals: Array<{ currency: string; amount: number }> };
  reservations: { count: number; digest: string };
  jobs: {
    count: number;
    digest: string;
    byState: Array<{ state: string; count: number }>;
    remote: { count: number; digest: string };
    attempts: { count: number; digest: string };
  };
  /** P5-05: artifact lineage and per-unit batch job mapping (work references and input versions). */
  lineage?: { artifacts: { count: number; digest: string }; unitJobs: { count: number; digest: string }; bindings: { count: number; digest: string } };
  /** P5-05: Skill releases/grants/pins, batch node version bindings and frozen quotes. */
  skills?: {
    releases: { count: number; digest: string };
    grants: { count: number; digest: string };
    pins: { count: number; digest: string };
    batchNodes: { count: number; digest: string };
    quotes: { count: number; digest: string };
    quoteItems: { count: number; digest: string };
    quoteInputs: { count: number; digest: string };
  };
  ok: boolean;
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'bigint') return JSON.stringify(Number(value));
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function normalizeScalar(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return Number(value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return sha256Hex(Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return normalizeScalar(JSON.parse(trimmed) as unknown);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalizeScalar(item));
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item !== undefined) out[key] = normalizeScalar(item);
    }
    return out;
  }
  return value;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  return normalizeScalar(row) as Record<string, unknown>;
}

function digestRows(rows: Array<Record<string, unknown>>): string {
  return sha256Hex(canonicalJson(rows.map((row) => normalizeRow(row))));
}

function bytesOf(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(String(value), 'utf8');
}

async function hashStream(stream: Readable): Promise<{ checksum: string; byteSize: number }> {
  const hash = createHash('sha256');
  let byteSize = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    hash.update(buf);
    byteSize += buf.length;
  }
  return { checksum: hash.digest('hex'), byteSize };
}

interface MediaRef {
  table: string;
  id: string;
  key: string;
  checksum: string;
  byteSize: number;
}

function sortedTotals(map: Map<string, number>): Array<{ currency: string; amount: number }> {
  return Array.from(map.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, amount]) => ({ currency, amount }));
}

export async function getStateReport(
  db: Database,
  mediaStore: MediaStore,
  options: { now?: Date } = {},
): Promise<BackupStateReport> {
  const now = options.now ?? new Date();

  const schemaRows = (await db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).rows;
  const schemaVersions = schemaRows.map((row) => row.version);

  const projectRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, name, template, aspect, status, budget_limit, created_at, updated_at FROM project ORDER BY id',
    )
  ).rows;

  const shotRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, episode_id, scene_id, lock_version, updated_by, created_at, updated_at FROM shot ORDER BY id',
    )
  ).rows;

  const fileRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, name, media_kind, content_type, content, storage_key, byte_size, checksum, created_at FROM project_file ORDER BY id',
    )
  ).rows;
  const fileMeta = fileRows.map((row) => {
    const content = row.content;
    const hasContent = content !== null && content !== undefined;
    return {
      id: row.id,
      project_id: row.project_id,
      name: row.name,
      media_kind: row.media_kind,
      content_type: row.content_type,
      storage_key: row.storage_key,
      byte_size: row.byte_size,
      checksum: row.checksum,
      created_at: row.created_at,
      content_sha256: hasContent ? sha256Hex(bytesOf(content)) : null,
    };
  });

  const derivativeRows = (
    await db.query<Record<string, unknown>>('SELECT id, storage_key, byte_size, checksum FROM media_derivative ORDER BY id')
  ).rows;
  const partRows = (
    await db.query<Record<string, unknown>>(
      'SELECT upload_id, part_no, storage_key, byte_size, checksum FROM upload_part ORDER BY upload_id, part_no',
    )
  ).rows;

  const refs: MediaRef[] = [];
  for (const row of fileRows) {
    if (typeof row.storage_key === 'string' && row.storage_key.length > 0) {
      refs.push({
        table: 'project_file',
        id: String(row.id),
        key: row.storage_key,
        checksum: String(row.checksum),
        byteSize: Number(row.byte_size),
      });
    }
  }
  for (const row of derivativeRows) {
    refs.push({
      table: 'media_derivative',
      id: String(row.id),
      key: String(row.storage_key),
      checksum: String(row.checksum),
      byteSize: Number(row.byte_size),
    });
  }
  for (const row of partRows) {
    refs.push({
      table: 'upload_part',
      id: `${String(row.upload_id)}:${String(row.part_no)}`,
      key: String(row.storage_key),
      checksum: String(row.checksum),
      byteSize: Number(row.byte_size),
    });
  }

  const missing: string[] = [];
  const mismatched: BackupMediaMismatch[] = [];
  let matched = 0;
  for (const ref of refs) {
    const stream = await mediaStore.getStream(ref.key);
    if (stream === null) {
      missing.push(`${ref.table}:${ref.id}`);
      continue;
    }
    const actual = await hashStream(stream);
    if (actual.checksum === ref.checksum && actual.byteSize === ref.byteSize) {
      matched += 1;
    } else {
      mismatched.push({
        table: ref.table,
        id: ref.id,
        key: ref.key,
        expectedChecksum: ref.checksum,
        actualChecksum: actual.checksum,
        expectedBytes: ref.byteSize,
        actualBytes: actual.byteSize,
      });
    }
  }

  const ledgerRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, reservation_id, quote_id, entry_type, amount, currency, note, created_at FROM ledger_entry ORDER BY id',
    )
  ).rows;
  const ledgerTotals = new Map<string, number>();
  const ledgerByType = new Map<string, { count: number; amount: number }>();
  for (const row of ledgerRows) {
    const currency = String(row.currency);
    const amount = Number(row.amount);
    ledgerTotals.set(currency, (ledgerTotals.get(currency) ?? 0) + amount);
    const type = String(row.entry_type);
    const current = ledgerByType.get(type) ?? { count: 0, amount: 0 };
    ledgerByType.set(type, { count: current.count + 1, amount: current.amount + amount });
  }

  const chargeRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, job_id, reservation_id, channel_id, model_id, operation, unit, units, unit_amount, minimum_charge, amount, currency, basis, evidence, created_at FROM job_charge ORDER BY id',
    )
  ).rows;
  const chargeTotals = new Map<string, number>();
  let chargeTotal = 0;
  for (const row of chargeRows) {
    const amount = Number(row.amount);
    const currency = String(row.currency);
    chargeTotal += amount;
    chargeTotals.set(currency, (chargeTotals.get(currency) ?? 0) + amount);
  }

  const reservationRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, quote_id, idempotency_key, amount, status, settled_amount, created_at, updated_at FROM budget_reservation ORDER BY id',
    )
  ).rows;

  const jobRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, reservation_id, kind, idempotency_key, state, payload, input_digest, attempt_no, remote_id, result_ref, result_checksum, error_code, created_at, updated_at, completed_at, channel_id, usage FROM job ORDER BY id',
    )
  ).rows;
  const jobByState = new Map<string, number>();
  for (const row of jobRows) {
    const state = String(row.state);
    jobByState.set(state, (jobByState.get(state) ?? 0) + 1);
  }
  const remoteRows = jobRows
    .filter((row) => (row.remote_id !== null && row.remote_id !== undefined) || String(row.state) !== 'queued')
    .map((row) => ({
      id: row.id,
      project_id: row.project_id,
      kind: row.kind,
      state: row.state,
      remote_id: row.remote_id,
      result_ref: row.result_ref,
      result_checksum: row.result_checksum,
      attempt_no: row.attempt_no,
      error_code: row.error_code,
      completed_at: row.completed_at,
      channel_id: row.channel_id,
    }));
  const attemptRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, job_id, attempt_no, input_digest, state, remote_id, error_code, error_message, created_at, updated_at FROM job_attempt ORDER BY id',
    )
  ).rows;

  // P5-05: work references (artifact_lineage, batch_node_job) and Skill version bindings must
  // survive a restore byte-for-byte; P5-02 snapshots did not cover them.
  const bindingRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, shot_id, role, asset_revision_id, sort_order FROM shot_binding ORDER BY id',
    )
  ).rows;
  const quoteInputRows = (
    await db.query<Record<string, unknown>>(
      'SELECT quote_id, node_key, slot, source, from_key, output_index, license_state, asset_revision_id, content_hash FROM quote_input ORDER BY quote_id, node_key, slot, from_key',
    )
  ).rows;
  const lineageRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, batch_id, node_key, output_slot, output_index, unit_index, job_id, media_object_id, file_id, checksum, content_type, inputs, created_at FROM artifact_lineage ORDER BY id',
    )
  ).rows;
  const unitJobRows = (
    await db.query<Record<string, unknown>>(
      'SELECT batch_id, node_key, unit_index, job_id, state, result_ref, result_checksum, error_code FROM batch_node_job ORDER BY batch_id, node_key, unit_index',
    )
  ).rows;
  const skillReleaseRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, package_id, version, title, kind, scope, origin, status, tools, provides, content_hash, checksum, published_at FROM skill_release ORDER BY id',
    )
  ).rows;
  const skillGrantRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, release_id, project_id, status, note, revoked_at FROM skill_grant ORDER BY id',
    )
  ).rows;
  const skillPinRows = (
    await db.query<Record<string, unknown>>(
      'SELECT project_id, package_id, release_id, note FROM skill_pin ORDER BY project_id, package_id',
    )
  ).rows;
  const batchNodeRows = (
    await db.query<Record<string, unknown>>(
      'SELECT batch_id, node_key, project_id, ordinal, skill_package_id, skill_release_id, skill_version, shot_id, output_slot, output_index, max_step_amount, state, job_id, result_ref, result_checksum, error_code, blocked_reason FROM batch_node ORDER BY batch_id, node_key',
    )
  ).rows;
  const quoteRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, project_id, status, currency, total_amount, reserve_ceiling, reserved_amount, digest, skill_plan_digest, skill_compile_version, egress_policy, expires_at FROM quote ORDER BY id',
    )
  ).rows;
  const quoteItemRows = (
    await db.query<Record<string, unknown>>(
      'SELECT id, quote_id, shot_id, skill_id, operation, route, quantity, unit_amount, amount, node_key, skill_release_id, skill_version, output_slot, output_index FROM quote_item ORDER BY id',
    )
  ).rows;

  const report: BackupStateReport = {
    version: BACKUP_STATE_VERSION,
    generatedAt: now.toISOString(),
    databaseKind: db.kind,
    schema: { count: schemaVersions.length, digest: sha256Hex(canonicalJson(schemaVersions)), versions: schemaVersions },
    projects: { count: projectRows.length, digest: digestRows(projectRows) },
    shots: { count: shotRows.length, digest: digestRows(shotRows) },
    files: {
      count: fileRows.length,
      inlineCount: fileMeta.filter((row) => row.content_sha256 !== null).length,
      storageCount: fileMeta.filter((row) => row.content_sha256 === null).length,
      digest: sha256Hex(canonicalJson(fileMeta.map((row) => normalizeRow(row)))),
    },
    media: { checked: refs.length, matched, missing, mismatched },
    ledger: {
      count: ledgerRows.length,
      digest: digestRows(ledgerRows),
      totals: sortedTotals(ledgerTotals),
      byType: Array.from(ledgerByType.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([type, value]) => ({ type, count: value.count, amount: value.amount })),
    },
    charges: {
      count: chargeRows.length,
      digest: digestRows(chargeRows),
      totalAmount: chargeTotal,
      totals: sortedTotals(chargeTotals),
    },
    reservations: { count: reservationRows.length, digest: digestRows(reservationRows) },
    jobs: {
      count: jobRows.length,
      digest: digestRows(jobRows),
      byState: Array.from(jobByState.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([state, count]) => ({ state, count })),
      remote: { count: remoteRows.length, digest: digestRows(remoteRows) },
      attempts: { count: attemptRows.length, digest: digestRows(attemptRows) },
    },
    lineage: {
      artifacts: { count: lineageRows.length, digest: digestRows(lineageRows) },
      unitJobs: { count: unitJobRows.length, digest: digestRows(unitJobRows) },
      bindings: { count: bindingRows.length, digest: digestRows(bindingRows) },
    },
    skills: {
      releases: { count: skillReleaseRows.length, digest: digestRows(skillReleaseRows) },
      grants: { count: skillGrantRows.length, digest: digestRows(skillGrantRows) },
      pins: { count: skillPinRows.length, digest: digestRows(skillPinRows) },
      batchNodes: { count: batchNodeRows.length, digest: digestRows(batchNodeRows) },
      quotes: { count: quoteRows.length, digest: digestRows(quoteRows) },
      quoteItems: { count: quoteItemRows.length, digest: digestRows(quoteItemRows) },
      quoteInputs: { count: quoteInputRows.length, digest: digestRows(quoteInputRows) },
    },
    ok: missing.length === 0 && mismatched.length === 0,
  };
  return report;
}

export function compareBackupStates(
  expected: unknown,
  actual: unknown,
): { match: boolean; differences: StateSection[]; comparedSections: StateSection[]; unverifiedSections: StateSection[]; legacy: boolean } {
  const expectedRecord = typeof expected === 'object' && expected !== null ? (expected as Record<string, unknown>) : null;
  const actualRecord = typeof actual === 'object' && actual !== null ? (actual as Record<string, unknown>) : null;
  if (expectedRecord === null || actualRecord === null) {
    return { match: false, differences: [...STATE_SECTIONS], comparedSections: [], unverifiedSections: [...STATE_SECTIONS], legacy: false };
  }
  const isLegacy = expectedRecord.version === LEGACY_BACKUP_STATE_VERSION;
  const isCurrent = expectedRecord.version === BACKUP_STATE_VERSION;
  if (!isLegacy && !isCurrent) {
    // Unknown snapshot version: fail closed rather than certifying an unverified restore.
    return { match: false, differences: [...STATE_SECTIONS], comparedSections: [], unverifiedSections: [...STATE_SECTIONS], legacy: false };
  }
  // Legacy 9-section snapshots verify the 9 recorded sections, and explicitly report lineage and
  // skills as unverifiedSections (never silently treated as verified).
  const compared: readonly StateSection[] = isLegacy ? LEGACY_STATE_SECTIONS : STATE_SECTIONS;
  const unverifiedSections: StateSection[] = isLegacy ? ['lineage', 'skills'] : [];
  const differences = compared.filter(
    (section) => canonicalJson(expectedRecord[section]) !== canonicalJson(actualRecord[section]),
  );
  return { match: differences.length === 0, differences, comparedSections: [...compared], unverifiedSections, legacy: isLegacy };
}

export function checkStateDocument(value: unknown): { ok: boolean; problems: string[]; legacy?: boolean; warnings?: string[] } {
  const problems: string[] = [];
  if (typeof value !== 'object' || value === null) return { ok: false, problems: ['state document must be a JSON object'] };
  const doc = value as Record<string, unknown>;
  const isLegacy = doc.version === LEGACY_BACKUP_STATE_VERSION;
  if (!isLegacy && doc.version !== BACKUP_STATE_VERSION) problems.push(`unexpected version: ${String(doc.version)}`);
  if (doc.ok !== true) problems.push('ok is not true');
  const requiredSections: readonly string[] = isLegacy ? LEGACY_STATE_SECTIONS : STATE_SECTIONS;
  for (const section of requiredSections) {
    if (typeof doc[section] !== 'object' || doc[section] === null) problems.push(`missing section: ${section}`);
  }
  const warnings = isLegacy
    ? ['legacy P5-02 snapshot: lineage and skills sections are not present and will be reported as unverified on compare']
    : undefined;
  const media = doc.media as Record<string, unknown> | undefined;
  if (media !== undefined) {
    const missing = media.missing;
    const mismatched = media.mismatched;
    if (!Array.isArray(missing) || missing.length > 0) problems.push(`media missing: ${JSON.stringify(missing ?? [])}`);
    if (!Array.isArray(mismatched) || mismatched.length > 0) problems.push(`media mismatched: ${JSON.stringify(mismatched ?? [])}`);
    if (typeof media.checked !== 'number' || typeof media.matched !== 'number' || media.checked !== media.matched) {
      problems.push('media checked and matched counts differ');
    }
  }
  const schema = doc.schema as Record<string, unknown> | undefined;
  if (schema !== undefined && (typeof schema.count !== 'number' || schema.count < 1)) {
    problems.push('schema migrations missing');
  }
  return { ok: problems.length === 0, problems, ...(isLegacy ? { legacy: true, warnings: warnings ?? [] } : {}) };
}
