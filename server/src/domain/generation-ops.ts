import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { forceCancelJobLocal, getJobRecord, enqueueJob, nudgeJobsDueNow, notifyWorkerWake } from './jobs.js';
import { getImageGeneration, listImageGenerations } from './image-generation.js';
import { readGenerationStatus } from './agent-harness.js';
import { runPaidGeneration } from './agent-actions.js';
import { normalizeVideoRatio } from './video-ratio.js';
import { settleBatchNodeForJob } from './batch-run.js';
import { createVideoAdapter } from '../adapters/video.js';
import type { MediaStore } from '../media/store.js';
import type { SecretBox } from '../secrets.js';

/**
 * Unified cancellation / retry / record-dismissal operations for generation tasks and their
 * chat confirmation cards.
 *
 * Invariants:
 *  - Never call forceCancelJobLocal / runPaidGeneration inside db.transaction (SQLite serializes
 *    on one connection; nested transactions would deadlock). Each helper opens its own boundary.
 *  - Cancelling is idempotent and works for EVERY non-terminal job state (queued, submitting,
 *    accepted, acceptance_unknown, collecting) via forceCancelJobLocal.
 *  - Dismissing ("删除记录") always cancels linked non-terminal background jobs first so deleting a
 *    card can never leave an invisible paid job running, then records a soft-hide row in
 *    generation_dismissal (append-only billing/audit/ledger rows are never deleted).
 */

function isoOf(v: string | Date): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

export function parseRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const p = JSON.parse(raw) as unknown;
      return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
    } catch { return {}; }
  }
  return {};
}

export interface CancelTargetsInput {
  generationId?: string | undefined;
  jobId?: string | undefined;
  actionId?: string | undefined;
  reason?: string | undefined;
}

export interface CancelTargetsResult {
  cancelled: boolean;
  cancelledJobIds: string[];
  generationIds: string[];
  jobIds: string[];
  actionIds: string[];
  status?: Record<string, unknown>;
}

/** Best-effort upstream cancellation for remote video jobs (never blocks local cancellation). */
export async function cancelUpstreamBestEffort(db: Database, box: SecretBox | undefined, jobIds: string[]): Promise<void> {
  if (!box) return;
  for (const cid of [...new Set(jobIds)]) {
    try {
      const rec = await getJobRecord(db, cid).catch(() => null);
      if (!rec || !rec.remoteId || !rec.channelId || !rec.kind.startsWith('video')) continue;
      const adapter = createVideoAdapter({ database: db, secretBox: box });
      if (adapter.cancel) {
        await adapter.cancel(rec.remoteId, { jobId: rec.id, channelId: rec.channelId, payload: rec.payload }).catch(() => undefined);
      }
    } catch { /* local cancel already persisted */ }
  }
}

/** Collects (generationIds, jobIds) linked to one confirmation card. */
async function collectActionTargets(db: DbExecutor, projectId: string, actionId: string): Promise<{ generationIds: Set<string>; jobIds: Set<string>; found: boolean }> {
  const r = await db.query<{ id: string; status: string; result_json: unknown }>(
    'SELECT id, status, result_json FROM agent_action_request WHERE id = ? AND project_id = ? LIMIT 1',
    [actionId, projectId],
  );
  const row = r.rows[0];
  const generationIds = new Set<string>();
  const jobIds = new Set<string>();
  if (!row) return { generationIds, jobIds, found: false };
  const res = parseRecord(row.result_json);
  if (typeof res.generationId === 'string' && res.generationId) generationIds.add(res.generationId);
  if (typeof res.jobId === 'string' && res.jobId) jobIds.add(res.jobId);
  return { generationIds, jobIds, found: true };
}

/** Finds confirmation card IDs in this project whose result_json points at given generationId / jobId. */
export async function findActionIdsByTargets(
  db: DbExecutor,
  projectId: string,
  generationIds: Iterable<string>,
  jobIds: Iterable<string>,
): Promise<string[]> {
  const gSet = new Set(generationIds);
  const jSet = new Set(jobIds);
  if (gSet.size === 0 && jSet.size === 0) return [];
  const rows = await db.query<{ id: string; result_json: unknown }>(
    'SELECT id, result_json FROM agent_action_request WHERE project_id = ? ORDER BY created_at DESC LIMIT 300',
    [projectId],
  );
  const out: string[] = [];
  for (const r of rows.rows) {
    const res = parseRecord(r.result_json);
    if (typeof res.generationId === 'string' && gSet.has(res.generationId)) out.push(r.id);
    else if (typeof res.jobId === 'string' && jSet.has(res.jobId)) out.push(r.id);
  }
  return out;
}

