import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { useConversationEvents, useMessages } from '../lib/useConversation';
import type { AgentActionRequest, PlanningEnvelope, Turn } from '../lib/types';
import { createChatClientIdStore } from '../lib/chatClientId';
import { BrandLogo, brandFromModelId } from './BrandLogo';

interface ChatPanelProps {
  conversationId: string;
  planning: PlanningEnvelope | undefined;
  projectId?: string | undefined;
  isAdmin?: boolean | undefined;
  onOpenPanel?: ((panel: 'catalog' | 'script' | 'pro' | 'cut' | 'assets') => void) | undefined;
}

const QUICK_PROMPTS = [
  '帮我写第一集短剧剧本并直接保存到编剧，再拆成 6 个分镜',
  '为项目创建 2 个主要角色设定（外貌、服装、性格），并放入资产库',
  '先读一下角色设定 Skill 规范，按规范给主角生成 1 张正面定妆参考图',
  '把第 1 镜按分镜构图 Skill 生成首帧图，画面要有电影感',
  '查看当前待审镜头和后台生成任务进度，告诉我下一步该做什么',
];

function toolStatusText(status: AgentActionRequest['status']): string {
  if (status === 'pending') return '待你确认';
  if (status === 'executing') return '正在提交…';
  if (status === 'executed') return '已下发执行';
  if (status === 'failed') return '执行失败';
  return '已取消';
}

function MediaThumbCard({ projectId, fileId, kind }: { projectId: string; fileId: string; kind: 'image' | 'video' }): JSX.Element | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let objUrl: string | null = null;
    api.fileBlob(projectId, fileId).then((blob) => {
      if (!alive) return;
      objUrl = URL.createObjectURL(blob);
      setUrl(objUrl);
    }).catch(() => undefined);
    return () => {
      alive = false;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [projectId, fileId]);
  if (!url) return <div className="cp-media-loading">正在加载预览…</div>;
  return kind === 'video'
    ? <video className="cp-media-preview" src={url} controls playsInline />
    : <img className="cp-media-preview" src={url} alt="生成结果预览" />;
}

