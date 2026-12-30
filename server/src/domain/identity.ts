import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';

/**
 * P1-02 identity: instance users, password hashing and revocable sessions.
 *
 * - Passwords are stored as scrypt hashes; session tokens are 256-bit random values and only
 *   their sha256 digest is stored, so reading auth_session cannot impersonate anyone.
 * - Every request resolves the token back to the session and user rows, so revoking a session
 *   or disabling a user takes effect immediately.
 * - Instance roles (admin / member) never imply project access; project permissions are in
 *   domain/projects.ts and are evaluated per project.
 */

export const INSTANCE_ROLES = ['admin', 'member'] as const;
export type InstanceRole = (typeof INSTANCE_ROLES)[number];

export const USER_STATUSES = ['active', 'disabled'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  instanceRole: InstanceRole;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}

export interface SessionRecord {
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface AuthResult {
  token: string;
  csrfToken: string;
  expiresAt: string;
  user: UserRecord;
  session: SessionRecord;
}

export interface Actor {
  userId: string;
  username: string;
  displayName: string;
  instanceRole: InstanceRole;
  sessionId: string;
  csrfToken: string;
  sessionExpiresAt: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  instance_role: string;
  status: string;
  created_at: string | Date;
  updated_at: string | Date;
  disabled_at: string | Date | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  created_at: string | Date;
  expires_at: string | Date;
  revoked_at: string | Date | null;
  revoked_reason: string | null;
}

interface AuthJoinRow extends SessionRow {
  u_username: string;
  u_display_name: string;
  u_instance_role: string;
  u_status: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: string | Date): string;
function iso(value: string | Date | null | undefined): string | null;
function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[1] as string, 'hex');
    expected = Buffer.from(parts[2] as string, 'hex');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length !== 32) return false;
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    instanceRole: row.instance_role as InstanceRole,
    status: row.status as UserStatus,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    disabledAt: iso(row.disabled_at),
  };
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    revokedReason: row.revoked_reason,
  };
}

export function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw new DomainError('VALIDATION_FAILED', 'username is required');
  const username = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
    throw new DomainError('VALIDATION_FAILED', 'username must be 3-32 chars of a-z, 0-9, dot, underscore or hyphen');
  }
  return username;
}

function validatePassword(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 200) {
    throw new DomainError('VALIDATION_FAILED', 'password must be 8-200 characters');
  }
  return raw;
}

function validateDisplayName(raw: unknown, fallback: string): string {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 80) {
    throw new DomainError('VALIDATION_FAILED', 'displayName must be 1-80 characters');
  }
  return raw.trim();
}

function parseInstanceRole(value: unknown): InstanceRole {
  if (value === 'admin' || value === 'member') return value;
  throw new DomainError('VALIDATION_FAILED', 'instanceRole must be admin or member');
}

async function readUserById(tx: DbExecutor, userId: string): Promise<UserRow> {
  const found = await tx.query<UserRow>('SELECT * FROM app_user WHERE id = ?', [userId]);
  if (!found.rows[0]) throw new DomainError('NOT_FOUND', 'user not found', { userId });
  return found.rows[0];
}

export async function insertSession(
  tx: DbExecutor,
  userId: string,
  now: Date,
  ttlMs: number,
): Promise<{ record: SessionRecord; token: string; csrfToken: string }> {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(24).toString('base64url');
  const id = randomUUID();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  await tx.query(
    'INSERT INTO auth_session (id, user_id, token_hash, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, userId, hashToken(token), csrfToken, createdAt, expiresAt],
  );
  return {
    record: { id, userId, createdAt, expiresAt, revokedAt: null, revokedReason: null },
    token,
    csrfToken,
  };
}

/**
 * Creates the first instance administrator. Closed once any user exists, so it cannot be used
 * to register an unauthorized administrator later. Concurrent calls are serialized (SQLite
 * single connection; PostgreSQL transaction advisory lock) and the loser gets CONFLICT.
 */
export async function bootstrapAdmin(
  db: Database,
  input: { username: string; password: string; displayName?: string; now?: Date; sessionTtlMs?: number },
): Promise<AuthResult> {
  const username = normalizeUsername(input.username);
  const password = validatePassword(input.password);
  const displayName = validateDisplayName(input.displayName, username);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const ttlMs = input.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  return db.transaction(async (tx) => {
    if (db.kind === 'postgres') {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('acme_bootstrap_admin'))");
    }
    const existing = await tx.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM app_user');
    if (toNumber(existing.rows[0]?.n ?? 0) > 0) {
      throw new DomainError('CONFLICT', 'instance already initialized; ask an administrator to create users', { code: 'ALREADY_INITIALIZED' });
    }
    const id = randomUUID();
    await tx.query(
      "INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'admin', 'active', ?, ?)",
      [id, username, displayName, hashPassword(password), nowIso, nowIso],
    );
    const session = await insertSession(tx, id, now, ttlMs);
    return {
      token: session.token,
      csrfToken: session.csrfToken,
      expiresAt: session.record.expiresAt,
      user: mapUser(await readUserById(tx, id)),
      session: session.record,
    };
  });
}

