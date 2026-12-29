import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';

/**
 * P3-10 in-app notifications. A notification row is append-only: it carries only IDs and numbers
 * (never annotation text, decision reasons or prompts), so listing notifications never leaks
 * project content into a sidebar or a lock screen. Reading a notification appends a row to
 * notification_read; reading is idempotent.
 */

export const NOTIFICATION_KINDS = ['review.assigned', 'review.annotated', 'review.decided', 'review.version_changed'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationRecord {
  id: string;
  projectId: string | null;
  recipientUserId: string;
  kind: NotificationKind;
  payload: Record<string, unknown>;
  actorUserId: string | null;
  createdAt: string;
  readAt: string | null;
}

interface NotificationRow {
  id: string;
  project_id: string | null;
  recipient_user_id: string;
  kind: string;
  payload: unknown;
  actor_user_id: string | null;
  created_at: string | Date;
  read_at: string | Date | null;
}

function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function parsePayload(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function mapNotification(row: NotificationRow): NotificationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    recipientUserId: row.recipient_user_id,
    kind: row.kind as NotificationKind,
    payload: parsePayload(row.payload),
    actorUserId: row.actor_user_id,
    createdAt: iso(row.created_at) ?? '',
    readAt: iso(row.read_at),
  };
}

export interface InsertNotificationInput {
  projectId: string | null;
  recipientUserId: string;
  kind: NotificationKind;
  payload?: Record<string, unknown>;
  actorUserId?: string | null;
  now?: Date;
}

/** Appends one notification inside the caller's transaction. Never overwrites or dedupes. */
export async function insertNotification(tx: DbExecutor, input: InsertNotificationInput): Promise<string> {
  if (!NOTIFICATION_KINDS.includes(input.kind)) throw new DomainError('VALIDATION_FAILED', 'unknown notification kind');
  if (typeof input.recipientUserId !== 'string' || input.recipientUserId.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'notification recipient is required');
  }
  const id = randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  await tx.query(
    'INSERT INTO notification (id, project_id, recipient_user_id, kind, payload, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, input.projectId, input.recipientUserId, input.kind, JSON.stringify(input.payload ?? {}), input.actorUserId ?? null, nowIso],
  );
  return id;
}

/** Inserts one notification per recipient, skipping the actor so nobody is notified of their own action. */
export async function insertNotifications(
  tx: DbExecutor,
  input: { projectId: string | null; recipientUserIds: string[]; kind: NotificationKind; payload?: Record<string, unknown>; actorUserId?: string | null; now?: Date },
): Promise<string[]> {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const recipient of input.recipientUserIds) {
    if (recipient === input.actorUserId || seen.has(recipient)) continue;
    seen.add(recipient);
    ids.push(await insertNotification(tx, {
      projectId: input.projectId, recipientUserId: recipient, kind: input.kind,
      ...(input.payload === undefined ? {} : { payload: input.payload }),
      ...(input.actorUserId === undefined ? {} : { actorUserId: input.actorUserId }),
      ...(input.now === undefined ? {} : { now: input.now }),
    }));
  }
  return ids;
}

/**
 * Called after the adoption pointer of a shot moves. The latest
 * review assignment (if any) is told the version changed with IDs and version numbers only so the
 * reviewer knows to re-compare instead of trusting an old decision.
 */
