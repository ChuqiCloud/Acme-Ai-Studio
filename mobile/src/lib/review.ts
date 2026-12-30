import type {
  CandidateReviewSummary, NotificationRecord, ProjectReviewState, ReviewAnnotation, ReviewDecision,
  ShotReviewSummary,
} from './types';

/**
 * Phone single-shot review presentation rules (P4-03), mirroring web/src/lib/review.ts so the
 * phone and the desktop agree on labels, tones and notification summaries. Pure functions.
 */

export type Tone = 'ok' | 'bad' | 'warn' | 'blue' | 'neutral';

export function reviewDecisionLabel(decision: ReviewDecision['decision']): string {
  return decision === 'approved' ? '通过' : '驳回';
}

export function reviewDecisionTone(decision: ReviewDecision['decision']): Tone {
  return decision === 'approved' ? 'ok' : 'bad';
}

export function reviewShotStatusLabel(row: Pick<ShotReviewSummary, 'needsRecheck' | 'latestDecision' | 'blockingAnnotationCount' | 'annotationCount'>): string {
  if (row.needsRecheck) return '待复核';
  if (row.latestDecision !== null) return row.latestDecision.decision === 'approved' ? '已通过' : '已驳回';
  if (row.blockingAnnotationCount > 0) return '有阻断批注';
  if (row.annotationCount > 0) return '有批注';
  return '待审';
}

export function reviewShotStatusTone(row: Pick<ShotReviewSummary, 'needsRecheck' | 'latestDecision' | 'blockingAnnotationCount' | 'annotationCount'>): Tone {
  if (row.needsRecheck) return 'warn';
  if (row.latestDecision !== null) return row.latestDecision.decision === 'approved' ? 'ok' : 'bad';
  if (row.blockingAnnotationCount > 0) return 'bad';
  if (row.annotationCount > 0) return 'blue';
  return 'neutral';
}

/** Candidate tone: adopted = ok, a pending recheck = warn, a blocking annotation = bad. */
export function candidateStatusLabel(c: Pick<CandidateReviewSummary, 'adopted' | 'needsRecheck' | 'blockingAnnotationCount' | 'latestDecision'>): string {
  if (c.adopted) return '已采纳';
  if (c.needsRecheck) return '待复核';
  if (c.latestDecision !== null) return c.latestDecision.decision === 'approved' ? '已通过' : '已驳回';
  if (c.blockingAnnotationCount > 0) return '有阻断批注';
  return '待审';
}

export function candidateStatusTone(c: Pick<CandidateReviewSummary, 'adopted' | 'needsRecheck' | 'blockingAnnotationCount' | 'latestDecision'>): Tone {
  if (c.adopted) return 'ok';
  if (c.needsRecheck) return 'warn';
  if (c.latestDecision !== null) return c.latestDecision.decision === 'approved' ? 'ok' : 'bad';
  if (c.blockingAnnotationCount > 0) return 'bad';
  return 'neutral';
}

/** Anchors an annotation to the exact candidate version + source frame it was written against. */
export function reviewAnnotationAnchor(a: Pick<ReviewAnnotation, 'scope' | 'candidateVersion' | 'sourceFrame' | 'cutRevisionNo' | 'sequenceFrame'>): string {
  if (a.scope === 'candidate') {
    return '候选 V' + (a.candidateVersion ?? '?') + ' · 源帧 ' + (a.sourceFrame ?? '?');
  }
  return '粗剪 R' + (a.cutRevisionNo ?? '?') + ' · 序列帧 ' + (a.sequenceFrame ?? '?');
}

export function notificationKindLabel(kind: NotificationRecord['kind']): string {
  if (kind === 'review.assigned') return '指派审核';
  if (kind === 'review.annotated') return '新批注';
  if (kind === 'review.decided') return '审核结论';
  return '版本变更';
}

export function notificationKindTone(kind: NotificationRecord['kind']): Tone {
  if (kind === 'review.assigned') return 'blue';
  if (kind === 'review.annotated') return 'warn';
  if (kind === 'review.decided') return 'ok';
  return 'bad';
}

/** One-line symbolic summary: reads only ids/numbers (never annotation text or a reason). */
export function notificationSummary(n: Pick<NotificationRecord, 'kind' | 'payload'>): string {
  const p = n.payload;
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

/** One shot plus its candidates and annotations, the unit the phone's single-shot screen shows. */
export interface ShotReviewView {
  shot: ShotReviewSummary;
  candidates: CandidateReviewSummary[];
  annotations: ReviewAnnotation[];
  decisions: ReviewDecision[];
}

/** Collects everything for one shot; candidates are ordered by version (the order reviewers compare). */
export function pickShotReview(state: ProjectReviewState, shotId: string): ShotReviewView | null {
  const shot = state.shots.find((s) => s.shotId === shotId);
  if (shot === undefined) return null;
  const candidates = state.candidates
    .filter((c) => c.shotId === shotId)
    .slice()
    .sort((a, b) => a.version - b.version);
  return {
    shot,
    candidates,
    annotations: state.annotations.filter((a) => a.shotId === shotId),
    decisions: state.decisions.filter((d) => d.shotId === shotId),
  };
}

/**
 * True when the candidate can be decided/annotated without hitting 409 REVIEW_VERSION_CHANGED:
 * the candidate must be the shot's current adopted version (or the shot has no adoption yet).
 */
export function candidateIsCurrentForShot(
  shot: Pick<ShotReviewSummary, 'adoptionId' | 'adoptedCandidateId'>,
  candidate: Pick<CandidateReviewSummary, 'candidateId' | 'adoptionId' | 'adopted'>,
): boolean {
  if (shot.adoptionId === null) return true;
  return shot.adoptedCandidateId === candidate.candidateId;
}

/** Preview route for one candidate (P4-03 read-only preview, never the original-file route). */
export function candidatePreviewPath(projectId: string, candidateId: string): string {
  return '/v1/projects/' + projectId + '/review/candidates/' + candidateId + '/preview';
}
