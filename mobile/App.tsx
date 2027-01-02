import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as Linking from 'expo-linking';
import * as SecureStore from 'expo-secure-store';
import { createApiClient, type ApiClient } from './src/lib/api';
import { parseDeepLink, type DeepLinkTarget } from './src/lib/deepLink';
import { createSessionStore, type StoredSession } from './src/lib/sessionStore';
import { loadPrivacyMode, savePrivacyMode } from './src/lib/privacy';
import { APP_VERSION, evaluateUpdatePolicy, parseHealthLive, type UpdateAssessment } from './src/lib/appUpdate';
import type { Project } from './src/lib/types';
import { secureKeyValueStore } from './src/native/keyValue';
import { createSecureByokKeyStore, createLocalStudioEngine, type LocalStudioEngine } from './src/lib/localStudio';
import { createDeviceLocalFs } from './src/native/localStudioFs';
import { clearPendingApprovals } from './src/native/approvalStore';
import { clearReviewSnapshots } from './src/native/snapshotStore';
import { configureNotifications, consumeInitialNotificationId, ensureNotificationPermission, onNotificationTap, setNotificationPrivacy } from './src/native/notifications';
import { attachDraftQueueForUser, detachDraftQueue, draftQueue } from './src/state/drafts';
import { SessionContext } from './src/state/session';
import { createP2PClient, createTunnelFetch, ensureP2PRuntime } from './src/lib/mobileRuntime';
import type { P2PTunnelClient, P2PTransportMode } from './src/lib/p2p/P2PTunnelClient';
import { NotificationsScreen } from './src/ui/NotificationsScreen';
import { PairingScreen } from './src/ui/PairingScreen';
import { ProjectListScreen, ShotListScreen } from './src/ui/ProjectScreens';
import { ProjectSyncScreen } from './src/ui/ProjectSyncScreen';
import { ShotReviewScreen } from './src/ui/ShotReviewScreen';
import { UploadScreen } from './src/ui/UploadScreen';
import { MultiShotReviewScreen } from './src/ui/MultiShotReviewScreen';
import { AssetsTab, BottomTabBar, CreateTab, HomeScreen, MeTab } from './src/ui/BottomTabScreens';
import { tabForScreen, type BottomTabKey } from './src/lib/bottomTabs';
import { LocalStudioHomeScreen, ModeSelectScreen } from './src/ui/LocalStudioScreens';
import { MobileUpdateCard } from './src/ui/MobileUpdateCard';
import { checkMobileOnlineUpdate } from './src/lib/mobileUpdateService';
import { RemoteCreateScreen } from './src/ui/RemoteStudioScreen';
import { theme } from './src/ui/theme';
import { AppLogo } from './src/ui/AppLogo';

type Screen =
  | { name: 'home' }
  | { name: 'projects' }
  | { name: 'remote-create' }
  | { name: 'create' }
  | { name: 'assets' }
  | { name: 'me' }
  | { name: 'shots'; project: Project }
  | { name: 'shot'; projectId: string; shotId: string; candidateId: string | null }
  | { name: 'multi-review'; project: Project }
  | { name: 'upload'; project: Project }
  | { name: 'sync'; project: Project }
  | { name: 'notifications'; project: Project | null };

type Stacks = Record<BottomTabKey, Screen[]>;
const DEFAULT_TAB: BottomTabKey = 'home';
const ROOT_SCREENS: Stacks = {
  home: [{ name: 'home' }],
  projects: [{ name: 'projects' }],
  create: [{ name: 'create' }],
  assets: [{ name: 'assets' }],
  me: [{ name: 'me' }],
};
function rootStacks(): Stacks {
  return { home: [{ name: 'home' }], projects: [{ name: 'projects' }], create: [{ name: 'create' }], assets: [{ name: 'assets' }], me: [{ name: 'me' }] };
}

type AppMode = 'mode-select' | 'remote' | 'local';

const APP_MODE_KEY = 'acme.studio.mobile.appMode.v1';

// Ensure CSPRNG + WebRTC globals are ready before any local or P2P engine is constructed.
ensureP2PRuntime();

function deviceName(): string {
  const os = Platform.OS === 'ios' ? 'iPhone' : Platform.OS === 'android' ? 'Android 手机' : '设备';
  return 'Acme 手机（' + os + '）';
}

