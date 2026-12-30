import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { ApiClient } from '../lib/api';
import { describeApiError, shouldOfferRetry } from '../lib/errors';
import {
  candidateStatusLabel, candidateStatusTone, pickShotReview, reviewAnnotationAnchor,
  reviewDecisionLabel, reviewShotStatusLabel, reviewShotStatusTone,
} from '../lib/review';
import {
  annotationDraftBody, decisionDraftBody, conflictSummary, makeAnnotationDraft, makeDecisionDraft,
  type ReviewDraft,
} from '../lib/offlineDrafts';
import { applySubmitOutcome, classifySubmitError, isTransientSubmitError } from '../lib/offlineDrafts';
import { loadReviewSnapshot, saveReviewSnapshot } from '../native/snapshotStore';
import { draftQueue } from '../state/drafts';
import type { CandidateReviewSummary, ProjectReviewState } from '../lib/types';
import { theme, toneColor } from './theme';

/** Raw image bytes -> data URI for React Native's Image (previews need the bearer header). */
export function toDataUri(bytes: Uint8Array, contentType: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alphabet.charAt(b0 >> 2) + alphabet.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? alphabet.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? alphabet.charAt(b2 & 63) : '=';
  }
  return 'data:' + contentType + ';base64,' + out;
}

export interface ShotReviewScreenProps {
  api: ApiClient;
  projectId: string;
  shotId: string;
  initialCandidateId?: string | null;
  onBack(): void;
}

