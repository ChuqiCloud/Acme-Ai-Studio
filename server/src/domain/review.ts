import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission, type ProjectRole } from './projects.js';
import { getCutRevision } from './cut-timeline.js';
import { insertNotification, insertNotifications, notifyReviewAssignmentVersionChange, type NotificationKind } from './notifications.js';

/**
 * P3-10 review: reviewer assignment, annotations anchored to the exact version they were written
 * against, and append-only sign-off decisions with explicit stale-version conflicts.
 *
 * - A review assignment pins one ready candidate (with its version number) of one shot to one
 *   project member. Only the latest assignment of a shot is the current reviewer; older rows
 *   stay as history.
 * - A candidate annotation records the candidate id AND its version number AND the adoption id
 *   that was current when it was written. A cut annotation records the cut revision id, its
 *   number and a sequence frame. Nothing can anonymise an annotation onto a later version.
 * - A decision (approved / rejected) records the candidate, its version and the adoption pointer
 *   it was judged against. When the pointer moves, committing the old decision is refused with
 *   409 + REVIEW_VERSION_CHANGED so the reviewer re-compares; nothing is overwritten silently.
 *   The same stale check can be requested on annotation creation via expectedAdoptionId.
 * - A reviewer project role can annotate and decide but cannot adopt or render; editors and
 *   owners review too. Every reviewer-side write requires the 'review_write' permission.
 * - Notifications stay symbolic (ids, versions, frames), never annotation or reason text.
 */

export const REVIEW_ANNOTATION_SCOPES = ['candidate', 'cut'] as const;
export type ReviewAnnotationScope = (typeof REVIEW_ANNOTATION_SCOPES)[number];
export const REVIEW_DECISIONS = ['approved', 'rejected'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

const MAX_BODY = 2000;
const MAX_REASON = 1000;
const MAX_NOTE = 500;

export interface ReviewAssignmentRecord {
  id: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  assigneeUserId: string;
  assigneeUsername: string;
  assigneeDisplayName: string;
  assignedBy: string | null;
  note: string;
  sequence: number;
  createdAt: string;
}

export interface ReviewAnnotationRecord {
  id: string;
  projectId: string;
  ord: number;
  scope: ReviewAnnotationScope;
  shotId: string | null;
  candidateId: string | null;
  candidateVersion: number | null;
  sourceFrame: number | null;
  cutRevisionId: string | null;
  cutRevisionNo: number | null;
  sequenceFrame: number | null;
  body: string;
  blocking: boolean;
  authorUserId: string | null;
  authorUsername: string | null;
  authorDisplayName: string | null;
  createdAt: string;
  /** Client-generated idempotency key of an offline draft; null for web/API calls without one. */
  clientAnnotationId: string | null;
  /** True when the current adoption pointer of the annotated shot no longer matches the anchor. */
  stale: boolean;
  /** Current photometric version of the annotated candidate, or null for cut annotations. */
  currentCandidateVersion: number | null;
  /** Whether the annotated candidate is still the adopted one of its shot. */
  candidateAdopted: boolean;
}

export interface ReviewDecisionRecord {
  id: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  decision: ReviewDecision;
  reason: string;
  adoptionId: string | null;
  sequence: number;
  decidedBy: string | null;
  decidedByUsername: string | null;
  decidedByDisplayName: string | null;
  createdAt: string;
  /** Client-generated idempotency key of an offline draft; null for web/API calls without one. */
  clientDecisionId: string | null;
  /** True when the shot's adoption pointer moved after this decision was recorded. */
  stale: boolean;
}

export interface ShotReviewSummary {
  shotId: string;
  shotNo: number;
  title: string;
  assignment: ReviewAssignmentRecord | null;
  assignments: ReviewAssignmentRecord[];
  latestDecision: ReviewDecisionRecord | null;
  decisions: ReviewDecisionRecord[];
  annotationCount: number;
  blockingAnnotationCount: number;
  adoptionId: string | null;
  adoptedCandidateId: string | null;
  adoptedCandidateVersion: number | null;
  /** True when the latest decision was judged against an earlier candidate or pointer. */
  needsRecheck: boolean;
}

export interface CandidateReviewSummary {
  candidateId: string;
  shotId: string;
  version: number;
  adoptionId: string | null;
  adopted: boolean;
  assignment: ReviewAssignmentRecord | null;
  latestDecision: ReviewDecisionRecord | null;
  annotationCount: number;
  blockingAnnotationCount: number;
  needsRecheck: boolean;
}

export interface ProjectReviewState {
  projectId: string;
  shots: ShotReviewSummary[];
  candidates: CandidateReviewSummary[];
  annotations: ReviewAnnotationRecord[];
  decisions: ReviewDecisionRecord[];
  counts: { assignments: number; annotations: number; blockingAnnotations: number; decisions: number; needsRecheck: number };
}

interface AssignmentRow {
  id: string; project_id: string; shot_id: string; candidate_id: string; candidate_version: number | string;
  assignee_user_id: string; assigned_by: string | null; note: string; sequence: number | string; created_at: string | Date;
  assignee_username?: string | null; assignee_display_name?: string | null;
}

interface AnnotationRow {
  id: string; project_id: string; ord: number | string; scope: string;
  shot_id: string | null; candidate_id: string | null; candidate_version: number | string | null; source_frame: number | string | null;
  cut_revision_id: string | null; cut_revision_no: number | string | null; sequence_frame: number | string | null;
  body: string; blocking: number | boolean; author_user_id: string | null; created_at: string | Date;
  client_annotation_id?: string | null;
  author_username?: string | null; author_display_name?: string | null;
}

interface DecisionRow {
  id: string; project_id: string; shot_id: string; candidate_id: string; candidate_version: number | string;
  decision: string; reason: string; adoption_id: string | null; sequence: number | string;
  decided_by: string | null; created_at: string | Date;
  client_decision_id?: string | null;
  decided_username?: string | null; decided_display_name?: string | null;
}

interface ShotInfo { id: string; shotNo: number; title: string; durationFrames: number }
interface AdoptionInfo { id: string; candidateId: string; sequence: number }
interface CandidateInfo { id: string; generationId: string; status: string; version: number; shotId: string }

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return toNumber(value);
}

