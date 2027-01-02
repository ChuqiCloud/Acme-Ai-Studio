import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { resolveRouteCapability } from './channels.js';
import { getBudgetSummary } from './budget.js';
import { adoptShotCandidate } from './shot-adoption.js';
import { saveShotImageRefRecord } from './image-refs.js';

/**
 * Multi-model side-by-side compare (多模型对比):
 * - User picks 2–4 configured image or video routes and ONE shared prompt (plus optional reference
 *   images / first frame, duration and aspect ratio).
 * - A single batch confirmation card (tool_name='model_compare_batch') lists each model's unit
 *   price and the total estimate; nothing is submitted until the human clicks approve once.
 * - On approval, slots are dispatched in parallel using each model's own verified route. Each slot
 *   tracks its own generationId/jobId, live status, produced file/mediaObjectId and optional rating.
 * - Adopt the winning slot into the target shot's adoption pointer (image candidate) or directly
 *   set as first-frame / reference without touching other shots.
 */

export interface CompareSlotInput {
  channelId: string;
  modelId: string;
  modelVersion?: string;
  operation?: string;
  region?: string;
  label?: string;
}

export interface CompareRouteCandidate {
  channelId: string; channelName: string; modelId: string; modelVersion: string; operation: string;
  region: string; kind: 'image' | 'video'; label: string; supportedOperations: string[];
  unitAmount: number; minimumCharge: number; currency: string; unit: string; rateVersion: string;
}

export interface ModelCompareSlotRecord {
  id: string; sessionId: string; projectId: string; slotIndex: number;
  channelId: string; modelId: string; modelVersion: string; operation: string; region: string; label: string;
  status: 'pending' | 'submitted' | 'ready' | 'failed' | 'cancelled';
  actionRequestId: string | null; generationId: string | null; jobId: string | null;
  candidateId: string | null; mediaObjectId: string | null; fileId: string | null;
  errorMessage: string; rating: number | null; note: string; adopted: boolean;
}

export interface ModelCompareSessionRecord {
  id: string; projectId: string; kind: 'image' | 'video';
  prompt: string; negativePrompt: string; referenceMediaIds: string[];
  ratio: string; durationSeconds: number; shotId: string | null;
  status: 'draft' | 'quoted' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  conversationId: string | null; quotedMinor: number;
  quote: Record<string, unknown>;
  slots: ModelCompareSlotRecord[];
  createdAt: string; updatedAt: string;
}

function parseJson(v: unknown, fb: unknown): any {
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return fb; } }
  return v ?? fb;
}
function iso(v: unknown): string { return v instanceof Date ? v.toISOString() : String(v ?? ''); }
function bool(v: unknown): boolean { return v === true || Number(v) === 1; }

