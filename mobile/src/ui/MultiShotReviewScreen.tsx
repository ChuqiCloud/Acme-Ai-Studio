import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import type { ApiClient } from '../lib/api';
import { describeApiError } from '../lib/errors';
import {
  makeAnnotationDraft, annotationDraftBody,
  type ReviewDraft,
} from '../lib/offlineDrafts';
import {
  candidateStatusLabel, candidateStatusTone, pickShotReview,
  reviewShotStatusLabel, reviewShotStatusTone,
} from '../lib/review';
import { formatTimecode, shotReviewProgress } from '../lib/bottomTabs';
import { draftQueue } from '../state/drafts';
import type {
  Project, ProjectReviewState, ProShotList, ReviewAnnotation, ShotReviewSummary, SyncOverview,
} from '../lib/types';
import { toDataUri } from './ShotReviewScreen';
import { theme, toneColor } from './theme';

/** Default nominal frame rate when neither content shots nor review data provide one. */
const DEFAULT_FPS_NUM = 24;
const DEFAULT_FPS_DEN = 1;
/** Fallback frame range when a shot's durationFrames is unknown. */
const FALLBACK_MAX_FRAMES = 150;
/** Candidate previews fetched per expanded shot list render (bounded to stay light on mobile). */
const MAX_PREVIEWS = 24;

const CURRENCY_SIGN: Record<string, string> = { CNY: '¥', USD: '$', EUR: '€' };

function money(minor: number, currency: string): string {
  const sign = CURRENCY_SIGN[currency] ?? '';
  return sign + (minor / 100).toFixed(2);
}

function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) + '…' : id;
}

interface PendingQuoteView {
  quoteId: string;
  amount: number;
  currency: string;
  label: string;
  status: string | null;
  blockingReasons: string[];
  /** True when the server says this quote can be confirmed right now. */
  canConfirm: boolean;
  /** True when the quote is already confirmed but its batch has not been dispatched yet. */
  readyForBatch: boolean;
  /** Existing batch id when the quote has already been dispatched. */
  batchId: string | null;
}

/**
 * Collects real quote ids from syncOverview only (approvalScope + repairShots[].repairPlans
 * repairQuoteId). Never synthesizes a quote when the server did not return one.
 */
function quotesOf(overview: SyncOverview | null): PendingQuoteView[] {
  if (overview === null) return [];
  const out: PendingQuoteView[] = [];
  const seen = new Set<string>();
  const scope = overview.approvalScope;
  if (scope !== null && scope.quoteId.length > 0 && !seen.has(scope.quoteId)) {
    seen.add(scope.quoteId);
    out.push({
      quoteId: scope.quoteId,
      amount: scope.totalAmount,
      currency: scope.currency,
      label: '项目批次报价 · ' + scope.nodeCount + ' 个节点',
      status: scope.status,
      blockingReasons: scope.canConfirm ? [] : scope.blockingReasons,
      canConfirm: scope.canConfirm && scope.fresh && scope.status === 'open',
      readyForBatch: scope.status === 'confirmed' && scope.batchId === null,
      batchId: scope.batchId,
    });
  }
  for (const shot of overview.repairShots) {
    for (const plan of shot.repairPlans) {
      const qid = plan.repairQuoteId;
      if (qid === null || qid.length === 0 || seen.has(qid)) continue;
      seen.add(qid);
      const status = plan.quoteStatus;
      out.push({
        quoteId: qid,
        amount: plan.totalAmount,
        currency: plan.currency,
        label: '第 ' + shot.shotNo + ' 镜返修报价 · 重做 ' + plan.redoNodeKeys.length + ' 个节点',
        status,
        blockingReasons: [],
        canConfirm: status === 'open' || status === null,
        readyForBatch: status === 'confirmed' && plan.batchId === null,
        batchId: plan.batchId,
      });
    }
  }
  return out;
}

function draftTitle(d: ReviewDraft): string {
  if (d.kind === 'annotation') {
    return '批注草稿 · 候选 V' + d.candidateVersion + ' · 源帧 ' + d.sourceFrame + (d.blocking ? ' · 阻断' : '');
  }
  return '结论草稿 · 候选 V' + d.candidateVersion;
}


/** Tap / drag frame slider (no third-party slider dependency); maps track x to 0..maxFrame. */
function FrameSlider(props: { frame: number; maxFrame: number; onChange(next: number): void }) {
  const [trackWidth, setTrackWidth] = useState(0);
  const maxFrame = Math.max(1, Math.floor(props.maxFrame));
  const clamped = Math.max(0, Math.min(maxFrame, Math.floor(props.frame)));
  const ratio = clamped / maxFrame;
  const inset = 8;
  const usable = Math.max(1, trackWidth - inset * 2);
  const thumbLeft = inset + ratio * usable;

  function setFromX(x: number): void {
    if (trackWidth <= 0) return;
    const clampedX = Math.max(0, Math.min(usable, x - inset));
    const next = Math.round((clampedX / usable) * maxFrame);
    props.onChange(next);
  }

  return (
    <View
      style={styles.sliderTrack}
      onLayout={(e) => setTrackWidth(e.nativeEvent.layout.width)}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={'帧滑条'}
      accessibilityValue={{ min: 0, max: maxFrame, now: clamped }}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderGrant={(e) => setFromX(e.nativeEvent.locationX)}
      onResponderMove={(e) => setFromX(e.nativeEvent.locationX)}
    >
      <View style={[styles.sliderFill, { width: Math.max(0, thumbLeft - inset) }]} />
      <View style={[styles.sliderThumb, { left: Math.max(0, thumbLeft - 8) }]} />
    </View>
  );
}

