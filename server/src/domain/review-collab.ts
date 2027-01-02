import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';
import { insertNotification } from './notifications.js';
import { getProjectReviewState, type ReviewAnnotationRecord, type ReviewDecisionRecord } from './review.js';
import { getCutRevision, type CutRevisionRecord } from './cut-timeline.js';
import { listProShots } from './shot-adoption.js';
import { attachActionCardToTranscript, createActionRequest } from './agent-actions.js';
import { ensureProjectQcConversation } from './continuity-qc.js';

/**
 * Review collaboration upgrades (审片协作):
 * - Annotation resolution state lives in review_annotation_resolution (the review_annotation table
 *   is append-only, so resolution never mutates the original comment).
 * - Annotation threads: replies are review_annotation_reply rows; the original annotation text is
 *   never edited.
 * - Repair requests (返修请求单): from an annotation or finding, create a structured repair card
 *   anchored to the shot; when dispatched it turns into a pending agent_action_request confirmation
 *   card (never auto-executes, user confirms cost first).
 * - Video-centric review viewer payload: for a cut revision, each clip's shot, candidate versions
 *   (for A/B compare), linked annotations, findings and per-shot review status, plus a version-
 *   compare summary between two cut revisions (video 版本对比).
 */

export const ANNOTATION_RESOLUTION_STATUSES = ['open', 'in_progress', 'resolved', 'wont_fix'] as const;
export type AnnotationResolutionStatus = (typeof ANNOTATION_RESOLUTION_STATUSES)[number];

export interface AnnotationResolutionRecord {
  annotationId: string; status: AnnotationResolutionStatus; note: string; updatedBy: string | null; updatedAt: string;
}

export interface AnnotationReplyRecord {
  id: string; projectId: string; annotationId: string; body: string; authorUserId: string | null; authorUsername: string; authorDisplayName: string; createdAt: string;
}

export interface ReviewAnnotationWithResolution extends ReviewAnnotationRecord {
  resolution: AnnotationResolutionStatus; resolutionNote: string;
  replyCount: number;
}

export interface RepairRequestRecord {
  id: string; projectId: string; shotId: string; shotNo: number | null; shotTitle: string;
  annotationId: string | null; findingId: string | null;
  cutRevisionId: string | null; sequenceFrame: number | null;
  body: string; status: 'draft' | 'quoted' | 'dispatched' | 'done' | 'cancelled';
  actionRequestId: string | null; conversationId: string | null;
  createdBy: string | null; createdAt: string; updatedAt: string;
}

interface ResolutionRow { annotation_id: string; project_id: string; status: string; note: string; updated_by: string | null; updated_at: string | Date; }
interface ReplyRow { id: string; project_id: string; annotation_id: string; body: string; author_user_id: string | null; created_at: string | Date; author_username?: string | null; author_display_name?: string | null; }
interface RepairRow {
  id: string; project_id: string; shot_id: string; shot_no?: number | string | null; shot_title?: string | null;
  annotation_id: string | null; finding_id: string | null; cut_revision_id: string | null; sequence_frame: number | string | null;
  body: string; status: string; action_request_id: string | null; conversation_id: string | null;
  created_by: string | null; created_at: string | Date; updated_at: string | Date;
}

function iso(v: string | Date | null | undefined): string {
  if (v === null || v === undefined) return '';
  return v instanceof Date ? v.toISOString() : String(v);
}

