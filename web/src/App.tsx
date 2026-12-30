import { useEffect, useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, currentToken, setApiBaseUrl, setToken } from './lib/api';
import { useStudio } from './state/store';
import { Login } from './components/Login';
import { ChatPanel } from './components/ChatPanel';
import { PlanCard } from './components/PlanCard';
import { QuoteCard } from './components/QuoteCard';
import { BatchPanel } from './components/BatchPanel';
import { ProjectHome } from './components/ProjectHome';
import { ImportWizard } from './components/ImportWizard';
import { ActivityFeed } from './components/ActivityFeed';
import { ScriptWorkbench } from './components/ScriptWorkbench';
import { AssetLibrary } from './components/AssetLibrary';
import { ContinuityPanel } from './components/ContinuityPanel';
import { CapabilityCatalog } from './components/CapabilityCatalog';
import { ProWorkspace } from './components/ProWorkspace';
import { CutWorkspace } from './components/CutWorkspace';
import { DesktopPanel } from './components/DesktopPanel';
import { PairingDialog } from './components/PairingDialog';
import { desktopAvailable, instanceGet } from './lib/desktop';
import { money } from './lib/format';
import { onTablistKeyDown } from './lib/tablist';
import { mediaCache } from './lib/mediaCache';
import type { Conversation, PlanningEnvelope, Project } from './lib/types';

