import { useEffect, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useStudio } from '../state/store';
import { ChatPanel } from './ChatPanel';
import { focusSummaryChips, suggestionsForPanel } from '../lib/workspaceFocus';
import type { WorkspaceFocusInfo } from '../lib/types';

/**
 * Unified global right-hand AI director assistant (③ 三种形态中的「全局侧边助手」).
 * - Mounted once at the studio shell level for EVERY workspace panel (对话 / 原著 / 编剧 / 资产 / 制作 / 剪辑...).
 * - Shows live context chips (当前剧集 / 镜头 / 资产 / 剧本选段 / 阅读章节), smart next-step suggestions,
 *   a project memory quick drawer (查看 / 定稿 / 锁定 / 删除), and a draggable width splitter.
 * - On narrow screens (<= 980px) behaves as an overlay drawer instead of squeezing the main workspace.
 */
export function GlobalDirectorAssistant({ projectId }: { projectId: string }): JSX.Element | null {
  const queryClient = useQueryClient();
  const assistantOpen = useStudio((s) => s.assistantOpen);
  const assistantWidth = useStudio((s) => s.assistantWidth);
  const setAssistantWidth = useStudio((s) => s.setAssistantWidth);
  const setAssistantOpen = useStudio((s) => s.setAssistantOpen);
  const activeConversationId = useStudio((s) => s.activeConversationId);
  const setConversation = useStudio((s) => s.setConversation);
  const setPanel = useStudio((s) => s.setPanel);
  const isAdmin = useStudio((s) => s.session?.user.instanceRole === 'admin');
  const panel = useStudio((s) => s.panel);
  const focus = useStudio((s) => s.focus);
  const mode = useStudio((s) => s.mode);
  const setFocus = useStudio((s) => s.setFocus);

  const [memOpen, setMemOpen] = useState(false);
  const [newMemKey, setNewMemKey] = useState('');
  const [newMemContent, setNewMemContent] = useState('');
  const [newMemCategory, setNewMemCategory] = useState('worldview');
  const [narrow, setNarrow] = useState<boolean>(() => typeof window !== 'undefined' && window.innerWidth <= 980);
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);

  useEffect(() => {
    const onResize = (): void => setNarrow(window.innerWidth <= 980);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && narrow && assistantOpen) setAssistantOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [narrow, assistantOpen, setAssistantOpen]);

  useEffect(() => {
    const onMove = (e: MouseEvent): void => {
      const d = dragRef.current;
      if (!d) return;
      setAssistantWidth(d.startW + (d.startX - e.clientX));
    };
    const onUp = (): void => { dragRef.current = null; };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [setAssistantWidth]);

  const conversations = useQuery({
    queryKey: ['conversations', projectId],
    queryFn: async () => api.conversations(projectId),
    enabled: assistantOpen || Boolean(activeConversationId),
  });
  const convList = conversations.data?.conversations ?? [];
  const convListLoaded = conversations.data !== undefined;
  // Respect an explicitly chosen conversationId (e.g. "open QC repair card" navigation) before
  // convList finishes loading; never clobber it with convList[0] just because the list is empty.
  const activeInList = activeConversationId !== null && convList.some((c) => c.id === activeConversationId);
  const effectiveConvId = activeConversationId && (!convListLoaded || activeInList)
    ? activeConversationId
    : (convList[0]?.id ?? null);

  useEffect(() => {
    if (!assistantOpen || activeConversationId !== null) return;
    if (effectiveConvId) setConversation(effectiveConvId);
  }, [assistantOpen, effectiveConvId, activeConversationId, setConversation]);

  const planning = useQuery({
    queryKey: ['planning', effectiveConvId],
    queryFn: async () => api.planning(effectiveConvId!),
    enabled: assistantOpen && effectiveConvId !== null,
  });

  const memoryQuery = useQuery({
    queryKey: ['project-memory', projectId],
    queryFn: async () => api.listProjectMemory(projectId),
    enabled: assistantOpen && memOpen,
  });

  if (!assistantOpen) return null;
  // When full Chat page is open on wide screens, user already has full ChatPanel in center;
  // assistant can still be toggled explicitly, so do not auto-hide — user controls it via topbar button.

  const chips = focusSummaryChips(focus, mode);
  const suggestions = suggestionsForPanel(panel, focus, mode);

  const removeChip = (field?: keyof WorkspaceFocusInfo): void => {
    if (!field) return;
    const next = { ...useStudio.getState().focus };
    delete next[field];
    if (field === 'shotIds') delete next.shotLabels;
    if (field === 'assetIds') delete next.assetLabels;
    if (field === 'bookId') { delete next.bookTitle; delete next.chapterNos; }
    if (field === 'episodeLabel') delete next.episodeId;
    setFocus(next);
  };

  const sendSuggestion = (text: string, autoSend: boolean): void => {
    useStudio.getState().requestChatPrompt(text, autoSend, effectiveConvId, 'global-assistant');
  };

  const createNewConversation = async (): Promise<void> => {
    const created = await api.createConversation(projectId, { title: '导演助手 · ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) });
    setConversation(created.id);
    await queryClient.invalidateQueries({ queryKey: ['conversations', projectId] });
  };

  const addMemory = async (): Promise<void> => {
    if (!newMemKey.trim() || !newMemContent.trim()) return;
    await api.upsertProjectMemory(projectId, { category: newMemCategory, key: newMemKey.trim(), content: newMemContent.trim(), status: 'confirmed' });
    setNewMemKey(''); setNewMemContent('');
    await queryClient.invalidateQueries({ queryKey: ['project-memory', projectId] });
  };

  const panelTitleMap: Record<string, string> = {
    chat: 'AI 对话', brief: '创作定位', books: '原著阅读', script: '编剧工作台', assets: '资产库',
    continuity: '连续性', pro: '视频制作', cut: '视频编辑', catalog: '模型配置', ops: '运维',
  };

  return (
    <>
      {narrow ? <div className="gda-backdrop" onClick={() => setAssistantOpen(false)} aria-hidden="true" /> : null}
      <aside
        className={'gda-dock' + (narrow ? ' is-drawer' : '')}
        style={narrow ? undefined : { width: assistantWidth }}
        aria-label="全局导演助手"
        data-testid="global-director-assistant"
      >
        {!narrow ? (
          <div
            className="gda-resizer"
            role="separator"
            aria-orientation="vertical"
            title="拖动调整导演助手宽度"
            onMouseDown={(e) => { e.preventDefault(); dragRef.current = { startX: e.clientX, startW: assistantWidth }; }}
          />
        ) : null}
        <header className="gda-head">
          <div className="gda-title">
            <span className="gda-spark" aria-hidden="true">✦</span>
            <b>导演助手</b>
            {convList.length > 0 && effectiveConvId ? (
              <select className="gda-conv-select" aria-label="选择导演助手对话" value={effectiveConvId} onChange={(e) => setConversation(e.target.value)}>
                {convList.map((c) => <option key={c.id} value={c.id}>{c.title || '未命名对话'}</option>)}
              </select>
            ) : null}
          </div>
          <div className="gda-actions">
            <button type="button" className={'flat gda-mini' + (memOpen ? ' on' : '')} title="项目长期记忆（查看、锁定、确认、删除）" data-testid="gda-memory-btn" onClick={() => setMemOpen((v) => !v)}>记忆</button>
            <button type="button" className="flat gda-mini" title="新建对话" onClick={() => void createNewConversation()}>＋</button>
            <button type="button" className="flat gda-mini" title="收起导演助手" aria-label="收起导演助手" data-testid="close-global-assistant" onClick={() => setAssistantOpen(false)}>✕</button>
          </div>
        </header>

        <div className="gda-context" data-testid="gda-context-bar">
          <div className="gda-ctx-head">
            <span>{panelTitleMap[panel] || panel} · 当前上下文</span>
            <button type="button" className="link gda-cmdk-link" title="快捷唤起 AI（Ctrl+K）" onClick={() => useStudio.getState().setCmdkOpen(true)}>⌘K</button>
          </div>
          <div className="gda-chips">
            {chips.map((c) => (
              <span key={c.key} className="gda-chip" title={c.label}>
                {c.label}
                {c.removable ? <button type="button" aria-label={'移除引用 ' + c.label} onClick={() => removeChip(c.removeField)}>×</button> : null}
              </span>
            ))}
          </div>
        </div>

        {memOpen ? (
          <div className="gda-memory" data-testid="gda-memory-panel">
            <div className="gda-mem-list">
              {(memoryQuery.data?.items ?? []).slice(0, 20).map((m) => (
                <div key={m.id} className={'gda-mem-item' + (m.locked ? ' locked' : '')} data-testid="gda-mem-item" data-status={m.status} data-locked={m.locked ? '1' : '0'}>
                  <div className="gda-mem-top">
                    <b>{m.key}</b>
                    <span className={'chip ' + (m.status === 'confirmed' ? 'ok' : 'neutral')}>{m.status === 'confirmed' ? '定稿' : m.status === 'inferred' ? 'AI推断' : '草稿'}</span>
                    {m.locked ? <span className="chip warn">锁定</span> : null}
                  </div>
                  <p>{m.content}</p>
                  <div className="gda-mem-ops">
                    {m.status !== 'confirmed' ? (
                      <button type="button" className="link" onClick={() => void api.patchProjectMemory(projectId, m.id, { status: 'confirmed' }).then(() => queryClient.invalidateQueries({ queryKey: ['project-memory', projectId] }))}>确认定稿</button>
                    ) : null}
                    <button type="button" className="link" onClick={() => void api.patchProjectMemory(projectId, m.id, { locked: !m.locked }).then(() => queryClient.invalidateQueries({ queryKey: ['project-memory', projectId] }))}>{m.locked ? '解锁' : '锁定'}</button>
                    <button type="button" className="link" onClick={() => {
                      const warn = m.locked ? '该条记忆已锁定。确定解锁并删除这条项目记忆吗？' : (m.status === 'confirmed' ? '这是一条已定稿的项目记忆，删除后 AI 后续创作将不再遵守。确认删除？' : '确认删除这条项目记忆？');
                      if (typeof window === 'undefined' || window.confirm(warn)) {
                        void api.deleteProjectMemory(projectId, m.id).then(() => queryClient.invalidateQueries({ queryKey: ['project-memory', projectId] }));
                      }
                    }}>删除</button>
                  </div>
                </div>
              ))}
              {memoryQuery.data && memoryQuery.data.items.length === 0 ? <p className="muted small">暂无项目记忆。可让 AI 把定稿设定记入长期记忆，或在下方直接添加。</p> : null}
            </div>
            <div className="gda-mem-add">
              <div className="gda-mem-row">
                <select value={newMemCategory} onChange={(e) => setNewMemCategory(e.target.value)} aria-label="记忆分类">
                  <option value="worldview">世界观</option>
                  <option value="character">人物设定</option>
                  <option value="plot">剧情伏笔</option>
                  <option value="visual">视觉画风</option>
                  <option value="production">制作定稿</option>
                  <option value="preference">用户偏好</option>
                </select>
                <input value={newMemKey} onChange={(e) => setNewMemKey(e.target.value)} placeholder="短标题（如：女主风衣色）" />
              </div>
              <textarea value={newMemContent} onChange={(e) => setNewMemContent(e.target.value)} placeholder="定稿内容（AI 后续所有创作会严格遵守）" rows={2} />
              <button type="button" className="flat gda-mem-save" data-testid="gda-mem-save" disabled={!newMemKey.trim() || !newMemContent.trim()} onClick={() => void addMemory()}>保存为定稿记忆</button>
            </div>
          </div>
        ) : null}

        <div className="gda-suggestions">
          {suggestions.map((s) => (
            <button
              key={s.id}
              type="button"
              className="gda-sugg-btn"
              data-testid={'gda-sugg-' + s.id}
              onClick={() => sendSuggestion(s.prompt, Boolean(s.autoSend))}
            >
              {s.label}
            </button>
          ))}
        </div>

        <div className="gda-chat-body">
          {effectiveConvId ? (
            <ChatPanel
              key={effectiveConvId}
              conversationId={effectiveConvId}
              planning={planning.data}
              projectId={projectId}
              isAdmin={isAdmin}
              compact
              dockId="global-assistant"
              onOpenPanel={(target) => setPanel(target)}
            />
          ) : (
            <div className="gda-empty">
              <p>{conversations.isLoading ? '正在载入对话…' : '这个项目还没有对话。'}</p>
              {!conversations.isLoading ? <button type="button" className="solid" onClick={() => void createNewConversation()}>＋ 新建创作对话</button> : null}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