function mapAssignment(row: AssignmentRow): ReviewAssignmentRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    shotId: row.shot_id,
    candidateId: row.candidate_id,
    candidateVersion: toNumber(row.candidate_version),
    assigneeUserId: row.assignee_user_id,
    assigneeUsername: row.assignee_username ?? '',
    assigneeDisplayName: row.assignee_display_name ?? '',
    assignedBy: row.assigned_by,
    note: row.note,
    sequence: toNumber(row.sequence),
    createdAt: iso(row.created_at),
  };
}

function mapDecision(row: DecisionRow): ReviewDecisionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    shotId: row.shot_id,
    candidateId: row.candidate_id,
    candidateVersion: toNumber(row.candidate_version),
    decision: row.decision === 'approved' ? 'approved' : 'rejected',
    reason: row.reason,
    adoptionId: row.adoption_id,
    sequence: toNumber(row.sequence),
    decidedBy: row.decided_by,
    decidedByUsername: row.decided_username ?? '',
    decidedByDisplayName: row.decided_display_name ?? '',
    createdAt: iso(row.created_at),
    clientDecisionId: row.client_decision_id ?? null,
    stale: false,
  };
}

async function requireShot(tx: DbExecutor, projectId: string, shotId: string): Promise<ShotInfo> {
  const rows = await tx.query<{ id: string; shot_no: number | string; title: string; duration_frames: number | string }>(
    'SELECT id, shot_no, title, duration_frames FROM shot WHERE id = ? AND project_id = ?',
    [shotId, projectId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new DomainError('NOT_FOUND', 'shot not found in this project', { code: 'SHOT_NOT_FOUND', shotId });
  return { id: row.id, shotNo: toNumber(row.shot_no), title: row.title, durationFrames: toNumber(row.duration_frames) };
}

/** The candidate plus its 1-based version number across the shot's linked generations. */
async function readCandidate(tx: DbExecutor, projectId: string, shotId: string, candidateId: string): Promise<CandidateInfo> {
  const rows = await tx.query<{ id: string; generation_id: string; status: string; sequence: number | string }>(
    'SELECT ic.id, ic.generation_id, ic.status, sg.sequence FROM image_candidate ic ' +
      'JOIN shot_generation sg ON sg.generation_id = ic.generation_id ' +
      'WHERE ic.id = ? AND ic.project_id = ? AND sg.shot_id = ? AND sg.project_id = ?',
    [candidateId, projectId, shotId, projectId],
  );
  const row = rows.rows[0];
  if (row === undefined) {
    throw new DomainError('VALIDATION_FAILED', 'candidate does not belong to a generation of this shot', {
      code: 'CANDIDATE_NOT_IN_SHOT', candidateId, shotId,
    });
  }
  const links = await tx.query<{ sequence: number | string }>(
    'SELECT sequence FROM shot_generation WHERE shot_id = ? AND project_id = ? ORDER BY sequence ASC',
    [shotId, projectId],
  );
  const target = toNumber(row.sequence);
  const version = Math.max(1, links.rows.filter((l) => toNumber(l.sequence) <= target).length);
  return { id: row.id, generationId: row.generation_id, status: row.status, version, shotId };
}

async function currentAdoption(tx: DbExecutor, projectId: string, shotId: string): Promise<AdoptionInfo | null> {
  const rows = await tx.query<{ id: string; candidate_id: string; sequence: number | string }>(
    'SELECT id, candidate_id, sequence FROM shot_adoption WHERE shot_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1',
    [shotId, projectId],
  );
  const row = rows.rows[0];
  if (row === undefined) return null;
  return { id: row.id, candidateId: row.candidate_id, sequence: toNumber(row.sequence) };
}

/**
 * Version lookup for a set of shots: candidate id -> version number, based on the order of the
 * shot's generation links (oldest first, V1..Vn).
 */
async function candidateVersions(tx: DbExecutor, projectId: string, shotIds: string[]): Promise<Map<string, { version: number; shotId: string }>> {
  const out = new Map<string, { version: number; shotId: string }>();
  for (const shotId of shotIds) {
    const links = await tx.query<{ generation_id: string }>(
      'SELECT generation_id FROM shot_generation WHERE shot_id = ? AND project_id = ? ORDER BY sequence ASC',
      [shotId, projectId],
    );
    for (let i = 0; i < links.rows.length; i += 1) {
      const candidates = await tx.query<{ id: string }>('SELECT id FROM image_candidate WHERE generation_id = ? AND project_id = ?', [links.rows[i]!.generation_id, projectId]);
      for (const c of candidates.rows) out.set(c.id, { version: i + 1, shotId });
    }
  }
  return out;
}

function normalizeBody(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string', { code: 'REVIEW_INVALID', field });
  const body = value.trim();
  if (body.length === 0 || body.length > MAX_BODY || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(body)) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be 1..' + MAX_BODY + ' characters of text', { code: 'REVIEW_INVALID', field });
  }
  return body;
}

function normalizeOptionalText(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string', { code: 'REVIEW_INVALID', field });
  const text = value.trim();
  if (text.length > max) throw new DomainError('VALIDATION_FAILED', field + ' must be at most ' + max + ' characters', { code: 'REVIEW_INVALID', field });
  return text;
}

function requireInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be an integer between ' + min + ' and ' + max, { code: 'REVIEW_INVALID', field });
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new DomainError('VALIDATION_FAILED', field + ' must be a boolean', { code: 'REVIEW_INVALID', field });
  return value;
}

const MAX_CLIENT_KEY = 200;