/** Lists distinct verified/active image or video model routes for the comparison picker. */
export async function listCompareRoutes(db: DbExecutor, actor: Actor, projectId: string, kind: 'image' | 'video'): Promise<{ routes: CompareRouteCandidate[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const ops = kind === 'image' ? ['image.generate', 'image.reference'] : ['video.generate', 'video.firstFrame'];
  const rows = await db.query<{
    channel_id: string; model_id: string; model_version: string; region: string; operation: string; status: string;
    channel_name: string; rate_table_version: string | null;
  }>(
    "SELECT rc.channel_id, rc.model_id, rc.model_version, rc.region, rc.operation, rc.status, c.name AS channel_name, c.rate_table_version FROM route_capability rc JOIN provider_channel c ON c.id = rc.channel_id WHERE rc.status IN ('enabled', 'trial') AND c.status = 'active' ORDER BY c.name ASC, rc.model_id ASC, rc.operation ASC",
  );
  const byModel = new Map<string, CompareRouteCandidate>();
  for (const r of rows.rows) {
    if (!ops.includes(r.operation)) continue;
    try {
      const resolved = await resolveRouteCapability(db, { channelId: r.channel_id, modelId: r.model_id, modelVersion: r.model_version, operation: r.operation, region: r.region, projectId });
      const rv = resolved.rateVersion;
      const item = rv?.items.find((it) => it.operation === r.operation) ?? rv?.items[0];
      const key = r.model_id + '@' + (rv?.version ?? 'noratetable');
      let entry = byModel.get(key);
      if (!entry) {
        entry = {
          channelId: r.channel_id, channelName: r.channel_name, modelId: r.model_id, modelVersion: r.model_version,
          operation: r.operation, region: r.region, kind, label: r.model_id + '（' + r.channel_name + '）', supportedOperations: [],
          unitAmount: item?.unitAmount ?? 0, minimumCharge: item?.minimumCharge ?? 0,
          currency: rv?.currency ?? 'CNY', unit: item?.unit ?? (kind === 'image' ? 'image' : 'second'), rateVersion: rv?.version ?? '',
        };
        byModel.set(key, entry);
      }
      if (!entry.supportedOperations.includes(r.operation)) entry.supportedOperations.push(r.operation);
    } catch { /* skip route blocked by policy or unclassified */ }
  }
  return { routes: [...byModel.values()] };
}

export async function estimateCompareRoutes(db: DbExecutor, routes: CompareRouteCandidate[], selected: CompareRouteCandidate[], kind: 'image' | 'video', durationSeconds: number, hasReferences = false): Promise<{ slots: Array<{ route: CompareRouteCandidate; estimatedMinor: number; operation: string }>; totalMinor: number }> {
  void routes;
  const slots = selected.map((r) => {
    const op = kind === 'image'
      ? (hasReferences && r.supportedOperations.includes('image.reference') ? 'image.reference' : (r.supportedOperations.includes('image.generate') ? 'image.generate' : r.supportedOperations[0] || 'image.generate'))
      : (hasReferences && r.supportedOperations.includes('video.firstFrame') ? 'video.firstFrame' : (r.supportedOperations.includes('video.generate') ? 'video.generate' : r.supportedOperations[0] || 'video.generate'));
    const units = kind === 'image' ? 1 : (r.unit === 'second' ? durationSeconds : 1);
    const est = Math.max(r.minimumCharge, units * r.unitAmount);
    return { route: r, estimatedMinor: est, operation: op };
  });
  return { slots, totalMinor: slots.reduce((s, x) => s + x.estimatedMinor, 0) };
}

async function readSlots(db: DbExecutor, sessionId: string): Promise<ModelCompareSlotRecord[]> {
  const rows = await db.query<Record<string, unknown>>('SELECT * FROM model_compare_slot WHERE session_id = ? ORDER BY slot_index ASC', [sessionId]);
  return rows.rows.map(mapSlot);
}

function mapSlot(r: Record<string, unknown>): ModelCompareSlotRecord {
  return {
    id: String(r.id), sessionId: String(r.session_id), projectId: String(r.project_id), slotIndex: Number(r.slot_index),
    channelId: String(r.channel_id), modelId: String(r.model_id), modelVersion: String(r.model_version), operation: String(r.operation), region: String(r.region),
    label: String(r.label ?? ''), status: r.status as ModelCompareSlotRecord['status'],
    actionRequestId: (r.action_request_id as string | null) ?? null, generationId: (r.generation_id as string | null) ?? null, jobId: (r.job_id as string | null) ?? null,
    candidateId: (r.candidate_id as string | null) ?? null, mediaObjectId: (r.media_object_id as string | null) ?? null, fileId: (r.file_id as string | null) ?? null,
    errorMessage: String(r.error_message ?? ''), rating: r.rating === null || r.rating === undefined ? null : Number(r.rating),
    note: String(r.note ?? ''), adopted: bool(r.adopted),
  };
}

export async function getCompareSession(db: DbExecutor, actor: Actor, projectId: string, sessionId: string): Promise<ModelCompareSessionRecord> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<Record<string, unknown>>('SELECT * FROM model_compare_session WHERE id = ? AND project_id = ?', [sessionId, projectId]);
  const r = rows.rows[0];
  if (!r) throw new DomainError('NOT_FOUND', '对比任务不存在', { sessionId });
  // Refresh live status of submitted slots before returning so UI sees real-time progress
  await syncSlotStatuses(db, projectId, sessionId);
  const rows2 = await db.query<Record<string, unknown>>('SELECT * FROM model_compare_session WHERE id = ?', [sessionId]);
  const s = rows2.rows[0]!;
  const slots = await readSlots(db, sessionId);
  return {
    id: String(s.id), projectId: String(s.project_id), kind: s.kind as 'image' | 'video',
    prompt: String(s.prompt), negativePrompt: String(s.negative_prompt ?? ''), referenceMediaIds: parseJson(s.reference_media_ids, []) as string[],
    ratio: String(s.ratio ?? ''), durationSeconds: Number(s.duration_seconds ?? 5), shotId: (s.shot_id as string | null) ?? null,
    status: s.status as ModelCompareSessionRecord['status'], conversationId: (s.conversation_id as string | null) ?? null,
    quotedMinor: Number(s.quoted_minor ?? 0), quote: (parseJson(s.quote_json, {}) ?? {}) as Record<string, unknown>,
    slots, createdAt: iso(s.created_at), updatedAt: iso(s.updated_at),
  };
}

