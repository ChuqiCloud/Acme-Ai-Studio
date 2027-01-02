import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { ApiError, api } from '../../lib/api';
import { studio17Api } from '../../lib/studio17-api';
import { formatYuan, type CompareRoute, type CompareSession, type CompareSlot, type CreateCompareRequest } from '../../lib/studio17';
import type { MediaObjectItem, Shot } from '../../lib/types';
import { useMediaUrl } from '../MediaThumb';

/**
 * 多模型并排实时对比面板：
 * - 选择图片/视频对比，勾选 2–4 个模型（显示计费单位与单价、整批预估合计）
 * - 创建对比后内嵌确认卡（一次确认整批执行），绝不自动扣费
 * - 确认后轮询 getModelCompare 实时刷新各槽位状态，并排展示结果
 * - 支持 1–5 星评分、备注、采纳胜出模型；历史对比会话可切换查看
 */

interface ModelComparePanelProps {
  projectId: string;
  initialKind?: 'image' | 'video';
  initialShotId?: string | null;
  initialPrompt?: string;
}

interface ConfirmState {
  actionRequest: { id: string; title: string; summary: string };
  session: CompareSession;
  approved: boolean;
  cancelled: boolean;
}

interface QuoteItem { slotIndex?: number; unit?: string; unitAmountMinor?: number; estimatedMinor?: number; label?: string; }

const RATIOS = ['16:9', '9:16', '1:1'] as const;

const SLOT_STATUS_LABELS: Record<CompareSlot['status'], string> = {
  pending: '待确认', submitted: '生成中', ready: '已完成', failed: '失败', cancelled: '已取消',
};
const SESSION_STATUS_LABELS: Record<CompareSession['status'], string> = {
  draft: '草稿', quoted: '待确认', running: '生成中', completed: '全部完成', partial: '部分完成', failed: '失败', cancelled: '已取消',
};

const KIND_LABELS: Record<'image' | 'video', string> = { image: '图片对比', video: '视频对比' };

function routeKey(r: { channelId: string; modelId: string; operation: string }): string {
  return r.channelId + '|' + r.modelId + '|' + r.operation;
}

function unitText(unit: string): string {
  if (unit === 'image') return '按张';
  if (unit === 'second') return '按秒';
  if (unit === 'token') return '按 token';
  if (unit === 'minute') return '按分钟';
  return '按次';
}

function estimateRouteMinor(route: CompareRoute, kind: 'image' | 'video', durationSeconds: number): number {
  const units = kind === 'image' ? 1 : (route.unit === 'second' ? durationSeconds : 1);
  const amount = Number.isFinite(route.unitAmount) ? route.unitAmount : 0;
  const min = Number.isFinite(route.minimumCharge) ? route.minimumCharge : 0;
  return Math.max(min, units * amount);
}

function quoteItems(session: CompareSession): QuoteItem[] {
  const raw = session.quote?.items;
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is QuoteItem => typeof x === 'object' && x !== null);
}

function errText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detailCode === 'COMPARE_MODEL_COUNT') return '多模型对比需选择 2 到 4 个模型。';
    if (error.detailCode === 'COMPARE_ROUTE_UNAVAILABLE') return error.message || '所选模型当前不可用（未启用、协议不支持或超出项目出境策略）。';
    if (error.detailCode === 'BUDGET_EXHAUSTED') return error.message || '项目剩余预算不足以覆盖本次对比预估，请追加预算或减少模型。';
    return error.message;
  }
  return error instanceof Error ? error.message : '操作失败';
}

