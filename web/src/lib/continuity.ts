import type {
  ArtifactVersion, AssetLockRecord, ContinuitySettingCard, ContinuityShot, ImpactPreview, RepairPlan, RepairPlanNode,
} from './types';

/**
 * Presentation helpers for the continuity panel (task P3-13). Pure functions so labels and
 * impact summaries can be tested against the shipped TypeScript without mounting React.
 */

export const SLOT_LABEL: Record<string, string> = {
  boardFrame: '分镜图',
  videoTake: '视频',
  characterSheet: '角色设定',
  sceneRefs: '场景参考',
};

export function slotLabel(slot: string): string {
  return SLOT_LABEL[slot] ?? slot;
}

export function lockActionLabel(action: AssetLockRecord['action']): string {
  return action === 'lock' ? '锁定' : '解锁';
}

export function repairActionLabel(action: RepairPlanNode['action']): string {
  return action === 'redo' ? '重做' : '沿用';
}

export function nodeKeyLabel(nodeKey: string): string {
  const sep = nodeKey.indexOf(':');
  if (sep < 0) return nodeKey;
  return nodeKey.slice(0, sep) + ' · ' + nodeKey.slice(sep + 1);
}

/** Current lock state derived from the latest append-only ledger row. */
export function effectiveLock(card: Pick<ContinuitySettingCard, 'revisions' | 'lockedRevisionId'>):
  { locked: boolean; label: string } {
  if (card.lockedRevisionId === null) return { locked: false, label: '未锁定' };
  const rev = card.revisions.find((r) => r.revisionId === card.lockedRevisionId);
  return { locked: true, label: '已锁定 v' + (rev?.revisionNo ?? '?') + ' ' + (rev?.label ?? '') };
}

/** One-line impact summary: affected shots, empty shots that stay unchanged, affected cuts. */
export function impactSummary(preview: Pick<ImpactPreview, 'affectedShots' | 'unaffectedEmptyShotIds' | 'cutRevisionIds'>): string {
  const parts = [
    '受影响 ' + preview.affectedShots.length + ' 镜',
    '空镜 ' + preview.unaffectedEmptyShotIds.length + ' 个不变',
  ];
  if (preview.cutRevisionIds.length > 0) parts.push('涉及 ' + preview.cutRevisionIds.length + ' 条剪辑（可回放）');
  return parts.join(' · ');
}

/** Shots with a bound look change; empty shots are listed separately and never in this set. */
export function affectedShotIds(preview: Pick<ImpactPreview, 'affectedShots'>): string[] {
  return preview.affectedShots.map((s) => s.shotId);
}

/** Candidate node keys a user can tick to redo for one impact preview (board/video nodes). */
export function selectableNodeKeys(preview: Pick<ImpactPreview, 'affectedShots'>): string[] {
  const keys: string[] = [];
  for (const shot of preview.affectedShots) {
    for (const key of shot.affectedNodeKeys) if (!keys.includes(key)) keys.push(key);
  }
  return keys.sort();
}

export function shotBindingLabel(shot: Pick<ContinuityShot, 'shotNo' | 'title' | 'role' | 'revisionNo'>): string {
  return '第 ' + shot.shotNo + ' 镜 ' + shot.title + ' · ' + shot.role + ' v' + shot.revisionNo;
}

export function versionLabel(v: Pick<ArtifactVersion, 'outputSlot' | 'unitIndex' | 'batchId'>): string {
  return slotLabel(v.outputSlot) + (v.unitIndex > 0 ? ' #' + (v.unitIndex + 1) : '') + ' · 批次 ' + v.batchId.slice(0, 8);
}

export function planSummary(plan: Pick<RepairPlan, 'nodes' | 'totalAmount' | 'selectedNodeKeys'>): string {
  const redo = plan.nodes.filter((n) => n.action === 'redo').length;
  const reuse = plan.nodes.filter((n) => n.action === 'reuse').length;
  return '重做 ' + redo + ' 项 · 沿用 ' + reuse + ' 项 · 返修报价 ' + plan.totalAmount + ' 分';
}

/** Human label for a batch status chip (same vocabulary as the batch panel). */
export function batchStateText(status: string): string {
  if (status === 'completed') return '已完成';
  if (status === 'partial') return '部分成功';
  if (status === 'failed') return '失败';
  if (status === 'cancelled') return '已取消';
  return '执行中';
}

export function lockRefusalMessage(detailCode: string | null): string | null {
  if (detailCode === 'ASSET_LOCKED') return '该资产已锁定到其他版本，先解锁或改回锁定版本后再试';
  if (detailCode === 'ASSET_NOT_LOCKED') return '该资产当前没有锁定';
  return null;
}