/** Authenticates a username and password and opens a fresh session. */
export async function login(
  db: Database,
  input: { username: string; password: string; now?: Date; sessionTtlMs?: number },
): Promise<AuthResult> {
  if (!nonEmpty(input.username) || typeof input.password !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'username and password are required');
  }
  const username = input.username.trim().toLowerCase();
  const now = input.now ?? new Date();
  const ttlMs = input.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  return db.transaction(async (tx) => {
    const found = await tx.query<UserRow>('SELECT * FROM app_user WHERE username = ?', [username]);
    const row = found.rows[0];
    if (!row || !verifyPassword(input.password, row.password_hash)) {
      throw new DomainError('UNAUTHORIZED', 'invalid username or password');
    }
    if (row.status !== 'active') {
      throw new DomainError('FORBIDDEN', 'account is disabled');
    }
    const session = await insertSession(tx, row.id, now, ttlMs);
    return {
      token: session.token,
      csrfToken: session.csrfToken,
      expiresAt: session.record.expiresAt,
      user: mapUser(row),
      session: session.record,
    };
  });
}

/** Resolves a raw bearer/cookie token to the current actor, or null when unusable. */
export async function authenticateToken(db: DbExecutor, token: string, now: Date = new Date()): Promise<Actor | null> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 512) return null;
  const found = await db.query<AuthJoinRow>(
    'SELECT s.*, u.username AS u_username, u.display_name AS u_display_name, u.instance_role AS u_instance_role, u.status AS u_status ' +
      'FROM auth_session s JOIN app_user u ON u.id = s.user_id WHERE s.token_hash = ?',
    [hashToken(token)],
  );
  const row = found.rows[0];
  if (!row) return null;
  if (row.revoked_at !== null && row.revoked_at !== undefined) return null;
  if (Date.parse(iso(row.expires_at)) <= now.getTime()) return null;
  if (row.u_status !== 'active') return null;
  return {
    userId: row.user_id,
    username: row.u_username,
    displayName: row.u_display_name,
    instanceRole: row.u_instance_role as InstanceRole,
    sessionId: row.id,
    csrfToken: row.csrf_token,
    sessionExpiresAt: iso(row.expires_at),
  };
}

/** Revokes one session. Revoking an already revoked session is an idempotent no-op. */
export async function revokeSession(
  db: Database,
  input: { sessionId: string; reason?: string; now?: Date },
): Promise<SessionRecord> {
  if (!nonEmpty(input.sessionId)) throw new DomainError('VALIDATION_FAILED', 'sessionId is required');
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const found = await tx.query<SessionRow>('SELECT * FROM auth_session WHERE id = ?', [input.sessionId]);
    const row = found.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'session not found', { sessionId: input.sessionId });
    if (row.revoked_at !== null && row.revoked_at !== undefined) return mapSession(row);
    await tx.query('UPDATE auth_session SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL', [
      nowIso,
      input.reason ?? 'revoked',
      input.sessionId,
    ]);
    const updated = await tx.query<SessionRow>('SELECT * FROM auth_session WHERE id = ?', [input.sessionId]);
    return mapSession(updated.rows[0] as SessionRow);
  });
}

/** Revokes active sessions of a user, optionally keeping the caller's own session. */
export async function revokeUserSessions(
  tx: DbExecutor,
  input: { userId: string; reason?: string; exceptSessionId?: string; now?: Date },
): Promise<number> {
  if (!nonEmpty(input.userId)) throw new DomainError('VALIDATION_FAILED', 'userId is required');
  const nowIso = (input.now ?? new Date()).toISOString();
  const active = await tx.query<{ id: string }>(
    'SELECT id FROM auth_session WHERE user_id = ? AND revoked_at IS NULL' + (input.exceptSessionId ? ' AND id <> ?' : ''),
    input.exceptSessionId ? [input.userId, input.exceptSessionId] : [input.userId],
  );
  if (active.rows.length === 0) return 0;
  const params: unknown[] = [nowIso, input.reason ?? 'revoked', input.userId];
  let sql = 'UPDATE auth_session SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL';
  if (input.exceptSessionId) {
    sql += ' AND id <> ?';
    params.push(input.exceptSessionId);
  }
  await tx.query(sql, params);
  return active.rows.length;
}

