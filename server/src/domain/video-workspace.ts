/**
 * Video workspace backend for the in-page「视频制作」and「视频编辑」screens:
 *  - listVideoCapabilitiesForProject: project-usable video model routes (ark_video / xai_video),
 *    de-duplicated per model+channel with first-frame support flag and token/second pricing.
 *  - listVideoTakes: every video generation job in the project with resolved project_file /
 *    media_object ids so the UI can play takes inline and attach them to shots or the rough cut.
 *  - submitVideoTake: explicit user-initiated submission from the video studio form (goes through
 *    resolveRouteCapability + project egress checks + enqueueJob with idempotency).
 */
import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { resolveRouteCapability, getChannel } from './channels.js';
import { enqueueJob, type JobRecord } from './jobs.js';
import { assertChannelAllowedForProject, resolveVideoJobMedia } from './agent-harness.js';
import { resolveVideoRatio } from './video-ratio.js';

export interface VideoModelRouteOption {
  routeId: string;
  channelId: string;
  channelName: string;
  modelId: string;
  modelVersion: string;
  region: string;
  zone: 'internal' | 'external';
  operations: string[];
  supportsFirstFrame: boolean;
  unitAmount: number | null;
  unit: string;
  currency: string;
}

export interface VideoTakeRecord {
  jobId: string;
  shotId: string | null;
  state: JobRecord['state'];
  phase: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  statusLabel: string;
  model: string;
  channelId: string | null;
  channelName: string;
  prompt: string;
  durationSeconds: number;
  firstFrameMediaId: string | null;
  firstFrameFileId: string | null;
  fileId: string | null;
  mediaObjectId: string | null;
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  source: 'page' | 'agent' | 'batch';
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export async function listVideoCapabilitiesForProject(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
): Promise<{ routes: VideoModelRouteOption[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<{
    channel_id: string; channel_name: string; channel_status: string; protocol: string; model_id: string;
    model_version: string; operation: string; region: string; key_ref: string | null;
  }>(
    "SELECT c.id AS channel_id, c.name AS channel_name, c.status AS channel_status, c.protocol, c.key_ref, rc.model_id, rc.model_version, rc.operation, rc.region " +
    "FROM route_capability rc JOIN provider_channel c ON c.id = rc.channel_id " +
    "WHERE rc.status IN ('enabled', 'trial') AND rc.operation IN ('video.generate', 'video.firstFrame') AND c.protocol IN ('ark_video', 'xai_video', 'mock_vendor') " +
    'ORDER BY c.created_at ASC, rc.model_id ASC',
  );
  const byRoute = new Map<string, VideoModelRouteOption>();
  for (const row of rows.rows) {
    if (row.channel_status !== 'active') continue;
    if (row.protocol !== 'mock_vendor' && !row.key_ref) continue;
    try {
      await assertChannelAllowedForProject(db, projectId, row.channel_id);
    } catch {
      continue;
    }
    let resolved;
    try {
      resolved = await resolveRouteCapability(db, {
        channelId: row.channel_id, modelId: row.model_id, modelVersion: row.model_version,
        operation: row.operation, region: row.region, projectId,
      });
    } catch {
      continue;
    }
    if (!resolved.rateVersion || resolved.routeClassification === null) continue;
    const rateItem = resolved.rateVersion.items.find((i) => i.operation === row.operation)
      ?? resolved.rateVersion.items.find((i) => i.operation === 'video.generate');
    const routeId = resolved.channel.id + ':' + row.model_id + ':' + row.model_version + ':' + row.region;
    const existing = byRoute.get(routeId);
    if (existing) {
      if (!existing.operations.includes(row.operation)) existing.operations.push(row.operation);
      existing.supportsFirstFrame = existing.supportsFirstFrame || row.operation === 'video.firstFrame' || existing.operations.includes('video.generate');
      continue;
    }
    byRoute.set(routeId, {
      routeId,
      channelId: resolved.channel.id,
      channelName: resolved.channel.name,
      modelId: row.model_id,
      modelVersion: row.model_version,
      region: row.region,
      zone: resolved.routeClassification.zone,
      operations: [row.operation],
      // Both Ark and xAI adapters accept firstFrameRef on video.generate payloads.
      supportsFirstFrame: true,
      unitAmount: rateItem ? rateItem.unitAmount : null,
      unit: rateItem?.unit ?? 'second',
      currency: resolved.rateVersion.currency,
    });
  }
  return { routes: [...byRoute.values()] };
}

async function resolveFirstFrameFileId(db: DbExecutor, projectId: string, firstFrameRef: unknown): Promise<{ mediaObjectId: string | null; fileId: string | null }> {
  if (typeof firstFrameRef !== 'string' || !firstFrameRef || firstFrameRef.startsWith('http') || firstFrameRef.startsWith('data:')) {
    return { mediaObjectId: null, fileId: null };
  }
  const rows = await db.query<{ id: string; file_id: string }>(
    'SELECT id, file_id FROM media_object WHERE project_id = ? AND id = ? LIMIT 1',
    [projectId, firstFrameRef],
  );
  if (rows.rows[0]) return { mediaObjectId: rows.rows[0].id, fileId: rows.rows[0].file_id };
  return { mediaObjectId: null, fileId: null };
}

function phaseOf(state: JobRecord['state']): VideoTakeRecord['phase'] {
  if (state === 'queued') return 'queued';
  if (state === 'succeeded') return 'succeeded';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'failed' || state === 'rejected' || state === 'expired') return 'failed';
  return 'running';
}

function statusLabelOf(phase: VideoTakeRecord['phase'], state: JobRecord['state']): string {
  if (phase === 'queued') return '排队等待中';
  if (phase === 'succeeded') return '已出片';
  if (phase === 'cancelled') return '已取消';
  if (phase === 'failed') return state === 'rejected' ? '提交被拒绝' : state === 'expired' ? '已过期' : '生成失败';
  if (state === 'submitting') return '正在提交上游';
  if (state === 'collecting') return '正在下载成片';
  if (state === 'acceptance_unknown') return '确认上游受理中';
  return '上游生成中';
}

export async function listVideoTakes(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
  options: { shotId?: string; limit?: number } = {},
): Promise<{ takes: VideoTakeRecord[]; channels: Array<{ id: string; name: string }> }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const limit = Math.min(300, Math.max(1, options.limit ?? 150));
  const chRows = await db.query<{ id: string; name: string }>('SELECT id, name FROM provider_channel');
  const chNameById = new Map(chRows.rows.map((c) => [c.id, c.name]));