function mapRepair(row: RepairRow): RepairRequestRecord {
  return {
    id: row.id, projectId: row.project_id, shotId: row.shot_id,
    shotNo: row.shot_no === null || row.shot_no === undefined ? null : Number(row.shot_no),
    shotTitle: String(row.shot_title ?? ''),
    annotationId: row.annotation_id, findingId: row.finding_id, cutRevisionId: row.cut_revision_id,
    sequenceFrame: row.sequence_frame === null || row.sequence_frame === undefined ? null : Number(row.sequence_frame),
    body: row.body, status: (['draft', 'quoted', 'dispatched', 'done', 'cancelled'].includes(row.status) ? row.status : 'draft') as RepairRequestRecord['status'],
    actionRequestId: row.action_request_id, conversationId: row.conversation_id,
    createdBy: row.created_by, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}

/** Loads resolution rows for a project (map annotationId -> row). */
async function loadResolutions(db: DbExecutor, projectId: string): Promise<Map<string, AnnotationResolutionRecord>> {
  const rows = await db.query<ResolutionRow>('SELECT * FROM review_annotation_resolution WHERE project_id = ?', [projectId]);
  const map = new Map<string, AnnotationResolutionRecord>();
  for (const r of rows.rows) {
    map.set(r.annotation_id, {
      annotationId: r.annotation_id,
      status: (ANNOTATION_RESOLUTION_STATUSES as readonly string[]).includes(r.status) ? r.status as AnnotationResolutionStatus : 'open',
      note: r.note, updatedBy: r.updated_by, updatedAt: iso(r.updated_at),
    });
  }
  return map;
}

/** Extended project review state with resolution + reply counts attached to every annotation. */
export async function getProjectReviewStateWithCollab(db: DbExecutor, actor: Actor, projectId: string): Promise<{
  shots: Array<Record<string, unknown>>;
  candidates: Array<Record<string, unknown>>;
  annotations: ReviewAnnotationWithResolution[];
  decisions: ReviewDecisionRecord[];
  counts: { assignments: number; annotations: number; blockingAnnotations: number; decisions: number; needsRecheck: number; openBlocking: number; resolved: number };
  resolutions: Record<string, AnnotationResolutionStatus>;
  repairRequests: RepairRequestRecord[];
}> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const state = await getProjectReviewState(db, actor, projectId);
  const resolutions = await loadResolutions(db, projectId);
  const replyRows = await db.query<{ annotation_id: string; cnt: number | string }>(
    'SELECT annotation_id, COUNT(*) AS cnt FROM review_annotation_reply WHERE project_id = ? GROUP BY annotation_id', [projectId],
  ).catch(() => ({ rows: [] as Array<{ annotation_id: string; cnt: number | string }> }));
  const replyCountByAnn = new Map(replyRows.rows.map((r) => [r.annotation_id, Number(r.cnt)]));
  const annotations: ReviewAnnotationWithResolution[] = state.annotations.map((a) => ({
    ...a,
    resolution: resolutions.get(a.id)?.status ?? 'open',
    resolutionNote: resolutions.get(a.id)?.note ?? '',
    replyCount: replyCountByAnn.get(a.id) ?? 0,
  }));
  const blockingAnnotations = state.annotations.filter((a) => a.blocking).length;
  const openBlocking = annotations.filter((a) => a.blocking && a.resolution !== 'resolved' && a.resolution !== 'wont_fix').length;
  const resolved = annotations.filter((a) => a.resolution === 'resolved' || a.resolution === 'wont_fix').length;
  const repairs = await listRepairRequests(db, actor, projectId, { limit: 50 });
  return {
    shots: state.shots as unknown as Array<Record<string, unknown>>,
    candidates: state.candidates as unknown as Array<Record<string, unknown>>,
    annotations, decisions: state.decisions,
    counts: { ...state.counts, blockingAnnotations, openBlocking, resolved },
    resolutions: Object.fromEntries(annotations.map((a) => [a.id, a.resolution])),
    repairRequests: repairs.repairRequests,
  };
}

export async function setAnnotationResolution(
  db: Database, actor: Actor, projectId: string, annotationId: string,
  input: { status: string; note?: string },
): Promise<{ annotationId: string; resolution: AnnotationResolutionRecord }> {
  await requireProjectPermission(db, actor, projectId, 'review_write');
  const status = (ANNOTATION_RESOLUTION_STATUSES as readonly string[]).includes(input.status) ? input.status : null;
  if (!status) throw new DomainError('VALIDATION_FAILED', 'status must be one of open/in_progress/resolved/wont_fix', { code: 'REVIEW_INVALID', field: 'status' });
  const ann = await db.query<{ id: string; scope: string; body: string }>('SELECT id, scope, body FROM review_annotation WHERE id = ? AND project_id = ?', [annotationId, projectId]);
  if (!ann.rows[0]) throw new DomainError('NOT_FOUND', '批注不存在', { annotationId });
  const note = String(input.note ?? '').trim().slice(0, 1000);
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO review_annotation_resolution (annotation_id, project_id, status, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (annotation_id) DO UPDATE SET status = excluded.status, note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    [annotationId, projectId, status, note, actor.userId, nowIso],
  );
  await appendProjectEvent(db, {
    projectId, type: 'review.annotation_resolution', actorUserId: actor.userId,
    payload: { annotationId, status }, now: new Date(),
  }).catch(() => undefined);
  return { annotationId, resolution: { annotationId, status: status as AnnotationResolutionStatus, note, updatedBy: actor.userId, updatedAt: nowIso } };
}