export interface SessionSummary {
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

/** Lists all sessions of a user (including revoked ones) for administrator audit. */
export async function listSessionsForUser(db: DbExecutor, userId: string): Promise<SessionSummary[]> {
  const rows = await db.query<SessionRow>('SELECT * FROM auth_session WHERE user_id = ? ORDER BY created_at DESC, id DESC', [userId]);
  return rows.rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: iso(row.revoked_at),
    revokedReason: row.revoked_reason,
  }));
}

/** Checks instance-level administrator access. */
export function requireInstanceAdmin(actor: Actor): void {
  if (actor.instanceRole !== 'admin') {
    throw new DomainError('FORBIDDEN', 'instance administrator role required', { instanceRole: actor.instanceRole as InstanceRole });
  }
}

export async function listUsers(db: DbExecutor): Promise<UserRecord[]> {
  const rows = await db.query<UserRow>('SELECT * FROM app_user ORDER BY created_at ASC, id ASC');
  return rows.rows.map(mapUser);
}

export async function getUser(db: DbExecutor, userId: string): Promise<UserRecord> {
  if (!nonEmpty(userId)) throw new DomainError('VALIDATION_FAILED', 'userId is required');
  return mapUser(await readUserById(db, userId));
}

/** Creates an additional instance user (administrator only). */
export async function createUser(
  db: Database,
  input: { username: string; password: string; displayName?: string; instanceRole?: InstanceRole; now?: Date },
): Promise<UserRecord> {
  const username = normalizeUsername(input.username);
  const password = validatePassword(input.password);
  const displayName = validateDisplayName(input.displayName, username);
  const instanceRole = input.instanceRole === undefined ? 'member' : parseInstanceRole(input.instanceRole);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const existing = await tx.query<{ id: string }>('SELECT id FROM app_user WHERE username = ?', [username]);
    if (existing.rows[0]) throw new DomainError('CONFLICT', 'username is already taken', { username });
    const id = randomUUID();
    await tx.query(
      'INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, username, displayName, hashPassword(password), instanceRole, 'active', nowIso, nowIso],
    );
    return mapUser(await readUserById(tx, id));
  });
}

/**
 * Updates display name, instance role or status. Demoting or disabling the last active
 * administrator is refused; disabling a user revokes all their sessions in the same
 * transaction so open cookies and bearer tokens stop working immediately.
 */
export async function updateUser(
  db: Database,
  input: { userId: string; displayName?: string; instanceRole?: InstanceRole; status?: UserStatus; now?: Date; exceptSessionId?: string },
): Promise<{ user: UserRecord; revokedSessions: number }> {
  if (!nonEmpty(input.userId)) throw new DomainError('VALIDATION_FAILED', 'userId is required');
  if (input.instanceRole !== undefined && input.instanceRole !== 'admin' && input.instanceRole !== 'member') {
    throw new DomainError('VALIDATION_FAILED', 'instanceRole must be admin or member');
  }
  if (input.status !== undefined && input.status !== 'active' && input.status !== 'disabled') {
    throw new DomainError('VALIDATION_FAILED', 'status must be active or disabled');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const row = await readUserById(tx, input.userId);
    const current = mapUser(row);
    const nextRole = input.instanceRole ?? current.instanceRole;
    const nextStatus = input.status ?? current.status;
    const nextDisplayName = input.displayName === undefined ? current.displayName : validateDisplayName(input.displayName, current.displayName);
    const wasActiveAdmin = current.instanceRole === 'admin' && current.status === 'active';
    const staysActiveAdmin = nextRole === 'admin' && nextStatus === 'active';
    if (wasActiveAdmin && !staysActiveAdmin) {
      const admins = await tx.query<{ n: number | string }>("SELECT COUNT(*) AS n FROM app_user WHERE instance_role = 'admin' AND status = 'active'");
      if (toNumber(admins.rows[0]?.n ?? 0) <= 1) {
        throw new DomainError('CONFLICT', 'cannot demote or disable the last active administrator', { code: 'LAST_ADMIN' });
      }
    }
    let disabledAt = current.disabledAt;
    if (nextStatus === 'disabled') disabledAt = current.disabledAt ?? nowIso;
    else if (nextStatus === 'active') disabledAt = null;
    await tx.query(
      'UPDATE app_user SET display_name = ?, instance_role = ?, status = ?, disabled_at = ?, updated_at = ? WHERE id = ?',
      [nextDisplayName, nextRole, nextStatus, disabledAt, nowIso, input.userId],
    );
    let revokedSessions = 0;
    if (nextStatus === 'disabled' && current.status !== 'disabled') {
      revokedSessions = await revokeUserSessions(tx, { userId: input.userId, reason: 'user disabled', now, ...(input.exceptSessionId ? { exceptSessionId: input.exceptSessionId } : {}) });
    }
    return { user: mapUser(await readUserById(tx, input.userId)), revokedSessions };
  });
}