/**
 * Normal-mode studio shell: project → conversation → chat, with the plan/quote card beside it.
 *
 * Everything on screen is server state; the only client choice that matters is the current
 * project and conversation, which are kept in the store so a remount does not lose the context.
 */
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
  const wizardTemplate = useStudio((state) => state.wizardTemplate);
  const [bootError, setBootError] = useState<string | null>(null);
  const [pairingOpen, setPairingOpen] = useState<boolean>(false);
  // The Tauri shell exposes __TAURI_INTERNALS__ before React mounts; a normal browser stays false
  // and never sees the desktop panel tab.
  const [desktop] = useState<boolean>(() => desktopAvailable());

  // The desktop shell persists the instance base URL in Rust; restore it before any request is
  // made so a stored session revalidates against the right instance (a no-op in a browser).
  const [instanceReady, setInstanceReady] = useState<boolean>(() => !desktop);
  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    instanceGet()
      .then((base) => {
        if (!alive) return;
        if (base.length > 0) setApiBaseUrl(base);
        setInstanceReady(true);
      })
      .catch(() => {
        if (alive) setInstanceReady(true);
      });
    return () => { alive = false; };
  }, [desktop]);

  // A stored bearer token is revalidated before the app trusts it: a revoked session must land on
  // the login form rather than a shell that fails every request.
  useEffect(() => {
    if (!instanceReady) return;
    const token = currentToken();
    if (token === null) return;
    let alive = true;
    api.me()
      .then((envelope) => {
        if (!alive) return;
        setSession({ token, csrfToken: '', expiresAt: envelope.session.expiresAt, user: envelope.user, session: { id: envelope.session.id } });
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setToken(null);
        if (error instanceof ApiError && error.status !== 401) setBootError(error.message);
      });
    return () => {
      alive = false;
    };
  }, [instanceReady, setSession]);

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
    if (conversationId !== null) return list.find((item) => item.id === conversationId) ?? list[0];
    return list[0];
  }, [conversations.data, conversationId]);

  useEffect(() => {
    if (conversation !== undefined && conversation.id !== conversationId) setConversation(conversation.id);
  }, [conversation, conversationId, setConversation]);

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

  async function signOut(): Promise<void> {
    await api.logout().catch(() => undefined);
    mediaCache.clear();
    setSession(null);
    queryClient.clear();
  }

  if (session === null) {
    return (
      <>
        {bootError === null ? null : <p className="error boot" role="alert">{bootError}</p>}
        <Login />
      </>
    );
  }

  const planningData: PlanningEnvelope | undefined = planning.data;
  const hasProjects = (projects.data?.projects ?? []).length > 0;
  const isAdmin = session.user.instanceRole === 'admin';
  const showHome = view === 'home' || (view === null && projects.data !== undefined && !hasProjects);

  if (showHome) {
    return (
      <div className="shell homeshell">
        <header className="topbar">
          <div className="brand"><span className="mark" aria-hidden="true" />Acme AI Studio</div>
          <span className="mode">项目首页</span>
          <span className="spacer" />
          <span className="who">{session.user.displayName}</span>
          {isAdmin ? (
            <button className="flat" type="button" onClick={() => { setPanel('catalog'); setView('studio'); }}>能力目录</button>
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
          <ProjectHome />
        </main>
      </div>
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
    <div className="shell">
      <header className="topbar">
        <div className="brand"><span className="mark" aria-hidden="true" />Acme AI Studio</div>
        <span className="mode">普通模式</span>
        {project !== undefined || isAdmin ? (
          <span className="modeswitch" role="tablist" aria-label="工作区面板" onKeyDown={onTablistKeyDown}>
            {project === undefined ? null : (
              <>
                {panelTab('chat', '对话')}
                {panelTab('script', '编剧')}
                {panelTab('assets', '资产')}
                {panelTab('continuity', '连续性')}
                {panelTab('pro', '专业模式')}
                {panelTab('cut', '粗剪')}
                {desktop ? panelTab('desktop', '桌面端') : null}
              </>
            )}
            {isAdmin ? panelTab('catalog', '能力目录') : null}
          </span>
        ) : null}
        {project === undefined ? null : (
          <span className="project">
            {project.name}
            <small>{project.role} · 预算 {money(project.budgetLimit)}</small>
          </span>
        )}
        <span className="spacer" />
        {budget.data === undefined ? null : (
          <span className="budgetchip" title="已用 / 上限">
            可用 <b>{money(budget.data.available)}</b>
            <small>上限 {money(budget.data.budgetLimit)}</small>
          </span>
        )}
        <button className="flat" type="button" onClick={() => { setView('home'); setNotice(null); }}>项目首页</button>
        <button className="flat" type="button" onClick={() => setPairingOpen(true)}>手机配对</button>
        <span className="who">{session.user.displayName}</span>
        <button className="flat" type="button" onClick={() => void signOut()}>退出</button>
      </header>

      <aside className="rail" aria-label="项目与对话">
        <div className="railhead">
          <b>项目</b>
          <button className="icon" type="button" title="刷新" onClick={() => void projects.refetch()}>↻</button>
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

      <main className={(panel === 'script' || panel === 'assets' || panel === 'continuity' || panel === 'pro' || panel === 'cut' || panel === 'desktop') && project !== undefined ? 'workspace fullscript' : panel === 'catalog' && isAdmin ? 'workspace fullscript' : 'workspace'}>
        {wizardTemplate === null ? null : <ImportWizard templateId={wizardTemplate} />}
        {pairingOpen ? <PairingDialog onClose={() => setPairingOpen(false)} /> : null}
        {panel === 'desktop' && desktop ? (
          project === undefined ? <p className="empty big">桌面端面板需要先有一个项目。</p> : <DesktopPanel projectId={project.id} />
        ) : panel === 'cut' && project !== undefined ? (
          <CutWorkspace projectId={project.id} />
        ) : panel === 'pro' && project !== undefined ? (
          <ProWorkspace projectId={project.id} />
        ) : panel === 'catalog' && isAdmin ? (
          <CapabilityCatalog />
        ) : panel === 'script' && project !== undefined ? (
          <ScriptWorkbench projectId={project.id} conversationId={conversation?.id} />
        ) : panel === 'assets' && project !== undefined ? (
          <AssetLibrary projectId={project.id} />
        ) : panel === 'continuity' && project !== undefined ? (
          <ContinuityPanel projectId={project.id} />
        ) : conversation === undefined ? (
          <p className="empty big">
            选择一个项目与对话开始。Agent 会先给出计划，再由你确认一张整批报价。
          </p>
        ) : (
          <>
            <ChatPanel conversationId={conversation.id} planning={planningData} />
            <div className="side">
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
          </>
        )}
      </main>
    </div>
  );
}