export async function listCompareSessions(db: DbExecutor, actor: Actor, projectId: string, limit = 12): Promise<{ sessions: ModelCompareSessionRecord[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<{ id: string }>('SELECT id FROM model_compare_session WHERE project_id = ? ORDER BY created_at DESC LIMIT ?', [projectId, Math.min(50, Math.max(1, limit))]);
  const out: ModelCompareSessionRecord[] = [];
  for (const r of rows.rows) out.push(await getCompareSession(db, actor, projectId, r.id));
  return { sessions: out };
}

/** Refreshes pending/submitted slots from image_generation / job / image_candidate tables (no model calls). */
export async function syncSlotStatuses(db: DbExecutor, projectId: string, sessionId: string): Promise<void> {
  const sessRows = await db.query<{ status: string }>('SELECT status FROM model_compare_session WHERE id = ? AND project_id = ?', [sessionId, projectId]);
  if (sessRows.rows[0]?.status === 'cancelled' || sessRows.rows[0]?.status === 'quoted') return;
  const slots = (await readSlots(db, sessionId)).filter((s) => s.status === 'submitted' || (s.status === 'pending' && (s.generationId || s.jobId)));
  for (const s of slots) {
    try {
      if (s.generationId) {
        const g = await db.query<{ status: string }>('SELECT status FROM image_generation WHERE id = ? AND project_id = ?', [s.generationId, projectId]);
        const st = g.rows[0]?.status;
        if (st === 'succeeded' || st === 'partial') {
          const cand = await db.query<{ id: string; media_object_id: string | null; file_id: string | null }>(
            "SELECT id, media_object_id, file_id FROM image_candidate WHERE generation_id = ? AND project_id = ? AND status = 'ready' AND file_id IS NOT NULL ORDER BY candidate_index ASC LIMIT 1",
            [s.generationId, projectId],
          );
          const c = cand.rows[0];
          if (c) {
            await db.query("UPDATE model_compare_slot SET status = 'ready', candidate_id = ?, media_object_id = ?, file_id = ?, updated_at = ? WHERE id = ?", [c.id, c.media_object_id, c.file_id, new Date().toISOString(), s.id]);
          } else if (st === 'partial') {
            await db.query("UPDATE model_compare_slot SET status = 'failed', error_message = '部分生成成功但无可用图片', updated_at = ? WHERE id = ?", [new Date().toISOString(), s.id]);
          }
        } else if (st === 'failed') {
          const err = await db.query<{ error_message: string | null }>('SELECT error_message FROM image_generation WHERE id = ?', [s.generationId]);
          await db.query("UPDATE model_compare_slot SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?", [err.rows[0]?.error_message || '图片生成失败', new Date().toISOString(), s.id]);
        }
      } else if (s.jobId) {
        const j = await db.query<{ state: string; error_message: string | null; result_ref: string | null }>('SELECT state, error_message, result_ref FROM job WHERE id = ? AND project_id = ?', [s.jobId, projectId]);
        const st = j.rows[0]?.state;
        if (st === 'succeeded') {
          const lin = await db.query<{ media_object_id: string | null; file_id: string | null }>('SELECT media_object_id, file_id FROM artifact_lineage WHERE job_id = ? LIMIT 1', [s.jobId]);
          let moId = lin.rows[0]?.media_object_id ?? null;
          let fId = lin.rows[0]?.file_id ?? null;
          if (!fId && j.rows[0]?.result_ref) {
            const key = String(j.rows[0].result_ref).replace(/^private:\/\//, '');
            const pf = await db.query<{ id: string }>('SELECT id FROM project_file WHERE storage_key = ? AND project_id = ? LIMIT 1', [key, projectId]);
            fId = pf.rows[0]?.id ?? null;
            if (fId) {
              const mo = await db.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ? AND project_id = ? LIMIT 1', [fId, projectId]);
              moId = mo.rows[0]?.id ?? null;
            }
          }
          await db.query("UPDATE model_compare_slot SET status = 'ready', media_object_id = ?, file_id = ?, updated_at = ? WHERE id = ?", [moId, fId, new Date().toISOString(), s.id]);
        } else if (['failed', 'rejected', 'expired', 'cancelled'].includes(String(st))) {
          await db.query("UPDATE model_compare_slot SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?", [j.rows[0]?.error_message || '视频任务失败（' + st + '）', new Date().toISOString(), s.id]);
        }
      }
    } catch { /* keep polling on next read */ }
  }
  // Aggregate session status
  const all = await readSlots(db, sessionId);
  const nonPending = all.filter((s) => s.status !== 'pending');
  let nextStatus: string | null = null;
  if (all.some((s) => s.status === 'submitted')) nextStatus = 'running';
  else if (all.length > 0 && all.every((s) => s.status === 'ready')) nextStatus = 'completed';
  else if (all.length > 0 && all.some((s) => s.status === 'ready') && all.every((s) => s.status === 'ready' || s.status === 'failed')) nextStatus = 'partial';
  else if (all.length > 0 && all.some((s) => s.status === 'cancelled') && all.every((s) => s.status === 'ready' || s.status === 'failed' || s.status === 'cancelled')) nextStatus = all.some((s) => s.status === 'ready') ? 'partial' : 'cancelled';
  else if (all.length > 0 && all.every((s) => s.status === 'failed' || s.status === 'cancelled')) nextStatus = 'failed';
  else if (nonPending.length > 0) nextStatus = 'running';
  if (nextStatus) {
    await db.query('UPDATE model_compare_session SET status = ?, updated_at = ? WHERE id = ? AND status IN (?, ?, ?, ?)', [nextStatus, new Date().toISOString(), sessionId, 'running', 'completed', 'partial', 'failed']).catch(async () => {
      await db.query('UPDATE model_compare_session SET status = ?, updated_at = ? WHERE id = ?', [nextStatus, new Date().toISOString(), sessionId]);
    });
  }
}

export interface CreateCompareInput {
  kind: 'image' | 'video'; prompt: string; negativePrompt?: string;
  referenceMediaIds?: string[]; ratio?: string; durationSeconds?: number; shotId?: string | null;
  models: CompareSlotInput[]; conversationId?: string | null;
}

export async function prepareCompareBatch(
  db: Database, actor: Actor, projectId: string, input: CreateCompareInput,
  deps: { createActionRequest: (db: Database, i: { conversationId: string; projectId: string; actorUserId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ id: string; title: string; summary: string }>; ensureConversationId: () => Promise<string> },
): Promise<{ session: ModelCompareSessionRecord; actionRequest: { id: string; title: string; summary: string }; autoApproved: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const prompt = input.prompt.trim().slice(0, 4000);
  if (!prompt) throw new DomainError('VALIDATION_FAILED', '对比提示词不能为空');
  if (!Array.isArray(input.models) || input.models.length < 2 || input.models.length > 4) {
    throw new DomainError('VALIDATION_FAILED', '多模型对比需选择 2 到 4 个模型', { code: 'COMPARE_MODEL_COUNT' });
  }
  const { routes } = await listCompareRoutes(db, actor, projectId, input.kind);
  const durationSeconds = Math.min(15, Math.max(1, Math.round(input.durationSeconds ?? 5)));
  const selected: CompareRouteCandidate[] = [];
  for (const m of input.models) {
    const found = routes.find((r) => r.channelId === m.channelId && r.modelId === m.modelId);
    if (!found) throw new DomainError('VALIDATION_FAILED', '模型「' + m.modelId + '」当前不可用（未启用、协议不支持或超出项目出境策略）', { code: 'COMPARE_ROUTE_UNAVAILABLE', modelId: m.modelId });
    selected.push({ ...found, modelVersion: m.modelVersion || found.modelVersion });
  }
  const estimate = await estimateCompareRoutes(db, routes, selected, input.kind, durationSeconds, (input.referenceMediaIds ?? []).length > 0);
  const budget = await getBudgetSummary(db, projectId).catch(() => null);
  if (budget && budget.budgetLimit > 0 && budget.available < estimate.totalMinor) {
    throw new DomainError('FORBIDDEN', '项目剩余预算 ¥' + (budget.available / 100).toFixed(2) + ' 不足以覆盖本次对比预估 ¥' + (estimate.totalMinor / 100).toFixed(2) + '（' + estimate.slots.length + ' 个模型）', { code: 'BUDGET_EXHAUSTED' });
  }
  const sessionId = randomUUID();
  const nowIso = new Date().toISOString();
  const ratio = input.ratio || (await db.query<{ aspect: string | null }>('SELECT aspect FROM project WHERE id = ?', [projectId])).rows[0]?.aspect || '16:9';
  const refIds = (input.referenceMediaIds ?? []).slice(0, 4);
  const quoteJson = {
    items: estimate.slots.map((e, idx) => ({
      slotIndex: idx + 1, modelId: e.route.modelId, channelName: e.route.channelName, label: e.route.label,
      operation: e.operation, unit: e.route.unit, unitAmountMinor: e.route.unitAmount, estimatedMinor: e.estimatedMinor,
    })),
    totalEstimatedMinor: estimate.totalMinor, currency: 'CNY', note: '预估价格仅供参考，实际按上游真实用量扣费；未点确认前 0 扣费。',
  };
  await db.query(
    'INSERT INTO model_compare_session (id, project_id, kind, prompt, negative_prompt, reference_media_ids, ratio, duration_seconds, shot_id, status, quoted_minor, quote_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [sessionId, projectId, input.kind, prompt, input.negativePrompt ?? '', JSON.stringify(refIds), ratio, durationSeconds, input.shotId ?? null, 'quoted', estimate.totalMinor, JSON.stringify(quoteJson), actor.userId, nowIso, nowIso],
  );
  for (let i = 0; i < estimate.slots.length; i++) {
    const e = estimate.slots[i]!;
    await db.query(
      'INSERT INTO model_compare_slot (id, session_id, project_id, slot_index, channel_id, model_id, model_version, operation, region, label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), sessionId, projectId, i + 1, e.route.channelId, e.route.modelId, e.route.modelVersion, e.operation, e.route.region, e.route.label, 'pending', nowIso, nowIso],
    );
  }

  // Build one confirmation card covering all slots (unless project auto-approves paid — still use card and auto-execute it!)
  const convId = input.conversationId || (await deps.ensureConversationId());
  const lines = estimate.slots.map((e, i) => (i + 1) + '. ' + e.route.label + ' · 预估 ¥' + (e.estimatedMinor / 100).toFixed(2) + '（' + (e.route.unit === 'token' ? '按 token' : '按' + (e.route.unit === 'second' ? '秒' : e.route.unit === 'image' ? '张' : '次')) + '）');
  const summary = (input.kind === 'image' ? '【图片多模型对比】' : '【视频多模型对比】') + estimate.slots.length + ' 个模型同时生成\n' + lines.join('\n') +
    '\n合计预估：¥' + (estimate.totalMinor / 100).toFixed(2) + '\n提示词：' + prompt.slice(0, 180) +
    '\n点击「确认生成」一次即并行提交全部 ' + estimate.slots.length + ' 个模型（不逐个弹窗），结果回来后在对比面板并排查看。';
  const action = await deps.createActionRequest(db, {
    conversationId: convId, projectId, actorUserId: actor.userId,
    toolName: 'model_compare_batch',
    args: { sessionId, projectId, titleOverride: '多模型对比 · ' + estimate.slots.length + ' 模型并行生成', summaryOverride: summary },
  });
  await db.query('UPDATE agent_action_request SET title = ?, summary = ? WHERE id = ?', ['多模型对比 · ' + estimate.slots.length + ' 模型并行生成', summary, action.id]);
  for (let i = 0; i < estimate.slots.length; i++) {
    await db.query('UPDATE model_compare_slot SET action_request_id = ?, updated_at = ? WHERE session_id = ? AND slot_index = ?', [action.id, nowIso, sessionId, i + 1]);
  }
  await db.query('UPDATE model_compare_session SET conversation_id = ? WHERE id = ?', [convId, sessionId]);
  return { session: await getCompareSession(db, actor, projectId, sessionId), actionRequest: { id: action.id, title: '多模型对比 · ' + estimate.slots.length + ' 模型并行生成', summary }, autoApproved: false };
}

/** Called by decideActionRequest after user approves the model_compare_batch card. */
export async function executeCompareBatch(
  db: Database, actor: Actor, projectId: string, sessionId: string,
  runSlot: (slot: ModelCompareSlotRecord, session: ModelCompareSessionRecord) => Promise<{ generationId?: string; jobId?: string }>,
): Promise<ModelCompareSessionRecord> {
  const cur = await getCompareSession(db, actor, projectId, sessionId);
  await db.query("UPDATE model_compare_session SET status = 'running', updated_at = ? WHERE id = ? AND status IN ('quoted', 'draft', 'failed', 'partial')", [new Date().toISOString(), sessionId]);
  const latestSess = await getCompareSession(db, actor, projectId, sessionId);
  if (latestSess.status === 'cancelled') return latestSess;
  await Promise.all(cur.slots.map(async (slot) => {
    if (slot.status === 'submitted' || slot.status === 'ready') return;
    try {
      const out = await runSlot(slot, cur);
      await db.query("UPDATE model_compare_slot SET status = 'submitted', generation_id = ?, job_id = ?, updated_at = ? WHERE id = ?", [out.generationId ?? null, out.jobId ?? null, new Date().toISOString(), slot.id]);
    } catch (e) {
      await db.query("UPDATE model_compare_slot SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?", [(e instanceof Error ? e.message : String(e)).slice(0, 400), new Date().toISOString(), slot.id]);
    }
  }));
  return getCompareSession(db, actor, projectId, sessionId);
}

export async function rateCompareSlot(db: Database, actor: Actor, projectId: string, sessionId: string, slotId: string, input: { rating?: number | null; note?: string }): Promise<ModelCompareSessionRecord> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const rating = input.rating === null || input.rating === undefined ? null : Math.min(5, Math.max(1, Math.round(input.rating)));
  await db.query('UPDATE model_compare_slot SET rating = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ? AND session_id = ? AND project_id = ?', [rating, input.note ?? null, new Date().toISOString(), slotId, sessionId, projectId]);
  return getCompareSession(db, actor, projectId, sessionId);
}

export async function adoptCompareSlot(db: Database, actor: Actor, projectId: string, sessionId: string, slotId: string): Promise<ModelCompareSessionRecord> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const sess = await getCompareSession(db, actor, projectId, sessionId);
  const slot = sess.slots.find((s) => s.id === slotId);
  if (!slot) throw new DomainError('NOT_FOUND', '对比槽位不存在');
  if (slot.status !== 'ready') throw new DomainError('VALIDATION_FAILED', '该模型结果尚未生成完成，暂不能采纳');
  if (sess.shotId) {
    if (sess.kind === 'image') {
      if (!slot.candidateId) throw new DomainError('VALIDATION_FAILED', '图片候选 ID 缺失，无法采纳');
      await adoptShotCandidate(db, actor, projectId, sess.shotId, { candidateId: slot.candidateId, note: '多模型对比胜出采纳：' + slot.modelId }).catch(async (e) => {
        if (String(e?.code ?? '') === 'CONFLICT' || String(e?.message ?? '').includes('ADOPTION_UNCHANGED')) return;
        // Cross-shot reference fallback: candidate came from another shot's generation, store as shot first-frame ref.
        if (String(e?.details?.code ?? '') === 'CANDIDATE_NOT_IN_SHOT' && slot.mediaObjectId) {
          return saveShotImageRefRecord(db, actor, projectId, { shotId: sess.shotId, slot: 'first_frame', mediaObjectId: slot.mediaObjectId, fileId: slot.fileId, label: '多模型对比胜出首帧 · ' + slot.modelId }).then(() => undefined);
        }
        throw e;
      });
    }
  }
  await db.query('UPDATE model_compare_slot SET adopted = 0 WHERE session_id = ?', [sessionId]);
  await db.query('UPDATE model_compare_slot SET adopted = 1, updated_at = ? WHERE id = ?', [new Date().toISOString(), slotId]);
  return getCompareSession(db, actor, projectId, sessionId);
}
