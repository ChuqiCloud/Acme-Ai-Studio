import type { ProShotState, ShotCandidate, ShotAdoption } from './types';

/**
 * P3-07 professional mode presentation rules. Kept free of React so the exact TypeScript that
 * ships is unit-tested: every status that a reviewer might confuse (preview vs in-cut vs adopted
 * vs pending review vs replaced vs failed) gets its own explicit text label, never colour alone.
 */

export type ChipTone = 'ok' | 'warn' | 'blue' | 'neutral' | 'bad';

export type ShotReview = 'review' | 'generating' | 'adopted' | 'empty';

export const SHOT_REVIEW_LABEL: Record<ShotReview, string> = {
  review: '待审',
  generating: '生成中',
  adopted: '已采纳',
  empty: '未生成',
};

export const SHOT_REVIEW_TONE: Record<ShotReview, ChipTone> = {
  review: 'warn',
  generating: 'blue',
  adopted: 'ok',
  empty: 'neutral',
};

/** The single most important state of a shot row: pending review wins over generating/adopted. */
export function shotReview(shot: Pick<ProShotState, 'current' | 'counts'>): ShotReview {
  if (shot.counts.unsaved > 0) return 'review';
  if (shot.counts.pending > 0) return 'generating';
  if (shot.current !== null) return 'adopted';
  return 'empty';
}

export function shotReviewLabel(shot: Pick<ProShotState, 'current' | 'counts'>): string {
  return SHOT_REVIEW_LABEL[shotReview(shot)];
}

const STATUS_RANK: Record<string, number> = { ready: 3, pending: 2, failed: 1 };

/** Highest version first; inside a generation the lowest candidate index first. */
export function sortCandidates(candidates: ShotCandidate[]): ShotCandidate[] {
  return [...candidates].sort((a, b) => {
    if (a.version !== b.version) return b.version - a.version;
    if (a.candidateIndex !== b.candidateIndex) return a.candidateIndex - b.candidateIndex;
    const rank = (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0);
    return rank;
  });
}

export function candidateOf(shot: Pick<ProShotState, 'candidates'>, candidateId: string | null): ShotCandidate | null {
  if (candidateId === null) return null;
  return shot.candidates.find((candidate) => candidate.id === candidateId) ?? null;
}

/** Version label: V{version} for a single candidate, V{version}-{index+1} for multi-variant generations. */
export function candidateVersionLabel(candidate: Pick<ShotCandidate, 'version' | 'candidateIndex' | 'variantCount'>): string {
  const base = 'V' + String(candidate.version);
  return candidate.variantCount > 1 ? base + '-' + String(candidate.candidateIndex + 1) : base;
}

/**
 * Candidate state label. "adopted" always says both adopted and in-cut; a candidate that is only
 * being previewed says it is not in the cut, so preview can never be misread as adoption.
 */
export function candidateStateLabel(candidate: Pick<ShotCandidate, 'status' | 'reviewState'>): string {
  if (candidate.reviewState === 'adopted') return '已采纳 · 入剪';
  if (candidate.reviewState === 'replaced') return '已替换 · 未入剪';
  if (candidate.status === 'failed' || candidate.reviewState === 'failed') return '生成失败';
  if (candidate.status === 'pending') return '生成中';
  return '待审 · 未采纳';
}

export function candidateStateTone(candidate: Pick<ShotCandidate, 'status' | 'reviewState'>): ChipTone {
  if (candidate.reviewState === 'adopted') return 'ok';
  if (candidate.reviewState === 'replaced') return 'neutral';
  if (candidate.status === 'failed' || candidate.reviewState === 'failed') return 'bad';
  if (candidate.status === 'pending') return 'blue';
  return 'warn';
}

/** Candidate chip text including the preview marker when this candidate is the selected preview. */
export function candidateChipLabel(candidate: Pick<ShotCandidate, 'status' | 'reviewState'>, isPreview: boolean): string {
  return candidateStateLabel(candidate) + (isPreview ? ' · 当前预览' : '');
}

/**
 * The candidate a shot's monitor previews by default: the currently adopted pointer when there
 * is one, otherwise the newest ready candidate, otherwise nothing (a pending generation has no
 * image to preview yet).
 */