export async function addAnnotationReply(
  db: Database, actor: Actor, projectId: string, annotationId: string,
  input: { body: string; clientReplyId?: string },
): Promise<{ reply: AnnotationReplyRecord; replayed: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'review_write');
  const body = String(input.body ?? '').trim().slice(0, 2000);
  if (!body) throw new DomainError('VALIDATION_FAILED', '回复内容不能为空', { code: 'REVIEW_INVALID', field: 'body' });
  const ann = await db.query<{ id: string }>('SELECT id FROM review_annotation WHERE id = ? AND project_id = ?', [annotationId, projectId]);
  if (!ann.rows[0]) throw new DomainError('NOT_FOUND', '批注不存在', { annotationId });
  const clientReplyId = typeof input.clientReplyId === 'string' && input.clientReplyId.trim() ? input.clientReplyId.trim().slice(0, 200) : null;
  if (clientReplyId) {
    const dup = await db.query<{ id: string }>('SELECT id FROM review_annotation_reply WHERE project_id = ? AND client_reply_id = ? LIMIT 1', [projectId, clientReplyId]).catch(() => ({ rows: [] as Array<{ id: string }> }));
    if (dup.rows[0]) {
      const existingList = await listAnnotationReplies(db, actor, projectId, annotationId);
      const found = existingList.replies.find((r) => r.id === dup.rows[0]!.id);
      if (found) return { reply: found, replayed: true };
    }
  }
  const nowIso = new Date().toISOString();
  const id = randomUUID();
  await db.query('INSERT INTO review_annotation_reply (id, project_id, annotation_id, body, author_user_id, created_at, client_reply_id) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, projectId, annotationId, body, actor.userId, nowIso, clientReplyId]);
  const row = await db.query<ReplyRow>(
    'SELECT r.*, u.username AS author_username, u.display_name AS author_display_name FROM review_annotation_reply r LEFT JOIN app_user u ON u.id = r.author_user_id WHERE r.id = ?', [id],
  );
  const r = row.rows[0]!;
  return {
    reply: { id, projectId, annotationId, body, authorUserId: actor.userId, authorUsername: r.author_username ?? '', authorDisplayName: r.author_display_name ?? '', createdAt: nowIso },
    replayed: false,
  };
}

export async function listAnnotationReplies(
  db: DbExecutor, actor: Actor, projectId: string, annotationId: string,
): Promise<{ replies: AnnotationReplyRecord[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<ReplyRow>(
    'SELECT r.*, u.username AS author_username, u.display_name AS author_display_name FROM review_annotation_reply r LEFT JOIN app_user u ON u.id = r.author_user_id WHERE r.project_id = ? AND r.annotation_id = ? ORDER BY r.created_at ASC',
    [projectId, annotationId],
  ).catch(() => ({ rows: [] as ReplyRow[] }));
  return {
    replies: rows.rows.map((r) => ({ id: r.id, projectId: r.project_id, annotationId: r.annotation_id, body: r.body, authorUserId: r.author_user_id, authorUsername: r.author_username ?? '', authorDisplayName: r.author_display_name ?? '', createdAt: iso(r.created_at) })),
  };
}

export async function createRepairRequest(
  db: Database, actor: Actor, projectId: string,
  input: { shotId: string; annotationId?: string | null; findingId?: string | null; cutRevisionId?: string | null; sequenceFrame?: number | null; body: string; autoDispatch?: boolean },
): Promise<{ repairRequest: RepairRequestRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const body = String(input.body ?? '').trim().slice(0, 4000);
  if (!body) throw new DomainError('VALIDATION_FAILED', '返修要求不能为空', { code: 'REVIEW_INVALID', field: 'body' });
  const shot = await db.query<{ id: string; shot_no: number | string; title: string }>('SELECT id, shot_no, title FROM shot WHERE id = ? AND project_id = ?', [input.shotId, projectId]);
  if (!shot.rows[0]) throw new DomainError('NOT_FOUND', '镜头不存在', { shotId: input.shotId });
  if (input.annotationId) {
    const a = await db.query<{ id: string }>('SELECT id FROM review_annotation WHERE id = ? AND project_id = ?', [input.annotationId, projectId]);
    if (!a.rows[0]) throw new DomainError('NOT_FOUND', '批注不存在', { annotationId: input.annotationId });
  }
  if (input.findingId) {
    const f = await db.query<{ id: string }>('SELECT id FROM continuity_finding WHERE id = ? AND project_id = ?', [input.findingId, projectId]);
    if (!f.rows[0]) throw new DomainError('NOT_FOUND', '穿帮问题不存在', { findingId: input.findingId });
  }
  if (input.cutRevisionId) {
    await getCutRevision(db, projectId, input.cutRevisionId);
  }
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO review_repair_request (id, project_id, shot_id, annotation_id, finding_id, cut_revision_id, sequence_frame, body, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, projectId, input.shotId, input.annotationId ?? null, input.findingId ?? null, input.cutRevisionId ?? null, input.sequenceFrame ?? null, body, 'draft', actor.userId, nowIso, nowIso],
  );
  if (input.autoDispatch === true) {
    return updateRepairRequestStatus(db, actor, projectId, id, { status: 'dispatched' });
  }
  const row = await db.query<RepairRow>('SELECT r.*, s.shot_no AS shot_no, s.title AS shot_title FROM review_repair_request r JOIN shot s ON s.id = r.shot_id WHERE r.id = ?', [id]);
  return { repairRequest: mapRepair(row.rows[0]!) };
}