function timeLabel(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function slotHasPending(s: CompareSession): boolean {
  return s.slots.some((sl) => sl.status === 'pending' || sl.status === 'submitted');
}

function slotTerminalStatus(s: CompareSession): boolean {
  return s.status === 'completed' || s.status === 'partial' || s.status === 'failed' || s.status === 'cancelled';
}

// ---------- Slot card (own hook for media url) ----------

function CompareSlotCard({
  projectId, session, slot, mediaObjectFileId, busy, onRate, onAdopt,
}: {
  projectId: string;
  session: CompareSession;
  slot: CompareSlot;
  mediaObjectFileId: string | null;
  busy: boolean;
  onRate: (slot: CompareSlot, rating: number | null, note: string) => void;
  onAdopt: (slot: CompareSlot) => void;
}): JSX.Element {
  const fileId = slot.fileId || mediaObjectFileId || null;
  const media = useMediaUrl(projectId, fileId);
  const [videoBroken, setVideoBroken] = useState(false);
  const [note, setNote] = useState(slot.note ?? '');
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(() => { setVideoBroken(false); }, [fileId]);
  useEffect(() => { setNote(slot.note ?? ''); }, [slot.id, slot.note]);

  const qItem = quoteItems(session).find((it) => it.slotIndex === slot.slotIndex + 1 || it.slotIndex === slot.slotIndex);
  const statusLabel = SLOT_STATUS_LABELS[slot.status] ?? slot.status;
  const isImage = session.kind === 'image';
  const adopted = slot.adopted;
  const missingShotHint = session.kind === 'image' && !session.shotId;

  const commitNote = () => {
    if (note === (slot.note ?? '')) return;
    onRate(slot, slot.rating, note);
    setSavedFlash(true);
    window.setTimeout(() => setSavedFlash(false), 1600);
  };

  return (
    <article className={'mc-slot' + (adopted ? ' is-adopted' : '')} data-testid={'mc-slot-' + slot.id} data-slot-status={slot.status}>
      <div className="mc-slot-head">
        <div style={{ minWidth: 0 }}>
          <div className="mc-slot-label">{slot.label || (slot.modelId + ' · ' + slot.channelId)}</div>
          <div className="mc-slot-sub">{slot.modelId}{slot.modelVersion ? ' @' + slot.modelVersion : ''} · {slot.operation}{slot.region ? ' · ' + slot.region : ''}</div>
        </div>
        <div className="mc-slot-badges">
          {adopted && <span className="mc-adopted-badge" data-testid={'mc-slot-adopted-' + slot.id}>已采纳</span>}
          <span className={'mc-status-badge is-' + slot.status}>{statusLabel}</span>
        </div>
      </div>

      <div className="mc-slot-preview">
        {slot.status === 'ready' && fileId ? (
          media.failed ? (
            <div className="mc-slot-fallback">
              <span>素材读取失败（鉴权或文件缺失）</span>
              <span className="mc-muted">fileId: {fileId.slice(0, 12)}…</span>
            </div>
          ) : media.url === null ? (
            <div className="mc-slot-state">正在载入结果预览…</div>
          ) : isImage ? (
            <img src={media.url} alt={slot.label || slot.modelId} className="mc-slot-img" data-testid={'mc-slot-img-' + slot.id} />
          ) : videoBroken ? (
            <div className="mc-slot-fallback">
              <span>视频无法在卡片内解码播放</span>
              <a className="mc-open-file" href={media.url} target="_blank" rel="noreferrer">打开原文件</a>
            </div>
          ) : (
            <video
              src={media.url}
              className="mc-slot-video"
              controls
              playsInline
              preload="metadata"
              onError={() => setVideoBroken(true)}
              data-testid={'mc-slot-video-' + slot.id}
            />
          )
        ) : slot.status === 'ready' && !fileId && slot.mediaObjectId ? (
          <div className="mc-slot-state">结果已生成，正在解析媒体文件…</div>
        ) : slot.status === 'ready' ? (
          <div className="mc-slot-fallback">
            <span>结果已生成，但后端未返回可预览的 fileId</span>
            {slot.mediaObjectId && <span className="mc-muted">mediaObjectId: {slot.mediaObjectId}</span>}
          </div>
        ) : slot.status === 'failed' ? (
          <div className="mc-slot-state is-failed">生成失败</div>
        ) : slot.status === 'cancelled' ? (
          <div className="mc-slot-state">已取消，未扣费</div>
        ) : slot.status === 'submitted' ? (
          <div className="mc-slot-state is-running">生成中，等待模型返回结果…</div>
        ) : (
          <div className="mc-slot-state">待确认：点击上方确认卡后开始整批生成</div>
        )}
      </div>

      {slot.status === 'failed' && (
        <div className="mc-slot-error" role="alert" data-testid={'mc-slot-error-' + slot.id}>{slot.errorMessage || '模型生成失败（无详细错误信息）'}</div>
      )}

      <div className="mc-slot-price">
        {qItem && typeof qItem.estimatedMinor === 'number' ? (
          <>
            <span>预估</span><b>{formatYuan(qItem.estimatedMinor)}</b>
            {typeof qItem.unitAmountMinor === 'number' && (
              <><span>单价</span>{formatYuan(qItem.unitAmountMinor)}{qItem.unit ? ' / ' + (qItem.unit === 'image' ? '张' : qItem.unit === 'second' ? '秒' : qItem.unit) : ''}</>
            )}
          </>
        ) : (
          <span>价格见确认卡与上方预估</span>
        )}
      </div>

      <div className="mc-slot-rate">
        <span className="mc-muted">评分</span>
        <span className="mc-stars" role="group" aria-label={'给 ' + (slot.label || slot.modelId) + ' 评分'}>
          {[1, 2, 3, 4, 5].map((n) => (
            <button
              key={n}
              type="button"
              className={'mc-star' + ((slot.rating ?? 0) >= n ? ' is-on' : '')}
              disabled={busy || slot.status !== 'ready'}
              aria-label={n + ' 星'}
              title={slot.rating === n ? '点击取消评分' : '评 ' + n + ' 星'}
              onClick={() => onRate(slot, slot.rating === n ? null : n, note)}
              data-testid={'mc-slot-star-' + slot.id + '-' + n}
            >{slot.rating !== null && slot.rating >= n ? '★' : '☆'}</button>
          ))}
        </span>
        <span className="mc-muted">{slot.rating ? slot.rating + ' 星' : '未评分'}</span>
      </div>

      <div className="mc-note-row">
        <input
          className="mc-input"
          value={note}
          placeholder="备注（失焦或点保存提交）"
          onChange={(e) => setNote(e.target.value)}
          onBlur={commitNote}
          disabled={busy || slot.status !== 'ready'}
          aria-label="评分备注"
          data-testid={'mc-slot-note-' + slot.id}
        />
        <button
          type="button"
          className="mc-btn mc-btn-sm"
          disabled={busy || slot.status !== 'ready'}
          onClick={commitNote}
          data-testid={'mc-slot-note-save-' + slot.id}
        >{savedFlash ? '已保存' : '保存'}</button>
      </div>

      <div className="mc-slot-actions">
        <button
          type="button"
          className="mc-btn mc-btn-sm mc-btn-primary"
          disabled={busy || slot.status !== 'ready' || adopted}
          onClick={() => onAdopt(slot)}
          data-testid={'mc-slot-adopt-' + slot.id}
        >{adopted ? '已采纳' : (busy ? '处理中…' : '采纳此模型')}</button>
        {slot.status !== 'ready' && <span className="mc-hint">仅「已完成」的槽位可采纳</span>}
      </div>

      {adopted && missingShotHint && (
        <div className="mc-adopted-hint" data-testid={'mc-slot-adopted-hint-' + slot.id}>
          已标记为对比胜出；本次对比未关联镜头，如需写入镜头请关联镜头后采纳。
        </div>
      )}
      {!adopted && slot.status === 'ready' && missingShotHint && (
        <div className="mc-hint">未关联镜头：采纳后仅标记为对比胜出；如需写入镜头请关联镜头后采纳。</div>
      )}
    </article>
  );
}

// ---------- Main panel ----------

export function ModelComparePanel({ projectId, initialKind, initialShotId, initialPrompt }: ModelComparePanelProps): JSX.Element {
  const [kind, setKind] = useState<'image' | 'video'>(initialKind ?? 'image');
  const [routes, setRoutes] = useState<CompareRoute[]>([]);
  const [routesLoading, setRoutesLoading] = useState(true);
  const [routesError, setRoutesError] = useState<string | null>(null);

  const [prompt, setPrompt] = useState(initialPrompt ?? '');
  const [negativePrompt, setNegativePrompt] = useState('');
  const [showNegative, setShowNegative] = useState(false);
  const [ratio, setRatio] = useState<string>('16:9');
  const [durationSeconds, setDurationSeconds] = useState(5);
  const [shotId, setShotId] = useState<string>(initialShotId ?? '');
  const [shots, setShots] = useState<Shot[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState<'approve' | 'cancel' | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [sessions, setSessions] = useState<CompareSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<CompareSession | null>(null);
  const [pollingSessionId, setPollingSessionId] = useState<string | null>(null);

  const [mediaObjects, setMediaObjects] = useState<MediaObjectItem[]>([]);
  const [slotBusy, setSlotBusy] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => { activeSessionIdRef.current = activeSessionId; }, [activeSessionId]);

  // sync props
  useEffect(() => { if (initialKind) setKind(initialKind); }, [initialKind]);
  useEffect(() => { if (initialShotId) setShotId(initialShotId); }, [initialShotId]);
  useEffect(() => { if (initialPrompt !== undefined) setPrompt(initialPrompt); }, [initialPrompt]);

  // Load routes when kind changes
  const loadRoutes = useCallback(async (k: 'image' | 'video') => {
    setRoutesLoading(true);
    setRoutesError(null);
    try {
      const res = await studio17Api.compareRoutes(projectId, k);
      setRoutes(res.routes ?? []);
      setSelectedKeys([]);
    } catch (e) {
      setRoutesError(errText(e));
      setRoutes([]);
    } finally {
      setRoutesLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadRoutes(kind);
  }, [kind, loadRoutes]);

  const refreshSessions = useCallback(async (selectId?: string | null) => {
    try {
      const res = await studio17Api.listModelCompares(projectId);
      setSessions(res.sessions);
      setSessionsError(null);
      const targetId = selectId ?? activeSessionIdRef.current;
      if (targetId) {
        const found = res.sessions.find((s) => s.id === targetId) ?? null;
        if (found) {
          setActiveSession(found);
          setActiveSessionId(found.id);
        } else if (selectId) {
          // new session not in list? keep passed session
        }
      }
      return res.sessions;
    } catch (e) {
      setSessionsError(errText(e));
      return [] as CompareSession[];
    } finally {
      setSessionsLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    setSessionsLoading(true);
    void refreshSessions(null);
    let alive = true;
    api.shots(projectId).then((r) => { if (alive) setShots(r.shots); }).catch(() => undefined);
    api.mediaObjects(projectId).then((r) => { if (alive) setMediaObjects(r.mediaObjects); }).catch(() => undefined);
    return () => { alive = false; };
  }, [projectId, refreshSessions]);

  // Keep activeSession in sync when history list updates (unless dedicated poller owns it)
  useEffect(() => {
    if (!activeSessionId) return;
    if (pollingSessionId === activeSessionId) return;
    const found = sessions.find((s) => s.id === activeSessionId);
    if (found && found !== activeSession) setActiveSession(found);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, activeSessionId, pollingSessionId]);

  // Dedicated polling for the just-approved session (every 2.5s)
  useEffect(() => {
    if (!pollingSessionId) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const s = await studio17Api.getModelCompare(projectId, pollingSessionId);
        if (cancelled) return;
        setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
        setActiveSession((prev) => (prev && prev.id === s.id ? s : prev));
        setConfirm((prev) => (prev && prev.session.id === s.id ? { ...prev, session: s } : prev));
        if (!slotHasPending(s) || slotTerminalStatus(s)) setPollingSessionId(null);
      } catch {
        // transient errors keep polling; unmount/cleanup stops it
      }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [pollingSessionId, projectId]);

  // Background refresh of history list while any session is running
  const hasRunningSession = useMemo(() => sessions.some((s) => s.status === 'running'), [sessions]);
  useEffect(() => {
    if (!hasRunningSession) return;
    const timer = window.setInterval(() => {
      void studio17Api.listModelCompares(projectId).then((res) => {
        setSessions(res.sessions);
        const curId = activeSessionIdRef.current;
        if (curId) {
          const found = res.sessions.find((s) => s.id === curId);
          if (found && curId !== pollingSessionId) setActiveSession(found);
        }
        setConfirm((prev) => {
          if (!prev) return prev;
          const found = res.sessions.find((s) => s.id === prev.session.id);
          return found ? { ...prev, session: found } : prev;
        });
      }).catch(() => undefined);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasRunningSession, projectId, pollingSessionId]);

  const mediaObjectMap = useMemo(() => {
    const m = new Map<string, MediaObjectItem>();
    for (const mo of mediaObjects) m.set(mo.id, mo);
    return m;
  }, [mediaObjects]);

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const selectedRoutes = useMemo(() => routes.filter((r) => selectedSet.has(routeKey(r))), [routes, selectedSet]);
  const totalEstimateMinor = useMemo(
    () => selectedRoutes.reduce((s, r) => s + estimateRouteMinor(r, kind, durationSeconds), 0),
    [selectedRoutes, kind, durationSeconds],
  );
  const canSubmit = prompt.trim().length > 0 && selectedRoutes.length >= 2 && selectedRoutes.length <= 4 && !submitting;
  const countProblem = selectedRoutes.length < 2
    ? '至少需要选择 2 个模型才能发起对比'
    : selectedRoutes.length > 4
      ? '最多只能选择 4 个模型（当前已选 ' + selectedRoutes.length + ' 个）'
      : null;

  const toggleRoute = (key: string) => {
    setSelectedKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const submitCompare = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    setActionMessage(null);
    try {
      const body: CreateCompareRequest = {
        kind,
        prompt: prompt.trim(),
        ...(negativePrompt.trim() ? { negativePrompt: negativePrompt.trim() } : {}),
        ratio,
        ...(kind === 'video' ? { durationSeconds: Math.min(15, Math.max(1, Math.round(durationSeconds))) } : {}),
        shotId: shotId || null,
        models: selectedRoutes.map((r) => ({ channelId: r.channelId, modelId: r.modelId, modelVersion: r.modelVersion, region: r.region })),
      };
      const res = await studio17Api.createModelCompare(projectId, body);
      const newSession = res.session;
      setSessions((prev) => [newSession, ...prev.filter((s) => s.id !== newSession.id)]);
      setActiveSession(newSession);
      setActiveSessionId(newSession.id);
      setConfirm({ actionRequest: res.actionRequest, session: newSession, approved: res.autoApproved, cancelled: false });
      setConfirmError(null);
      if (res.autoApproved) setPollingSessionId(newSession.id);
      // If conversationId is missing, refresh list to pick it up
      if (!newSession.conversationId) {
        void refreshSessions(newSession.id);
      }
    } catch (e) {
      setSubmitError(errText(e));
    } finally {
      setSubmitting(false);
    }
  };

  const ensureConversationId = async (sessionId: string, current: string | null): Promise<string | null> => {
    if (current) return current;
    try {
      const res = await studio17Api.listModelCompares(projectId);
      setSessions(res.sessions);
      return res.sessions.find((s) => s.id === sessionId)?.conversationId ?? null;
    } catch {
      return null;
    }
  };

  const approveConfirm = async () => {
    if (!confirm || confirm.approved || confirm.cancelled || confirmBusy) return;
    setConfirmBusy('approve');
    setConfirmError(null);
    try {
      const convId = await ensureConversationId(confirm.session.id, confirm.session.conversationId);
      if (!convId) {
        setConfirmError('未找到确认卡所属的对话会话，无法提交。请稍后重试，或在对话中确认该确认卡。');
        return;
      }
      await api.decideConversationAction(convId, confirm.actionRequest.id, 'approve');
      setConfirm((c) => (c ? { ...c, approved: true, session: { ...c.session, conversationId: convId } } : c));
      setPollingSessionId(confirm.session.id);
      try {
        const s = await studio17Api.getModelCompare(projectId, confirm.session.id);
        setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
        setActiveSession((prev) => (prev && prev.id === s.id ? s : prev));
        setConfirm((prev) => (prev && prev.session.id === s.id ? { ...prev, session: s } : prev));
        if (!slotHasPending(s) || slotTerminalStatus(s)) setPollingSessionId(null);
      } catch {
        // polling effect will fetch
      }
    } catch (e) {
      setConfirmError(errText(e));
    } finally {
      setConfirmBusy(null);
    }
  };

  const cancelConfirm = async () => {
    if (!confirm || confirm.approved || confirm.cancelled || confirmBusy) return;
    setConfirmBusy('cancel');
    setConfirmError(null);
    try {
      const convId = await ensureConversationId(confirm.session.id, confirm.session.conversationId);
      if (!convId) {
        setConfirmError('未找到确认卡所属的对话会话，无法取消。');
        return;
      }
      await api.decideConversationAction(convId, confirm.actionRequest.id, 'cancel');
      setConfirm((c) => (c ? { ...c, cancelled: true } : c));
      setPollingSessionId((cur) => (cur === confirm.session.id ? null : cur));
      const list = await refreshSessions(confirm.session.id);
      const found = list.find((s) => s.id === confirm.session.id);
      if (found) {
        setActiveSession(found);
        setActiveSessionId(found.id);
      }
    } catch (e) {
      setConfirmError(errText(e));
    } finally {
      setConfirmBusy(null);
    }
  };

  const selectSession = (s: CompareSession) => {
    setActiveSession(s);
    setActiveSessionId(s.id);
    setActionMessage(null);
    setConfirmError(null);
  };

  const applySessionUpdate = (s: CompareSession) => {
    setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
    setActiveSession((prev) => (prev && prev.id === s.id ? s : prev));
    setConfirm((prev) => (prev && prev.session.id === s.id ? { ...prev, session: s } : prev));
  };

  const rateSlot = async (slot: CompareSlot, rating: number | null, note: string) => {
    if (!activeSession) return;
    setSlotBusy(slot.id);
    setActionMessage(null);
    try {
      const updated = await studio17Api.rateCompareSlot(projectId, activeSession.id, slot.id, { rating, note });
      applySessionUpdate(updated);
    } catch (e) {
      setActionMessage('评分保存失败：' + errText(e));
    } finally {
      setSlotBusy(null);
    }
  };

  const adoptSlot = async (slot: CompareSlot) => {
    if (!activeSession) return;
    setSlotBusy(slot.id);
    setActionMessage(null);
    try {
      const updated = await studio17Api.adoptCompareSlot(projectId, activeSession.id, slot.id);
      applySessionUpdate(updated);
      setActionMessage(updated.shotId
        ? '已采纳「' + (slot.label || slot.modelId) + '」并写入关联镜头。'
        : '已采纳「' + (slot.label || slot.modelId) + '」：已标记为对比胜出；如需写入镜头请关联镜头后采纳。');
    } catch (e) {
      setActionMessage('采纳失败：' + errText(e));
    } finally {
      setSlotBusy(null);
    }
  };

  const routesAvailable = routes.length >= 2;
  const activeSlots = useMemo(() => {
    if (!activeSession) return [];
    return [...activeSession.slots].sort((a, b) => a.slotIndex - b.slotIndex);
  }, [activeSession]);

  const confirmVisible = confirm !== null && activeSessionId === confirm.session.id;
  // Prefer the live polled/updated session for this id so the confirm card reflects real slot progress
  // (ready / partial / failed / cancelled) instead of staying stuck at "approved = generating".
  const confirmLiveSession = useMemo(() => {
    if (!confirm) return null;
    if (activeSession && activeSession.id === confirm.session.id) return activeSession;
    const fromList = sessions.find((s) => s.id === confirm.session.id);
    return fromList ?? confirm.session;
  }, [confirm, activeSession, sessions]);

  const confirmView = useMemo(() => {
    if (!confirm || !confirmLiveSession) return null;
    const s = confirmLiveSession;
    const slots = s.slots ?? [];
    const totalSlots = slots.length;
    const cancelled = confirm.cancelled || s.status === 'cancelled';
    const slotCounts = {
      pending: slots.filter((x) => x.status === 'pending').length,
      submitted: slots.filter((x) => x.status === 'submitted').length,
      ready: slots.filter((x) => x.status === 'ready').length,
      failed: slots.filter((x) => x.status === 'failed').length,
      cancelled: slots.filter((x) => x.status === 'cancelled').length,
    };
    const allTerminalBySlots = totalSlots > 0 && slots.every((x) => x.status === 'ready' || x.status === 'failed' || x.status === 'cancelled');
    const isTerminal = cancelled || slotTerminalStatus(s) || allTerminalBySlots;
    const approved = !cancelled && (confirm.approved || (s.status !== 'quoted' && s.status !== 'draft'));

    let badgeClass = 'quoted';
    let badgeText = '待确认';
    let approveLabel = '一次确认整批执行（' + formatYuan(s.quotedMinor) + '）';
    let note: { kind: 'ok' | 'muted' | 'error'; text: string; testId: string } | null = null;

    if (cancelled || (isTerminal && slotCounts.cancelled > 0 && slotCounts.ready === 0 && slotCounts.failed === 0)) {
      badgeClass = 'cancelled';
      badgeText = '已取消';
      approveLabel = '已取消';
      note = { kind: 'muted', text: '已取消本次对比，不会产生新的扣费；已提交槽位的状态以各模型回执为准。', testId: 'mc-confirm-cancelled-note' };
    } else if (isTerminal) {
      const failedOrCancelled = slotCounts.failed + slotCounts.cancelled;
      badgeClass = slotCounts.failed === 0 && slotCounts.cancelled === 0 ? 'completed' : (slotCounts.ready > 0 ? 'partial' : 'failed');
      badgeText = failedOrCancelled === 0 ? '全部完成（' + slotCounts.ready + '/' + totalSlots + '）' : (slotCounts.ready > 0 ? '部分完成' : '未完成') + '（成功 ' + slotCounts.ready + ' / 失败 ' + slotCounts.failed + (slotCounts.cancelled > 0 ? ' / 取消 ' + slotCounts.cancelled : '') + '）';
      approveLabel = failedOrCancelled === 0 ? '已全部完成（' + slotCounts.ready + '/' + totalSlots + '）' : '已结束（成功 ' + slotCounts.ready + '/' + totalSlots + '）';
      note = failedOrCancelled === 0
        ? { kind: 'ok', text: '全部 ' + totalSlots + ' 个模型已生成完成，可在下方并排对比、评分与采纳；确认卡已关闭，无需再次提交或取消。', testId: 'mc-confirm-completed-note' }
        : { kind: failedOrCancelled > 0 && slotCounts.ready === 0 ? 'error' : 'muted', text: '本轮对比已结束：成功 ' + slotCounts.ready + ' 个、失败 ' + slotCounts.failed + ' 个' + (slotCounts.cancelled ? '、取消 ' + slotCounts.cancelled + ' 个' : '') + '。可修改模型或提示词后重新发起新对比。', testId: 'mc-confirm-finished-note' };
    } else if (approved) {
      badgeClass = 'running';
      badgeText = '已提交，生成中（已完成 ' + slotCounts.ready + '/' + totalSlots + '）';
      approveLabel = '已提交，生成中…（' + slotCounts.ready + '/' + totalSlots + '）';
      note = { kind: 'ok', text: '已确认并开始整批生成，每 2.5 秒自动刷新各模型进度；已完成的模型可直接在下方预览。', testId: 'mc-confirm-approved-note' };
    }

    return { session: s, totalSlots, cancelled, approved, isTerminal, badgeClass, badgeText, approveLabel, note };
  }, [confirm, confirmLiveSession]);

  return (
    <section className="mc-panel" data-testid="model-compare-panel">
      <div className="mc-header">
        <div>
          <div className="mc-title">多模型并排实时对比</div>
          <p className="mc-sub">同一条提示词同时提交 2–4 个模型；先出确认卡，点一次确认整批执行（确认前 0 扣费）。</p>
        </div>
        <div className="mc-kind-switch" role="tablist" aria-label="对比类型">
          {(['image', 'video'] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={kind === k}
              className={'mc-kind-btn' + (kind === k ? ' is-active' : '')}
              onClick={() => { if (kind !== k) { setKind(k); setSubmitError(null); } }}
              data-testid={'mc-kind-' + k}
            >{KIND_LABELS[k]}</button>
          ))}
        </div>
      </div>

      <div className="mc-layout">
        {/* History sidebar */}
        <aside className="mc-history" data-testid="mc-history">
          <div className="mc-history-head">
            <h3>历史对比会话</h3>
            <button type="button" className="mc-btn mc-btn-sm" onClick={() => void refreshSessions(null)} data-testid="mc-refresh-history">刷新</button>
          </div>
          {sessionsError && <div className="mc-error" role="alert">{sessionsError}</div>}
          {sessionsLoading ? (
            <div className="mc-muted">正在加载…</div>
          ) : sessions.length === 0 ? (
            <div className="mc-muted">还没有对比会话。在右侧选择 2–4 个模型并生成对比确认卡。</div>
          ) : (
            <ul className="mc-history-list">
              {sessions.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    className={'mc-history-item' + (activeSessionId === s.id ? ' is-active' : '')}
                    onClick={() => selectSession(s)}
                    data-testid={'mc-session-' + s.id}
                  >
                    <span className="mc-history-prompt">{s.prompt || '（无提示词）'}</span>
                    <span className="mc-history-meta">
                      <span className={'mc-kind-dot mc-kind-' + s.kind}>{KIND_LABELS[s.kind]}</span>
                      <span className={'mc-status-badge is-' + s.status}>{SESSION_STATUS_LABELS[s.status] ?? s.status}</span>
                      <span>{formatYuan(s.quotedMinor)}</span>
                      <span>{timeLabel(s.createdAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        {/* Main column */}
        <div className="mc-main">
          {/* Form */}
          <div className="mc-section" data-testid="mc-form">
            <div className="mc-section-title">
              <span>① 对比内容</span>
              <span className="mc-muted">{KIND_LABELS[kind]}</span>
            </div>
            <div className="mc-form-grid">
              <div className="mc-field mc-field-full">
                <label className="mc-field-label" htmlFor="mc-prompt-input">提示词（必填）</label>
                <textarea
                  id="mc-prompt-input"
                  className="mc-textarea"
                  rows={3}
                  value={prompt}
                  onChange={(e) => { setPrompt(e.target.value); setSubmitError(null); }}
                  placeholder={kind === 'image' ? '描述要生成的画面，例如：雨夜霓虹街道，主角撑黑伞回头，电影感浅景深' : '描述要生成的视频镜头，例如：镜头缓慢推近，人物在窗边转身，暖光逆光，电影质感'}
                  data-testid="mc-prompt"
                />
              </div>
              <div className="mc-field mc-field-full">
                <button type="button" className="mc-btn mc-btn-sm mc-btn-ghost mc-negative-toggle" onClick={() => setShowNegative((v) => !v)} data-testid="mc-negative-toggle">
                  {showNegative ? '▾ 收起负面提示词' : '▸ 负面提示词（可选）'}{negativePrompt.trim() && !showNegative ? ' · 已填写' : ''}
                </button>
                {showNegative && (
                  <textarea
                    className="mc-textarea"
                    rows={2}
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                    placeholder="不希望出现的元素，例如：模糊、畸形手指、水印、过曝"
                    aria-label="负面提示词"
                    data-testid="mc-negative"
                  />
                )}
              </div>
              <div className="mc-field">
                <label className="mc-field-label" htmlFor="mc-ratio-select">画面比例</label>
                <select id="mc-ratio-select" className="mc-select" value={ratio} onChange={(e) => setRatio(e.target.value)} data-testid="mc-ratio">
                  {RATIOS.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </div>
              {kind === 'video' && (
                <div className="mc-field">
                  <label className="mc-field-label" htmlFor="mc-duration-input">视频时长（1–15 秒）</label>
                  <input
                    id="mc-duration-input"
                    type="number"
                    className="mc-input"
                    min={1}
                    max={15}
                    step={1}
                    value={durationSeconds}
                    onChange={(e) => {
                      const raw = Number(e.target.value);
                      setDurationSeconds(Number.isFinite(raw) ? Math.min(15, Math.max(1, Math.round(raw))) : 5);
                    }}
                    data-testid="mc-duration"
                  />
                </div>
              )}
              <div className="mc-field">
                <label className="mc-field-label" htmlFor="mc-shot-select">关联镜头（可选）</label>
                <select id="mc-shot-select" className="mc-select" value={shotId} onChange={(e) => setShotId(e.target.value)} data-testid="mc-shot">
                  <option value="">不关联镜头</option>
                  {shots.map((s) => <option key={s.id} value={s.id}>镜 {s.shotNo} · {s.title || '未命名'}</option>)}
                </select>
              </div>
            </div>
          </div>

          {/* Route selection */}
          <div className="mc-section" data-testid="mc-model-section">
            <div className="mc-section-title">
              <span>② 选择对比模型（2–4 个）</span>
              {routesLoading && <span className="mc-muted">正在读取可用模型路由…</span>}
              {!routesLoading && !routesError && <span className="mc-muted">共找到 {routes.length} 个可用路由</span>}
            </div>
            {routesError && (
              <div className="mc-error" role="alert">
                读取模型路由失败：{routesError}{' '}
                <button type="button" className="mc-btn mc-btn-sm" onClick={() => void loadRoutes(kind)}>重试</button>
              </div>
            )}
            {!routesLoading && !routesError && !routesAvailable && (
              <div className="mc-empty" data-testid="mc-routes-empty">
                当前可用模型不足 2 个（找到 {routes.length} 个），请先在『模型配置』中启用更多图像/视频模型路由后再发起对比。
              </div>
            )}
            {!routesLoading && !routesError && routesAvailable && (
              <div className="mc-routes" data-testid="mc-routes">
                {routes.map((r) => {
                  const key = routeKey(r);
                  const checked = selectedSet.has(key);
                  const est = estimateRouteMinor(r, kind, durationSeconds);
                  return (
                    <label
                      key={key}
                      className={'mc-route' + (checked ? ' is-checked' : '')}
                      data-testid={'mc-route-' + key}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleRoute(key)}
                      />
                      <span className="mc-route-body">
                        <span className="mc-route-title">
                          <b>{r.label || r.modelId}</b>
                          <span className="mc-route-op">{unitText(r.unit)}</span>
                        </span>
                        <span className="mc-route-meta">
                          单价 <span className="mc-route-price">{formatYuan(r.unitAmount)}</span> / {r.unit === 'image' ? '张' : r.unit === 'second' ? '秒' : r.unit === 'token' ? 'token' : '次'}
                          {r.minimumCharge > 0 ? ' · 最低消费 ' + formatYuan(r.minimumCharge) : ''} · 预估 <span className="mc-route-price">{formatYuan(est)}</span>
                        </span>
                        <span className="mc-route-meta">
                          {r.channelName} · {r.modelId}{r.modelVersion ? ' @' + r.modelVersion : ''} · {r.operation}{r.region ? ' · ' + r.region : ''}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            {routesAvailable && (
              <div className="mc-submit-row">
                <div>
                  <div className="mc-summary" data-testid="mc-summary">
                    已选 {selectedRoutes.length}/4 个模型 · 整批预估合计 {formatYuan(totalEstimateMinor)}
                  </div>
                  {countProblem && <div className="mc-warn" data-testid="mc-count-problem">{countProblem}</div>}
                  {!prompt.trim() && <div className="mc-warn">请先填写提示词（必填）后再生成对比确认卡</div>}
                  {submitError && <div className="mc-error" role="alert" style={{ marginTop: 6 }} data-testid="mc-submit-error">{submitError}</div>}
                </div>
                <button
                  type="button"
                  className="mc-btn mc-btn-primary"
                  disabled={!canSubmit}
                  onClick={() => void submitCompare()}
                  data-testid="mc-submit"
                >
                  {submitting ? '正在创建确认卡…' : '生成对比确认卡'}
                </button>
              </div>
            )}
          </div>

          {/* Confirm card */}
          {confirmVisible && confirm && confirmView && (
            <div className="mc-confirm" data-testid="compare-confirm-card">
              <div className="mc-confirm-head">
                <h3>{confirm.actionRequest.title}</h3>
                <span className={'mc-status-badge is-' + confirmView.badgeClass} data-testid="mc-confirm-status-badge">
                  {confirmView.badgeText}
                </span>
              </div>
              <pre className="mc-confirm-summary" data-testid="mc-confirm-summary">{
                confirmView.approved || confirmView.isTerminal || confirmView.cancelled
                  ? [
                      '提示词：' + (confirmView.session.prompt || '—'),
                      '对比模型（' + confirmView.totalSlots + ' 个）：' + confirmView.session.slots.map((sl, i) => (i + 1) + '. ' + (sl.label || sl.modelId) + '（' + (SLOT_STATUS_LABELS[sl.status] ?? sl.status) + '）').join('；'),
                      '整批预估合计：' + formatYuan(confirmView.session.quotedMinor),
                    ].join('\n')
                  : confirm.actionRequest.summary
              }</pre>
              <div className="mc-confirm-note">
                {confirmView.isTerminal
                  ? '本批对比已结束，下方为各模型最终结果。可调整模型或提示词后重新生成新的对比确认卡。'
                  : confirmView.approved
                    ? '已提交整批生成，确认与取消按钮已锁定，下方实时展示每个模型的独立状态。'
                    : '仅创建确认卡，不会自动扣费。点击确认后一次提交全部 ' + confirmView.totalSlots + ' 个模型；生成结果在下方并排展示。'}
              </div>
              {confirmView.note && (
                <div
                  className={confirmView.note.kind === 'ok' ? 'mc-note-ok' : confirmView.note.kind === 'error' ? 'mc-error' : 'mc-note'}
                  data-testid={confirmView.note.testId}
                >
                  {confirmView.note.text}
                </div>
              )}
              {confirmError && <div className="mc-error" role="alert" data-testid="mc-confirm-error">{confirmError}</div>}
              <div className="mc-confirm-actions">
                <button
                  type="button"
                  className="mc-btn mc-btn-primary"
                  disabled={confirmView.approved || confirmView.cancelled || confirmView.isTerminal || confirmBusy !== null}
                  onClick={() => void approveConfirm()}
                  data-testid="mc-confirm-approve"
                >
                  {confirmBusy === 'approve' ? '正在提交…' : confirmView.approveLabel}
                </button>
                <button
                  type="button"
                  className="mc-btn mc-btn-danger"
                  disabled={confirmView.approved || confirmView.cancelled || confirmView.isTerminal || confirmBusy !== null}
                  onClick={() => void cancelConfirm()}
                  data-testid="mc-confirm-cancel"
                >
                  {confirmBusy === 'cancel' ? '正在取消…' : '取消本次对比'}
                </button>
              </div>
            </div>
          )}

          {/* Active session grid */}
          {actionMessage && <div className="mc-note" role="status" data-testid="mc-action-message">{actionMessage}</div>}
          {activeSession && (
            <div className="mc-section" data-testid="mc-result-section">
              <div className="mc-current-head">
                <div className="mc-section-title">
                  <span>③ 并排对比结果</span>
                  <span className={'mc-status-badge is-' + activeSession.status}>{SESSION_STATUS_LABELS[activeSession.status] ?? activeSession.status}</span>
                </div>
                <div className="mc-current-meta">
                  <span>{KIND_LABELS[activeSession.kind]}</span>
                  <span>比例 {activeSession.ratio || '—'}</span>
                  {activeSession.kind === 'video' && <span>{activeSession.durationSeconds}s</span>}
                  <span>预估合计 {formatYuan(activeSession.quotedMinor)}</span>
                  {activeSession.shotId && <span>关联镜头 {shots.find((s) => s.id === activeSession.shotId)?.shotNo ? '镜 ' + shots.find((s) => s.id === activeSession.shotId)?.shotNo : '已关联'}</span>}
                  {!activeSession.shotId && <span>未关联镜头</span>}
                </div>
              </div>
              <div className="mc-current-prompt"><span>提示词：</span>{activeSession.prompt}{activeSession.negativePrompt ? '　｜ 负面：' + activeSession.negativePrompt : ''}</div>
              <div className="mc-compare-grid" data-testid="mc-compare-grid">
                {activeSlots.map((slot) => {
                  const moFile = slot.mediaObjectId ? mediaObjectMap.get(slot.mediaObjectId)?.fileId ?? null : null;
                  return (
                    <CompareSlotCard
                      key={slot.id}
                      projectId={projectId}
                      session={activeSession}
                      slot={slot}
                      mediaObjectFileId={moFile}
                      busy={slotBusy === slot.id}
                      onRate={(s, rating, note) => void rateSlot(s, rating, note)}
                      onAdopt={(s) => void adoptSlot(s)}
                    />
                  );
                })}
              </div>
              {activeSlots.length > 0 && activeSlots.every((s) => s.status === 'pending') && !confirmVisible && (
                <div className="mc-hint">该会话的槽位均为「待确认」状态。若确认卡已在对话中，请到对话里确认；或重新发起一次对比。</div>
              )}
            </div>
          )}
          {!activeSession && !sessionsLoading && (
            <div className="mc-section" data-testid="mc-no-session">
              <div className="mc-hint">选择 2–4 个模型并生成对比确认卡后，这里会并排显示每个模型的实时状态与结果。</div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
