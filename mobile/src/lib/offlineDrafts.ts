/**
 * Offline review drafts for the phone (P4-04).
 *
 * A reviewer composes an annotation or a decision while offline (or with a flaky connection).
 * The draft is persisted on the device with its own idempotency key (clientAnnotationId /
 * clientDecisionId) and the candidate / latest version it was pinned to when written. When the
 * connection returns the queue submits each draft with its key and pinned versions:
 *   - exact retry (network blip after the server already wrote): server replays 200 replayed=true;
 *   - version conflict (409 REVIEW_VERSION_CHANGED): the draft is NOT silently re-anchored or
 *     resubmitted; it is marked 'conflict' and the reviewer must explicitly re-confirm against
 *     the fresh state, which re-pins expectedLatestCandidateVersion / expectedAdoptionId;
 *   - idempotency key reuse (409 REVIEW_IDEMPOTENCY_KEY_REUSED): marked 'failed', never retried.
 * Keep this module free of React Native imports so it runs under node --test.
 */

export type DraftStatus = 'pending' | 'conflict' | 'failed';

export interface DraftConflict {
  code: string;
  message: string;
  expectedCandidateVersion?: number;
  currentCandidateVersion?: number;
  expectedLatestCandidateVersion?: number;
  currentLatestCandidateVersion?: number;
  expectedAdoptionId?: string | null;
  currentAdoptionId?: string | null;
}

export interface AnnotationDraft {
  kind: 'annotation';
  /** Idempotency key sent as clientAnnotationId; generated once when the draft is created. */
  id: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  latestCandidateVersion: number;
  sourceFrame: number;
  body: string;
  blocking: boolean;
  expectedAdoptionId: string | null;
  createdAt: string;
  status: DraftStatus;
  conflict: DraftConflict | null;
  lastError: string | null;
}

export interface DecisionDraft {
  kind: 'decision';
  /** Idempotency key sent as clientDecisionId; generated once when the draft is created. */
  id: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  latestCandidateVersion: number;
  decision: 'approved' | 'rejected';
  reason: string;
  expectedAdoptionId: string | null;
  createdAt: string;
  status: DraftStatus;
  conflict: DraftConflict | null;
  lastError: string | null;
}

export type ReviewDraft = AnnotationDraft | DecisionDraft;

export const DRAFT_STORE_VERSION = 1;

/**
 * Generates an idempotency key without depending on crypto.randomUUID (not guaranteed on older
 * Hermes builds). Time + two random chunks + a counter is unique per device and per draft.
 */
let keyCounter = 0;
export function createDraftKey(nowMs: number = Date.now(), random: () => number = Math.random): string {
  keyCounter = (keyCounter + 1) % 1_000_000;
  const t = nowMs.toString(36);
  const a = Math.floor(random() * 0xffffffff).toString(36).padStart(7, '0');
  const b = Math.floor(random() * 0xffffffff).toString(36).padStart(7, '0');
  const c = keyCounter.toString(36).padStart(4, '0');
  return 'dr-' + t + '-' + a + '-' + b + '-' + c;
}

export function makeAnnotationDraft(input: {
  id?: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  latestCandidateVersion: number;
  sourceFrame: number;
  body: string;
  blocking: boolean;
  expectedAdoptionId: string | null;
  nowMs?: number;
  random?: () => number;
}): AnnotationDraft {
  const nowMs = input.nowMs ?? Date.now();
  return {
    kind: 'annotation',
    id: input.id ?? createDraftKey(nowMs, input.random ?? Math.random),
    projectId: input.projectId,
    shotId: input.shotId,
    candidateId: input.candidateId,
    candidateVersion: input.candidateVersion,
    latestCandidateVersion: input.latestCandidateVersion,
    sourceFrame: input.sourceFrame,
    body: input.body.trim(),
    blocking: input.blocking,
    expectedAdoptionId: input.expectedAdoptionId,
    createdAt: new Date(nowMs).toISOString(),
    status: 'pending',
    conflict: null,
    lastError: null,
  };
}

