import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { useConversationEvents, useMessages } from '../lib/useConversation';
import type { AgentActionRequest, PlanningEnvelope, Turn } from '../lib/types';
import { createChatClientIdStore } from '../lib/chatClientId';
import { isChatBrainCandidate } from '../lib/modelSetup';
import { useStudio } from '../state/store';
import { BrandLogo, brandFromModelId } from './BrandLogo';
import { Markdown } from './Markdown';
import { MediaView } from './MediaView';
import { ScreenplayFlowCard } from './ScreenplayFlowCard';

interface ChatPanelProps {
  conversationId: string;
  planning: PlanningEnvelope | undefined;
  projectId?: string | undefined;
  isAdmin?: boolean | undefined;
  onOpenPanel?: ((panel: 'catalog' | 'script' | 'pro' | 'cut' | 'assets') => void) | undefined;
  /** Tighter paddings and narrower bubbles for split-screen embedding in video pages. */
  compact?: boolean;
}

const QUICK_PROMPTS = [
  '帮我写第一集短剧剧本并直接保存到编剧，再拆成 6 个分镜',
  '为项目创建 2 个主要角色设定（外貌、服装、性格），并放入资产库',
  '先读一下角色设定 Skill 规范，按规范给主角生成 1 张正面定妆参考图',
  '把第 1 镜按分镜构图 Skill 生成首帧图，画面要有电影感',
  '你是什么模型？你能帮我配置一个新渠道吗？',
];

const CONFIG_TOOL_NAMES = new Set([
  'configure_provider_channel', 'enable_model_capability', 'set_agent_brain_model', 'update_agent_settings',
]);


function toolStatusText(status: AgentActionRequest['status'], isConfig: boolean): string {
  if (status === 'pending') return '待你确认';
  if (status === 'executing') return '正在提交…';
  if (status === 'executed') return isConfig ? '已执行' : '已下发执行';
  if (status === 'failed') return '执行失败';
  return '已取消';
}

function toolBrandText(action: AgentActionRequest): string {
  const model = typeof action.args.modelId === 'string' ? action.args.modelId : '';
  if (model) return model;
  if (typeof action.args.name === 'string' && action.args.name) return action.args.name;
  if (typeof action.args.channelId === 'string') return action.args.channelId;
  return action.title;
}

function needsCredential(action: AgentActionRequest): boolean {
  return action.toolName === 'configure_provider_channel' && (action.args.needApiKey === true || action.args.updateKey === true);
}

interface GenerationReady {
  fileId: string;
  mediaObjectId?: string | null;
}

/** Polls a running image/video generation until it produces ready project files, then renders them. */
function GenerationResultView({ projectId, action }: { projectId: string; action: AgentActionRequest }): JSX.Element {
  const result = action.result as {
    kind?: string; generationId?: string; jobId?: string; fileId?: string | null;
    candidates?: Array<{ fileId?: string | null; status?: string }>; message?: string;
  };
  const kind: 'image' | 'video' = action.toolName === 'generate_video' || result.kind === 'video' ? 'video' : 'image';
  const directFileIds: string[] = [];
  if (typeof result.fileId === 'string' && result.fileId) directFileIds.push(result.fileId);
  if (Array.isArray(result.candidates)) {
    for (const c of result.candidates) if (c && typeof c.fileId === 'string' && c.fileId) directFileIds.push(c.fileId);
  }
  const generationId = typeof result.generationId === 'string' ? result.generationId : null;
  const jobId = typeof result.jobId === 'string' ? result.jobId : null;
  const shouldPoll = directFileIds.length === 0 && (generationId !== null || jobId !== null);

  const statusQuery = useQuery({
    queryKey: ['generation-status', projectId, generationId ?? '', jobId ?? ''],
    queryFn: async () => api.generationStatus(projectId, {
      ...(generationId ? { generationId } : {}),
      ...(jobId ? { jobId } : {}),
    }),
    enabled: shouldPoll,
    refetchInterval: (q) => {
      const st = q.state.data?.status;
      return st === 'succeeded' || st === 'failed' || st === 'partial' ? false : 2500;
    },
  });

  const readyFiles: GenerationReady[] = useMemo(() => {
    if (directFileIds.length > 0) return directFileIds.map((fileId) => ({ fileId }));
    const q = statusQuery.data;
    if (!q) return [];
    const list: GenerationReady[] = [];
    if (Array.isArray(q.readyFiles)) {
      for (const f of q.readyFiles) if (f && typeof f.fileId === 'string' && f.fileId) list.push({ fileId: f.fileId, mediaObjectId: f.mediaObjectId ?? null });
    }
    return list;
  }, [directFileIds.length, result.generationId, result.jobId, statusQuery.data]);

  const failed = statusQuery.data?.status === 'failed';
  if (readyFiles.length > 0) {
    return (
      <div className={'cp-generations' + (kind === 'video' ? ' is-video' : '')}>
        {readyFiles.map((f) => (
          <MediaView
            key={f.fileId}
            projectId={projectId}
            fileId={f.fileId}
            kind={kind}
            className={kind === 'video' ? 'cp-media-video' : 'cp-media-image'}
            alt={action.title}
          />
        ))}
      </div>
    );
  }
  if (failed) {
    return <small className="muted cp-gen-status cp-gen-failed">生成失败：{String(statusQuery.data?.errorMessage ?? statusQuery.data?.errorCode ?? '未知错误')}</small>;
  }
  return (
    <small className="muted cp-gen-status">
      <span className="cp-gen-spin" aria-hidden="true" />
      {shouldPoll ? '后台生成中，完成后会自动在这里显示' : (result.message ?? '任务已在后台处理中')}
    </small>
  );
}

