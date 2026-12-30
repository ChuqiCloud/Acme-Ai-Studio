import type { NotificationRecord } from './types';
import { deepLinkForNotification, type DeepLinkTarget } from './deepLink';

/**
 * Notification inbox rules for the phone (P4-03). The server keeps notifications symbolic
 * (ids, versions, frames; never annotation text or a rejection reason), and the phone shows the
 * same one-line summaries as the web inbox, newest first, with an unread counter.
 */

export function unreadCount(notifications: NotificationRecord[]): number {
  let count = 0;
  for (const n of notifications) if (n.readAt === null) count += 1;
  return count;
}

/** Merges a freshly fetched page with a locally marked-read set (optimistic UI). */
export function applyLocalReads(notifications: NotificationRecord[], locallyRead: ReadonlySet<string>, nowIso: string): NotificationRecord[] {
  return notifications.map((n) => (n.readAt === null && locallyRead.has(n.id) ? { ...n, readAt: nowIso } : n));
}

/** Deep link target for tapping a notification row; null when the payload has no shot. */
export function notificationTapTarget(notification: NotificationRecord): DeepLinkTarget | null {
  return deepLinkForNotification({ projectId: notification.projectId, payload: notification.payload });
}

/** Expo notification response -> our notification id, when the response carries one in data. */
export function notificationIdFromResponseData(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const id = (data as { notificationId?: unknown }).notificationId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
