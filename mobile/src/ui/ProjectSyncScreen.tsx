import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ApiClient } from '../lib/api';
import { ApiError, describeApiError } from '../lib/errors';
import {
  approvalBlockingLabel, approvalDifferenceText, approvalIdempotencyKey, approvalQuoteStatusLabel,
  evaluatePendingApproval, findPendingApproval, removePendingApproval, upsertPendingApproval,
  type PendingApprovalEvaluation, type PendingApprovalRecord,
} from '../lib/approval';
import type { Project, SyncApprovalScope, SyncOverview, SyncRepairReason, SyncSettingCard } from '../lib/types';
import { loadPendingApprovals, savePendingApprovals } from '../native/approvalStore';
import { toDataUri } from './ShotReviewScreen';
import { theme } from './theme';

/**
 * Project sync screen (P4-06): the phone side of the cross-client overview. It renders the same
 * combination (effective skills and presets), approval scope (the caller's latest frozen quote
 * with live freshness differences and whether it can be confirmed), setting cards with inline
 * character sheet previews, the allowed egress routes and the shots still waiting for repair.
 *
 * Budget confirmation is never automatic. Tapping "approve" confirms the quote right away; if
 * the network drops, the intent is only remembered on the device and the next visit requires
 * the user to re-check the live quote and tap again. A quote changed on the PC (a new skill
 * version, a policy change) makes the recorded intent stale instead of submitting it.
 */

const ROLE_LABEL: Record<string, string> = { owner: '所有者', editor: '编辑', reviewer: '审片' };
const KIND_LABEL: Record<string, string> = { character: '角色', costume: '服装', scene: '场景', prop: '道具' };
const SKILL_KIND_LABEL: Record<string, string> = { local: '本地', image: '图像', video: '视频', workflow: '工作流', guide: '指导' };
const SKILL_SCOPE_LABEL: Record<string, string> = { batch: '批次', shot: '单镜', 'character-look': '角色造型', scene: '场景' };
const SKILL_STATUS_LABEL: Record<string, string> = { draft: '草稿', sandbox: '沙箱', published: '已发布', disabled: '已停用', retired: '已退役' };
const SLOT_LABEL: Record<string, string> = { characterSheet: '角色设定', sceneRefs: '场景参考', boardFrame: '分镜', videoTake: '视频' };
const REPAIR_REASON_LABEL: Record<SyncRepairReason, string> = {
  rejected: '审片退回', needs_recheck: '需复核', blocking_annotation: '阻断批注', repair_plan: '返修计划',
};
const CURRENCY_SIGN: Record<string, string> = { CNY: '¥', USD: '$', EUR: '€' };

function money(minor: number, currency: string): string {
  const sign = CURRENCY_SIGN[currency] ?? '';
  return sign + (minor / 100).toFixed(2);
}

function shortTime(iso: string | null): string {
  if (iso === null) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const d = new Date(t);
  const pad = (n: number): string => (n < 10 ? '0' + n : String(n));
  return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) + '…' : id;
}

function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role;
}

function egressPolicyLabel(policy: string): string {
  if (policy === 'internal_only') return '仅内部路由';
  if (policy === 'external_allowed') return '允许外部路由';
  return policy;
}

function zoneLabel(zone: string): string {
  if (zone === 'internal') return '内部';
  if (zone === 'external') return '外部';
  return zone;
}

