import { useEffect, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useStudio } from '../state/store';
import { ChatPanel } from './ChatPanel';

/**
 * Collapsible right-hand AI chat dock shared by「视频制作」and「视频编辑」.
 * Uses the same project conversation as the Chat tab (or the project's latest conversation),
 * and invalidates workspace data whenever a turn settles so page content stays in sync.
 */
export function EmbeddedChat({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const activeConversationId = useStudio((s) => s.activeConversationId);
  const setConversation = useStudio((s) => s.setConversation);
  const isAdmin = useStudio((s) => s.session?.user.instanceRole === 'admin');
  const setPanel = useStudio((s) => s.setPanel);

  const [open, setOpen] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('acme.ui.embeddedChatOpen');
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try { window.localStorage.setItem('acme.ui.embeddedChatOpen', open ? '1' : '0'); } catch { /* ignore */ }
  }, [open]);

  // Auto-open when a cross-component prompt is handed to chat.
  const pendingPrompt = useStudio((s) => s.pendingChatPrompt);
  useEffect(() => {
    if (pendingPrompt) setOpen(true);
  }, [pendingPrompt?.nonce]);

  const conversations = useQuery({
    queryKey: ['conversations', projectId],
    queryFn: async () => api.conversations(projectId),
    enabled: open,
  });

  const convList = conversations.data?.conversations ?? [];
  const convListLoaded = conversations.data !== undefined;
  const effectiveConvId = activeConversationId && (!convListLoaded || convList.some((c) => c.id === activeConversationId))
    ? activeConversationId
    : (convList[0]?.id ?? null);

  useEffect(() => {
    if (!open || activeConversationId !== null) return;
    if (effectiveConvId) setConversation(effectiveConvId);
  }, [open, effectiveConvId, activeConversationId, setConversation]);

  const planning = useQuery({
    queryKey: ['planning', effectiveConvId],
    queryFn: async () => api.planning(effectiveConvId!),
    enabled: open && effectiveConvId !== null,
  });

  const createNewConversation = async (): Promise<void> => {
    const created = await api.createConversation(projectId, { title: '视频制作助手 · ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) });
    setConversation(created.id);
    await queryClient.invalidateQueries({ queryKey: ['conversations', projectId] });
  };

  if (!open) {
    return (
      <div className="embchat-collapsed">
        <button
          type="button"
          className="embchat-fab"
          data-testid="open-embedded-chat"
          onClick={() => setOpen(true)}
          title="展开 AI 导演助手，让它帮你写提示词、改分镜、生视频或剪粗剪"
        >
          <span className="embchat-fab-icon" aria-hidden="true">✦</span>
          <span>展开 AI 助手</span>
        </button>
      </div>
    );
  }

  return (
    <aside className="embchat-dock" aria-label="页内 AI 助手" data-testid="embedded-chat-dock">
      <header className="embchat-head">
        <div className="embchat-title">
          <span className="embchat-spark" aria-hidden="true">✦</span>
          <b>AI 导演助手</b>
          {convList.length > 0 && effectiveConvId ? (
            <select
              className="embchat-conv-select"
              aria-label="选择助手对话"
              value={effectiveConvId}
              onChange={(e) => setConversation(e.target.value)}
            >
              {convList.map((c) => <option key={c.id} value={c.id}>{c.title || '未命名对话'}</option>)}
            </select>
          ) : null}
        </div>
        <div className="embchat-headctl">
          <button type="button" className="flat embchat-mini-btn" title="新建对话" onClick={() => void createNewConversation()}>＋</button>
          <button type="button" className="flat embchat-mini-btn" title="收起 AI 助手" data-testid="close-embedded-chat" aria-label="收起 AI 助手" onClick={() => setOpen(false)}>
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>
          </button>
        </div>
      </header>
      <div className="embchat-body">
        {effectiveConvId ? (
          <ChatPanel
            key={effectiveConvId}
            conversationId={effectiveConvId}
            planning={planning.data}
            projectId={projectId}
            isAdmin={isAdmin}
            compact
            onOpenPanel={(target) => setPanel(target)}
          />
        ) : (
          <div className="embchat-empty">
            <p>{conversations.isLoading ? '正在载入对话…' : '这个项目还没有对话。新建一个对话后即可在这里指挥 Agent。'}</p>
            {!conversations.isLoading ? (
              <button type="button" className="solid" onClick={() => void createNewConversation()}>＋ 新建项目对话</button>
            ) : null}
          </div>
        )}
      </div>
    </aside>
  );
}
