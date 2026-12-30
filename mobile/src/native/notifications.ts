import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import type { NotificationRecord } from '../lib/types';
import { notificationTapTarget } from '../lib/notifications';
import { notificationPresentation } from '../lib/privacy';

/**
 * Local notification bridge for the phone (P4-03).
 *
 * The instance stays private: there is no third-party push relay, so the phone shows a local
 * notification for unread inbox items when the app refreshes in foreground/background. Tapping
 * a notification carries our notification id, which the app maps to the same single-shot
 * screen a deep link opens. Notification text is the symbolic one-line summary (ids, versions,
 * frames) — never an annotation body or a rejection reason, and nothing here logs payloads.
 */

const CHANNEL_ID = 'review';

/**
 * Privacy mode (P4-04): on by default. While on, a notification's visible text is generic and
 * the Android channel's lock-screen visibility is SECRET, so a locked phone never reveals shot
 * numbers, versions or frames; details stay inside the unlocked app's inbox.
 */
let privacyMode = true;

export function setNotificationPrivacy(enabled: boolean): void {
  privacyMode = enabled;
  configureChannel();
}

function configureChannel(): void {
  if (Platform.OS !== 'android') return;
  void Notifications.setNotificationChannelAsync(CHANNEL_ID, {
    name: '审片通知',
    importance: Notifications.AndroidImportance.DEFAULT,
    sound: null,
    lockscreenVisibility: privacyMode
      ? Notifications.AndroidNotificationVisibility.SECRET
      : Notifications.AndroidNotificationVisibility.PUBLIC,
  }).catch(() => undefined);
}

export function configureNotifications(): void {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });
  configureChannel();
}

export async function ensureNotificationPermission(): Promise<boolean> {
  try {
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return true;
    const asked = await Notifications.requestPermissionsAsync();
    return asked.granted;
  } catch {
    return false;
  }
}

/**
 * Presents one local notification for an unread inbox item. Text follows the privacy preference:
 * generic while privacy mode is on, symbolic summary otherwise (never annotation body or
 * rejection reason in either case). The Android channel carries lock-screen visibility.
 */
export async function presentNotification(record: NotificationRecord): Promise<void> {
  try {
    const text = notificationPresentation(record, privacyMode);
    await Notifications.scheduleNotificationAsync({
      content: {
        title: text.title,
        body: text.body,
        data: { notificationId: record.id },
      },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL_ID } : null,
    });
  } catch {
    // A missing permission or unsupported simulator must not break the inbox screen.
  }
}

/** Subscribes to notification taps; returns an unsubscribe function. */
export function onNotificationTap(handler: (notificationId: string | null) => void): () => void {
  const sub = Notifications.addNotificationResponseReceivedListener((response) => {
    const data: unknown = response.notification.request.content.data;
    const id = typeof data === 'object' && data !== null ? (data as { notificationId?: unknown }).notificationId : undefined;
    handler(typeof id === 'string' && id.length > 0 ? id : null);
  });
  return () => sub.remove();
}

/**
 * Reads the last notification tap that launched the app (cold start). The caller maps the id
 * through the inbox it already fetched; when the inbox is not loaded yet it can fall back to
 * the notification's own data.target if present.
 */
export async function consumeInitialNotificationId(): Promise<string | null> {
  try {
    const last = await Notifications.getLastNotificationResponseAsync();
    if (last === null) return null;
    const data: unknown = last.notification.request.content.data;
    const id = typeof data === 'object' && data !== null ? (data as { notificationId?: unknown }).notificationId : undefined;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export { notificationTapTarget };