/** Core helper: cancels one image_generation (all non-ready candidates' jobs) and/or one job. */
export async function cancelGenerationCore(
  db: Database,
  projectId: string,
  input: { generationId?: string | undefined; jobId?: string | undefined; reason: string },
): Promise<{ cancelledJobIds: string[] }> {
  const cancelledJobIds: string[] = [];
  const nowIso = new Date().toISOString();
  if (input.generationId) {
    const rows = await db.query<{ job_id: string | null; status: string }>(
      "SELECT job_id, status FROM image_candidate WHERE generation_id = ? AND project_id = ?",
      [input.generationId, projectId],
    );
    if (rows.rows.length === 0) {
      // Also verify image_generation exists in project (may have 0 candidates yet)
      const g = await db.query<{ id: string }>('SELECT id FROM image_generation WHERE id = ? AND project_id = ? LIMIT 1', [input.generationId, projectId]);
      if (!g.rows[0]) throw new DomainError('NOT_FOUND', 'image generation not found', { generationId: input.generationId });
    }
    for (const c of rows.rows) {
      if (c.job_id && c.status !== 'ready') {
        const j = await forceCancelJobLocal(db, { projectId, jobId: c.job_id, reason: input.reason }).catch(() => null);
        if (j) cancelledJobIds.push(j.id);
      }
    }
    await db.query(
      "UPDATE image_generation SET status = CASE WHEN EXISTS (SELECT 1 FROM image_candidate WHERE generation_id = ? AND status = 'ready') THEN 'partial' ELSE 'failed' END, error_code = 'CANCELLED', completed_at = COALESCE(completed_at, ?) WHERE id = ? AND project_id = ?",
      [input.generationId, nowIso, input.generationId, projectId],
    );
  }
  if (input.jobId) {
    // Tolerant of already-purged job rows: legacy cards pointing at cleaned-up jobs can still be cancelled/closed cleanly.
    const j = await forceCancelJobLocal(db, { projectId, jobId: input.jobId, reason: input.reason }).catch(() => null);
    if (j) cancelledJobIds.push(j.id);
  }
  for (const jid of [...new Set(cancelledJobIds)]) {
    await settleBatchNodeForJob(db, { jobId: jid }).catch(() => undefined);
  }
  return { cancelledJobIds: [...new Set(cancelledJobIds)] };
}

export async function cancelGenerationTargets(
  db: Database,
  actor: Actor,
  projectId: string,
  input: CancelTargetsInput,
  options: { secretBox?: SecretBox | undefined; conversationId?: string | undefined } = {},
): Promise<CancelTargetsResult> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const generationIds = new Set<string>();
  const jobIds = new Set<string>();
  let actionIds: string[] = [];
  const reason = input.reason?.trim() || '用户在对话卡片取消了本次生成';

  if (input.actionId) {
    const collected = await collectActionTargets(db, projectId, input.actionId);
    if (!collected.found) throw new DomainError('NOT_FOUND', '确认单不存在或不属于该项目', { actionId: input.actionId });
    for (const g of collected.generationIds) generationIds.add(g);
    for (const j of collected.jobIds) jobIds.add(j);
    actionIds = [input.actionId];
    const nowIso = new Date().toISOString();
    await db.query(
      "UPDATE agent_action_request SET status = 'cancelled', updated_at = ? WHERE id = ? AND project_id = ? AND status IN ('pending', 'executing')",
      [nowIso, input.actionId, projectId],
    );
  }
  if (input.generationId) generationIds.add(input.generationId);
  if (input.jobId) jobIds.add(input.jobId);
  if (generationIds.size === 0 && jobIds.size === 0 && actionIds.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'generationId、jobId 或 actionId 至少提供一个');
  }

  const cancelledJobIds: string[] = [];
  for (const gid of generationIds) {
    const res = await cancelGenerationCore(db, projectId, { generationId: gid, reason });
    cancelledJobIds.push(...res.cancelledJobIds);
  }
  for (const jid of jobIds) {
    const res = await cancelGenerationCore(db, projectId, { jobId: jid, reason });
    cancelledJobIds.push(...res.cancelledJobIds);
  }
  await cancelUpstreamBestEffort(db, options.secretBox, cancelledJobIds);

  // Mirror cancellation status into the confirmation card's status when it has no other running target
  if (actionIds.length > 0) {
    const nowIso = new Date().toISOString();
    const marks = actionIds.map(() => '?').join(', ');
    await db.query(
      "UPDATE agent_action_request SET status = 'cancelled', updated_at = ? WHERE id IN (" + marks + ") AND status IN ('executed', 'executing', 'pending')",
      [nowIso, ...actionIds],
    );
  }


  let status: Record<string, unknown> | undefined;
  const firstGen = generationIds.values().next().value as string | undefined;
  const firstJob = jobIds.values().next().value as string | undefined;
  if (firstGen) status = await readGenerationStatus(db, actor, projectId, { generationId: firstGen });
  else if (firstJob) status = await readGenerationStatus(db, actor, projectId, { jobId: firstJob });

  return {
    cancelled: true,
    cancelledJobIds: [...new Set(cancelledJobIds)],
    generationIds: [...generationIds],
    jobIds: [...jobIds],
    actionIds,
    ...(status ? { status } : {}),
  };
}

