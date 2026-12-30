import type { NotificationRecord } from './types';
import { notificationSummary } from './review';

/**
 * Notification privacy and recovery preferences (P4-04).
 *
 * In a private deployment notifications can surface on a locked phone. Privacy mode (on by
 * default) keeps the lock screen / banner generic — no shot number, version or frame — and the
 * inbox reveals the symbolic summary only inside the unlocked app. The preference itself is
 * non-secret and stored beside the instance URL; it never contains review text.
 */

export const PRIVACY_KEY = 'acme.studio.mobile.privacy.v1';

export interface PreferenceStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/** Missing or unrecognised preference values default to privacy on. */
export function parsePrivacyMode(raw: string | null): boolean {
  if (raw === 'off') return false;
  return true;
}

export function encodePrivacyMode(enabled: boolean): string {
  return enabled ? 'on' : 'off';
}

export async function loadPrivacyMode(store: PreferenceStore): Promise<boolean> {
  try {
    return parsePrivacyMode(await store.getItem(PRIVACY_KEY));
  } catch {
    return true;
  }
}

export async function savePrivacyMode(store: PreferenceStore, enabled: boolean): Promise<void> {
  try {
    await store.setItem(PRIVACY_KEY, encodePrivacyMode(enabled));
  } catch {
    // Preference persistence is best-effort; the in-memory setting still applies.
  }
}

export interface NotificationPresentation {
  title: string;
  body: string;
}

/** Generic text shown when privacy mode hides details on the lock screen / banner. */
export const PRIVATE_NOTIFICATION_TITLE = 'Acme AI Studio';
export const PRIVATE_NOTIFICATION_BODY = '有新的审片动态，打开应用查看';

/**
 * Text for a local notification. With privacy on the body is generic; with privacy off it is
 * the same symbolic summary as the inbox (ids, versions, frames — never annotation text or a
 * rejection reason).
 */
export function notificationPresentation(
  record: Pick<NotificationRecord, 'kind' | 'payload'>,
  privacyMode: boolean,
): NotificationPresentation {
  if (privacyMode) {
    return { title: PRIVATE_NOTIFICATION_TITLE, body: PRIVATE_NOTIFICATION_BODY };
  }
  return { title: 'Acme AI Studio', body: notificationSummary(record) };
}