/** P4-04: caller-generated idempotency key from an offline draft; null when absent. */
function normalizeClientKey(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new DomainError('VALIDATION_FAILED', field + ' must be a string', { code: 'REVIEW_INVALID', field });
  }
  const key = value.trim();
  if (key.length === 0 || key.length > MAX_CLIENT_KEY) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be 1..' + MAX_CLIENT_KEY + ' characters', { code: 'REVIEW_INVALID', field });
  }
  return key;
}

/** P4-04: optional positive integer a candidate/latest version must match. */
function optionalPositiveInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be a positive integer', { code: 'REVIEW_INVALID', field });
  }
  return value;
}

/** Number of generation links of a shot, i.e. its newest candidate version (0 when none). */
async function latestCandidateVersion(tx: DbExecutor, projectId: string, shotId: string): Promise<number> {
  const row = await tx.query<{ n: number | string | null }>(
    'SELECT COUNT(*) AS n FROM shot_generation WHERE shot_id = ? AND project_id = ?',
    [shotId, projectId],
  );
  return toNumber(row.rows[0]?.n ?? 0);
}

/**
 * Assigns a reviewer to the exact ready candidate of a shot. The assignee must be a member of
 * the project (any role); the actor needs review_write. Returns the appended assignment row and
 * notifies the assignee unless they assigned themselves.
 */
export async function assignReviewer(
  db: Database,
  actor: Actor,
  projectId: string,
  shotId: string,
  input: { candidateId?: unknown; assigneeUserId?: unknown; note?: unknown; now?: Date },
): Promise<{ assignment: ReviewAssignmentRecord; assignments: ReviewAssignmentRecord[]; notified: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (typeof input.candidateId !== 'string' || input.candidateId.trim().length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'candidateId is required', { code: 'REVIEW_INVALID', field: 'candidateId' });
  }
  const candidateId = input.candidateId.trim();
  if (typeof input.assigneeUserId !== 'string' || input.assigneeUserId.trim().length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'assigneeUserId is required', { code: 'REVIEW_INVALID', field: 'assigneeUserId' });
  }
  const assigneeUserId = input.assigneeUserId.trim();
  const note = normalizeOptionalText(input.note, 'note', MAX_NOTE);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const shot = await requireShot(tx, projectId, shotId);
    const candidate = await readCandidate(tx, projectId, shotId, candidateId);
    if (candidate.status !== 'ready') {
      throw new DomainError('VALIDATION_FAILED', 'only a ready candidate can be sent for review', {
        code: 'CANDIDATE_NOT_READY', candidateId, status: candidate.status,
      });
    }
    const member = await tx.query<{ role: string; username: string; display_name: string }>(
      'SELECT pm.role, u.username, u.display_name FROM project_member pm JOIN app_user u ON u.id = pm.user_id ' +
        'WHERE pm.project_id = ? AND pm.user_id = ? AND u.status = \'active\'',
      [projectId, assigneeUserId],
    );
    const memberRow = member.rows[0];
    if (memberRow === undefined) {
      throw new DomainError('VALIDATION_FAILED', 'assignee must be an active member of this project', {
        code: 'REVIEW_ASSIGNEE_NOT_MEMBER', assigneeUserId,
      });
    }
    const latest = await tx.query<{ sequence: number | string | null }>('SELECT MAX(sequence) AS sequence FROM review_assignment WHERE shot_id = ? AND project_id = ?', [shotId, projectId]);
    const sequence = toNumber(latest.rows[0]?.sequence ?? 0) + 1;
    const id = randomUUID();
    await tx.query(
      'INSERT INTO review_assignment (id, project_id, shot_id, candidate_id, candidate_version, assignee_user_id, assigned_by, note, sequence, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, projectId, shotId, candidateId, candidate.version, assigneeUserId, actor.userId, note, sequence, nowIso],
    );
    const adoption = await currentAdoption(tx, projectId, shotId);
    const notified = await insertNotifications(tx, {
      projectId,
      recipientUserIds: [assigneeUserId],
      kind: 'review.assigned',
      payload: {
        shotId, shotNo: shot.shotNo, candidateId, candidateVersion: candidate.version,
        adoptionId: adoption?.id ?? null, assignmentId: id,
      },
      actorUserId: actor.userId,
      now,
    });
    await appendProjectEvent(tx, {
      projectId, type: 'review.assigned', actorUserId: actor.userId,
      payload: { shotId, shotNo: shot.shotNo, candidateId, candidateVersion: candidate.version, assigneeUserId, sequence },
      now,
    });
    const rows = await listAssignments(tx, projectId, shotId);
    const assignment = rows.find((row) => row.id === id);
    if (assignment === undefined) throw new DomainError('INTERNAL_ERROR', 'review assignment was not returned');
    return { assignment, assignments: rows, notified: notified.length > 0 };
  });
}

async function listAssignments(tx: DbExecutor, projectId: string, shotId: string): Promise<ReviewAssignmentRecord[]> {
  const rows = await tx.query<AssignmentRow>(
    'SELECT ra.*, u.username AS assignee_username, u.display_name AS assignee_display_name FROM review_assignment ra ' +
      'JOIN app_user u ON u.id = ra.assignee_user_id WHERE ra.project_id = ? AND ra.shot_id = ? ORDER BY ra.sequence ASC',
    [projectId, shotId],
  );
  return rows.rows.map(mapAssignment);
}

export interface CreateAnnotationInput {
  scope?: unknown;
  shotId?: unknown;
  candidateId?: unknown;
  sourceFrame?: unknown;
  cutRevisionId?: unknown;
  sequenceFrame?: unknown;
  body?: unknown;
  blocking?: unknown;
  /** Optional optimistic check: when given it must match the shot's current adoption pointer id. */
  expectedAdoptionId?: unknown;
  /** P4-04 offline drafts: optional integer the candidate version must match. */
  expectedCandidateVersion?: unknown;
  /** P4-04 offline drafts: optional integer the shot's newest candidate version must match. */
  expectedLatestCandidateVersion?: unknown;
  /** P4-04 offline drafts: caller-generated idempotency key; a matching retry returns the original row. */
  clientAnnotationId?: unknown;
  now?: Date;
}

