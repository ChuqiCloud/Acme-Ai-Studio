import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { useConversationEvents, useMessages } from '../lib/useConversation';
import type { AgentActionRequest, PlanningEnvelope, Turn } from '../lib/types';
import { createChatClientIdStore } from '../lib/chatClientId';
import { resolveActiveTurn, markTurnTerminalInCache } from '../lib/chatTurnState';
import { buildTurnTraceFromEvents, buildTurnTraceFromMessage, summarizeTurnTrace, type TurnTrace } from '../lib/chatTimeline';
import { createInitialScrollState, applyUserScroll, shouldStickToBottom, shouldAutoScrollForNewMessage, bottomScrollTop, type ScrollFollowState } from '../lib/chatScroll';
import { QuestionCard } from './QuestionCard';
import { isChatBrainCandidate } from '../lib/modelSetup';
import {
  isGenerationTerminal, generationStatusLabel, collectGenerationErrors, protocolShortLabel,
  GENERATION_TRACKING_TOOLS, resolveCardGenerationRefs, shouldShowRealGenerationDespiteCancelled,
  selectVisibleOrphanActions, isInlineTraceTool,
} from '../lib/generationView';
import {
  classifyAttachmentKind, normalizeContentType, formatByteSize, extractClipboardFiles,
  validateNewAttachments, toAttachmentPayload, fileToBase64, MAX_CHAT_ATTACHMENTS,
  type DraftAttachment,
} from '../lib/composerAttachments';
import { useBlobUrl } from './MediaView';
import { pickGrantDirectory, desktopAvailable } from '../lib/desktop';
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
  onOpenPanel?: ((panel: 'catalog' | 'script' | 'pro' | 'cut' | 'assets' | 'compare' | 'nle' | 'skill-studio' | 'image-studio') => void) | undefined;
  /** Tighter paddings and narrower bubbles for split-screen embedding in video pages. */
  compact?: boolean;
  /** Unique dock identifier so cross-component prompts target a specific mounted ChatPanel. */
  dockId?: string;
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

