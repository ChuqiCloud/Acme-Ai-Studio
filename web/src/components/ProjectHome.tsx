import { useEffect, useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { pickGrantDirectory, desktopAvailable } from '../lib/desktop';
import { useStudio } from '../state/store';
import { money, shortTime } from '../lib/format';
import { PROJECT_TEMPLATES, templateLabel, templateMeta } from '../lib/templates';
import { ActivityFeed } from './ActivityFeed';
import { SyncOverviewPanel } from './SyncOverviewPanel';
import type { Project } from '../lib/types';

/**
 * Project home (task P3-01): the three template entries, the projects this account can open,
 * and the activity of the focused project. A quick form creates an empty project directly; each
 * template entry opens the import wizard, which creates the project and fills the script in one
 * pass.
 */
export function ProjectHome(): JSX.Element {
  const queryClient = useQueryClient();
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const activeProjectId = useStudio((state) => state.activeProjectId);
  const setProject = useStudio((state) => state.setProject);
  const setView = useStudio((state) => state.setView);
  const setConversation = useStudio((state) => state.setConversation);
  const setNotice = useStudio((state) => state.setNotice);
  const openWizard = useStudio((state) => state.openWizard);
  const [name, setName] = useState('');
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [pickingDir, setPickingDir] = useState(false);
  const [template, setTemplate] = useState<string>(PROJECT_TEMPLATES[0].id);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const list = projects.data?.projects ?? [];
  const focused: Project | undefined = useMemo(() => {
    if (focusId !== null) return list.find((item) => item.id === focusId) ?? list[0];
    if (activeProjectId !== null) return list.find((item) => item.id === activeProjectId) ?? list[0];
    return list[0];
  }, [list, focusId, activeProjectId]);

  // Keep the highlighted project inside the list when projects are created or removed.
  useEffect(() => {
    if (focusId !== null && list.length > 0 && !list.some((item) => item.id === focusId)) setFocusId(list[0].id);
  }, [list, focusId]);

  async function createEmpty(): Promise<void> {
    if (name.trim().length === 0) {
      setError('请填写项目名称');
      return;
    }
    if (!workspaceDir.trim()) {
      setError('创建项目需要先选择项目目录路径（Agent 将在该授权目录内读写文件）');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const meta = templateMeta(template);
      const created = await api.createProject({
        name: name.trim(),
        template,
        aspect: meta?.defaultAspect ?? '16:9',
        workspaceRoot: workspaceDir.trim(),
      });
      const initialConv = await api.createConversation(created.id, { title: '新对话' }).catch(() => null);
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      useStudio.getState().setPanel('chat');
      setProject(created.id);
      setConversation(initialConv ? initialConv.id : null);
      setNotice('项目「' + created.name + '」已创建，开始编辑吧');
      setView('studio');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '创建项目失败');
    } finally {
      setCreating(false);
    }
  }

  function openProject(project: Project): void {
    setProject(project.id);
    setConversation(null);
    try {
      const all = JSON.parse(localStorage.getItem('acme.workspace.sel.v1') || '{}');
      const savedPanel = all[project.id]?.panel;
      const allowed = ['chat', 'brief', 'books', 'script', 'assets', 'continuity', 'pro', 'cut'] as const;
      if (typeof savedPanel === 'string' && (allowed as readonly string[]).includes(savedPanel)) {
        useStudio.getState().setPanel(savedPanel as (typeof allowed)[number]);
      }
    } catch { /* ignore */ }
    setView('studio');
  }

  return (
    <div className="home">
      <header className="homehead">
        <div>
          <h1>项目首页</h1>
          <p className="muted">从三类模板之一开始，或用导入向导把已有剧本带进来。</p>
        </div>
        <button className="flat" type="button" onClick={() => void projects.refetch()}>刷新</button>
      </header>
      {projects.isError ? (
        <p className="error" role="alert">{projects.error instanceof ApiError ? projects.error.message : '无法读取项目列表'}</p>
      ) : null}

      <section className="templates" aria-label="三类模板入口">
        {PROJECT_TEMPLATES.map((item) => (
          <article key={item.id} className="tplcard">
            <header>
              <h2>{item.label}</h2>
              <span className="chip neutral">{item.defaultAspect}</span>
            </header>
            <p className="muted">{item.blurb}</p>
            <ol className="steps">
              {item.steps.map((step, index) => (
                <li key={step}><span>{index + 1}</span>{step}</li>
              ))}
            </ol>
            <button className="solid wide" type="button" onClick={() => openWizard(item.id)}>
              {item.entry}
            </button>
          </article>
        ))}
      </section>

      <section className="quickstart" aria-label="直接新建空项目">
        <h2>直接新建空项目</h2>
        <div className="quickform">
          <label>
            项目名称
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：雾港夜航" maxLength={120} />
          </label>
          <label>
            模板
            <select value={template} onChange={(e) => setTemplate(e.target.value)}>
              {PROJECT_TEMPLATES.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </label>
          <label className="quickdir" style={{ flex: 1, minWidth: 260 }}>
            项目目录路径（必选，授权 Agent 读写此目录）
            <span style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <input
                value={workspaceDir}
                onChange={(e) => setWorkspaceDir(e.target.value)}
                placeholder="选择本地文件夹或输入绝对路径，如 D:/projects/my-drama"
                style={{ flex: 1 }}
                aria-label="新建项目目录路径"
                data-testid="create-project-workspace-input"
              />
              <button
                type="button"
                className="flat"
                disabled={pickingDir}
                onClick={() => {
                  void (async () => {
                    if (!desktopAvailable()) {
                      setError('当前不在桌面客户端内，请直接输入本机目录的绝对路径');
                      return;
                    }
                    setPickingDir(true);
                    try {
                      const picked = await pickGrantDirectory();
                      if (picked) setWorkspaceDir(picked);
                    } finally {
                      setPickingDir(false);
                    }
                  })();
                }}
              >{desktopAvailable() ? '选择目录…' : '目录路径'}</button>
            </span>
          </label>
          <button className="solid" type="button" disabled={creating} onClick={() => void createEmpty()}>
            {creating ? '创建中…' : '新建并进入'}
          </button>
        </div>
        {error === null ? null : <p className="error" role="alert">{error}</p>}
      </section>

      <div className="homegrid">
        <section className="projectcards" aria-label="我的项目">
          <h2>我的项目 <small>{list.length}</small></h2>
          {list.length === 0 ? (
            <p className="muted">你还没有加入任何项目。用上面的模板入口新建一个。</p>
          ) : (
            <ul>
              {list.map((project) => (
                <li key={project.id} className={'projectcard' + (project.id === focused?.id ? ' on' : '')}>
                  <button
                    type="button"
                    className="pselect"
                    aria-pressed={project.id === focused?.id}
                    onClick={() => setFocusId(project.id)}
                  >
                    <span className="pname">{project.name}</span>
                    <span className="pmeta">
                      <span className="chip neutral">{templateLabel(project.template)}</span>
                      <span className="chip">{project.aspect}</span>
                      <small className="muted">{project.role} · 预算 {money(project.budgetLimit)} · {shortTime(project.updatedAt)}</small>
                    </span>
                  </button>
                  <button className="flat penter" type="button" onClick={() => openProject(project)}>进入编辑</button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="activity" aria-label="项目活动记录">
          <header className="sectionhead">
            <h2>项目活动记录 {focused === undefined ? null : <small>{focused.name}</small>}</h2>
          </header>
          {focused === undefined ? (
            <p className="muted">创建一个项目后，这里会列出它的创建、剧本修订、资产与镜头变化。</p>
          ) : (
            <ActivityFeed projectId={focused.id} limit={100} />
          )}
        </section>
      </div>

      {focused === undefined ? null : <SyncOverviewPanel projectId={focused.id} />}
    </div>
  );
}