export function makeDecisionDraft(input: {
  id?: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  latestCandidateVersion: number;
  decision: 'approved' | 'rejected';
  reason: string;
  expectedAdoptionId: string | null;
  nowMs?: number;
  random?: () => number;
}): DecisionDraft {
  const nowMs = input.nowMs ?? Date.now();
  return {
    kind: 'decision',
    id: input.id ?? createDraftKey(nowMs, input.random ?? Math.random),
    projectId: input.projectId,
    shotId: input.shotId,
    candidateId: input.candidateId,
    candidateVersion: input.candidateVersion,
    latestCandidateVersion: input.latestCandidateVersion,
    decision: input.decision,
    reason: input.reason.trim(),
    expectedAdoptionId: input.expectedAdoptionId,
    createdAt: new Date(nowMs).toISOString(),
    status: 'pending',
    conflict: null,
    lastError: null,
  };
}

/** Request body for POST …/review/annotations, carrying the key and both version guards. */
export function annotationDraftBody(d: AnnotationDraft): {
  scope: 'candidate';
  shotId: string;
  candidateId: string;
  sourceFrame: number;
  body: string;
  blocking: boolean;
  expectedAdoptionId: string | null;
  expectedCandidateVersion: number;
  expectedLatestCandidateVersion: number;
  clientAnnotationId: string;
} {
  return {
    scope: 'candidate',
    shotId: d.shotId,
    candidateId: d.candidateId,
    sourceFrame: d.sourceFrame,
    body: d.body,
    blocking: d.blocking,
    expectedAdoptionId: d.expectedAdoptionId,
    expectedCandidateVersion: d.candidateVersion,
    expectedLatestCandidateVersion: d.latestCandidateVersion,
    clientAnnotationId: d.id,
  };
}

/** Request body for POST …/shots/:shotId/review-decisions. */
export function decisionDraftBody(d: DecisionDraft): {
  candidateId: string;
  decision: 'approved' | 'rejected';
  reason: string;
  expectedAdoptionId: string | null;
  expectedCandidateVersion: number;
  expectedLatestCandidateVersion: number;
  clientDecisionId: string;
} {
  return {
    candidateId: d.candidateId,
    decision: d.decision,
    reason: d.reason,
    expectedAdoptionId: d.expectedAdoptionId,
    expectedCandidateVersion: d.candidateVersion,
    expectedLatestCandidateVersion: d.latestCandidateVersion,
    clientDecisionId: d.id,
  };
}

/** Outcome of submitting one draft, derived from the server envelope (never from a message). */
export type SubmitOutcome =
  | { kind: 'accepted'; replayed: boolean }
  | { kind: 'version-changed'; conflict: DraftConflict }
  | { kind: 'key-reused'; message: string }
  | { kind: 'not-permitted'; code: string; message: string }
  | { kind: 'invalid'; code: string; message: string }
  | { kind: 'unauthorized' };

export interface SubmitErrorShape {
  status?: number;
  code?: string;
  detailCode?: string | null;
  message?: string;
  details?: unknown;
}

function detailsObject(details: unknown): Record<string, unknown> {
  return typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : {};
}