function ActionCard({ action, projectId, decide, busy, onCancelOnly }: {
  action: AgentActionRequest;
  projectId: string | undefined;
  decide: (input: { actionId: string; decision: 'approve' | 'cancel'; credential?: string }) => void;
  busy: boolean;
  onCancelOnly?: boolean;
}): JSX.Element {
  const isConfig = CONFIG_TOOL_NAMES.has(action.toolName);
  const wantsKey = needsCredential(action);
  const [credential, setCredential] = useState('');
  const [revealKey, setRevealKey] = useState(false);
  const pending = action.status === 'pending' || action.status === 'executing';
  const approveDisabled = busy || action.status === 'executing' || (wantsKey && credential.trim().length < 8);

  if (onCancelOnly) {
    return (
      <div className="cp-done-note">
        <div className="cp-done-head">
          <span className="chip neutral">已取消</span>
          <b>{action.title}</b>
          <small>{shortTime(action.updatedAt)}</small>
        </div>
      </div>
    );
  }

  return (
    <div className={'cp-confirm-card' + (isConfig ? ' is-config' : '')}>
      <div className="cp-confirm-head">
        <BrandLogo brand={brandFromModelId(toolBrandText(action))} size={28} rounded={8} />
        <b>{action.title}</b>
        <span className={'chip ' + (action.status === 'failed' ? 'warn' : action.status === 'executed' ? 'ok' : 'neutral')}>
          {toolStatusText(action.status, isConfig)}
        </span>
      </div>
      <p className="cp-confirm-summary">{action.summary}</p>
      {wantsKey && pending ? (
        <div className="cp-key-field">
          <label htmlFor={'cred-' + action.id}>
            API Key（仅用于加密保存，不会显示在对话记录里，也不会发给模型）
          </label>
          <div className="cp-key-input-row">
            <input
              id={'cred-' + action.id}
              type={revealKey ? 'text' : 'password'}
              value={credential}
              autoComplete="off"
              spellCheck={false}
              placeholder="粘贴平台 API Key，例如 sk-…"
              onChange={(e) => setCredential(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
            />
            <button type="button" className="flat cp-mini-btn" onClick={() => setRevealKey((v) => !v)}>
              {revealKey ? '隐藏' : '显示'}
            </button>
          </div>
          {credential.trim().length > 0 && credential.trim().length < 8 ? <small className="warn">密钥长度至少 8 位</small> : null}
        </div>
      ) : null}
      {action.errorMessage ? <p className="error">{action.errorMessage}</p> : null}
      {pending ? (
        <div className="cp-confirm-actions">
          <button
            type="button"
            className="solid"
            disabled={approveDisabled}
            onClick={() => {
              decide({ actionId: action.id, decision: 'approve', ...(wantsKey && credential.trim() ? { credential: credential.trim() } : {}) });
              setCredential('');
            }}
          >
            {action.status === 'executing' ? '正在提交…' : isConfig ? '确认执行' : '确认生成'}
          </button>
          <button
            type="button"
            className="flat"
            disabled={busy || action.status === 'executing'}
            onClick={() => decide({ actionId: action.id, decision: 'cancel' })}
          >取消</button>
        </div>
      ) : null}
      {action.status === 'executed' && !isConfig && projectId ? (
        <GenerationResultView projectId={projectId} action={action} />
      ) : null}
      {action.status === 'executed' && isConfig ? (
        <small className="muted">已完成配置。可以继续对话检查渠道或切换模型。</small>
      ) : null}
    </div>
  );
}

export function ChatPanel({ conversationId, planning, projectId, isAdmin, onOpenPanel, compact }: ChatPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const activeTurn = activeTurnId !== null;
  const { messages } = useMessages(conversationId);
  const turnsQuery = useQuery({
    queryKey: ['turns', conversationId],
    queryFn: async () => api.turns(conversationId),
    enabled: conversationId !== '',
    refetchInterval: activeTurn ? 1500 : 4000,
  });
  const turnsById = useMemo(() => new Map((turnsQuery.data?.turns ?? []).map((t) => [t.id, t])), [turnsQuery.data]);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ turnId: string; text: string } | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [openDocTab, setOpenDocTab] = useState<'guide' | 'tools' | 'skills' | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [brainChannelId, setBrainChannelId] = useState('');
  const [brainModelText, setBrainModelText] = useState('');
  const [showCustomModel, setShowCustomModel] = useState(false);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const stream = useConversationEvents(conversationId, activeTurn, activeTurnId);
  const bottom = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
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
  const actionsById = useMemo(() => new Map(actions.map((a) => [a.id, a])), [actions]);
  const pendingActions = useMemo(() => actions.filter((a) => a.status === 'pending' || a.status === 'executing').reverse(), [actions]);

  // Action ids that are already rendered inline under a message card.
  const inlineActionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of messages) {
      const cards = m.contentJson && Array.isArray((m.contentJson as { cards?: unknown }).cards) ? ((m.contentJson as { cards?: Array<Record<string, unknown>> }).cards ?? []) : [];
      for (const c of cards) if (c && c.type === 'action_card' && typeof c.actionId === 'string') ids.add(c.actionId);
    }
    return ids;
  }, [messages]);
  const orphanPending = useMemo(() => pendingActions.filter((a) => !inlineActionIds.has(a.id)), [pendingActions, inlineActionIds]);

  const availableModels = useMemo(() => (brainOptions.data?.candidates ?? []).filter((c) => c.hasKey && isChatBrainCandidate(c)), [brainOptions.data]);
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
    mutationFn: async ({ actionId, decision, credential }: { actionId: string; decision: 'approve' | 'cancel'; credential?: string }) =>
      api.decideConversationAction(conversationId, actionId, decision, credential),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['conversation-actions', conversationId] });
      await queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      await queryClient.invalidateQueries({ queryKey: ['budget'] });
      await queryClient.invalidateQueries({ queryKey: ['admin-agent-model-options'] });
    },
    onError: (err: unknown) => setTurnError(err instanceof ApiError ? err.message : '操作失败'),
  });

  const send = useMutation({
    mutationFn: async (text: string) => api.sendMessage(conversationId, clientIdsRef.current.idFor(conversationId, text), text),
    onSuccess: (res) => {
      clientIdsRef.current.ack(conversationId, draft);
      setDraft('');
      setActiveTurnId(res.turn.id);
      setTurnError(null);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
    },
    onError: (error: unknown) => {
      setActiveTurnId(null);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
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
      setActiveTurnId(null);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
    },
  });

  const invalidateProjectWorkspaces = async (): Promise<void> => {
    const keys: Array<{ queryKey: unknown[] }> = [
      { queryKey: ['messages', conversationId] },
      { queryKey: ['turns', conversationId] },
      { queryKey: ['plans', conversationId] },
      { queryKey: ['planning', conversationId] },
      { queryKey: ['conversation-actions', conversationId] },
      { queryKey: ['pro-shots'] },
      { queryKey: ['shots'] },
      { queryKey: ['script'] },
      { queryKey: ['scripts'] },
      { queryKey: ['script-revisions'] },
      { queryKey: ['assets'] },
      { queryKey: ['cut'] },
      { queryKey: ['video-takes'] },
      { queryKey: ['cut-media-objects'] },
      { queryKey: ['project-media-objects'] },
      { queryKey: ['renders'] },
    ];
    await Promise.all(keys.map((k) => queryClient.invalidateQueries({ queryKey: k.queryKey })));
  };

  const retryTurnMutation = useMutation({
    mutationFn: async (input: { turnId: string; text?: string; mode: 'retry' | 'edit' }) =>
      input.mode === 'edit'
        ? api.editAndResendTurn(conversationId, input.turnId, { text: input.text ?? '', clientMessageId: `edit-${input.turnId}-${Date.now()}` })
        : api.retryTurn(conversationId, input.turnId, { ...(input.text !== undefined ? { text: input.text } : {}), clientMessageId: `retry-${input.turnId}-${Date.now()}` }),
    onSuccess: async (res) => {
      setEditing(null);
      setTurnError(null);
      setActiveTurnId(res.turn.id);
      clientIdsRef.current.ack(conversationId, draft);
      await invalidateProjectWorkspaces();
    },
    onError: (err: unknown) => {
      setActiveTurnId(null);
      setTurnError(err instanceof Error ? err.message : '重新生成失败');
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
    },
  });

  // Cross-component prompt requests (e.g. "让 AI 帮我写粗剪" inside the video edit workspace).
  const pendingChatPrompt = useStudio((s) => s.pendingChatPrompt);
  const clearPendingChatPrompt = useStudio((s) => s.clearPendingChatPrompt);
  const handledPromptNonce = useRef<number>(0);
  useEffect(() => {
    if (!pendingChatPrompt || pendingChatPrompt.nonce === handledPromptNonce.current) return;
    handledPromptNonce.current = pendingChatPrompt.nonce;
    clearPendingChatPrompt();
    if (pendingChatPrompt.autoSend) {
      if (!closed && !activeTurn && !send.isPending) {
        send.mutate(pendingChatPrompt.text);
      } else {
        setDraft(pendingChatPrompt.text);
      }
    } else {
      setDraft(pendingChatPrompt.text);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingChatPrompt?.nonce]);

  // Reset active turn when switching conversations.
  useEffect(() => { setActiveTurnId(null); }, [conversationId]);

  // Adopt an in-flight turn on mount / page refresh so streaming & progress survive reloads.
  useEffect(() => {
    if (activeTurnId !== null) return;
    const list = turnsQuery.data?.turns ?? [];
    const running = [...list].reverse().find((t) => t.status === 'queued' || t.status === 'running');
    if (running) setActiveTurnId(running.id);
  }, [turnsQuery.data, activeTurnId]);

  const lastTurnEvents = stream.currentTurnEvents;
  const settledByEvents = activeTurnId !== null && lastTurnEvents.some((e) =>
    e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked'
  );
  const settledByTurnRecord = activeTurnId !== null && (turnsQuery.data?.turns ?? []).some((t) =>
    t.id === activeTurnId && (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled')
  );
  const settled = activeTurnId !== null && (settledByEvents || settledByTurnRecord);

  useEffect(() => {
    if (!activeTurnId || !settled) return;
    setActiveTurnId(null);
    void invalidateProjectWorkspaces();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTurnId, settled]);

  // Refresh project workbenches (script, shots, rough cut, video takes) as soon as a project-mutating
  // tool finishes executing, even mid-turn, so split-screen workspaces update live.
  const handledToolResultsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    let sawMutatingResult = false;
    for (const e of stream.events) {
      if (e.type !== 'tool_result' && e.type !== 'action_decided') continue;
      if (handledToolResultsRef.current.has(e.id)) continue;
      handledToolResultsRef.current.add(e.id);
      const toolName = String((e.payload as { toolName?: unknown }).toolName ?? '');
      const isReadOnly = toolName === 'read_project_context' || toolName === 'list_shots' || toolName === 'list_assets'
        || toolName === 'list_media_objects' || toolName === 'list_skills' || toolName === 'read_skill_doc'
        || toolName === 'list_provider_channels' || toolName === 'get_agent_self_config' || toolName === 'check_generation_status';
      if (e.type === 'action_decided' || !isReadOnly) sawMutatingResult = true;
    }
    if (sawMutatingResult) {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ['pro-shots'] }),
        queryClient.invalidateQueries({ queryKey: ['shots'] }),
        queryClient.invalidateQueries({ queryKey: ['cut'] }),
        queryClient.invalidateQueries({ queryKey: ['video-takes'] }),
        queryClient.invalidateQueries({ queryKey: ['script'] }),
        queryClient.invalidateQueries({ queryKey: ['scripts'] }),
        queryClient.invalidateQueries({ queryKey: ['script-revisions'] }),
        queryClient.invalidateQueries({ queryKey: ['assets'] }),
        queryClient.invalidateQueries({ queryKey: ['cut-media-objects'] }),
        queryClient.invalidateQueries({ queryKey: ['project-media-objects'] }),
      ]);
    }
  }, [stream.events, queryClient]);

  useEffect(() => {
    const logEl = logRef.current;
    if (logEl) {
      const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 240;
      if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
    }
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
    if (editing) {
      if (!retryTurnMutation.isPending) retryTurnMutation.mutate({ turnId: editing.turnId, text: t, mode: 'edit' });
      return;
    }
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
    <section className={'chat cp-chat' + (compact ? ' is-compact' : '')} aria-label={compact ? '项目 AI 助手对话' : '普通模式对话'}>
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
                  <li><b>认识自己、配置模型与渠道</b>：Agent 知道自己当前的大脑模型和渠道；管理员可在对话里让它发现上游模型、添加渠道、启用图文/视频能力或切换大脑模型（确认卡安全输入 API Key，密钥不会进入聊天记录）。</li>
                  <li><b>剧本创作与修订</b>：说「帮我写第 1 集悬疑短剧剧本并保存」，Agent 调用 save_script 写入正式剧本并在对话中渲染专业剧本流程看板 → 到顶部「<b>编剧</b>」页查看。</li>
                  <li><b>拆镜分镜</b>：说「按剧本拆成 8 个分镜，标明景别和运镜」，Agent 调用 create_shots 创建正式分镜 → 到「<b>视频制作</b>」「<b>视频编辑</b>」查看镜头并生成视频。</li>
                  <li><b>角色 / 场景设定</b>：说「建 3 个角色设定并生成定妆照」，Agent 先建资产卡片（「资产」页可见），再按角色多视图 Skill 规范写提示词生图。</li>
                  <li><b>生图与视频</b>：默认每次会弹出<b>确认卡</b>（点击「确认生成」才调用上游）；生成完成后图片和视频会直接渲染在对话里。</li>
                  <li><b>多模型协作</b>：Agent 可用 call_text_model 请另一个文本模型帮它审稿、翻译或扩写提示词。</li>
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
                    <Markdown content={s.instructions || s.description} className="cp-markdown-md" />
                  </details>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="chatlog" ref={logRef}>
        {messages.length === 0 && stream.streamed.length === 0 ? (
          <div className="cp-welcome">
            <h3>全流程创作助理已就绪</h3>
            <p>我可以直接帮你写剧本、拆分镜、建角色/场景设定、生成参考图和视频、调用其他模型协作；管理员还能让我自主配置渠道、启用模型和切换大脑模型。你可以说：</p>
            <div className="cp-quick-prompts">
              {QUICK_PROMPTS.map((q) => (
                <button key={q} type="button" className="cp-quick-btn" disabled={closed || activeTurn} onClick={() => submitDraft(q)}>
                  {q} →
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {(() => {
          const renderedTurns = new Set<string>();
          const nodes: JSX.Element[] = [];
          const renderFailedTurnCard = (turn: Turn, key: string) => (
            <div key={key} className="cp-failure-card" role="alert" data-testid="turn-failed-card" data-turn-id={turn.id}>
              <div className="cp-failure-head">
                <span className="cp-failure-icon" aria-hidden="true">!</span>
                <b>{turn.status === 'cancelled' ? '本轮已停止生成' : turn.status === 'failed' && turn.errorCode === 'TURN_TIMEOUT' ? '本轮响应超时' : '本轮生成失败，未产生完整回复'}</b>
                <span className="chip warn">{turn.errorCode ?? turn.status}</span>
              </div>
              <p className="cp-failure-msg">
                {turn.status === 'cancelled'
                  ? '你可以修改问题后重新发送，或直接重试本轮。'
                  : (turn.errorMessage ?? '模型服务未返回有效内容。常见原因：渠道 Base URL 缺少 /v1、API Key 失效或上游限流。')}
              </p>
              <div className="cp-failure-actions">
                <button
                  type="button"
                  className="solid cp-retry-btn"
                  data-testid="retry-turn-btn"
                  disabled={retryTurnMutation.isPending || activeTurn}
                  onClick={() => retryTurnMutation.mutate({ turnId: turn.id, mode: 'retry' })}
                >
                  {retryTurnMutation.isPending ? '正在重新生成…' : '↻ 重试本条'}
                </button>
                <button
                  type="button"
                  className="flat"
                  disabled={retryTurnMutation.isPending || activeTurn}
                  onClick={() => {
                    setEditing({ turnId: turn.id, text: turn.text });
                    setDraft(turn.text);
                  }}
                >
                  ✎ 编辑问题后重发
                </button>
                <button type="button" className="flat cp-link-btn" onClick={() => onOpenPanel?.('catalog')}>
                  检查模型配置
                </button>
              </div>
            </div>
          );

          for (const message of messages) {
            if (message.role === 'tool') {
              nodes.push(
                <details key={message.id} className="cp-tool-note">
                  <summary>工具执行记录 · {shortTime(message.createdAt)}</summary>
                  <pre className="cp-code">{message.content.slice(0, 1200)}</pre>
                </details>
              );
              continue;
            }
            if (message.role === 'system') continue;
            const turn = message.turnId ? turnsById.get(message.turnId) : undefined;
            const isLastAssistantOfTurn = message.role === 'assistant' && message.turnId !== null
              && !messages.some((m) => m.role === 'assistant' && m.turnId === message.turnId && m.seq > message.seq);
            const cards = message.contentJson && Array.isArray((message.contentJson as { cards?: unknown }).cards)
              ? ((message.contentJson as { cards?: Array<Record<string, unknown>> }).cards ?? [])
              : [];
            const partialFlag = Boolean((message.contentJson as { partial?: unknown } | undefined)?.partial);
            nodes.push(
              <div key={message.id} className={'cp-msg-wrap ' + message.role}>
                <article className={'bubble ' + message.role + (cards.length > 0 ? ' has-cards' : '') + (partialFlag ? ' is-partial' : '')}>
                  <header>
                    <b>{message.role === 'user' ? '我' : 'Agent'}</b>
                    <time>{partialFlag ? '部分输出（本轮中断） · ' : ''}{shortTime(message.createdAt)}</time>
                  </header>
                  {message.role === 'assistant'
                    ? <Markdown content={message.content} />
                    : <p className="cp-user-text">{message.content}</p>}
                  {cards.length > 0 ? (
                    <div className="cp-msg-cards">
                      {cards.map((c, idx) => {
                        if (c.type === 'screenplay_flow') {
                          return (
                            <ScreenplayFlowCard
                              key={message.id + '-sf-' + idx}
                              card={c}
                              projectId={projectId}
                              onOpenPanel={onOpenPanel}
                              onQuickPrompt={submitDraft}
                              busy={closed || activeTurn}
                            />
                          );
                        }
                        if (c.type === 'action_card' && typeof c.actionId === 'string') {
                          const action = actionsById.get(c.actionId);
                          if (!action || action.status === 'cancelled') return null;
                          return (
                            <ActionCard
                              key={message.id + '-act-' + action.id}
                              action={action}
                              projectId={projectId}
                              decide={decideMutation.mutate}
                              busy={decideMutation.isPending}
                            />
                          );
                        }
                        return null;
                      })}
                    </div>
                  ) : null}
                </article>
                {message.turnId && turn && turn.status !== 'queued' && turn.status !== 'running' ? (
                  <div className={'cp-msg-actions ' + message.role}>
                    {message.role === 'user' ? (
                      <>
                        <button
                          type="button"
                          className="cp-msg-act-btn"
                          data-testid="edit-message-btn"
                          disabled={activeTurn || retryTurnMutation.isPending}
                          title="编辑这条消息并从这条重新生成后续回复"
                          onClick={() => {
                            setEditing({ turnId: turn.id, text: turn.text });
                            setDraft(turn.text);
                            window.setTimeout(() => { const el = document.querySelector<HTMLTextAreaElement>('.cp-composer textarea'); el?.focus(); }, 40);
                          }}
                        >
                          ✎ 编辑
                        </button>
                        <button
                          type="button"
                          className="cp-msg-act-btn"
                          data-testid="message-retry-btn"
                          disabled={activeTurn || retryTurnMutation.isPending}
                          title="用同样的问题重新生成"
                          onClick={() => retryTurnMutation.mutate({ turnId: turn.id, mode: 'retry' })}
                        >
                          ↻ 重试
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="cp-msg-act-btn"
                        data-testid="regenerate-assistant-btn"
                        disabled={activeTurn || retryTurnMutation.isPending}
                        title="重新生成本条回答（从其对应的问题重新推理）"
                        onClick={() => retryTurnMutation.mutate({ turnId: turn.id, mode: 'retry' })}
                      >
                        ↻ 重新生成
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            );
            if (isLastAssistantOfTurn && turn && (turn.status === 'failed' || turn.status === 'cancelled') && turn.id && !renderedTurns.has(turn.id)) {
              renderedTurns.add(turn.id);
              nodes.push(renderFailedTurnCard(turn, message.id + '-failed'));
            }
          }

          // Failed / cancelled turns that never produced an assistant message (the "silent nothing happens" case).
          const activeTurnsList = turnsQuery.data?.turns ?? [];
          const lastTurn = activeTurnsList[activeTurnsList.length - 1];
          if (lastTurn && (lastTurn.status === 'failed' || lastTurn.status === 'cancelled') && !renderedTurns.has(lastTurn.id)) {
            nodes.push(renderFailedTurnCard(lastTurn, 'trailing-failed-' + lastTurn.id));
          }
          return nodes;
        })()}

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
            <Markdown content={stream.streamed} />
          </article>
        ) : null}
        {stream.streaming && !persisted && stream.streamed.length === 0 && toolTimeline.length === 0 ? (
          <p className="working">Agent 正在思考并读取项目上下文…</p>
        ) : null}

        {/* Pending confirmation cards not attached to a persisted message */}
        {orphanPending.length > 0 ? (
          <div className="cp-confirm-list" aria-label="待确认的生成或配置任务">
            {orphanPending.map((a) => (
              <ActionCard key={a.id} action={a} projectId={projectId} decide={decideMutation.mutate} busy={decideMutation.isPending} />
            ))}
          </div>
        ) : null}

        {(() => {
          const failedEv = [...lastTurnEvents].reverse().find((e) => e.type === 'turn_failed');
          if (!failedEv || !activeTurn) return null;
          const failedId = failedEv.turnId ?? String(failedEv.payload.turnId ?? '');
          const known = turnsById.get(failedId);
          if (known) return null; // persisted card below already covers it once turns refresh
          const errCode = String(failedEv.payload.errorCode ?? 'PLANNING_UPSTREAM_ERROR');
          const msg = String(failedEv.payload.message ?? (errCode === 'TURN_TIMEOUT' ? '本轮响应超时，请重试。' : '模型服务连接中断或未返回结果。请点下方重试，或检查渠道 Base URL 是否包含 /v1。'));
          return (
            <div className="cp-failure-card" role="alert" data-testid="turn-failed-card-live">
              <div className="cp-failure-head">
                <span className="cp-failure-icon" aria-hidden="true">!</span>
                <b>本轮生成失败</b>
                <span className="chip warn">{errCode}</span>
              </div>
              <p className="cp-failure-msg">{msg}</p>
              <div className="cp-failure-actions">
                {runningTurnId ? (
                  <button type="button" className="solid cp-retry-btn" disabled={retryTurnMutation.isPending} onClick={() => retryTurnMutation.mutate({ turnId: runningTurnId, mode: 'retry' })}>↻ 重试本条</button>
                ) : null}
                <button type="button" className="flat" onClick={() => onOpenPanel?.('catalog')}>检查模型配置</button>
              </div>
            </div>
          );
        })()}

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
        {editing ? (
          <div className="cp-editing-banner" role="status">
            <span>正在编辑并重发这条消息（发送后本条之后的旧回复将被替换为新分支）</span>
            <button type="button" className="flat cp-mini-btn" onClick={() => { setEditing(null); setDraft(''); }}>取消编辑</button>
          </div>
        ) : null}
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
                  <svg className="cp-model-caret" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </button>

                {modelMenuOpen ? (
                  <div className="cp-model-menu" role="listbox" aria-label="选择对话模型">
                    <div className="cp-model-search">
                      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="7" cy="7" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M10.4 10.4L14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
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
                              <svg className="cp-model-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.4l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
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
                <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H9v12H5.5A1.5 1.5 0 0 1 4 14.5zM16 5.5A1.5 1.5 0 0 0 14.5 4H11v12h3.5a1.5 1.5 0 0 0 1.5-1.5z" /></svg>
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
                  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 15V5M5 9.5L10 4.5l5 5" /></svg>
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
