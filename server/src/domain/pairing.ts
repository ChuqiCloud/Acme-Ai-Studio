import { randomInt, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DEFAULT_SESSION_TTL_MS, hashToken, insertSession, type Actor, type SessionRecord, type UserRecord } from './identity.js';
import { DomainError } from './errors.js';

/**
 * P4-03 device pairing: sign a phone in without typing the account password.
 *
 * - The signed-in web/desktop user asks for a one-time pairing code. Only its sha256 digest is
 *   stored; the plaintext code is returned once and shown as QR payload or six typed characters.
 * - The phone claims the code exactly once, within a short TTL, and receives an ordinary
 *   revocable auth_session for the same user (same token hashing, same session table), so
 *   permissions never widen and logout / admin session revocation revoke the phone too.
 * - Claiming is race-safe: PostgreSQL locks the code row, SQLite serializes on its connection,
 *   and the pending -> claimed transition is a conditional UPDATE (single use).
 */

export const PAIRING_CODE_LENGTH = 6;
export const DEFAULT_PAIRING_TTL_MS = 2 * 60 * 1000;
export const MAX_PAIRING_TTL_MS = 10 * 60 * 1000;
export const PAIRING_PLATFORMS = ['ios', 'android', 'other'] as const;
export type PairingPlatform = (typeof PAIRING_PLATFORMS)[number];
/** Unambiguous alphabet (no 0/O, 1/I/L) so a hand-typed code stays readable. */
export const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_DEVICE_NAME = 80;

export interface PairingCreateRecord {
  id: string;
  code: string;
  expiresAt: string;
  createdAt: string;
  createdBy: string;
}

export interface PairingClaimResult {
  token: string;
  csrfToken: string;
  expiresAt: string;
  user: UserRecord;
  session: SessionRecord;
  pairing: { id: string; deviceName: string; devicePlatform: PairingPlatform | null; claimedAt: string };
}

export interface PairingSummary {
  id: string;
  status: 'pending' | 'claimed' | 'cancelled';
  deviceName: string;
  devicePlatform: PairingPlatform | null;
  sessionId: string | null;
  createdAt: string;
  expiresAt: string;
  claimedAt: string | null;
}

interface PairingRow {
  id: string;
  code_hash: string;
  created_by: string;
  status: string;
  device_name: string;
  device_platform: string | null;
  session_id: string | null;
  created_at: string | Date;
  expires_at: string | Date;
  claimed_at: string | Date | null;
}

interface PairUserRow {
  id: string; username: string; display_name: string; instance_role: string;
  status: string; created_at: string | Date; updated_at: string | Date; disabled_at: string | Date | null;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Generates a uniformly random six-character pairing code (rejection sampling, no modulo bias). */
export function generatePairingCode(): string {
  let out = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    const limit = Math.floor(256 / PAIRING_ALPHABET.length) * PAIRING_ALPHABET.length;
    let byte = 0;
    do {
      byte = randomInt(0, 256);
    } while (byte >= limit);
    out += PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length];
  }
  return out;
}

/** Normalizes a typed/QR code: uppercase, strips spaces and dashes, requires 6 alphabet chars. */
export function normalizePairingCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== PAIRING_CODE_LENGTH) return null;
  for (const ch of cleaned) if (!PAIRING_ALPHABET.includes(ch)) return null;
  return cleaned;
}

/** Display form asked of the user: "ABC-DEF" (the dash is cosmetic; normalizePairingCode ignores it). */
export function formatPairingCode(code: string): string {
  return code.length === PAIRING_CODE_LENGTH ? code.slice(0, 3) + '-' + code.slice(3) : code;
}

function normalizeDeviceName(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new DomainError('VALIDATION_FAILED', 'deviceName must be a string', { code: 'PAIRING_INVALID', field: 'deviceName' });
  const name = raw.trim();
  if (name.length > MAX_DEVICE_NAME) throw new DomainError('VALIDATION_FAILED', 'deviceName must be at most ' + MAX_DEVICE_NAME + ' characters', { code: 'PAIRING_INVALID', field: 'deviceName' });
  return name;
}

function normalizePlatform(raw: unknown): PairingPlatform | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw === 'ios' || raw === 'android' || raw === 'other') return raw;
  throw new DomainError('VALIDATION_FAILED', 'platform must be ios, android or other', { code: 'PAIRING_INVALID', field: 'platform' });
}

function lockClause(db: Database): string {
  return db.kind === 'postgres' ? ' FOR UPDATE' : '';
}

function invalidCode(): DomainError {
  return new DomainError('UNAUTHORIZED', 'pairing code is invalid or has expired', { code: 'PAIRING_CODE_INVALID' });
}

/**
 * Creates a one-time pairing code for the signed-in user. The plaintext code is never stored;
 * the row is single-use and expires after ttlMs (clamped to 10 minutes). Earlier pending codes
 * of the same user are cancelled, so only the newest code can be claimed.
 */
