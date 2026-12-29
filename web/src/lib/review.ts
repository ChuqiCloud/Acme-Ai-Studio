import type { NotificationKind, NotificationRecord, ReviewAnnotation, ReviewDecision, ShotReviewSummary } from './types';

/**
 * Presentation helpers for review annotate/decide/notify (task P3-10). Pure functions so that
 * labels, chip tones and symbolic notification summaries can be unit tested without mounting React.
 */

export function reviewDecisionLabel(decision: ReviewDecision['decision']): string {
  return decision === 'approved' ? '通过' : '驳回';
}

export function reviewDecisionTone(decision: ReviewDecision['decision']): 'ok' | 'bad' {
  return decision === 'approved' ? 'ok' : 'bad';
}

export function reviewScopeLabel(scope: ReviewAnnotation['scope']): string {
  return scope === 'candidate' ? '候选帧' : '粗剪序列';
}

export function notificationKindLabel(kind: NotificationKind): string {
  if (kind === 'review.assigned') return '指派审核';
  if (kind === 'review.annotated') return '新批注';
  if (kind === 'review.decided') return '审核结论';
  return '版本变更';
}

export function notificationKindTone(kind: NotificationKind): 'blue' | 'warn' | 'ok' | 'bad' {
  if (kind === 'review.assigned') return 'blue';
  if (kind === 'review.annotated') return 'warn';
  if (kind === 'review.decided') return 'ok';
  return 'bad';
}

/** Where an annotation is anchored: candidate version + source frame, or cut revision + sequence frame. */
export function reviewAnnotationAnchor(a: Pick<ReviewAnnotation, 'scope' | 'candidateVersion' | 'sourceFrame' | 'cutRevisionNo' | 'sequenceFrame'>): string {
  if (a.scope === 'candidate') {
    return '候选 V' + (a.candidateVersion ?? '?') + ' · 源帧 ' + (a.sourceFrame ?? '?');
  }
  return '粗剪 R' + (a.cutRevisionNo ?? '?') + ' · 序列帧 ' + (a.sequenceFrame ?? '?');
}

export interface ShotReviewLike {
  needsRecheck: boolean;
  latestDecision: ReviewDecision | null;
  blockingAnnotationCount: number;
  annotationCount: number;
  assignment: { assigneeDisplayName: string } | null;
}

/** Short status for a shot's review row: recheck wins, then the latest decision, then annotation state. */
export function reviewShotStatusLabel(row: Pick<ShotReviewLike, 'needsRecheck' | 'latestDecision' | 'blockingAnnotationCount' | 'annotationCount'>): string {
  if (row.needsRecheck) return '待复核';
  if (row.latestDecision !== null) return row.latestDecision.decision === 'approved' ? '已通过' : '已驳回';
  if (row.blockingAnnotationCount > 0) return '有阻断批注';
  if (row.annotationCount > 0) return '有批注';
  return '待审';
}

export function reviewShotStatusTone(row: Pick<ShotReviewLike, 'needsRecheck' | 'latestDecision' | 'blockingAnnotationCount' | 'annotationCount'>): 'ok' | 'warn' | 'bad' | 'blue' | 'neutral' {
  if (row.needsRecheck) return 'warn';
  if (row.latestDecision !== null) return row.latestDecision.decision === 'approved' ? 'ok' : 'bad';
  if (row.blockingAnnotationCount > 0) return 'bad';
  if (row.annotationCount > 0) return 'blue';
  return 'neutral';
}

export function reviewShotAssigneeLabel(shot: Pick<ShotReviewSummary, 'assignment'>): string {
  if (shot.assignment === null) return '尚未指派审核人';
  return shot.assignment.assigneeDisplayName + '（V' + shot.assignment.candidateVersion + '）';
}

/**
 * One-line symbolic description of a notification payload. It deliberately reads only ids and
 * numbers (shot number, candidate version, frame, decision word, cut revision) so the inbox never
 * renders annotation text or a rejection reason.
 */
export function notificationSummary(n: Pick<NotificationRecord, 'kind' | 'payload'>): string {
  const p = n.payload as Record<string, unknown>;
  const shotNo = typeof p.shotNo === 'number' ? '第 ' + p.shotNo + ' 镜' : '镜头';
  const version = typeof p.candidateVersion === 'number' ? 'V' + p.candidateVersion : '';
  if (n.kind === 'review.assigned') {
    return shotNo + ' 指派审核 ' + (version.length > 0 ? version : '候选');
  }
  if (n.kind === 'review.annotated') {
    if (typeof p.sequenceFrame === 'number') {
      const rev = typeof p.cutRevisionNo === 'number' ? 'R' + p.cutRevisionNo : '粗剪';
      return '粗剪 ' + rev + ' 序列帧 ' + p.sequenceFrame + (p.blocking === true ? ' 新增阻断批注' : ' 新增批注');
    }
    const frame = typeof p.sourceFrame === 'number' ? ' 源帧 ' + p.sourceFrame : '';
    return shotNo + ' ' + version + frame + (p.blocking === true ? ' 新增阻断批注' : ' 新增批注');
  }
  if (n.kind === 'review.decided') {
    const word = p.decision === 'approved' ? '通过' : p.decision === 'rejected' ? '驳回' : '审核';
    return shotNo + ' ' + version + ' 审核结论：' + word;
  }
  return shotNo + ' 版本变更 ' + version + '，需要重新核对';
}
