import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ApiClient } from '../lib/api';
import { describeApiError } from '../lib/errors';
import { applyLocalReads, notificationTapTarget, unreadCount } from '../lib/notifications';
import { notificationKindLabel, notificationKindTone, notificationSummary } from '../lib/review';
import type { DeepLinkTarget } from '../lib/deepLink';
import type { NotificationRecord } from '../lib/types';
import { theme, toneColor } from './theme';

export interface NotificationsScreenProps {
  api: ApiClient;
  onOpenTarget(target: DeepLinkTarget): void;
  onBack(): void;
}

/** Symbolic review inbox (P4-03): tapping a row opens the shot it points at. */
export function NotificationsScreen(props: NotificationsScreenProps) {
  const { api } = props;
  const [items, setItems] = useState<NotificationRecord[]>([]);
  const [locallyRead, setLocallyRead] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const page = await api.notifications({ limit: 50 });
      setItems(page.notifications);
    } catch (cause) {
      setError(describeApiError(cause));
    }
  }, [api]);

  useEffect(() => {
    void load().finally(() => setLoading(false));
  }, [load]);

  async function openRow(n: NotificationRecord): Promise<void> {
    setBusy(true);
    try {
      if (n.readAt === null) {
        await api.markNotificationRead(n.id);
        setLocallyRead((prev) => new Set(prev).add(n.id));
      }
      const target = notificationTapTarget(n);
      if (target !== null) props.onOpenTarget(target);
      else setError('这条通知没有可跳转的镜头。');
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function markAll(): Promise<void> {
    setBusy(true);
    try {
      await api.markAllNotificationsRead();
      await load();
      setLocallyRead(new Set());
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  const view = applyLocalReads(items, locallyRead, new Date().toISOString());
  const unread = unreadCount(view);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={theme.color.accent} />
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load().finally(() => setRefreshing(false)); }} tintColor={theme.color.accent} />}
    >
      <View style={styles.headerRow}>
        <Pressable style={styles.backBtn} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回">
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
        <Text style={styles.title}>通知</Text>
        <Text style={styles.unread}>{unread} 条未读</Text>
      </View>
      {unread > 0 ? (
        <Pressable style={styles.markAll} onPress={() => void markAll()} disabled={busy} accessibilityRole="button" accessibilityLabel="全部标为已读">
          <Text style={styles.markAllText}>全部标为已读</Text>
        </Pressable>
      ) : null}
      {error === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{error}</Text>}
      {view.length === 0 ? <Text style={styles.muted}>还没有通知。被指派审核、有新批注、结论或版本变动时会出现在这里。</Text> : null}
      {view.map((n) => (
        <Pressable
          key={n.id}
          style={[styles.card, n.readAt === null ? styles.cardUnread : null]}
          onPress={() => void openRow(n)}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={notificationKindLabel(n.kind) + '：' + notificationSummary(n)}
        >
          <View style={styles.row}>
            <Text style={[styles.kind, { color: toneColor(notificationKindTone(n.kind)) }]}>{notificationKindLabel(n.kind)}</Text>
            {n.readAt === null ? <Text style={styles.dot}>●</Text> : null}
          </View>
          <Text style={styles.summary}>{notificationSummary(n)}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.color.bg },
  content: { padding: theme.space.lg, paddingBottom: theme.space.xl * 2 },
  center: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center' },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, marginBottom: theme.space.md },
  backBtn: { minHeight: theme.touch.minHeight, minWidth: theme.touch.minWidth, justifyContent: 'center' },
  backText: { color: theme.color.accent, fontSize: theme.font.md },
  title: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '700', flex: 1 },
  unread: { color: theme.color.textMuted, fontSize: theme.font.sm },
  markAll: { alignSelf: 'flex-start', borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, justifyContent: 'center', marginBottom: theme.space.md },
  markAllText: { color: theme.color.text, fontSize: theme.font.sm },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.sm, padding: theme.space.md, marginBottom: theme.space.sm, borderWidth: 1, borderColor: theme.color.border, minHeight: theme.touch.minHeight },
  cardUnread: { borderColor: theme.color.accent },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  kind: { fontSize: theme.font.sm, fontWeight: '700' },
  dot: { color: theme.color.accent, fontSize: 10 },
  summary: { color: theme.color.text, fontSize: theme.font.md, marginTop: theme.space.xs },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginBottom: theme.space.md },
});