export function ChatPanel({ conversationId, planning, projectId, isAdmin, onOpenPanel }: ChatPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const { messages } = useMessages(conversationId);
  const [draft, setDraft] = useState('');
  const [activeTurn, setActiveTurn] = useState(false);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [openDocTab, setOpenDocTab] = useState<'guide' | 'tools' | 'skills' | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [brainChannelId, setBrainChannelId] = useState('');
  const [brainModelText, setBrainModelText] = useState('');
  const [showCustomModel, setShowCustomModel] = useState(false);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const stream = useConversationEvents(conversationId, activeTurn);
  const bottom = useRef<HTMLDivElement>(null);
  const clientIdsRef = useRef(createChatClientIdStore());

  const brainModelId = planning?.subscription.modelId ?? planning?.subscription.route?.modelId ?? null;
  const brainChannelName = planning?.subscription.route?.channelName ?? '';

  // Admin model options for in-place brain setup
  const canConfigure = isAdmin !== false;
  const brainOptions = useQuery({
    queryKey: ['admin-agent-model-options'],
    queryFn: async () => api.agentModelOptions(),
    enabled: canConfigure,
  });

  const actionsQuery = useQuery({
    queryKey: ['conversation-actions', conversationId],
    queryFn: async () => api.conversationActions(conversationId),
    enabled: conversationId !== '',
    refetchInterval: activeTurn ? 1200 : 4000,
  });
  const toolDocs = useQuery({
    queryKey: ['studio-tool-docs'],
    queryFn: async () => api.studioToolDocs(),
    enabled: openDocTab !== null,
  });
  const skillDocs = useQuery({
    queryKey: ['studio-skill-docs'],
    queryFn: async () => api.studioSkillDocs(),
    enabled: openDocTab === 'skills',
  });

  const actions = useMemo(() => actionsQuery.data?.actions ?? [], [actionsQuery.data]);
  const pendingActions = useMemo(() => actions.filter((a) => a.status === 'pending' || a.status === 'executing'), [actions]);
  const recentFinishedActions = useMemo(
    () => actions.filter((a) => a.status !== 'pending' && a.status !== 'executing').slice(0, 6),
    [actions],
  );

  const availableModels = useMemo(() => (brainOptions.data?.candidates ?? []).filter((c) => c.hasKey), [brainOptions.data]);
  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return availableModels;
    return availableModels.filter((c) => c.modelId.toLowerCase().includes(q) || c.channelName.toLowerCase().includes(q));
  }, [availableModels, modelSearch]);

  useEffect(() => {
    const decided = stream.events.some((e) => e.type === 'action_requested' || e.type === 'action_decided');
    if (decided) void queryClient.invalidateQueries({ queryKey: ['conversation-actions', conversationId] });
  }, [stream.events, conversationId, queryClient]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const onDown = (ev: MouseEvent): void => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(ev.target as Node)) setModelMenuOpen(false);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') setModelMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.setTimeout(() => modelSearchRef.current?.focus(), 30);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [modelMenuOpen]);

  const closed = planning !== undefined && (!planning.agentEnabled || !planning.subscription.paidAllowed || !planning.conversationBudget.allowed);

  const refreshBrain = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['planning', conversationId] }),
      queryClient.invalidateQueries({ queryKey: ['planning'] }),
      queryClient.invalidateQueries({ queryKey: ['admin-agent-model-options'] }),
      queryClient.invalidateQueries({ queryKey: ['admin-channels'] }),
      queryClient.invalidateQueries({ queryKey: ['admin-capabilities'] }),
    ]);
  };

  const selectBrainMutation = useMutation({
    mutationFn: async (input: { channelId: string; modelId: string }) => api.selectAgentModel(input),
    onSuccess: async () => {
      setTurnError(null);
      setModelMenuOpen(false);
      setShowCustomModel(false);
      setModelSearch('');
      await refreshBrain();
    },
    onError: (err: unknown) => setTurnError(err instanceof Error ? err.message : '配置对话模型失败'),
  });

  const autoApproveMutation = useMutation({
    mutationFn: async (next: boolean) => api.updateAgentAutoApprove(next),
    onSuccess: async () => { await refreshBrain(); },
    onError: (err: unknown) => setTurnError(err instanceof Error ? err.message : '更新设置失败'),
  });

  const decideMutation = useMutation({
    mutationFn: async ({ actionId, decision }: { actionId: string; decision: 'approve' | 'cancel' }) =>
      api.decideConversationAction(conversationId, actionId, decision),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['conversation-actions', conversationId] });
      await queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      await queryClient.invalidateQueries({ queryKey: ['budget'] });
    },
    onError: (err: unknown) => setTurnError(err instanceof ApiError ? err.message : '操作失败'),
  });

  const send = useMutation({
    mutationFn: async (text: string) => api.sendMessage(conversationId, clientIdsRef.current.idFor(conversationId, text), text),
    onSuccess: () => {
      clientIdsRef.current.ack(conversationId, draft);
      setDraft('');
      setActiveTurn(true);
      setTurnError(null);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
    },
    onError: (error: unknown) => {
      setActiveTurn(false);
      if (error instanceof ApiError) {
        const payload = error.details as { code?: string } | null;
        setTurnError(
          payload?.code === 'AGENT_DISABLED'
            ? '实例已关闭 Agent。'
            : payload?.code === 'PLANNING_ROUTE_NOT_CONFIGURED'
              ? '尚未配置对话文本模型，请在下方模型处选择。'
              : error.message,
        );
        void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
      } else {
        setTurnError('发送失败');
      }
    },
  });

  const cancel = useMutation({
    mutationFn: async (turn: Turn) => api.cancelTurn(conversationId, turn.id),
    onSuccess: () => {
      setActiveTurn(false);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
    },
  });

  const lastTurnEvents = stream.currentTurnEvents;
  const settled = activeTurn && lastTurnEvents.length > 0 && (
    lastTurnEvents.some((e) => e.type === 'turn_started')
    && lastTurnEvents.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked')
  );

  useEffect(() => {
    if (!activeTurn || !settled) return;
    setActiveTurn(false);
    void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['conversation-actions', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['shots'] });
    void queryClient.invalidateQueries({ queryKey: ['assets'] });
  }, [activeTurn, settled, queryClient, conversationId]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, stream.streamed, pendingActions.length]);

  const runningTurnId = [...lastTurnEvents].reverse().find((e) => e.type === 'turn_started')?.turnId ?? null;
  const lastTurnId = runningTurnId;
  const persisted = lastTurnId !== null && messages.some((message) => message.turnId === lastTurnId && message.role === 'assistant');
  const blockedEvent = [...lastTurnEvents].reverse().find((e) => e.type === 'planning_blocked');

  // Tool call timeline for current in-flight / most recent turn
  const toolTimeline = useMemo(() => {
    const started = lastTurnEvents.filter((e) => e.type === 'tool_call');
    const resultsById = new Map<string, { isError: boolean; summary: string }>();
    for (const e of lastTurnEvents) {
      if (e.type !== 'tool_result') continue;
      resultsById.set(String(e.payload.toolCallId ?? ''), {
        isError: Boolean(e.payload.isError),
        summary: String(e.payload.summary ?? '').slice(0, 300),
      });
    }
    return started.map((e) => {
      const id = String(e.payload.toolCallId ?? e.id);
      const r = resultsById.get(id);
      return {
        id,
        toolName: String(e.payload.toolName ?? 'tool'),
        label: String(e.payload.label ?? e.payload.toolName ?? '工具'),
        done: Boolean(r),
        isError: r?.isError ?? false,
        summary: r?.summary ?? '',
      };
    });
  }, [lastTurnEvents]);

  const submitDraft = (text: string): void => {
    const t = text.trim();
    if (!t || send.isPending || closed || activeTurn) return;
    send.mutate(t);
  };

  const defaultChannel = availableModels.find((c) => c.hasKey)?.channelId ?? '';
  const effectiveChannelId = brainChannelId || defaultChannel;

  const statusLine = planning === undefined
    ? '读取规划配置…'
    : !planning.agentEnabled
      ? '实例已关闭 Agent'
      : !planning.subscription.paidAllowed
        ? '未启用对话模型：在下方模型处选一个文本模型即可'
        : !planning.conversationBudget.allowed
          ? '本对话费用额度已用尽'
          : (planning.autoApprovePaid ? '自动执行：可直接生成图片和视频' : '确认模式：生图/生视频先问你确认') + ' · 已用 token 费 ' + planning.conversationPlanningCostMinor + ' 分';

  return (
    <section className="chat cp-chat" aria-label="普通模式对话">
      {/* Documentation drawer */}
      {openDocTab ? (
        <div className="cp-doc-drawer">
          <div className="cp-doc-tabs" role="tablist">
            {(['guide', 'tools', 'skills'] as const).map((tab) => (
              <button key={tab} type="button" role="tab" aria-selected={openDocTab === tab} className={openDocTab === tab ? 'on' : ''} onClick={() => setOpenDocTab(tab)}>
                {tab === 'guide' ? '全流程使用指南' : tab === 'tools' ? 'Agent 工具说明（' + (toolDocs.data?.tools.length ?? '…') + '）' : '内置 Skill 规范文档'}
              </button>
            ))}
            <span className="spacer" />
            <button type="button" className="flat cp-mini-btn" onClick={() => setOpenDocTab(null)}>关闭</button>
          </div>
          <div className="cp-doc-body">
            {openDocTab === 'guide' ? (
              <div className="cp-guide">
                <h4>全流程 Agent 能帮你做什么？</h4>
                <p>你在下方像跟导演组同事说话一样提需求，Agent 会自动调用工具完成工作，并在对应标签页实时呈现结果：</p>
                <ol className="cp-guide-steps">
                  <li><b>剧本创作与修订</b>：说「帮我写第 1 集悬疑短剧剧本并保存」，Agent 调用 save_script 写入正式剧本 → 到顶部「<b>编剧</b>」页查看。</li>
                  <li><b>拆镜分镜</b>：说「按剧本拆成 8 个分镜，标明景别和运镜」，Agent 调用 create_shots 创建正式分镜 → 到「<b>专业模式</b>」「<b>粗剪</b>」查看镜头。</li>
                  <li><b>角色 / 场景设定</b>：说「建 3 个角色设定并生成定妆照」，Agent 先建资产卡片（「资产」页可见），再按角色多视图 Skill 规范写提示词生图。</li>
                  <li><b>生图与视频</b>：默认每次会弹出<b>确认卡</b>（下方点击「确认生成」才扣费调用上游）。勾选输入框底部「免确认」后，Agent 可自行一路做完。</li>
                  <li><b>参考图与首帧串联</b>：Agent 可用 list_media_objects 找到刚生成的图片 mediaObjectId，作为图生图参考或首帧生视频输入，实现「文生图 → 首帧生视频」闭环。</li>
                </ol>
                <p className="hint">安全说明：剧本锁定台词与已确认事实不会被改写；镜头修改限制在当前会话的镜头范围内；Agent 永远无法读取或输出你的 API Key 明文。</p>
              </div>
            ) : null}
            {openDocTab === 'tools' ? (
              <div className="cp-tooldocs">
                {toolDocs.isLoading ? <p className="muted">正在加载工具说明…</p> : null}
                {(toolDocs.data?.tools ?? []).map((t) => (
                  <div key={t.name} className="cp-tooldoc-item">
                    <div className="cp-tooldoc-head">
                      <b>{t.title}</b>
                      <code>{t.name}</code>
                      <span className={'chip ' + (t.billing === 'vendor_paid' ? 'warn' : t.billing === 'none' ? 'ok' : 'neutral')}>
                        {t.billing === 'vendor_paid' ? '调用上游模型' : t.billing === 'token' ? '计费' : '免费/本地'}
                      </span>
                    </div>
                    <p>{t.description}</p>
                    <small>用法：{t.usage}</small>
                    {t.example ? <pre className="cp-code">示例参数：{t.example}</pre> : null}
                  </div>
                ))}
              </div>
            ) : null}
            {openDocTab === 'skills' ? (
              <div className="cp-skilldocs">
                {skillDocs.isLoading ? <p className="muted">正在加载内置 Skill 文档…</p> : null}
                {(skillDocs.data?.skills ?? []).map((s) => (
                  <details key={s.packageId} className="cp-skilldoc-item">
                    <summary>
                      <b>{s.title}</b> <code>{s.packageId}</code> <small>· {s.kind === 'local' ? '文本规则' : s.kind === 'image' ? '图像' : s.kind === 'video' ? '视频' : s.kind} · {s.description}</small>
                    </summary>
                    <pre className="cp-markdown">{s.instructions || s.description}</pre>
                  </details>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="chatlog">
        {messages.length === 0 && stream.streamed.length === 0 ? (
          <div className="cp-welcome">
            <h3>全流程创作助理已就绪</h3>
            <p>我可以直接帮你写剧本、拆分镜、建角色/场景设定、生成参考图和视频，所有产出都会落到当前项目里。你可以说：</p>
            <div className="cp-quick-prompts">
              {QUICK_PROMPTS.map((q) => (
                <button key={q} type="button" className="cp-quick-btn" disabled={closed || activeTurn} onClick={() => submitDraft(q)}>
                  {q} →
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {messages.map((message) => {
          if (message.role === 'tool') {
            return (
              <details key={message.id} className="cp-tool-note">
                <summary>工具执行记录 · {shortTime(message.createdAt)}</summary>
                <pre className="cp-code">{message.content.slice(0, 1200)}</pre>
              </details>
            );
          }
          if (message.role === 'system') return null;
          return (
            <article key={message.id} className={'bubble ' + message.role}>
              <header>
                <b>{message.role === 'user' ? '我' : 'Agent'}</b>
                <time>{shortTime(message.createdAt)}</time>
              </header>
              <p>{message.content}</p>
            </article>
          );
        })}

        {/* Live tool timeline */}
        {toolTimeline.length > 0 && !persisted ? (
          <div className="cp-toolbox" aria-label="Agent 工具调用过程">
            <div className="cp-toolbox-head">
              <span className="cp-toolbox-spark" aria-hidden="true">✦</span>
              <span>思考与执行中</span>
              <span className="cp-toolbox-progress" aria-hidden="true" />
            </div>
            {toolTimeline.map((t) => (
              <div key={t.id} className={'cp-toolrow' + (t.isError ? ' is-err' : t.done ? ' is-ok' : ' is-running')}>
                <span className="cp-toolicon">{t.isError ? '!' : t.done ? '✓' : '◌'}</span>
                <div className="cp-toolbody">
                  <div className="cp-tooltitle"><b>{t.label}</b><code>{t.toolName}</code><small>{t.isError ? '执行失败' : t.done ? '已完成' : '正在执行…'}</small></div>
                  {t.summary ? <small className="cp-toolsummary">{t.summary}</small> : null}
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {stream.streamed.length > 0 && !persisted ? (
          <article className="bubble assistant live">
            <header>
              <b>Agent</b>
              <time>{stream.streaming ? '正在写…' : '已完成'}</time>
            </header>
            <p>{stream.streamed}</p>
          </article>
        ) : null}
        {stream.streaming && !persisted && stream.streamed.length === 0 && toolTimeline.length === 0 ? (
          <p className="working">Agent 正在思考并读取项目上下文…</p>
        ) : null}

        {/* Pending paid action confirmation cards */}
        {pendingActions.length > 0 ? (
          <div className="cp-confirm-list" aria-label="待确认的生成任务">
            {pendingActions.map((a) => (
              <div key={a.id} className="cp-confirm-card">
                <div className="cp-confirm-head">
                  <BrandLogo brand={brandFromModelId(String(a.args.modelId ?? a.title))} size={28} rounded={8} />
                  <b>{a.title}</b>
                  <span className={a.status === 'executing' ? 'chip warn' : 'chip ok'}>{toolStatusText(a.status)}</span>
                </div>
                <p className="cp-confirm-summary">{a.summary}</p>
                {a.errorMessage ? <p className="error">{a.errorMessage}</p> : null}
                <div className="cp-confirm-actions">
                  <button
                    type="button"
                    className="solid"
                    disabled={decideMutation.isPending || a.status === 'executing'}
                    onClick={() => decideMutation.mutate({ actionId: a.id, decision: 'approve' })}
                  >{a.status === 'executing' ? '正在提交…' : '确认生成'}</button>
                  <button
                    type="button"
                    className="flat"
                    disabled={decideMutation.isPending || a.status === 'executing'}
                    onClick={() => decideMutation.mutate({ actionId: a.id, decision: 'cancel' })}
                  >取消</button>
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {/* Recently completed generations with preview */}
        {recentFinishedActions.filter((a) => a.status === 'executed').slice(0, 3).map((a) => {
          const result = a.result as { kind?: string; candidates?: Array<{ fileId?: string | null; status?: string }>; generationId?: string; jobId?: string; message?: string };
          const fileId = result.candidates?.find((c) => c.fileId)?.fileId ?? null;
          return (
            <div key={a.id} className="cp-done-note">
              <div className="cp-done-head"><span className="chip ok">已下发</span><b>{a.title}</b><small>{shortTime(a.updatedAt)}</small></div>
              {fileId && projectId ? (
                <MediaThumbCard projectId={projectId} fileId={fileId} kind={a.toolName === 'generate_video' ? 'video' : 'image'} />
              ) : (
                <small className="muted">{result.message ?? (result.jobId ? '后台任务 ' + result.jobId.slice(0, 8) + ' 正在执行，稍后在资产/专业模式查看成品' : '任务已在后台处理中')}</small>
              )}
            </div>
          );
        })}

        {blockedEvent ? (
          <p className="error" role="alert">
            {String((blockedEvent.payload as { message?: unknown }).message ?? '本轮被拒绝')}
          </p>
        ) : null}
        {turnError === null ? null : <p className="error" role="alert">{turnError}</p>}
        <div ref={bottom} />
      </div>

      <form
        className="composer cp-composer"
        onSubmit={(event) => {
          event.preventDefault();
          submitDraft(draft);
        }}
      >
        <div className="cp-composer-box">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submitDraft(draft);
              }
            }}
            placeholder={closed ? '在下方选择对话模型后开始聊天…' : '描述你想写的剧本、分镜或画面，Enter 发送，Shift+Enter 换行'}
            disabled={closed || activeTurn}
            rows={2}
            aria-label="对话输入"
          />
          <div className="cp-composer-bar">
            <div className="cp-composer-left">
              <div className="cp-model-wrap" ref={modelMenuRef}>
                <button
                  type="button"
                  className={'cp-model-trigger' + (modelMenuOpen ? ' is-open' : '') + (!brainModelId ? ' is-missing' : '')}
                  onClick={() => { setModelMenuOpen((v) => !v); if (!modelMenuOpen && canConfigure) void brainOptions.refetch(); }}
                  title="选择对话文本模型"
                  aria-haspopup="listbox"
                  aria-expanded={modelMenuOpen}
                >
                  <BrandLogo brand={brainModelId ? brandFromModelId(brainModelId) : 'acme'} size={18} rounded={5} />
                  <span className="cp-model-name">{brainModelId ?? '选择对话模型'}</span>
                  {brainChannelName && brainModelId ? <span className="cp-model-chan">{brainChannelName}</span> : null}
                  <svg className="cp-model-caret" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
                </button>

                {modelMenuOpen ? (
                  <div className="cp-model-menu" role="listbox" aria-label="选择对话模型">
                    <div className="cp-model-search">
                      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="7" cy="7" r="4.4" fill="none" stroke="currentColor" stroke-width="1.4" /><path d="M10.4 10.4L14 14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>
                      <input
                        ref={modelSearchRef}
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder="搜索模型或平台…"
                        aria-label="搜索对话模型"
                        onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
                      />
                    </div>
                    <div className="cp-model-list">
                      {filteredModels.length === 0 ? (
                        <div className="cp-model-empty">
                          <p>{availableModels.length === 0 ? '还没有已配置 Key 的文本模型。' : '没有匹配的模型。'}</p>
                          {availableModels.length === 0 && onOpenPanel ? (
                            <button type="button" className="flat cp-mini-btn" onClick={() => { setModelMenuOpen(false); onOpenPanel('catalog'); }}>去「模型配置」添加</button>
                          ) : null}
                        </div>
                      ) : filteredModels.map((c) => {
                        const selected = c.modelId === brainModelId;
                        return (
                          <button
                            key={c.channelId + ':' + c.modelId + ':' + c.modelVersion}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={'cp-model-opt' + (selected ? ' is-on' : '')}
                            disabled={selectBrainMutation.isPending}
                            onClick={() => { setModelMenuOpen(false); selectBrainMutation.mutate({ channelId: c.channelId, modelId: c.modelId }); }}
                          >
                            <BrandLogo brand={brandFromModelId(c.modelId)} size={22} rounded={6} />
                            <span className="cp-model-opt-text">
                              <b>{c.modelId}</b>
                              <small>{c.channelName}{c.alreadyConfigured ? ' · 当前使用' : ''}</small>
                            </span>
                            {selected ? (
                              <svg className="cp-model-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.4l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                    {canConfigure ? (
                      <div className="cp-model-foot">
                        <button type="button" className="cp-model-custom-toggle" onClick={() => setShowCustomModel((v) => !v)}>
                          {showCustomModel ? '收起手动填写' : '手动填写模型 ID'}
                        </button>
                        {showCustomModel ? (
                          <div className="cp-model-custom">
                            <select value={effectiveChannelId} onChange={(e) => setBrainChannelId(e.target.value)} aria-label="选择渠道">
                              {availableModels.map((c) => (
                                <option key={c.channelId + ':' + c.modelId} value={c.channelId}>{c.channelName}</option>
                              ))}
                            </select>
                            <input
                              value={brainModelText}
                              onChange={(e) => setBrainModelText(e.target.value)}
                              placeholder="如 deepseek-chat / doubao-seed-1-6"
                              onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
                            />
                            <button
                              type="button"
                              className="solid"
                              disabled={selectBrainMutation.isPending || !effectiveChannelId || !brainModelText.trim()}
                              onClick={() => selectBrainMutation.mutate({ channelId: effectiveChannelId, modelId: brainModelText.trim() })}
                            >{selectBrainMutation.isPending ? '配置中…' : '设为大脑'}</button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {canConfigure ? (
                <label
                  className={'cp-switch' + (planning?.autoApprovePaid === true ? ' is-on' : '')}
                  title="开启后 Agent 调用生图/生视频不再逐次询问确认，直接在电脑后台执行"
                >
                  <input
                    type="checkbox"
                    checked={planning?.autoApprovePaid === true}
                    disabled={autoApproveMutation.isPending}
                    onChange={(e) => autoApproveMutation.mutate(e.target.checked)}
                  />
                  <span className="cp-switch-track" aria-hidden="true"><span className="cp-switch-thumb" /></span>
                  <span>付费免确认</span>
                </label>
              ) : null}
            </div>

            <div className="cp-composer-right">
              <button
                type="button"
                className={'cp-icon-btn' + (openDocTab ? ' is-on' : '')}
                onClick={() => setOpenDocTab((cur) => (cur ? null : 'guide'))}
                title="工具与 Skill 文档"
                aria-label="工具与 Skill 文档"
              >
                <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H9v12H5.5A1.5 1.5 0 0 1 4 14.5zM16 5.5A1.5 1.5 0 0 0 14.5 4H11v12h3.5a1.5 1.5 0 0 0 1.5-1.5z" /></svg>
              </button>
              {activeTurn && runningTurnId !== null ? (
                <button type="button" className="flat cp-stop-btn" onClick={() => cancel.mutate({ id: runningTurnId } as Turn)} disabled={cancel.isPending}>
                  停止
                </button>
              ) : null}
              <button
                className="cp-send-btn"
                type="submit"
                disabled={closed || send.isPending || activeTurn || draft.trim().length === 0}
                aria-label={activeTurn ? '思考中' : '发送'}
                title={activeTurn ? '思考中…' : '发送'}
              >
                {activeTurn ? (
                  <span className="cp-send-spin" aria-hidden="true" />
                ) : (
                  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 15V5M5 9.5L10 4.5l5 5" /></svg>
                )}
              </button>
            </div>
          </div>
        </div>
        <div className="cp-composer-meta">
          <span className={closed ? 'warn' : 'muted'}>{statusLine}</span>
          {!canConfigure ? <span className="muted">请联系管理员在「模型配置」中添加并设置对话模型。</span> : null}
        </div>
      </form>
    </section>
  );
}
