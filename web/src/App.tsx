import { Component, useEffect, useMemo, useState, type ErrorInfo, type ReactNode, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, currentToken, setToken, setUnauthorizedHandler } from './lib/api';
import { useStudio } from './state/store';
import { Login } from './components/Login';
import { ChatPanel, WorkspaceDirBar } from './components/ChatPanel';
import { PlanCard } from './components/PlanCard';
import { QuoteCard } from './components/QuoteCard';
import { BatchPanel } from './components/BatchPanel';
import { ProjectHome } from './components/ProjectHome';
import { ImportWizard } from './components/ImportWizard';
import { ActivityFeed } from './components/ActivityFeed';
import { ScriptWorkbench } from './components/ScriptWorkbench';
import { AssetLibrary } from './components/AssetLibrary';
import { ContinuityPanel } from './components/ContinuityPanel';
import { ProjectBriefPanel } from './components/ProjectBriefPanel';
import { BookLibraryPanel } from './components/BookLibraryPanel';
import { CapabilityCatalog } from './components/CapabilityCatalog';
import { OperationsPanel } from './components/OperationsPanel';
import { ProWorkspace } from './components/ProWorkspace';
import { CutWorkspace } from './components/CutWorkspace';
import { NleTimelinePanel } from './components/studio17/NleTimelinePanel';
import { ModelComparePanel } from './components/studio17/ModelComparePanel';
import { SkillStudioPanel } from './components/studio17/SkillStudioPanel';
import { ImageStudioPanel } from './components/studio17/ImageStudioPanel';
import { StoryboardPanel } from './components/studio17/StoryboardPanel';
import { ScriptVersionsPanel } from './components/studio17/ScriptVersionsPanel';
import './components/studio17/nle-compare.css';
import './components/studio17/skill-studio.css';
import './components/studio17/studio-pages.css';
import { GlobalDirectorAssistant } from './components/GlobalDirectorAssistant';
import { QuickAgentPalette } from './components/QuickAgentPalette';
import { SelectionActionBar } from './components/SelectionActionBar';
import { TaskStatusBar } from './components/TaskStatusBar';
import { useWorkspaceFocusSync } from './lib/useWorkspaceFocusSync';
import { DesktopPanel } from './components/DesktopPanel';
import { PairingDialog } from './components/PairingDialog';
import { cacheClear, desktopAvailable } from './lib/desktop';
import { bootDesktopConnection } from './lib/desktopConnection';
import { createDesktopDeps, DesktopConnectionCard } from './components/DesktopConnectionCard';
import { WEB_APP_VERSION, evaluateUpdatePolicy, parseHealthLive, type UpdateAssessment } from './lib/appVersion';
import { money } from './lib/format';
import { onTablistKeyDown } from './lib/tablist';
import { mediaCache } from './lib/mediaCache';
import type { Conversation, PlanningEnvelope, Project } from './lib/types';
import { DesktopOnlineUpdateButton } from './components/UpdateNotifier';
import wordmarkLight from './assets/wordmark-light.svg';
import wordmarkDark from './assets/wordmark-dark.svg';

/**
 * Normal-mode studio shell: project → conversation → chat, with the plan/quote card beside it.
 *
 * Everything on screen is server state; the only client choice that matters is the current
 * project and conversation, which are kept in the store so a remount does not lose the context.
 */