/** Persists the latest generationId/jobId into confirmation card result_json so remounts never revert to old IDs. */
export async function persistRetriedTargetOnActions(
  db: DbExecutor,
  projectId: string,
  input: { actionId?: string | undefined; previousGenerationId?: string | undefined; previousJobId?: string | undefined; kind: 'image' | 'video'; generationId?: string | undefined; jobId?: string | undefined },
): Promise<string[]> {
  let targets: string[] = input.actionId ? [input.actionId] : [];
  if (targets.length === 0) {
    targets = await findActionIdsByTargets(
      db,
      projectId,
      input.previousGenerationId ? [input.previousGenerationId] : [],
      input.previousJobId ? [input.previousJobId] : [],
    );
  }
  if (targets.length === 0) return [];
  const nowIso = new Date().toISOString();
  for (const id of targets) {
    const rows = await db.query<{ result_json: unknown }>('SELECT result_json FROM agent_action_request WHERE id = ? AND project_id = ? LIMIT 1', [id, projectId]);
    if (!rows.rows[0]) continue;
    const prev = parseRecord(rows.rows[0].result_json);
    const history = Array.isArray(prev.previousTargetIds) ? prev.previousTargetIds.filter((x): x is string => typeof x === 'string').slice(-8) : [];
    if (input.previousJobId && !history.includes(input.previousJobId)) history.push(input.previousJobId);
    if (input.previousGenerationId && !history.includes(input.previousGenerationId)) history.push(input.previousGenerationId);
    const next: Record<string, unknown> = {
      ...prev,
      kind: input.kind,
      retriedAt: nowIso,
      previousTargetIds: history,
    };
    delete next.fileId;
    delete next.error;
    if (input.kind === 'image') {
      next.generationId = input.generationId ?? prev.generationId;
      delete next.jobId;
      if (input.generationId) next.status = 'pending';
    } else {
      next.jobId = input.jobId ?? prev.jobId;
      delete next.generationId;
      next.state = 'queued';
    }
    await db.query(
      'UPDATE agent_action_request SET status = ?, result_json = ?, error_message = NULL, updated_at = ? WHERE id = ? AND project_id = ?',
      ['executed', JSON.stringify(next), nowIso, id, projectId],
    );
  }
  return targets;
}