export default function App() {
  const store = useMemo(() => createSessionStore(secureKeyValueStore), []);
  const localEngine: LocalStudioEngine = useMemo(
    () => createLocalStudioEngine({ fs: createDeviceLocalFs(), keys: createSecureByokKeyStore(secureKeyValueStore) }),
    [],
  );

  const [booting, setBooting] = useState(true);
  const [appMode, setAppMode] = useState<AppMode>('mode-select');
  const [session, setSession] = useState<StoredSession | null>(null);
  const [api, setApi] = useState<ApiClient | null>(null);
  const [pairLinkCode, setPairLinkCode] = useState<string | null>(null);
  const [pairLinkSecret, setPairLinkSecret] = useState<string | null>(null);
  const [pairLinkUrl, setPairLinkUrl] = useState<string | null>(null);
  const [lastInstanceUrl, setLastInstanceUrl] = useState('');
  const [pendingTarget, setPendingTarget] = useState<DeepLinkTarget | null>(null);
  const [tabStacks, setTabStacks] = useState<Stacks>(() => rootStacks());
  const [activeTab, setActiveTab] = useState<BottomTabKey>(DEFAULT_TAB);
  const [privacyMode, setPrivacyMode] = useState(true);
  const [draftCount, setDraftCount] = useState(0);
  const [update, setUpdate] = useState<UpdateAssessment | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [onlineUpdateInfo, setOnlineUpdateInfo] = useState<string | null>(null);
  const [updatePanelOpen, setUpdatePanelOpen] = useState(false);
  const [transportMode, setTransportMode] = useState<P2PTransportMode | 'lan'>('connecting');
  const [transportDetail, setTransportDetail] = useState<string>('正在连接…');
  const [pairSessionCleared, setPairSessionCleared] = useState(false);
  const { width: windowWidth } = useWindowDimensions();
  const compactTopbar = windowWidth < 420;

  const sessionRef = useRef<StoredSession | null>(null);
  sessionRef.current = session;
  const tunnelRef = useRef<P2PTunnelClient | null>(null);
  const tunnelFetchRef = useRef<ReturnType<typeof createTunnelFetch> | null>(null);

  const attachTunnel = useCallback((tunnel: P2PTunnelClient): void => {
    if (tunnelRef.current && tunnelRef.current !== tunnel) {
      tunnelRef.current.close();
    }
    tunnelRef.current = tunnel;
    tunnelFetchRef.current = createTunnelFetch(tunnel);
  }, []);

  const detachTunnel = useCallback((): void => {
    if (tunnelRef.current) { tunnelRef.current.close(); tunnelRef.current = null; }
    tunnelFetchRef.current = null;
  }, []);

  const buildApi = useCallback((active: StoredSession): ApiClient => {
    const useTunnel = Boolean(active.p2pLinkSecret);
    return createApiClient({
      baseUrl: active.instanceUrl,
      token: () => (sessionRef.current?.token === active.token ? active.token : null),
      ...(useTunnel && tunnelFetchRef.current ? { fetchImpl: tunnelFetchRef.current } : {}),
      onUnauthorized: () => {
        if (sessionRef.current?.token !== active.token) return;
        void (async () => {
          await store.clear();
          detachDraftQueue();
          await clearReviewSnapshots();
          await clearPendingApprovals();
          sessionRef.current = null;
          setSession(null);
          setApi(null);
          setTabStacks(rootStacks());
          setActiveTab(DEFAULT_TAB);
        })();
      },
    });
  }, [store]);

  // Connect/reconnect P2P tunnel when session has p2pLinkSecret.
  useEffect(() => {
    if (!session || !session.p2pLinkSecret) {
      setTransportMode(session ? 'lan' : 'connecting');
      if (session) setApi(buildApi(session));
      return;
    }
    if (tunnelRef.current && tunnelRef.current.linkSecret === session.p2pLinkSecret && tunnelFetchRef.current) {
      setApi(buildApi(session));
      return;
    }
    detachTunnel();
    const tunnel = createP2PClient({
      linkSecret: session.p2pLinkSecret,
      onStatus: (mode, detail) => { setTransportMode(mode); setTransportDetail(detail); },
    });
    attachTunnel(tunnel);
    // Rebind API client once tunnel client exists so createApiClient captures tunnelFetch
    sessionRef.current = session;
    setApi(buildApi(session));
    return () => {
      // Keep tunnel alive across re-renders within same secret; close only on unmount/signOut.
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, attachTunnel, buildApi]);

  useEffect(() => () => { detachTunnel(); }, [detachTunnel]);

  const persistAppMode = useCallback((mode: AppMode) => {
    setAppMode(mode);
    void SecureStore.setItemAsync(APP_MODE_KEY, mode).catch(() => undefined);
  }, []);

  const signIn = useCallback(async (next: StoredSession, tunnel: P2PTunnelClient | null): Promise<void> => {
    if (tunnel) attachTunnel(tunnel);
    await store.save(next);
    await store.saveInstanceUrl(next.instanceUrl);
    setPairLinkCode(null);
    setPairLinkSecret(null);
    setPairLinkUrl(null);
    setPairSessionCleared(false);
    sessionRef.current = next;
    setSession(next);
    setApi(buildApi(next));
    setTabStacks(rootStacks());
    setActiveTab(DEFAULT_TAB);
    persistAppMode('remote');
    void attachDraftQueueForUser(next.user.id, next.instanceUrl);
    void ensureNotificationPermission();
  }, [attachTunnel, buildApi, persistAppMode, store]);

  const signOut = useCallback(async (): Promise<void> => {
    const active = sessionRef.current;
    if (active !== null) {
      const client = buildApi(active);
      await client.logout();
    }
    detachTunnel();
    await store.clear();
    detachDraftQueue();
    await clearReviewSnapshots();
    await clearPendingApprovals();
    sessionRef.current = null;
    setSession(null);
    setApi(null);
    setUpdate(null);
    setUpdateDismissed(false);
    setTabStacks(rootStacks());
    setActiveTab(DEFAULT_TAB);
    setPairSessionCleared(true);
  }, [buildApi, detachTunnel, store]);

  const expireSession = useCallback(async (): Promise<void> => {
    detachTunnel();
    await store.clear();
    detachDraftQueue();
    await clearReviewSnapshots();
    await clearPendingApprovals();
    sessionRef.current = null;
    setSession(null);
    setApi(null);
    setTabStacks(rootStacks());
    setActiveTab(DEFAULT_TAB);
  }, [detachTunnel, store]);

  // Boot: restore session and last chosen mode
  useEffect(() => {
    let cancelled = false;
    configureNotifications();
    void (async () => {
      const saved = await store.load(Date.now());
      const rememberedUrl = await store.loadInstanceUrl();
      const privacy = await loadPrivacyMode(secureKeyValueStore);
      const savedModeRaw = await SecureStore.getItemAsync(APP_MODE_KEY).catch(() => null);
      if (cancelled) return;
      setPrivacyMode(privacy);
      setNotificationPrivacy(privacy);
      if (rememberedUrl !== null) setLastInstanceUrl(rememberedUrl);
      if (saved !== null) {
        sessionRef.current = saved;
        setSession(saved);
      }
      if (savedModeRaw === 'local') setAppMode('local');
      else if (savedModeRaw === 'remote') setAppMode('remote');
      else setAppMode('mode-select');
      setBooting(false);
    })();
    return () => { cancelled = true; };
  }, [store]);

  // Sync drafts when online
  useEffect(() => {
    if (api === null || session === null || appMode !== 'remote') return;
    let cancelled = false;
    const run = async (): Promise<void> => {
      await draftQueue.ensureLoaded();
      if (cancelled) return;
      if (!draftQueue.list().some((d) => d.status === 'pending')) return;
      await draftQueue.sync(api);
    };
    void run();
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') void run(); });
    return () => { cancelled = true; sub.remove(); };
  }, [api, session, appMode]);

  // Official signed manifest check (works in both local and remote modes, independent of server policy).
  useEffect(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      if (Platform.OS !== 'android') return;
      try {
        const res = await checkMobileOnlineUpdate();
        if (cancelled) return;
        setOnlineUpdateInfo(res.candidate.updateAvailable ? (res.candidate.releaseTag ?? ('v' + res.candidate.version)) : null);
      } catch {
        // Offline or unreachable update server: stay quiet on banner, manual button still reports status.
      }
    };
    void run();
    const timer = setTimeout(() => { void run(); }, 60000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);

  // Update policy check for remote sessions
  useEffect(() => {
    if (api === null || appMode !== 'remote') { setUpdate(null); return; }
    let cancelled = false;
    const check = async (): Promise<void> => {
      try {
        const health = parseHealthLive(await api.healthLive());
        if (cancelled) return;
        setUpdate(health === null ? null : evaluateUpdatePolicy(APP_VERSION, health.clientPolicy?.mobile));
      } catch { if (!cancelled) setUpdate(null); }
    };
    void check();
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') void check(); });
    return () => { cancelled = true; sub.remove(); };
  }, [api, appMode]);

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
      setPairLinkCode(target.code);
      setPairLinkSecret(target.linkSecret ?? null);
      setPairLinkUrl(target.url ?? null);
      setPairSessionCleared(false);
      setAppMode('remote');
      return;
    }
    if (sessionRef.current === null) { setPendingTarget(target); return; }
    setAppMode('remote');
    if (target.kind === 'notifications') {
      const notificationsTab = tabForScreen('notifications');
      setTabStacks((prev) => ({
        ...prev,
        [notificationsTab]: [{ name: notificationsTab }, { name: 'notifications', project: null }],
      }));
      setActiveTab(notificationsTab);
      return;
    }
    const shotTab = tabForScreen('shot');
    setTabStacks((prev) => ({
      ...prev,
      [shotTab]: [{ name: shotTab }, { name: 'shot', projectId: target.projectId, shotId: target.shotId, candidateId: target.candidateId }],
    }));
    setActiveTab(shotTab);
  }, []);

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

  useEffect(() => {
    if (appMode !== 'remote' || !session || !api) return;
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
            applyTarget({ kind: 'shot', projectId: found.projectId, shotId, candidateId: candidate });
          }
        } catch { /* ignore */ }
      })();
    });
    void consumeInitialNotificationId();
    return off;
  }, [api, applyTarget, session, appMode]);

  useEffect(() => {
    const off = draftQueue.subscribe((drafts) => setDraftCount(drafts.filter((d) => d.status !== 'failed').length));
    return off;
  }, []);

  useEffect(() => {
    if (session === null || api === null || pendingTarget === null) return;
    const target = pendingTarget;
    setPendingTarget(null);
    applyTarget(target);
  }, [api, applyTarget, pendingTarget, session]);

  const backIn = useCallback((tab: BottomTabKey): void => {
    setTabStacks((prev) => {
      const cur = prev[tab];
      if (cur.length <= 1) return prev;
      return { ...prev, [tab]: cur.slice(0, -1) };
    });
  }, []);
  const selectTab = useCallback((tab: BottomTabKey): void => {
    if (tab === activeTab) {
      setTabStacks((prev) => ({ ...prev, [tab]: ROOT_SCREENS[tab].map((s) => ({ ...s })) }));
      return;
    }
    setActiveTab(tab);
  }, [activeTab]);
  const visibleStack = tabStacks[activeTab];
  const activeScreen = visibleStack[visibleStack.length - 1] ?? ROOT_SCREENS[activeTab][0]!;
  const screenTab: BottomTabKey = activeTab;
  const showBottomBar = appMode === 'remote' && session !== null && api !== null && !pairSessionCleared && !(update !== null && update.state === 'required');
  const pushIn = useCallback((tab: BottomTabKey, screen: Screen): void => {
    setTabStacks((prev) => ({ ...prev, [tab]: [...prev[tab], screen] }));
    setActiveTab(tab);
  }, []);

  function openProjectInProjects(project: Project, next: Screen): void {
    setTabStacks((prev) => ({ ...prev, projects: [{ name: 'projects' }, { name: 'shots', project }, next] }));
    setActiveTab('projects');
  }
  function openProjectShots(project: Project): void {
    setTabStacks((prev) => ({ ...prev, projects: [{ name: 'projects' }, { name: 'shots', project }] }));
    setActiveTab('projects');
  }

  const contextValue = useMemo(() => ({
    session, api, signIn: (s: StoredSession) => signIn(s, null), signOut, expireSession,
  }), [api, expireSession, session, signIn, signOut]);

  const statusBar = <StatusBar style="light" />;

  if (booting) {
    return (
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <SafeAreaView style={styles.boot} edges={['top', 'left', 'right', 'bottom']}>
          {statusBar}
          <AppLogo size={76} radius={20} />
          <Text style={styles.bootTitle}>Acme AI Studio</Text>
          <ActivityIndicator color={theme.color.accent} style={{ marginTop: theme.space.lg }} />
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  const transportLabel =
    appMode === 'local' ? '本地独立模式'
    : transportMode === 'webrtc-p2p' ? 'P2P 直连'
    : transportMode === 'relay-encrypted' ? '加密中继'
    : transportMode === 'lan' ? 'HTTP 直连'
    : '连接中';

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
    <SessionContext.Provider value={contextValue}>
      <SafeAreaView style={styles.safe} edges={['top', 'left', 'right', 'bottom']}>
        {statusBar}
        {updatePanelOpen ? (
          <MobileUpdateCard compact onClose={() => setUpdatePanelOpen(false)} />
        ) : null}
        {appMode === 'mode-select' ? (
          <ModeSelectScreen
            pairedUserName={session?.user.displayName ?? null}
            onRemoteControl={() => persistAppMode('remote')}
            onLocalStandalone={() => persistAppMode('local')}
          />
        ) : (
          <View style={styles.fill}>
            <View style={[styles.topbar, compactTopbar && styles.topbarCompact]}>
              <Pressable onPress={() => persistAppMode('mode-select')} accessibilityRole="button" accessibilityLabel="切换运行模式" style={styles.brandPress}>
                <AppLogo size={compactTopbar ? 24 : 28} radius={7} />
                <Text style={[styles.brand, compactTopbar && styles.brandCompact]} numberOfLines={1}>
                  {appMode === 'local' ? '本地创作' : '遥控电脑'}
                </Text>
              </Pressable>
              {session && appMode === 'remote' ? (
                <Text style={[
                  styles.transportChip,
                  transportMode === 'webrtc-p2p' ? styles.transportP2P : transportMode === 'relay-encrypted' ? styles.transportRelay : null,
                ]} numberOfLines={1}>{transportLabel}</Text>
              ) : null}
              {draftCount > 0 && appMode === 'remote' ? <Text style={{ color: '#f0c97a', fontSize: 12 }}>草稿 {draftCount}</Text> : null}
              {Platform.OS === 'android' ? (
                <Pressable
                  style={styles.modeSwitchBtn}
                  onPress={() => setUpdatePanelOpen((v) => !v)}
                  accessibilityRole="button"
                  accessibilityLabel={onlineUpdateInfo ? '发现新版本，点击查看更新' : '检查应用更新'}
                >
                  <View>
                    <Text style={onlineUpdateInfo ? styles.updateBtnTextActive : styles.privacyText}>更新</Text>
                    {onlineUpdateInfo ? <View style={styles.dotBadge} /> : null}
                  </View>
                </Pressable>
              ) : null}
              <Pressable style={styles.modeSwitchBtn} onPress={() => persistAppMode('mode-select')} accessibilityRole="button">
                <Text style={styles.privacyText}>模式</Text>
              </Pressable>
            </View>

            {appMode === 'local' ? (
              <LocalStudioHomeScreen engine={localEngine} />
            ) : session === null || api === null || pairSessionCleared ? (
              <PairingScreen
                initialInstanceUrl={lastInstanceUrl}
                initialCode={pairLinkCode}
                initialLinkSecret={pairLinkSecret}
                initialUrl={pairLinkUrl}
                platform={Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'other'}
                deviceName={deviceName()}
                onPaired={signIn}
                onChooseLocalStandalone={() => persistAppMode('local')}
              />
            ) : update !== null && update.state === 'required' ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
                <Text style={{ color: theme.color.text, fontSize: 20, fontWeight: '700' }}>需要升级客户端</Text>
                <Text style={{ color: theme.color.textMuted, textAlign: 'center' }}>当前版本 {update.currentVersion} 低于最低支持版本 {update.minVersion ?? ''}，请升级后继续使用。</Text>
                {update.downloadUrl ? <Pressable style={styles.subLinkAccent} onPress={() => void Linking.openURL(update.downloadUrl!)}><Text style={styles.subLinkAccentText}>前往下载</Text></Pressable> : null}
              </View>
            ) : (
              <View style={styles.fill}>
                {update !== null && update.state === 'optional' && !updateDismissed ? (
                  <View style={styles.updateBanner} accessibilityLabel="客户端更新">
                    <Text style={styles.updateBannerText} numberOfLines={2}>有新版本 {update.latestVersion ?? ''}（当前 {update.currentVersion}）</Text>
                    <View style={styles.updateBannerActions}>
                      {update.downloadUrl === null ? null : (
                        <Pressable style={styles.updateLink} onPress={() => { if (update.downloadUrl !== null) void Linking.openURL(update.downloadUrl); }} accessibilityRole="button">
                          <Text style={styles.signOutText}>下载</Text>
                        </Pressable>
                      )}
                      <Pressable style={styles.updateLink} onPress={() => setUpdateDismissed(true)} accessibilityRole="button">
                        <Text style={styles.privacyText}>知道了</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}

                <View style={styles.fill}>
                  {activeScreen.name === 'home' ? (
                    <HomeScreen
                      api={api}
                      displayName={session.user.displayName || session.user.username}
                      transportLabel={transportLabel}
                      transportDetail={transportDetail}
                      draftCount={draftCount}
                      onOpenProjectsTab={() => setActiveTab('projects')}
                      onOpenProject={(project) => openProjectShots(project)}
                      onOpenMultiReview={(project) => openProjectInProjects(project, { name: 'multi-review', project })}
                      onOpenUpload={(project) => pushIn('create', { name: 'upload', project })}
                      onOpenNotifications={() => pushIn('me', { name: 'notifications', project: null })}
                      onOpenRemoteCreate={() => pushIn('create', { name: 'remote-create' })}
                      onSwitchMode={(mode) => persistAppMode(mode)}
                    />
                  ) : null}
                  {activeScreen.name === 'projects' ? (
                    <ProjectListScreen api={api} onOpenProject={(project) => openProjectShots(project)} />
                  ) : null}
                  {activeScreen.name === 'create' ? (
                    <CreateTab
                      api={api}
                      onOpenRemoteCreate={() => pushIn('create', { name: 'remote-create' })}
                      onSwitchMode={(mode) => persistAppMode(mode)}
                      onOpenMultiReview={(project) => pushIn('create', { name: 'multi-review', project })}
                      onOpenUpload={(project) => pushIn('create', { name: 'upload', project })}
                      onOpenNotifications={(project) => pushIn('create', { name: 'notifications', project })}
                    />
                  ) : null}
                  {activeScreen.name === 'assets' ? (
                    <AssetsTab api={api} />
                  ) : null}
                  {activeScreen.name === 'me' ? (
                    <MeTab
                      api={api}
                      user={session.user}
                      instanceUrl={session.instanceUrl}
                      transportLabel={transportLabel}
                      transportDetail={transportDetail}
                      draftCount={draftCount}
                      privacyMode={privacyMode}
                      onTogglePrivacy={togglePrivacy}
                      onSwitchMode={(mode) => persistAppMode(mode)}
                      onOpenNotifications={() => pushIn('me', { name: 'notifications', project: null })}
                      onOpenSync={(project) => pushIn('me', { name: 'sync', project })}
                      onSignOut={() => { void signOut(); }}
                    />
                  ) : null}
                  {activeScreen.name === 'remote-create' ? (
                    <RemoteCreateScreen
                      baseUrl={session.instanceUrl}
                      token={session.token}
                      {...(tunnelFetchRef.current ? { fetchImpl: tunnelFetchRef.current } : {})}
                      onBack={() => backIn(activeTab)}
                    />
                  ) : null}
                  {activeScreen.name === 'shots' ? (
                    <ShotListScreen
                      api={api}
                      project={activeScreen.project}
                      onBack={() => backIn(activeTab)}
                      onOpenShot={(shotId) => pushIn(activeTab, { name: 'shot', projectId: activeScreen.project.id, shotId, candidateId: null })}
                      onOpenUpload={() => pushIn(activeTab, { name: 'upload', project: activeScreen.project })}
                      onOpenNotifications={() => pushIn(activeTab, { name: 'notifications', project: activeScreen.project })}
                      onOpenSync={() => pushIn(activeTab, { name: 'sync', project: activeScreen.project })}
                      onOpenMultiReview={() => pushIn(activeTab, { name: 'multi-review', project: activeScreen.project })}
                    />
                  ) : null}
                  {activeScreen.name === 'multi-review' ? (
                    <MultiShotReviewScreen
                      api={api}
                      project={activeScreen.project}
                      userId={session.user.id}
                      instanceUrl={session.instanceUrl}
                      onBack={() => backIn(activeTab)}
                    />
                  ) : null}
                  {activeScreen.name === 'sync' ? (
                    <ProjectSyncScreen
                      api={api}
                      project={activeScreen.project}
                      userId={session.user.id}
                      instanceUrl={session.instanceUrl}
                      onBack={() => backIn(activeTab)}
                      onOpenShot={(shotId) => pushIn(activeTab, { name: 'shot', projectId: activeScreen.project.id, shotId, candidateId: null })}
                    />
                  ) : null}
                  {activeScreen.name === 'shot' ? (
                    <ShotReviewScreen
                      api={api}
                      projectId={activeScreen.projectId}
                      shotId={activeScreen.shotId}
                      initialCandidateId={activeScreen.candidateId}
                      onBack={() => backIn(activeTab)}
                    />
                  ) : null}
                  {activeScreen.name === 'upload' ? (
                    <UploadScreen
                      api={api}
                      projectId={activeScreen.project.id}
                      onBack={() => backIn(activeTab)}
                      onDone={() => backIn(activeTab)}
                      {...(session.p2pLinkSecret ? { partSizeOverride: 256 * 1024 } : {})}
                    />
                  ) : null}
                  {activeScreen.name === 'notifications' ? (
                    <NotificationsScreen api={api} onBack={() => backIn(activeTab)} onOpenTarget={(target) => applyTarget(target)} />
                  ) : null}
                </View>
                {showBottomBar ? (
                  <BottomTabBar activeTab={screenTab} onPressTab={selectTab} />
                ) : null}
              </View>
            )}
          </View>
        )}
      </SafeAreaView>
    </SessionContext.Provider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: theme.color.bg },
  boot: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center' },
  bootTitle: { color: theme.color.text, fontSize: theme.font.xl, fontWeight: '800', marginTop: theme.space.md, letterSpacing: 0.3 },
  fill: { flex: 1 },
  topbar: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, paddingHorizontal: theme.space.lg, paddingTop: theme.space.sm, paddingBottom: theme.space.sm, borderBottomWidth: 1, borderBottomColor: theme.color.border, minHeight: 56 },
  topbarCompact: { paddingHorizontal: theme.space.sm, gap: theme.space.xs },
  brandPress: { minHeight: 40, flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, justifyContent: 'flex-start' },
  brand: { color: theme.color.text, fontWeight: '700', fontSize: theme.font.lg },
  brandCompact: { fontSize: theme.font.md },
  transportChip: { color: theme.color.textMuted, fontSize: 11, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 10, backgroundColor: theme.color.surfaceRaised, overflow: 'hidden', maxWidth: 120 },
  transportP2P: { color: theme.color.ok, backgroundColor: '#163828' },
  transportRelay: { color: '#f0c97a', backgroundColor: '#332814' },
  modeSwitchBtn: { minHeight: 40, paddingHorizontal: theme.space.xs, justifyContent: 'center' },
  privacyText: { color: theme.color.textMuted, fontSize: theme.font.sm },
  signOutText: { color: theme.color.accent, fontSize: theme.font.sm },
  subLinkAccent: { backgroundColor: theme.color.accent, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 5 },
  subLinkAccentText: { color: theme.color.bg, fontSize: theme.font.sm, fontWeight: '700' },
  updateBanner: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, paddingHorizontal: theme.space.lg, paddingVertical: theme.space.sm, backgroundColor: '#241d12', borderBottomWidth: 1, borderBottomColor: '#5a4420' },
  updateBannerText: { flex: 1, color: '#f0c97a', fontSize: theme.font.sm },
  updateBannerActions: { flexDirection: 'row', alignItems: 'center', gap: theme.space.xs },
  updateLink: { minHeight: 40, paddingHorizontal: theme.space.sm, justifyContent: 'center' },
  updateBtnTextActive: { color: '#f0c97a', fontSize: theme.font.sm, fontWeight: '700' },
  dotBadge: { position: 'absolute', top: -2, right: -6, width: 7, height: 7, borderRadius: 4, backgroundColor: '#ff6b6b' },
});