export async function listRepairRequests(
  db: DbExecutor, actor: Actor, projectId: string, opts: { shotId?: string; limit?: number } = {},
): Promise<{ repairRequests: RepairRequestRecord[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const where = ['r.project_id = ?']; const params: unknown[] = [projectId];
  if (opts.shotId) { where.push('r.shot_id = ?'); params.push(opts.shotId); }
  const rows = await db.query<RepairRow>(
    'SELECT r.*, s.shot_no AS shot_no, s.title AS shot_title FROM review_repair_request r JOIN shot s ON s.id = r.shot_id WHERE ' + where.join(' AND ') + ' ORDER BY r.created_at DESC LIMIT ?',
    [...params, Math.min(200, Math.max(1, opts.limit ?? 100))],
  );
  return { repairRequests: rows.rows.map(mapRepair) };
}

export async function updateRepairRequestStatus(
  db: Database, actor: Actor, projectId: string, repairId: string,
  patch: { status?: string; actionRequestId?: string | null; conversationId?: string | null },
): Promise<{ repairRequest: RepairRequestRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const existing = await db.query<RepairRow>('SELECT r.*, s.shot_no AS shot_no, s.title AS shot_title FROM review_repair_request r JOIN shot s ON s.id = r.shot_id WHERE r.id = ? AND r.project_id = ?', [repairId, projectId]);
  if (!existing.rows[0]) throw new DomainError('NOT_FOUND', '返修请求不存在', { repairId });
  const cur = existing.rows[0];
  const status = patch.status && ['draft', 'quoted', 'dispatched', 'done', 'cancelled'].includes(patch.status) ? patch.status : cur.status;
  const nowIso = new Date().toISOString();
  let actionRequestId = patch.actionRequestId !== undefined ? patch.actionRequestId : cur.action_request_id;
  let conversationId = patch.conversationId !== undefined ? patch.conversationId : cur.conversation_id;
  if (status === 'dispatched' && !actionRequestId) {
    conversationId = await ensureProjectQcConversation(db, actor, projectId);
    const shotNo = cur.shot_no !== null && cur.shot_no !== undefined ? Number(cur.shot_no) : 0;
    let annText = '';
    if (cur.annotation_id) {
      const ar = await db.query<{ body: string }>('SELECT body FROM review_annotation WHERE id = ? AND project_id = ?', [cur.annotation_id, projectId]).catch(() => ({ rows: [] as Array<{ body: string }> }));
      annText = ar.rows[0]?.body ?? '';
    }
    const refRows = await db.query<{ media_object_id: string | null }>(
      "SELECT ic.media_object_id FROM image_candidate ic JOIN shot_generation sg ON sg.generation_id = ic.generation_id WHERE ic.project_id = ? AND sg.project_id = ? AND sg.shot_id = ? AND ic.status = 'ready' ORDER BY ic.created_at DESC LIMIT 1",
      [projectId, projectId, cur.shot_id],
    ).catch(() => ({ rows: [] as Array<{ media_object_id: string | null }> }));
    const refs = refRows.rows.map((r) => r.media_object_id).filter((v): v is string => Boolean(v));
    const prompt = '修复第 ' + shotNo + ' 镜（' + (cur.shot_title || '') + '）的审片问题：' + cur.body.slice(0, 600) + (annText && !cur.body.includes(annText) ? '\n批注原文：' + annText.slice(0, 300) : '') + '\n要求：保留已定稿角色/场景/服装外观与画面构图，只修复审片指出的问题部分。';
    const action = await createActionRequest(db, {
      conversationId, projectId, actorUserId: actor.userId, toolName: 'generate_image',
      args: { prompt, shotId: cur.shot_id, candidates: 1, ...(refs.length > 0 ? { referenceMediaIds: refs } : {}) },
    });
    await attachActionCardToTranscript(db, { conversationId, turnId: null, projectId, action });
    actionRequestId = action.id;
    if (cur.annotation_id) {
      await db.query(
        'INSERT INTO review_annotation_resolution (annotation_id, project_id, status, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (annotation_id) DO UPDATE SET status = CASE WHEN review_annotation_resolution.status = ? THEN review_annotation_resolution.status ELSE excluded.status END, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
        [cur.annotation_id, projectId, 'in_progress', '返修单已发起', actor.userId, nowIso, 'resolved'],
      ).catch(() => undefined);
    }
    if (cur.finding_id) {
      await db.query("UPDATE continuity_finding SET status = 'repairing', action_request_id = ?, updated_at = ? WHERE id = ? AND status = 'open'", [actionRequestId, nowIso, cur.finding_id]).catch(() => undefined);
    }
  }
  await db.query('UPDATE review_repair_request SET status = ?, action_request_id = ?, conversation_id = ?, updated_at = ? WHERE id = ?', [status, actionRequestId, conversationId, nowIso, repairId]);
  const updated = await db.query<RepairRow>('SELECT r.*, s.shot_no AS shot_no, s.title AS shot_title FROM review_repair_request r JOIN shot s ON s.id = r.shot_id WHERE r.id = ?', [repairId]);
  return { repairRequest: mapRepair(updated.rows[0]!) };
}

// ---------- video-centric review view & cut version compare ----------

export interface ReviewViewerClip {
  clipOrder: number; shotId: string; shotNo: number; title: string; clipId: string;
  targetInFrame: number; targetOutFrame: number; durationFrames: number;
  sourceInFrame: number; sourceOutFrame: number; holdFrames: number;
  mediaObjectId: string | null; fileId: string | null; sourceKind: string | null;
  status: 'ready' | 'missing' | 'placeholder';
  versions: Array<{ candidateId: string; version: number; fileId: string; mediaObjectId: string; adopted: boolean; width: number | null; height: number | null }>;
  adoptedCandidateId: string | null; adoptedVersion: number | null;
  reviewStatus: 'unreviewed' | 'approved' | 'rejected' | 'needs_recheck';
  assignee: { userId: string; displayName: string } | null;
  annotations: Array<{ id: string; body: string; blocking: boolean; sequenceFrame: number | null; sourceFrame: number | null; candidateId: string | null; candidateVersion: number | null; authorDisplayName: string; resolution: string; replyCount: number; stale: boolean; createdAt: string }>;
  findings: Array<{ id: string; title: string; severity: string; status: string; category: string }>;
}

export interface VideoReviewPayload {
  projectId: string; revisionId: string; revisionNo: number; fpsNum: number; fpsDen: number; totalFrames: number; durationMs: number;
  clips: ReviewViewerClip[];
  counts: { clips: number; missing: number; annotations: number; openBlocking: number; approved: number; rejected: number; needsRecheck: number; findings: number };
  markers: Array<{ id: string; kind: 'annotation' | 'finding' | 'decision'; timecodeFrame: number; timecodeSeconds: number; clipOrder: number | null; clipTitle: string; label: string; severity: 'high' | 'medium' | 'low' | 'info'; blocking: boolean; resolution: string | null }>;
}

/** Video-centric review view for one cut revision: clips with frame ranges, candidate versions for A/B, annotations, findings. */
export async function getVideoReviewView(
  db: DbExecutor, actor: Actor, projectId: string, cutRevisionId?: string,
): Promise<VideoReviewPayload> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const fromCut = await import('./cut-timeline.js');
  const rev = cutRevisionId ? await fromCut.getCutRevision(db, projectId, cutRevisionId) : await fromCut.getLatestCutRevision(db, projectId);
  if (!rev) throw new DomainError('VALIDATION_FAILED', '还没有保存粗剪版本，无法打开审片视图', { code: 'CUT_REVISION_REQUIRED' });
  const state = await getProjectReviewStateWithCollab(db, actor, projectId);
  const pro = await listProShots(db, actor, projectId);
  const clipMediaRows = await db.query<{ clip_id: string; media_object_id: string; source_kind: string; file_id: string | null }>(
    'SELECT ccm.clip_id, ccm.media_object_id, ccm.source_kind, mo.file_id FROM cut_clip_media ccm LEFT JOIN media_object mo ON mo.id = ccm.media_object_id WHERE ccm.project_id = ?', [projectId],
  ).catch(() => ({ rows: [] as Array<{ clip_id: string; media_object_id: string; source_kind: string; file_id: string | null }> }));
  const mediaByClip = new Map(clipMediaRows.rows.map((r) => [r.clip_id, r]));
  const annByShot = new Map<string, ReviewAnnotationWithResolution[]>();
  for (const a of state.annotations) {
    if (a.shotId) { const arr = annByShot.get(a.shotId) ?? []; arr.push(a); annByShot.set(a.shotId, arr); }
  }
  const annByCut = state.annotations.filter((a) => a.scope === 'cut' && a.cutRevisionId === rev.id);
  const decisionByShot = new Map<string, ReviewDecisionRecord>();
  for (const d of state.decisions) if (!decisionByShot.has(d.shotId)) decisionByShot.set(d.shotId, d);
  const summaryByShot = new Map<string, Record<string, unknown>>(state.shots.map((s) => [String(s.shotId), s]));
  const findings = await db.query<{ id: string; title: string; severity: string; status: string; category: string; shot_a_id: string | null; shot_b_id: string | null; shot_a_no: number | null; shot_b_no: number | null }>(
    'SELECT id, title, severity, status, category, shot_a_id, shot_b_id, shot_a_no, shot_b_no FROM continuity_finding WHERE project_id = ? ORDER BY created_at DESC LIMIT 200', [projectId],
  ).catch(() => ({ rows: [] as Array<{ id: string; title: string; severity: string; status: string; category: string; shot_a_id: string | null; shot_b_id: string | null; shot_a_no: number | null; shot_b_no: number | null }> }));
  const fpsNum = rev.fpsNum; const fpsDen = rev.fpsDen;
  const candFallbackRows = await db.query<{ id: string; file_id: string | null }>(
    "SELECT id, file_id FROM image_candidate WHERE project_id = ? AND status = 'ready' AND file_id IS NOT NULL", [projectId],
  ).catch(() => ({ rows: [] as Array<{ id: string; file_id: string | null }> }));
  const candFileById = new Map(candFallbackRows.rows.map((r) => [r.id, r.file_id]));
  const clips: ReviewViewerClip[] = [];
  const markers: VideoReviewPayload['markers'] = [];
  const claimedCutAnnIds = new Set<string>();
  for (const clip of rev.clips) {
    const m = mediaByClip.get(clip.id);
    const shotState = pro.shots.find((s) => s.shotId === clip.shotId);
    const versions = shotState ? shotState.candidates.filter((c) => c.status === 'ready' && c.fileId).map((c) => ({ candidateId: c.id, version: c.version, fileId: c.fileId!, mediaObjectId: c.mediaObjectId ?? '', adopted: c.reviewState === 'adopted', width: c.width ?? null, height: c.height ?? null })).sort((a, b) => b.version - a.version) : [];
    const adopted = versions.find((v) => v.adopted) ?? null;
    const latestDecision = decisionByShot.get(clip.shotId);
    const revSummary = summaryByShot.get(clip.shotId) as { needsRecheck?: boolean; adoptionId?: string | null } | undefined;
    let reviewStatus: ReviewViewerClip['reviewStatus'] = 'unreviewed';
    if (latestDecision) {
      if (latestDecision.stale || revSummary?.needsRecheck) reviewStatus = 'needs_recheck';
      else reviewStatus = latestDecision.decision === 'approved' ? 'approved' : 'rejected';
    }
    const cutAnnsHere = annByCut.filter((a) => {
      const af = Math.min(Math.max(0, rev.totalFrames - 1), a.sequenceFrame ?? 0);
      return af >= clip.targetInFrame && af < clip.targetOutFrame;
    });
    for (const ca of cutAnnsHere) claimedCutAnnIds.add(ca.id);
    const anns = [...(annByShot.get(clip.shotId) ?? []), ...cutAnnsHere].map((a) => ({ id: a.id, body: a.body, blocking: a.blocking, sequenceFrame: a.sequenceFrame, sourceFrame: a.sourceFrame, candidateId: a.candidateId, candidateVersion: a.candidateVersion, authorDisplayName: a.authorDisplayName ?? a.authorUsername ?? '成员', resolution: a.resolution, replyCount: a.replyCount, stale: a.stale, createdAt: a.createdAt }));
    const shotFindings = findings.rows.filter((f) => f.shot_a_id === clip.shotId || f.shot_b_id === clip.shotId).map((f) => ({ id: f.id, title: f.title, severity: f.severity, status: f.status, category: f.category }));
    clips.push({
      clipOrder: clip.clipOrder, shotId: clip.shotId, shotNo: clip.shotNo, title: clip.title, clipId: clip.id,
      targetInFrame: clip.targetInFrame, targetOutFrame: clip.targetOutFrame, durationFrames: clip.durationFrames,
      sourceInFrame: clip.inFrame, sourceOutFrame: clip.outFrame, holdFrames: clip.holdFrames,
      mediaObjectId: m?.media_object_id ?? null,
      fileId: m?.file_id ?? (clip.candidateId ? (candFileById.get(clip.candidateId) ?? null) : null),
      sourceKind: m?.source_kind ?? (clip.candidateId && candFileById.get(clip.candidateId) ? 'image' : null),
      status: (m?.file_id || (clip.candidateId && candFileById.get(clip.candidateId))) ? 'ready' : 'missing',
      versions, adoptedCandidateId: adopted?.candidateId ?? null, adoptedVersion: adopted?.version ?? null,
      reviewStatus, assignee: null, annotations: anns, findings: shotFindings,
    });
    // Markers for clip timeline.
    for (const a of anns) {
      const localFrame = typeof a.sequenceFrame === 'number' ? a.sequenceFrame : (typeof a.sourceFrame === 'number' ? clip.targetInFrame + Math.min(clip.durationFrames - 1, Math.max(0, a.sourceFrame - clip.inFrame)) : clip.targetInFrame);
      markers.push({ id: a.id, kind: 'annotation', timecodeFrame: localFrame, timecodeSeconds: Math.round((localFrame * fpsDen / fpsNum) * 100) / 100, clipOrder: clip.clipOrder, clipTitle: clip.title, label: a.body.slice(0, 60), severity: a.blocking ? 'high' : 'info', blocking: a.blocking, resolution: a.resolution });
    }
    for (const f of shotFindings) {
      markers.push({ id: f.id, kind: 'finding', timecodeFrame: clip.targetInFrame, timecodeSeconds: Math.round((clip.targetInFrame * fpsDen / fpsNum) * 100) / 100, clipOrder: clip.clipOrder, clipTitle: clip.title, label: f.title, severity: f.severity === 'high' ? 'high' : f.severity === 'medium' ? 'medium' : 'low', blocking: false, resolution: f.status });
    }
  }
  for (const a of annByCut) {
    if (claimedCutAnnIds.has(a.id)) continue;
    const frame = Math.min(Math.max(0, rev.totalFrames - 1), a.sequenceFrame ?? 0);
    const clip = clips.find((c) => frame >= c.targetInFrame && frame < c.targetOutFrame) ?? null;
    markers.push({ id: a.id, kind: 'annotation', timecodeFrame: frame, timecodeSeconds: Math.round((frame * fpsDen / fpsNum) * 100) / 100, clipOrder: clip?.clipOrder ?? null, clipTitle: clip?.title ?? '', label: a.body.slice(0, 60), severity: a.blocking ? 'high' : 'info', blocking: a.blocking, resolution: a.resolution });
  }
  const durationMs = Math.round((rev.totalFrames * 1000 * fpsDen) / fpsNum);
  return {
    projectId, revisionId: rev.id, revisionNo: rev.revisionNo, fpsNum, fpsDen, totalFrames: rev.totalFrames, durationMs,
    clips, markers,
    counts: {
      clips: clips.length, missing: clips.filter((c) => c.status === 'missing').length,
      annotations: state.annotations.length, openBlocking: state.counts.openBlocking,
      approved: clips.filter((c) => c.reviewStatus === 'approved').length,
      rejected: clips.filter((c) => c.reviewStatus === 'rejected').length,
      needsRecheck: clips.filter((c) => c.reviewStatus === 'needs_recheck').length,
      findings: findings.rows.length,
    },
  };
}