function numberField(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function stringOrNullField(obj: Record<string, unknown>, key: string): string | null | undefined {
  if (!(key in obj)) return undefined;
  const v = obj[key];
  if (v === null) return null;
  return typeof v === 'string' ? v : undefined;
}

/**
 * Classifies a failed submission. Transient failures (network, 429, 5xx) are NOT returned here by
 * callers: they keep the draft 'pending' so a later sync retries with the same key. This function
 * only maps definitive answers.
 */
export function classifySubmitError(error: SubmitErrorShape): SubmitOutcome {
  if (error.status === 401 || error.code === 'UNAUTHORIZED') return { kind: 'unauthorized' };
  const details = detailsObject(error.details);
  const detailCode = typeof error.detailCode === 'string' && error.detailCode.length > 0
    ? error.detailCode
    : (typeof details.code === 'string' ? details.code : null);
  const message = typeof error.message === 'string' ? error.message : '';
  if (detailCode === 'REVIEW_VERSION_CHANGED') {
    const conflict: DraftConflict = {
      code: detailCode,
      message,
    };
    const ecv = numberField(details, 'expectedCandidateVersion');
    const ccv = numberField(details, 'currentCandidateVersion');
    const elv = numberField(details, 'expectedLatestCandidateVersion');
    const clv = numberField(details, 'currentLatestCandidateVersion');
    const eao = stringOrNullField(details, 'expectedAdoptionId');
    const cao = stringOrNullField(details, 'currentAdoptionId');
    if (ecv !== undefined) conflict.expectedCandidateVersion = ecv;
    if (ccv !== undefined) conflict.currentCandidateVersion = ccv;
    if (elv !== undefined) conflict.expectedLatestCandidateVersion = elv;
    if (clv !== undefined) conflict.currentLatestCandidateVersion = clv;
    if (eao !== undefined) conflict.expectedAdoptionId = eao;
    if (cao !== undefined) conflict.currentAdoptionId = cao;
    return { kind: 'version-changed', conflict };
  }
  if (detailCode === 'REVIEW_IDEMPOTENCY_KEY_REUSED') return { kind: 'key-reused', message };
  if (error.status === 404 || error.code === 'NOT_FOUND') return { kind: 'not-permitted', code: 'NOT_FOUND', message };
  if (error.status === 403 || error.code === 'FORBIDDEN') return { kind: 'not-permitted', code: error.code ?? 'FORBIDDEN', message };
  if (detailCode === 'CANDIDATE_NOT_READY' || detailCode === 'CANDIDATE_NOT_IN_SHOT' || detailCode === 'SHOT_NOT_FOUND') {
    return { kind: 'not-permitted', code: detailCode, message };
  }
  if (error.status === 400 || error.code === 'VALIDATION_FAILED') return { kind: 'invalid', code: detailCode ?? 'VALIDATION_FAILED', message };
  return { kind: 'invalid', code: error.code ?? 'UNKNOWN', message };
}

/** True for transport/server failures where the same keyed request should be retried later. */
export function isTransientSubmitError(error: SubmitErrorShape): boolean {
  if (error.status === 401 || error.code === 'UNAUTHORIZED') return false;
  const status = error.status;
  if (status === undefined || status === 0) return true;
  if (status === 429 || status >= 500) return true;
  return status === 408;
}

/**
 * Applies a definitive outcome to a draft. Returns the next draft, or null when the draft is
 * finished (accepted) and should be removed from the queue. A version conflict keeps the draft
 * and its idempotency key so the reviewer can re-confirm it against the fresh state without
 * losing the text; it is never resubmitted automatically.
 */
export function applySubmitOutcome(draft: ReviewDraft, outcome: SubmitOutcome): ReviewDraft | null {
  if (outcome.kind === 'accepted') return null;
  if (outcome.kind === 'version-changed') {
    return { ...draft, status: 'conflict', conflict: outcome.conflict, lastError: null };
  }
  if (outcome.kind === 'key-reused') {
    return { ...draft, status: 'failed', conflict: null, lastError: '这个草稿的幂等键已被用于另一条内容，无法自动重试' };
  }
  if (outcome.kind === 'unauthorized') {
    return { ...draft, status: 'failed', conflict: null, lastError: '登录已失效，重新登录后再同步' };
  }
  if (outcome.kind === 'not-permitted') {
    return { ...draft, status: 'failed', conflict: null, lastError: '没有权限提交这条草稿，或镜头已不存在' };
  }
  return { ...draft, status: 'failed', conflict: null, lastError: outcome.message.length > 0 ? outcome.message : '草稿内容无效' };
}

/**
 * Re-pins a conflicted draft to the fresh state after the reviewer explicitly re-confirms.
 * Keeps the same idempotency key (the server never accepted the earlier attempt) and the
 * original text; only the version guards and expected adoption pointer move forward.
 */
export function repinDraft(draft: ReviewDraft, fresh: { latestCandidateVersion: number; adoptionId: string | null }): ReviewDraft {
  return {
    ...draft,
    latestCandidateVersion: fresh.latestCandidateVersion,
    expectedAdoptionId: fresh.adoptionId,
    status: 'pending',
    conflict: null,
    lastError: null,
  };
}

/** Human-readable reason for a conflict banner; falls back to a generic line. */
export function conflictSummary(conflict: DraftConflict | null): string {
  if (conflict === null) return '镜头版本已更新';
  const parts: string[] = [];
  if (conflict.expectedLatestCandidateVersion !== undefined || conflict.currentLatestCandidateVersion !== undefined) {
    const from = conflict.expectedLatestCandidateVersion ?? conflict.expectedCandidateVersion;
    const to = conflict.currentLatestCandidateVersion ?? conflict.currentCandidateVersion;
    parts.push('草稿写于 ' + (from !== undefined ? 'V' + from : '上一版本') + '，最新已是 ' + (to !== undefined ? 'V' + to : '新版本'));
  }
  if (conflict.expectedAdoptionId !== undefined || conflict.currentAdoptionId !== undefined) {
    parts.push('镜头的采纳指针也变了');
  }
  return parts.length === 0 ? '镜头版本已更新' : parts.join('；');
}

/** Serialises the draft queue for on-device storage (only drafts, never tokens). */
export function encodeDrafts(drafts: ReviewDraft[]): string {
  return JSON.stringify({ version: DRAFT_STORE_VERSION, drafts });
}

function isDraftStatus(v: unknown): v is DraftStatus {
  return v === 'pending' || v === 'conflict' || v === 'failed';
}

function decodeConflict(v: unknown): DraftConflict | null {
  if (typeof v !== 'object' || v === null) return null;
  const p = v as Record<string, unknown>;
  if (typeof p.code !== 'string') return null;
  const conflict: DraftConflict = { code: p.code, message: typeof p.message === 'string' ? p.message : '' };
  for (const key of ['expectedCandidateVersion', 'currentCandidateVersion', 'expectedLatestCandidateVersion', 'currentLatestCandidateVersion'] as const) {
    if (typeof p[key] === 'number') conflict[key] = p[key] as number;
  }
  for (const key of ['expectedAdoptionId', 'currentAdoptionId'] as const) {
    if (p[key] === null || typeof p[key] === 'string') conflict[key] = p[key] as string | null;
  }
  return conflict;
}

function decodeCommon(p: Record<string, unknown>): boolean {
  return typeof p.id === 'string' && p.id.length > 0
    && typeof p.projectId === 'string' && p.projectId.length > 0
    && typeof p.shotId === 'string' && p.shotId.length > 0
    && typeof p.candidateId === 'string' && p.candidateId.length > 0
    && typeof p.candidateVersion === 'number' && Number.isSafeInteger(p.candidateVersion) && p.candidateVersion >= 1
    && typeof p.latestCandidateVersion === 'number' && Number.isSafeInteger(p.latestCandidateVersion) && p.latestCandidateVersion >= 1
    && (p.expectedAdoptionId === null || typeof p.expectedAdoptionId === 'string')
    && typeof p.createdAt === 'string'
    && isDraftStatus(p.status);
}

/**
 * Parses a stored queue, dropping corrupt entries instead of failing the whole restore. A
 * restored draft is never resumed as 'pending' silently when it was 'conflict': conflicts keep
 * needing an explicit re-confirm; pending drafts stay pending.
 */
export function decodeDrafts(raw: string | null): ReviewDraft[] {
  if (raw === null || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const body = parsed as { version?: unknown; drafts?: unknown };
  if (body.version !== DRAFT_STORE_VERSION || !Array.isArray(body.drafts)) return [];
  const out: ReviewDraft[] = [];
  for (const item of body.drafts) {
    if (typeof item !== 'object' || item === null) continue;
    const p = item as Record<string, unknown>;
    if (!decodeCommon(p)) continue;
    const conflict = decodeConflict(p.conflict);
    const lastError = typeof p.lastError === 'string' ? p.lastError : null;
    if (p.kind === 'annotation') {
      if (typeof p.sourceFrame !== 'number' || !Number.isSafeInteger(p.sourceFrame) || p.sourceFrame < 0) continue;
      if (typeof p.body !== 'string' || p.body.trim().length === 0) continue;
      if (typeof p.blocking !== 'boolean') continue;
      out.push({
        kind: 'annotation', id: p.id as string, projectId: p.projectId as string, shotId: p.shotId as string,
        candidateId: p.candidateId as string, candidateVersion: p.candidateVersion as number,
        latestCandidateVersion: p.latestCandidateVersion as number, sourceFrame: p.sourceFrame,
        body: p.body, blocking: p.blocking, expectedAdoptionId: p.expectedAdoptionId as string | null,
        createdAt: p.createdAt as string, status: p.status as DraftStatus, conflict, lastError,
      });
    } else if (p.kind === 'decision') {
      if (p.decision !== 'approved' && p.decision !== 'rejected') continue;
      if (typeof p.reason !== 'string') continue;
      out.push({
        kind: 'decision', id: p.id as string, projectId: p.projectId as string, shotId: p.shotId as string,
        candidateId: p.candidateId as string, candidateVersion: p.candidateVersion as number,
        latestCandidateVersion: p.latestCandidateVersion as number, decision: p.decision,
        reason: p.reason, expectedAdoptionId: p.expectedAdoptionId as string | null,
        createdAt: p.createdAt as string, status: p.status as DraftStatus, conflict, lastError,
      });
    }
  }
  return out;
}

/** Drafts belonging to one shot, newest first (the order the review screen lists them). */
export function draftsForShot(drafts: ReviewDraft[], projectId: string, shotId: string): ReviewDraft[] {
  return drafts
    .filter((d) => d.projectId === projectId && d.shotId === shotId)
    .slice()
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** Inserts or replaces a draft by (kind, id); queue order is creation order. */
export function upsertDraft(drafts: ReviewDraft[], draft: ReviewDraft): ReviewDraft[] {
  const idx = drafts.findIndex((d) => d.kind === draft.kind && d.id === draft.id);
  if (idx < 0) return [...drafts, draft];
  const copy = drafts.slice();
  copy[idx] = draft;
  return copy;
}

export function removeDraft(drafts: ReviewDraft[], kind: ReviewDraft['kind'], id: string): ReviewDraft[] {
  return drafts.filter((d) => !(d.kind === kind && d.id === id));
}

/** Drafts that can be submitted automatically (pending and not failed/conflicted). */
export function pendingDrafts(drafts: ReviewDraft[]): ReviewDraft[] {
  return drafts.filter((d) => d.status === 'pending');
}

/**
 * Latest candidate version of a shot from a fresh review state: the highest candidate version
 * recorded for that shot (0 when the shot has no candidates yet).
 */
export function latestVersionOfShot(state: { candidates: Array<{ shotId: string; version: number }> }, shotId: string): number {
  let max = 0;
  for (const c of state.candidates) {
    if (c.shotId === shotId && c.version > max) max = c.version;
  }
  return max;
}

export function adoptionIdOfShot(state: { shots: Array<{ shotId: string; adoptionId: string | null }> }, shotId: string): string | null {
  const shot = state.shots.find((s) => s.shotId === shotId);
  return shot === undefined ? null : shot.adoptionId;
}

/** True when the draft's recorded latest version is behind the fresh state (pre-flight check). */
export function draftIsStale(draft: ReviewDraft, freshLatestVersion: number, freshAdoptionId: string | null): boolean {
  if (draft.latestCandidateVersion !== freshLatestVersion) return true;
  return draft.expectedAdoptionId !== freshAdoptionId;
}