/**
 * True for a unique-constraint violation from either driver (PostgreSQL 23505, SQLite message).
 * Used by P4-04 idempotent review writes to turn a concurrent same-key insert into a replay.
 */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ((error as { code?: unknown }).code === '23505') return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /UNIQUE constraint failed|duplicate key value/i.test(message);
}

/**
 * Appends an annotation anchored to the exact version it was written against: either a shot
 * candidate (with its version number and source frame) or a saved cut revision (number and
 * sequence frame). With expectedAdoptionId the call fails with REVIEW_VERSION_CHANGED when the
 * shot's adoption pointer moved, so a stale reviewer is asked to re-check first.
 *
 * P4-04 offline drafts: clientAnnotationId is an idempotency key generated once on the phone.
 * A retry with the same key and the same content returns the original annotation with
 * replayed=true and sends no second notification; the same key with different content is a 409.
 * expectedCandidateVersion / expectedLatestCandidateVersion pin the version the draft was
 * written against; a moved version is 409 REVIEW_VERSION_CHANGED and the server never silently
 * attaches the draft to a newer version.
 */
export async function createReviewAnnotation(
  db: Database,
  actor: Actor,
  projectId: string,
  input: CreateAnnotationInput,
): Promise<{ annotation: ReviewAnnotationRecord; notificationIds: string[]; replayed: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'review_write');
  const scope = input.scope;
  if (scope !== 'candidate' && scope !== 'cut') {
    throw new DomainError('VALIDATION_FAILED', 'scope must be candidate or cut', { code: 'REVIEW_INVALID', field: 'scope' });
  }
  const body = normalizeBody(input.body, 'body');
  const blocking = input.blocking === undefined ? false : requireBoolean(input.blocking, 'blocking');
  const clientAnnotationId = normalizeClientKey(input.clientAnnotationId, 'clientAnnotationId');
  const expectedCandidateVersion = optionalPositiveInteger(input.expectedCandidateVersion, 'expectedCandidateVersion');
  const expectedLatestCandidateVersion = optionalPositiveInteger(input.expectedLatestCandidateVersion, 'expectedLatestCandidateVersion');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  const findReplay = async (tx: DbExecutor): Promise<{ annotation: ReviewAnnotationRecord; notificationIds: string[]; replayed: boolean } | null> => {
    if (clientAnnotationId === null) return null;
    const existing = await tx.query<AnnotationRow>(
      'SELECT a.*, u.username AS author_username, u.display_name AS author_display_name FROM review_annotation a ' +
        'LEFT JOIN app_user u ON u.id = a.author_user_id WHERE a.project_id = ? AND a.author_user_id = ? AND a.client_annotation_id = ?',
      [projectId, actor.userId, clientAnnotationId],
    );
    const row = existing.rows[0];
    if (row === undefined) return null;
    const record = await readAnnotation(tx, projectId, row.id);
    if (record === null) throw new DomainError('INTERNAL_ERROR', 'annotation was not returned');
    const same = row.scope === scope
      && row.body === body
      && (row.blocking === true || toNumber(row.blocking) === 1) === blocking
      && (scope === 'candidate'
        ? row.shot_id === (typeof input.shotId === 'string' ? input.shotId.trim() : null)
          && row.candidate_id === (typeof input.candidateId === 'string' ? input.candidateId.trim() : null)
          && nullableNumber(row.source_frame) === (typeof input.sourceFrame === 'number' ? input.sourceFrame : null)
        : row.cut_revision_id === (typeof input.cutRevisionId === 'string' ? input.cutRevisionId.trim() : null)
          && nullableNumber(row.sequence_frame) === (typeof input.sequenceFrame === 'number' ? input.sequenceFrame : null));
    if (!same) {
      throw new DomainError('CONFLICT', 'this clientAnnotationId was already used for a different annotation', {
        code: 'REVIEW_IDEMPOTENCY_KEY_REUSED', clientAnnotationId,
      });
    }
    return { annotation: record, notificationIds: [], replayed: true };
  };

  const run = () => db.transaction(async (tx) => {
    const replay = await findReplay(tx);
    if (replay !== null) return replay;
    const maxRow = await tx.query<{ m: number | string | null }>('SELECT MAX(ord) AS m FROM review_annotation WHERE project_id = ?', [projectId]);
    const ord = toNumber(maxRow.rows[0]?.m ?? 0) + 1;
    const id = randomUUID();
    let notificationPayload: Record<string, unknown>;
    let notifyShotId: string | null = null;
    if (scope === 'candidate') {
      if (typeof input.shotId !== 'string' || input.shotId.trim().length === 0) {
        throw new DomainError('VALIDATION_FAILED', 'shotId is required for a candidate annotation', { code: 'REVIEW_INVALID', field: 'shotId' });
      }
      if (typeof input.candidateId !== 'string' || input.candidateId.trim().length === 0) {
        throw new DomainError('VALIDATION_FAILED', 'candidateId is required for a candidate annotation', { code: 'REVIEW_INVALID', field: 'candidateId' });
      }
      const shotId = input.shotId.trim();
      const candidateId = input.candidateId.trim();
      const shot = await requireShot(tx, projectId, shotId);
      const candidate = await readCandidate(tx, projectId, shotId, candidateId);
      const sourceFrame = requireInteger(input.sourceFrame, 'sourceFrame', 0, Math.max(0, shot.durationFrames));
      if (sourceFrame > candidateMaxSourceFrame(shot.durationFrames)) {
        throw new DomainError('VALIDATION_FAILED', 'sourceFrame must be inside the shot duration', {
          code: 'REVIEW_INVALID', field: 'sourceFrame', sourceFrames: shot.durationFrames,
        });
      }
      // P4-04 offline drafts: the draft pins the candidate version and the shot's newest version
      // it was written against. If either moved, refuse instead of silently re-anchoring.
      if (expectedCandidateVersion !== null && candidate.version !== expectedCandidateVersion) {
        throw new DomainError('CONFLICT', 'the candidate version changed since this draft was written', {
          code: 'REVIEW_VERSION_CHANGED', shotId, candidateId, expectedCandidateVersion, currentCandidateVersion: candidate.version,
        });
      }
      if (expectedLatestCandidateVersion !== null) {
        const latestVersion = await latestCandidateVersion(tx, projectId, shotId);
        if (latestVersion !== expectedLatestCandidateVersion) {
          throw new DomainError('CONFLICT', 'the shot has a newer candidate version since this draft was written', {
            code: 'REVIEW_VERSION_CHANGED', shotId, candidateId, expectedLatestCandidateVersion, currentLatestCandidateVersion: latestVersion,
          });
        }
      }
      const adoption = await currentAdoption(tx, projectId, shotId);
      if (input.expectedAdoptionId !== undefined) {
        if (input.expectedAdoptionId !== null && typeof input.expectedAdoptionId !== 'string') {
          throw new DomainError('VALIDATION_FAILED', 'expectedAdoptionId must be a string or null', { code: 'REVIEW_INVALID', field: 'expectedAdoptionId' });
        }
        const expected = input.expectedAdoptionId === null || input.expectedAdoptionId === '' ? null : input.expectedAdoptionId;
        if ((adoption?.id ?? null) !== expected) {
          throw new DomainError('CONFLICT', 'the shot adoption pointer changed since you last looked at it', {
            code: 'REVIEW_VERSION_CHANGED', shotId, expectedAdoptionId: expected, currentAdoptionId: adoption?.id ?? null,
            currentCandidateId: adoption?.candidateId ?? null,
          });
        }
      }
      await tx.query(
        'INSERT INTO review_annotation (id, project_id, ord, scope, shot_id, candidate_id, candidate_version, source_frame, body, blocking, author_user_id, client_annotation_id, created_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, projectId, ord, 'candidate', shotId, candidateId, candidate.version, sourceFrame, body, blocking ? 1 : 0, actor.userId, clientAnnotationId, nowIso],
      );
      notifyShotId = shotId;
      notificationPayload = {
        shotId, shotNo: shot.shotNo, candidateId, candidateVersion: candidate.version,
        sourceFrame, blocking, adoptionId: adoption?.id ?? null, annotationId: id,
      };
    } else {
      if (typeof input.cutRevisionId !== 'string' || input.cutRevisionId.trim().length === 0) {
        throw new DomainError('VALIDATION_FAILED', 'cutRevisionId is required for a cut annotation', { code: 'REVIEW_INVALID', field: 'cutRevisionId' });
      }
      const revisionId = input.cutRevisionId.trim();
      const revision = await getCutRevision(tx, projectId, revisionId);
      if (revision.totalFrames <= 0) {
        throw new DomainError('VALIDATION_FAILED', 'the cut revision has no frames to annotate', { code: 'REVIEW_INVALID', field: 'sequenceFrame' });
      }
      const sequenceFrame = requireInteger(input.sequenceFrame, 'sequenceFrame', 0, revision.totalFrames - 1);
      await tx.query(
        'INSERT INTO review_annotation (id, project_id, ord, scope, cut_revision_id, cut_revision_no, sequence_frame, body, blocking, author_user_id, client_annotation_id, created_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, projectId, ord, 'cut', revision.id, revision.revisionNo, sequenceFrame, body, blocking ? 1 : 0, actor.userId, clientAnnotationId, nowIso],
      );
      notificationPayload = { cutRevisionId: revision.id, cutRevisionNo: revision.revisionNo, sequenceFrame, blocking, annotationId: id };
    }
    const recipients = await notificationRecipients(tx, projectId, notifyShotId, actor.userId);
    const notificationIds = await insertNotifications(tx, {
      projectId,
      recipientUserIds: recipients,
      kind: 'review.annotated',
      payload: notificationPayload,
      actorUserId: actor.userId,
      now,
    });
    await appendProjectEvent(tx, {
      projectId, type: 'review.annotated', actorUserId: actor.userId,
      payload: { annotationId: id, scope, ord, blocking, ...(notifyShotId === null ? {} : { shotId: notifyShotId }) },
      now,
    });
    const record = await readAnnotation(tx, projectId, id);
    if (record === null) throw new DomainError('INTERNAL_ERROR', 'annotation was not returned');
    return { annotation: record, notificationIds, replayed: false };
  });

  // A concurrent retry with the same key can slip past the in-transaction lookup and hit the
  // unique index; the entire first attempt is rolled back by then, so a second read sees it.
  try {
    return await run();
  } catch (error) {
    if (clientAnnotationId !== null && isUniqueViolation(error)) {
      const replay = await db.transaction((tx) => findReplay(tx));
      if (replay !== null) return replay;
    }
    throw error;
  }
}