export async function createPairingCode(
  db: Database,
  actor: Actor,
  input: { ttlMs?: number; now?: Date } = {},
): Promise<PairingCreateRecord> {
  const now = input.now ?? new Date();
  const ttl = input.ttlMs === undefined ? DEFAULT_PAIRING_TTL_MS : Math.floor(input.ttlMs);
  if (!Number.isFinite(ttl) || ttl < 1000 || ttl > MAX_PAIRING_TTL_MS) {
    throw new DomainError('VALIDATION_FAILED', 'ttlMs must be between 1000 and ' + MAX_PAIRING_TTL_MS, { code: 'PAIRING_INVALID', field: 'ttlMs' });
  }
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttl).toISOString();
  return db.transaction(async (tx) => {
    await tx.query("UPDATE device_pairing SET status = 'cancelled' WHERE created_by = ? AND status = 'pending'", [actor.userId]);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = generatePairingCode();
      const codeHash = hashToken(code);
      const clash = await tx.query<{ id: string }>('SELECT id FROM device_pairing WHERE code_hash = ?', [codeHash]);
      if (clash.rows.length > 0) continue;
      const id = randomUUID();
      await tx.query(
        "INSERT INTO device_pairing (id, code_hash, created_by, status, device_name, created_at, expires_at) VALUES (?, ?, ?, 'pending', '', ?, ?)",
        [id, codeHash, actor.userId, nowIso, expiresAt],
      );
      return { id, code, expiresAt, createdAt: nowIso, createdBy: actor.userId };
    }
    throw new DomainError('INTERNAL_ERROR', 'could not allocate a unique pairing code');
  });
}

function mapPairUser(row: PairUserRow): UserRecord {
  return {
    id: row.id, username: row.username, displayName: row.display_name,
    instanceRole: row.instance_role === 'admin' ? 'admin' : 'member',
    status: row.status === 'active' ? 'active' : 'disabled',
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    disabledAt: row.disabled_at === null ? null : iso(row.disabled_at),
  };
}

/**
 * Claims a pairing code: validates the code, checks the issuing user is still active, marks the
 * row claimed once and opens a fresh revocable session for that user. Unknown, expired, used and
 * cancelled codes all answer 401 PAIRING_CODE_INVALID without leaking which case applied.
 */
export async function claimPairingCode(
  db: Database,
  input: { code: unknown; deviceName?: unknown; platform?: unknown; now?: Date; sessionTtlMs?: number },
): Promise<PairingClaimResult> {
  const code = normalizePairingCode(input.code);
  if (code === null) throw invalidCode();
  const deviceName = normalizeDeviceName(input.deviceName);
  const platform = normalizePlatform(input.platform);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const ttlMs = input.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const codeHash = hashToken(code);
  // Terminal refusals are returned as outcomes instead of thrown inside the transaction:
  // throwing would roll back the "cancel the dead/blocked code" write. The caller raises the
  // DomainError after the transaction commits, so cancelled rows stay cancelled.
  type ClaimOutcome =
    | { kind: 'ok'; result: PairingClaimResult }
    | { kind: 'invalid' }
    | { kind: 'disabled' };
  const outcome = await db.transaction(async (tx): Promise<ClaimOutcome> => {
    const found = await tx.query<PairingRow>('SELECT * FROM device_pairing WHERE code_hash = ?' + lockClause(db), [codeHash]);
    const row = found.rows[0];
    if (row === undefined || row.status !== 'pending') return { kind: 'invalid' };
    if (Date.parse(iso(row.expires_at)) <= now.getTime()) {
      await tx.query("UPDATE device_pairing SET status = 'cancelled' WHERE id = ? AND status = 'pending'", [row.id]);
      return { kind: 'invalid' };
    }
    const userRow = (await tx.query<PairUserRow>('SELECT * FROM app_user WHERE id = ?', [row.created_by])).rows[0];
    if (userRow === undefined) return { kind: 'invalid' };
    if (userRow.status !== 'active') {
      await tx.query("UPDATE device_pairing SET status = 'cancelled' WHERE id = ? AND status = 'pending'", [row.id]);
      return { kind: 'disabled' };
    }
    // Single use: conditional transition so a concurrent claimer cannot also win the row.
    const claimed = await tx.query<{ id: string }>(
      "UPDATE device_pairing SET status = 'claimed', device_name = ?, device_platform = ?, claimed_at = ? WHERE id = ? AND status = 'pending' RETURNING id",
      [deviceName, platform, nowIso, row.id],
    );
    if (claimed.rows.length === 0) return { kind: 'invalid' };
    const session = await insertSession(tx, userRow.id, now, ttlMs);
    await tx.query('UPDATE device_pairing SET session_id = ? WHERE id = ?', [session.record.id, row.id]);
    return {
      kind: 'ok',
      result: {
        token: session.token,
        csrfToken: session.csrfToken,
        expiresAt: session.record.expiresAt,
        user: mapPairUser(userRow),
        session: session.record,
        pairing: { id: row.id, deviceName, devicePlatform: platform, claimedAt: nowIso },
      },
    };
  });
  if (outcome.kind === 'invalid') throw invalidCode();
  if (outcome.kind === 'disabled') throw new DomainError('FORBIDDEN', 'pairing user account is disabled');
  return outcome.result;
}

/** Lists the caller's recent pairing rows (never returns the code or its hash). */
export async function listPairingCodes(db: DbExecutor, actor: Actor, limit = 20): Promise<PairingSummary[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = await db.query<PairingRow>(
    'SELECT * FROM device_pairing WHERE created_by = ? ORDER BY created_at DESC, id DESC LIMIT ?',
    [actor.userId, safeLimit],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    status: row.status === 'claimed' ? 'claimed' : row.status === 'cancelled' ? 'cancelled' : 'pending',
    deviceName: row.device_name,
    devicePlatform: (row.device_platform as PairingPlatform | null) ?? null,
    sessionId: row.session_id,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    claimedAt: row.claimed_at === null ? null : iso(row.claimed_at),
  }));
}