  const rows = await db.query<{
    id: string; project_id: string; channel_id: string | null; kind: string; state: JobRecord['state'];
    payload: unknown; result_ref: string | null; result_checksum: string | null; error_code: string | null;
    error_message: string | null; created_at: string | Date; updated_at: string | Date; completed_at: string | Date | null;
  }>(
    "SELECT * FROM job WHERE project_id = ? AND (kind = 'video.generate' OR kind LIKE 'video.%') ORDER BY created_at DESC, id DESC LIMIT ?",
    [projectId, limit],
  );
  const isoOf = (v: string | Date | null): string | null => v === null ? null : (v instanceof Date ? v.toISOString() : String(v));
  const parsePayload = (raw: unknown): Record<string, unknown> => {
    if (typeof raw === 'string') { try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p as Record<string, unknown> : {}; } catch { return {}; } }
    return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  };

  const takes: VideoTakeRecord[] = [];
  for (const row of rows.rows) {
    const payload = parsePayload(row.payload);
    const shotId = typeof payload.shotId === 'string' && payload.shotId ? payload.shotId : null;
    if (options.shotId !== undefined && shotId !== options.shotId) continue;

    let fileId: string | null = null;
    let mediaObjectId: string | null = null;
    if (row.state === 'succeeded') {
      const lin = await db.query<{ media_object_id: string | null; file_id: string | null }>(
        'SELECT media_object_id, file_id FROM artifact_lineage WHERE job_id = ? LIMIT 1', [row.id],
      );
      if (lin.rows[0]) {
        fileId = lin.rows[0].file_id ?? null;
        mediaObjectId = lin.rows[0].media_object_id ?? null;
      }
      if (!fileId) {
        const media = await resolveVideoJobMedia(db, projectId, { id: row.id, resultRef: row.result_ref, resultChecksum: row.result_checksum });
        if (media) { fileId = media.fileId; mediaObjectId = media.mediaObjectId; }
      }
    }
    let durationMs: number | null = null;
    if (mediaObjectId) {
      const mo = await db.query<{ duration_ms: number | string | null }>('SELECT duration_ms FROM media_object WHERE id = ?', [mediaObjectId]);
      const dm = mo.rows[0]?.duration_ms;
      durationMs = dm === null || dm === undefined ? null : Number(dm);
    }
    const ff = await resolveFirstFrameFileId(db, projectId, payload.firstFrameRef ?? payload.firstFrameMediaId);
    const phase = phaseOf(row.state);
    const source: VideoTakeRecord['source'] = payload.source === 'page' ? 'page' : (payload.batchId ? 'batch' : 'agent');
    takes.push({
      jobId: row.id,
      shotId,
      state: row.state,
      phase,
      statusLabel: statusLabelOf(phase, row.state),
      model: typeof payload.model === 'string' ? payload.model : '',
      channelId: row.channel_id,
      channelName: row.channel_id ? (chNameById.get(row.channel_id) ?? '') : '',
      prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
      durationSeconds: typeof payload.durationSeconds === 'number' ? payload.durationSeconds : Number(payload.durationSeconds ?? 5) || 5,
      firstFrameMediaId: ff.mediaObjectId,
      firstFrameFileId: ff.fileId,
      fileId,
      mediaObjectId,
      durationMs,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      source,
      createdAt: isoOf(row.created_at) ?? '',
      updatedAt: isoOf(row.updated_at) ?? '',
      completedAt: isoOf(row.completed_at),
    });
  }
  return { takes, channels: chRows.rows };
}