function draftTitle(d: ReviewDraft): string {
  if (d.kind === 'annotation') {
    return '批注草稿 · 候选 V' + d.candidateVersion + ' · 源帧 ' + d.sourceFrame + (d.blocking ? ' · 阻断' : '');
  }
  return '结论草稿 · 候选 V' + d.candidateVersion + ' · ' + reviewDecisionLabel(d.decision);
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

/**
 * Single-shot review (P4-04): candidates, annotations and decisions pinned to the exact version
 * the reviewer is looking at. A draft written while offline is kept on the device with its own
 * idempotency key and the version guards it was written against; when connectivity returns it
 * syncs automatically. A version conflict is never reopened silently: the draft stays, marked
 * 冲突, until the reviewer re-confirms it against the fresh state.
 */
export function ShotReviewScreen(props: ShotReviewScreenProps) {
  const { api, projectId, shotId } = props;
  const [state, setState] = useState<ProjectReviewState | null>(null);
  const [fromSnapshot, setFromSnapshot] = useState(false);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(props.initialCandidateId ?? null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [annotationText, setAnnotationText] = useState('');
  const [blocking, setBlocking] = useState(false);
  const [sourceFrame, setSourceFrame] = useState('0');
  const [reason, setReason] = useState('');
  const [drafts, setDrafts] = useState<ReviewDraft[]>([]);

  const loadDrafts = useCallback(async () => {
    await draftQueue.ensureLoaded();
    setDrafts(draftQueue.forShot(projectId, shotId));
  }, [projectId, shotId]);

  useEffect(() => {
    let active = true;
    void loadDrafts();
    const off = draftQueue.subscribe(() => { if (active) setDrafts(draftQueue.forShot(projectId, shotId)); });
    return () => { active = false; off(); };
  }, [loadDrafts, projectId, shotId]);

  const load = useCallback(async (): Promise<ProjectReviewState | null> => {
    setLoadError(null);
    try {
      const fresh = await api.reviewState(projectId);
      setState(fresh);
      setFromSnapshot(false);
      void saveReviewSnapshot(projectId, fresh);
      return fresh;
    } catch (cause) {
      // Offline recovery: fall back to the last snapshot this device saw, marked as stale.
      const snapshot = await loadReviewSnapshot(projectId);
      if (snapshot !== null) {
        setState(snapshot);
        setFromSnapshot(true);
        setLoadError(describeApiError(cause));
        return snapshot;
      }
      setLoadError(describeApiError(cause));
      return null;
    }
  }, [api, projectId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void loadDrafts().then(() => load()).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [load, loadDrafts]);

  const view = useMemo(() => (state === null ? null : pickShotReview(state, shotId)), [state, shotId]);
  const candidates = view?.candidates ?? [];
  const selected = candidates.find((c) => c.candidateId === selectedCandidateId) ?? candidates[0] ?? null;
  const selectedId = selected === null ? null : selected.candidateId;
  const latestVersion = useMemo(() => candidates.reduce((max, c) => Math.max(max, c.version), 0), [candidates]);

  // Load one candidate's preview bytes through the read-only preview route (never the original-file route).
  useEffect(() => {
    if (selectedId === null) return;
    if (previews[selectedId] !== undefined || previewErrors[selectedId] !== undefined) return;
    let cancelled = false;
    void api.candidatePreview(projectId, selectedId)
      .then((result) => {
        if (cancelled) return;
        setPreviews((prev) => ({ ...prev, [selectedId]: toDataUri(result.bytes, result.contentType) }));
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setPreviewErrors((prev) => ({ ...prev, [selectedId]: describeApiError(cause) }));
      });
    return () => { cancelled = true; };
  }, [api, projectId, selectedId, previews, previewErrors]);

  const syncNow = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const summary = await draftQueue.sync(api, { projectId });
      setDrafts(draftQueue.forShot(projectId, shotId));
      const parts: string[] = [];
      if (summary.accepted > 0) parts.push('已提交 ' + summary.accepted);
      if (summary.replayed > 0) parts.push('已重放 ' + summary.replayed);
      if (summary.conflicts > 0) parts.push('冲突 ' + summary.conflicts);
      if (summary.failed > 0) parts.push('失败 ' + summary.failed);
      if (summary.pending > 0) parts.push('待网络恢复 ' + summary.pending);
      if (parts.length > 0) setActionNotice('草稿同步：' + parts.join('，'));
      if (summary.accepted > 0 || summary.replayed > 0) await load();
    } catch {
      // Sync never throws for per-draft failures; this only guards unexpected programming errors.
    } finally {
      setBusy(false);
    }
  }, [api, load, projectId, shotId]);

  async function refresh(): Promise<void> {
    setRefreshing(true);
    setActionError(null);
    setActionNotice(null);
    setPreviews({});
    setPreviewErrors({});
    const fresh = await load();
    if (fresh !== null) await syncNow();
    setRefreshing(false);
  }

  // Sync pending drafts once when the screen opens with a live connection.
  useEffect(() => {
    if (loading || state === null || fromSnapshot) return;
    if (drafts.some((d) => d.status === 'pending')) void syncNow();
    // Only on first live load of this shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, state === null, fromSnapshot]);

  /** Enqueues a draft after a transient or conflict failure so it is never lost. */
  async function keepDraft(draft: ReviewDraft, cause: unknown): Promise<boolean> {
    const shape = errorShape(cause);
    if (isTransientSubmitError(shape)) {
      await draftQueue.enqueue(draft);
      setActionNotice('网络不可用，已保存为离线草稿，连接恢复后会自动同步。');
      return true;
    }
    const outcome = classifySubmitError(shape);
    if (outcome.kind === 'version-changed' || outcome.kind === 'key-reused') {
      const saved = applySubmitOutcome(draft, outcome);
      if (saved !== null) await draftQueue.enqueue(saved);
      setActionNotice(outcome.kind === 'version-changed'
        ? '镜头版本已更新，草稿已保留（不会自动提交），请按最新版本重新确认。'
        : '这个草稿已无法重试，请复制内容后重新填写。');
      return true;
    }
    return false;
  }

  async function submitAnnotation(): Promise<void> {
    if (selected === null || view === null) return;
    const body = annotationText.trim();
    if (body.length === 0) {
      setActionError('批注内容不能为空');
      return;
    }
    const frame = Number.parseInt(sourceFrame.trim(), 10);
    if (!Number.isInteger(frame) || frame < 0) {
      setActionError('源帧必须是非负整数');
      return;
    }
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    const draft = makeAnnotationDraft({
      projectId, shotId, candidateId: selected.candidateId,
      candidateVersion: selected.version, latestCandidateVersion: latestVersion,
      sourceFrame: frame, body, blocking, expectedAdoptionId: view.shot.adoptionId,
    });
    try {
      const result = await api.annotate(projectId, annotationDraftBody(draft));
      setAnnotationText('');
      setBlocking(false);
      setActionNotice(result.replayed ? '批注已确认（幂等重放，没有重复写入）。' : '批注已提交，锚定当前候选版本。');
      await load();
    } catch (cause) {
      const kept = await keepDraft(draft, cause);
      if (!kept) setActionError(describeApiError(cause) + (shouldOfferRetry(cause) ? '（可重试）' : ''));
    } finally {
      setBusy(false);
    }
  }

  async function submitDecision(decision: 'approved' | 'rejected'): Promise<void> {
    if (selected === null || view === null) return;
    if (decision === 'rejected' && reason.trim().length === 0) {
      setActionError('驳回时请填写原因');
      return;
    }
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    const draft = makeDecisionDraft({
      projectId, shotId, candidateId: selected.candidateId,
      candidateVersion: selected.version, latestCandidateVersion: latestVersion,
      decision, reason: reason.trim(), expectedAdoptionId: view.shot.adoptionId,
    });
    try {
      const result = await api.decide(projectId, shotId, decisionDraftBody(draft));
      setReason('');
      setActionNotice(result.replayed ? '结论已确认（幂等重放，没有重复写入）。' : (decision === 'approved' ? '已记录通过。' : '已记录驳回。'));
      await load();
    } catch (cause) {
      const kept = await keepDraft(draft, cause);
      if (!kept) setActionError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function reconfirmDraft(draft: ReviewDraft): Promise<void> {
    if (view === null) return;
    await draftQueue.reconfirm(draft.kind, draft.id, { latestCandidateVersion: latestVersion, adoptionId: view.shot.adoptionId });
    await syncNow();
  }

  async function retryDraft(draft: ReviewDraft): Promise<void> {
    await draftQueue.retry(draft.kind, draft.id);
    await syncNow();
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={theme.color.accent} />
        <Text style={styles.muted}>正在加载镜头…</Text>
      </View>
    );
  }
  if (view === null) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorText}>{loadError ?? '这个镜头不存在或已被移除。'}</Text>
        <Pressable style={styles.ghost} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回">
          <Text style={styles.ghostText}>返回</Text>
        </Pressable>
      </View>
    );
  }

  const shotTone = reviewShotStatusTone(view.shot);
  const candidateAnnotations = selected === null ? [] : view.annotations.filter((a) => a.candidateId === selected.candidateId);
  const pendingCount = drafts.filter((d) => d.status !== 'failed').length;

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} tintColor={theme.color.accent} />}
    >
      <View style={styles.headerRow}>
        <Pressable style={styles.backBtn} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回镜头列表">
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
        <Text style={styles.shotTitle} numberOfLines={2}>第 {view.shot.shotNo} 镜 · {view.shot.title}</Text>
      </View>
      <View style={styles.statusRow}>
        <Text style={[styles.badge, { borderColor: toneColor(shotTone) }]}>{reviewShotStatusLabel(view.shot)}</Text>
        <Text style={styles.muted}>候选 {candidates.length} · 批注 {view.shot.annotationCount}（阻断 {view.shot.blockingAnnotationCount}）</Text>
      </View>
      {fromSnapshot ? (
        <Text style={styles.warnBox}>当前显示的是本机缓存的上次审片快照（离线），最新版本以服务器为准；草稿会在联网后按版本校验同步。</Text>
      ) : view.shot.needsRecheck ? (
        <Text style={styles.warnBox}>版本已更新：这条镜头的最新结论需要重新核对。先刷新再决定。</Text>
      ) : null}
      {loadError === null ? null : <Text style={styles.errorText}>{loadError}</Text>}

      {drafts.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>离线草稿（{pendingCount} 条待处理）</Text>
          {drafts.map((d) => (
            <View key={d.kind + ':' + d.id} style={styles.card}>
              <Text style={styles.cardMeta}>{draftTitle(d)}</Text>
              <Text style={styles.cardBody}>{d.kind === 'annotation' ? d.body : (d.reason.length > 0 ? d.reason : '（未填写原因）')}</Text>
              {d.status === 'conflict' ? (
                <Text style={styles.conflictText}>冲突：{conflictSummary(d.conflict)}。不会自动提交，请按最新版本重新确认。</Text>
              ) : null}
              {d.status === 'failed' && d.lastError !== null ? (
                <Text style={styles.errorText}>{d.lastError}</Text>
              ) : null}
              {d.status === 'pending' ? (
                <Text style={styles.muted}>等待同步（幂等键 {d.id.slice(0, 12)}…）</Text>
              ) : null}
              <View style={styles.draftActions}>
                {d.status === 'conflict' ? (
                  <Pressable style={[styles.smallBtn, styles.primarySmall, busy ? styles.buttonDisabled : null]} onPress={() => void reconfirmDraft(d)} disabled={busy} accessibilityRole="button" accessibilityLabel="按最新版本重新确认草稿">
                    <Text style={styles.smallBtnText}>按最新 V{latestVersion} 重新确认</Text>
                  </Pressable>
                ) : null}
                {d.status === 'pending' || d.status === 'failed' ? (
                  <Pressable style={[styles.smallBtn, busy ? styles.buttonDisabled : null]} onPress={() => void retryDraft(d)} disabled={busy} accessibilityRole="button" accessibilityLabel="立即同步草稿">
                    <Text style={styles.smallBtnText}>立即同步</Text>
                  </Pressable>
                ) : null}
                <Pressable style={[styles.smallBtn, busy ? styles.buttonDisabled : null]} onPress={() => void draftQueue.discard(d.kind, d.id)} disabled={busy} accessibilityRole="button" accessibilityLabel="删除草稿">
                  <Text style={styles.smallBtnText}>删除</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {selected === null ? (
        <Text style={styles.muted}>这个镜头还没有可审的候选图。</Text>
      ) : (
        <View>
          <View style={styles.candidateStrip}>
            {candidates.map((c: CandidateReviewSummary) => (
              <Pressable
                key={c.candidateId}
                style={[styles.candidateChip, c.candidateId === selected.candidateId ? styles.candidateChipActive : null]}
                onPress={() => setSelectedCandidateId(c.candidateId)}
                accessibilityRole="button"
                accessibilityLabel={'选择候选 V' + c.version}
              >
                <Text style={styles.candidateChipText}>V{c.version}</Text>
                <Text style={[styles.candidateChipSub, { color: toneColor(candidateStatusTone(c)) }]}>{candidateStatusLabel(c)}</Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.previewBox}>
            {previews[selected.candidateId] !== undefined ? (
              <Image
                source={{ uri: previews[selected.candidateId] }}
                style={styles.preview}
                resizeMode="contain"
                accessibilityLabel={'第 ' + view.shot.shotNo + ' 镜候选 V' + selected.version + ' 预览'}
              />
            ) : previewErrors[selected.candidateId] !== undefined ? (
              <Text style={styles.muted}>{previewErrors[selected.candidateId]}</Text>
            ) : (
              <ActivityIndicator color={theme.color.accent} />
            )}
          </View>
          <Text style={styles.muted}>正在查看 候选 V{selected.version} · {candidateStatusLabel(selected)} · 最新版本 V{latestVersion}</Text>

          {candidateAnnotations.length > 0 ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>这一版的批注</Text>
              {candidateAnnotations.map((a) => (
                <View key={a.id} style={styles.card}>
                  <Text style={styles.cardMeta}>{a.authorDisplayName || a.authorUsername || '成员'} · {reviewAnnotationAnchor(a)}{a.blocking ? ' · 阻断' : ''}</Text>
                  <Text style={styles.cardBody}>{a.body}</Text>
                </View>
              ))}
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>添加批注（锚定 V{selected.version} · 最新 V{latestVersion}）</Text>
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
              <Text style={styles.muted}>源帧（{view.shot.title} 的帧序号）</Text>
              <TextInput
                style={[styles.input, styles.frameInput]}
                value={sourceFrame}
                onChangeText={setSourceFrame}
                keyboardType="number-pad"
                maxLength={6}
                accessibilityLabel="批注源帧"
                editable={!busy}
              />
            </View>
            <View style={styles.switchRow}>
              <Text style={styles.muted}>阻断性批注</Text>
              <Switch value={blocking} onValueChange={setBlocking} accessibilityLabel="设为阻断性批注" />
            </View>
            <Pressable style={[styles.button, busy ? styles.buttonDisabled : null]} onPress={() => void submitAnnotation()} disabled={busy} accessibilityRole="button" accessibilityLabel="提交批注">
              <Text style={styles.buttonText}>提交批注</Text>
            </Pressable>
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>审核结论（锚定 V{selected.version}）</Text>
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
            <View style={styles.decisionRow}>
              <Pressable style={[styles.button, styles.approveBtn, busy ? styles.buttonDisabled : null]} onPress={() => void submitDecision('approved')} disabled={busy} accessibilityRole="button" accessibilityLabel="通过当前候选">
                <Text style={styles.buttonText}>通过</Text>
              </Pressable>
              <Pressable style={[styles.button, styles.rejectBtn, busy ? styles.buttonDisabled : null]} onPress={() => void submitDecision('rejected')} disabled={busy} accessibilityRole="button" accessibilityLabel="驳回当前候选">
                <Text style={styles.buttonText}>驳回</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {actionError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{actionError}</Text>}
      {actionNotice === null ? null : <Text style={styles.okText}>{actionNotice}</Text>}

      {view.decisions.length > 0 ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>历史结论</Text>
          {view.decisions.slice().reverse().map((d) => (
            <View key={d.id} style={styles.card}>
              <Text style={styles.cardMeta}>{d.decidedByDisplayName || d.decidedByUsername || '成员'} · 候选 V{d.candidateVersion} · {reviewDecisionLabel(d.decision)}{d.stale ? ' · 已过期' : ''}</Text>
              {d.reason.length > 0 ? <Text style={styles.cardBody}>{d.reason}</Text> : null}
            </View>
          ))}
        </View>
      ) : null}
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
  shotTitle: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '700', flex: 1 },
  statusRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.space.sm, marginTop: theme.space.sm },
  badge: { color: theme.color.text, borderWidth: 1, borderRadius: 999, paddingHorizontal: theme.space.sm, paddingVertical: 2, fontSize: theme.font.sm },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm },
  warnBox: { color: '#f0c97a', backgroundColor: '#3a2f1a', borderRadius: theme.radius.sm, padding: theme.space.md, marginTop: theme.space.md, fontSize: theme.font.sm },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginTop: theme.space.md },
  okText: { color: '#8fe0b4', fontSize: theme.font.sm, marginTop: theme.space.md },
  conflictText: { color: '#f0c97a', fontSize: theme.font.sm, marginTop: theme.space.xs },
  candidateStrip: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, marginTop: theme.space.lg },
  candidateChip: { borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, paddingHorizontal: theme.space.md, paddingVertical: theme.space.sm, minHeight: theme.touch.minHeight, justifyContent: 'center', backgroundColor: theme.color.surface },
  candidateChipActive: { borderColor: theme.color.accent },
  candidateChipText: { color: theme.color.text, fontWeight: '700', fontSize: theme.font.md },
  candidateChipSub: { fontSize: theme.font.sm },
  previewBox: { marginTop: theme.space.md, minHeight: 240, borderRadius: theme.radius.md, backgroundColor: theme.color.surface, alignItems: 'center', justifyContent: 'center', padding: theme.space.sm },
  preview: { width: '100%', height: 300 },
  section: { marginTop: theme.space.xl },
  sectionTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', marginBottom: theme.space.sm },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.sm, padding: theme.space.md, marginBottom: theme.space.sm },
  cardMeta: { color: theme.color.textMuted, fontSize: theme.font.sm },
  cardBody: { color: theme.color.text, fontSize: theme.font.md, marginTop: theme.space.xs },
  draftActions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, marginTop: theme.space.sm },
  smallBtn: { borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, paddingHorizontal: theme.space.md, minHeight: theme.touch.minHeight, justifyContent: 'center', alignItems: 'center' },
  primarySmall: { borderColor: theme.color.accent },
  smallBtnText: { color: theme.color.text, fontSize: theme.font.sm, fontWeight: '600' },
  input: { backgroundColor: theme.color.surface, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, paddingVertical: theme.space.sm, fontSize: theme.font.md, borderWidth: 1, borderColor: theme.color.border },
  multiline: { minHeight: 96, textAlignVertical: 'top' },
  frameInput: { width: 96, textAlign: 'center' },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: theme.space.sm },
  button: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg, marginTop: theme.space.md, flex: 1 },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: theme.color.bg, fontWeight: '700', fontSize: theme.font.md },
  decisionRow: { flexDirection: 'row', gap: theme.space.md },
  approveBtn: { backgroundColor: theme.color.ok },
  rejectBtn: { backgroundColor: theme.color.bad },
  ghost: { minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.lg, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm },
  ghostText: { color: theme.color.text, fontSize: theme.font.md },
});
