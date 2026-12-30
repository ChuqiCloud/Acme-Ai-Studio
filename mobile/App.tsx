import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from 'react-native';
import * as Linking from 'expo-linking';
import { createApiClient, type ApiClient } from './src/lib/api';
import { parseDeepLink, type DeepLinkTarget } from './src/lib/deepLink';
import { createSessionStore, type StoredSession } from './src/lib/sessionStore';
import { loadPrivacyMode, savePrivacyMode } from './src/lib/privacy';
import type { Project } from './src/lib/types';
import { secureKeyValueStore } from './src/native/keyValue';
import { configureNotifications, consumeInitialNotificationId, ensureNotificationPermission, onNotificationTap, presentNotification, setNotificationPrivacy } from './src/native/notifications';
import { attachDraftQueueForUser, detachDraftQueue, draftQueue } from './src/state/drafts';
import { SessionContext } from './src/state/session';
import { NotificationsScreen } from './src/ui/NotificationsScreen';
import { PairingScreen } from './src/ui/PairingScreen';
import { ProjectListScreen, ShotListScreen } from './src/ui/ProjectScreens';
import { ShotReviewScreen } from './src/ui/ShotReviewScreen';
import { UploadScreen } from './src/ui/UploadScreen';
import { theme } from './src/ui/theme';

type Screen =
  | { name: 'projects' }
  | { name: 'shots'; project: Project }
  | { name: 'shot'; projectId: string; shotId: string; candidateId: string | null }
  | { name: 'upload'; project: Project }
  | { name: 'notifications'; project: Project | null };

function deviceName(): string {
  const os = Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android 手机' : '设备';
  return 'Acme 手机（' + os + '）';
}

/**
 * Acme AI Studio phone app (P4-03): pairing sign-in, single-shot review with annotations and
 * decisions, camera/gallery upload with resume, notification inbox and deep links. The bearer
 * token lives only in the platform secure store; the API client is rebuilt when it changes.
 */
