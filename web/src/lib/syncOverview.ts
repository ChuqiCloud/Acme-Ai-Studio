import type { FreshnessDifference, SyncOverview, SyncRepairReason, SyncSettingCard } from './types';

/**
 * Presentation helpers for the cross-client sync overview (P4-06). Pure functions shared by the
 * project home panel and its tests, so the PC and the phone show the same labels for the same
 * server records (skills, approval scope, setting cards, egress routes, shots to repair).
 */

export function syncRoleLabel(role: string): string {
  if (role === 'owner') return '所有者';
  if (role === 'editor') return '编辑';
  if (role === 'reviewer') return '审片';
  return role;
}

export function syncSkillKindLabel(kind: string): string {
  if (kind === 'local') return '本地';
  if (kind === 'image') return '图像';
  if (kind === 'video') return '视频';
  if (kind === 'workflow') return '工作流';
  if (kind === 'guide') return '指导';
  return kind;
}

export function syncSkillScopeLabel(scope: string): string {
  if (scope === 'batch') return '批次';
  if (scope === 'shot') return '单镜';
  if (scope === 'character-look') return '角色造型';
  if (scope === 'scene') return '场景';
  return scope;
}

export function syncSkillStatusLabel(status: string): string {
  if (status === 'draft') return '草稿';
  if (status === 'sandbox') return '沙箱';
  if (status === 'published') return '已发布';
  if (status === 'disabled') return '已停用';
  if (status === 'retired') return '已退役';
  return status;
}

export function syncEgressPolicyLabel(policy: string): string {
  if (policy === 'internal_only') return '仅内部路由';
  if (policy === 'external_allowed') return '允许外部路由';
  return policy;
}

export function syncZoneLabel(zone: string): string {
  if (zone === 'internal') return '内部';
  if (zone === 'external') return '外部';
  return zone;
}

export function syncSettingKindLabel(kind: string): string {
  if (kind === 'character') return '角色';
  if (kind === 'costume') return '服装';
  if (kind === 'scene') return '场景';
  if (kind === 'prop') return '道具';
  return kind;
}

export function syncSlotLabel(slot: string): string {
  if (slot === 'characterSheet') return '角色设定';
  if (slot === 'sceneRefs') return '场景参考';
  if (slot === 'boardFrame') return '分镜';
  if (slot === 'videoTake') return '视频';
  return slot;
}

export function syncApprovalStatusLabel(status: string): string {
  if (status === 'open') return '待确认';
  if (status === 'confirmed') return '已确认';
  if (status === 'superseded') return '已被新报价替换';
  if (status === 'expired') return '已过期';
  if (status === 'cancelled') return '已取消';
  return status;
}

export function syncBlockingLabel(code: string): string {
  if (code === 'ROLE_CANNOT_CONFIRM') return '当前角色不能确认预算';
  if (code === 'ACTOR_MISMATCH') return '这份报价由其他账号冻结，只能由该账号确认';
  if (code === 'QUOTE_ALREADY_CONFIRMED') return '报价已确认';
  if (code === 'QUOTE_NOT_OPEN') return '报价已失效或已被替换';
  if (code === 'QUOTE_STALE') return '报价条款已变化，需要重新报价';
  if (code === 'QUOTE_EMPTY') return '报价没有可执行的工作';
  if (code === 'QUOTE_ZERO_COST') return '零金额报价无需预留预算';
  return code;
}

/** Difference text: the server supplies a message; the code label is the fallback. */
export function syncDifferenceText(diff: FreshnessDifference): string {
  if (diff.message.trim().length > 0) return diff.message;
  const label = syncDifferenceLabel(diff.code);
  return label + '（' + diff.field + '）';
}

export function syncDifferenceLabel(code: string): string {
  if (code === 'QUOTE_SUPERSEDED') return '报价已被新报价替换';
  if (code === 'QUOTE_NOT_OPEN') return '报价已不在待确认状态';
  if (code === 'QUOTE_EXPIRED') return '报价已过期';
  if (code === 'POLICY_CHANGED') return '项目策略已变化';
  if (code === 'EGRESS_POLICY_CHANGED') return '外发策略已变化';
  if (code === 'PERMISSION_CHANGED') return '成员权限已变化';
  if (code === 'BUDGET_CHANGED') return '预算额度已变化';
  if (code === 'RATE_CHANGED') return '费率已变化';
  if (code === 'ROUTE_CHANGED') return '通道路由或分类已变化';
  if (code === 'MODEL_CHANGED') return '模型能力已变化';
  if (code === 'ASSET_CHANGED') return '资产修订已变化';
  if (code === 'SHOT_CHANGED') return '镜头绑定已变化';
  if (code === 'PLAN_CHANGED') return '编译方案已变化';
  if (code === 'SKILL_VERSION_CHANGED') return '技能版本已变化';
  if (code === 'SKILL_REVOKED') return '技能授权已撤销';
  if (code === 'SKILL_CHANGED') return '技能内容已变化';
  return code;
}

export function syncRepairReasonLabel(reason: SyncRepairReason): string {
  if (reason === 'rejected') return '审片退回';
  if (reason === 'needs_recheck') return '需复核';
  if (reason === 'blocking_annotation') return '阻断批注';
  return '返修计划';
}

export function syncRepairReasonTone(reason: SyncRepairReason): 'bad' | 'warn' | 'neutral' {
  if (reason === 'rejected' || reason === 'blocking_annotation') return 'bad';
  if (reason === 'needs_recheck') return 'warn';
  return 'neutral';
}

/** Produced artifacts that can be shown inline (a real image file behind them). */
export function syncSettingImages(card: SyncSettingCard): SyncSettingCard['producedArtifacts'] {
  return card.producedArtifacts.filter((art) => art.fileId !== null && art.contentType.startsWith('image/'));
}

/** One-line counts for the panel header. */
export function syncOverviewHeadline(overview: SyncOverview): string {
  return overview.counts.skills + ' 项技能 · ' + overview.counts.settingCards + ' 项设定 · ' + overview.counts.routes + ' 条路由 · ' + overview.counts.repairShots + ' 个待修复镜头';
}

/** Label/value rows of the approval scope card, ready to render. */
export function syncApprovalFacts(overview: SyncOverview): Array<{ label: string; value: string }> {
  const scope = overview.approvalScope;
  if (scope === null) return [];
  return [
    { label: '状态', value: syncApprovalStatusLabel(scope.status) },
    { label: '节点', value: String(scope.nodeCount) },
    { label: '范围', value: scope.scopeMode === 'shots' ? '指定 ' + scope.shotIds.length + ' 个镜头' : '整个项目' },
    { label: '条款', value: scope.fresh ? '与当前项目一致' : '已变化（' + scope.differences.length + ' 处差异）' },
    { label: '可确认', value: scope.canConfirm ? '可以确认' : (scope.blockingReasons.length === 0 ? '当前不可确认' : scope.blockingReasons.map((code) => syncBlockingLabel(code)).join('；')) },
  ];
}