/** Polls a running image/video generation (2s cadence, woken on server side) until every candidate is terminal. */
function GenerationResultView({ projectId, action, onDismissed }: {
  projectId: string;
  action: AgentActionRequest;
  onDismissed?: () => void;
}): JSX.Element {
  const queryClient = useQueryClient();
  const result = action.result as {
    kind?: string; generationId?: string; jobId?: string; fileId?: string | null;
    candidates?: Array<{ fileId?: string | null; status?: string }>; message?: string; status?: string; candidateCount?: number;
    label?: string;
  };
  const cardRefs = resolveCardGenerationRefs(action);
  const kind: 'image' | 'video' = cardRefs.kind;
  const directFileIds: string[] = cardRefs.fileIds;
  const baseGenerationId = cardRefs.generationId;
  const baseJobId = cardRefs.jobId;
  const [activeIds, setActiveIds] = useState<{ generationId: string | null; jobId: string | null }>(() => ({
    generationId: baseGenerationId,
    jobId: baseJobId,
  }));
  // Sync external persisted IDs (from retry via another view or actionQuery refetch) without clobbering in-flight local state.
  useEffect(() => {
    setActiveIds((prev) => {
      const nextGen = baseGenerationId ?? prev.generationId;
      const nextJob = baseJobId ?? prev.jobId;
      return prev.generationId === nextGen && prev.jobId === nextJob ? prev : { generationId: nextGen, jobId: nextJob };
    });
  }, [baseGenerationId, baseJobId]);

  const generationId = activeIds.generationId;
  const jobId = activeIds.jobId;
  // Poll whenever a generationId/jobId exists (even alongside direct fileIds) unless it's already terminal.
  const shouldPoll = generationId !== null || jobId !== null;

  const statusQuery = useQuery({
    queryKey: ['generation-status', projectId, generationId ?? '', jobId ?? ''],
    queryFn: async () => api.generationStatus(projectId, {
      ...(generationId ? { generationId } : {}),
      ...(jobId ? { jobId } : {}),
    }),
    enabled: shouldPoll,
    refetchInterval: (q) => {
      const st = q.state.data?.status;
      if (q.state.status === 'error') return false;
      return isGenerationTerminal(st) ? false : 2000;
    },
    refetchOnWindowFocus: true,
  });

  const readyFiles: GenerationReady[] = useMemo(() => {
    const seen = new Set<string>();
    const list: GenerationReady[] = [];
    for (const fid of directFileIds) {
      if (!seen.has(fid)) { seen.add(fid); list.push({ fileId: fid }); }
    }
    const q = statusQuery.data;
    if (q && Array.isArray(q.readyFiles)) {
      for (const f of q.readyFiles) {
        if (f && typeof f.fileId === 'string' && f.fileId && !seen.has(f.fileId)) {
          seen.add(f.fileId);
          list.push({ fileId: f.fileId, mediaObjectId: f.mediaObjectId ?? null });
        }
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [directFileIds.join(','), generationId, jobId, statusQuery.data]);

  const q = statusQuery.data;
  const st = q?.status ?? result.status;
  const totalCount = q?.candidateCount ?? result.candidateCount ?? 1;
  const readyCount = Math.max(readyFiles.length, q?.readyCount ?? 0);
  const failedCount = q?.failedCount ?? (q?.candidates ? q.candidates.filter((c) => c.status === 'failed').length : 0);
  const errors = collectGenerationErrors(q);
  const isTerminal = isGenerationTerminal(st) || (generationId === null && jobId === null && readyFiles.length > 0);
  const hasErrorAttention = st === 'error' || errors.length > 0 || failedCount > 0 || st === 'failed' || st === 'partial';

  const [actionBusy, setActionBusy] = useState<'cancel' | 'retry' | 'delete' | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const doCancel = async (): Promise<void> => {
    if (actionBusy) return;
    setActionBusy('cancel');
    setActionMsg(null);
    try {
      await api.cancelGeneration(projectId, {
        ...(generationId ? { generationId } : {}),
        ...(jobId ? { jobId } : {}),
        ...(!generationId && !jobId ? { actionId: action.id } : {}),
      });
      setActionMsg('已取消后台任务');
      void queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
      await statusQuery.refetch();
    } catch (err) {
      setActionMsg('取消失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setActionBusy(null);
    }
  };

  const doRetry = async (): Promise<void> => {
    if (actionBusy) return;
    setActionBusy('retry');
    setActionMsg(null);
    try {
      const res = await api.retryGeneration(projectId, {
        ...(generationId ? { generationId } : {}),
        ...(jobId ? { jobId } : {}),
        ...(!generationId && !jobId ? { actionId: action.id } : {}),
        ...((generationId || jobId) ? { actionId: action.id } : {}),
      });
      setActiveIds({
        generationId: typeof res.generationId === 'string' ? res.generationId : (res.kind === 'image' ? null : generationId),
        jobId: typeof res.jobId === 'string' ? res.jobId : (res.kind === 'video' ? null : jobId),
      });
      setActionMsg('已重新提交，正在后台执行新任务');
      // Server already persisted new jobId/generationId onto the card; refresh action queries so remounts show the new task.
      void queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
      window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['generation-status', projectId] }), 400);
    } catch (err) {
      setActionMsg('重新提交失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setActionBusy(null);
    }
  };

  const doDeleteRecord = async (): Promise<void> => {
    if (actionBusy) return;
    if (!window.confirm('删除这条任务卡片记录？如果后台任务仍在运行，会一并取消后台任务（已生成的媒体文件仍保留在媒体库中）。')) return;
    setActionBusy('delete');
    setActionMsg(null);
    try {
      await api.dismissGenerations(projectId, {
        actionIds: [action.id],
        ...(generationId ? { generationIds: [generationId] } : {}),
        ...(jobId ? { jobIds: [jobId] } : {}),
      });
      onDismissed?.();
      await queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
      await queryClient.invalidateQueries({ queryKey: ['dismissed-generations', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['generations'] });
      await queryClient.invalidateQueries({ queryKey: ['generation-status'] });
    } catch (err) {
      setActionMsg('删除失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setActionBusy(null);
    }
  };

  const statusChipTone = st === 'succeeded' ? 'ok' : (st === 'failed' || st === 'partial' || st === 'error' || errors.length > 0) ? 'warn' : 'neutral';
  const statusChipText = st === 'error'
    ? '提交异常（未确认接单）'
    : !isTerminal
      ? generationStatusLabel('running', readyCount, Number(totalCount) || 1) + '…'
      : generationStatusLabel(st, readyCount, Number(totalCount) || 1);

  return (
    <div className={'cp-gen-result-block' + (isTerminal && st === 'succeeded' ? ' is-done' : '')} data-testid="generation-result-block" data-action-id={action.id} data-status={st ?? ''}>
      <div className="cp-gen-statusbar">
        {!isTerminal ? <span className="cp-gen-spin" aria-hidden="true" /> : null}
        <span className={'chip ' + statusChipTone}>{statusChipText}</span>
        {q?.modelId ? <small className="muted">{q.modelId}</small> : null}
        {q?.protocol ? <small className="muted">{protocolShortLabel(q.protocol)}</small> : null}
        <span className="spacer" />
        {!isTerminal ? (
          <button type="button" className="flat cp-mini-btn" disabled={actionBusy !== null} onClick={() => void doCancel()} data-testid="cancel-generation-btn">
            {actionBusy === 'cancel' ? '取消中…' : '取消生成'}
          </button>
        ) : null}
        {(isTerminal || st === 'error') && st !== 'succeeded' ? (
          (action.toolName === 'capture_video_frame' || st === 'not_found') ? null : (
          <button type="button" className="flat cp-mini-btn" disabled={actionBusy !== null} onClick={() => void doRetry()} data-testid="retry-generation-btn">
            {actionBusy === 'retry' ? '提交中…' : '↻ 重新生成'}
          </button>
          )
        ) : null}
      </div>

      {readyFiles.length > 0 ? (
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
      ) : null}

      <div className="cp-gen-record-actions">
        {(isTerminal || st === 'error') && st !== 'cancelled' && st !== 'not_found' && kind === 'video' && (jobId || result.jobId) ? (
          <span className="muted cp-gen-hint-inline">可让 Agent 用「视频剪辑 / 视频某帧截图」继续处理</span>
        ) : null}
        <span className="spacer" />
        <button
          type="button"
          className="flat cp-mini-btn cp-gen-delete-btn"
          disabled={actionBusy !== null}
          data-testid="delete-generation-record-btn"
          title="删除此任务卡片记录（若后台仍在运行会一并取消；不会删除已生成的媒体文件）"
          onClick={() => void doDeleteRecord()}
        >
          {actionBusy === 'delete' ? '删除中…' : '删除记录'}
        </button>
      </div>

      {hasErrorAttention && errors.length > 0 ? (
        <div className="cp-gen-errors" role="alert" data-testid="generation-error-box">
          <b>{st === 'failed' || readyCount === 0 ? '生成未成功，报错原因：' : '部分生成遇到问题：'}</b>
          <ul>
            {errors.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
          {q?.protocol === 'ark_video' ? <small className="muted">若渠道是中转站而非火山官方，请到「模型配置」把该渠道类型手动改为「视频生成 · Grok/xAI 兼容（/v1/videos）」。</small> : null}
        </div>
      ) : st === 'cancelled' || actionMsg === '已取消本次生成' ? (
        <small className="muted cp-gen-status">本次生成已取消。</small>
      ) : !isTerminal && q?.detail ? (
        <small className="muted cp-gen-detail-line">{q.detail}</small>
      ) : null}

      {actionMsg && actionMsg !== '已取消本次生成' ? <small className="muted cp-gen-action-msg">{actionMsg}</small> : null}
    </div>
  );
}

function ActionCard({ action, projectId, decide, busy, onCancelOnly, onDismissed, onOpenPanel }: {
  action: AgentActionRequest;
  projectId: string | undefined;
  decide: (input: { actionId: string; decision: 'approve' | 'cancel'; credential?: string }) => void;
  busy: boolean;
  onCancelOnly?: boolean;
  onDismissed?: () => void;
  onOpenPanel?: ((panel: 'catalog' | 'script' | 'pro' | 'cut' | 'assets' | 'compare' | 'nle' | 'skill-studio' | 'image-studio') => void) | undefined;
}): JSX.Element {
  const queryClient = useQueryClient();
  const isConfig = CONFIG_TOOL_NAMES.has(action.toolName);
  const wantsKey = needsCredential(action);
  const [credential, setCredential] = useState('');
  const [revealKey, setRevealKey] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const pending = action.status === 'pending' || action.status === 'executing';
  const approveDisabled = busy || action.status === 'executing' || (wantsKey && credential.trim().length < 8);

  const actionStatus: string = action.status;
  const isMediaCard = GENERATION_TRACKING_TOOLS.has(action.toolName);
  // CRITICAL FIX: a cancelled confirmation request must NOT mask a real background job. When the card
  // references a generationId/jobId/fileId, keep rendering the real GenerationResultView so the user
  // sees whether the job is actually running, finished, failed or really cancelled.
  const hasRefs = resolveCardGenerationRefs(action);
  const showRealGeneration = Boolean(projectId) && !isConfig && (
    actionStatus === 'executed' ||
    (actionStatus === 'cancelled' && shouldShowRealGenerationDespiteCancelled(action)) ||
    (onCancelOnly === true && (hasRefs.generationId !== null || hasRefs.jobId !== null || hasRefs.fileIds.length > 0))
  );
  const showCancelledPlaceholderOnly = !showRealGeneration && (onCancelOnly || action.status === 'cancelled');

  const deleteCardOnly = async (): Promise<void> => {
    if (!projectId || deleting) return;
    setDeleting(true);
    try {
      await api.dismissGenerations(projectId, { actionIds: [action.id] });
      onDismissed?.();
      await queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
      await queryClient.invalidateQueries({ queryKey: ['dismissed-generations', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['generation-status'] });
    } finally {
      setDeleting(false);
    }
  };

  if (showCancelledPlaceholderOnly) {
    return (
      <div className="cp-done-note" data-testid="action-cancelled-placeholder" data-action-id={action.id}>
        <div className="cp-done-head">
          <span className="chip neutral">已取消（未提交后台）</span>
          <b>{action.title}</b>
          <small>{shortTime(action.updatedAt)}</small>
          <span className="spacer" />
          {projectId ? (
            <button type="button" className="flat cp-mini-btn cp-gen-delete-btn" disabled={deleting} onClick={() => void deleteCardOnly()} data-testid="delete-cancelled-card-btn">
              {deleting ? '删除中…' : '删除记录'}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className={'cp-confirm-card' + (isConfig ? ' is-config' : '')} data-action-id={action.id}>
      <div className="cp-confirm-head">
        <BrandLogo brand={brandFromModelId(toolBrandText(action))} size={28} rounded={8} />
        <b>{action.title}</b>
        <span className={'chip ' + (action.status === 'failed' ? 'warn' : action.status === 'executed' && !showRealGeneration ? 'ok' : 'neutral')}>
          {showRealGeneration && action.status === 'cancelled' ? '后台状态如下' : toolStatusText(action.status, isConfig)}
        </span>
        <span className="spacer" />
        {projectId ? (
          <button
            type="button"
            className="flat cp-mini-btn cp-gen-delete-btn"
            disabled={deleting || action.status === 'executing'}
            title="删除此任务卡片记录"
            data-testid="card-header-delete-btn"
            onClick={() => void deleteCardOnly()}
          >
            {deleting ? '删除中…' : '删除'}
          </button>
        ) : null}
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
            disabled={busy}
            data-testid="confirm-card-cancel-btn"
            onClick={() => decide({ actionId: action.id, decision: 'cancel' })}
          >{action.status === 'executing' ? '取消提交' : '取消'}</button>
        </div>
      ) : null}
      {!isConfig && projectId && (actionStatus === 'executed' || actionStatus === 'cancelled') && action.toolName !== 'model_compare_batch' ? (
        <GenerationResultView projectId={projectId} action={action} onDismissed={onDismissed} />
      ) : null}
      {action.toolName === 'model_compare_batch' && actionStatus === 'executed' ? (
        <div className="cp-compare-batch-done" data-testid="compare-batch-done-note" style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <small className="muted">多模型对比已并行下发，结果将在「多模型对比」面板实时汇总。</small>
          <button type="button" className="flat cp-mini-btn" data-testid="open-compare-panel-from-card" onClick={() => { if (onOpenPanel) onOpenPanel('compare'); else useStudio.getState().setPanel('compare'); }}>查看并排对比结果 →</button>
        </div>
      ) : null}
      {actionStatus === 'failed' && !isConfig && projectId ? (
        <div className="cp-failed-gen-bar">
          <small className="warn">{isMediaCard ? '任务提交失败（未进入后台队列），可直接重新提交或删除记录。' : '任务提交失败，可点击重试。'}</small>
          {isMediaCard ? (
            <button type="button" className="flat cp-mini-btn" disabled={busy} data-testid="resubmit-failed-card-btn" onClick={async () => {
              try {
                await api.retryGeneration(projectId, { actionId: action.id });
                await queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
                await queryClient.invalidateQueries({ queryKey: ['messages', action.conversationId] });
              } catch (err) {
                window.alert('重新提交失败：' + (err instanceof Error ? err.message : String(err)));
              }
            }}>重新提交</button>
          ) : (
            <button type="button" className="flat cp-mini-btn" disabled={busy} onClick={() => decide({ actionId: action.id, decision: 'approve' })}>重试</button>
          )}
        </div>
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

function SentImageThumb({ projectId, fileId, name }: { projectId: string | undefined; fileId: string; name: string }): JSX.Element {
  const { url } = useBlobUrl(projectId, fileId);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="cp-sent-img-btn" onClick={() => setOpen((v) => !v)} title={name}>
        {url ? <img src={url} alt={name} className="cp-sent-img" /> : <span className="cp-sent-img-loading">图片加载中…</span>}
      </button>
      {open && url ? (
        <div className="cp-lightbox" role="dialog" aria-modal="true" onClick={() => setOpen(false)}>
          <img src={url} alt={name} className="cp-lightbox-img" />
        </div>
      ) : null}
    </>
  );
}

export function WorkspaceDirBar({ projectId }: { projectId: string | undefined }): JSX.Element | null {
  const queryClient = useQueryClient();
  const [pathDraft, setPathDraft] = useState('');
  const [editingPath, setEditingPath] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const wsQuery = useQuery({
    queryKey: ['project-workspace', projectId ?? ''],
    queryFn: async () => {
      if (!projectId) return { workspaceRoot: null as string | null };
      const res = await api.projects();
      const list = Array.isArray(res) ? res : (res.projects ?? []);
      const found = list.find((p) => p.id === projectId) as { workspaceRoot?: string | null } | undefined;
      return { workspaceRoot: found?.workspaceRoot ?? null };
    },
    enabled: Boolean(projectId),
  });
  const root = wsQuery.data?.workspaceRoot ?? null;

  const bind = async (path: string): Promise<void> => {
    if (!projectId || !path.trim()) return;
    setBusy(true); setErr(null);
    try {
      await api.updateProjectWorkspace(projectId, path.trim());
      setEditingPath(false); setPathDraft('');
      await queryClient.invalidateQueries({ queryKey: ['project-workspace', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const chooseNative = async (): Promise<void> => {
    if (!desktopAvailable()) { setEditingPath(true); return; }
    try {
      const picked = await pickGrantDirectory();
      if (picked) await bind(picked);
    } catch {
      setEditingPath(true);
    }
  };

  if (!projectId) return null;
  if (!root && !editingPath) {
    return (
      <div className="cp-workspace-bar is-unbound" data-testid="workspace-dir-bar">
        <span className="muted">📁 目录权限：选择文件夹后 Agent 可读写该目录</span>
        <button type="button" className="flat cp-mini-btn" disabled={busy} onClick={() => void chooseNative()}>{desktopAvailable() ? '选择目录' : '设置目录'}</button>
      </div>
    );
  }

  if (!root && editingPath) {
    return (
      <div className="cp-workspace-bar" data-testid="workspace-dir-bar">
        <input value={pathDraft} onChange={(e) => setPathDraft(e.target.value)} placeholder="输入目录绝对路径，如 D:/projects/my-drama" aria-label="项目目录路径" />
        <button type="button" className="solid cp-mini-btn" disabled={busy || !pathDraft.trim()} onClick={() => void bind(pathDraft)}>绑定</button>
        <button type="button" className="flat cp-mini-btn" onClick={() => setEditingPath(false)}>取消</button>
        {err ? <small className="warn">{err}</small> : null}
      </div>
    );
  }

  return (
    <div className="cp-workspace-bar" data-testid="workspace-dir-bar">
      <span className="chip ok">目录已授权</span>
      <small className="cp-ws-path" title={root ?? ''}>{root}</small>
      {editingPath ? (
        <span className="cp-ws-inline-form">
          <input value={pathDraft} onChange={(e) => setPathDraft(e.target.value)} placeholder="新的目录绝对路径" aria-label="新的项目目录路径" />
          <button type="button" className="solid cp-mini-btn" disabled={busy || !pathDraft.trim()} onClick={() => void bind(pathDraft)}>保存</button>
        </span>
      ) : (
        <button type="button" className="flat cp-mini-btn" onClick={() => { setPathDraft(root ?? ''); setEditingPath(true); }}>更改</button>
      )}
      {err ? <small className="warn">{err}</small> : null}
    </div>
  );
}

/**
 * Codex-style collapsible thinking & tool summary.
 * Collapsed by default in BOTH running and settled states so the transcript stays clean.
 */
function TurnTraceDisclosure({ trace, turn, compact, projectId }: { trace: TurnTrace; turn?: Turn | null; compact?: boolean; projectId?: string | undefined }): JSX.Element | null {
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
                      {t.summary && !isInlineTraceTool(t.toolName) ? <pre className="cp-trace-tool-summary">{formatToolSummary(t.summary)}</pre> : null}
                      {isInlineTraceTool(t.toolName) && projectId && (t.detail?.fileId as string | undefined) ? (
                        <div className="cp-trace-frame-thumb" data-testid={t.toolName === 'compose_character_dossier' ? 'trace-dossier-thumb' : 'trace-frame-thumb'}>
                          <MediaView
                            projectId={projectId}
                            fileId={String(t.detail?.fileId)}
                            kind="image"
                            alt={t.label + (typeof t.detail?.timestampSeconds === 'number' ? ' ' + Number(t.detail.timestampSeconds).toFixed(2) + 's' : '')}
                          />
                          <div className="cp-trace-frame-meta">
                            {t.toolName === 'compose_character_dossier'
                              ? '本地排版《人物设定档案》' + (t.detail?.characterName ? ' · ' + String(t.detail.characterName) : '') + ' · 2560×1440 · 零模型额度 · 已存入项目媒体库'
                              : '抽帧时间点 ' + (typeof t.detail?.timestampSeconds === 'number' ? Number(t.detail.timestampSeconds).toFixed(2) + 's' : '默认') + ' · 已存入项目媒体库，可作参考图或首帧'}
                          </div>
                        </div>
                      ) : null}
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

export function ChatPanel({ conversationId, planning, projectId, isAdmin, onOpenPanel, compact, dockId }: ChatPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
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
  const scrollStateRef = useRef<ScrollFollowState>(createInitialScrollState(Date.now(), 2000));
  const programmaticScrollUntilRef = useRef<number>(0);
  const userScrollIntentUntilRef = useRef<number>(0);
  const lastMsgIdRef = useRef<string>('');
  const clientIdsRef = useRef(createChatClientIdStore());
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Monotonic settled state: once a turn is terminal (from event log OR turn record OR cancel click),
  // its id enters these refs/sets and can NEVER become active again.
  const [pendingTurn, setPendingTurn] = useState<{ id: string; createdAtMs: number } | null>(null);
  const [settledIds, setSettledIds] = useState<ReadonlySet<string>>(() => new Set());
  const settledIdsRef = useRef<Set<string>>(new Set());
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [recentCompletedId, setRecentCompletedId] = useState<string | null>(null);

  const { messages, isLoading: messagesLoading } = useMessages(conversationId);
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
    setAttachError(null);
    setAttachments((prev) => {
      for (const it of prev) if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      return [];
    });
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
  const messageActionIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of messages) {
      const cards = m.contentJson && Array.isArray((m.contentJson as { cards?: unknown }).cards)
        ? ((m.contentJson as { cards?: Array<Record<string, unknown>> }).cards ?? [])
        : [];
      for (const c of cards) if (c && c.type === 'action_card' && typeof c.actionId === 'string') ids.push(c.actionId);
    }
    return [...new Set(ids)].sort();
  }, [messages]);
  const actionsQuery = useQuery({
    queryKey: ['conversation-actions', conversationId, messageActionIds.join(',')],
    queryFn: async () => api.conversationActions(conversationId, messageActionIds),
    enabled: conversationId !== '',
    refetchInterval: activeTurn ? 1200 : 6000,
  });
  const toolDocs = useQuery({ queryKey: ['studio-tool-docs'], queryFn: async () => api.studioToolDocs(), enabled: openDocTab !== null });
  const skillDocs = useQuery({ queryKey: ['studio-skill-docs', projectId], queryFn: async () => api.studioSkillDocs(undefined, projectId), enabled: openDocTab === 'skills' });

  const actions = useMemo(() => actionsQuery.data?.actions ?? [], [actionsQuery.data]);
  const actionsById = useMemo(() => new Map(actions.map((a) => [a.id, a])), [actions]);

  // Interactive question cards (ask_user_question): stored in DB, rendered live under the turn that asked them.
  const questionCardsQuery = useQuery({
    queryKey: ['question-cards', conversationId],
    queryFn: async () => (await api.listQuestionCards(conversationId)).questions,
    enabled: conversationId !== '',
    refetchInterval: (q) => {
      const list = q.state.data ?? [];
      return activeTurn !== null || list.some((qc) => qc.status === 'pending') ? 2000 : 8000;
    },
  });
  const questionCards = useMemo(() => questionCardsQuery.data ?? [], [questionCardsQuery.data]);
  const visibleMessagesForQc = useMemo(() => messages, [messages]);
  const questionAnchorMessageIds = useMemo(() => {
    // Pick exactly ONE visible anchor message per turn (the last non-interim assistant message of that turn, if any)
    // so question cards never render twice or get hidden by interim-row suppression.
    const map = new Map<string, string>();
    for (const m of visibleMessagesForQc) {
      if (m.role !== 'assistant' || !m.turnId) continue;
      const cj = (m.contentJson ?? {}) as Record<string, unknown>;
      if (cj.interimCardsOnly === true || cj.actionNotice === true) continue;
      map.set(m.turnId, m.id);
    }
    return map;
  }, [visibleMessagesForQc]);
  const orphanQuestionCards = useMemo(() => {
    return questionCards.filter((qc) => !qc.turnId || !questionAnchorMessageIds.has(qc.turnId));
  }, [questionCards, questionAnchorMessageIds]);

  // Instant refresh of question cards when the agent emits question_requested / question_answered on the live stream.
  const questionEventSignature = useMemo(() => {
    return stream.events.filter((e) => e.type === 'question_requested' || e.type === 'question_answered').map((e) => e.id).join(',');
  }, [stream.events]);
  useEffect(() => {
    if (!questionEventSignature) return;
    void queryClient.invalidateQueries({ queryKey: ['question-cards', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['creative-brief'] });
  }, [questionEventSignature, conversationId, queryClient]);
  const projectIdForDismiss = projectId ?? '';
  const dismissedQuery = useQuery({
    queryKey: ['dismissed-generations', projectIdForDismiss],
    queryFn: async () => api.dismissedGenerations(projectIdForDismiss),
    enabled: projectIdForDismiss !== '',
    staleTime: 15000,
  });
  const dismissedActionIds = useMemo(() => new Set(dismissedQuery.data?.actionIds ?? []), [dismissedQuery.data]);
  const visibleMessages = useMemo(() => {
    // Once a final (non-interim) assistant message exists for the same turn, interim card-carrier rows
    // yield to it so cards render in their final position and never show a stray "部分输出" note.
    const finalTurnIds = new Set<string>();
    for (const m of messages) {
      const cj = (m.contentJson ?? {}) as Record<string, unknown>;
      if (m.role === 'assistant' && m.turnId && cj.interimCardsOnly !== true && cj.actionNotice !== true && ((m.content ?? '').trim().length > 0 || (Array.isArray(cj.cards) && cj.cards.length > 0))) {
        finalTurnIds.add(m.turnId);
      }
    }
    return messages.filter((m) => {
      const cj = (m.contentJson ?? {}) as Record<string, unknown>;
      if (cj.actionNotice === true) return false;
      if (cj.interimCardsOnly === true) {
        if (m.turnId && finalTurnIds.has(m.turnId)) return false;
        const cards = Array.isArray(cj.cards) ? cj.cards : [];
        const liveCards = cards.filter((c) => c && typeof (c as { actionId?: unknown }).actionId === 'string' && !dismissedActionIds.has((c as { actionId: string }).actionId));
        return liveCards.length > 0 || (m.content ?? '').trim().length > 0;
      }
      return true;
    });
  }, [messages, dismissedActionIds]);
  const inlineActionIds = useMemo(() => {
    const ids = new Set<string>();
    // Legacy frame-capture action cards are rendered inside tool trace fold, so exclude their inline card refs.
    for (const m of visibleMessages) {
      const cards = m.contentJson && Array.isArray((m.contentJson as { cards?: unknown }).cards) ? ((m.contentJson as { cards?: Array<Record<string, unknown>> }).cards ?? []) : [];
      for (const c of cards) {
        if (c && c.type === 'action_card' && typeof c.actionId === 'string' && !dismissedActionIds.has(c.actionId)) {
          ids.add(c.actionId);
        }
      }
    }
    return ids;
  }, [visibleMessages, dismissedActionIds]);
  const orphanPending = useMemo(() => {
    const seen = new Set<string>();
    return selectVisibleOrphanActions(actions, inlineActionIds, dismissedActionIds).filter((a) => {
      if (seen.has(a.id)) return false;
      seen.add(a.id);
      return true;
    }).reverse();
  }, [actions, inlineActionIds, dismissedActionIds]);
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

  const uploadAttachmentFiles = useCallback(async (filesIn: File[]): Promise<void> => {
    if (filesIn.length === 0) return;
    if (!projectId) { setAttachError('请先进入一个项目后再添加附件'); return; }
    setAttachError(null);
    const prepared = filesIn.map((f) => ({
      name: f.name || ('附件-' + Date.now()),
      contentType: normalizeContentType(f),
      byteSize: f.size,
    }));
    const check = validateNewAttachments(prepared, attachments.filter((a) => !a.error).length);
    if (!check.ok) { setAttachError(check.error ?? '附件不符合要求'); return; }

    for (let i = 0; i < filesIn.length; i += 1) {
      const file = filesIn[i]!;
      const info = prepared[i]!;
      const kind = classifyAttachmentKind(info.name, info.contentType);
      const localId = 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const previewUrl = kind === 'image' ? URL.createObjectURL(file) : undefined;
      const draftItem: DraftAttachment = {
        localId, name: info.name, contentType: info.contentType, byteSize: info.byteSize, kind,
        ...(previewUrl ? { previewUrl } : {}), uploading: true,
      };
      setAttachments((prev) => [...prev, draftItem]);
      try {
        const contentBase64 = await fileToBase64(file);
        const uploaded = await api.uploadFile(projectId, { name: info.name, contentType: info.contentType, contentBase64 });
        setAttachments((prev) => prev.map((it) => it.localId === localId ? { ...it, uploading: false, fileId: uploaded.id, byteSize: uploaded.byteSize } : it));
      } catch (err) {
        let msg = err instanceof Error ? err.message : String(err);
        const statusCode = (err as { statusCode?: unknown; status?: unknown } | null)?.statusCode ?? (err as { status?: unknown } | null)?.status;
        if (statusCode === 413 || (err && typeof err === 'object' && 'code' in err && String((err as { code?: unknown }).code) === 'PAYLOAD_TOO_LARGE') || /request body is too large/i.test(msg)) {
          msg = '图片超过服务端单次上传上限（解码后 ≤ 4MB），请先压缩为 JPG 或缩小分辨率后再粘贴/上传';
        } else if (msg === 'Failed to fetch' || /fetch failed/i.test(msg)) {
          msg = '连接本地服务时被中断（若图片体积较大请先压到 1MB 以内再试；若持续出现请检查本地服务是否仍在运行）';
        }
        setAttachments((prev) => prev.map((it) => it.localId === localId ? { ...it, uploading: false, error: msg } : it));
        setAttachError('「' + info.name + '」上传失败：' + msg);
      }
    }
  }, [projectId, attachments]);

  const removeAttachment = useCallback((localId: string) => {
    setAttachments((prev) => {
      const target = prev.find((x) => x.localId === localId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((x) => x.localId !== localId);
    });
  }, []);

  const handleComposerPaste = useCallback((event: import('react').ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = extractClipboardFiles(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      void uploadAttachmentFiles(files);
    }
  }, [uploadAttachmentFiles]);

  const send = useMutation({
    mutationFn: async (input: { text: string; attachments: DraftAttachment[] }) => {
      const attPayload = toAttachmentPayload(input.attachments);
      const curFocus = useStudio.getState().focus;
      const payloadFocus = curFocus && (curFocus.shotIds?.length || curFocus.assetIds?.length || curFocus.scriptQuote || curFocus.panel || curFocus.episodeLabel || curFocus.bookTitle) ? { ...curFocus, mode: useStudio.getState().mode } : undefined;
      return api.sendMessage(conversationId, clientIdsRef.current.idFor(conversationId, input.text + '|' + attPayload.map((a) => a.fileId).join(',')), input.text, attPayload, payloadFocus);
    },
    onSuccess: (res, vars) => {
      clientIdsRef.current.ack(conversationId, vars.text);
      for (const it of vars.attachments) if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      setAttachments([]);
      setDraft(''); setEditing(null); setTurnError(null); setAttachError(null);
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
  // Queue prompt when current conversation is busy so autoSend never silently degrades to draft.
  const queuedPromptRef = useRef<{ text: string; nonce: number } | null>(null);
  useEffect(() => {
    if (!pendingChatPrompt || pendingChatPrompt.nonce === handledPromptNonce.current) return;
    // Route to an exact dock when specified; otherwise to matching conversation only.
    const myDock = dockId || (compact ? 'embedded' : 'main');
    if (pendingChatPrompt.targetDock && pendingChatPrompt.targetDock !== myDock) return;
    if (!pendingChatPrompt.targetDock && pendingChatPrompt.targetConversationId && pendingChatPrompt.targetConversationId !== conversationId) return;
    if (pendingChatPrompt.targetDock && pendingChatPrompt.targetConversationId && pendingChatPrompt.targetConversationId !== conversationId) return;
    handledPromptNonce.current = pendingChatPrompt.nonce;
    clearPendingChatPrompt();
    if (pendingChatPrompt.autoSend) {
      if (!closed && !activeTurn && !send.isPending) send.mutate({ text: pendingChatPrompt.text, attachments: [] });
      else queuedPromptRef.current = { text: pendingChatPrompt.text, nonce: pendingChatPrompt.nonce };
    } else setDraft(pendingChatPrompt.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingChatPrompt?.nonce, conversationId]);
  useEffect(() => {
    const q = queuedPromptRef.current;
    if (!q) return;
    if (!closed && !activeTurn && !send.isPending) {
      queuedPromptRef.current = null;
      send.mutate({ text: q.text, attachments: [] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTurn, closed, send.isPending]);

  // @ asset / Skill inline autocomplete inside composer
  const [mentionState, setMentionState] = useState<{ kind: 'asset' | 'skill'; query: string; start: number } | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const mentionAssetsQ = useQuery({
    queryKey: ['composer-mention-assets', projectId],
    queryFn: async () => projectId ? api.assets(projectId) : { assets: [] },
    enabled: Boolean(projectId && mentionState?.kind === 'asset'),
  });
  const mentionSkillsQ = useQuery({
    queryKey: ['composer-mention-skills', projectId],
    queryFn: async () => projectId ? api.skills(projectId) : { skills: [] },
    enabled: Boolean(projectId && mentionState?.kind === 'skill'),
  });
  const updateMentionFromCursor = (val: string, caret: number): void => {
    const before = val.slice(0, caret);
    const at = before.lastIndexOf('@');
    const sl = before.lastIndexOf('/');
    const atStart = at >= 0 && (at === 0 || /\s/.test(before[at - 1] || '')) && !/\s/.test(before.slice(at + 1));
    const slStart = sl >= 0 && sl === 0 && !/\s/.test(before.slice(sl + 1));
    if (atStart) { setMentionState({ kind: 'asset', query: before.slice(at + 1), start: at }); setMentionIdx(0); }
    else if (slStart) { setMentionState({ kind: 'skill', query: before.slice(sl + 1), start: sl }); setMentionIdx(0); }
    else setMentionState(null);
  };
  const mentionItems: Array<{ id: string; label: string; insert: string; hint?: string }> = mentionState?.kind === 'asset'
    ? (mentionAssetsQ.data?.assets ?? []).filter((a) => !mentionState.query || a.name.toLowerCase().includes(mentionState.query.toLowerCase())).slice(0, 6).map((a) => ({ id: a.id, label: '@' + a.name, insert: '@' + a.name + ' ', hint: a.kind === 'character' ? '角色' : a.kind === 'scene' ? '场景' : a.kind }))
    : mentionState?.kind === 'skill'
      ? (mentionSkillsQ.data?.skills ?? []).filter((s) => !mentionState.query || String(s.title || s.packageId || '').toLowerCase().includes(mentionState.query.toLowerCase())).slice(0, 6).map((s) => ({ id: String(s.packageId), label: '/' + String(s.title || s.packageId), insert: '请先调用 read_skill_doc 读取 Skill 规范 ' + s.packageId + ' 并按规范执行：', hint: 'Skill' }))
      : [];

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

  // ---- Auto-scroll to bottom: default on open, panel switch back, conversation change and new/streaming content ----
  const scrollToBottomNow = useCallback((smooth = false) => {
    const el = logRef.current;
    if (!el) return;
    const target = bottomScrollTop(el.scrollHeight, el.clientHeight);
    programmaticScrollUntilRef.current = Date.now() + 120;
    if (smooth && typeof el.scrollTo === 'function') el.scrollTo({ top: target, behavior: 'smooth' });
    else el.scrollTop = target;
  }, []);

  // User-initiated scroll (wheel / touchmove / scrollbar drag / keyboard) updates whether we should keep following.
  const [followBottom, setFollowBottom] = useState(true);

  const handleTranscriptScroll = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    // Ignore programmatic scroll events fired right after our own scrollTop assignment.
    if (Date.now() < programmaticScrollUntilRef.current && Date.now() > userScrollIntentUntilRef.current) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const next = applyUserScroll(scrollStateRef.current, dist, { fromUserIntent: true });
    scrollStateRef.current = next;
    setFollowBottom(next.pinnedToBottom);
  }, []);

  // Whenever conversation changes OR this ChatPanel mounts (e.g. switching back from 编剧/资产/视频制作 tabs),
  // enter forced-bottom mode immediately and keep re-snapping while content/images load for up to 2.5s.
  useEffect(() => {
    scrollStateRef.current = createInitialScrollState(Date.now(), 2500);
    scrollToBottomNow(false);
    const raf1 = window.requestAnimationFrame(() => scrollToBottomNow(false));
    const t1 = window.setTimeout(() => scrollToBottomNow(false), 80);
    const t2 = window.setTimeout(() => scrollToBottomNow(false), 300);
    const t3 = window.setTimeout(() => {
      const el = logRef.current;
      const dist = el ? el.scrollHeight - el.scrollTop - el.clientHeight : 0;
      if (scrollStateRef.current.pinnedToBottom && shouldStickToBottom(scrollStateRef.current, dist, Date.now())) scrollToBottomNow(false);
    }, 900);
    const t4 = window.setTimeout(() => {
      const el = logRef.current;
      const dist = el ? el.scrollHeight - el.scrollTop - el.clientHeight : 0;
      if (scrollStateRef.current.pinnedToBottom && shouldStickToBottom(scrollStateRef.current, dist, Date.now())) scrollToBottomNow(false);
    }, 1800);
    return () => {
      window.cancelAnimationFrame(raf1);
      window.clearTimeout(t1); window.clearTimeout(t2); window.clearTimeout(t3); window.clearTimeout(t4);
    };
  }, [conversationId, scrollToBottomNow]);

  // Once initial messages query finishes loading, force bottom again (content just appeared).
  useEffect(() => {
    if (messagesLoading) return;
    scrollStateRef.current = { pinnedToBottom: true, settlingInitial: true, settleUntilMs: Date.now() + 1800 };
    setFollowBottom(true);
    scrollToBottomNow(false);
    const raf = window.requestAnimationFrame(() => scrollToBottomNow(false));
    const t = window.setTimeout(() => { if (scrollStateRef.current.pinnedToBottom) scrollToBottomNow(false); }, 120);
    return () => { window.cancelAnimationFrame(raf); window.clearTimeout(t); };
  }, [messagesLoading, conversationId, scrollToBottomNow]);

  // Keep following bottom when messages arrive, streamed text grows, tools/cards update —
  // as long as the user hasn't scrolled away from the bottom.
  const streamedLen = bridgeTrace?.streamedText.length ?? 0;
  const reasoningLen = bridgeTrace?.reasoning.length ?? 0;
  const toolCount = bridgeTrace?.tools.length ?? 0;
  const lastMsgId = messages[messages.length - 1]?.id ?? '';
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const now = Date.now();
    // Only follow new messages when the user is pinned to bottom (never yank up scrolled-up readers).
    const lastMsg = messages[messages.length - 1];
    const isOwnMessage = lastMsg?.id !== lastMsgIdRef.current && lastMsg?.role === 'user';
    lastMsgIdRef.current = lastMsgId;
    if (shouldAutoScrollForNewMessage(scrollStateRef.current, isOwnMessage, dist) || shouldStickToBottom(scrollStateRef.current, dist, now)) {
      scrollToBottomNow(false);
    }
    }, [messages.length, lastMsgId, streamedLen, reasoningLen, toolCount, orphanPending.length, questionCards.length, orphanQuestionCards.length, scrollToBottomNow]);

  // ResizeObserver keeps transcript pinned to bottom when late images/video/cards expand its height,
  // or when the container itself resizes (window resize, sidebar collapse/expand, docs drawer open/close).
  useEffect(() => {
    const el = logRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let prevH = el.scrollHeight;
    const ro = new ResizeObserver(() => {
      const curH = el.scrollHeight;
      const grew = curH > prevH;
      prevH = curH;
      if (grew && shouldStickToBottom(scrollStateRef.current, el.scrollHeight - el.scrollTop - el.clientHeight, Date.now())) {
        scrollToBottomNow(false);
      }
    });
    ro.observe(el);
    const observeChildren = (): void => {
      for (const child of Array.from(el.querySelectorAll('.cp-turn, .cp-turn-group, .cp-confirm-list, .cp-live-turn'))) ro.observe(child);
    };
    observeChildren();
    const iv = window.setInterval(observeChildren, 1500);
    return () => { window.clearInterval(iv); ro.disconnect(); };
  }, [scrollToBottomNow]);

  useEffect(() => {
    const el = logRef.current;
    if (!el) return undefined;
    const onWheelOrTouch = (ev?: Event): void => {
      userScrollIntentUntilRef.current = Date.now() + 250;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (ev && ev.type === 'wheel') {
        const dy = (ev as WheelEvent).deltaY;
        if (dy < 0) {
          // Any upward wheel intent immediately releases bottom lock so incoming tool cards never pull user back.
          scrollStateRef.current = { pinnedToBottom: false, settlingInitial: false, settleUntilMs: 0 };
          setFollowBottom(false);
          return;
        }
      }
      if (dist > 80) {
        scrollStateRef.current = applyUserScroll({ ...scrollStateRef.current, settlingInitial: false, settleUntilMs: 0 }, dist, { fromUserIntent: true });
        setFollowBottom(scrollStateRef.current.pinnedToBottom);
      }
    };
    const onLoadCapture = (ev: Event): void => {
      const t = ev.target as HTMLElement | null;
      if (t && (t.tagName === 'IMG' || t.tagName === 'VIDEO')) {
        if (shouldStickToBottom(scrollStateRef.current, el.scrollHeight - el.scrollTop - el.clientHeight, Date.now())) scrollToBottomNow(false);
      }
    };
    el.addEventListener('scroll', handleTranscriptScroll, { passive: true });
    el.addEventListener('wheel', onWheelOrTouch, { passive: true });
    el.addEventListener('touchstart', onWheelOrTouch, { passive: true });
    el.addEventListener('load', onLoadCapture, true);
    return () => {
      el.removeEventListener('scroll', handleTranscriptScroll);
      el.removeEventListener('wheel', onWheelOrTouch);
      el.removeEventListener('touchstart', onWheelOrTouch);
      el.removeEventListener('load', onLoadCapture, true);
    };
  }, [handleTranscriptScroll, scrollToBottomNow]);

  const blockedEvent = useMemo(() => {
    const scope = activeTurnId ? stream.events.filter((e) => e.turnId === activeTurnId) : [];
    return [...scope].reverse().find((e) => e.type === 'planning_blocked') ?? null;
  }, [stream.events, activeTurnId]);

  const submitDraft = (text: string): void => {
    const t = text.trim();
    const uploadingCount = attachments.filter((a) => a.uploading).length;
    if (uploadingCount > 0) { setAttachError('附件正在上传中，请稍候一秒再发送'); return; }
    const readyAtts = attachments.filter((a) => a.fileId && !a.error);
    if ((!t && readyAtts.length === 0) || send.isPending || closed || activeTurn) return;
    scrollStateRef.current = createInitialScrollState(Date.now(), 2500);
    scrollToBottomNow(false);
    if (editing) {
      if (!retryTurnMutation.isPending) {
        retryTurnMutation.mutate({ turnId: editing.turnId, text: t || '请查看附件', mode: 'edit' });
        for (const it of readyAtts) if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
        setAttachments([]);
      }
      return;
    }
    send.mutate({ text: t || '请查看我附带的附件', attachments: readyAtts });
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
        <b>{turn.status === 'cancelled' ? '本轮对话回复已停止（已提交的后台任务仍在下方继续运行）' : turn.status === 'failed' && turn.errorCode === 'TURN_TIMEOUT' ? '本轮响应超时' : '本轮对话回复未完整结束'}</b>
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
    <section className={'chat cp-chat' + (compact ? ' is-compact' : '')} data-dock-id={dockId || (compact ? 'embedded' : 'main')} aria-label={compact ? '项目 AI 助手对话' : '普通模式对话'}>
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
                <TurnTraceDisclosure trace={tTrace} turn={t} compact={compact} projectId={projectId} />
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

          const renderedActionIds = new Set<string>();
          const renderedScreenplayFlowTurnIds = new Set<string>();
          const renderActionCardOnce = (actionId: string, keyPrefix: string): JSX.Element | null => {
            if (dismissedActionIds.has(actionId) || renderedActionIds.has(actionId)) return null;
            const action = actionsById.get(actionId);
            if (!action) {
              return <div key={keyPrefix + '-pending-' + actionId} className="cp-gen-placeholder muted"><span className="cp-gen-spin" aria-hidden="true" />正在读取生成任务卡片…</div>;
            }
            renderedActionIds.add(actionId);
            return <ActionCard key={keyPrefix + '-act-' + action.id} action={action} projectId={projectId} decide={decideMutation.mutate} busy={decideMutation.isPending} onDismissed={() => { void queryClient.invalidateQueries({ queryKey: ['dismissed-generations', projectId ?? ''] }); }} onOpenPanel={onOpenPanel} />;
          };

          for (const message of visibleMessages) {
            if (message.role === 'system') continue;
            if (message.role === 'tool') continue; // tools are shown inside the folded trace summary
            if (((message.contentJson as { actionNotice?: unknown } | undefined)?.actionNotice)) continue;
            const turn = message.turnId ? turnsById.get(message.turnId) : undefined;
            const cards = message.contentJson && Array.isArray((message.contentJson as { cards?: unknown }).cards)
              ? ((message.contentJson as { cards?: Array<Record<string, unknown>> }).cards ?? [])
              : [];
            const partialFlag = Boolean((message.contentJson as { partial?: unknown } | undefined)?.partial) && (message.contentJson as { interimCardsOnly?: unknown } | undefined)?.interimCardsOnly !== true;

            if (message.role === 'user') {
              nodes.push(
                <div key={message.id} className="cp-turn-group">
                  <div className="cp-msg-wrap user" data-message-id={message.id}>
                    {(() => {
                      const msgAtts = message.contentJson && Array.isArray((message.contentJson as { attachments?: unknown }).attachments)
                        ? ((message.contentJson as { attachments: Array<{ fileId?: string; name?: string; contentType?: string; kind?: string }> }).attachments ?? [])
                        : [];
                      return (
                        <div className="cp-user-bubble">
                          {msgAtts.length > 0 ? (
                            <div className="cp-msg-attachments" data-testid="sent-attachments">
                              {msgAtts.map((a, i) => (
                                a.kind === 'image' && a.fileId
                                  ? <SentImageThumb key={a.fileId + ':' + String(i)} projectId={projectId} fileId={a.fileId} name={a.name ?? '图片'} />
                                  : <span key={(a.fileId ?? '') + ':' + String(i)} className="cp-sent-file-chip">📄 {a.name ?? '附件'}</span>
                              ))}
                            </div>
                          ) : null}
                          {message.content ? <p className="cp-user-text">{message.content}</p> : null}
                        </div>
                      );
                    })()}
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
                <TurnTraceDisclosure trace={persistedTrace} turn={turn ?? null} compact={compact} projectId={projectId} />
                <article className={'cp-assistant-body' + (partialFlag ? ' is-partial' : '') + (cards.length > 0 ? ' has-cards' : '')}>
                  {message.content.trim() ? <Markdown content={message.content} /> : null}
                  {partialFlag ? <div className="cp-partial-note">部分输出（本轮未完整结束）</div> : null}
                  {message.turnId && questionAnchorMessageIds.get(message.turnId) === message.id
                    ? questionCards.filter((qc) => qc.turnId === message.turnId).map((qc) => (
                        projectId ? <QuestionCard key={'qc-' + qc.id} card={qc} projectId={projectId} conversationId={conversationId} compact={compact} /> : null
                      ))
                    : null}
                  {cards.length > 0 ? (
                    <div className="cp-msg-cards">
                      {cards.map((c, idx) => {
                        if (c.type === 'screenplay_flow') {
                          const flowKey = message.turnId ?? message.id;
                          if (renderedScreenplayFlowTurnIds.has(flowKey)) return null;
                          renderedScreenplayFlowTurnIds.add(flowKey);
                          return <ScreenplayFlowCard key={message.id + '-sf-' + idx} card={c} projectId={projectId} onOpenPanel={onOpenPanel} onQuickPrompt={submitDraft} busy={closed || activeTurn} />;
                        }
                        if (c.type === 'action_card' && typeof c.actionId === 'string') {
                          const act = actionsById.get(c.actionId);
                          if (act && isInlineTraceTool(act.toolName)) return null;
                          return renderActionCardOnce(c.actionId, message.id + '-' + idx);
                        }
                        return null;
                      }).filter(Boolean)}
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
            <TurnTraceDisclosure trace={bridgeTrace} turn={bridgeTurn} compact={compact} projectId={projectId} />
            {bridgeTrace.streamedText.length > 0 ? (
              <article className={'cp-assistant-body cp-live-body' + (bridgeTrace.isActive ? ' is-streaming' : '')}>
                <Markdown content={bridgeTrace.streamedText} />
              </article>
            ) : null}
          </div>
        ) : null}

        {/* Question cards whose turn has not produced an assistant message yet (or no turnId) */}
        {orphanQuestionCards.length > 0 && projectId ? (
          <div className="cp-confirm-list" data-testid="orphan-question-cards">
            {orphanQuestionCards.map((qc) => (
              <QuestionCard key={'qc-orph-' + qc.id} card={qc} projectId={projectId} conversationId={conversationId} compact={compact} />
            ))}
          </div>
        ) : null}

        {/* Pending confirmation cards not attached to a persisted message */}
        {orphanPending.length > 0 ? (
          <div className="cp-confirm-list" aria-label="后台生成任务与待确认操作" data-testid="orphan-actions-list">
            {orphanPending.map((a) => {
              // Already rendered inline on a persisted message? Skip duplicate; render orphans that
              // belong to interrupted/turn-cancelled rounds even if a partial row exists.
              return <ActionCard key={a.id} action={a} projectId={projectId} decide={decideMutation.mutate} busy={decideMutation.isPending} onDismissed={() => { void queryClient.invalidateQueries({ queryKey: ['dismissed-generations', projectId ?? ''] }); }} onOpenPanel={onOpenPanel} />;
            })}
          </div>
        ) : null}

        {blockedEvent ? <p className="error cp-inline-error" role="alert">{String((blockedEvent.payload as { message?: unknown }).message ?? '本轮被拒绝')}</p> : null}
        {turnError === null ? null : <p className="error cp-inline-error" role="alert">{turnError}</p>}
      </div>

      {!followBottom ? (
        <button
          type="button"
          className="flat cp-scroll-bottom-btn"
          data-testid="chat-jump-bottom-btn"
          onClick={() => {
            scrollStateRef.current = { pinnedToBottom: true, settlingInitial: true, settleUntilMs: Date.now() + 800 };
            setFollowBottom(true);
            scrollToBottomNow(true);
          }}
        >↓ 回到底部查看最新回复</button>
      ) : null}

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
        <WorkspaceDirBar projectId={projectId} />
        <div className={'cp-composer-box' + (activeTurn ? ' is-busy' : '')} data-testid="chat-composer">
          {attachments.length > 0 || attachError ? (
            <div className="cp-attach-strip" data-testid="composer-attachment-preview">
              {attachments.map((it) => (
                <div key={it.localId} className={'cp-attach-card' + (it.kind === 'image' ? ' is-image' : ' is-file') + (it.error ? ' is-error' : '')} data-attach-name={it.name}>
                  {it.kind === 'image' && it.previewUrl ? (
                    <img src={it.previewUrl} alt={it.name} className="cp-attach-thumb" />
                  ) : (
                    <span className="cp-attach-icon" aria-hidden="true">{it.kind === 'image' ? '🖼' : '📄'}</span>
                  )}
                  <div className="cp-attach-meta">
                    <span className="cp-attach-name" title={it.name}>{it.name}</span>
                    <small className={it.error ? 'warn' : 'muted'}>{it.error ? '上传失败' : it.uploading ? '上传中…' : formatByteSize(it.byteSize)}</small>
                  </div>
                  <button type="button" className="cp-attach-remove" aria-label={'移除 ' + it.name} title="移除附件" onClick={() => removeAttachment(it.localId)}>×</button>
                </div>
              ))}
              {attachError ? <div className="cp-attach-error warn" role="alert">{attachError}</div> : null}
            </div>
          ) : null}
          {mentionState && mentionItems.length > 0 ? (
            <div className="cp-mention-pop" data-testid="composer-mention-pop" role="listbox" aria-label={mentionState.kind === 'asset' ? '@ 引用资产' : '/ 调用 Skill'}>
              {mentionItems.map((m, idx) => (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIdx}
                  className={'cp-mention-item' + (idx === mentionIdx ? ' on' : '')}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    const next = draft.slice(0, mentionState.start) + m.insert + draft.slice(inputRef.current?.selectionStart ?? draft.length);
                    setDraft(next);
                    setMentionState(null);
                    window.setTimeout(() => inputRef.current?.focus(), 20);
                  }}
                >
                  <span>{m.label}</span>
                  {m.hint ? <small>{m.hint}</small> : null}
                </button>
              ))}
            </div>
          ) : null}
          <textarea
            ref={inputRef}
            value={draft}
            onPaste={handleComposerPaste}
            onChange={(event) => { setDraft(event.target.value); updateMentionFromCursor(event.target.value, event.target.selectionStart); }}
            onKeyDown={(event) => {
              if (mentionState && mentionItems.length > 0) {
                if (event.key === 'ArrowDown') { event.preventDefault(); setMentionIdx((i) => Math.min(mentionItems.length - 1, i + 1)); return; }
                if (event.key === 'ArrowUp') { event.preventDefault(); setMentionIdx((i) => Math.max(0, i - 1)); return; }
                if (event.key === 'Escape') { setMentionState(null); return; }
                if (event.key === 'Tab') {
                  event.preventDefault();
                  const m = mentionItems[Math.min(mentionIdx, mentionItems.length - 1)]!;
                  const next = draft.slice(0, mentionState.start) + m.insert + draft.slice(inputRef.current?.selectionStart ?? draft.length);
                  setDraft(next); setMentionState(null); return;
                }
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (mentionState && mentionItems.length > 0) {
                  const m = mentionItems[Math.min(mentionIdx, mentionItems.length - 1)]!;
                  const next = draft.slice(0, mentionState.start) + m.insert + draft.slice(inputRef.current?.selectionStart ?? draft.length);
                  setDraft(next); setMentionState(null); return;
                }
                submitDraft(draft);
              }
            }}
            placeholder={closed ? '点击左下角选择对话模型后开始…' : activeTurn ? '正在生成回复，可点击右下角停止…' : '和 Acme 一起创作，可直接 Ctrl+V 粘贴图片或文件…'}
            disabled={closed}
            rows={1}
            aria-label="对话输入"
          />
          <div className="cp-composer-bar">
            <div className="cp-composer-left">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                data-testid="composer-file-input"
                onChange={(e) => {
                  const list = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = '';
                  void uploadAttachmentFiles(list);
                }}
              />
              <button
                type="button"
                className="cp-icon-btn cp-attach-btn"
                data-testid="composer-attach-btn"
                title={'添加图片或文件附件（最多 ' + String(MAX_CHAT_ATTACHMENTS) + ' 个，单文件 ≤ 4MB），也可直接在输入框 Ctrl+V 粘贴'}
                aria-label="添加附件"
                disabled={closed || !projectId}
                onClick={() => fileInputRef.current?.click()}
              >
                <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15.5 10.5l-4.8 4.8a4 4 0 01-5.7-5.7l5.3-5.3a2.6 2.6 0 013.7 3.7l-4.9 4.9a1.3 1.3 0 01-1.9-1.9l4.4-4.4" /></svg>
              </button>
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
                  disabled={closed || send.isPending || retryTurnMutation.isPending || (draft.trim().length === 0 && attachments.length === 0) || attachments.some((a) => a.uploading)}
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