export default function App() {
  const store = useMemo(() => createSessionStore(secureKeyValueStore), []);
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState<StoredSession | null>(null);
  const [api, setApi] = useState<ApiClient | null>(null);
  const [pairLinkCode, setPairLinkCode] = useState<string | null>(null);
  const [lastInstanceUrl, setLastInstanceUrl] = useState('');
  const [pendingTarget, setPendingTarget] = useState<DeepLinkTarget | null>(null);
  const [stack, setStack] = useState<Screen[]>([{ name: 'projects' }]);
  const [privacyMode, setPrivacyMode] = useState(true);
  const [draftCount, setDraftCount] = useState(0);
  const sessionRef = useRef<StoredSession | null>(null);
  sessionRef.current = session;

  const buildApi = useCallback((active: StoredSession): ApiClient => createApiClient({
    baseUrl: active.instanceUrl,
    token: () => sessionRef.current?.token ?? null,
    onUnauthorized: () => {
      void (async () => {
        await store.clear();
        setSession(null);
        setApi(null);
      })();
    },
  }), [store]);

  const signIn = useCallback(async (next: StoredSession): Promise<void> => {
    await store.save(next);
    await store.saveInstanceUrl(next.instanceUrl);
    sessionRef.current = next;
    setSession(next);
    setApi(buildApi(next));
    setStack([{ name: 'projects' }]);
    // Offline drafts are per user: bind the queue to this user's file before any screen loads.
    void attachDraftQueueForUser(next.user.id);
    void ensureNotificationPermission();
  }, [buildApi, store]);

  const signOut = useCallback(async (): Promise<void> => {
    const active = sessionRef.current;
    if (active !== null) {
      const client = buildApi(active);
      await client.logout();
    }
    await store.clear();
    detachDraftQueue();
    sessionRef.current = null;
    setSession(null);
    setApi(null);
    setStack([{ name: 'projects' }]);
  }, [buildApi, store]);

  const expireSession = useCallback(async (): Promise<void> => {
    await store.clear();
    detachDraftQueue();
    sessionRef.current = null;
    setSession(null);
    setApi(null);
  }, [store]);

  // Boot: restore a non-expired session from the secure store; otherwise show pairing.
  useEffect(() => {
    let cancelled = false;
    configureNotifications();
    void (async () => {
      const saved = await store.load(Date.now());
      const rememberedUrl = await store.loadInstanceUrl();
      const privacy = await loadPrivacyMode(secureKeyValueStore);
      if (cancelled) return;
      setPrivacyMode(privacy);
      setNotificationPrivacy(privacy);
      if (rememberedUrl !== null) setLastInstanceUrl(rememberedUrl);
      if (saved !== null) {
        sessionRef.current = saved;
        setSession(saved);
        setApi(buildApi(saved));
        void attachDraftQueueForUser(saved.user.id);
      }
      setBooting(false);
    })();
    return () => { cancelled = true; };
  }, [buildApi, store]);

  // P4-04: keep a pending-draft counter in the topbar and sync pending drafts on resume.
  useEffect(() => {
    const off = draftQueue.subscribe((drafts) => setDraftCount(drafts.filter((d) => d.status !== 'failed').length));
    return off;
  }, []);

  useEffect(() => {
    if (api === null || session === null) return;
    let cancelled = false;
    const run = async (): Promise<void> => {
      await draftQueue.ensureLoaded();
      if (cancelled) return;
      const hasPending = draftQueue.list().some((d) => d.status === 'pending');
      if (!hasPending) return;
      const summary = await draftQueue.sync(api);
      if (cancelled) return;
      if (summary.accepted > 0 || summary.replayed > 0) {
        // Screens reload their own state when focused; the counters update through the queue subscription.
      }
    };
    void run();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') void run();
    });
    return () => { cancelled = true; sub.remove(); };
  }, [api, session]);

  const togglePrivacy = useCallback((): void => {
    setPrivacyMode((prev) => {
      const next = !prev;
      setNotificationPrivacy(next);
      void savePrivacyMode(secureKeyValueStore, next);
      return next;
    });
  }, []);

  const applyTarget = useCallback((target: DeepLinkTarget): void => {
    if (target.kind === 'pair') {
      if (sessionRef.current === null) setPairLinkCode(target.code);
      return;
    }
    if (sessionRef.current === null) {
      setPendingTarget(target);
      return;
    }
    if (target.kind === 'notifications') {
      setStack((prev) => [...prev, { name: 'notifications', project: null }]);
      return;
    }
    setStack([{ name: 'projects' }, { name: 'shot', projectId: target.projectId, shotId: target.shotId, candidateId: target.candidateId }]);
  }, []);

  // Deep links: initial URL plus runtime URL events.
  useEffect(() => {
    let cancelled = false;
    void Linking.getInitialURL().then((url) => {
      if (cancelled || url === null) return;
      const target = parseDeepLink(url);
      if (target !== null) applyTarget(target);
    });
    const sub = Linking.addEventListener('url', (event) => {
      const target = parseDeepLink(event.url);
      if (target !== null) applyTarget(target);
    });
    return () => { cancelled = true; sub.remove(); };
  }, [applyTarget]);

  // Notification taps (warm and cold start).
  useEffect(() => {
    const off = onNotificationTap((notificationId) => {
      void (async () => {
        if (notificationId === null || api === null) return;
        try {
          const page = await api.notifications({ limit: 50 });
          const found = page.notifications.find((n) => n.id === notificationId);
          if (found === undefined) return;
          if (found.readAt === null) await api.markNotificationRead(found.id);
          const candidate = typeof found.payload.candidateId === 'string' ? found.payload.candidateId : null;
          const shotId = typeof found.payload.shotId === 'string' ? found.payload.shotId : null;
          if (found.projectId !== null && shotId !== null) {
            applyTarget({ kind: 'shot', projectId: found.projectId, shotId, candidateId: found.payload.candidateId === undefined || candidate === null ? null : candidate });
          }
        } catch {
          // A stale notification tap simply does nothing.
        }
      })();
    });
    void consumeInitialNotificationId();
    return off;
  }, [api, applyTarget]);

  // When signed in, consume a deep link target that arrived before pairing finished.
  useEffect(() => {
    if (session === null || api === null || pendingTarget === null) return;
    const target = pendingTarget;
    setPendingTarget(null);
    applyTarget(target);
  }, [api, applyTarget, pendingTarget, session]);

  // Foreground refresh surfaces new unread notifications as local notifications.
  useEffect(() => {
    if (api === null) return;
    let cancelled = false;
    const tick = async (): Promise<void> => {
      try {
        const page = await api.notifications({ unreadOnly: true, limit: 5 });
        if (cancelled) return;
        for (const n of page.notifications.slice(0, 3)) await presentNotification(n);
      } catch {
        // Inbox polling is best-effort; screens surface real errors themselves.
      }
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [api]);

  const current = stack[stack.length - 1] ?? { name: 'projects' as const };
  const push = useCallback((screen: Screen) => setStack((prev) => [...prev, screen]), []);
  const back = useCallback(() => setStack((prev) => (prev.length <= 1 ? prev : prev.slice(0, -1))), []);

  const contextValue = useMemo(() => ({
    session, api, signIn, signOut, expireSession,
  }), [api, expireSession, session, signIn, signOut]);

  if (booting) {
    return (
      <SafeAreaView style={styles.boot}>
        <StatusBar barStyle="light-content" />
        <ActivityIndicator color={theme.color.accent} />
      </SafeAreaView>
    );
  }

  return (
    <SessionContext.Provider value={contextValue}>
      <SafeAreaView style={styles.safe}>
        <StatusBar barStyle="light-content" />
        {session === null || api === null ? (
          <PairingScreen
            initialInstanceUrl={lastInstanceUrl}
            initialCode={pairLinkCode}
            platform={Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'other'}
            deviceName={deviceName()}
            onPaired={signIn}
          />
        ) : (
          <View style={styles.fill}>
            <View style={styles.topbar}>
              <Text style={styles.brand} numberOfLines={1}>Acme AI Studio</Text>
              {draftCount > 0 ? (
                <Text style={styles.draftBadge} accessibilityLabel={'离线草稿 ' + draftCount + ' 条'}>草稿 {draftCount}</Text>
              ) : null}
              <Pressable style={styles.privacyBtn} onPress={togglePrivacy} accessibilityRole="button" accessibilityLabel={privacyMode ? '隐私通知已开启，点击关闭' : '隐私通知已关闭，点击开启'}>
                <Text style={styles.privacyText}>{privacyMode ? '隐私开' : '隐私关'}</Text>
              </Pressable>
              <Text style={styles.who} numberOfLines={1}>{session.user.displayName}</Text>
              <Pressable style={styles.signOut} onPress={() => void signOut()} accessibilityRole="button" accessibilityLabel="退出登录">
                <Text style={styles.signOutText}>退出</Text>
              </Pressable>
            </View>
            <View style={styles.fill}>
              {current.name === 'projects' ? (
                <ProjectListScreen api={api} onOpenProject={(project) => push({ name: 'shots', project })} />
              ) : null}
              {current.name === 'shots' ? (
                <ShotListScreen
                  api={api}
                  project={current.project}
                  onBack={back}
                  onOpenShot={(shotId) => push({ name: 'shot', projectId: current.project.id, shotId, candidateId: null })}
                  onOpenUpload={() => push({ name: 'upload', project: current.project })}
                  onOpenNotifications={() => push({ name: 'notifications', project: current.project })}
                />
              ) : null}
              {current.name === 'shot' ? (
                <ShotReviewScreen
                  api={api}
                  projectId={current.projectId}
                  shotId={current.shotId}
                  initialCandidateId={current.candidateId}
                  onBack={back}
                />
              ) : null}
              {current.name === 'upload' ? (
                <UploadScreen
                  api={api}
                  projectId={current.project.id}
                  onBack={back}
                  onDone={() => back()}
                />
              ) : null}
              {current.name === 'notifications' ? (
                <NotificationsScreen
                  api={api}
                  onBack={back}
                  onOpenTarget={(target) => applyTarget(target)}
                />
              ) : null}
            </View>
          </View>
        )}
      </SafeAreaView>
    </SessionContext.Provider>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: theme.color.bg },
  boot: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center' },
  fill: { flex: 1 },
  topbar: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm, borderBottomWidth: 1, borderBottomColor: theme.color.border, minHeight: 52 },
  brand: { color: theme.color.text, fontWeight: '700', fontSize: theme.font.md, flex: 1 },
  who: { color: theme.color.textMuted, fontSize: theme.font.sm, maxWidth: 90 },
  draftBadge: { color: '#f0c97a', fontSize: theme.font.sm },
  privacyBtn: { minHeight: 40, paddingHorizontal: theme.space.xs, justifyContent: 'center' },
  privacyText: { color: theme.color.textMuted, fontSize: theme.font.sm },
  signOut: { minHeight: 40, paddingHorizontal: theme.space.sm, justifyContent: 'center' },
  signOutText: { color: theme.color.accent, fontSize: theme.font.sm },
});
