import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { useConversationEvents, useMessages } from '../lib/useConversation';
import type { AgentActionRequest, PlanningEnvelope, Turn } from '../lib/types';
import { createChatClientIdStore } from '../lib/chatClientId';
import { resolveActiveTurn, markTurnTerminalInCache } from '../lib/chatTurnState';
import { buildTurnTraceFromEvents, buildTurnTraceFromMessage, summarizeTurnTrace, type TurnTrace } from '../lib/chatTimeline';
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

const CHEVRON_RIGHT = (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3.5l4.5 4.5L6 12.5" /></svg>
);

/**
 * Codex-style collapsible thinking & tool summary.
 * Collapsed by default in BOTH running and settled states so the transcript stays clean.
 */
function TurnTraceDisclosure({ trace, turn, compact }: { trace: TurnTrace; turn?: Turn | null; compact?: boolean }): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const summary = summarizeTurnTrace(trace, turn);
  if (!summary.headline && !summary.hasDetails) return null;
  const canExpand = summary.hasDetails;
  const toolRows = trace.tools;

  return (
    <div className={'cp-trace' + (summary.running ? ' is-running' : '') + (compact ? ' is-compact' : '')} data-testid="turn-trace">
      <button
        type="button"
        className="cp-trace-toggle"
        aria-expanded={canExpand ? open : undefined}
        disabled={!canExpand}
        onClick={() => canExpand && setOpen((v) => !v)}
      >
        {summary.running ? (
          <span className="cp-trace-pulse" aria-hidden="true" />
        ) : (
          <svg className="cp-trace-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.6" /><path d="M8 5v3.2l2 1.3" /></svg>
        )}
        <span className={'cp-trace-headline' + (summary.running ? ' is-shimmer' : '')}>{summary.headline}</span>
        {summary.hint ? <span className="cp-trace-hint">{summary.hint}</span> : null}
        {canExpand ? <span className={'cp-trace-chevron' + (open ? ' is-open' : '')}>{CHEVRON_RIGHT}</span> : null}
      </button>
      {open && canExpand ? (
        <div className="cp-trace-details">
          {trace.reasoning.trim() ? (
            <div className="cp-trace-section">
              <div className="cp-trace-section-title">思考过程</div>
              <div className="cp-trace-reasoning">{trace.reasoning.trim()}</div>
            </div>
          ) : null}
          {toolRows.length > 0 ? (
            <div className="cp-trace-section">
              <div className="cp-trace-section-title">工具调用（{toolRows.length}）</div>
              <ul className="cp-trace-tools">
                {toolRows.map((t) => (
                  <li key={t.id} className={'cp-trace-tool' + (t.isError ? ' is-err' : '') + (t.running ? ' is-running' : '')}>
                    <span className="cp-trace-tool-icon" aria-hidden="true">{t.running ? '…' : t.isError ? '!' : '✓'}</span>
                    <div className="cp-trace-tool-main">
                      <div className="cp-trace-tool-head">
                        <b>{t.label}</b>
                        <small>{t.running ? '执行中' : t.isError ? '失败' : '已完成'}</small>
                      </div>
                      {t.summary ? <pre className="cp-trace-tool-summary">{formatToolSummary(t.summary)}</pre> : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function CopyIconButton({ text }: { text: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="cp-msg-act-btn cp-msg-icon-btn"
      title={copied ? '已复制' : '复制内容'}
      aria-label={copied ? '已复制' : '复制内容'}
      onClick={() => {
        const fallback = (): void => {
          const ta = document.createElement('textarea');
          ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); } catch { /* ignore */ }
          document.body.removeChild(ta);
        };
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(fallback);
        else fallback();
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      }}
    >
      {copied ? (
        <svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 9.5l3.2 3.2L14.5 5" /></svg>
      ) : (
        <svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="6" y="6" width="8.5" height="9" rx="1.6" /><path d="M12 6V4.8A1.3 1.3 0 0 0 10.7 3.5H4.8A1.3 1.3 0 0 0 3.5 4.8v6.4A1.3 1.3 0 0 0 4.8 12.5H6" /></svg>
      )}
    </button>
  );
}

function formatToolSummary(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try { return JSON.stringify(JSON.parse(s), null, 2); } catch { /* plain text */ }
  }
  return s;
}

export function ChatPanel({ conversationId, planning, projectId, isAdmin, onOpenPanel, compact }: ChatPanelProps): JSX.Element {
  const queryClient = useQueryClient();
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
  const logRef = useRef<HTMLDivElement>(null);
  const clientIdsRef = useRef(createChatClientIdStore());
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Monotonic settled state: once a turn is terminal (from event log OR turn record OR cancel click),
  // its id enters these refs/sets and can NEVER become active again.
  const [pendingTurn, setPendingTurn] = useState<{ id: string; createdAtMs: number } | null>(null);
  const [settledIds, setSettledIds] = useState<ReadonlySet<string>>(() => new Set());
  const settledIdsRef = useRef<Set<string>>(new Set());
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [recentCompletedId, setRecentCompletedId] = useState<string | null>(null);

  const { messages } = useMessages(conversationId);
  const turnsQuery = useQuery({
    queryKey: ['turns', conversationId],
    queryFn: async () => api.turns(conversationId),
    enabled: conversationId !== '',
    refetchInterval: (q) => { const list = q.state.data?.turns ?? []; return pendingTurn !== null || list.some((t: Turn) => t.status === 'queued' || t.status === 'running') ? 1500 : 6000; },
  });
  const turnsList = useMemo(() => turnsQuery.data?.turns ?? [], [turnsQuery.data]);
  const turnsById = useMemo(() => new Map(turnsList.map((t) => [t.id, t])), [turnsList]);

  // Note: activeTurnId is NOT useState — it is purely derived from server turn records + monotonic settled set.
  // It is declared just after stream hooks below via resolveActiveTurn; we compute it once from pre-stream inputs first
  // so stream polling knows which turnId to watch.
  const [terminalEventIds, setTerminalEventIds] = useState<ReadonlySet<string>>(() => new Set());
  const activeResolved = resolveActiveTurn({
    turns: turnsList,
    pendingTurn,
    settledIds,
    terminalEventTurnIds: terminalEventIds,
    nowMs: clockMs,
  });
  const activeTurnId = activeResolved.activeTurnId;
  const activeTurn = activeTurnId !== null;
  const stream = useConversationEvents(conversationId, activeTurn, activeTurnId);

  // Mark terminal turns from event log in monotonic sets + patch cached turn records synchronously.
  useEffect(() => {
    const terminalStatusById = new Map<string, 'completed' | 'failed' | 'cancelled'>();
    for (const e of stream.events) {
      if (!e.turnId) continue;
      if (e.type === 'turn_completed') terminalStatusById.set(e.turnId, 'completed');
      else if (e.type === 'turn_failed' || e.type === 'planning_blocked') terminalStatusById.set(e.turnId, 'failed');
      else if (e.type === 'turn_cancelled') terminalStatusById.set(e.turnId, 'cancelled');
    }
    if (terminalStatusById.size === 0) return;
    let added = false;
    const nextSettled = new Set(settledIdsRef.current);
    for (const [id] of terminalStatusById) {
      if (!nextSettled.has(id)) { nextSettled.add(id); added = true; } else {
        // already in ref; still ensure state array includes it
      }
    }
    const nextTerminalEv = new Set<string>([...terminalEventIds]);
    let evAdded = false;
    for (const id of terminalStatusById.keys()) {
      if (!nextTerminalEv.has(id)) { nextTerminalEv.add(id); evAdded = true; }
    }
    if (added || nextSettled.size !== settledIds.size) {
      settledIdsRef.current = nextSettled;
      setSettledIds(nextSettled);
    } else if (added) {
      settledIdsRef.current = nextSettled;
      setSettledIds(new Set(nextSettled));
    }
    if (evAdded) setTerminalEventIds(nextTerminalEv);
    // Synchronously patch cached turnsQuery data so no render can see status='running' for settled ids.
    const cached = queryClient.getQueryData<{ turns: Turn[] }>(['turns', conversationId]);
    if (cached && Array.isArray(cached.turns)) {
      let nextTurns = cached.turns;
      for (const [id, st] of terminalStatusById) nextTurns = markTurnTerminalInCache(nextTurns, id, st) ?? nextTurns;
      if (nextTurns !== cached.turns) queryClient.setQueryData(['turns', conversationId], { ...cached, turns: nextTurns });
    }
    setPendingTurn((prev) => (prev && terminalStatusById.has(prev.id) ? null : prev));
    for (const [id, st] of terminalStatusById) {
      if (st === 'completed') setRecentCompletedId(id);
    }
    // Invalidate once per terminal turn to fetch final assistant message & turns list.
    void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['conversation-actions', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['plans', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.events, conversationId]);

  // Also mark turns already known terminal in turnsQuery into settledIds so adoption is impossible.
  useEffect(() => {
    let changed = false;
    const next = new Set(settledIdsRef.current);
    for (const t of turnsList) {
      if ((t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') && !next.has(t.id)) {
        next.add(t.id); changed = true;
      }
    }
    if (changed) { settledIdsRef.current = next; setSettledIds(next); }
  }, [turnsList]);

  // Reset per-conversation monotonic state when switching conversations.
  useEffect(() => {
    setRecentCompletedId(null);
    settledIdsRef.current = new Set();
    setSettledIds(new Set());
    setTerminalEventIds(new Set());
    setPendingTurn(null);
    setEditing(null);
    setTurnError(null);
  }, [conversationId]);

  // Tick clock only while a local pending turn exists (to expire the not-yet-in-list grace window).
  useEffect(() => {
    if (!pendingTurn) return undefined;
    const t = window.setInterval(() => setClockMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [pendingTurn?.id]);

  const brainModelId = planning?.subscription.modelId ?? planning?.subscription.route?.modelId ?? null;
  const brainChannelName = planning?.subscription.route?.channelName ?? '';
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
  const toolDocs = useQuery({ queryKey: ['studio-tool-docs'], queryFn: async () => api.studioToolDocs(), enabled: openDocTab !== null });
  const skillDocs = useQuery({ queryKey: ['studio-skill-docs'], queryFn: async () => api.studioSkillDocs(), enabled: openDocTab === 'skills' });

  const actions = useMemo(() => actionsQuery.data?.actions ?? [], [actionsQuery.data]);
  const actionsById = useMemo(() => new Map(actions.map((a) => [a.id, a])), [actions]);
  const pendingActions = useMemo(() => actions.filter((a) => a.status === 'pending' || a.status === 'executing').reverse(), [actions]);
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
    if (!modelMenuOpen) return undefined;
    const onDown = (ev: MouseEvent): void => { if (modelMenuRef.current && !modelMenuRef.current.contains(ev.target as Node)) setModelMenuOpen(false); };
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') setModelMenuOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.setTimeout(() => modelSearchRef.current?.focus(), 30);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [modelMenuOpen]);

  // Auto-grow borderless textarea
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(200, Math.max(30, el.scrollHeight)) + 'px';
  }, [draft, compact]);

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
    onSuccess: async () => { setTurnError(null); setModelMenuOpen(false); setShowCustomModel(false); setModelSearch(''); await refreshBrain(); },
    onError: (err: unknown) => setTurnError(err instanceof Error ? err.message : '配置对话模型失败'),
  });
  const autoApproveMutation = useMutation({
    mutationFn: async (next: boolean) => api.updateAgentAutoApprove(next),
    onSuccess: async () => { await refreshBrain(); },
    onError: (err: unknown) => setTurnError(err instanceof Error ? err.message : '更新设置失败'),
  });
  const decideMutation = useMutation({
    mutationFn: async ({ actionId, decision, credential }: { actionId: string; decision: 'approve' | 'cancel'; credential?: string }) => api.decideConversationAction(conversationId, actionId, decision, credential),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['conversation-actions', conversationId] });
      await queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      await queryClient.invalidateQueries({ queryKey: ['budget'] });
      await queryClient.invalidateQueries({ queryKey: ['admin-agent-model-options'] });
    },
    onError: (err: unknown) => setTurnError(err instanceof ApiError ? err.message : '操作失败'),
  });

  const invalidateProjectWorkspaces = useCallback(async (): Promise<void> => {
    const keys: Array<unknown[]> = [
      ['messages', conversationId], ['turns', conversationId], ['plans', conversationId], ['planning', conversationId],
      ['conversation-actions', conversationId], ['pro-shots'], ['shots'], ['script'], ['scripts'], ['script-revisions'],
      ['assets'], ['cut'], ['video-takes'], ['cut-media-objects'], ['project-media-objects'], ['renders'],
    ];
    await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
  }, [conversationId, queryClient]);

  const beginLocalTurn = useCallback((id: string) => {
    setPendingTurn({ id, createdAtMs: Date.now() });
    setClockMs(Date.now());
    void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
  }, [conversationId, queryClient]);

  const send = useMutation({
    mutationFn: async (text: string) => api.sendMessage(conversationId, clientIdsRef.current.idFor(conversationId, text), text),
    onSuccess: (res) => {
      clientIdsRef.current.ack(conversationId, draft);
      setDraft(''); setEditing(null); setTurnError(null);
      beginLocalTurn(res.turn.id);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
    },
    onError: (error: unknown) => {
      setPendingTurn(null);
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
      if (error instanceof ApiError) {
        const payload = error.details as { code?: string } | null;
        setTurnError(
          payload?.code === 'AGENT_DISABLED' ? '实例已关闭 Agent。' :
          payload?.code === 'PLANNING_ROUTE_NOT_CONFIGURED' ? '尚未配置对话文本模型，请在下方模型处选择。' : error.message,
        );
        void queryClient.invalidateQueries({ queryKey: ['planning', conversationId] });
      } else setTurnError('发送失败，请稍后重试');
    },
  });

  const cancel = useMutation({
    mutationFn: async (turnId: string) => api.cancelTurn(conversationId, turnId),
    onSuccess: (res) => {
      const id = res?.id ?? pendingTurn?.id ?? activeTurnId;
      if (id) {
        const next = new Set(settledIdsRef.current); next.add(id); settledIdsRef.current = next; setSettledIds(next);
        const nextEv = new Set(terminalEventIds); nextEv.add(id); setTerminalEventIds(nextEv);
        const cached = queryClient.getQueryData<{ turns: Turn[] }>(['turns', conversationId]);
        if (cached && Array.isArray(cached.turns)) {
          queryClient.setQueryData(['turns', conversationId], { ...cached, turns: markTurnTerminalInCache(cached.turns, id, 'cancelled') ?? cached.turns });
        }
      }
      setPendingTurn(null);
      void invalidateProjectWorkspaces();
    },
  });

  const retryTurnMutation = useMutation({
    mutationFn: async (input: { turnId: string; text?: string; mode: 'retry' | 'edit' }) => input.mode === 'edit'
      ? api.editAndResendTurn(conversationId, input.turnId, { text: input.text ?? '', clientMessageId: 'edit-' + input.turnId + '-' + Date.now() })
      : api.retryTurn(conversationId, input.turnId, { ...(input.text !== undefined ? { text: input.text } : {}), clientMessageId: 'retry-' + input.turnId + '-' + Date.now() }),
    onSuccess: async (res) => {
      setEditing(null); setDraft(''); setTurnError(null);
      clientIdsRef.current.ack(conversationId, draft);
      beginLocalTurn(res.turn.id);
      await invalidateProjectWorkspaces();
    },
    onError: (err: unknown) => {
      setPendingTurn(null);
      setTurnError(err instanceof Error ? err.message : '重新生成失败');
      void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
      void queryClient.invalidateQueries({ queryKey: ['turns', conversationId] });
    },
  });

  const pendingChatPrompt = useStudio((s) => s.pendingChatPrompt);
  const clearPendingChatPrompt = useStudio((s) => s.clearPendingChatPrompt);
  const handledPromptNonce = useRef<number>(0);
  useEffect(() => {
    if (!pendingChatPrompt || pendingChatPrompt.nonce === handledPromptNonce.current) return;
    handledPromptNonce.current = pendingChatPrompt.nonce;
    clearPendingChatPrompt();
    if (pendingChatPrompt.autoSend) {
      if (!closed && !activeTurn && !send.isPending) send.mutate(pendingChatPrompt.text);
      else setDraft(pendingChatPrompt.text);
    } else setDraft(pendingChatPrompt.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingChatPrompt?.nonce]);

  // Refresh project workspaces when project-mutating tools finish mid-turn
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
    if (sawMutatingResult) void invalidateProjectWorkspaces();
  }, [stream.events, invalidateProjectWorkspaces]);

// Live bridge for the most relevant in-flight (or just-settled, not yet persisted) turn.
  // It keeps rendered content in place while `messages` refetches after turn_completed,
  // eliminating the 'live bubble disappears -> blank gap -> persisted bubble appears' flicker.
  const bridgeTurnId = activeTurnId ?? recentCompletedId;
  const bridgeTurn = bridgeTurnId ? turnsById.get(bridgeTurnId) ?? null : null;
  const persistedAssistantForBridge = useMemo(() => (
    bridgeTurnId ? messages.some((m) => m.role === 'assistant' && m.turnId === bridgeTurnId) : false
  ), [messages, bridgeTurnId]);
  const bridgeIsTerminal = Boolean(bridgeTurn && (bridgeTurn.status === 'failed' || bridgeTurn.status === 'cancelled') && !activeTurn);
  const bridgeTrace = useMemo(() => {
    if (!bridgeTurnId) return null;
    if (!activeTurn && persistedAssistantForBridge) return null;
    if (bridgeIsTerminal) {
      // Once cancelled/failed is confirmed in turn records, render ONLY if we have partial text not yet persisted.
      const t = bridgeTurnId ? buildTurnTraceFromEvents(bridgeTurnId, stream.events, false) : null;
      if (persistedAssistantForBridge) return null;
      if (t && t.streamedText.length > 0) return t;
      // Pure reasoning/tools partial already persisted on partial message or cancelled card suffices:
      // keep trace visible only while its partial assistant message is not yet in messages.
      return t && t.reasoning.length > 0 && !persistedAssistantForBridge ? t : null;
    }
    return buildTurnTraceFromEvents(bridgeTurnId, stream.events, activeTurnId !== null && bridgeTurnId === activeTurnId);
  }, [bridgeTurnId, stream.events, activeTurn, persistedAssistantForBridge, activeTurnId, bridgeIsTerminal]);

  const bridgeHasVisibleContent = Boolean(
    bridgeTrace && (bridgeTrace.isActive || bridgeTrace.streamedText.length > 0 || bridgeTrace.reasoning.length > 0 || bridgeTrace.tools.length > 0),
  );

  // Auto-scroll only when user is near bottom and stream text actually grows (not on every tick).
  const streamedLen = bridgeTrace?.streamedText.length ?? 0;
  useEffect(() => {
    const logEl = logRef.current;
    if (!logEl) return;
    const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 260;
    if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
  }, [messages.length, streamedLen, pendingActions.length]);

  const blockedEvent = useMemo(() => {
    const scope = activeTurnId ? stream.events.filter((e) => e.turnId === activeTurnId) : [];
    return [...scope].reverse().find((e) => e.type === 'planning_blocked') ?? null;
  }, [stream.events, activeTurnId]);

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
        ? '尚未配置对话模型，点击左下角选择文本模型'
        : !planning.conversationBudget.allowed
          ? '本对话费用额度已用尽'
          : '';
  const showMetaLine = Boolean(statusLine || closed);

  const renderFailedTurnCard = (turn: Turn, key: string): JSX.Element => (
    <div key={key} className="cp-failure-card" role="alert" data-testid="turn-failed-card" data-turn-id={turn.id}>
      <div className="cp-failure-head">
        <span className="cp-failure-icon" aria-hidden="true">!</span>
        <b>{turn.status === 'cancelled' ? '本轮已停止生成' : turn.status === 'failed' && turn.errorCode === 'TURN_TIMEOUT' ? '本轮响应超时' : '本轮生成失败，未产生完整回复'}</b>
        {turn.errorCode && turn.status !== 'cancelled' ? <span className="cp-failure-code">{turn.errorCode}</span> : null}
      </div>
      <p className="cp-failure-msg">
        {turn.status === 'cancelled'
          ? '你可以修改问题后重新发送，或直接重试本轮。'
          : (turn.errorMessage ?? '模型服务未返回有效内容。常见原因：渠道 Base URL 缺少 /v1、API Key 失效或上游限流。')}
      </p>
      <div className="cp-failure-actions">
        <button type="button" className="solid cp-retry-btn" data-testid="retry-turn-btn" disabled={retryTurnMutation.isPending || activeTurn} onClick={() => retryTurnMutation.mutate({ turnId: turn.id, mode: 'retry' })}>
          {retryTurnMutation.isPending ? '正在重新生成…' : '↻ 重试本条'}
        </button>
        <button type="button" className="flat" disabled={retryTurnMutation.isPending || activeTurn} onClick={() => { setEditing({ turnId: turn.id, text: turn.text }); setDraft(turn.text); window.setTimeout(() => inputRef.current?.focus(), 40); }}>
          编辑问题后重发
        </button>
        <button type="button" className="flat cp-link-btn" onClick={() => onOpenPanel?.('catalog')}>检查模型配置</button>
      </div>
    </div>
  );

  return (
    <section className={'chat cp-chat' + (compact ? ' is-compact' : '')} aria-label={compact ? '项目 AI 助手对话' : '普通模式对话'}>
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
                  <li><b>认识自己、配置模型与渠道</b>：管理员可在对话里让它发现上游模型、添加渠道、启用能力或切换大脑模型（确认卡安全输入 API Key）。</li>
                  <li><b>剧本创作与修订</b>：说「帮我写第 1 集悬疑短剧剧本并保存」，Agent 调用 save_script 写入正式剧本并在对话中渲染流程看板。</li>
                  <li><b>拆镜分镜与生图/生视频</b>：说「按剧本拆成 8 个分镜」或「给第 1 镜生成首帧」，Agent 写入分镜并在对话内嵌生成图片与视频。</li>
                  <li><b>多模型协作</b>：Agent 可用 call_text_model 请另一个文本模型帮它审稿、翻译或扩写提示词。</li>
                </ol>
                <p className="hint">思考过程与工具调用默认折叠在回复上方的小字摘要里，点击可展开查看。API Key 明文永远不会进入聊天记录。</p>
              </div>
            ) : null}
            {openDocTab === 'tools' ? (
              <div className="cp-tooldocs">
                {toolDocs.isLoading ? <p className="muted">正在加载工具说明…</p> : null}
                {(toolDocs.data?.tools ?? []).map((t) => (
                  <div key={t.name} className="cp-tooldoc-item">
                    <div className="cp-tooldoc-head">
                      <b>{t.title}</b><code>{t.name}</code>
                      <span className={'chip ' + (t.billing === 'vendor_paid' ? 'warn' : t.billing === 'none' ? 'ok' : 'neutral')}>{t.billing === 'vendor_paid' ? '调用上游模型' : t.billing === 'token' ? '计费' : '免费/本地'}</span>
                    </div>
                    <p>{t.description}</p><small>用法：{t.usage}</small>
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
                    <summary><b>{s.title}</b> <code>{s.packageId}</code> <small>· {s.description}</small></summary>
                    <Markdown content={s.instructions || s.description} className="cp-markdown-md" />
                  </details>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="chatlog cp-transcript" ref={logRef} data-testid="chat-transcript">
        {messages.length === 0 && !bridgeHasVisibleContent ? (
          <div className="cp-welcome">
            <h3>今天想拍点什么？</h3>
            <p>直接告诉我你的创意，我可以帮你写剧本、拆分镜、建角色设定、生成分镜画面和视频，也可以帮你配置模型渠道。</p>
            <div className="cp-quick-prompts">
              {QUICK_PROMPTS.map((q) => (
                <button key={q} type="button" className="cp-quick-btn" disabled={closed || activeTurn} onClick={() => submitDraft(q)}>{q}</button>
              ))}
            </div>
          </div>
        ) : null}

        {(() => {
          const nodes: JSX.Element[] = [];
          const renderedTerminalTurns = new Set<string>();
          const renderTerminalTurnBlock = (t: Turn, suffix: string): JSX.Element => {
            const partialMsg = messages.find((m) => m.role === 'assistant' && m.turnId === t.id);
            const tTrace = partialMsg
              ? buildTurnTraceFromMessage(partialMsg, t)
              : buildTurnTraceFromEvents(t.id, stream.events, false);
            return (
              <div key={'terminal-block-' + suffix} className="cp-terminal-block">
                <TurnTraceDisclosure trace={tTrace} turn={t} compact={compact} />
                {partialMsg && partialMsg.content.trim() ? (
                  <article className="cp-assistant-body is-partial">
                    <Markdown content={partialMsg.content} />
                    <div className="cp-partial-note">部分输出（已停止）</div>
                  </article>
                ) : null}
                {renderFailedTurnCard(t, 'terminal-card-' + suffix)}
              </div>
            );
          };

          for (const message of messages) {
            if (message.role === 'system') continue;
            if (message.role === 'tool') continue; // tools are shown inside the folded trace summary
            const turn = message.turnId ? turnsById.get(message.turnId) : undefined;
            const cards = message.contentJson && Array.isArray((message.contentJson as { cards?: unknown }).cards)
              ? ((message.contentJson as { cards?: Array<Record<string, unknown>> }).cards ?? [])
              : [];
            const partialFlag = Boolean((message.contentJson as { partial?: unknown } | undefined)?.partial);

            if (message.role === 'user') {
              nodes.push(
                <div key={message.id} className="cp-turn-group">
                  <div className="cp-msg-wrap user" data-message-id={message.id}>
                    <div className="cp-user-bubble"><p className="cp-user-text">{message.content}</p></div>
                    {turn && turn.status !== 'queued' && turn.status !== 'running' ? (
                      <div className="cp-msg-actions user">
                        <CopyIconButton text={message.content} />
                        <button type="button" className="cp-msg-act-btn" data-testid="edit-message-btn" disabled={activeTurn || retryTurnMutation.isPending} title="编辑这条消息并从这条重新生成" onClick={() => { setEditing({ turnId: turn.id, text: turn.text }); setDraft(turn.text); window.setTimeout(() => inputRef.current?.focus(), 40); }}>编辑</button>
                        <button type="button" className="cp-msg-act-btn" data-testid="message-retry-btn" disabled={activeTurn || retryTurnMutation.isPending} title="用同样的问题重新生成" onClick={() => retryTurnMutation.mutate({ turnId: turn.id, mode: 'retry' })}>重试</button>
                      </div>
                    ) : null}
                  </div>
                  {turn && (turn.status === 'failed' || turn.status === 'cancelled') && !messages.some((m) => m.role === 'assistant' && m.turnId === turn.id) ? (
                    (renderedTerminalTurns.add(turn.id), renderTerminalTurnBlock(turn, message.id))
                  ) : null}
                </div>
              );
              continue;
            }

            // Assistant message — flat, borderless, Codex-like.
            const persistedTrace = buildTurnTraceFromMessage(message, turn);
            nodes.push(
              <div key={message.id} className="cp-turn cp-msg-wrap assistant" data-message-id={message.id}>
                <TurnTraceDisclosure trace={persistedTrace} turn={turn ?? null} compact={compact} />
                <article className={'cp-assistant-body' + (partialFlag ? ' is-partial' : '') + (cards.length > 0 ? ' has-cards' : '')}>
                  {message.content.trim() ? <Markdown content={message.content} /> : null}
                  {partialFlag ? <div className="cp-partial-note">部分输出（本轮未完整结束）</div> : null}
                  {cards.length > 0 ? (
                    <div className="cp-msg-cards">
                      {cards.map((c, idx) => {
                        if (c.type === 'screenplay_flow') {
                          return <ScreenplayFlowCard key={message.id + '-sf-' + idx} card={c} projectId={projectId} onOpenPanel={onOpenPanel} onQuickPrompt={submitDraft} busy={closed || activeTurn} />;
                        }
                        if (c.type === 'action_card' && typeof c.actionId === 'string') {
                          const action = actionsById.get(c.actionId);
                          if (!action || action.status === 'cancelled') return null;
                          return <ActionCard key={message.id + '-act-' + action.id} action={action} projectId={projectId} decide={decideMutation.mutate} busy={decideMutation.isPending} />;
                        }
                        return null;
                      })}
                    </div>
                  ) : null}
                </article>
                {turn && turn.status !== 'queued' && turn.status !== 'running' ? (
                  <div className="cp-msg-actions assistant">
                    <CopyIconButton text={message.content} />
                    <button type="button" className="cp-msg-act-btn" data-testid="regenerate-assistant-btn" disabled={activeTurn || retryTurnMutation.isPending} title="重新生成本条回答" onClick={() => retryTurnMutation.mutate({ turnId: turn.id, mode: 'retry' })}>重新生成</button>
                    <time className="cp-msg-time">{shortTime(message.createdAt)}</time>
                  </div>
                ) : null}
                {turn && (turn.status === 'failed' || turn.status === 'cancelled') ? (renderedTerminalTurns.add(turn.id), renderFailedTurnCard(turn, 'under-partial-' + message.id)) : null}
              </div>
            );

          }

          // Any failed/cancelled turn not yet rendered in the loop (e.g. its partial assistant text was rendered above
          // or its messages are still loading) gets exactly one deterministic trace + failure card block.
          const activeBranchTurns = turnsList.filter((t) => !t.supersededAt);
          for (const t of activeBranchTurns) {
            if ((t.status !== 'failed' && t.status !== 'cancelled') || renderedTerminalTurns.has(t.id)) continue;
            const hasAssistantRow = messages.some((m) => m.role === 'assistant' && m.turnId === t.id);
            if (hasAssistantRow) continue; // its failure card is rendered right below its partial assistant row
            if (activeTurn && t.id === activeTurnId) continue;
            renderedTerminalTurns.add(t.id);
            nodes.push(renderTerminalTurnBlock(t, 'fallback-' + t.id));
          }
                    return nodes;
        })()}

        {/* Live / seamless-settle bridge: keeps streaming text mounted until persisted message arrives, without re-showing Stop. */}
        {bridgeTurnId && bridgeTrace && bridgeHasVisibleContent && !persistedAssistantForBridge && (!activeTurn || bridgeTurnId === activeTurnId) ? (
          <div className="cp-turn cp-live-turn" data-testid="live-turn" data-turn-id={bridgeTurnId ?? undefined}>
            <TurnTraceDisclosure trace={bridgeTrace} turn={bridgeTurn} compact={compact} />
            {bridgeTrace.streamedText.length > 0 ? (
              <article className={'cp-assistant-body cp-live-body' + (bridgeTrace.isActive ? ' is-streaming' : '')}>
                <Markdown content={bridgeTrace.streamedText} />
              </article>
            ) : null}
          </div>
        ) : null}

        {/* Pending confirmation cards not attached to a persisted message */}
        {orphanPending.length > 0 ? (
          <div className="cp-confirm-list" aria-label="待确认的生成或配置任务">
            {orphanPending.map((a) => (
              <ActionCard key={a.id} action={a} projectId={projectId} decide={decideMutation.mutate} busy={decideMutation.isPending} />
            ))}
          </div>
        ) : null}

        {blockedEvent ? <p className="error cp-inline-error" role="alert">{String((blockedEvent.payload as { message?: unknown }).message ?? '本轮被拒绝')}</p> : null}
        {turnError === null ? null : <p className="error cp-inline-error" role="alert">{turnError}</p>}
      </div>

      <form
        className="composer cp-composer"
        onSubmit={(event) => { event.preventDefault(); submitDraft(draft); }}
      >
        {editing ? (
          <div className="cp-editing-banner" role="status">
            <span>正在编辑消息（发送后将从此处重新生成）</span>
            <button type="button" className="flat cp-mini-btn" onClick={() => { setEditing(null); setDraft(''); }}>取消</button>
          </div>
        ) : null}
        <div className={'cp-composer-box' + (activeTurn ? ' is-busy' : '')} data-testid="chat-composer">
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submitDraft(draft);
              }
            }}
            placeholder={closed ? '点击左下角选择对话模型后开始…' : activeTurn ? '正在生成回复，可点击右下角停止…' : '和 Acme 一起创作剧本、分镜或画面…'}
            disabled={closed}
            rows={1}
            aria-label="对话输入"
          />
          <div className="cp-composer-bar">
            <div className="cp-composer-left">
              <div className="cp-model-wrap" ref={modelMenuRef}>
                <button
                  type="button"
                  className={'cp-model-trigger' + (modelMenuOpen ? ' is-open' : '') + (!brainModelId ? ' is-missing' : '')}
                  onClick={() => { setModelMenuOpen((v) => !v); if (!modelMenuOpen && canConfigure) void brainOptions.refetch(); }}
                  title={brainChannelName ? '当前渠道：' + brainChannelName : '选择对话文本模型'}
                  aria-haspopup="listbox" aria-expanded={modelMenuOpen}
                >
                  <BrandLogo brand={brainModelId ? brandFromModelId(brainModelId) : 'acme'} size={16} rounded={4} />
                  <span className="cp-model-name">{brainModelId ?? '选择模型'}</span>
                  <svg className="cp-model-caret" viewBox="0 0 16 16" width="10" height="10" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </button>

                {modelMenuOpen ? (
                  <div className="cp-model-menu" role="listbox" aria-label="选择对话模型">
                    <div className="cp-model-search">
                      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="7" cy="7" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M10.4 10.4L14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
                      <input ref={modelSearchRef} value={modelSearch} onChange={(e) => setModelSearch(e.target.value)} placeholder="搜索模型或平台…" aria-label="搜索对话模型" onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
                    </div>
                    <div className="cp-model-list">
                      {filteredModels.length === 0 ? (
                        <div className="cp-model-empty">
                          <p>{availableModels.length === 0 ? '还没有已配置 Key 的文本模型。' : '没有匹配的模型。'}</p>
                          {availableModels.length === 0 && onOpenPanel ? <button type="button" className="flat cp-mini-btn" onClick={() => { setModelMenuOpen(false); onOpenPanel('catalog'); }}>去「模型配置」添加</button> : null}
                        </div>
                      ) : filteredModels.map((c) => {
                        const selected = c.modelId === brainModelId;
                        return (
                          <button key={c.channelId + ':' + c.modelId + ':' + c.modelVersion} type="button" role="option" aria-selected={selected} className={'cp-model-opt' + (selected ? ' is-on' : '')} disabled={selectBrainMutation.isPending} onClick={() => { setModelMenuOpen(false); selectBrainMutation.mutate({ channelId: c.channelId, modelId: c.modelId }); }}>
                            <BrandLogo brand={brandFromModelId(c.modelId)} size={22} rounded={6} />
                            <span className="cp-model-opt-text"><b>{c.modelId}</b><small>{c.channelName}{c.alreadyConfigured ? ' · 当前使用' : ''}</small></span>
                            {selected ? <svg className="cp-model-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.4l3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg> : null}
                          </button>
                        );
                      })}
                    </div>
                    {canConfigure ? (
                      <div className="cp-model-foot">
                        <button type="button" className="cp-model-custom-toggle" onClick={() => setShowCustomModel((v) => !v)}>{showCustomModel ? '收起手动填写' : '手动填写模型 ID'}</button>
                        {showCustomModel ? (
                          <div className="cp-model-custom">
                            <select value={effectiveChannelId} onChange={(e) => setBrainChannelId(e.target.value)} aria-label="选择渠道">
                              {availableModels.map((c) => <option key={c.channelId + ':' + c.modelId} value={c.channelId}>{c.channelName}</option>)}
                            </select>
                            <input value={brainModelText} onChange={(e) => setBrainModelText(e.target.value)} placeholder="如 deepseek-flash / doubao-seed-1-6" onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
                            <button type="button" className="solid" disabled={selectBrainMutation.isPending || !effectiveChannelId || !brainModelText.trim()} onClick={() => selectBrainMutation.mutate({ channelId: effectiveChannelId, modelId: brainModelText.trim() })}>{selectBrainMutation.isPending ? '配置中…' : '设为大脑'}</button>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {canConfigure ? (
                <label className={'cp-switch' + (planning?.autoApprovePaid === true ? ' is-on' : '')} title="开启后 Agent 调用生图/生视频不再逐次询问确认">
                  <input type="checkbox" checked={planning?.autoApprovePaid === true} disabled={autoApproveMutation.isPending} onChange={(e) => autoApproveMutation.mutate(e.target.checked)} />
                  <span className="cp-switch-dot" aria-hidden="true" />
                  <span>自动执行</span>
                </label>
              ) : null}
            </div>

            <div className="cp-composer-right">
              <button type="button" className={'cp-icon-btn' + (openDocTab ? ' is-on' : '')} onClick={() => setOpenDocTab((cur) => (cur ? null : 'guide'))} title="工具与 Skill 文档" aria-label="工具与 Skill 文档">
                <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H9v12H5.5A1.5 1.5 0 0 1 4 14.5zM16 5.5A1.5 1.5 0 0 0 14.5 4H11v12h3.5a1.5 1.5 0 0 0 1.5-1.5z" /></svg>
              </button>
              {activeTurn ? (
                <button
                  type="button"
                  className="cp-send-btn is-stop"
                  data-testid="stop-turn-btn"
                  aria-label="停止生成"
                  title="停止生成"
                  onClick={() => { if (activeTurnId) cancel.mutate(activeTurnId); }}
                  disabled={cancel.isPending || !activeTurnId}
                >
                  <span className="cp-stop-square" aria-hidden="true" />
                </button>
              ) : (
                <button
                  className="cp-send-btn"
                  data-testid="send-turn-btn"
                  type="submit"
                  disabled={closed || send.isPending || retryTurnMutation.isPending || draft.trim().length === 0}
                  aria-label="发送"
                  title="发送 (Enter)"
                >
                  <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 15.5V4.5M5 9.5L10 4.5l5 5" /></svg>
                </button>
              )}
            </div>
          </div>
        </div>
        {showMetaLine ? <div className="cp-composer-meta"><span className={closed ? 'warn' : 'muted'}>{statusLine}</span></div> : null}
      </form>
    </section>
  );
}