export function defaultPreviewCandidateId(shot: Pick<ProShotState, 'current' | 'candidates'>): string | null {
  if (shot.current !== null && shot.candidates.some((c) => c.id === shot.current!.candidateId)) return shot.current.candidateId;
  const ready = sortCandidates(shot.candidates).filter((c) => c.status === 'ready');
  return ready[0]?.id ?? null;
}

export function resolvePreviewId(shot: Pick<ProShotState, 'current' | 'candidates'>, previewId: string | null): string | null {
  if (previewId !== null && shot.candidates.some((c) => c.id === previewId)) return previewId;
  return defaultPreviewCandidateId(shot);
}

export function previewTitle(candidate: ShotCandidate | null): string {
  if (candidate === null) return '预览：尚未选择候选';
  const inCut = candidate.reviewState === 'adopted' ? '（当前入剪）' : ' · 未入剪';
  return '预览 ' + candidateVersionLabel(candidate) + inCut;
}

export function adoptedTitle(shot: Pick<ProShotState, 'current' | 'candidates'>): string {
  if (shot.current === null) return '入剪：尚未采纳候选';
  const candidate = candidateOf(shot, shot.current.candidateId);
  return '入剪 ' + (candidate === null ? '（候选缺失）' : candidateVersionLabel(candidate)) + ' · 已采纳';
}

export function inCutLabel(shot: Pick<ProShotState, 'current' | 'candidates'>): string | null {
  if (shot.current === null) return null;
  const candidate = candidateOf(shot, shot.current.candidateId);
  return candidate === null ? '入剪版本' : '入剪 ' + candidateVersionLabel(candidate);
}

/** Why a candidate cannot be adopted right now; null means the adopt button is enabled. */
export function adoptBlockReason(candidate: ShotCandidate | null): string | null {
  if (candidate === null) return '先选择一个已生成的候选';
  if (candidate.reviewState === 'adopted') return '已是当前入剪版本';
  if (candidate.status === 'pending') return '候选尚未生成完成';
  if (candidate.status === 'failed' || candidate.reviewState === 'failed') return '候选生成失败，不能采纳';
  return null;
}

export interface AdoptionHistoryRow {
  id: string;
  sequence: number;
  versionLabel: string;
  isCurrent: boolean;
  time: string;
  note: string;
}

/** Newest pointer first, each marked as current or replaced; history rows are never dropped. */
export function adoptionHistoryRows(shot: Pick<ProShotState, 'history' | 'current' | 'candidates'>): AdoptionHistoryRow[] {
  return [...shot.history].reverse().map((entry: ShotAdoption) => {
    const candidate = candidateOf(shot, entry.candidateId);
    return {
      id: entry.id,
      sequence: entry.sequence,
      versionLabel: candidate === null ? '候选缺失' : candidateVersionLabel(candidate),
      isCurrent: shot.current !== null && shot.current.id === entry.id,
      time: entry.createdAt,
      note: entry.note,
    };
  });
}

export type ProFilter = 'review' | 'all';

/** "待审及当前" keeps shots needing a decision, shots still generating, or shots with a current cut. */
export function filterProShots(shots: ProShotState[], filter: ProFilter): ProShotState[] {
  if (filter === 'all') return shots;
  return shots.filter((shot) => shot.counts.unsaved > 0 || shot.counts.pending > 0 || shot.current !== null);
}

export interface ProSummary {
  shots: number;
  adopted: number;
  review: number;
  generating: number;
  empty: number;
  unsaved: number;
  pendingCandidates: number;
}

export function proSummary(shots: ProShotState[]): ProSummary {
  const summary: ProSummary = { shots: shots.length, adopted: 0, review: 0, generating: 0, empty: 0, unsaved: 0, pendingCandidates: 0 };
  for (const shot of shots) {
    const state = shotReview(shot);
    if (state === 'adopted') summary.adopted += 1;
    else if (state === 'review') summary.review += 1;
    else if (state === 'generating') summary.generating += 1;
    else summary.empty += 1;
    summary.unsaved += shot.counts.unsaved;
    summary.pendingCandidates += shot.counts.pending;
  }
  return summary;
}

export function hasPendingGenerations(shots: ProShotState[]): boolean {
  return shots.some((shot) => shot.counts.pending > 0);
}

/** Seconds shown with one decimal; frames stay the stored truth at 24 fps. */
export function framesToSeconds(frames: number, fps = 24): string {
  return (frames / fps).toFixed(1) + ' 秒';
}