function candidateMaxSourceFrame(durationFrames: number): number {
  return Math.max(0, durationFrames - 1);
}

/**
 * Who gets an 'annotated' or 'decided' notification: the latest reviewer assigned to the shot
 * when the annotation is about a shot, and otherwise (or additionally) the actors who last
 * assigned/annotated in this project, never the actor themselves.
 */
async function notificationRecipients(tx: DbExecutor, projectId: string, shotId: string | null, actorUserId: string): Promise<string[]> {
  const out: string[] = [];
  if (shotId !== null) {
    const assigned = await tx.query<{ assignee_user_id: string }>(
      'SELECT assignee_user_id FROM review_assignment WHERE project_id = ? AND shot_id = ? ORDER BY sequence DESC LIMIT 1',
      [projectId, shotId],
    );
    const assignee = assigned.rows[0]?.assignee_user_id;
    if (assignee !== undefined && assignee !== actorUserId) out.push(assignee);
  }
  const owners = await tx.query<{ user_id: string }>(
    "SELECT user_id FROM project_member WHERE project_id = ? AND role IN ('owner', 'editor') ORDER BY created_at ASC, user_id ASC",
    [projectId],
  );
  for (const row of owners.rows) {
    if (row.user_id !== actorUserId && !out.includes(row.user_id)) out.push(row.user_id);
  }
  return out;
}