interface WsErrorBoundaryState { error: Error | null; resetKey: string }
class WorkspaceErrorBoundary extends Component<{ resetKey: string; onBackToChat: () => void; children: ReactNode }, WsErrorBoundaryState> {
  override state: WsErrorBoundaryState = { error: null, resetKey: this.props.resetKey };
  static getDerivedStateFromError(error: Error): Partial<WsErrorBoundaryState> { return { error }; }
  override componentDidUpdate(prev: { resetKey: string }): void {
    if (prev.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null, resetKey: this.props.resetKey });
    }
  }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[workspace-boundary]', error, info.componentStack);
  }
  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div style={{ padding: 32, maxWidth: 640, margin: '40px auto', background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 14 }}>
          <h3 style={{ marginTop: 0 }}>当前面板加载遇到问题</h3>
          <p className="muted" style={{ fontSize: 13, lineHeight: 1.6 }}>其他页面不受影响。你可以返回「对话」继续操作，或重新载入当前面板。</p>
          <pre style={{ fontSize: 12, padding: 10, background: 'var(--field)', borderRadius: 8, overflowX: 'auto' }}>{String(this.state.error.message || this.state.error)}</pre>
          <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
            <button type="button" className="solid" onClick={() => { this.setState({ error: null }); this.props.onBackToChat(); }}>返回对话</button>
            <button type="button" className="flat" onClick={() => this.setState({ error: null })}>重试加载本页</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App(): JSX.Element {
  const queryClient = useQueryClient();
  const session = useStudio((state) => state.session);
  const setSession = useStudio((state) => state.setSession);
  const notice = useStudio((state) => state.notice);
  const setNotice = useStudio((state) => state.setNotice);
  const projectId = useStudio((state) => state.activeProjectId);
  const conversationId = useStudio((state) => state.activeConversationId);
  const setProject = useStudio((state) => state.setProject);
  const setConversation = useStudio((state) => state.setConversation);
  const view = useStudio((state) => state.view);
  const setView = useStudio((state) => state.setView);
  const panel = useStudio((state) => state.panel);
  const setPanel = useStudio((state) => state.setPanel);
  const [panelContext, setPanelContext] = useState<{ shotId?: string | null; workflow?: 'text_to_image' | 'image_to_image' | 'multi_reference' | 'inpaint' | 'outpaint' | 'background_replace' | 'style_transfer' | 'character_consistency' | 'upscale' | 'batch'; prompt?: string; compareKind?: 'image' | 'video' }>({});
  const openAssistantDraft = (prompt: string): void => {
    setAssistantOpen(true);
    // GDA mounts ChatPanel with dockId="global-assistant"; deliver once its ChatPanel has subscribed.
    window.setTimeout(() => {
      useStudio.getState().requestChatPrompt(prompt, false, undefined, 'global-assistant');
    }, 220);
  };
  const wizardTemplate = useStudio((state) => state.wizardTemplate);
  const mode = useStudio((s) => s.mode);
  const setMode = useStudio((s) => s.setMode);
  const assistantOpen = useStudio((s) => s.assistantOpen);
  const setAssistantOpen = useStudio((s) => s.setAssistantOpen);
  const assistantWidth = useStudio((s) => s.assistantWidth);
  const projectSwitcherOpen = useStudio((s) => s.projectSwitcherOpen);
  const setProjectSwitcherOpen = useStudio((s) => s.setProjectSwitcherOpen);
  useWorkspaceFocusSync();
  const [bootError, setBootError] = useState<string | null>(null);
  const [pairingOpen, setPairingOpen] = useState<boolean>(false);
  // The Tauri shell exposes __TAURI_INTERNALS__ before React mounts; a normal browser stays false
  // and never sees the desktop panel tab.
  const [desktop] = useState<boolean>(() => desktopAvailable());
  const [update, setUpdate] = useState<UpdateAssessment | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState<boolean>(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try { return window.localStorage.getItem('acme.ui.theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { window.localStorage.setItem('acme.ui.theme', theme); } catch { /* ignore */ }
  }, [theme]);
  const toggleTheme = (): void => setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  useEffect(() => {
    const applyOffset = (): void => {
      const narrow = window.innerWidth <= 980;
      const effective = assistantOpen && !narrow ? assistantWidth + 'px' : '0px';
      document.documentElement.style.setProperty('--gda-w', effective);
      document.documentElement.style.setProperty('--gda-drawer-open', assistantOpen ? '1' : '0');
    };
    applyOffset();
    window.addEventListener('resize', applyOffset);
    return () => {
      window.removeEventListener('resize', applyOffset);
      document.documentElement.style.removeProperty('--gda-w');
    };
  }, [assistantOpen, assistantWidth]);

  // Sidebar / context-panel collapse state persisted locally (DeepSeek-style focus mode).
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try { return window.localStorage.getItem('acme.ui.railCollapsed') === '1'; } catch { return false; }
  });
  const [sideCollapsed, setSideCollapsed] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('acme.ui.sideCollapsed');
      if (saved === '1') return true;
      if (saved === '0') return false;
      return window.innerWidth <= 980;
    } catch { return window.innerWidth <= 980; }
  });
  const [moreOpen, setMoreOpen] = useState<boolean>(false);
  useEffect(() => {
    try { window.localStorage.setItem('acme.ui.railCollapsed', railCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [railCollapsed]);
  useEffect(() => {
    try { window.localStorage.setItem('acme.ui.sideCollapsed', sideCollapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [sideCollapsed]);
  useEffect(() => {
    if (!moreOpen) return undefined;
    const onDown = (ev: MouseEvent): void => {
      const target = ev.target as HTMLElement | null;
      if (!target || !target.closest('.topbar-more')) setMoreOpen(false);
    };
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') setMoreOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  // P4-05 credential revocation: a 401 on a request that used the current token means the session
  // was revoked server-side. Drop local state so the shell lands on the login form, clear cached
  // media, and wipe the desktop disk cache; stale 401s from an earlier token are ignored.
  useEffect(() => {
    setUnauthorizedHandler((tokenUsed) => {
      if (currentToken() !== tokenUsed) return;
      setToken(null);
      mediaCache.clear();
      queryClient.clear();
      setSession(null);
      setUpdate(null);
      setUpdateDismissed(false);
      if (desktop) void cacheClear().catch(() => undefined);
    });
    return () => { setUnauthorizedHandler(null); };
  }, [desktop, queryClient, setSession]);

  // Desktop shell: boot straight into the embedded local server by default (no server address
  // prompt, no login form on a fresh install). Only an explicitly chosen external server waits
  // for external login — and even then never inherits the local token.
  const [instanceReady, setInstanceReady] = useState<boolean>(() => !desktop);
  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    void bootDesktopConnection(createDesktopDeps(queryClient))
      .then((result) => {
        if (!alive) return;
        if (result.session) setSession(result.session);
        else if (result.error) setBootError('内置服务端启动失败：' + result.error);
        setInstanceReady(true);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setBootError(err instanceof Error ? err.message : String(err));
        setInstanceReady(true);
      });
    return () => { alive = false; };
  }, [desktop, queryClient, setSession]);

  // P4-05 update policy: GET /health/live advertises the server version and the per-channel
  // policy. A client below minVersion must upgrade; below latestVersion gets a dismissible notice.
  useEffect(() => {
    if (!instanceReady) return;
    let alive = true;
    api.healthLive()
      .then((raw) => {
        if (!alive) return;
        const health = parseHealthLive(raw);
        setUpdate(health === null ? null : evaluateUpdatePolicy(WEB_APP_VERSION, health.clientPolicy?.desktop));
      })
      .catch(() => {
        if (alive) setUpdate(null);
      });
    return () => { alive = false; };
  }, [instanceReady, session?.token]);

  // A stored bearer token is revalidated before the app trusts it: a revoked session must land on
  // the login form rather than a shell that fails every request.
  useEffect(() => {
    if (!instanceReady) return;
    if (desktop && session !== null) return;
    const token = currentToken();
    if (token === null) return;
    let alive = true;
    api.me()
      .then((envelope) => {
        if (!alive) return;
        const current = useStudio.getState().session;
        if (current && current.token === token && current.user.id === envelope.user.id && current.session.id === envelope.session.id && current.expiresAt === envelope.session.expiresAt) return;
        setSession({ token, csrfToken: '', expiresAt: envelope.session.expiresAt, user: envelope.user, session: { id: envelope.session.id } });
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setToken(null);
        if (error instanceof ApiError && error.status === 401) {
          mediaCache.clear();
          queryClient.clear();
        } else if (error instanceof ApiError) {
          setBootError(error.message);
        }
      });
    return () => {
      alive = false;
    };
    // Depend on the primitive token rather than the session object identity: setSession creates a new
    // object, so depending on `session` here would retrigger this fetch in an infinite render loop.
  }, [instanceReady, desktop, session?.token, queryClient, setSession]);

  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects, enabled: session !== null });

  const project: Project | undefined = useMemo(() => {
    const list = projects.data?.projects ?? [];
    if (projectId !== null) return list.find((item) => item.id === projectId) ?? list[0];
    return list[0];
  }, [projects.data, projectId]);

  useEffect(() => {
    if (project !== undefined && project.id !== projectId) setProject(project.id);
  }, [project, projectId, setProject]);

  const conversations = useQuery({
    queryKey: ['conversations', project?.id],
    queryFn: async () => api.conversations(project!.id),
    enabled: project !== undefined,
  });

  const conversation: Conversation | undefined = useMemo(() => {
    const list = conversations.data?.conversations ?? [];
    if (conversationId !== null) return list.find((item) => item.id === conversationId);
    return list[0];
  }, [conversations.data, conversationId]);

  // Never clobber an explicitly selected conversationId (e.g. the freshly created QC repair
  // conversation not yet present in the cached list); only pick a default when none is chosen.
  useEffect(() => {
    if (conversationId === null && conversations.data !== undefined) {
      const list = conversations.data.conversations ?? [];
      if (list[0]) setConversation(list[0].id);
    }
  }, [conversations.data, conversationId, setConversation]);

  const planning = useQuery({
    queryKey: ['planning', conversation?.id],
    queryFn: async () => api.planning(conversation!.id),
    enabled: conversation !== undefined,
  });

  const plans = useQuery({
    queryKey: ['plans', conversation?.id],
    queryFn: async () => api.plans(conversation!.id),
    enabled: conversation !== undefined,
  });

  const shots = useQuery({
    queryKey: ['shots', project?.id],
    queryFn: async () => api.shots(project!.id),
    enabled: project !== undefined,
  });

  const skills = useQuery({
    queryKey: ['skills', project?.id],
    queryFn: async () => api.skills(project!.id),
    enabled: project !== undefined,
  });

  const budget = useQuery({
    queryKey: ['budget', project?.id],
    queryFn: async () => api.budget(project!.id),
    enabled: project !== undefined,
  });

  const scope = useQuery({
    queryKey: ['scope', conversation?.id],
    queryFn: async () => api.shotScope(conversation!.id),
    enabled: conversation !== undefined,
  });

  // Reset workbench scroll position when switching studio panels so each page opens at its header.
  useEffect(() => {
    for (const sel of ['.studio-with-chat-main', '.proworkspace', '.cutworkspace']) {
      document.querySelectorAll<HTMLElement>(sel).forEach((el) => { el.scrollTop = 0; });
    }
  }, [panel, projectId]);

  async function signOut(): Promise<void> {
    await api.logout().catch(() => undefined);
    mediaCache.clear();
    setSession(null);
    queryClient.clear();
    setUpdate(null);
    setUpdateDismissed(false);
    if (desktop) await cacheClear().catch(() => undefined);
  }

  const updateBanner = update === null || update.state === 'ok' || (update.state === 'optional' && updateDismissed) ? null : (
    <div
      className={update.state === 'required' ? 'updatebanner required' : 'updatebanner'}
      role={update.state === 'required' ? 'alert' : 'status'}
      aria-label="客户端更新"
    >
      <div className="updatecopy">
        <b>{update.state === 'required' ? '需要升级客户端' : '有新版本可用'}</b>
        <span>
          {update.state === 'required'
            ? '当前版本 ' + update.currentVersion + ' 低于最低支持版本 ' + (update.minVersion ?? '') + '，请升级后继续使用。'
            : '当前版本 ' + update.currentVersion + '，最新版本 ' + (update.latestVersion ?? '') + '。'}
        </span>
      </div>
      <div className="updateactions">
        {update.downloadUrl === null ? null : (
          <a className="updatebtn" href={update.downloadUrl} target="_blank" rel="noreferrer">前往下载</a>
        )}
        {update.state === 'optional' ? (
          <button type="button" className="link" onClick={() => setUpdateDismissed(true)}>知道了</button>
        ) : null}
      </div>
    </div>
  );

  if (session === null) {
    return (
      <>
        {bootError === null ? null : <p className="error boot" role="alert">{bootError}</p>}
        <Login />
        {desktop ? (
          <div className="auth" style={{ paddingTop: 0 }}>
            <div className="authcard" style={{ width: '100%', maxWidth: 460 }}>
              <DesktopConnectionCard compact />
            </div>
          </div>
        ) : null}
        {updateBanner}
      </>
    );
  }

  const planningData: PlanningEnvelope | undefined = planning.data;
  const hasProjects = (projects.data?.projects ?? []).length > 0;
  const isAdmin = session.user.instanceRole === 'admin';
  const showHome = view === 'home' || (view === null && projects.data !== undefined && !hasProjects);

  if (showHome) {
    return (
      <>
      <div className="shell homeshell">
        <header className="topbar">
          <div className="brand"><img src={theme === "dark" ? wordmarkDark : wordmarkLight} alt="Acme AI Studio" style={{ height: 24, width: "auto", display: "block" }} /></div>
          <span className="mode">项目首页</span>
          <span className="spacer" />
          <span className="who" title={session.user.displayName}>{session.user.displayName}</span>
          <DesktopOnlineUpdateButton />
          <button className="flat topbar-theme" type="button" onClick={toggleTheme} title="切换深色/浅色外观">{theme === 'dark' ? '☀ 浅色' : '☾ 深色'}</button>
          {isAdmin ? (
            <button className="flat" type="button" onClick={() => { setPanel('catalog'); setView('studio'); }}>模型配置</button>
          ) : null}
          {desktop ? (
            <button className="flat" type="button" onClick={() => { setPanel('desktop'); setView('studio'); }}>连接与桌面</button>
          ) : null}
          {hasProjects ? (
            <button className="flat" type="button" onClick={() => setView('studio')}>返回工作台</button>
          ) : null}
          <button className="flat" type="button" onClick={() => setPairingOpen(true)}>手机配对</button>
          <button className="flat" type="button" onClick={() => void signOut()}>退出</button>
        </header>
        <main className="homemain">
          {notice === null ? null : (
            <p className="notice" role="status">
              {notice}
              <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
            </p>
          )}
          {wizardTemplate === null ? null : <ImportWizard templateId={wizardTemplate} />}
          {pairingOpen ? <PairingDialog onClose={() => setPairingOpen(false)} /> : null}
          {desktop && panel === 'desktop' ? <DesktopPanel projectId={project?.id} /> : null}
          {desktop && panel === 'desktop' ? (
            <p><button type="button" className="flat" onClick={() => { setPanel('chat'); setView('home'); }}>返回项目首页</button></p>
          ) : null}
          {!(desktop && panel === 'desktop') ? <ProjectHome /> : null}
        </main>
      </div>
      {updateBanner}
      </>
    );
  }

  const panelTab = (id: typeof panel, label: string): JSX.Element => (
    <button
      type="button"
      role="tab"
      aria-selected={panel === id}
      tabIndex={panel === id ? 0 : -1}
      className={panel === id ? 'on' : ''}
      onClick={() => setPanel(id)}
    >
      {label}
    </button>
  );

  return (
    <>
    <div className={'shell' + (railCollapsed ? ' rail-collapsed' : '') + (panel === 'chat' && sideCollapsed ? ' side-collapsed' : '') + (assistantOpen ? ' gda-open' : '')} data-panel={panel} data-mode={mode}>
      <header className="topbar">
        <div className="brand"><img src={theme === "dark" ? wordmarkDark : wordmarkLight} alt="Acme AI Studio" style={{ height: 24, width: "auto", display: "block" }} /></div>
        {project !== undefined ? (
          <button type="button" className="flat topbar-proj-btn" data-testid="topbar-project-btn" title="切换项目" onClick={() => setProjectSwitcherOpen(true)}>
            {project.name} ▾
          </button>
        ) : null}
        <div className="modeseg" role="group" aria-label="创作模式" data-testid="mode-seg">
          <button type="button" className={mode === 'normal' ? 'on' : ''} aria-pressed={mode === 'normal'} data-testid="mode-normal-btn" title="普通模式：AI 主导创作，只保留必要参数" onClick={() => setMode('normal')}>普通</button>
          <button type="button" className={mode === 'pro' ? 'on' : ''} aria-pressed={mode === 'pro'} data-testid="mode-pro-btn" title="专业模式：完整影视工作区与参数控制" onClick={() => setMode('pro')}>专业</button>
        </div>
        {project !== undefined || isAdmin ? (
          <div className="topbar-nav">
            {railCollapsed ? (
              <button
                type="button"
                className="flat topbar-rail-expand"
                data-testid="expand-rail-btn"
                title="展开左侧项目与对话栏"
                aria-label="展开左侧项目与对话栏"
                onClick={() => setRailCollapsed(false)}
              >
                <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M8 4v12M11 8l2 2-2 2" /></svg>
              </button>
            ) : null}
            <span className="modeswitch" role="tablist" aria-label="工作区面板" onKeyDown={onTablistKeyDown}>
              {project === undefined ? null : mode === 'normal' ? (
                <>
                  {panelTab('chat', 'AI 创作')}
                  {panelTab('brief', '定位')}
                  {panelTab('books', '原著')}
                  {panelTab('script', '剧本')}
                  {panelTab('assets', '素材')}
                  {panelTab('pro', '制作')}
                  {panelTab('cut', '剪辑')}
                </>
              ) : (
                <>
                  {panelTab('chat', '对话')}
                  {panelTab('brief', '创作定位')}
                  {panelTab('books', '原著')}
                  {panelTab('script', '编剧')}
                  {panelTab('pro', '视频制作')}
                  {panelTab('cut', '视频编辑')}
                  {panelTab('assets', '资产')}
                </>
              )}
            </span>
            {(() => {
              const moreItems = ([
                { id: 'nle', label: '多轨剪辑', show: project !== undefined, testId: 'more-panel-nle' },
                { id: 'compare', label: '多模型对比', show: project !== undefined, testId: 'more-panel-compare' },
                { id: 'skill-studio', label: 'Skill 市场与编排', show: project !== undefined, testId: 'more-panel-skill-studio' },
                { id: 'image-studio', label: '图片生成工作区', show: project !== undefined, testId: 'more-panel-image-studio' },
                { id: 'storyboard', label: '分镜三视图', show: project !== undefined, testId: 'more-panel-storyboard' },
                { id: 'script-versions', label: '编剧版本对比', show: project !== undefined, testId: 'more-panel-script-versions' },
                { id: 'continuity', label: '连续性管理', show: project !== undefined, testId: 'more-panel-continuity' },
                { id: 'catalog', label: '模型配置', show: isAdmin, testId: 'more-panel-catalog' },
                { id: 'desktop', label: '连接与桌面', show: desktop, testId: 'more-panel-desktop' },
                { id: 'ops', label: '运维基线', show: isAdmin, testId: 'more-panel-ops' },
              ] as Array<{ id: typeof panel; label: string; show: boolean; testId: string }>).filter((m) => m.show);
              if (moreItems.length === 0 && project === undefined) return null;
              const activeMore = moreItems.find((m) => m.id === panel);
              return (
                <div className="topbar-more">
                  <button
                    type="button"
                    className={'flat topbar-more-btn' + (activeMore ? ' is-active' : '')}
                    aria-haspopup="menu"
                    aria-expanded={moreOpen}
                    data-testid="topbar-more-btn"
                    onClick={() => setMoreOpen((v) => !v)}
                  >
                    {activeMore ? activeMore.label : '更多'} ▾
                  </button>
                  {moreOpen ? (
                    <div className="topbar-more-menu" role="menu">
                      {moreItems.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          role="menuitem"
                          data-testid={m.testId}
                          data-more-id={m.id}
                          className={panel === m.id ? 'on' : ''}
                          onClick={() => { setPanel(m.id); setView('studio'); setMoreOpen(false); }}
                        >
                          {m.label}
                        </button>
                      ))}
                      {project !== undefined ? (
                        <button type="button" role="menuitem" data-testid="more-switch-project" onClick={() => { setProjectSwitcherOpen(true); setMoreOpen(false); }}>切换项目…</button>
                      ) : null}
                      {project !== undefined ? (
                        <button type="button" role="menuitem" onClick={() => { setView('home'); setNotice(null); setMoreOpen(false); }}>项目首页</button>
                      ) : null}
                      <button type="button" role="menuitem" onClick={() => { setPairingOpen(true); setMoreOpen(false); }}>手机配对</button>
                    </div>
                  ) : null}
                </div>
              );
            })()}
          </div>
        ) : null}
        <span className="spacer" />
        {project !== undefined ? (
          <>
            <button type="button" className="flat topbar-cmdk-btn" data-testid="topbar-cmdk-btn" title="随时唤起 AI（Ctrl / Cmd + K）" onClick={() => useStudio.getState().setCmdkOpen(true)}>⌘K</button>
            <button
              type="button"
              className={'flat topbar-assistant-btn' + (assistantOpen ? ' on' : '')}
              data-testid="toggle-global-assistant"
              aria-pressed={assistantOpen}
              title={assistantOpen ? '收起右侧导演助手' : '展开右侧全局导演助手（任何页面都在，自动感知当前镜头/选文/章节）'}
              onClick={() => setAssistantOpen(!assistantOpen)}
            >
              ✦ 导演助手
            </button>
          </>
        ) : null}
        {budget.data === undefined ? null : (
          <span className="budgetchip" title={"参考剩余 " + money(budget.data.available) + " / 预算 " + money(budget.data.budgetLimit)}>
            余 <b>{money(budget.data.available)}</b>
          </span>
        )}
        <DesktopOnlineUpdateButton />
        <button className="flat topbar-theme" type="button" onClick={toggleTheme} title="切换深色/浅色外观">{theme === 'dark' ? '☀ 浅色' : '☾ 深色'}</button>
        <span className="who" title={session.user.displayName}>{session.user.displayName}</span>
        <button className="flat" type="button" onClick={() => void signOut()}>退出</button>
      </header>

      <aside className={"rail" + (railCollapsed ? " is-collapsed" : "")} aria-label="项目与对话" aria-hidden={railCollapsed}>
        <button
          type="button"
          className={"rail-model-entry" + (panel === 'catalog' ? " on" : "")}
          onClick={() => { setPanel('catalog'); setView('studio'); }}
        >
          <span className="rme-icon" aria-hidden="true">⚡</span>
          <span className="rme-text"><b>模型与密钥配置</b><small>平台接入 · API Key · 添加模型</small></span>
        </button>
        <div className="railhead">
          <b>项目</b>
          <span className="railhead-ctl">
            <button className="icon" type="button" title="刷新" onClick={() => void projects.refetch()}>↻</button>
            <button className="icon" type="button" data-testid="collapse-rail-btn" title="收起左侧栏" aria-label="收起左侧栏" onClick={() => setRailCollapsed(true)}>
              <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M8 4v12M12.5 8l-2 2 2 2" /></svg>
            </button>
          </span>
        </div>
        <ul className="projectlist">
          {(projects.data?.projects ?? []).map((item) => (
            <li key={item.id}>
              <button
                type="button"
                aria-pressed={item.id === project?.id}
                onClick={() => {
                  setProject(item.id);
                  useStudio.getState().resetQuote();
                }}
              >
                {item.name}
              </button>
            </li>
          ))}
          {projects.data !== undefined && projects.data.projects.length === 0 ? (
            <li className="muted small">你还没有加入任何项目。</li>
          ) : null}
        </ul>
        <div className="railhead">
          <b>对话</b>
          <button
            className="icon"
            type="button"
            title="新建对话"
            disabled={project === undefined}
            onClick={() => {
              if (project === undefined) return;
              void api.createConversation(project.id, { title: '新对话' }).then((created) => {
                setConversation(created.id);
                void queryClient.invalidateQueries({ queryKey: ['conversations', project.id] });
              });
            }}
          >
            +
          </button>
        </div>
        <ul className="convlist">
          {(conversations.data?.conversations ?? []).map((item) => (
            <li key={item.id}>
              <button
                type="button"
                aria-pressed={item.id === conversation?.id}
                onClick={() => {
                  setConversation(item.id);
                  useStudio.getState().resetQuote();
                }}
              >
                {item.title}
                <small>{item.shotScopeMode === 'shots' ? item.shotScopeIds.length + ' 镜' : '全项目'}</small>
              </button>
            </li>
          ))}
          {conversations.data !== undefined && conversations.data.conversations.length === 0 ? (
            <li className="muted small">这个项目还没有对话，点 + 新建一个。</li>
          ) : null}
        </ul>
      </aside>
      <WorkspaceErrorBoundary resetKey={panel + ":" + (project?.id ?? "")} onBackToChat={() => setPanel('chat')}> 
      <main data-testid="studio-main-workspace" className={((panel === 'script' || panel === 'books' || panel === 'assets' || panel === 'continuity' || panel === 'brief' || panel === 'pro' || panel === 'cut' || panel === 'desktop' || panel === 'nle' || panel === 'compare' || panel === 'skill-studio' || panel === 'image-studio' || panel === 'storyboard' || panel === 'script-versions') && project !== undefined ? 'workspace fullscript' : (panel === 'catalog' || panel === 'ops') && isAdmin ? 'workspace fullscript' : ('workspace' + (sideCollapsed && panel === 'chat' ? ' side-is-collapsed' : ''))) + (mode === 'normal' ? ' normal-mode' : ' pro-mode')}>
          {wizardTemplate === null ? null : <ImportWizard templateId={wizardTemplate} />}
          {pairingOpen ? <PairingDialog onClose={() => setPairingOpen(false)} /> : null}
          {panel === 'desktop' && desktop ? (
            <DesktopPanel projectId={project?.id} />
          ) : panel === 'cut' && project !== undefined ? (
            <CutWorkspace projectId={project.id} />
          ) : panel === 'nle' && project !== undefined ? (
            <NleTimelinePanel projectId={project.id} onOpenAssistant={openAssistantDraft} />
          ) : panel === 'compare' && project !== undefined ? (
            <ModelComparePanel projectId={project.id} initialKind={panelContext.compareKind} initialShotId={panelContext.shotId} initialPrompt={panelContext.prompt} />
          ) : panel === 'skill-studio' && project !== undefined ? (
            <SkillStudioPanel projectId={project.id} onOpenAssistant={openAssistantDraft} />
          ) : panel === 'image-studio' && project !== undefined ? (
            <ImageStudioPanel projectId={project.id} initialShotId={panelContext.shotId} initialWorkflow={panelContext.workflow} onOpenAssistant={openAssistantDraft} />
          ) : panel === 'storyboard' && project !== undefined ? (
            <StoryboardPanel projectId={project.id} onOpenImageStudio={(shotId) => { setPanelContext({ shotId, workflow: 'text_to_image' }); setPanel('image-studio'); }} onOpenAssistant={openAssistantDraft} />
          ) : panel === 'script-versions' && project !== undefined ? (
            <ScriptVersionsPanel projectId={project.id} />
          ) : panel === 'pro' && project !== undefined ? (
            <ProWorkspace projectId={project.id} />
          ) : panel === 'catalog' && isAdmin ? (
            <CapabilityCatalog />
          ) : panel === 'ops' && isAdmin ? (
            <OperationsPanel />
          ) : panel === 'script' && project !== undefined ? (
            <ScriptWorkbench projectId={project.id} conversationId={conversation?.id} />
          ) : panel === 'assets' && project !== undefined ? (
            <AssetLibrary projectId={project.id} />
          ) : panel === 'continuity' && project !== undefined ? (
            <ContinuityPanel projectId={project.id} />
          ) : panel === 'brief' && project !== undefined ? (
            <ProjectBriefPanel projectId={project.id} conversationId={conversation?.id} />
          ) : panel === 'books' && project !== undefined ? (
            <BookLibraryPanel projectId={project.id} conversationId={conversation?.id} />
          ) : conversation === undefined ? (
            <div className="empty-project-start" style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'flex-start' }}>
              <p className="empty big" style={{ margin: 0 }}>
                {project ? '项目「' + project.name + '」还没有对话，点击下方按钮开始创作。' : '选择一个项目与对话开始。Agent 会先给出计划，再由你确认一张整批报价。'}
              </p>
              {project ? <WorkspaceDirBar projectId={project.id} /> : null}
              {project ? (
                <button
                  type="button"
                  className="solid"
                  onClick={() => {
                    void api.createConversation(project.id, { title: '新对话' }).then((created) => {
                      setConversation(created.id);
                      void queryClient.invalidateQueries({ queryKey: ['conversations', project.id] });
                    });
                  }}
                >新建对话开始创作</button>
              ) : null}
            </div>
          ) : (
            <>
              <div className="mobile-conv-bar" data-testid="mobile-conv-bar">
                <label className="mobile-conv-select">
                  <span>当前对话</span>
                  <select
                    aria-label="切换当前对话"
                    data-testid="mobile-conv-select"
                    value={conversation.id}
                    onChange={(e) => {
                      if (!e.target.value || e.target.value === conversation.id) return;
                      setConversation(e.target.value);
                      useStudio.getState().resetQuote();
                    }}
                  >
                    {!(conversations.data?.conversations ?? []).some((c) => c.id === conversation.id) ? (
                      <option value={conversation.id}>{conversation.title || '当前对话'}</option>
                    ) : null}
                    {(conversations.data?.conversations ?? []).map((c) => (
                      <option key={c.id} value={c.id}>{c.title || '未命名对话'}</option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="flat"
                  data-testid="mobile-new-conv-btn"
                  disabled={project === undefined}
                  onClick={() => {
                    if (project === undefined) return;
                    void api.createConversation(project.id, { title: '新对话' }).then((created) => {
                      setConversation(created.id);
                      void queryClient.invalidateQueries({ queryKey: ['conversations', project.id] });
                    });
                  }}
                >+ 新建</button>
              </div>
              <ChatPanel
                conversationId={conversation.id}
                planning={planningData}
                projectId={project?.id}
                isAdmin={isAdmin}
                onOpenPanel={(target) => { setPanel(target); }}
              />
              {sideCollapsed ? (
                <div className="side-collapsed-rail">
                  <button type="button" className="side-expand-handle" data-testid="expand-side-btn" title="展开右侧计划与报价面板" onClick={() => setSideCollapsed(false)}>
                    <span className="side-handle-icon" aria-hidden="true">‹</span>
                    <span className="side-handle-text">计划与报价 ▴</span>
                  </button>
                </div>
              ) : (
              <div className="side">
                <div className="side-topbar">
                  <b>项目辅助面板</b>
                  <button type="button" className="icon" data-testid="collapse-side-btn" title="收起右侧面板" aria-label="收起右侧面板" onClick={() => setSideCollapsed(true)}>
                    <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M12 4v12M7.5 8l2 2-2 2" /></svg>
                  </button>
                </div>
                {notice === null ? null : (
                  <p className="notice" role="status">
                    {notice}
                    <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
                  </p>
                )}
                <PlanCard conversationId={conversation.id} plans={plans.data?.plans ?? []} />
                {project === undefined ? null : (
                  <QuoteCard
                    projectId={project.id}
                    skills={skills.data?.skills ?? []}
                    presets={skills.data?.presets ?? []}
                    builtinPresets={skills.data?.builtinPresets ?? []}
                    shots={shots.data?.shots ?? []}
                    budget={budget.data}
                    scopeShotIds={scope.data?.scope.shotIds ?? conversation.shotScopeIds}
                    scopeMode={scope.data?.scope.mode ?? conversation.shotScopeMode}
                  />
                )}
                {project === undefined ? null : <BatchPanel projectId={project.id} />}
                {project === undefined ? null : (
                  <section className="activity compact" aria-label="项目活动记录">
                    <header className="sectionhead"><h2>项目活动记录</h2></header>
                    <ActivityFeed projectId={project.id} limit={30} compact />
                  </section>
                )}
              </div>
              )}
            </>
          )}
      </main>
      </WorkspaceErrorBoundary>
    </div>
    {project !== undefined ? (
      <>
        <GlobalDirectorAssistant projectId={project.id} />
        <TaskStatusBar projectId={project.id} />
        <QuickAgentPalette projectId={project.id} />
      </>
    ) : null}
    <SelectionActionBar />
    {projectSwitcherOpen && project !== undefined ? (
      <div className="pswitch-backdrop" onClick={() => setProjectSwitcherOpen(false)} role="dialog" aria-modal="true" aria-label="切换项目" data-testid="project-switcher-modal">
        <div className="pswitch-box" onClick={(e) => e.stopPropagation()}>
          <div className="pswitch-head"><b>切换项目</b><button type="button" className="flat" onClick={() => setProjectSwitcherOpen(false)}>关闭</button></div>
          <ul className="pswitch-list">
            {(projects.data?.projects ?? []).map((p) => (
              <li key={p.id}>
                <button type="button" className={p.id === project.id ? 'on' : ''} onClick={() => { setProject(p.id); setProjectSwitcherOpen(false); setView('studio'); }}>
                  <b>{p.name}</b><small>{p.aspect} · {p.template}</small>
                </button>
              </li>
            ))}
          </ul>
          <div className="pswitch-foot">
            <button type="button" className="flat" onClick={() => { setProjectSwitcherOpen(false); setView('home'); }}>项目首页 / 新建项目</button>
          </div>
        </div>
      </div>
    ) : null}
    {updateBanner}
    </>
  );
}