function SettingCardView(props: { card: SyncSettingCard; previews: Record<string, string>; previewErrors: Record<string, string> }) {
  const { card, previews, previewErrors } = props;
  const images = card.producedArtifacts.filter((art) => art.fileId !== null && art.contentType.startsWith('image/'));
  const shown = images.slice(0, 8);
  const adopted = card.producedArtifacts.filter((art) => art.adoptedRevisionId !== null).length;
  const locked = card.lockedRevisionId !== null;
  const finalized = card.finalizedRevisionId !== null;
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.cardTitle}>{card.name}</Text>
        <Text style={styles.badge}>{KIND_LABEL[card.kind] ?? card.kind}</Text>
      </View>
      <Text style={styles.muted}>
        修订 {card.revisions.length} 个{locked ? ' · 已锁定' + (card.lockedRevisionNo === null ? '' : ' r' + card.lockedRevisionNo) : ''}{finalized ? ' · 已定稿' : ''} · 出场镜头 {card.shots.length} · 产物 {card.producedArtifacts.length}（已采纳 {adopted}）
      </Text>
      {card.preview === null ? (
        <Text style={styles.muted}>暂无可用设定图，生成角色设定或场景参考后会显示在这里。</Text>
      ) : (
        <View style={styles.previewGrid}>
          {shown.map((art) => {
            const uri = previews[art.artifactId];
            const err = previewErrors[art.artifactId];
            const label = (SLOT_LABEL[art.outputSlot] ?? art.outputSlot) + ' #' + (art.unitIndex + 1) + (art.adoptedRevisionId !== null ? ' · 已采纳' : '');
            return (
              <View key={art.artifactId} style={styles.previewCell}>
                {uri !== undefined ? (
                  <Image source={{ uri }} style={styles.previewImage} resizeMode="cover" accessibilityLabel={card.name + ' ' + label} />
                ) : (
                  <View style={styles.previewPlaceholder}><Text style={styles.muted}>{err ?? '载入中…'}</Text></View>
                )}
                <Text style={styles.previewCaption} numberOfLines={1}>{label}</Text>
              </View>
            );
          })}
        </View>
      )}
      {images.length > shown.length ? <Text style={styles.muted}>另有 {images.length - shown.length} 张图片产物未在此显示。</Text> : null}
    </View>
  );
}

export interface ProjectSyncScreenProps {
  api: ApiClient;
  project: Project;
  userId: string;
  instanceUrl: string;
  onOpenShot(shotId: string): void;
  onBack(): void;
}