export interface SubmitVideoTakeInput {
  prompt: string;
  channelId?: string;
  modelId?: string;
  modelVersion?: string;
  region?: string;
  durationSeconds?: number;
  ratio?: string;
  aspectRatio?: string;
  shotId?: string;
  firstFrameMediaId?: string;
  clientRequestId?: string;
}

export async function submitVideoTake(
  db: Database,
  actor: Actor,
  projectId: string,
  input: SubmitVideoTakeInput,
): Promise<{ job: JobRecord; replayed: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) throw new DomainError('VALIDATION_FAILED', '请填写视频运动提示词（描述主体动作、镜头运动与氛围）');
  if (prompt.length > 4000) throw new DomainError('VALIDATION_FAILED', '提示词过长（最多 4000 字）');
  const durationSeconds = input.durationSeconds === undefined ? 5 : Number(input.durationSeconds);
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 15) {
    throw new DomainError('VALIDATION_FAILED', '视频时长必须是 1–15 秒的整数');
  }

  let shotId: string | undefined;
  if (input.shotId !== undefined && input.shotId !== null && input.shotId !== '') {
    const s = await db.query<{ id: string }>('SELECT id FROM shot WHERE id = ? AND project_id = ?', [String(input.shotId), projectId]);
    if (!s.rows[0]) throw new DomainError('NOT_FOUND', '所选镜头不属于当前项目', { shotId: input.shotId });
    shotId = s.rows[0].id;
  }

  let firstFrameMediaId: string | undefined;
  if (input.firstFrameMediaId !== undefined && input.firstFrameMediaId !== null && input.firstFrameMediaId !== '') {
    const rawId = String(input.firstFrameMediaId).trim();
    const mo = await db.query<{ id: string }>('SELECT id FROM media_object WHERE id = ? AND project_id = ? AND kind = ?', [rawId, projectId, 'image']);
    if (mo.rows[0]) {
      firstFrameMediaId = mo.rows[0].id;
    } else {
      // Also accept an image project_file id (image candidate fileId) by resolving its media_object.
      const byFile = await db.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ? AND project_id = ? AND kind = ? LIMIT 1', [rawId, projectId, 'image']);
      if (byFile.rows[0]) firstFrameMediaId = byFile.rows[0].id;
      else throw new DomainError('VALIDATION_FAILED', '首帧图片不在当前项目媒体库中（需要 image 类型的 mediaObjectId）', { firstFrameMediaId: rawId });
    }
  }

  // Resolve video model route (either explicit route or first enabled video route).
  const { routes } = await listVideoCapabilitiesForProject(db, actor, projectId);
  const picked = input.channelId
    ? routes.find((r) => r.channelId === input.channelId
      && (!input.modelId || r.modelId === input.modelId)
      && (!input.modelVersion || r.modelVersion === input.modelVersion)
      && (!input.region || r.region === input.region))
    : (input.modelId ? routes.find((r) => r.modelId === input.modelId) : routes[0]);
  if (!picked) {
    throw new DomainError(
      'VALIDATION_FAILED',
      input.modelId || input.channelId
        ? '未找到所选视频模型的可用路由（请确认渠道协议为 ark_video / xai_video、已启用 video.generate 且已配置 Key 与费率卡）'
        : '还没有可用的视频模型：请到「模型配置」添加火山方舟 Seedance（ark_video）或 Grok 视频（xai_video）渠道并启用视频能力。',
      { code: 'VIDEO_ROUTE_NOT_CONFIGURED' },
    );
  }

  const operation = firstFrameMediaId ? (picked.operations.includes('video.firstFrame') ? 'video.firstFrame' : 'video.generate') : 'video.generate';
  const resolved = await resolveRouteCapability(db, {
    channelId: picked.channelId, modelId: picked.modelId, modelVersion: picked.modelVersion,
    operation, region: picked.region, projectId,
  });
  if (!resolved.rateVersion) {
    throw new DomainError('CONFLICT', '该视频模型缺少费率版本（rate_version），请在「模型配置」补齐费率卡', { code: 'PLANNING_RATE_NOT_FOUND' });
  }
  const ch = await getChannel(db, picked.channelId);
  if (ch.status !== 'active') throw new DomainError('CONFLICT', '该视频渠道当前已停用');
  await assertChannelAllowedForProject(db, projectId, picked.channelId);

  const projAspectRow = await db.query<{ aspect: string | null }>('SELECT aspect FROM project WHERE id = ?', [projectId]).catch(() => ({ rows: [] as Array<{ aspect: string | null }> }));
  const ratio = resolveVideoRatio(input.ratio ?? input.aspectRatio, projAspectRow.rows[0]?.aspect);
  const payload: Record<string, unknown> = {
    model: picked.modelId,
    modelVersion: picked.modelVersion,
    operation,
    prompt,
    durationSeconds,
    ratio,
    routeId: picked.modelId + ':' + picked.modelVersion + ':' + operation,
    source: 'page',
    ...(shotId ? { shotId } : {}),
    ...(firstFrameMediaId ? { firstFrameRef: firstFrameMediaId } : {}),
  };
  const idempotencyKey = input.clientRequestId && input.clientRequestId.trim()
    ? 'video-ws-' + input.clientRequestId.trim().slice(0, 160)
    : 'video-ws-' + randomUUID();
  const enq = await enqueueJob(db, {
    projectId,
    kind: 'video.generate',
    idempotencyKey,
    channelId: picked.channelId,
    payload,
  });
  return { job: enq.job, replayed: enq.replayed };
}