export async function retryGenerationTargets(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { generationId?: string | undefined; jobId?: string | undefined; actionId?: string | undefined },
  options: { mediaStore?: MediaStore; secretBox?: SecretBox } = {},
): Promise<{ retried: true; kind: string; generationId?: string; jobId?: string; actionIds: string[] }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  let generationId = input.generationId;
  let jobId = input.jobId;
  if (input.actionId && !generationId && !jobId) {
    const collected = await collectActionTargets(db, projectId, input.actionId);
    if (!collected.found) throw new DomainError('NOT_FOUND', '确认单不存在或不属于该项目', { actionId: input.actionId });
    generationId = collected.generationIds.values().next().value as string | undefined;
    jobId = collected.jobIds.values().next().value as string | undefined;
    // If the confirmation card itself never produced a job/generation (it failed before submit), re-run its original args.
    if (!generationId && !jobId) {
      const rows = await db.query<{ tool_name: string; args_json: unknown }>('SELECT tool_name, args_json FROM agent_action_request WHERE id = ? AND project_id = ? LIMIT 1', [input.actionId, projectId]);
      const row = rows.rows[0];
      if (!row || (row.tool_name !== 'generate_image' && row.tool_name !== 'generate_video')) {
        throw new DomainError('VALIDATION_FAILED', '该确认单没有可重试的后台生成任务');
      }
      const args = parseRecord(row.args_json);
      const result = await runPaidGeneration(db, actor, projectId, row.tool_name, args, options.mediaStore);
      if (row.tool_name === 'generate_image' && typeof result.generationId === 'string') generationId = result.generationId;
      if (row.tool_name === 'generate_video' && typeof result.jobId === 'string') jobId = result.jobId;
      notifyWorkerWake();
      if (generationId) {
        const actionIds = await persistRetriedTargetOnActions(db, projectId, {
          actionId: input.actionId, kind: 'image', generationId,
        });
        return { retried: true, kind: 'image', generationId, actionIds };
      }
      if (jobId) {
        const actionIds = await persistRetriedTargetOnActions(db, projectId, {
          actionId: input.actionId, kind: 'video', jobId,
        });
        return { retried: true, kind: 'video', jobId, actionIds };
      }
      throw new DomainError('INTERNAL_ERROR', '重新提交未返回任务 ID');
    }
  }

  // Fallback helper: when the old job/generation row has been purged from the DB, re-run the card's original args.
  const rerunFromActionArgs = async (expectedTool: 'generate_image' | 'generate_video'): Promise<{ retried: true; kind: string; generationId?: string; jobId?: string; actionIds: string[] } | null> => {
    if (!input.actionId) return null;
    const rows = await db.query<{ tool_name: string; args_json: unknown }>('SELECT tool_name, args_json FROM agent_action_request WHERE id = ? AND project_id = ? LIMIT 1', [input.actionId, projectId]);
    const row = rows.rows[0];
    if (!row || row.tool_name !== expectedTool) return null;
    const args = parseRecord(row.args_json);
    const result = await runPaidGeneration(db, actor, projectId, expectedTool, args, options.mediaStore);
    notifyWorkerWake();
    if (expectedTool === 'generate_image' && typeof result.generationId === 'string') {
      const actionIds = await persistRetriedTargetOnActions(db, projectId, { actionId: input.actionId, previousGenerationId: generationId, kind: 'image', generationId: result.generationId });
      return { retried: true, kind: 'image', generationId: result.generationId, actionIds };
    }
    if (expectedTool === 'generate_video' && typeof result.jobId === 'string') {
      const actionIds = await persistRetriedTargetOnActions(db, projectId, { actionId: input.actionId, previousJobId: jobId, kind: 'video', jobId: result.jobId });
      return { retried: true, kind: 'video', jobId: result.jobId, actionIds };
    }
    return null;
  };

  if (generationId) {
    const rows = await db.query<{ operation: string; prompt: string; negative_prompt: string; params: unknown; reference_ids: unknown; candidate_count: number | string; model_id: string; project_id: string }>(
      'SELECT operation, prompt, negative_prompt, params, reference_ids, candidate_count, model_id, project_id FROM image_generation WHERE id = ? AND project_id = ? LIMIT 1',
      [generationId, projectId],
    );
    const g = rows.rows[0];
    if (!g) {
      const fb = await rerunFromActionArgs('generate_image');
      if (fb) return fb;
      throw new DomainError('NOT_FOUND', 'image generation not found', { generationId });
    }
    await getImageGeneration(db, actor, projectId, generationId).catch(() => undefined);
    const paramsObj = parseRecord(g.params);
    const rawRef = typeof g.reference_ids === 'string' ? (() => { try { return JSON.parse(g.reference_ids) as unknown; } catch { return []; } })() : g.reference_ids;
    const refIds = Array.isArray(rawRef) ? rawRef.filter((x): x is string => typeof x === 'string') : [];
    const rawArgs: Record<string, unknown> = {
      prompt: g.prompt,
      modelId: g.model_id,
      candidates: Number(g.candidate_count) || 1,
    };
    if (refIds.length > 0) rawArgs.referenceMediaIds = refIds;
    if (typeof paramsObj.size === 'string') rawArgs.size = paramsObj.size;
    if (g.negative_prompt) rawArgs.negativePrompt = g.negative_prompt;
    const result = await runPaidGeneration(db, actor, projectId, 'generate_image', rawArgs, options.mediaStore);
    const newGenId = typeof result.generationId === 'string' ? result.generationId : undefined;
    notifyWorkerWake();
    const actionIds = newGenId
      ? await persistRetriedTargetOnActions(db, projectId, {
          ...(input.actionId ? { actionId: input.actionId } : {}),
          previousGenerationId: generationId, kind: 'image', generationId: newGenId,
        })
      : [];
    return { retried: true, kind: 'image', ...(newGenId ? { generationId: newGenId } : {}), actionIds };
  }

  if (jobId) {
    const job = await getJobRecord(db, jobId).catch(() => null);
    if (!job) {
      const fb = await rerunFromActionArgs('generate_video');
      if (fb) return fb;
      throw new DomainError('NOT_FOUND', 'job not found', { jobId });
    }
    if (job.projectId !== projectId) throw new DomainError('NOT_FOUND', 'job not found in this project', { jobId });
    // If the job is still running and the user clicked retry, cancel the old one first so two paid runs don't race.
    if (!['succeeded', 'failed', 'rejected', 'cancelled', 'expired'].includes(job.state)) {
      await forceCancelJobLocal(db, { projectId, jobId, reason: '重新生成前取消旧任务' }).catch(() => undefined);
    }
    if (job.kind.startsWith('local.')) {
      // Local ffmpeg tasks are never claimed by vendor Worker; re-run locally via ffmpeg.
      if (!options.mediaStore) throw new DomainError('INTERNAL_ERROR', '媒体存储服务未就绪，无法重跑本地任务');
      const { retryLocalVideoJob } = await import('./video-edit.js');
      const localRetried = await retryLocalVideoJob(db, actor, projectId, jobId, { mediaStore: options.mediaStore });
      const actionIds = await persistRetriedTargetOnActions(db, projectId, {
        ...(input.actionId ? { actionId: input.actionId } : {}),
        previousJobId: jobId, kind: 'video', jobId: localRetried.jobId,
      });
      return { retried: true, kind: 'video', jobId: localRetried.jobId, actionIds };
    }
    // Legacy video jobs enqueued before ratio support have no payload.ratio (which defaulted to
    // adaptive 4:7 on H3). Backfill from linked action args or project.aspect on retry.
    const retryPayload: Record<string, unknown> = { ...job.payload };
    const isVideoPayload = job.kind.startsWith('video.') || (typeof retryPayload.operation === 'string' && retryPayload.operation.startsWith('video.'));
    if (isVideoPayload && !normalizeVideoRatio(retryPayload.ratio) && !normalizeVideoRatio(retryPayload.aspectRatio)) {
      const linkedActionIds = await findActionIdsByTargets(db, projectId, [], [jobId]).catch(() => [] as string[]);
      if (linkedActionIds.length > 0) {
        const aRows = await db.query<{ args_json: unknown }>('SELECT args_json FROM agent_action_request WHERE id = ? LIMIT 1', [linkedActionIds[0]]).catch(() => ({ rows: [] as Array<{ args_json: unknown }> }));
        const aArgs = aRows.rows[0] ? parseRecord(aRows.rows[0].args_json) : {};
        const fromArgs = normalizeVideoRatio(aArgs.ratio ?? aArgs.aspectRatio);
        if (fromArgs) retryPayload.ratio = fromArgs;
      }
      if (!normalizeVideoRatio(retryPayload.ratio)) {
        const pRows = await db.query<{ aspect: string | null }>('SELECT aspect FROM project WHERE id = ? LIMIT 1', [projectId]).catch(() => ({ rows: [] as Array<{ aspect: string | null }> }));
        retryPayload.ratio = normalizeVideoRatio(pRows.rows[0]?.aspect) ?? '16:9';
      }
    }
    const enq = await enqueueJob(db, {
      projectId,
      kind: job.kind,
      idempotencyKey: 'retry-' + jobId.slice(0, 16) + '-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4),
      ...(job.channelId ? { channelId: job.channelId } : {}),
      payload: retryPayload,
    });
    notifyWorkerWake();
    await nudgeJobsDueNow(db, { jobIds: [enq.job.id], minAgeMs: 0 }).catch(() => []);
    const actionIds = await persistRetriedTargetOnActions(db, projectId, {
      ...(input.actionId ? { actionId: input.actionId } : {}),
      previousJobId: jobId, kind: 'video', jobId: enq.job.id,
    });
    return { retried: true, kind: 'video', jobId: enq.job.id, actionIds };
  }

  throw new DomainError('VALIDATION_FAILED', 'generationId、jobId 或 actionId 必填其一');
}