export function ProjectSyncScreen(props: ProjectSyncScreenProps) {
  const { api, project, userId, instanceUrl } = props;
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingApprovalRecord | null>(null);
  const [pendingVerdict, setPendingVerdict] = useState<PendingApprovalEvaluation | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});

  const load = useCallback(async (): Promise<void> => {
    setLoadError(null);
    try {
      const next = await api.syncOverview(project.id);
      setOverview(next);
      // The recorded intent is re-evaluated against the live scope for display only; nothing is submitted here.
      const stored = findPendingApproval(await loadPendingApprovals(userId, instanceUrl), project.id);
      setPending(stored);
      setPendingVerdict(stored === null ? null : evaluatePendingApproval(stored, next.approvalScope));
    } catch (cause) {
      setLoadError(describeApiError(cause));
    }
  }, [api, instanceUrl, project.id, userId]);

  useEffect(() => { void load().finally(() => setLoading(false)); }, [load]);

  // Inline previews of produced character sheets / scene references (bounded to 16 per load).
  useEffect(() => {
    if (overview === null) return;
    let cancelled = false;
    const wanted: string[] = [];
    for (const card of overview.settingCards) {
      for (const art of card.producedArtifacts) {
        if (art.fileId !== null && art.contentType.startsWith('image/') && !wanted.includes(art.artifactId) && wanted.length < 16) wanted.push(art.artifactId);
      }
    }
    if (wanted.length === 0) {
      setPreviews({});
      setPreviewErrors({});
      return;
    }
    void (async () => {
      const nextPreviews: Record<string, string> = {};
      const nextErrors: Record<string, string> = {};
      for (const artifactId of wanted) {
        if (cancelled) return;
        try {
          const preview = await api.settingArtifactPreview(project.id, artifactId);
          nextPreviews[artifactId] = toDataUri(preview.bytes, preview.contentType);
        } catch (cause) {
          nextErrors[artifactId] = describeApiError(cause);
        }
      }
      if (cancelled) return;
      setPreviews(nextPreviews);
      setPreviewErrors(nextErrors);
    })();
    return () => { cancelled = true; };
  }, [api, overview, project.id]);

  const dropPending = useCallback(async (): Promise<void> => {
    const stored = await loadPendingApprovals(userId, instanceUrl);
    await savePendingApprovals(userId, instanceUrl, removePendingApproval(stored, project.id));
    setPending(null);
    setPendingVerdict(null);
  }, [instanceUrl, project.id, userId]);

  const recordPending = useCallback(async (scope: SyncApprovalScope): Promise<void> => {
    const record: PendingApprovalRecord = {
      projectId: project.id, quoteId: scope.quoteId, digest: scope.digest,
      totalAmount: scope.totalAmount, currency: scope.currency, recordedAt: new Date().toISOString(),
    };
    const stored = await loadPendingApprovals(userId, instanceUrl);
    const nextList = upsertPendingApproval(stored, record);
    await savePendingApprovals(userId, instanceUrl, nextList);
    setPending(findPendingApproval(nextList, project.id));
  }, [instanceUrl, project.id, userId]);

  const confirmQuote = useCallback(async (scope: SyncApprovalScope): Promise<void> => {
    if (busy !== null) return;
    setBusy('confirm'); setActionError(null); setActionNotice(null);
    try {
      const result = await api.confirmSkillQuote(project.id, scope.quoteId, approvalIdempotencyKey(scope.quoteId, scope.digest));
      await dropPending();
      setActionNotice('已确认并预留 ' + money(result.amount, result.currency) + '（预算预留 ' + result.reservationId + '）' + (result.replayed ? '，这是重复提交的重放结果' : ''));
      await load();
    } catch (cause) {
      if (cause instanceof ApiError) {
        setActionError(describeApiError(cause));
        await load();
      } else {
        // Transport failure: the confirmation was not acknowledged. Remember the intent on the
        // device; it is only submitted again after the user re-checks it on this screen.
        await recordPending(scope);
        setPendingVerdict({ verdict: 'blocked', message: '网络异常，审批尚未提交。已在本机记录这次审批意向，联网后回到此页核对并手动提交（不会自动补发）。' });
        setActionError(describeApiError(cause));
      }
    } finally { setBusy(null); }
  }, [api, busy, dropPending, load, project.id, recordPending]);

  const submitPending = useCallback(async (): Promise<void> => {
    if (pending === null || busy !== null) return;
    setBusy('pending'); setActionError(null); setActionNotice(null);
    try {
      let fresh: SyncOverview;
      try {
        fresh = await api.syncOverview(project.id);
      } catch (cause) {
        setActionError(describeApiError(cause));
        return;
      }
      setOverview(fresh);
      const verdict = evaluatePendingApproval(pending, fresh.approvalScope);
      setPendingVerdict(verdict);
      if (verdict.verdict === 'stale') {
        await dropPending();
        return;
      }
      if (verdict.verdict !== 'submit') return;
      const result = await api.confirmSkillQuote(project.id, pending.quoteId, approvalIdempotencyKey(pending.quoteId, pending.digest));
      await dropPending();
      setActionNotice('已确认并预留 ' + money(result.amount, result.currency) + '（预算预留 ' + result.reservationId + '）');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
      await load();
    } finally { setBusy(null); }
  }, [api, busy, dropPending, load, pending, project.id]);

  const dispatch = useCallback(async (scope: SyncApprovalScope): Promise<void> => {
    if (busy !== null) return;
    setBusy('dispatch'); setActionError(null); setActionNotice(null);
    try {
      const result = await api.dispatchQuoteBatch(project.id, scope.quoteId);
      setActionNotice('批次 ' + result.batchId + ' 已派发，共 ' + result.total + ' 个节点');
      await load();
    } catch (cause) {
      setActionError(describeApiError(cause));
      await load();
    } finally { setBusy(null); }
  }, [api, busy, load, project.id]);

  if (loading) return <View style={styles.center}><ActivityIndicator color={theme.color.accent} /></View>;

  const scope = overview?.approvalScope ?? null;
  const role = overview?.project.role ?? project.role;
  const canWrite = role === 'owner' || role === 'editor';
  const pendingMatches = pending !== null && scope !== null && pending.quoteId === scope.quoteId && pending.digest === scope.digest;
  const showConfirm = scope !== null && scope.canConfirm && !(pendingMatches && pendingVerdict?.verdict === 'submit');

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load().finally(() => setRefreshing(false)); }} tintColor={theme.color.accent} />}
    >
      <View style={styles.headerRow}>
        <Pressable style={styles.backBtn} onPress={props.onBack} accessibilityRole="button" accessibilityLabel="返回镜头列表">
          <Text style={styles.backText}>‹ 镜头</Text>
        </Pressable>
        <Text style={styles.title} numberOfLines={1}>组合与设定 · {project.name}</Text>
      </View>

      {loadError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{loadError}</Text>}
      {actionError === null ? null : <Text style={styles.errorText} accessibilityRole="alert">{actionError}</Text>}
      {actionNotice === null ? null : <Text style={styles.noticeText} accessibilityLabel="操作结果">{actionNotice}</Text>}

      {overview === null ? (
        <Pressable style={styles.button} onPress={() => { setLoading(true); void load().finally(() => setLoading(false)); }} accessibilityRole="button" accessibilityLabel="重新加载">
          <Text style={styles.buttonText}>重新加载</Text>
        </Pressable>
      ) : (
        <>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{overview.project.name}</Text>
            <Text style={styles.muted}>角色 {roleLabel(overview.project.role)} · 模板 {overview.project.template} · 画幅 {overview.project.aspect}</Text>
            <Text style={styles.muted}>外发策略 {egressPolicyLabel(overview.project.egressPolicy)}（策略版本 v{overview.project.policyVersion}）</Text>
            <Text style={styles.muted}>预算上限 {money(overview.project.budgetLimit, scope?.currency ?? 'CNY')} · 刷新于 {shortTime(overview.generatedAt)}</Text>
          </View>

          <Text style={styles.sectionTitle}>项目组合 <Text style={styles.sectionCount}>{overview.counts.skills} 项技能</Text></Text>
          {overview.combination.skills.length === 0 ? <Text style={styles.muted}>这个项目还没有启用技能。</Text> : null}
          {overview.combination.skills.map((skill) => (
            <View key={skill.packageId} style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.cardTitle}>{skill.title}</Text>
                <Text style={styles.badge}>v{skill.version}</Text>
              </View>
              <Text style={styles.muted}>
                {skill.packageId} · {SKILL_KIND_LABEL[skill.kind] ?? skill.kind} · {SKILL_SCOPE_LABEL[skill.scope] ?? skill.scope} · {SKILL_STATUS_LABEL[skill.status] ?? skill.status}{skill.pinned ? ' · 已固定版本' : ''}
              </Text>
              <Text style={styles.muted}>来源 {skill.origin === 'builtin' ? '内置' : '团队'} · 可用版本 {skill.versions.filter((v) => v.granted).length}/{skill.versions.length}</Text>
            </View>
          ))}
          {overview.combination.presets.length === 0 ? null : (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>已保存预设</Text>
              {overview.combination.presets.map((preset) => (
                <Text key={preset.id} style={styles.muted}>{preset.name} · v{preset.version} · {preset.packageIds.length} 项技能</Text>
              ))}
            </View>
          )}

          <Text style={styles.sectionTitle}>审批范围</Text>
          {pending !== null ? (
            <View style={[styles.card, styles.pendingCard]} accessibilityLabel="待提交的审批意向">
              <Text style={styles.cardTitle}>本机记录的审批意向</Text>
              <Text style={styles.muted}>报价 {shortId(pending.quoteId)} · {money(pending.totalAmount, pending.currency)} · 记录于 {shortTime(pending.recordedAt)}</Text>
              {pendingVerdict === null ? null : (
                <Text style={[styles.verdictText, { color: pendingVerdict.verdict === 'submit' ? theme.color.ok : pendingVerdict.verdict === 'stale' ? theme.color.bad : theme.color.warn }]}>
                  {pendingVerdict.verdict === 'submit' ? '报价未变，可以核对后手动提交。' : (pendingVerdict.message ?? '')}
                </Text>
              )}
              <Text style={styles.muted}>离线记录不会自动补发：联网后需要在这里重新核对并手动提交。</Text>
              <View style={styles.buttonRow}>
                {pendingVerdict !== null && pendingVerdict.verdict === 'submit' ? (
                  <Pressable style={[styles.button, styles.flex, busy !== null ? styles.buttonDisabled : null]} disabled={busy !== null} onPress={() => void submitPending()} accessibilityRole="button" accessibilityLabel="核对并提交审批">
                    <Text style={styles.buttonText}>{busy === 'pending' ? '提交中…' : '核对并提交'}</Text>
                  </Pressable>
                ) : null}
                <Pressable style={[styles.secondaryButton, styles.flex]} disabled={busy !== null} onPress={() => void dropPending()} accessibilityRole="button" accessibilityLabel="放弃本机审批意向">
                  <Text style={styles.secondaryText}>{pendingVerdict?.verdict === 'stale' ? '知道了，作废' : '放弃'}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {scope === null ? (
            <Text style={styles.muted}>{role === 'reviewer' ? '审片角色可以查看项目，但不能查看或确认预算报价。' : '当前账号还没有冻结的报价。在电脑端编译方案并报价后会出现在这里。'}</Text>
          ) : (
            <View style={styles.card}>
              <View style={styles.row}>
                <Text style={styles.cardTitle}>报价 {shortId(scope.quoteId)}</Text>
                <Text style={[styles.badge, { color: scope.status === 'confirmed' ? theme.color.ok : scope.status === 'open' ? theme.color.accent : theme.color.bad }]}>{approvalQuoteStatusLabel(scope.status)}</Text>
              </View>
              <Text style={styles.muted}>金额 {money(scope.totalAmount, scope.currency)} · 预留上限 {money(scope.reserveCeiling, scope.currency)} · {scope.nodeCount} 个节点</Text>
              <Text style={styles.muted}>可用预算 {money(scope.budget.available, scope.currency)}（上限 {money(scope.budget.budgetLimit, scope.currency)}）</Text>
              <Text style={styles.muted}>范围 {scope.scopeMode === 'shots' ? '指定 ' + scope.shotIds.length + ' 个镜头' : '整个项目'}{scope.shots.length > 0 ? '：' + scope.shots.map((s) => '第' + s.shotNo + '镜').join('、') : ''}</Text>
              <Text style={styles.muted}>技能 {scope.selection.length === 0 ? '—' : scope.selection.map((s) => s.title + ' v' + s.version).join('、')}</Text>
              <Text style={styles.muted}>报价时间 {shortTime(scope.quotedAt)} · 有效期至 {shortTime(scope.expiresAt)}</Text>
              {scope.fresh ? (
                <Text style={styles.okText}>条款与当前项目一致</Text>
              ) : (
                <View>
                  <Text style={styles.badText}>报价已与当前项目不一致，需要重新报价：</Text>
                  {scope.differences.map((diff, index) => (
                    <Text key={diff.code + ':' + diff.field + ':' + index} style={styles.muted}>· {approvalDifferenceText(diff)}</Text>
                  ))}
                </View>
              )}
              {scope.blockingReasons.length > 0 ? (
                <Text style={styles.warnText}>不能确认：{scope.blockingReasons.map((code) => approvalBlockingLabel(code)).join('；')}</Text>
              ) : null}
              {scope.batchId === null ? null : <Text style={styles.muted}>已派发批次 {shortId(scope.batchId)}</Text>}
              {showConfirm ? (
                <Pressable style={[styles.button, busy !== null ? styles.buttonDisabled : null]} disabled={busy !== null} onPress={() => void confirmQuote(scope)} accessibilityRole="button" accessibilityLabel="批准并预留预算">
                  <Text style={styles.buttonText}>{busy === 'confirm' ? '确认中…' : '批准并预留预算 ' + money(scope.totalAmount, scope.currency)}</Text>
                </Pressable>
              ) : null}
              {scope.status === 'confirmed' && scope.batchId === null && canWrite ? (
                <Pressable style={[styles.button, busy !== null ? styles.buttonDisabled : null]} disabled={busy !== null} onPress={() => void dispatch(scope)} accessibilityRole="button" accessibilityLabel="派发批次">
                  <Text style={styles.buttonText}>{busy === 'dispatch' ? '派发中…' : '派发批次'}</Text>
                </Pressable>
              ) : null}
              {scope.status === 'confirmed' && scope.batchId === null && !canWrite ? (
                <Text style={styles.muted}>等待所有者或编辑派发批次。</Text>
              ) : null}
            </View>
          )}

          <Text style={styles.sectionTitle}>设定 <Text style={styles.sectionCount}>{overview.counts.settingCards} 项资产</Text></Text>
          {overview.settingCards.length === 0 ? <Text style={styles.muted}>这个项目还没有资产设定。</Text> : null}
          {overview.settingCards.map((card) => (
            <SettingCardView key={card.assetId} card={card} previews={previews} previewErrors={previewErrors} />
          ))}

          <Text style={styles.sectionTitle}>外发清单 <Text style={styles.sectionCount}>{egressPolicyLabel(overview.egress.egressPolicy)} · {overview.counts.routes} 条路由</Text></Text>
          <View style={styles.card}>
            <Text style={styles.muted}>策略版本 v{overview.egress.policyVersion} · 更新于 {shortTime(overview.egress.updatedAt)}</Text>
            {overview.egress.routes.length === 0 ? <Text style={styles.muted}>当前策略下没有可用路由。</Text> : null}
            {overview.egress.routes.map((route) => (
              <Text key={route.id} style={styles.muted}>· {route.channelName} / {route.routeId} · {zoneLabel(route.zone)}（{route.region}）· {route.protocol} · {route.channelStatus}</Text>
            ))}
          </View>

          <Text style={styles.sectionTitle}>待修复镜头 <Text style={styles.sectionCount}>{overview.counts.repairShots} 个</Text></Text>
          {overview.repairShots.length === 0 ? <Text style={styles.muted}>没有待修复的镜头。</Text> : null}
          {overview.repairShots.map((shot) => (
            <Pressable key={shot.shotId} style={styles.card} onPress={() => props.onOpenShot(shot.shotId)} accessibilityRole="button" accessibilityLabel={'第 ' + shot.shotNo + ' 镜 ' + shot.title + '，待修复'}>
              <View style={styles.row}>
                <Text style={styles.cardTitle}>第 {shot.shotNo} 镜 · {shot.title}</Text>
                <Text style={styles.linkText}>去处理 ›</Text>
              </View>
              <Text style={styles.muted}>{shot.reasons.map((reason) => REPAIR_REASON_LABEL[reason]).join(' · ')}</Text>
              {shot.blockingAnnotationCount > 0 ? <Text style={styles.badText}>阻断批注 {shot.blockingAnnotationCount} 条</Text> : null}
              {shot.latestDecision === 'rejected' ? <Text style={styles.muted}>最近结论：退回 · {shortTime(shot.latestDecisionAt)}</Text> : null}
              {shot.needsRecheck ? <Text style={styles.warnText}>已采纳版本之后有新的审片结论，需要复核</Text> : null}
              {shot.repairPlans.map((plan) => (
                <Text key={plan.planId} style={styles.muted}>
                  返修计划 {shortId(plan.planId)} · 重做 {plan.redoNodeKeys.length} 个节点 · {money(plan.totalAmount, plan.currency)} · {plan.quoteStatus === null ? '报价处理中' : approvalQuoteStatusLabel(plan.quoteStatus)}{plan.batchId === null ? '' : ' · 批次 ' + shortId(plan.batchId)}
                </Text>
              ))}
            </Pressable>
          ))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.color.bg },
  content: { padding: theme.space.lg, paddingBottom: theme.space.xl * 2 },
  center: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center' },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.space.sm, marginBottom: theme.space.md },
  backBtn: { minHeight: theme.touch.minHeight, minWidth: theme.touch.minWidth, justifyContent: 'center' },
  backText: { color: theme.color.accent, fontSize: theme.font.md },
  title: { color: theme.color.text, fontSize: theme.font.lg, fontWeight: '700', flex: 1 },
  sectionTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', marginTop: theme.space.md, marginBottom: theme.space.sm },
  sectionCount: { color: theme.color.textMuted, fontSize: theme.font.sm, fontWeight: '400' },
  card: { backgroundColor: theme.color.surface, borderRadius: theme.radius.sm, padding: theme.space.md, marginBottom: theme.space.sm, borderWidth: 1, borderColor: theme.color.border },
  pendingCard: { borderColor: '#5a4420', backgroundColor: '#1a1710' },
  cardTitle: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '700', flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.space.sm },
  badge: { color: theme.color.accent, fontSize: theme.font.sm, fontWeight: '600' },
  linkText: { color: theme.color.accent, fontSize: theme.font.sm, fontWeight: '600' },
  muted: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },
  verdictText: { fontSize: theme.font.sm, marginTop: theme.space.xs, fontWeight: '600' },
  okText: { color: theme.color.ok, fontSize: theme.font.sm, marginTop: theme.space.xs },
  warnText: { color: theme.color.warn, fontSize: theme.font.sm, marginTop: theme.space.xs },
  badText: { color: theme.color.bad, fontSize: theme.font.sm, marginTop: theme.space.xs },
  errorText: { color: '#ffb4ad', fontSize: theme.font.sm, marginBottom: theme.space.md },
  noticeText: { color: theme.color.ok, fontSize: theme.font.sm, marginBottom: theme.space.md },
  button: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.md, marginTop: theme.space.sm },
  buttonDisabled: { opacity: 0.55 },
  buttonText: { color: '#0c1420', fontSize: theme.font.md, fontWeight: '700' },
  secondaryButton: { backgroundColor: theme.color.surfaceRaised, borderWidth: 1, borderColor: theme.color.border, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.md, marginTop: theme.space.sm },
  secondaryText: { color: theme.color.text, fontSize: theme.font.md, fontWeight: '600' },
  buttonRow: { flexDirection: 'row', gap: theme.space.sm },
  flex: { flex: 1 },
  previewGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.space.sm, marginTop: theme.space.sm },
  previewCell: { width: '47%' },
  previewImage: { width: '100%', height: 130, borderRadius: theme.radius.sm, backgroundColor: theme.color.surfaceRaised },
  previewPlaceholder: { width: '100%', height: 130, borderRadius: theme.radius.sm, backgroundColor: theme.color.surfaceRaised, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.xs },
  previewCaption: { color: theme.color.textMuted, fontSize: theme.font.sm, marginTop: theme.space.xs },
});
