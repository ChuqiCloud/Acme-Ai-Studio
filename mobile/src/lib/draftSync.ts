import {
  type ReviewDraft, type SubmitOutcome,
  annotationDraftBody, decisionDraftBody, classifySubmitError, isTransientSubmitError,
  applySubmitOutcome, draftIsStale, latestVersionOfShot, adoptionIdOfShot,
} from './offlineDrafts';
import type { CreateReviewAnnotationResult, DecideReviewResult, ProjectReviewState } from './types';

/**
 * Sync driver for offline review drafts (P4-04).
 *
 * Order of operations on resume:
 *   1. fetch the fresh project review state once;
 *   2. for every pending draft: if the fresh latest candidate version or adoption pointer moved,
 *      mark the draft 'conflict' LOCALLY without posting anything (never silently submit an old
 *      draft against a newer version);
 *   3. otherwise submit with the draft's idempotency key and pinned versions. A 200 replayed=true
 *      counts as accepted. A 409 REVIEW_VERSION_CHANGED turns into 'conflict' with details.
 *      Transient failures (network/5xx/429) leave the draft 'pending' for the next resume.
 * Keep this file free of React Native imports so it runs under node --test.
 */

export interface DraftSyncApiPort {
  reviewState(projectId: string): Promise<ProjectReviewState>;
  annotate(projectId: string, input: {
    scope: 'candidate' | 'cut'; shotId?: string; candidateId?: string; sourceFrame?: number;
    cutRevisionId?: string; sequenceFrame?: number; body: string; blocking?: boolean;
    expectedAdoptionId?: string | null; expectedCandidateVersion?: number;
    expectedLatestCandidateVersion?: number; clientAnnotationId?: string;
  }): Promise<CreateReviewAnnotationResult>;
  decide(projectId: string, shotId: string, input: {
    candidateId: string; decision: 'approved' | 'rejected'; reason?: string;
    expectedAdoptionId?: string | null; expectedCandidateVersion?: number;
    expectedLatestCandidateVersion?: number; clientDecisionId?: string;
  }): Promise<DecideReviewResult>;
}

export interface DraftSyncSummary {
  accepted: number;
  replayed: number;
  conflicts: number;
  failed: number;
  pending: number;
  drafts: ReviewDraft[];
}

function asSubmitError(cause: unknown): { status?: number; code?: string; detailCode?: string | null; message?: string; details?: unknown } {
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

/** Marks locally-stale drafts as conflicts before any network write. */
export function preflightDraft(
  draft: ReviewDraft,
  freshLatestVersion: number,
  freshAdoptionId: string | null,
): ReviewDraft {
  if (!draftIsStale(draft, freshLatestVersion, freshAdoptionId)) return { ...draft, status: 'pending', conflict: null, lastError: null };
  return {
    ...draft,
    status: 'conflict',
    lastError: null,
    conflict: {
      code: 'REVIEW_VERSION_CHANGED',
      message: 'the shot changed since this draft was written',
      expectedLatestCandidateVersion: draft.latestCandidateVersion,
      currentLatestCandidateVersion: freshLatestVersion,
      expectedAdoptionId: draft.expectedAdoptionId,
      currentAdoptionId: freshAdoptionId,
    },
  };
}

export interface SyncOneResult {
  /** Draft after the attempt, or null when the server accepted it (queue removes it). */
  draft: ReviewDraft | null;
  outcome: SubmitOutcome | 'transient';
  replayed: boolean;
}

export async function submitDraft(api: DraftSyncApiPort, draft: ReviewDraft): Promise<SyncOneResult> {
  try {
    if (draft.kind === 'annotation') {
      const result = await api.annotate(draft.projectId, annotationDraftBody(draft));
      return { draft: null, outcome: { kind: 'accepted', replayed: result.replayed === true }, replayed: result.replayed === true };
    }
    const result = await api.decide(draft.projectId, draft.shotId, decisionDraftBody(draft));
    return { draft: null, outcome: { kind: 'accepted', replayed: result.replayed === true }, replayed: result.replayed === true };
  } catch (cause) {
    const shape = asSubmitError(cause);
    if (isTransientSubmitError(shape)) {
      return { draft: { ...draft, status: draft.status === 'conflict' ? 'conflict' : 'pending', lastError: '网络不可用，稍后会自动重试' }, outcome: 'transient', replayed: false };
    }
    const outcome = classifySubmitError(shape);
    const next = applySubmitOutcome(draft, outcome);
    return { draft: next, outcome, replayed: false };
  }
}

/**
 * Syncs every pending draft of a project (or all projects when projectId is omitted). Conflicted
 * and failed drafts are left untouched: a conflict waits for the reviewer to re-confirm it.
 */
export async function syncDrafts(
  drafts: ReviewDraft[],
  api: DraftSyncApiPort,
  options: { projectId?: string } = {},
): Promise<DraftSyncSummary> {
  let current = drafts.slice();
  const summary: DraftSyncSummary = { accepted: 0, replayed: 0, conflicts: 0, failed: 0, pending: 0, drafts: current };
  const projectIds = Array.from(new Set(current
    .filter((d) => d.status === 'pending' && (options.projectId === undefined || d.projectId === options.projectId))
    .map((d) => d.projectId)));
  for (const projectId of projectIds) {
    let fresh: ProjectReviewState;
    try {
      fresh = await api.reviewState(projectId);
    } catch (cause) {
      // Cannot verify freshness (offline / server down): leave every pending draft for later.
      continue;
    }
    const todo = current.filter((d) => d.projectId === projectId && d.status === 'pending');
    for (const draft of todo) {
      const latest = latestVersionOfShot(fresh, draft.shotId);
      const adoptionId = adoptionIdOfShot(fresh, draft.shotId);
      const checked = latest > 0 ? preflightDraft(draft, latest, adoptionId) : draft;
      if (checked.status === 'conflict') {
        current = current.map((d) => (d.kind === draft.kind && d.id === draft.id ? checked : d));
        summary.conflicts += 1;
        continue;
      }
      const result = await submitDraft(api, checked);
      if (result.draft === null) {
        current = current.filter((d) => !(d.kind === draft.kind && d.id === draft.id));
        if (result.replayed) summary.replayed += 1;
        else summary.accepted += 1;
        continue;
      }
      current = current.map((d) => (d.kind === draft.kind && d.id === draft.id ? result.draft as ReviewDraft : d));
      if (result.outcome === 'transient') summary.pending += 1;
      else if (result.draft.status === 'conflict') summary.conflicts += 1;
      else if (result.draft.status === 'failed') summary.failed += 1;
    }
  }
  summary.drafts = current;
  summary.conflicts = current.filter((d) => d.status === 'conflict').length;
  summary.failed = current.filter((d) => d.status === 'failed').length;
  summary.pending = current.filter((d) => d.status === 'pending').length;
  return summary;
}