async function readAnnotation(tx: DbExecutor, projectId: string, id: string): Promise<ReviewAnnotationRecord | null> {
  const all = await listAnnotations(tx, projectId, { ids: [id] });
  return all[0] ?? null;
}

async function listAnnotations(
  tx: DbExecutor,
  projectId: string,
  filter: { ids?: string[]; shotId?: string; cutRevisionId?: string } = {},
): Promise<ReviewAnnotationRecord[]> {
  const rows = await tx.query<AnnotationRow>(
    'SELECT a.*, u.username AS author_username, u.display_name AS author_display_name FROM review_annotation a ' +
      'LEFT JOIN app_user u ON u.id = a.author_user_id WHERE a.project_id = ? ORDER BY a.ord ASC',
    [projectId],
  );
  const shotIds = [...new Set(rows.rows.map((r) => r.shot_id).filter((id): id is string => id !== null))];
  const versions = await candidateVersions(tx, projectId, shotIds);
  const adoptions = new Map<string, AdoptionInfo | null>();
  for (const shotId of shotIds) adoptions.set(shotId, await currentAdoption(tx, projectId, shotId));
  const out: ReviewAnnotationRecord[] = [];
  for (const row of rows.rows) {
    if (filter.ids !== undefined && !filter.ids.includes(row.id)) continue;
    if (filter.shotId !== undefined && row.shot_id !== filter.shotId) continue;
    if (filter.cutRevisionId !== undefined && row.cut_revision_id !== filter.cutRevisionId) continue;
    const shotAdoption = row.shot_id === null ? null : (adoptions.get(row.shot_id) ?? null);
    const versionInfo = row.candidate_id === null ? undefined : versions.get(row.candidate_id);
    const currentVersion = versionInfo?.version ?? null;
    const candidateAdopted = row.candidate_id !== null && shotAdoption !== null && shotAdoption.candidateId === row.candidate_id;
    // An annotation is stale once the shot's adoption pointer points at a different candidate
    // than the one it was written against; annotations on still-unadopted candidates are fresh.
    const stale = row.scope === 'candidate' && shotAdoption !== null && shotAdoption.candidateId !== row.candidate_id;
    out.push({
      id: row.id,
      projectId: row.project_id,
      ord: toNumber(row.ord),
      scope: row.scope === 'cut' ? 'cut' : 'candidate',
      shotId: row.shot_id,
      candidateId: row.candidate_id,
      candidateVersion: nullableNumber(row.candidate_version),
      sourceFrame: nullableNumber(row.source_frame),
      cutRevisionId: row.cut_revision_id,
      cutRevisionNo: nullableNumber(row.cut_revision_no),
      sequenceFrame: nullableNumber(row.sequence_frame),
      body: row.body,
      blocking: row.blocking === true || toNumber(row.blocking) === 1,
      authorUserId: row.author_user_id,
      authorUsername: row.author_username ?? '',
      authorDisplayName: row.author_display_name ?? '',
      createdAt: iso(row.created_at),
      clientAnnotationId: row.client_annotation_id ?? null,
      stale,
      currentCandidateVersion: currentVersion,
      candidateAdopted,
    });
  }
  return out;
}

export interface DecideReviewInput {
  candidateId?: unknown;
  decision?: unknown;
  reason?: unknown;
  /** The adoption pointer the reviewer looked at; a moved pointer is refused with REVIEW_VERSION_CHANGED. */
  expectedAdoptionId?: unknown;
  /** P4-04 offline drafts: optional integer the candidate version must match. */
  expectedCandidateVersion?: unknown;
  /** P4-04 offline drafts: optional integer the shot's newest candidate version must match. */
  expectedLatestCandidateVersion?: unknown;
  /** P4-04 offline drafts: caller-generated idempotency key; a matching retry returns the original row. */
  clientDecisionId?: unknown;
  now?: Date;
}

/**
 * Appends a review decision for a shot candidate. The decision records the candidate version
 * and the adoption pointer it was judged against; if expectedAdoptionId is given and the
 * pointer has moved (or the candidate is no longer the adopted one while the reviewer expected
 * it to be), the call fails with 409 REVIEW_VERSION_CHANGED and the caller must re-compare.
 * A later decision never changes an older row; history stays.
 *
 * P4-04 offline drafts: clientDecisionId is an idempotency key generated once on the phone.
 * A retry with the same key and the same content returns the original decision with
 * replayed=true and sends no second notification; the same key with different content is a
 * 409 REVIEW_IDEMPOTENCY_KEY_REUSED. expectedCandidateVersion / expectedLatestCandidateVersion
 * pin the version the draft was written against; a moved version is 409 REVIEW_VERSION_CHANGED.
 */