export interface CutVersionCompare {
  baseRevisionNo: number; targetRevisionNo: number; baseRevisionId: string; targetRevisionId: string;
  sameTotalFrames: boolean; baseTotalFrames: number; targetTotalFrames: number;
  changedClips: Array<{ shotId: string; shotNo: number; title: string; baseClip: { order: number; mediaObjectId: string | null; durationFrames: number; candidateId: string | null } | null; targetClip: { order: number; mediaObjectId: string | null; durationFrames: number; candidateId: string | null } | null; change: 'added' | 'removed' | 'replaced_media' | 'timing_changed' | 'moved' | 'unchanged' }>;
  cueDelta: { base: number; target: number; changed: number };
}

/** Compares two cut revisions (video version compare) by clip media + timing. */
export async function compareCutVersions(db: DbExecutor, actor: Actor, projectId: string, baseRevisionId: string, targetRevisionId: string): Promise<CutVersionCompare> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const fromCut = await import('./cut-timeline.js');
  const base = await fromCut.getCutRevision(db, projectId, baseRevisionId);
  const target = await fromCut.getCutRevision(db, projectId, targetRevisionId);
  const mediaRows = await db.query<{ clip_id: string; media_object_id: string }>('SELECT clip_id, media_object_id FROM cut_clip_media WHERE project_id = ?', [projectId]).catch(() => ({ rows: [] as Array<{ clip_id: string; media_object_id: string }> }));
  const mediaByClip = new Map(mediaRows.rows.map((r) => [r.clip_id, r.media_object_id]));
  const keyOf = (c: CutRevisionRecord['clips'][number]) => c.shotId + ':' + c.clipOrder;
  const baseMap = new Map(base.clips.map((c) => [c.shotId, c]));
  const targetMap = new Map(target.clips.map((c) => [c.shotId, c]));
  const changed: CutVersionCompare['changedClips'] = [];
  const allShotIds = new Set([...baseMap.keys(), ...targetMap.keys()]);
  for (const sid of allShotIds) {
    const bc = baseMap.get(sid) ?? null; const tc = targetMap.get(sid) ?? null;
    const b = bc ? { order: bc.clipOrder, mediaObjectId: mediaByClip.get(bc.id) ?? null, durationFrames: bc.durationFrames, candidateId: bc.candidateId } : null;
    const t = tc ? { order: tc.clipOrder, mediaObjectId: mediaByClip.get(tc.id) ?? null, durationFrames: tc.durationFrames, candidateId: tc.candidateId } : null;
    let change: CutVersionCompare['changedClips'][number]['change'] = 'unchanged';
    if (!b) change = 'added';
    else if (!t) change = 'removed';
    else if (b.mediaObjectId !== t.mediaObjectId || b.candidateId !== t.candidateId) change = 'replaced_media';
    else if (b.durationFrames !== t.durationFrames) change = 'timing_changed';
    else if (b.order !== t.order) change = 'moved';
    changed.push({ shotId: sid, shotNo: tc?.shotNo ?? bc?.shotNo ?? 0, title: tc?.title ?? bc?.title ?? '', baseClip: b, targetClip: t, change });
  }
  const cueChanged = Math.abs(target.cues.length - base.cues.length);
  void keyOf;
  return {
    baseRevisionNo: base.revisionNo, targetRevisionNo: target.revisionNo, baseRevisionId: base.id, targetRevisionId: target.id,
    sameTotalFrames: base.totalFrames === target.totalFrames, baseTotalFrames: base.totalFrames, targetTotalFrames: target.totalFrames,
    changedClips: changed.filter((c) => c.change !== 'unchanged'), cueDelta: { base: base.cues.length, target: target.cues.length, changed: cueChanged },
  };
}
