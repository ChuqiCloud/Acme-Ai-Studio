import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { ApiClient } from '../lib/api';
import { describeApiError, shouldOfferRetry } from '../lib/errors';
import {
  candidateStatusLabel, candidateStatusTone, pickShotReview, reviewAnnotationAnchor,
  reviewDecisionLabel, reviewShotStatusLabel, reviewShotStatusTone,
} from '../lib/review';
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

/**
 * Single-shot review (P4-03): shows one shot's candidates, lets a reviewer annotate and decide
 * on the exact candidate version they are looking at. A stale-version refusal (409
 * REVIEW_VERSION_CHANGED) tells the reviewer to refresh instead of silently overwriting.
 */
export function ShotReviewScreen(props: ShotReviewScreenProps) {
  const { api, projectId, shotId } = props;
  const [state, setState] = useState<ProjectReviewState | null>(null);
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
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setState(await api.reviewState(projectId));
    } catch (cause) {
      setLoadError(describeApiError(cause));
    }
  }, [api, projectId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void load().finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [load]);

  const view = useMemo(() => (state === null ? null : pickShotReview(state, shotId)), [state, shotId]);
  const candidates = view?.candidates ?? [];
  const selected = candidates.find((c) => c.candidateId === selectedCandidateId) ?? candidates[0] ?? null;
  const selectedId = selected === null ? null : selected.candidateId;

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

  async function refresh(): Promise<void> {
    setRefreshing(true);
    setActionError(null);
    setActionNotice(null);
    setPreviews({});
    setPreviewErrors({});
    await load();
    setRefreshing(false);
  }

  async function submitAnnotation(): Promise<void> {
    if (selected === null || view === null) return;
    const body = annotationText.trim();
    if (body.length === 0) {
      setActionError('批注内容不能为空');
      return;
    }
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    try {
      await api.annotate(projectId, {
        scope: 'candidate', shotId, candidateId: selected.candidateId,
        body, blocking, expectedAdoptionId: view.shot.adoptionId,
      });
      setAnnotationText('');
      setBlocking(false);
      setActionNotice('批注已提交，锚定当前候选版本。');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause) + (shouldOfferRetry(cause) ? '（可重试）' : ''));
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
    try {
      await api.decide(projectId, shotId, {
        candidateId: selected.candidateId,
        decision,
        ...(reason.trim().length > 0 ? { reason: reason.trim() } : {}),
        expectedAdoptionId: view.shot.adoptionId,
      });
      setReason('');
      setActionNotice(decision === 'approved' ? '已记录通过。' : '已记录驳回。');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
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
      {view.shot.needsRecheck ? (
        <Text style={styles.warnBox}>版本已更新：这条镜头的最新结论需要重新核对。先刷新再决定。</Text>
      ) : null}
      {loadError === null ? null : <Text style={styles.errorText}>{loadError}</Text>}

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
          <Text style={styles.muted}>正在查看 候选 V{selected.version} · {candidateStatusLabel(selected)}</Text>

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
            <Text style={styles.sectionTitle}>添加批注（锚定 V{selected.version}）</Text>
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
            <Pressable style={[styles.button, busy ? styles.buttonDisabled : null]} onPress={() => void submitAnnotation()} disabled={busy} accessibilityRole="button" accessibilityLabel="提交批注">
              <Text style={styles.buttonText}>提交批注</Text>
            </Pressable>
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>审核结论</Text>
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
  input: { backgroundColor: theme.color.surface, color: theme.color.text, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.md, paddingVertical: theme.space.sm, fontSize: theme.font.md, borderWidth: 1, borderColor: theme.color.border },
  multiline: { minHeight: 96, textAlignVertical: 'top' },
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