export async function decideReview(
  db: Database,
  actor: Actor,
  projectId: string,
  shotId: string,
  input: DecideReviewInput,
): Promise<{ decision: ReviewDecisionRecord; decisions: ReviewDecisionRecord[]; state: ShotReviewSummary; notificationIds: string[]; replayed: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'review_write');
  if (typeof input.candidateId !== 'string' || input.candidateId.trim().length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'candidateId is required', { code: 'REVIEW_INVALID', field: 'candidateId' });
  }
  const candidateId = input.candidateId.trim();
  if (input.decision !== 'approved' && input.decision !== 'rejected') {
    throw new DomainError('VALIDATION_FAILED', 'decision must be approved or rejected', { code: 'REVIEW_INVALID', field: 'decision' });
  }
  const decision: ReviewDecision = input.decision;
  const reason = normalizeOptionalText(input.reason, 'reason', MAX_REASON);
  if (decision === 'rejected' && reason.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'a rejected decision needs a reason', { code: 'REVIEW_INVALID', field: 'reason' });
  }
  const clientDecisionId = normalizeClientKey(input.clientDecisionId, 'clientDecisionId');
  const expectedCandidateVersion = optionalPositiveInteger(input.expectedCandidateVersion, 'expectedCandidateVersion');
  const expectedLatestCandidateVersion = optionalPositiveInteger(input.expectedLatestCandidateVersion, 'expectedLatestCandidateVersion');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  const findReplay = async (tx: DbExecutor): Promise<{ decision: ReviewDecisionRecord; decisions: ReviewDecisionRecord[]; state: ShotReviewSummary; notificationIds: string[]; replayed: boolean } | null> => {
    if (clientDecisionId === null) return null;
    const existing = await tx.query<DecisionRow>(
      'SELECT * FROM review_decision WHERE project_id = ? AND decided_by = ? AND client_decision_id = ?',
      [projectId, actor.userId, clientDecisionId],
    );
    const row = existing.rows[0];
    if (row === undefined) return null;
    const same = row.shot_id === shotId && row.candidate_id === candidateId && row.decision === decision && row.reason === reason;
    if (!same) {
      throw new DomainError('CONFLICT', 'this clientDecisionId was already used for a different decision', {
        code: 'REVIEW_IDEMPOTENCY_KEY_REUSED', clientDecisionId,
      });
    }
    const summary = await buildShotReviewSummary(tx, projectId, projectId, shotId);
    const record = summary.decisions.find((d) => d.id === row.id);
    if (record === undefined) throw new DomainError('INTERNAL_ERROR', 'review decision was not returned');
    return { decision: record, decisions: summary.decisions, state: summary, notificationIds: [], replayed: true };
  };

  const run = () => db.transaction(async (tx) => {
    const replay = await findReplay(tx);
    if (replay !== null) return replay;
    const shot = await requireShot(tx, projectId, shotId);
    const candidate = await readCandidate(tx, projectId, shotId, candidateId);
    if (candidate.status !== 'ready') {
      throw new DomainError('VALIDATION_FAILED', 'only a ready candidate can receive a review decision', {
        code: 'CANDIDATE_NOT_READY', candidateId, status: candidate.status,
      });
    }
    if (expectedCandidateVersion !== null && candidate.version !== expectedCandidateVersion) {
      throw new DomainError('CONFLICT', 'the candidate version changed since this draft was written', {
        code: 'REVIEW_VERSION_CHANGED', shotId, candidateId, expectedCandidateVersion, currentCandidateVersion: candidate.version,
      });
    }
    if (expectedLatestCandidateVersion !== null) {
      const latestVersion = await latestCandidateVersion(tx, projectId, shotId);
      if (latestVersion !== expectedLatestCandidateVersion) {
        throw new DomainError('CONFLICT', 'the shot has a newer candidate version since this draft was written', {
          code: 'REVIEW_VERSION_CHANGED', shotId, candidateId, expectedLatestCandidateVersion, currentLatestCandidateVersion: latestVersion,
        });
      }
    }
    const adoption = await currentAdoption(tx, projectId, shotId);
    if (input.expectedAdoptionId !== undefined) {
      if (input.expectedAdoptionId !== null && typeof input.expectedAdoptionId !== 'string') {
        throw new DomainError('VALIDATION_FAILED', 'expectedAdoptionId must be a string or null', { code: 'REVIEW_INVALID', field: 'expectedAdoptionId' });
      }
      const expected = input.expectedAdoptionId === null || input.expectedAdoptionId === '' ? null : input.expectedAdoptionId;
      const candidateMoved = adoption !== null && adoption.candidateId !== candidateId && expected === null;
      if ((adoption?.id ?? null) !== expected || candidateMoved) {
        throw new DomainError('CONFLICT', 'the shot version changed since you looked at it; re-compare before deciding', {
          code: 'REVIEW_VERSION_CHANGED', shotId, candidateId, candidateVersion: candidate.version,
          expectedAdoptionId: expected, currentAdoptionId: adoption?.id ?? null, currentCandidateId: adoption?.candidateId ?? null,
        });
      }
    }
    const latest = await tx.query<{ sequence: number | string | null }>('SELECT MAX(sequence) AS sequence FROM review_decision WHERE shot_id = ? AND project_id = ?', [shotId, projectId]);
    const sequence = toNumber(latest.rows[0]?.sequence ?? 0) + 1;
    const id = randomUUID();
    await tx.query(
      'INSERT INTO review_decision (id, project_id, shot_id, candidate_id, candidate_version, decision, reason, adoption_id, sequence, decided_by, client_decision_id, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, projectId, shotId, candidateId, candidate.version, decision, reason, adoption?.id ?? null, sequence, actor.userId, clientDecisionId, nowIso],
    );
    const recipients = await notificationRecipients(tx, projectId, shotId, actor.userId);
    const notificationIds = await insertNotifications(tx, {
      projectId,
      recipientUserIds: recipients,
      kind: 'review.decided',
      payload: { shotId, shotNo: shot.shotNo, candidateId, candidateVersion: candidate.version, decision, adoptionId: adoption?.id ?? null, decisionId: id },
      actorUserId: actor.userId,
      now,
    });
    await appendProjectEvent(tx, {
      projectId, type: 'review.decided', actorUserId: actor.userId,
      payload: { shotId, shotNo: shot.shotNo, candidateId, candidateVersion: candidate.version, decision, sequence },
      now,
    });
    const summary = await buildShotReviewSummary(tx, projectId, projectId, shotId);
    const record = summary.decisions.find((row) => row.id === id);
    if (record === undefined) throw new DomainError('INTERNAL_ERROR', 'review decision was not returned');
    return { decision: record, decisions: summary.decisions, state: summary, notificationIds, replayed: false };
  });

  try {
    return await run();
  } catch (error) {
    if (clientDecisionId !== null && isUniqueViolation(error)) {
      const replay = await db.transaction((tx) => findReplay(tx));
      if (replay !== null) return replay;
    }
    throw error;
  }
}