export async function notifyReviewAssignmentVersionChange(
  tx: DbExecutor,
  input: {
    projectId: string;
    shotId: string;
    shotNo: number;
    candidateId: string;
    candidateVersion: number;
    previousCandidateId: string | null;
    adoptionId: string;
    actorUserId: string | null;
    now?: Date;
  },
): Promise<string | null> {
  const assigned = await tx.query<{ assignee_user_id: string }>(
    'SELECT assignee_user_id FROM review_assignment WHERE shot_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1',
    [input.shotId, input.projectId],
  );
  const assignee = assigned.rows[0]?.assignee_user_id;
  if (assignee === undefined || assignee === input.actorUserId) return null;
  return insertNotification(tx, {
    projectId: input.projectId,
    recipientUserId: assignee,
    kind: 'review.version_changed',
    payload: {
      shotId: input.shotId, shotNo: input.shotNo, candidateId: input.candidateId,
      candidateVersion: input.candidateVersion, previousCandidateId: input.previousCandidateId,
      adoptionId: input.adoptionId,
    },
    actorUserId: input.actorUserId,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/** Lists the caller's own notifications, newest first, optionally only unread ones. */
export async function listNotifications(
  db: DbExecutor,
  actor: Actor,
  input: { unreadOnly?: boolean; limit?: number } = {},
): Promise<{ notifications: NotificationRecord[]; unread: number }> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  }
  const rows = await db.query<NotificationRow>(
    'SELECT n.id, n.project_id, n.recipient_user_id, n.kind, n.payload, n.actor_user_id, n.created_at, r.read_at ' +
      'FROM notification n LEFT JOIN notification_read r ON r.notification_id = n.id ' +
      'WHERE n.recipient_user_id = ?' + (input.unreadOnly === true ? ' AND r.read_at IS NULL' : '') + ' ' +
      'ORDER BY n.created_at DESC, n.id DESC LIMIT ?',
    [actor.userId, limit],
  );
  const unreadRow = await db.query<{ n: number | string }>(
    'SELECT COUNT(*) AS n FROM notification n LEFT JOIN notification_read r ON r.notification_id = n.id ' +
      'WHERE n.recipient_user_id = ? AND r.read_at IS NULL',
    [actor.userId],
  );
  return { notifications: rows.rows.map(mapNotification), unread: Number(unreadRow.rows[0]?.n ?? 0) };
}

/** Marks one of the caller's notifications read. Not-yours and unknown ids are both 404. */
export async function markNotificationRead(
  db: Database,
  actor: Actor,
  notificationId: string,
  now: Date = new Date(),
): Promise<{ notification: NotificationRecord; alreadyRead: boolean }> {
  return db.transaction(async (tx) => {
    const found = await tx.query<NotificationRow>(
      'SELECT n.id, n.project_id, n.recipient_user_id, n.kind, n.payload, n.actor_user_id, n.created_at, r.read_at ' +
        'FROM notification n LEFT JOIN notification_read r ON r.notification_id = n.id ' +
        'WHERE n.id = ? AND n.recipient_user_id = ?',
      [notificationId, actor.userId],
    );
    const row = found.rows[0];
    if (row === undefined) throw new DomainError('NOT_FOUND', 'notification not found', { code: 'NOTIFICATION_NOT_FOUND', notificationId });
    if (row.read_at !== null && row.read_at !== undefined) return { notification: mapNotification(row), alreadyRead: true };
    await tx.query('INSERT INTO notification_read (notification_id, user_id, read_at) VALUES (?, ?, ?)', [notificationId, actor.userId, now.toISOString()]);
    return {
      notification: mapNotification({ ...row, read_at: now.toISOString() }),
      alreadyRead: false,
    };
  });
}

/** Marks every unread notification of the caller read; returns how many were newly marked. */
export async function markAllNotificationsRead(
  db: Database,
  actor: Actor,
  now: Date = new Date(),
): Promise<{ marked: number; unread: number }> {
  return db.transaction(async (tx) => {
    const pending = await tx.query<{ id: string }>(
      'SELECT n.id FROM notification n LEFT JOIN notification_read r ON r.notification_id = n.id ' +
        'WHERE n.recipient_user_id = ? AND r.read_at IS NULL',
      [actor.userId],
    );
    for (const row of pending.rows) {
      await tx.query('INSERT INTO notification_read (notification_id, user_id, read_at) VALUES (?, ?, ?)', [row.id, actor.userId, now.toISOString()]);
    }
    return { marked: pending.rows.length, unread: 0 };
  });
}