export type DismissKind = 'action' | 'image_generation' | 'job';

/** Soft-hides task cards / generation records from user lists after cancelling any still-running linked jobs. */
export async function dismissGenerationRecords(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { actionIds?: string[] | undefined; generationIds?: string[] | undefined; jobIds?: string[] | undefined },
  options: { secretBox?: SecretBox } = {},
): Promise<{ dismissed: true; counts: { action: number; image_generation: number; job: number }; cancelledJobIds: string[] }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const actionSet = new Set((input.actionIds ?? []).filter(Boolean).slice(0, 200));
  const genSet = new Set((input.generationIds ?? []).filter(Boolean).slice(0, 200));
  const jobSet = new Set((input.jobIds ?? []).filter(Boolean).slice(0, 200));

  // Expand actionIds to their underlying jobs/gens so we cancel them too, and expand gen/job -> linked action cards.
  for (const aid of [...actionSet]) {
    const c = await collectActionTargets(db, projectId, aid);
    for (const g of c.generationIds) genSet.add(g);
    for (const j of c.jobIds) jobSet.add(j);
  }
  const extraActionIds = await findActionIdsByTargets(db, projectId, genSet, jobSet);
  for (const a of extraActionIds) actionSet.add(a);

  // 1) Cancel any non-terminal jobs attached to these records FIRST (outside any outer transaction).
  const cancelledJobIds: string[] = [];
  for (const gid of genSet) {
    const res = await cancelGenerationCore(db, projectId, { generationId: gid, reason: '用户删除了该任务记录（自动取消后台任务）' });
    cancelledJobIds.push(...res.cancelledJobIds);
  }
  for (const jid of jobSet) {
    const res = await cancelGenerationCore(db, projectId, { jobId: jid, reason: '用户删除了该任务记录（自动取消后台任务）' });
    cancelledJobIds.push(...res.cancelledJobIds);
  }
  await cancelUpstreamBestEffort(db, options.secretBox, cancelledJobIds);

  // 2) Mark cancelled confirmation requests cancelled (best effort, non-fatal).
  const nowIso = new Date().toISOString();
  for (const aid of actionSet) {
    await db.query(
      "UPDATE agent_action_request SET status = CASE WHEN status IN ('pending', 'executing') THEN 'cancelled' ELSE status END, updated_at = ? WHERE id = ? AND project_id = ?",
      [nowIso, aid, projectId],
    );
  }

  // 3) Insert soft-hide rows (ON CONFLICT DO NOTHING for idempotency).
  const insertOne = async (kind: DismissKind, targetId: string): Promise<void> => {
    await db.query(
      'INSERT INTO generation_dismissal (id, project_id, kind, target_id, dismissed_by, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, kind, target_id) DO NOTHING',
      [randomUUID(), projectId, kind, targetId, actor.userId, nowIso],
    );
  };
  for (const aid of actionSet) await insertOne('action', aid);
  for (const gid of genSet) await insertOne('image_generation', gid);
  for (const jid of jobSet) await insertOne('job', jid);

  return {
    dismissed: true,
    counts: { action: actionSet.size, image_generation: genSet.size, job: jobSet.size },
    cancelledJobIds: [...new Set(cancelledJobIds)],
  };
}

export interface DismissedSets {
  actionIds: string[];
  generationIds: string[];
  jobIds: string[];
}

export async function listDismissedTargetIds(db: DbExecutor, projectId: string): Promise<DismissedSets> {
  const rows = await db.query<{ kind: string; target_id: string }>(
    'SELECT kind, target_id FROM generation_dismissal WHERE project_id = ?',
    [projectId],
  );
  const out: DismissedSets = { actionIds: [], generationIds: [], jobIds: [] };
  for (const r of rows.rows) {
    if (r.kind === 'action') out.actionIds.push(r.target_id);
    else if (r.kind === 'image_generation') out.generationIds.push(r.target_id);
    else if (r.kind === 'job') out.jobIds.push(r.target_id);
  }
  return out;
}

export { listImageGenerations, isoOf };