function errorShape(cause: unknown): { status?: number; code?: string; detailCode?: string | null; message?: string; details?: unknown } {
  if (typeof cause !== 'object' || cause === null) return {};
  const e = cause as { status?: unknown; code?: unknown; detailCode?: unknown; message?: unknown; details?: unknown };
  const out: { status?: number; code?: string; detailCode?: string | null; message?: string; details?: unknown } = {};
  if (typeof e.status === 'number') out.status = e.status;
  if (typeof e.code === 'string') out.code = e.code;
  if (typeof e.detailCode === 'string' || e.detailCode === null) out.detailCode = e.detailCode;
  if (typeof e.message === 'string') out.message = e.message;
  if ('details' in e) out.details = e.details;
  return out;
}

export interface MultiShotReviewScreenProps {
  api: ApiClient;
  project: Project;
  userId: string;
  instanceUrl: string;
  onBack(): void;
}

/**
 * Native multi-shot review (preview.17): one screen to review every shot of a project.
 * Top: progress summary + pending quote confirmation card. List: each shot row expands to
 * candidates (inline previews, adopt button), timed frame annotations, decisions and drafts.
 */
export function MultiShotReviewScreen(props: MultiShotReviewScreenProps) {
  const { api, project } = props;
  const [state, setState] = useState<ProjectReviewState | null>(null);
  const [proShots, setProShots] = useState<ProShotList | null>(null);
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [contentShots, setContentShots] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expandedShotId, setExpandedShotId] = useState<string | null>(null);
  const [selectedCandidateByShot, setSelectedCandidateByShot] = useState<Record<string, string>>({});
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [annotationText, setAnnotationText] = useState('');
  const [blocking, setBlocking] = useState(false);
  const [frameByShot, setFrameByShot] = useState<Record<string, number>>({});
  const [reason, setReason] = useState('');
  const [drafts, setDrafts] = useState<ReviewDraft[]>([]);
  const [quoteBusy, setQuoteBusy] = useState<string | null>(null);
  const [previewEpoch, setPreviewEpoch] = useState(0);
  const [confirmedByQuote, setConfirmedByQuote] = useState<Record<string, { reservationId: string; budgetText: string; amount: number; currency: string; label: string }>>({});
  const [batchByQuote, setBatchByQuote] = useState<Record<string, { batchId: string; produced: number; total: number; status: string }>>({});

  const load = useCallback(async (): Promise<void> => {
    setLoadError(null);
    const [reviewRes, proRes, overviewRes, shotsRes] = await Promise.allSettled([
      api.reviewState(project.id),
      api.proShots(project.id),
      api.syncOverview(project.id),
      api.shots(project.id),
    ]);
    if (reviewRes.status === 'fulfilled') {
      setState(reviewRes.value);
    } else {
      setLoadError(describeApiError(reviewRes.reason));
    }
    if (proRes.status === 'fulfilled') setProShots(proRes.value);
    if (overviewRes.status === 'fulfilled') setOverview(overviewRes.value);
    if (shotsRes.status === 'fulfilled') {
      const map: Record<string, number> = {};
      for (const s of shotsRes.value.shots) map[s.id] = s.durationFrames;
      setContentShots(map);
    }
  }, [api, project.id]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void load().finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [load]);

  const loadDrafts = useCallback(async () => {
    await draftQueue.ensureLoaded();
    setDrafts(draftQueue.list().filter((d) => d.projectId === project.id));
  }, [project.id]);

  useEffect(() => {
    let active = true;
    void loadDrafts();
    const off = draftQueue.subscribe(() => { if (active) setDrafts(draftQueue.list().filter((d) => d.projectId === project.id)); });
    return () => { active = false; off(); };
  }, [loadDrafts, project.id]);

  const shots = useMemo<ShotReviewSummary[]>(() => {
    if (state === null) return [];
    return state.shots.slice().sort((a, b) => a.shotNo - b.shotNo);
  }, [state]);
  const progress = useMemo(() => shotReviewProgress(shots), [shots]);

  const proByShot = useMemo(() => {
    const map: Record<string, ProShotList['shots'][number]> = {};
    if (proShots !== null) for (const s of proShots.shots) map[s.shotId] = s;
    return map;
  }, [proShots]);

  const maxFrameFor = useCallback((shotId: string): number => {
    const pro = proByShot[shotId];
    const frames = pro !== undefined && pro.durationFrames > 0 ? pro.durationFrames : contentShots[shotId];
    if (frames !== undefined && frames > 0) return Math.floor(frames);
    return FALLBACK_MAX_FRAMES;
  }, [contentShots, proByShot]);

  // Fetch candidate previews for the expanded shot only (bounded).
  const expandedView = useMemo(() => (state !== null && expandedShotId !== null ? pickShotReview(state, expandedShotId) : null), [state, expandedShotId]);
  const expandedCandidates = expandedView?.candidates ?? [];
  const expandedSelected = useMemo(() => {
    if (expandedShotId === null) return null;
    const selectedId = selectedCandidateByShot[expandedShotId];
    return expandedCandidates.find((c) => c.candidateId === selectedId) ?? expandedCandidates[0] ?? null;
  }, [expandedCandidates, expandedShotId, selectedCandidateByShot]);

  const candidateIdsKey = expandedCandidates.slice(0, MAX_PREVIEWS).map((c) => c.candidateId).join(',');
  useEffect(() => {
    if (candidateIdsKey.length === 0) return;
    const wanted = candidateIdsKey.split(',').filter((id) => previews[id] === undefined && previewErrors[id] === undefined);
    if (wanted.length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const candidateId of wanted) {
        if (cancelled) return;
        try {
          const preview = await api.candidatePreview(project.id, candidateId);
          if (cancelled) return;
          setPreviews((prev) => ({ ...prev, [candidateId]: toDataUri(preview.bytes, preview.contentType) }));
        } catch (cause) {
          if (cancelled) return;
          setPreviewErrors((prev) => ({ ...prev, [candidateId]: describeApiError(cause) }));
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, project.id, candidateIdsKey, previewEpoch]);

  const currentFrame = expandedShotId === null ? 0 : Math.min(frameByShot[expandedShotId] ?? 0, maxFrameFor(expandedShotId));
  const maxFrame = expandedShotId === null ? FALLBACK_MAX_FRAMES : maxFrameFor(expandedShotId);

  function setFrame(shotId: string, frame: number): void {
    setFrameByShot((prev) => ({ ...prev, [shotId]: Math.max(0, Math.min(maxFrameFor(shotId), Math.floor(frame))) }));
  }

  async function refresh(): Promise<void> {
    setRefreshing(true);
    setActionError(null);
    setActionNotice(null);
    setPreviewErrors({});
    setPreviewEpoch((n) => n + 1);
    await load();
    await loadDrafts();
    setRefreshing(false);
  }

  function toggleShot(shotId: string): void {
    setActionError(null);
    setActionNotice(null);
    setAnnotationText('');
    setReason('');
    setExpandedShotId((prev) => (prev === shotId ? null : shotId));
  }

  async function submitAnnotation(shot: ShotReviewSummary): Promise<void> {
    if (expandedSelected === null || expandedView === null) return;
    const body = annotationText.trim();
    if (body.length === 0) {
      setActionError('批注内容不能为空');
      return;
    }
    const frame = Math.max(0, Math.min(maxFrameFor(shot.shotId), Math.floor(currentFrame)));
    if (!Number.isInteger(frame) || frame < 0) {
      setActionError('当前帧必须是非负整数');
      return;
    }
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    const latestVersion = expandedCandidates.reduce((max, c) => Math.max(max, c.version), 0);
    const draft = makeAnnotationDraft({
      projectId: project.id, shotId: shot.shotId, candidateId: expandedSelected.candidateId,
      candidateVersion: expandedSelected.version, latestCandidateVersion: latestVersion,
      sourceFrame: frame, body, blocking, expectedAdoptionId: shot.adoptionId,
    });
    try {
      const result = await api.annotate(project.id, annotationDraftBody(draft));
      setAnnotationText('');
      setBlocking(false);
      setActionNotice(result.replayed ? '批注已确认（幂等重放，没有重复写入）。' : '批注已提交，锚定当前候选版本与帧。');
      await load();
    } catch (cause) {
      const shape = errorShape(cause);
      if (shape.status === undefined || shape.status === 0 || shape.status === 429 || shape.status >= 500) {
        await draftQueue.enqueue(draft);
        setAnnotationText('');
        setBlocking(false);
        setActionNotice('网络不可用，已保存为离线草稿，连接恢复后会自动同步。');
      } else {
        setActionError(describeApiError(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitDecision(shot: ShotReviewSummary, decision: 'approved' | 'rejected'): Promise<void> {
    if (expandedSelected === null || expandedView === null) return;
    if (decision === 'rejected' && reason.trim().length === 0) {
      setActionError('驳回时请填写原因');
      return;
    }
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    const latestVersion = expandedCandidates.reduce((max, c) => Math.max(max, c.version), 0);
    try {
      const result = await api.decide(project.id, shot.shotId, {
        candidateId: expandedSelected.candidateId,
        decision,
        reason: reason.trim(),
        expectedAdoptionId: shot.adoptionId,
        expectedCandidateVersion: expandedSelected.version,
        expectedLatestCandidateVersion: latestVersion,
      });
      setReason('');
      setActionNotice(result.replayed ? '结论已确认（幂等重放）。' : (decision === 'approved' ? '已记录通过。' : '已记录驳回。'));
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function adoptCandidate(shot: ShotReviewSummary, candidateId: string, candidateVersion: number): Promise<void> {
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.adoptCandidate(project.id, shot.shotId, { candidateId, expectedAdoptionId: shot.adoptionId });
      setActionNotice('第 ' + shot.shotNo + ' 镜已采纳候选 V' + candidateVersion + '。');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirmQuote(quote: PendingQuoteView): Promise<void> {
    setQuoteBusy(quote.quoteId);
    setActionError(null);
    setActionNotice(null);
    try {
      const key = quote.quoteId + ':' + Date.now();
      const result = await api.confirmSkillQuote(project.id, quote.quoteId, key);
      const budget = result.budget;
      const budgetText = typeof budget?.available === 'number'
        ? '预算可用 ' + money(budget.available, result.currency) + ' / 上限 ' + money(budget.budgetLimit, result.currency)
        : '';
      setConfirmedByQuote((prev) => ({
        ...prev,
        [quote.quoteId]: { reservationId: result.reservationId, budgetText, amount: quote.amount, currency: quote.currency, label: quote.label },
      }));
      setActionNotice('报价已确认，金额 ' + money(result.amount, result.currency) + (budgetText.length > 0 ? '，' + budgetText : '') + '。');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
    } finally {
      setQuoteBusy(null);
    }
  }

  async function startBatch(quote: PendingQuoteView): Promise<void> {
    setQuoteBusy(quote.quoteId);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await api.dispatchQuoteBatch(project.id, quote.quoteId);
      setBatchByQuote((prev) => ({
        ...prev,
        [quote.quoteId]: { batchId: result.batchId, produced: result.produced, total: result.total, status: result.status },
      }));
      setActionNotice('批次已开始执行（' + result.batchId.slice(0, 8) + '，共 ' + result.total + ' 项）。');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
    } finally {
      setQuoteBusy(null);
    }
  }

  const quotes = useMemo<PendingQuoteView[]>(() => {
    const fromServer = quotesOf(overview);
    const known = new Set(fromServer.map((q) => q.quoteId));
    const localOnly: PendingQuoteView[] = [];
    for (const [quoteId, confirmed] of Object.entries(confirmedByQuote)) {
      if (known.has(quoteId)) continue;
      const batch = batchByQuote[quoteId];
      localOnly.push({
        quoteId,
        amount: confirmed.amount,
        currency: confirmed.currency,
        label: confirmed.label,
        status: 'confirmed',
        blockingReasons: [],
        canConfirm: false,
        readyForBatch: batch === undefined,
        batchId: batch === undefined ? null : batch.batchId,
      });
    }
    return [...fromServer, ...localOnly];
  }, [overview, confirmedByQuote, batchByQuote]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={theme.color.accent} />
        <Text style={styles.muted}>正在加载项目审片…</Text>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={theme.color.accent} />}
    >
      <View style={styles.headerRow}>
        <Pressable style={styles.backBtn} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回">
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>{project.name} · 多镜审片</Text>
      </View>

      {loadError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{loadError}</Text>}

      <View style={styles.progressCard}>
        <View style={styles.progressRow}>
          <Text style={styles.statValue}>{progress.total}</Text>
          <Text style={styles.statLabel}>镜头</Text>
          <Text style={[styles.statValue, { color: theme.color.ok }]}>{progress.approved}</Text>
          <Text style={styles.statLabel}>已通过</Text>
          <Text style={[styles.statValue, { color: theme.color.bad }]}>{progress.rejected}</Text>
          <Text style={styles.statLabel}>已驳回</Text>
          <Text style={[styles.statValue, { color: theme.color.textMuted }]}>{progress.pending}</Text>
          <Text style={styles.statLabel}>待审</Text>
          <Text style={[styles.statValue, { color: theme.color.warn }]}>{progress.needsRecheck}</Text>
          <Text style={styles.statLabel}>待复核</Text>
        </View>
        <View style={styles.progressTrack}>
          {progress.total === 0 ? null : (
            <>
              <View style={{ flex: progress.approved, backgroundColor: theme.color.ok }} />
              <View style={{ flex: progress.rejected, backgroundColor: theme.color.bad }} />
              <View style={{ flex: progress.needsRecheck, backgroundColor: theme.color.warn }} />
              <View style={{ flex: progress.pending, backgroundColor: theme.color.border }} />
            </>
          )}
        </View>
      </View>

      <View style={styles.quoteCard}>
        <Text style={styles.sectionTitle}>待确认报价</Text>
        {quotes.length === 0 ? (
          <Text style={styles.muted}>当前没有来自服务端的待确认报价。若需确认项目报价，请先在电脑端完成组合与报价。</Text>
        ) : (
          quotes.map((q) => {
            const confirmed = confirmedByQuote[q.quoteId];
            const batch = batchByQuote[q.quoteId];
            const serverBatchId = q.batchId;
            const qBusy = quoteBusy === q.quoteId;
            const canConfirm = q.canConfirm && confirmed === undefined;
            const canStart = confirmed !== undefined || q.readyForBatch;
            const hasBatch = batch !== undefined || serverBatchId !== null;
            return (
              <View key={q.quoteId} style={styles.quoteItem}>
                <Text style={styles.cardMeta}>{q.label} · {shortId(q.quoteId)}{q.status === 'confirmed' ? ' · 已确认' : ''}</Text>
                <Text style={styles.quoteAmount}>{money(q.amount, q.currency)}</Text>
                {q.blockingReasons.length > 0 ? <Text style={styles.warnText}>暂不可确认：{q.blockingReasons.join('；')}</Text> : null}
                {confirmed !== undefined ? (
                  <Text style={styles.okText}>已确认 · 预留 {shortId(confirmed.reservationId)}{confirmed.budgetText.length > 0 ? ' · ' + confirmed.budgetText : ''}</Text>
                ) : null}
                {batch !== undefined ? (
                  <Text style={styles.okText}>批次 {shortId(batch.batchId)} · {batch.status} · 已产出 {batch.produced}/{batch.total}</Text>
                ) : serverBatchId !== null ? (
                  <Text style={styles.okText}>批次 {shortId(serverBatchId)} 已下发</Text>
                ) : null}
                <View style={styles.btnRow}>
                  {canConfirm ? (
                    <Pressable
                      style={[styles.primaryBtn, (!q.canConfirm || qBusy) && styles.buttonDisabled]}
                      onPress={() => void confirmQuote(q)}
                      disabled={!q.canConfirm || qBusy || busy}
                      accessibilityRole="button"
                      accessibilityLabel={'确认报价 ' + money(q.amount, q.currency)}
                    >
                      <Text style={styles.primaryBtnText}>{qBusy ? '确认中…' : '确认报价'}</Text>
                    </Pressable>
                  ) : canStart && !hasBatch ? (
                    <Pressable
                      style={[styles.primaryBtn, qBusy ? styles.buttonDisabled : null]}
                      onPress={() => void startBatch(q)}
                      disabled={qBusy || busy}
                      accessibilityRole="button"
                      accessibilityLabel="开始执行批次"
                    >
                      <Text style={styles.primaryBtnText}>{qBusy ? '下发中…' : '开始执行'}</Text>
                    </Pressable>
                  ) : hasBatch ? (
                    <Text style={styles.muted}>该报价的批次已开始执行。</Text>
                  ) : (
                    <Text style={styles.muted}>当前状态 {q.status ?? '未知'}，无需操作。</Text>
                  )}
                </View>
              </View>
            );
          })
        )}
      </View>

      {state === null ? (
        <Text style={styles.muted}>审片数据尚未加载，请下拉刷新。</Text>
      ) : shots.length === 0 ? (
        <Text style={styles.muted}>这个项目还没有可审的镜头。</Text>
      ) : (
        shots.map((shot) => {
          const expanded = expandedShotId === shot.shotId;
          const tone = reviewShotStatusTone(shot);
          const pro = proByShot[shot.shotId];
          const adoptedVersion = shot.adoptedCandidateVersion;
          return (
            <View key={shot.shotId} style={styles.card}>
              <Pressable
                style={styles.shotHead}
                onPress={() => toggleShot(shot.shotId)}
                accessibilityRole="button"
                accessibilityLabel={'第 ' + shot.shotNo + ' 镜 ' + shot.title + '，' + reviewShotStatusLabel(shot)}
              >
                <View style={styles.shotHeadRow}>
                  <Text style={styles.cardTitle}>第 {shot.shotNo} 镜 · {shot.title}</Text>
                  <Text style={{ color: toneColor(tone), fontSize: theme.font.sm }}>{reviewShotStatusLabel(shot)}</Text>
                </View>
                <Text style={styles.muted}>
                  当前采用 {adoptedVersion === null ? '未采纳' : 'V' + adoptedVersion} · 批注 {shot.annotationCount}（阻断 {shot.blockingAnnotationCount}）
                  {pro !== undefined ? ' · ' + pro.durationFrames + ' 帧' : ''}
                </Text>
              </Pressable>

              {expanded && expandedView !== null ? (
                <View style={styles.detail}>
                  {expandedCandidates.length === 0 ? (
                    <Text style={styles.muted}>这个镜头还没有候选。</Text>
                  ) : (
                    <>
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip}>
                        {expandedCandidates.map((c) => {
                          const isSelected = expandedSelected !== null && expandedSelected.candidateId === c.candidateId;
                          const uri = previews[c.candidateId];
                          const err = previewErrors[c.candidateId];
                          const isAdopted = shot.adoptedCandidateId === c.candidateId;
                          const cTone = candidateStatusTone(c);
                          return (
                            <Pressable
                              key={c.candidateId}
                              style={[styles.candCard, isSelected ? styles.candCardActive : null]}
                              onPress={() => setSelectedCandidateByShot((prev) => ({ ...prev, [shot.shotId]: c.candidateId }))}
                              accessibilityRole="button"
                              accessibilityLabel={'候选 V' + c.version + ' ' + candidateStatusLabel(c)}
                            >
                              <View style={styles.candThumb}>
                                {uri !== undefined ? (
                                  <Image source={{ uri }} style={styles.candImage} resizeMode="cover" accessibilityLabel={'候选 V' + c.version + ' 预览'} />
                                ) : err !== undefined ? (
                                  <Text style={styles.thumbText}>{err}</Text>
                                ) : (
                                  <ActivityIndicator color={theme.color.accent} />
                                )}
                              </View>
                              <Text style={styles.candVersion}>V{c.version} · {candidateStatusLabel(c)}</Text>
                              <Text style={[styles.candStatus, { color: toneColor(cTone) }]}>{isAdopted ? '当前采用' : '点击查看'}</Text>
                              <Pressable
                                style={[styles.adoptBtn, (isAdopted || busy) && styles.buttonDisabled]}
                                onPress={() => { if (!isAdopted) void adoptCandidate(shot, c.candidateId, c.version); }}
                                disabled={isAdopted || busy}
                                accessibilityRole="button"
                                accessibilityLabel={'采纳候选 V' + c.version}
                              >
                                <Text style={styles.adoptBtnText}>{isAdopted ? '已采纳' : '采纳'}</Text>
                              </Pressable>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                      <Text style={styles.muted}>
                        选中：V{expandedSelected?.version ?? '?'} · 最新 V{expandedCandidates.reduce((max, c) => Math.max(max, c.version), 0)}
                      </Text>

                      <View style={styles.section}>
                        <Text style={styles.sectionTitle}>帧定位（候选帧 · {DEFAULT_FPS_NUM}/{DEFAULT_FPS_DEN} fps 时间码，范围内点按/拖动）</Text>
                        <FrameSlider
                          frame={currentFrame}
                          maxFrame={maxFrame}
                          onChange={(next) => setFrame(shot.shotId, next)}
                        />
                        <View style={styles.frameRow}>
                          <Pressable style={styles.stepBtn} onPress={() => setFrame(shot.shotId, currentFrame - 10)} accessibilityRole="button" accessibilityLabel="后退十帧">
                            <Text style={styles.stepBtnText}>−10</Text>
                          </Pressable>
                          <Pressable style={styles.stepBtn} onPress={() => setFrame(shot.shotId, currentFrame - 1)} accessibilityRole="button" accessibilityLabel="上一帧">
                            <Text style={styles.stepBtnText}>−1</Text>
                          </Pressable>
                          <Text style={styles.timecode} accessibilityLabel={'当前时间码 ' + formatTimecode(currentFrame, DEFAULT_FPS_NUM, DEFAULT_FPS_DEN)}>
                            {formatTimecode(currentFrame, DEFAULT_FPS_NUM, DEFAULT_FPS_DEN)}
                          </Text>
                          <Pressable style={styles.stepBtn} onPress={() => setFrame(shot.shotId, currentFrame + 1)} accessibilityRole="button" accessibilityLabel="下一帧">
                            <Text style={styles.stepBtnText}>+1</Text>
                          </Pressable>
                          <Pressable style={styles.stepBtn} onPress={() => setFrame(shot.shotId, currentFrame + 10)} accessibilityRole="button" accessibilityLabel="前进十帧">
                            <Text style={styles.stepBtnText}>+10</Text>
                          </Pressable>
                        </View>
                        <View style={styles.frameRow}>
                          <Text style={styles.muted}>帧</Text>
                          <TextInput
                            style={[styles.input, styles.frameInput]}
                            value={String(currentFrame)}
                            onChangeText={(text) => {
                              const parsed = Number.parseInt(text.replace(/[^0-9]/g, ''), 10);
                              if (Number.isFinite(parsed)) setFrame(shot.shotId, parsed);
                              else setFrame(shot.shotId, 0);
                            }}
                            keyboardType="number-pad"
                            maxLength={6}
                            accessibilityLabel="帧号"
                            editable={!busy}
                          />
                          <Text style={styles.muted}>/ {maxFrame}</Text>
                          <Pressable style={styles.jumpBtn} onPress={() => setFrame(shot.shotId, 0)} accessibilityRole="button">
                            <Text style={styles.stepBtnText}>0</Text>
                          </Pressable>
                          {[0.25, 0.5, 0.75, 1].map((p) => (
                            <Pressable key={p} style={styles.jumpBtn} onPress={() => setFrame(shot.shotId, Math.round(maxFrame * p))} accessibilityRole="button">
                              <Text style={styles.stepBtnText}>{Math.round(p * 100)}%</Text>
                            </Pressable>
                          ))}
                        </View>
                      </View>

                      <View style={styles.section}>
                        <Text style={styles.sectionTitle}>添加批注（锚定 V{expandedSelected?.version ?? '?'} · 帧 {currentFrame}）</Text>
                        <TextInput
                          style={[styles.input, styles.multiline]}
                          value={annotationText}
                          onChangeText={setAnnotationText}
                          placeholder="写下需要修改的地方"
                          placeholderTextColor={theme.color.textMuted}
                          multiline
                          maxLength={2000}
                          accessibilityLabel="批注内容"
                          editable={!busy}
                        />
                        <View style={styles.switchRow}>
                          <Text style={styles.muted}>阻断性批注</Text>
                          <Switch value={blocking} onValueChange={setBlocking} accessibilityLabel="设为阻断性批注" />
                        </View>
                        <Pressable
                          style={[styles.primaryBtn, busy ? styles.buttonDisabled : null]}
                          onPress={() => void submitAnnotation(shot)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel="提交批注"
                        >
                          <Text style={styles.primaryBtnText}>{busy ? '提交中…' : '提交批注'}</Text>
                        </Pressable>
                      </View>

                      <View style={styles.section}>
                        <Text style={styles.sectionTitle}>审核结论（锚定 V{expandedSelected?.version ?? '?'}）</Text>
                        <TextInput
                          style={styles.input}
                          value={reason}
                          onChangeText={setReason}
                          placeholder="驳回时填写原因（通过可留空）"
                          placeholderTextColor={theme.color.textMuted}
                          maxLength={1000}
                          accessibilityLabel="审核原因"
                          editable={!busy}
                        />
                        <View style={styles.btnRow}>
                          <Pressable
                            style={[styles.primaryBtn, styles.approveBtn, busy ? styles.buttonDisabled : null]}
                            onPress={() => void submitDecision(shot, 'approved')}
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel="通过当前候选"
                          >
                            <Text style={styles.primaryBtnText}>通过</Text>
                          </Pressable>
                          <Pressable
                            style={[styles.primaryBtn, styles.rejectBtn, busy ? styles.buttonDisabled : null]}
                            onPress={() => void submitDecision(shot, 'rejected')}
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel="驳回当前候选"
                          >
                            <Text style={styles.primaryBtnText}>驳回</Text>
                          </Pressable>
                        </View>
                      </View>

                      {expandedView.annotations.length > 0 ? (
                        <View style={styles.section}>
                          <Text style={styles.sectionTitle}>批注（{expandedView.annotations.length}）</Text>
                          {expandedView.annotations.slice().reverse().map((a: ReviewAnnotation) => (
                            <View key={a.id} style={styles.annotationCard}>
                              <Text style={styles.cardMeta}>
                                {a.authorDisplayName || a.authorUsername || '成员'} · V{a.candidateVersion ?? '?'} · 帧 {a.sourceFrame ?? '?'} {formatTimecode(a.sourceFrame ?? 0, DEFAULT_FPS_NUM, DEFAULT_FPS_DEN)}
                                {a.blocking ? ' · 阻断' : ''}{a.stale ? ' · 已过期' : ''}
                              </Text>
                              <Text style={styles.cardBody}>{a.body}</Text>
                            </View>
                          ))}
                        </View>
                      ) : null}

                      {expandedView.decisions.length > 0 ? (
                        <View style={styles.section}>
                          <Text style={styles.sectionTitle}>历史结论（{expandedView.decisions.length}）</Text>
                          {expandedView.decisions.slice().reverse().map((d) => (
                            <View key={d.id} style={styles.annotationCard}>
                              <Text style={styles.cardMeta}>
                                {d.decidedByDisplayName || d.decidedByUsername || '成员'} · 候选 V{d.candidateVersion} · {d.decision === 'approved' ? '通过' : '驳回'}{d.stale ? ' · 已过期' : ''}
                              </Text>
                              {d.reason.length > 0 ? <Text style={styles.cardBody}>{d.reason}</Text> : null}
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </>
                  )}
                </View>
              ) : null}
            </View>
          );
        })
      )}

      {drafts.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>离线草稿（{drafts.length}）</Text>
          {drafts.map((d) => (
            <View key={d.kind + ':' + d.id} style={styles.annotationCard}>
              <Text style={styles.cardMeta}>{draftTitle(d)} · {d.status === 'pending' ? '待同步' : d.status === 'conflict' ? '冲突' : '失败'}</Text>
              <Text style={styles.cardBody}>{d.kind === 'annotation' ? d.body : (d.reason.length > 0 ? d.reason : '（未填写原因）')}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {actionError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{actionError}</Text>}
      {actionNotice === null ? null : <Text style={styles.okText}>{actionNotice}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.color.bg },
  content: { padding: theme.space.lg, paddingBottom: theme.space.xl * 2 },
  center: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center', padding: theme.space.xl, gap: theme.space.md },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm },
  backBtn: { minHeight: theme.touch.minHeight, minWidth: theme.touch.minWidth, justifyContent: 'center' },
  backText: { color: theme.color.accent, fontSize: theme.font.md },
  title: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '700', flex: 1 },
  progressCard: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, marginTop: theme.space.md, borderWidth: 1, borderColor: theme.color.border },
  progressRow: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: theme.space.sm },
  statValue: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '800' },
  statLabel: { color: theme.color.textMuted, fontSize: theme.font.sm, marginRight: theme.space.xs },
  progressTrack: { flexDirection: 'row', height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: theme.color.border, marginTop: theme.space.sm },
  quoteCard: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, marginTop: theme.space.md, borderWidth: 1, borderColor: theme.color.border },
  quoteItem: { marginTop: theme.space.sm, paddingTop: theme.space.sm, borderTopWidth: 1, borderTopColor: theme.color.border },
  quoteAmount: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '800', marginTop: theme.space.xs },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.md, padding: theme.space.md, marginTop: theme.space.sm, borderWidth: 1, borderColor: theme.color.border },
  shotHead: { minHeight: theme.touch.minHeight, justifyContent: 'center' },
  shotHeadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  cardTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', flexShrink: 1 },
  cardMeta: { color: theme.color.textMuted, fontSize: theme.font.sm },
  cardBody: { color: theme.color.text, fontSize: theme.font.md, marginTop: theme.space.xs },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },
  warnText: { color: '#f0c97a', fontSize: theme.font.sm, marginTop: theme.space.xs },
  okText: { color: '#8fe0b4', fontSize: theme.font.sm, marginTop: theme.space.sm },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginTop: theme.space.md },
  detail: { marginTop: theme.space.sm, paddingTop: theme.space.sm, borderTopWidth: 1, borderTopColor: theme.color.border },
  strip: { gap: theme.space.sm, paddingBottom: theme.space.xs },
  candCard: { width: 132, borderRadius: theme.radius.sm, borderWidth: 1, borderColor: theme.color.border, backgroundColor: theme.color.surfaceRaised, padding: theme.space.xs, marginRight: theme.space.sm },
  candCardActive: { borderColor: theme.color.accent },
  candThumb: { width: '100%', height: 78, borderRadius: theme.radius.sm, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  candImage: { width: '100%', height: '100%' },
  thumbText: { color: theme.color.textMuted, fontSize: 10, paddingHorizontal: 4, textAlign: 'center' },
  candVersion: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '700', marginTop: theme.space.xs },
  candStatus: { fontSize: 11, marginTop: 2 },
  adoptBtn: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: 34, alignItems: 'center', justifyContent: 'center', marginTop: theme.space.xs },
  adoptBtnText: { color: theme.color.bg, fontSize: theme.font.sm, fontWeight: '700' },
  section: { marginTop: theme.space.md },
  sectionTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', marginBottom: theme.space.sm },
  frameRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.space.xs, marginBottom: theme.space.xs },
  stepBtn: { borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, minHeight: 36, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.xs, backgroundColor: theme.color.surface },
  jumpBtn: { borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.sm, backgroundColor: theme.color.surfaceRaised },
  stepBtnText: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '600' },
  timecode: { color: theme.color.accent, fontSize: theme.font.md, fontWeight: '800', fontVariant: ['tabular-nums'], paddingHorizontal: theme.space.xs },
  sliderTrack: { height: 36, borderRadius: theme.radius.sm, backgroundColor: theme.color.bg, borderWidth: 1, borderColor: theme.color.border, marginBottom: theme.space.sm, justifyContent: 'center', overflow: 'hidden' },
  sliderFill: { position: 'absolute', left: 8, top: 16, height: 4, borderRadius: 2, backgroundColor: theme.color.accent },
  sliderThumb: { position: 'absolute', top: 9, width: 16, height: 16, borderRadius: 8, backgroundColor: theme.color.accent, borderWidth: 2, borderColor: theme.color.bg },
  frameInput: { width: 72, textAlign: 'center' },
  input: { backgroundColor: theme.color.bg, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, paddingVertical: theme.space.sm, fontSize: theme.font.md, borderWidth: 1, borderColor: theme.color.border },
  multiline: { minHeight: 84, textAlignVertical: 'top' },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginVertical: theme.space.sm },
  btnRow: { flexDirection: 'row', gap: theme.space.sm, marginTop: theme.space.sm },
  primaryBtn: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg, flex: 1 },
  primaryBtnText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  approveBtn: { backgroundColor: theme.color.ok },
  rejectBtn: { backgroundColor: theme.color.bad },
  buttonDisabled: { opacity: 0.55 },
  annotationCard: { backgroundColor: theme.color.surfaceRaised, borderRadius: theme.radius.sm, padding: theme.space.sm, marginBottom: theme.space.xs },
});