async function buildShotReviewSummary(tx: DbExecutor, projectId: string, _p: string, shotId: string): Promise<ShotReviewSummary> {
  const shot = await requireShot(tx, projectId, shotId);
  const assignments = await listAssignments(tx, projectId, shotId);
  const assignmentsByNewest = [...assignments].reverse();
  const assignment = assignmentsByNewest[0] ?? null;
  const decisionRows = await tx.query<DecisionRow>(
    'SELECT rd.*, u.username AS decided_username, u.display_name AS decided_display_name FROM review_decision rd ' +
      'LEFT JOIN app_user u ON u.id = rd.decided_by WHERE rd.project_id = ? AND rd.shot_id = ? ORDER BY rd.sequence ASC',
    [projectId, shotId],
  );
  const adoption = await currentAdoption(tx, projectId, shotId);
  let adoptedCandidateVersion: number | null = null;
  if (adoption !== null) {
    const versions = await candidateVersions(tx, projectId, [shotId]);
    adoptedCandidateVersion = versions.get(adoption.candidateId)?.version ?? null;
  }
  const decisions = decisionRows.rows.map((row) => {
    const mapped = mapDecision(row);
    // A decision goes stale once the shot pointer moved to a different candidate (the version
    // it judged is no longer what the shot uses); re-adopting the same candidate stays fresh.
    const stale = adoption !== null && mapped.candidateId !== adoption.candidateId;
    return { ...mapped, stale };
  });
  const annotations = await listAnnotations(tx, projectId, { shotId });
  const latestDecision = decisions.length === 0 ? null : decisions[decisions.length - 1] ?? null;
  const needsRecheck = latestDecision === null ? false : latestDecision.stale;
  return {
    shotId,
    shotNo: shot.shotNo,
    title: shot.title,
    assignment,
    assignments,
    latestDecision,
    decisions,
    annotationCount: annotations.length,
    blockingAnnotationCount: annotations.filter((a) => a.blocking).length,
    adoptionId: adoption?.id ?? null,
    adoptedCandidateId: adoption?.candidateId ?? null,
    adoptedCandidateVersion,
    needsRecheck,
  };
}

/** Whole-project review state: shot summaries, per-candidate summaries and every annotation. */
export async function getProjectReviewState(db: DbExecutor, actor: Actor, projectId: string): Promise<ProjectReviewState> {
  await requireProjectPermission(db, actor, projectId, 'read');
  return readProjectReviewState(db, projectId);
}

async function readProjectReviewState(db: DbExecutor, projectId: string): Promise<ProjectReviewState> {
  const shotRows = await db.query<{ id: string }>('SELECT id FROM shot WHERE project_id = ? ORDER BY shot_no ASC, id ASC', [projectId]);
  const shotIds = shotRows.rows.map((r) => r.id);
  const shots: ShotReviewSummary[] = [];
  for (const shotId of shotIds) shots.push(await buildShotReviewSummary(db, projectId, projectId, shotId));
  const annotations = await listAnnotations(db, projectId);
  const allDecisions: ReviewDecisionRecord[] = [];
  for (const shot of shots) allDecisions.push(...shot.decisions);
  const candidates: CandidateReviewSummary[] = [];
  for (const shot of shots) {
    const versions = await candidateVersions(db, projectId, [shot.shotId]);
    const assignment = shot.assignment;
    const minted = [...versions.entries()].filter(([, info]) => info.shotId === shot.shotId);
    for (const [candidateId, info] of minted) {
      const own = annotations.filter((a) => a.candidateId === candidateId);
      const myDecisions = shot.decisions.filter((d) => d.candidateId === candidateId);
      const latest = myDecisions.length === 0 ? null : myDecisions[myDecisions.length - 1] ?? null;
      candidates.push({
        candidateId,
        shotId: shot.shotId,
        version: info.version,
        adoptionId: latest?.adoptionId ?? null,
        adopted: shot.adoptedCandidateId === candidateId,
        assignment: assignment !== null && assignment.candidateId === candidateId ? assignment : null,
        latestDecision: latest,
        annotationCount: own.length,
        blockingAnnotationCount: own.filter((a) => a.blocking).length,
        needsRecheck: latest === null ? false : latest.stale,
      });
    }
  }
  return {
    projectId,
    shots,
    candidates,
    annotations,
    decisions: allDecisions,
    counts: {
      assignments: shots.reduce((sum, s) => sum + s.assignments.length, 0),
      annotations: annotations.length,
      blockingAnnotations: annotations.filter((a) => a.blocking).length,
      decisions: allDecisions.length,
      needsRecheck: shots.filter((s) => s.needsRecheck).length,
    },
  };
}

/**
 * Called inside the adoption transaction after a new pointer row is written, so the latest
 * assigned reviewer is told the version changed (symbolically). Returns the notification id or
 * null when there is nobody to tell.
 */
export async function notifyVersionChangedAfterAdoption(
  tx: DbExecutor,
  input: {
    projectId: string; shotId: string; shotNo: number; candidateId: string; candidateVersion: number;
    previousCandidateId: string | null; adoptionId: string; actorUserId: string | null; now?: Date;
  },
): Promise<string | null> {
  return notifyReviewAssignmentVersionChange(tx, input);
}

export type { ProjectRole, NotificationKind };
