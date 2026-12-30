import type { SyncApprovalScope, SyncFreshnessDifference } from './types';

/**
 * Pending approval intent for the phone (P4-06).
 *
 * Approving a frozen quote spends project budget, so the phone never confirms a quote silently
 * and never auto-retries a confirmation after losing connectivity. If the user taps "approve"
 * while the network fails, the intent (quote id, digest, amount) is recorded on the device and
 * shown again the next time the project's sync screen opens. Submitting it requires the user to
 * tap again after the live approval scope has been re-read; if the quote was superseded, its
 * terms changed or it is no longer confirmable, the intent is marked stale or blocked instead of
 * being sent. The server still re-checks every term inside its reservation transaction.
 */

export interface PendingApprovalRecord {
  projectId: string;
  quoteId: string;
  digest: string;
  totalAmount: number;
  currency: string;
  recordedAt: string;
}

export const APPROVAL_STORE_VERSION = 1;

/**
 * Deterministic idempotency key for one quote + digest. Re-submitting the same frozen quote
 * replays the same confirmation on the server instead of reserving budget twice; a re-quoted
 * quote has a new id and digest, so it gets a new key.
 */
export function approvalIdempotencyKey(quoteId: string, digest: string): string {
  const q = quoteId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  const d = digest.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  return 'mobile-' + (q.length > 0 ? q : 'quote') + '-' + (d.length > 0 ? d : 'digest');
}

export function encodePendingApprovals(records: PendingApprovalRecord[]): string {
  return JSON.stringify({ version: APPROVAL_STORE_VERSION, records });
}

/** Parses stored intents, dropping corrupt entries rather than trusting them. */
export function decodePendingApprovals(raw: string | null): PendingApprovalRecord[] {
  if (raw === null || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const body = parsed as { version?: unknown; records?: unknown };
  if (body.version !== APPROVAL_STORE_VERSION || !Array.isArray(body.records)) return [];
  const out: PendingApprovalRecord[] = [];
  for (const item of body.records) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.projectId !== 'string' || r.projectId.length === 0) continue;
    if (typeof r.quoteId !== 'string' || r.quoteId.length === 0) continue;
    if (typeof r.digest !== 'string' || r.digest.length === 0) continue;
    if (typeof r.totalAmount !== 'number' || !Number.isFinite(r.totalAmount)) continue;
    if (typeof r.currency !== 'string') continue;
    if (typeof r.recordedAt !== 'string') continue;
    out.push({
      projectId: r.projectId, quoteId: r.quoteId, digest: r.digest,
      totalAmount: r.totalAmount, currency: r.currency, recordedAt: r.recordedAt,
    });
  }
  return out;
}

/** One pending approval per project: a newer offline intent replaces the older one. */
export function upsertPendingApproval(records: PendingApprovalRecord[], record: PendingApprovalRecord): PendingApprovalRecord[] {
  return [...records.filter((r) => r.projectId !== record.projectId), record];
}

export function findPendingApproval(records: PendingApprovalRecord[], projectId: string): PendingApprovalRecord | null {
  return records.find((r) => r.projectId === projectId) ?? null;
}

export function removePendingApproval(records: PendingApprovalRecord[], projectId: string): PendingApprovalRecord[] {
  return records.filter((r) => r.projectId !== projectId);
}

export type PendingApprovalVerdict = 'submit' | 'stale' | 'blocked';

export interface PendingApprovalEvaluation {
  verdict: PendingApprovalVerdict;
  message: string | null;
}

/**
 * Decides what to do with a recorded intent against the freshly read approval scope. Returns
 * 'submit' only when the same quote and digest are still open, fresh and confirmable.
 */
export function evaluatePendingApproval(pending: PendingApprovalRecord, scope: SyncApprovalScope | null): PendingApprovalEvaluation {
  if (scope === null) {
    return { verdict: 'stale', message: '当前账号看不到这份报价的审批范围，请刷新后重新核对。' };
  }
  if (scope.quoteId !== pending.quoteId || scope.digest !== pending.digest) {
    return { verdict: 'stale', message: '项目组合或报价条款已变化，之前记录的审批已作废，请核对新的审批范围。' };
  }
  if (scope.status !== 'open') {
    return { verdict: 'stale', message: '这份报价已不在待确认状态（' + approvalQuoteStatusLabel(scope.status) + '）。' };
  }
  if (!scope.fresh) {
    return { verdict: 'blocked', message: '报价条款与当前项目不一致，需要重新报价后再确认。' };
  }
  if (!scope.canConfirm) {
    const reasons = scope.blockingReasons.map((code) => approvalBlockingLabel(code)).join('；');
    return { verdict: 'blocked', message: '当前无法确认：' + (reasons.length > 0 ? reasons : '服务端未给出原因') };
  }
  return { verdict: 'submit', message: null };
}

export function approvalBlockingLabel(code: string): string {
  switch (code) {
    case 'ROLE_CANNOT_CONFIRM': return '当前角色不能确认预算';
    case 'ACTOR_MISMATCH': return '这份报价由其他账号冻结，只能由该账号确认';
    case 'QUOTE_ALREADY_CONFIRMED': return '报价已确认';
    case 'QUOTE_NOT_OPEN': return '报价已失效或已被替换';
    case 'QUOTE_STALE': return '报价条款已变化，需要重新报价';
    case 'QUOTE_EMPTY': return '报价没有可执行的工作';
    case 'QUOTE_ZERO_COST': return '零金额报价无需预留预算';
    default: return code;
  }
}

export function approvalQuoteStatusLabel(status: string): string {
  if (status === 'open') return '待确认';
  if (status === 'confirmed') return '已确认';
  if (status === 'superseded') return '已被新报价替换';
  if (status === 'expired') return '已过期';
  if (status === 'cancelled') return '已取消';
  return status;
}

/** Difference text: the server supplies a message; the code label is the fallback. */
export function approvalDifferenceText(diff: SyncFreshnessDifference): string {
  if (diff.message.trim().length > 0) return diff.message;
  return approvalDifferenceLabel(diff.code) + '（' + diff.field + '）';
}

export function approvalDifferenceLabel(code: string): string {
  switch (code) {
    case 'QUOTE_SUPERSEDED': return '报价已被新报价替换';
    case 'QUOTE_NOT_OPEN': return '报价已不在待确认状态';
    case 'QUOTE_EXPIRED': return '报价已过期';
    case 'POLICY_CHANGED': return '项目策略已变化';
    case 'EGRESS_POLICY_CHANGED': return '外发策略已变化';
    case 'PERMISSION_CHANGED': return '成员权限已变化';
    case 'BUDGET_CHANGED': return '预算额度已变化';
    case 'RATE_CHANGED': return '费率已变化';
    case 'ROUTE_CHANGED': return '通道路由或分类已变化';
    case 'MODEL_CHANGED': return '模型能力已变化';
    case 'ASSET_CHANGED': return '资产修订已变化';
    case 'SHOT_CHANGED': return '镜头绑定已变化';
    case 'PLAN_CHANGED': return '编译方案已变化';
    case 'SKILL_VERSION_CHANGED': return '技能版本已变化';
    case 'SKILL_REVOKED': return '技能授权已撤销';
    case 'SKILL_CHANGED': return '技能内容已变化';
    default: return code;
  }
}
