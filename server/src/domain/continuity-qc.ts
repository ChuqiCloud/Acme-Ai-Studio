import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { MediaStore } from '../media/store.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database, DbExecutor } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, getProjectFileContent, requireProjectPermission } from './projects.js';
import { computePlanningCost } from './conversations.js';
import { getBudgetSummary } from './budget.js';
import { readActiveChannelCredential, resolveRouteCapability } from './channels.js';
import { assertChannelAllowedForProject } from './agent-harness.js';
import { planningApiForProtocol, providerBaseUrl, type PlanningApi } from './agent.js';
import { modelLikelySupportsVision } from './chat-attachments.js';
import { getLatestCutRevision, getCutRevision, type CutRevisionRecord } from './cut-timeline.js';
import { getShotAdoptionState } from './shot-adoption.js';
import { upsertProjectMemory } from './project-memory.js';
import { attachActionCardToTranscript, createActionRequest } from './agent-actions.js';
import { resolveFfmpegTools } from './video-edit.js';
import { analyzeVoiceIntelligence, type VoiceProfile } from './voice-intelligence.js';
import { requireConversationAccess } from './conversations.js';

/**
 * Continuity QC (AI 穿帮检查) + pre-export check (导出前本地预检).
 *
 * Visual QC is a bounded multi-image vision call on an enabled text.chat route that supports
 * vision (detected via modelKnownVision / limits.vision / passedTests 'vision', or explicitly
 * requested by the user). It enforces egress policy, the project budget guard and records its
 * token cost on the run row. Deterministic local rules (missing bindings / aspect mismatch)
 * always run for free even without a vision model.
 */

export const CONTINUITY_CATEGORIES = ['wardrobe', 'hairstyle', 'scene_time', 'lighting', 'prop', 'voice', 'aspect', 'plot', 'character', 'other'] as const;
export type ContinuityCategory = (typeof CONTINUITY_CATEGORIES)[number];
export const CONTINUITY_SEVERITIES = ['high', 'medium', 'low'] as const;
export type ContinuitySeverity = (typeof CONTINUITY_SEVERITIES)[number];
export const FINDING_STATUSES = ['open', 'story_intent', 'ignored', 'repairing', 'resolved'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const CONTINUITY_CATEGORY_LABELS: Record<ContinuityCategory, string> = {
  wardrobe: '人物服装', hairstyle: '发型/外貌', scene_time: '场景/时间', lighting: '光线方向',
  prop: '道具位置', voice: '角色音色', aspect: '画幅/画质', plot: '剧情连续性', character: '人物设定', other: '其他',
};

export interface ContinuityFindingRecord {
  id: string; projectId: string; runId: string;
  category: ContinuityCategory; severity: ContinuitySeverity; status: FindingStatus;
  scope: 'shot_pair' | 'timeline';
  episodeId: string | null;
  shotAId: string | null; shotANo: number | null;
  shotBId: string | null; shotBNo: number | null;
  cutRevisionId: string | null; sequenceFrame: number | null; timecodeSeconds: number | null;
  title: string; detail: string; suggestion: string; scriptJustification: string | null;
  source: 'ai' | 'rule';
  evidence: Record<string, unknown>;
  actionNote: string; actionBy: string | null; actionAt: string | null;
  annotationId: string | null; actionRequestId: string | null;
  createdAt: string; updatedAt: string;
}

export interface ContinuityRunRecord {
  id: string; projectId: string;
  episodeId: string | null;
  scope: 'shot_pair' | 'episode' | 'timeline';
  mode: 'auto' | 'rule_only';
  status: 'queued' | 'running' | 'completed' | 'failed';
  anchorShotId: string | null;
  cutRevisionId: string | null; cutRevisionNo: number | null;
  modelId: string | null; channelId: string | null;
  visionUsed: boolean;
  checkedPairs: number;
  findingCount: number; highCount: number; mediumCount: number;
  tokensIn: number; tokensOut: number; costMinor: number;
  errorCode: string | null; errorMessage: string | null;
  summary: Record<string, unknown>;
  requestedBy: string | null;
  startedAt: string | null; finishedAt: string | null; createdAt: string;
  findings: ContinuityFindingRecord[];
}

interface RunRow {
  id: string; project_id: string; episode_id: string | null; scope: string; mode: string; status: string;
  anchor_shot_id: string | null; cut_revision_id: string | null; cut_revision_no: number | string | null;
  model_id: string | null; channel_id: string | null; vision_used: number | boolean;
  checked_pairs: number | string; finding_count: number | string; high_count: number | string; medium_count: number | string;
  tokens_in: number | string; tokens_out: number | string; cost_minor: number | string;
  error_code: string | null; error_message: string | null; summary_json: unknown;
  requested_by: string | null; started_at: string | Date | null; finished_at: string | Date | null; created_at: string | Date;
}

interface FindingRow {
  id: string; project_id: string; run_id: string; category: string; severity: string; status: string; scope: string;
  episode_id: string | null; shot_a_id: string | null; shot_a_no: number | string | null;
  shot_b_id: string | null; shot_b_no: number | string | null;
  cut_revision_id: string | null; sequence_frame: number | string | null; timecode_seconds: number | string | null;
  title: string; detail: string; suggestion: string; script_justification: string | null;
  source: string; evidence_json: unknown; action_note: string; action_by: string | null; action_at: string | Date | null;
  annotation_id: string | null; action_request_id: string | null; created_at: string | Date; updated_at: string | Date;
}

function iso(v: string | Date | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}
function num(v: unknown, fallback = 0): number { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function numOrNull(v: unknown): number | null { if (v === null || v === undefined) return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function parseObj(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') { try { const p = JSON.parse(v) as unknown; return p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {}; } catch { return {}; } }
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function mapFinding(row: FindingRow): ContinuityFindingRecord {
  return {
    id: row.id, projectId: row.project_id, runId: row.run_id,
    category: (CONTINUITY_CATEGORIES as readonly string[]).includes(row.category) ? row.category as ContinuityCategory : 'other',
    severity: (CONTINUITY_SEVERITIES as readonly string[]).includes(row.severity) ? row.severity as ContinuitySeverity : 'medium',
    status: (FINDING_STATUSES as readonly string[]).includes(row.status) ? row.status as FindingStatus : 'open',
    scope: row.scope === 'timeline' ? 'timeline' : 'shot_pair',
    episodeId: row.episode_id,
    shotAId: row.shot_a_id, shotANo: numOrNull(row.shot_a_no),
    shotBId: row.shot_b_id, shotBNo: numOrNull(row.shot_b_no),
    cutRevisionId: row.cut_revision_id, sequenceFrame: numOrNull(row.sequence_frame), timecodeSeconds: numOrNull(row.timecode_seconds),
    title: row.title, detail: row.detail, suggestion: row.suggestion, scriptJustification: row.script_justification,
    source: row.source === 'rule' ? 'rule' : 'ai',
    evidence: parseObj(row.evidence_json),
    actionNote: row.action_note, actionBy: row.action_by, actionAt: iso(row.action_at),
    annotationId: row.annotation_id, actionRequestId: row.action_request_id,
    createdAt: iso(row.created_at) ?? '', updatedAt: iso(row.updated_at) ?? '',
  };
}

function mapRun(row: RunRow, findings: ContinuityFindingRecord[]): ContinuityRunRecord {
  return {
    id: row.id, projectId: row.project_id, episodeId: row.episode_id,
    scope: row.scope === 'timeline' ? 'timeline' : (row.scope === 'episode' ? 'episode' : 'shot_pair'),
    mode: row.mode === 'rule_only' ? 'rule_only' : 'auto',
    status: (['queued', 'running', 'completed', 'failed'].includes(row.status) ? row.status : 'completed') as ContinuityRunRecord['status'],
    anchorShotId: row.anchor_shot_id, cutRevisionId: row.cut_revision_id, cutRevisionNo: numOrNull(row.cut_revision_no),
    modelId: row.model_id, channelId: row.channel_id, visionUsed: row.vision_used === true || num(row.vision_used) === 1,
    checkedPairs: num(row.checked_pairs), findingCount: num(row.finding_count), highCount: num(row.high_count), mediumCount: num(row.medium_count),
    tokensIn: num(row.tokens_in), tokensOut: num(row.tokens_out), costMinor: num(row.cost_minor),
    errorCode: row.error_code, errorMessage: row.error_message, summary: parseObj(row.summary_json),
    requestedBy: row.requested_by, startedAt: iso(row.started_at), finishedAt: iso(row.finished_at), createdAt: iso(row.created_at) ?? '',
    findings,
  };
}

// ---------- media & shot context helpers ----------

interface ShotLite {
  id: string; shotNo: number; title: string; durationFrames: number;
  description: string; shotSize: string | null; cameraMove: string | null; status: string;
  episodeId: string | null;
}
interface FrameRef { mediaObjectId: string | null; fileId: string | null; label: string; source: 'video' | 'image'; width?: number | null; height?: number | null; }

interface ShotContext {
  shot: ShotLite;
  ff: FrameRef | null;
  video: FrameRef | null;
  primaryFrame: FrameRef | null;
  bindings: Array<{ role: string; assetId: string; assetName: string; label: string; description: string; attrs: Record<string, unknown> }>;
  referenceImages: Array<{ fileId: string; label: string }>;
  hasMedia: boolean;
  voice: { source: 'shot_video' | 'character_voice' | 'voice_track'; label: string; profile: VoiceProfile } | null;
}

async function loadEpisodeShots(db: DbExecutor, projectId: string, episodeId: string | null): Promise<ShotLite[]> {
  const rows = episodeId
    ? await db.query<Record<string, unknown>>('SELECT id, shot_no, title, description, shot_size, camera_move, duration_frames, status, episode_id FROM shot WHERE project_id = ? AND episode_id = ? ORDER BY shot_no ASC, id ASC', [projectId, episodeId])
    : await db.query<Record<string, unknown>>('SELECT id, shot_no, title, description, shot_size, camera_move, duration_frames, status, episode_id FROM shot WHERE project_id = ? ORDER BY shot_no ASC, id ASC', [projectId]);
  return rows.rows.map((r) => ({
    id: String(r.id), shotNo: num(r.shot_no), title: String(r.title ?? ''), durationFrames: num(r.duration_frames, 125),
    description: String(r.description ?? ''), shotSize: r.shot_size === null || r.shot_size === undefined ? null : String(r.shot_size),
    cameraMove: r.camera_move === null || r.camera_move === undefined ? null : String(r.camera_move),
    status: String(r.status ?? 'planned'), episodeId: r.episode_id === null || r.episode_id === undefined ? null : String(r.episode_id),
  }));
}

async function resolveShotFrame(db: DbExecutor, projectId: string, shot: ShotLite, mediaStore?: MediaStore): Promise<{ ff: FrameRef | null; video: FrameRef | null }> {
  let video: FrameRef | null = null;
  const jobs = await db.query<{ id: string; payload: unknown; result_ref: string | null }>(
    "SELECT id, payload, result_ref FROM job WHERE project_id = ? AND kind LIKE 'video.%' AND state = 'succeeded' ORDER BY completed_at DESC, created_at DESC LIMIT 40",
    [projectId],
  );
  for (const j of jobs.rows) {
    const payload = parseObj(j.payload);
    if (String(payload.shotId ?? '') !== shot.id) continue;
    const lin = await db.query<{ media_object_id: string | null; file_id: string | null }>(
      'SELECT media_object_id, file_id FROM artifact_lineage WHERE job_id = ? LIMIT 1', [j.id],
    );
    let moId = lin.rows[0]?.media_object_id ?? null;
    let fileId = lin.rows[0]?.file_id ?? null;
    if (!fileId && j.result_ref) {
      const key = j.result_ref.startsWith('private://') ? j.result_ref.slice('private://'.length) : j.result_ref;
      const pf = await db.query<{ id: string }>('SELECT id FROM project_file WHERE project_id = ? AND storage_key = ? LIMIT 1', [projectId, key]);
      fileId = pf.rows[0]?.id ?? null;
      if (fileId) {
        const mo = await db.query<{ id: string }>('SELECT id FROM media_object WHERE file_id = ? AND project_id = ? LIMIT 1', [fileId, projectId]);
        moId = mo.rows[0]?.id ?? null;
      }
    }
    if (fileId) { video = { mediaObjectId: moId, fileId, label: '第 ' + shot.shotNo + ' 镜视频', source: 'video' }; break; }
  }
  let ff: FrameRef | null = null;
  let midB64: string | null = null;
  if (video && video.mediaObjectId) {
    try {
      const extracted = await extractVideoMidFrame(db, projectId, video, mediaStore);
      if (extracted) { midB64 = extracted.b64; video = { ...video, width: extracted.width ?? null, height: extracted.height ?? null }; }
    } catch { /* fallback to still frames below */ }
  }
  if (!ff) {
    const state = await getShotAdoptionState(db, projectId, shot.id).catch(() => null);
    if (state && state.current) {
      const cand = state.candidates.find((c) => c.id === state.current!.candidateId);
      if (cand && cand.fileId) ff = { mediaObjectId: cand.mediaObjectId ?? null, fileId: cand.fileId, label: `第 ${shot.shotNo} 镜首帧（采纳 V${cand.version}）`, source: 'image', width: cand.width ?? null, height: cand.height ?? null } as FrameRef;
    }
    if (!ff && state) {
      const ready = state.candidates.filter((c) => c.status === 'ready' && c.fileId).sort((a, b) => b.version - a.version);
      if (ready[0] && ready[0].fileId) ff = { mediaObjectId: ready[0].mediaObjectId ?? null, fileId: ready[0].fileId, label: `第 ${shot.shotNo} 镜首帧（最新 V${ready[0].version}）`, source: 'image', width: ready[0].width ?? null, height: ready[0].height ?? null } as FrameRef;
    }
  }
  if (!ff) {
    const legacy = await db.query<{ file_id: string | null; media_object_id: string | null; width: number | null; height: number | null }>(
      'SELECT c.file_id, c.media_object_id, c.width, c.height FROM image_candidate c JOIN image_generation g ON g.id = c.generation_id WHERE c.project_id = ? AND g.shot_id = ? AND c.status = ? ORDER BY c.created_at DESC LIMIT 1',
      [projectId, shot.id, 'ready'],
    ).catch(() => ({ rows: [] as Array<{ file_id: string | null; media_object_id: string | null; width: number | null; height: number | null }> }));
    if (legacy.rows[0] && legacy.rows[0].file_id) ff = { mediaObjectId: legacy.rows[0].media_object_id, fileId: legacy.rows[0].file_id, label: `第 ${shot.shotNo} 镜首帧`, source: 'image', width: legacy.rows[0].width ?? null, height: legacy.rows[0].height ?? null } as FrameRef;
  }
  if (midB64) {
    // Attach extracted mid frame to video ref via a module-level map keyed by fileId.
    midFrameCache.set(video!.fileId!, { b64: midB64, mime: 'image/jpeg' });
  }
  return { ff, video };
}

const midFrameCache = new Map<string, { b64: string; mime: string }>();

function runSpawn(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: import('node:child_process').ChildProcess;
    try { child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); } catch (err) { reject(err); return; }
    let err = '';
    child.stderr?.on('data', (d: Buffer) => { err += d.toString('utf8'); if (err.length > 4000) err = err.slice(-4000); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr: err }); });
  });
}

async function extractVideoMidFrame(db: DbExecutor, projectId: string, video: FrameRef, mediaStore?: MediaStore): Promise<{ b64: string; width?: number | null; height?: number | null } | null> {
  if (!video.fileId) return null;
  const cached = midFrameCache.get(video.fileId);
  if (cached) return { b64: cached.b64 };
  const fileRow = await db.query<{ content: Uint8Array | null; content_type: string; name: string; storage_key: string | null }>(
    'SELECT content, content_type, name, storage_key FROM project_file WHERE id = ? AND project_id = ? LIMIT 1', [video.fileId, projectId],
  );
  const f = fileRow.rows[0];
  if (!f) return null;
  let bytes: Uint8Array | null = f.content ? (f.content instanceof Uint8Array ? f.content : null) : null;
  if (!bytes && f.storage_key && mediaStore) {
    const objBytes = await mediaStore.get(f.storage_key).catch(() => null);
    if (objBytes && objBytes.byteLength > 0) bytes = objBytes;
  }
  if (!bytes) {
    const inline = await getProjectFileContent(db, projectId, video.fileId).catch(() => null);
    if (inline && inline.content) bytes = new Uint8Array(inline.content);
  }
  if (!bytes || bytes.byteLength === 0) return null;
  const tools = resolveFfmpegTools();
  const dir = await mkdtemp(join(tmpdir(), 'acme-qc-frame-'));
  try {
    const srcPath = join(dir, 'src.mp4');
    await writeFile(srcPath, bytes);
    const outPath = join(dir, 'frame.jpg');
    let res: { code: number | null };
    try { res = await runSpawn(tools.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', '1.0', '-i', srcPath, '-frames:v', '1', '-q:v', '3', '-vf', 'scale=512:-2', outPath], 25_000); } catch { return null; }
    if (res.code !== 0) {
      try { res = await runSpawn(tools.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', srcPath, '-frames:v', '1', '-q:v', '3', '-vf', 'scale=512:-2', outPath], 25_000); } catch { return null; }
    }
    if (res.code !== 0) return null;
    const outBytes = await readFile(outPath).catch(() => null);
    if (!outBytes || outBytes.byteLength === 0) return null;
    const b64 = outBytes.toString('base64');
    if (midFrameCache.size > 24) midFrameCache.delete(midFrameCache.keys().next().value!);
    return { b64 };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function loadShotContext(db: DbExecutor, projectId: string, shot: ShotLite, mediaStore?: MediaStore): Promise<ShotContext> {
  const { ff, video } = await resolveShotFrame(db, projectId, shot, mediaStore);
  const bRows = await db.query<Record<string, unknown>>(
    'SELECT sb.role AS role, a.id AS asset_id, a.name AS asset_name, r.id AS rev_id, r.label AS label, r.description AS description, r.attributes AS attributes ' +
      'FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id JOIN asset a ON a.id = r.asset_id ' +
      'WHERE sb.project_id = ? AND sb.shot_id = ? ORDER BY sb.role ASC, sb.sort_order ASC',
    [projectId, shot.id],
  );
  const bindings = bRows.rows.map((r) => ({
    role: String(r.role), assetId: String(r.asset_id), assetName: String(r.asset_name),
    label: String(r.label ?? ''), description: String(r.description ?? ''), attrs: parseObj(r.attributes),
  }));
  const referenceImages: Array<{ fileId: string; label: string }> = [];
  for (const b of bRows.rows) {
    const refs = await db.query<{ file_id: string }>(
      'SELECT mo.file_id FROM asset_revision_media arm JOIN media_object mo ON mo.id = arm.media_object_id ' +
        'WHERE arm.asset_revision_id = ? AND mo.kind = ? ORDER BY arm.sort_order ASC LIMIT 1',
      [String(b.rev_id), 'image'],
    ).catch(() => ({ rows: [] as Array<{ file_id: string }> }));
    if (refs.rows[0]?.file_id) referenceImages.push({ fileId: refs.rows[0].file_id, label: '设定参考：' + String(b.asset_name) });
  }
  const primaryFrame: FrameRef | null = ff || video;
  const voice = await resolveShotVoiceSample(db, projectId, shot, video, bRows.rows, mediaStore);
  return { shot, ff, video, primaryFrame, bindings, referenceImages, hasMedia: Boolean(ff || video), voice };
}

/**
 * Resolves one deterministic voice sample for a shot (voice DSP, zero model quota):
 * 1) the shot's own succeeded video take if it carries audio; 2) otherwise the bound character's
 * reference voice media; 3) otherwise a project voiceover track item linked to this shot.
 * All failures degrade to null (no finding is fabricated when no audio can be analyzed).
 */
async function resolveShotVoiceSample(
  db: DbExecutor, projectId: string, shot: ShotLite, video: FrameRef | null,
  bindingsRows: Array<Record<string, unknown>>, mediaStore?: MediaStore,
): Promise<ShotContext['voice']> {
  const tryAnalyze = async (mediaObjectId: string | null, fileId: string | null, source: 'shot_video' | 'character_voice' | 'voice_track', label: string): Promise<ShotContext['voice']> => {
    try {
      let bytes: Uint8Array | null = null;
      let storedFileId = fileId;
      if (!storedFileId && mediaObjectId) {
        const mo = await db.query<{ file_id: string }>('SELECT file_id FROM media_object WHERE id = ? AND project_id = ?', [mediaObjectId, projectId]);
        storedFileId = mo.rows[0]?.file_id ?? null;
      }
      if (!storedFileId) return null;
      const pf = await db.query<{ storage_key: string | null; content: Uint8Array | null; name: string }>('SELECT storage_key, content, name FROM project_file WHERE id = ? AND project_id = ? LIMIT 1', [storedFileId, projectId]);
      const row = pf.rows[0];
      if (!row) return null;
      if (row.storage_key && mediaStore) {
        const b = await mediaStore.get(row.storage_key).catch(() => null);
        if (b && b.byteLength > 0) bytes = new Uint8Array(b);
      }
      if (!bytes && row.content) bytes = row.content instanceof Uint8Array ? row.content : new Uint8Array(Buffer.from(String(row.content), 'base64'));
      if (!bytes || bytes.byteLength < 2000) return null;
      const extMatch = /\.([a-zA-Z0-9]{2,5})$/.exec(row.name ?? '');
      const ext = extMatch ? extMatch[1]!.toLowerCase() : 'mp4';
      const audioOnly = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma']);
      const analysis = analyzeVoiceIntelligence({ bytes, extension: '.' + ext, sourceLabel: label, maxAnalyzeSeconds: 60, topCandidates: 1 });
      if (!analysis.profile) return null;
      void audioOnly;
      return { source, label, profile: analysis.profile };
    } catch { return null; }
  };
  // 1) shot video take
  if (video?.mediaObjectId || video?.fileId) {
    const r = await tryAnalyze(video.mediaObjectId, video.fileId, 'shot_video', '第 ' + shot.shotNo + ' 镜视频原声');
    if (r) return r;
  }
  // 2) bound character reference voice
  for (const b of bindingsRows) {
    if (String(b.role) !== 'character') continue;
    const attrs = parseObj(b.attributes);
    const refVoiceId = typeof attrs.referenceVoiceMediaObjectId === 'string' && attrs.referenceVoiceMediaObjectId ? attrs.referenceVoiceMediaObjectId : null;
    if (!refVoiceId) continue;
    const r = await tryAnalyze(refVoiceId, null, 'character_voice', '角色「' + String(b.asset_name ?? '') + '」参考音色');
    if (r) return r;
  }
  // 3) project voiceover track item linked to this shot (latest cut revision side-track)
  try {
    const trk = await db.query<{ media_object_id: string }>(
      "SELECT media_object_id FROM timeline_track_item WHERE project_id = ? AND shot_id = ? AND track_kind IN ('voiceover','sfx') AND media_object_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
      [projectId, shot.id],
    );
    const mid = trk.rows[0]?.media_object_id ?? null;
    if (mid) {
      const r = await tryAnalyze(mid, null, 'voice_track', '第 ' + shot.shotNo + ' 镜配音轨');
      if (r) return r;
    }
  } catch { /* table may not exist on older schema */ }
  return null;
}

async function loadImageBase64(db: DbExecutor, projectId: string, fileId: string, mediaStore?: MediaStore): Promise<{ b64: string; mime: string } | null> {
  try {
    const pf = await db.query<{ content: Uint8Array | null; content_type: string; storage_key: string | null }>(
      'SELECT content, content_type, storage_key FROM project_file WHERE id = ? AND project_id = ? LIMIT 1', [fileId, projectId],
    ).catch(() => ({ rows: [] as Array<{ content: Uint8Array | null; content_type: string; storage_key: string | null }> }));
    const row = pf.rows[0];
    if (row) {
      if (row.content) {
        const buf = row.content instanceof Uint8Array ? row.content : Buffer.from(String(row.content), 'base64');
        const mime = row.content_type || 'image/png';
        return mime.startsWith('image/') ? { b64: Buffer.from(buf).toString('base64'), mime } : null;
      }
      if (row.storage_key && mediaStore) {
        const bytes = await mediaStore.get(row.storage_key).catch(() => null);
        if (bytes && bytes.byteLength > 0) {
          const mime = row.content_type || 'image/png';
          return mime.startsWith('image/') ? { b64: Buffer.from(bytes).toString('base64'), mime } : null;
        }
      }
    }
  } catch { /* fallthrough */ }
  const inline = await getProjectFileContent(db, projectId, fileId).catch(() => null);
  if (inline && inline.content && (inline.contentType || 'image/png').startsWith('image/')) return { b64: Buffer.from(inline.content).toString('base64'), mime: inline.contentType || 'image/png' };
  return null;
}

// ---------- vision route selection ----------

interface VisionRouteReady {
  channelId: string; modelId: string; modelVersion: string; region: string; protocol: string; baseUrl: string;
  rateVersion: string; unitAmount: number; minimumCharge: number; currency: string; credential: string;
}

interface TextChatCapRow { channel_id: string; model_id: string; model_version: string; region: string; protocol: string; base_url: string; limits: unknown; passed_tests: unknown }

function rowLooksVision(c: TextChatCapRow): boolean {
  if (modelLikelySupportsVision(c.model_id)) return true;
  const lim = parseObj(c.limits);
  if (lim.vision === true) return true;
  try { const pt = typeof c.passed_tests === 'string' ? JSON.parse(c.passed_tests) as unknown : c.passed_tests; if (Array.isArray(pt) && pt.map(String).includes('vision')) return true; } catch { /* ignore */ }
  return false;
}

async function pickVisionRoute(db: DbExecutor, box: SecretBox, projectId: string, requestedModelId?: string): Promise<VisionRouteReady | null> {
  const rows = await db.query<TextChatCapRow>(
    "SELECT rc.channel_id, rc.model_id, rc.model_version, rc.region, c.protocol, c.base_url, rc.limits, rc.passed_tests FROM route_capability rc JOIN provider_channel c ON c.id = rc.channel_id WHERE rc.status = 'enabled' AND rc.operation = 'text.chat' AND c.status = 'active' ORDER BY rc.created_at ASC",
  ).catch(() => ({ rows: [] as TextChatCapRow[] }));
  const candidates = rows.rows.filter((r) => {
    if (requestedModelId && r.model_id !== requestedModelId) return false;
    if (!planningApiForProtocol(r.protocol as never)) return false;
    if (requestedModelId) return true; // explicit user pick: trust them even if unknown family
    return rowLooksVision(r);
  });
  for (const cand of candidates.slice(0, 10)) {
    try {
      await assertChannelAllowedForProject(db, projectId, cand.channel_id);
      const resolved = await resolveRouteCapability(db, { channelId: cand.channel_id, modelId: cand.model_id, modelVersion: cand.model_version, operation: 'text.chat', region: cand.region, projectId });
      if (!resolved.rateVersion) continue;
      const rateItem = resolved.rateVersion.items.find((i) => i.operation === 'text.chat' && i.unit === 'token' && i.variant === 'default')
        ?? resolved.rateVersion.items.find((i) => i.operation === 'text.chat' && i.unit === 'token');
      const { secret } = await readActiveChannelCredential(db, cand.channel_id, box);
      return {
        channelId: cand.channel_id, modelId: cand.model_id, modelVersion: cand.model_version, region: cand.region,
        protocol: cand.protocol, baseUrl: cand.base_url,
        rateVersion: resolved.rateVersion.version, unitAmount: rateItem?.unitAmount ?? 0, minimumCharge: rateItem?.minimumCharge ?? 0,
        currency: resolved.rateVersion.currency, credential: secret,
      };
    } catch { /* try next candidate */ }
  }
  return null;
}

// ---------- vision call (bounded, budget-guarded) ----------

interface VisionFindingRaw { category?: unknown; severity?: unknown; title?: unknown; detail?: unknown; suggestion?: unknown; scriptJustification?: unknown; }
interface VisionCallResult { text: string; tokensIn: number; tokensOut: number; modelId: string; channelId: string; truncated: boolean; }

type AnyStreamFn = (model: unknown, context: unknown, options?: unknown) => unknown;

async function consumeVisionStream(streamLike: AsyncIterable<unknown> | Promise<AsyncIterable<unknown>> | unknown, acc: { text: string; tokensIn: number; tokensOut: number; errorMsg: string | null; stopReason: string }): Promise<void> {
  let stream = streamLike as AsyncIterable<Record<string, unknown>> | { asyncIterator?: unknown; [Symbol.asyncIterator]?: () => AsyncIterator<Record<string, unknown>> };
  if (stream && typeof (stream as { then?: unknown }).then === 'function') stream = await (stream as Promise<AsyncIterable<Record<string, unknown>>>);
  if (!stream || typeof (stream as AsyncIterable<Record<string, unknown>>)[Symbol.asyncIterator] !== 'function') {
    throw new Error('stream function returned a non-iterable');
  }
  for await (const rawEv of stream as AsyncIterable<Record<string, unknown>>) {
    const ev = rawEv as { type?: string; delta?: string; message?: { usage?: { input?: number; output?: number }; stopReason?: string; errorMessage?: string }; error?: { errorMessage?: string; usage?: { input?: number; output?: number } } };
    if (ev.type === 'text_delta' && typeof ev.delta === 'string') acc.text += ev.delta;
    else if (ev.type === 'done' && ev.message) {
      if (ev.message.usage) { acc.tokensIn = ev.message.usage.input ?? acc.tokensIn; acc.tokensOut = ev.message.usage.output ?? acc.tokensOut; }
      if (ev.message.stopReason) acc.stopReason = ev.message.stopReason;
      if (ev.message.errorMessage) acc.errorMsg = ev.message.errorMessage;
    } else if (ev.type === 'error') {
      if (ev.error?.errorMessage) acc.errorMsg = ev.error.errorMessage;
      if (ev.error?.usage) { acc.tokensIn = Math.max(acc.tokensIn, ev.error.usage.input ?? 0); acc.tokensOut = Math.max(acc.tokensOut, ev.error.usage.output ?? 0); }
      acc.stopReason = 'error';
    }
  }
}

async function callVisionModel(route: VisionRouteReady, systemPrompt: string, userText: string, images: Array<{ b64: string; mime: string }>, maxTokens: number, signal?: AbortSignal, streamFn?: AnyStreamFn | undefined): Promise<VisionCallResult> {
  const api: PlanningApi = planningApiForProtocol(route.protocol as never) ?? 'openai-completions';
  const provider = api === 'anthropic-messages' ? 'anthropic' : api === 'google-generative-ai' ? 'google' : 'openai';
  const model = {
    id: route.modelId, name: route.modelId, api, provider,
    baseUrl: providerBaseUrl(route.baseUrl, route.protocol),
    reasoning: false, input: ['text', 'image'] as Array<'text' | 'image'>,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens,
  };
  const subController = new AbortController();
  const timer = setTimeout(() => subController.abort(), 90_000);
  const onOuter = () => subController.abort();
  signal?.addEventListener('abort', onOuter, { once: true });
  const acc = { text: '', tokensIn: 0, tokensOut: 0, errorMsg: null as string | null, stopReason: 'stop' };
  try {
    const { normalizeContext } = await import('@earendil-works/pi-ai');
    const transcript = normalizeContext({
      systemPrompt,
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: userText }, ...images.map((im) => ({ type: 'image' as const, data: im.b64, mimeType: im.mime }))], timestamp: Date.now() }],
    });
    const streamOptions = { apiKey: route.credential, maxTokens, signal: subController.signal };
    if (streamFn) {
      await consumeVisionStream(streamFn(model, transcript, streamOptions) as never, acc);
    } else {
      let stream: AsyncIterable<unknown>;
      if (api === 'anthropic-messages') {
        const mod = await import('@earendil-works/pi-ai/api/anthropic-messages');
        stream = mod.streamSimple(model as never, transcript as never, streamOptions as never) as never;
      } else if (api === 'google-generative-ai') {
        const mod = await import('@earendil-works/pi-ai/api/google-generative-ai');
        stream = mod.streamSimple(model as never, transcript as never, streamOptions as never) as never;
      } else {
        const mod = await import('@earendil-works/pi-ai/api/openai-completions');
        stream = mod.streamSimple(model as never, transcript as never, streamOptions as never) as never;
      }
      await consumeVisionStream(stream, acc);
    }
  } catch (err) {
    throw new DomainError('UPSTREAM_UNAVAILABLE', '视觉模型调用失败：' + (err instanceof Error ? err.message : String(err)).slice(0, 300));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuter);
  }
  if (acc.errorMsg || acc.stopReason === 'error') {
    throw new DomainError('UPSTREAM_UNAVAILABLE', '视觉模型「' + route.modelId + '」返回错误：' + String(acc.errorMsg ?? 'unknown').slice(0, 300));
  }
  return { text: acc.text, tokensIn: acc.tokensIn, tokensOut: acc.tokensOut, modelId: route.modelId, channelId: route.channelId, truncated: acc.stopReason === 'length' };
}

function extractJsonArray(raw: string): unknown[] {
  const cleaned = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const s = cleaned.indexOf('['); const e = cleaned.lastIndexOf(']');
  if (s === -1 || e <= s) return [];
  try { const parsed = JSON.parse(cleaned.slice(s, e + 1)) as unknown; return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

const VISION_SYSTEM_PROMPT = '你是影视制作现场的场记兼穿帮质检员。你的唯一任务是检查相邻镜头画面/设定之间是否存在连续性问题，并只按要求的 JSON 格式输出，不要输出解释性文字或代码块。检查维度：1) wardrobe 人物服装颜色/款式/材质；2) hairstyle 发型/发色/外貌特征；3) scene_time 场景地点/时间（昼夜/雨雪）；4) lighting 光线方向/色温；5) prop 关键道具位置/朝向/持握状态（例如道具从左手换到右手、桌面物品位置移动）；6) aspect 画幅比例/构图一致性；7) plot 剧情连续性（与分镜描述矛盾）；8) character 人物设定一致。若两镜是同一角色且都存在可辨认的说话动作，也可报告 voice 关注点（如明显不同配音/音色），但不得凭空推断未听过的声音。只报告有把握、可观察到的差异。每个问题必须给出 category（上述英文枚举之一）、severity（high/medium/low）、title（不超过 40 字的中文短标题）、detail（具体观察到的差异描述）、suggestion（尽量可执行的修改建议，如只重画某镜的某个元素）、scriptJustification（若分镜/剧本似乎有意安排该变化则写原因，否则留空）。如果没有任何问题，返回空数组 []。';

function buildComparePrompt(cA: ShotContext, cB: ShotContext, labels: string[]): string {
  const desc = (c: ShotContext) => ({ shotNo: c.shot.shotNo, title: c.shot.title, description: c.shot.description.slice(0, 300), shotSize: c.shot.shotSize, cameraMove: c.shot.cameraMove, bindings: c.bindings.map((b) => ({ role: b.role, name: b.assetName, label: b.label, attrs: b.attrs })) });
  return [
    '请对比下面两张来自相邻镜头的画面，判断它们之间是否存在连续性穿帮。', '',
    '=== 镜头 A ===', JSON.stringify(desc(cA)), '=== 镜头 B ===', JSON.stringify(desc(cB)), '',
    '图片顺序说明：' + labels.join('；'),
    '第 1 张是镜头 A 的画面，第 2 张是镜头 B 的画面；其后（若有）设定参考图仅用于对照角色服装/外形。', '',
    '请只输出 JSON 数组（没有问题时输出 []），每个元素形如：{"category":"wardrobe","severity":"high","title":"...","detail":"...","suggestion":"...","scriptJustification":""}',
  ].join('\n');
}

interface FindingDraft { category: ContinuityCategory; severity: ContinuitySeverity; title: string; detail: string; suggestion: string; scriptJustification: string | null; shotAId: string | null; shotANo: number | null; shotBId: string | null; shotBNo: number | null; source: 'ai' | 'rule'; evidence: Record<string, unknown>; }

function normalizeRawFindings(raw: unknown[], pair: { a: ShotContext; b: ShotContext }, pairIndex: number): FindingDraft[] {
  const out: FindingDraft[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const f = item as VisionFindingRaw;
    const catRaw = String(f.category ?? 'other').toLowerCase();
    const category = (CONTINUITY_CATEGORIES as readonly string[]).includes(catRaw) ? catRaw as ContinuityCategory : 'other';
    const sevRaw = String(f.severity ?? 'medium').toLowerCase();
    const severity = (['high', 'medium', 'low'].includes(sevRaw) ? sevRaw : 'medium') as ContinuitySeverity;
    const title = String(f.title ?? '').trim().slice(0, 120) || '发现连续性问题';
    const detail = String(f.detail ?? '').trim().slice(0, 1200);
    const suggestion = String(f.suggestion ?? '').trim().slice(0, 800);
    const justification = typeof f.scriptJustification === 'string' && f.scriptJustification.trim() ? f.scriptJustification.trim().slice(0, 500) : null;
    out.push({
      category, severity, title, detail, suggestion, scriptJustification: justification,
      shotAId: pair.a.shot.id, shotANo: pair.a.shot.shotNo, shotBId: pair.b.shot.id, shotBNo: pair.b.shot.shotNo,
      source: 'ai', evidence: { pair: pairIndex, model: 'vision', raw: item },
    });
  }
  return out;
}

function aspectRatioOf(label: string): number | null {
  const m = label.trim().match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const a = Number(m[1]); const b = Number(m[2]);
  return a > 0 && b > 0 ? a / b : null;
}

/** Cosine/relative distance between two voice profiles; returns the dominant cue and a 0..1 severity ratio. */
export function compareVoiceProfiles(a: VoiceProfile, b: VoiceProfile): { mismatch: boolean; score: number; reason: string } {
  if (a.medianF0Hz <= 0 || b.medianF0Hz <= 0) return { mismatch: false, score: 0, reason: '' };
  const f0Ratio = Math.abs(a.medianF0Hz - b.medianF0Hz) / Math.max(a.medianF0Hz, b.medianF0Hz);
  const genderConflict = a.genderGuess !== 'unknown' && b.genderGuess !== 'unknown' && a.genderGuess !== b.genderGuess && a.genderConfidence !== 'low' && b.genderConfidence !== 'low';
  const rateDelta = Math.abs(a.syllablesPerSec - b.syllablesPerSec) / Math.max(0.6, Math.max(a.syllablesPerSec, b.syllablesPerSec));
  const brightConflict = a.brightness !== b.brightness && Math.abs(a.brightness === 'bright' ? 1 : a.brightness === 'balanced' ? 0.5 : 0) - (b.brightness === 'bright' ? 1 : b.brightness === 'balanced' ? 0.5 : 0) > 0.49;
  const score = Math.min(1, f0Ratio * 1.6 + (genderConflict ? 0.45 : 0) + rateDelta * 0.35 + (brightConflict ? 0.15 : 0));
  const reasons: string[] = [];
  if (f0Ratio >= 0.2) reasons.push('中位基频 ' + Math.round(a.medianF0Hz) + 'Hz vs ' + Math.round(b.medianF0Hz) + 'Hz（偏差 ' + Math.round(f0Ratio * 100) + '%）');
  if (genderConflict) reasons.push('声线性别倾向不同（' + a.genderGuess + ' vs ' + b.genderGuess + '）');
  if (rateDelta >= 0.45) reasons.push('语速差异较大（' + a.syllablesPerSec.toFixed(1) + ' vs ' + b.syllablesPerSec.toFixed(1) + ' 音节/秒）');
  if (brightConflict) reasons.push('音色亮度倾向不同（' + a.brightness + ' vs ' + b.brightness + '）');
  const mismatch = f0Ratio >= 0.22 || genderConflict || (rateDelta >= 0.55 && f0Ratio >= 0.12);
  return { mismatch, score, reason: reasons.join('；') };
}

export function buildVoiceFindings(pairs: Array<{ a: ShotContext; b: ShotContext }>): FindingDraft[] {
  const out: FindingDraft[] = [];
  for (let i = 0; i < pairs.length; i += 1) {
    const { a, b } = pairs[i]!;
    if (!a.voice || !b.voice) continue;
    // Compare only when the character's voice is expected to be consistent. If both shots share a
    // bound character asset with a voice profile, prefer character-level comparison; otherwise compare
    // any analyzed voice track (skip when a shot has no analyzed audio, never fabricate findings).
    const v = compareVoiceProfiles(a.voice.profile, b.voice.profile);
    if (!v.mismatch) continue;
    out.push({
      category: 'voice', severity: v.score >= 0.6 ? 'high' : 'medium',
      title: `第 ${b.shot.shotNo} 镜与第 ${a.shot.shotNo} 镜角色音色可能不一致`,
      detail: `声纹 DSP 比对：${a.voice.label} 与 ${b.voice.label} 特征差异较大。${v.reason}。这是本地声学特征分析，仅提示可能存在音色/配音不连续，请人工试听确认。`,
      suggestion: `核对第 ${b.shot.shotNo} 镜配音是否沿用了与第 ${a.shot.shotNo} 镜一致的角色音色；必要时重新绑定角色参考音色或重配音。`,
      scriptJustification: null,
      shotAId: a.shot.id, shotANo: a.shot.shotNo, shotBId: b.shot.id, shotBNo: b.shot.shotNo,
      source: 'rule',
      evidence: { rule: 'voice_dsp_mismatch', pair: i, voiceScore: Math.round(v.score * 100) / 100, reasons: v.reason, a: { source: a.voice.source, medianF0Hz: Math.round(a.voice.profile.medianF0Hz), brightness: a.voice.profile.brightness, genderGuess: a.voice.profile.genderGuess, syllablesPerSec: Math.round(a.voice.profile.syllablesPerSec * 10) / 10 }, b: { source: b.voice.source, medianF0Hz: Math.round(b.voice.profile.medianF0Hz), brightness: b.voice.profile.brightness, genderGuess: b.voice.profile.genderGuess, syllablesPerSec: Math.round(b.voice.profile.syllablesPerSec * 10) / 10 } },
    });
  }
  return out;
}

export function propSignature(attrs: Record<string, unknown>): string {
  const keys = ['location', 'position', 'hand', 'side', 'state', 'held', 'owner'];
  const parts: string[] = [];
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === 'string' && v.trim()) parts.push(k + '=' + v.trim());
    else if (typeof v === 'boolean') parts.push(k + '=' + (v ? 'true' : 'false'));
  }
  return parts.sort().join('|');
}

export function buildRuleFindings(pairs: Array<{ a: ShotContext; b: ShotContext }>, projectAspect: string): FindingDraft[] {
  const out: FindingDraft[] = [];
  const expectedExp = aspectRatioOf(projectAspect);
  for (let i = 0; i < pairs.length; i += 1) {
    const { a, b } = pairs[i]!;
    if (b.bindings.length === 0 && a.bindings.length > 0) {
      out.push({
        category: 'character', severity: 'low',
        title: `第 ${b.shot.shotNo} 镜缺少角色/场景绑定`,
        detail: `第 ${a.shot.shotNo} 镜绑定了 ${a.bindings.length} 项设定资产，而第 ${b.shot.shotNo} 镜没有任何角色/场景绑定，可能出现人物或场景不连续。`,
        suggestion: '先为第 B 镜补齐与上一镜一致的角色/场景绑定，再生成画面。',
        scriptJustification: null,
        shotAId: a.shot.id, shotANo: a.shot.shotNo, shotBId: b.shot.id, shotBNo: b.shot.shotNo,
        source: 'rule', evidence: { rule: 'missing_bindings', pair: i, bindingsA: a.bindings.length, bindingsB: b.bindings.length },
      });
    }
    if (expectedExp && a.primaryFrame?.width && a.primaryFrame?.height && b.primaryFrame?.width && b.primaryFrame?.height) {
      const ra = a.primaryFrame.width / a.primaryFrame.height;
      const rb = b.primaryFrame.width / b.primaryFrame.height;
      if (Math.abs(ra - rb) / Math.max(ra, rb) > 0.12) {
        out.push({
          category: 'aspect', severity: 'medium',
          title: `第 ${b.shot.shotNo} 镜与第 ${a.shot.shotNo} 镜画幅不一致`,
          detail: `第 ${a.shot.shotNo} 镜画面为 ${a.primaryFrame.width}×${a.primaryFrame.height}，第 ${b.shot.shotNo} 镜画面为 ${b.primaryFrame.width}×${b.primaryFrame.height}，两镜画幅比例不同。`,
          suggestion: `重新生成或裁切第 ${b.shot.shotNo} 镜画面，使其与项目画幅 ${projectAspect} 一致。`, scriptJustification: null,
          shotAId: a.shot.id, shotANo: a.shot.shotNo, shotBId: b.shot.id, shotBNo: b.shot.shotNo,
          source: 'rule', evidence: { rule: 'aspect_mismatch', pair: i, aDims: [a.primaryFrame.width, a.primaryFrame.height], bDims: [b.primaryFrame.width, b.primaryFrame.height] },
        });
      }
    }
    // Prop position/state consistency: same prop asset bound in adjacent shots with conflicting declared location/state.
    const propsA = a.bindings.filter((x) => x.role === 'prop');
    const propsB = b.bindings.filter((x) => x.role === 'prop');
    for (const pb of propsB) {
      const pa = propsA.find((x) => x.assetId === pb.assetId);
      if (!pa) continue;
      const sa = propSignature(pa.attrs); const sb = propSignature(pb.attrs);
      if (sa && sb && sa !== sb) {
        out.push({
          category: 'prop', severity: 'medium',
          title: `道具「${pb.assetName}」在第 ${b.shot.shotNo} 镜位置/状态与前镜不一致`,
          detail: `第 ${a.shot.shotNo} 镜设定：${sa}；第 ${b.shot.shotNo} 镜设定：${sb}。同一道具在相邻镜头出现位置或状态差异，请在画面中确认道具摆放是否穿帮。`,
          suggestion: `统一道具「${pb.assetName}」的位置/状态设定，或在分镜描述里标明这是有意移动；重画第 ${b.shot.shotNo} 镜时可注明道具所在位置。`,
          scriptJustification: null,
          shotAId: a.shot.id, shotANo: a.shot.shotNo, shotBId: b.shot.id, shotBNo: b.shot.shotNo,
          source: 'rule', evidence: { rule: 'prop_position_mismatch', pair: i, propAssetId: pb.assetId, propName: pb.assetName, before: pa.attrs, after: pb.attrs },
        });
      }
    }
  }
  return out;
}

// ---------- orchestration ----------

export interface RunCheckInput {
  projectId: string;
  scope?: 'anchor' | 'episode' | 'timeline';
  shotId?: string;
  episodeId?: string | null;
  cutRevisionId?: string;
  mode?: 'auto' | 'rule_only';
  modelId?: string;
  maxPairs?: number;
  visionDelayMs?: number;
  /** Test/sandbox hook: replace provider stream for the vision call (never leaves the device). */
  visionStreamFn?: AnyStreamFn | undefined;
  /** Private object storage for reading stored keyframe/video bytes (production media lives here). */
  mediaStore?: MediaStore;
}

export async function runContinuityCheck(db: Database, box: SecretBox, actor: Actor, input: RunCheckInput): Promise<ContinuityRunRecord> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const scope = input.scope === 'episode' ? 'episode' : input.scope === 'timeline' ? 'timeline' : 'anchor';
  const mode = input.mode === 'rule_only' ? 'rule_only' : 'auto';
  const maxPairs = Math.min(20, Math.max(1, input.maxPairs ?? 8));
  const nowIso = new Date().toISOString();
  const runId = randomUUID();
  let episodeId: string | null = input.episodeId ?? null;
  const anchorShotId: string | null = input.shotId ?? null;
  let cutRevision: CutRevisionRecord | null = null;
  if (scope === 'timeline') {
    cutRevision = input.cutRevisionId ? await getCutRevision(db, input.projectId, input.cutRevisionId) : await getLatestCutRevision(db, input.projectId);
    if (!cutRevision) throw new DomainError('VALIDATION_FAILED', '还没有保存过粗剪版本，无法对时间线做穿帮检查', { code: 'CUT_REVISION_REQUIRED' });
  }
  let shots = await loadEpisodeShots(db, input.projectId, scope === 'episode' ? episodeId : null);
  if (scope === 'anchor') {
    if (!anchorShotId) throw new DomainError('VALIDATION_FAILED', '需要指定要检查的镜头 shotId', { code: 'SHOT_REQUIRED' });
    const idx = shots.findIndex((s) => s.id === anchorShotId);
    if (idx === -1) throw new DomainError('NOT_FOUND', '指定的镜头不存在于当前项目', { shotId: anchorShotId });
    shots = shots.slice(Math.max(0, idx - 1), Math.min(shots.length, idx + 2));
    episodeId = (shots[0] as ShotLite | undefined)?.episodeId ?? null;
  } else if (scope === 'episode') {
    if (shots.length === 0) throw new DomainError('VALIDATION_FAILED', '当前剧集还没有分镜，无法检查', { code: 'NO_SHOTS' });
    if (episodeId === null && shots.length > 0) episodeId = (shots[0] as ShotLite).episodeId;
  } else {
    const allShots = await loadEpisodeShots(db, input.projectId, null);
    const byId = new Map(allShots.map((s) => [s.id, s]));
    shots = [];
    for (const clip of cutRevision!.clips.slice(0, maxPairs + 1)) {
      const s = byId.get(clip.shotId);
      if (s) shots.push(s);
    }
    if (shots.length < 2) throw new DomainError('VALIDATION_FAILED', '时间线至少需要 2 个镜头才需要连续性对比', { code: 'NOT_ENOUGH_CLIPS' });
  }
  const projRow = await db.query<{ aspect: string | null }>('SELECT aspect FROM project WHERE id = ?', [input.projectId]).catch(() => ({ rows: [] as Array<{ aspect: string | null }> }));
  const projectAspect = String(projRow.rows[0]?.aspect ?? '16:9');

  await db.query(
    'INSERT INTO continuity_check_run (id, project_id, episode_id, scope, mode, status, anchor_shot_id, cut_revision_id, cut_revision_no, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [runId, input.projectId, episodeId, scope === 'anchor' ? 'shot_pair' : scope, mode, 'queued', anchorShotId ?? cutRevision?.clips?.[0]?.shotId ?? shots[0]?.id ?? null, cutRevision?.id ?? null, cutRevision?.revisionNo ?? null, actor.userId, nowIso],
  );

  const contexts: ShotContext[] = [];
  for (const s of shots) contexts.push(await loadShotContext(db, input.projectId, s, input.mediaStore));
  const pairs: Array<{ a: ShotContext; b: ShotContext }> = [];
  for (let i = 0; i < contexts.length - 1 && pairs.length < maxPairs; i += 1) pairs.push({ a: contexts[i]!, b: contexts[i + 1]! });

  const budget = await getBudgetSummary(db, input.projectId).catch(() => null);
  if (budget && budget.budgetLimit > 0 && budget.available <= 0) {
    throw new DomainError('FORBIDDEN', '项目预算已用尽（剩余 ' + (budget.available / 100).toFixed(2) + ' 元），无法启动穿帮检查', { code: 'BUDGET_EXHAUSTED' });
  }
  const visionRoute = mode === 'auto' ? await pickVisionRoute(db, box, input.projectId, input.modelId) : null;

  await db.query("UPDATE continuity_check_run SET status = 'running', started_at = ?, model_id = ?, channel_id = ?, vision_used = ? WHERE id = ?", [new Date().toISOString(), visionRoute?.modelId ?? null, visionRoute?.channelId ?? null, visionRoute ? 1 : 0, runId]);

  const pushFinding = async (f: FindingDraft, isTimeline: boolean, sequenceFrame: number | null, timecodeSeconds: number | null): Promise<string> => {
    const fid = randomUUID();
    await db.query(
      'INSERT INTO continuity_finding (id, project_id, run_id, category, severity, status, scope, episode_id, shot_a_id, shot_a_no, shot_b_id, shot_b_no, cut_revision_id, sequence_frame, timecode_seconds, title, detail, suggestion, script_justification, source, evidence_json, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [fid, input.projectId, runId, f.category, f.severity, 'open', isTimeline ? 'timeline' : 'shot_pair', episodeId, f.shotAId, f.shotANo, f.shotBId, f.shotBNo, cutRevision?.id ?? null, sequenceFrame, timecodeSeconds, f.title, f.detail, f.suggestion, f.scriptJustification, f.source, JSON.stringify(f.evidence ?? {}), new Date().toISOString(), new Date().toISOString()],
    );
    return fid;
  };

  const summary: Record<string, unknown> = { ruleEngine: 'local', pairs: pairs.length, visionRoute: visionRoute?.modelId ?? null };
  for (const f of buildRuleFindings(pairs, projectAspect)) await pushFinding(f, scope === 'timeline', null, null);
  // Voice DSP cross-shot comparison (local deterministic acoustic features, 0 model quota).
  const voiceDrafts = buildVoiceFindings(pairs);
  for (const f of voiceDrafts) await pushFinding(f, scope === 'timeline', null, null);
  if (voiceDrafts.length > 0) summary.voiceDspFindings = voiceDrafts.length;
  const voiceAnalyzedCount = contexts.filter((c) => c.voice !== null).length;
  if (voiceAnalyzedCount > 0) summary.voiceDspAnalyzedShots = voiceAnalyzedCount; else summary.voiceDspSkippedReason = 'NO_AUDIO_FOR_VOICE_DSP';

  let tokensIn = 0; let tokensOut = 0; let costMinor = 0; let pairsChecked = 0;
  let errorCode: string | null = null; let errorMessage: string | null = null;
  try {
    if (mode === 'auto' && visionRoute) {
      for (let i = 0; i < pairs.length; i += 1) {
        const { a, b } = pairs[i]!;
        const images: Array<{ b64: string; mime: string }> = [];
        const labels: string[] = [];
        const pushFrame = async (ctx: ShotContext, tag: string): Promise<boolean> => {
          const ff = ctx.ff; const vid = ctx.video;
          const vidB64 = vid?.fileId ? midFrameCache.get(vid.fileId) : undefined;
          if (vidB64) { images.push(vidB64); labels.push(`图 ${images.length}：${tag}`); return true; }
          if (ff?.fileId) {
            const loaded = await loadImageBase64(db, input.projectId, ff.fileId, input.mediaStore);
            if (loaded) { images.push(loaded); labels.push(`图 ${images.length}：${tag}`); return true; }
          }
          return false;
        };
        const hasA = await pushFrame(a, `镜头 A（第 ${a.shot.shotNo} 镜 ${a.shot.title}）`);
        const hasB = await pushFrame(b, `镜头 B（第 ${b.shot.shotNo} 镜 ${b.shot.title}）`);
        if (!hasA || !hasB) { summary.pairsSkipped = num(summary.pairsSkipped) + 1; continue; }
        for (const ref of a.referenceImages.slice(0, 1)) {
          const loaded = await loadImageBase64(db, input.projectId, ref.fileId, input.mediaStore).catch(() => null);
          if (loaded) { images.push(loaded); labels.push('参考设定：' + ref.label); }
        }
        const userText = buildComparePrompt(a, b, labels);
        const res = await callVisionModel(visionRoute, VISION_SYSTEM_PROMPT, userText, images, 1200, undefined, input.visionStreamFn);
        tokensIn += res.tokensIn; tokensOut += res.tokensOut;
        costMinor += computePlanningCost(visionRoute.unitAmount, res.tokensIn + res.tokensOut, visionRoute.minimumCharge);
        pairsChecked += 1;
        const raw = extractJsonArray(res.text);
        for (const f of normalizeRawFindings(raw, { a, b }, i)) await pushFinding(f, scope === 'timeline', null, null);
        if (input.visionDelayMs && input.visionDelayMs > 0) await new Promise((r) => setTimeout(r, input.visionDelayMs));
      }
    }
    if (mode === 'auto' && !visionRoute) summary.visionSkippedReason = 'NO_VISION_MODEL';
    else if (mode === 'auto' && visionRoute && pairsChecked === 0) summary.visionSkippedReason = 'NO_READABLE_FRAMES';
    const countRow = await db.query<{ total: number | string | null; high: number | string | null; medium: number | string | null }>(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN severity = 'high' THEN 1 ELSE 0 END) AS high, SUM(CASE WHEN severity = 'medium' THEN 1 ELSE 0 END) AS medium FROM continuity_finding WHERE run_id = ?", [runId],
    );
    const total = num(countRow.rows[0]?.total); const high = num(countRow.rows[0]?.high); const medium = num(countRow.rows[0]?.medium);
    const finishIso = new Date().toISOString();
    await db.query(
      "UPDATE continuity_check_run SET status = 'completed', finished_at = ?, checked_pairs = ?, finding_count = ?, high_count = ?, medium_count = ?, tokens_in = ?, tokens_out = ?, cost_minor = ?, summary_json = ? WHERE id = ?",
      [finishIso, pairsChecked, total, high, medium, tokensIn, tokensOut, costMinor, JSON.stringify({ ...summary, visionUsed: Boolean(visionRoute) && pairsChecked > 0 }), runId],
    );
    await appendProjectEvent(db, { projectId: input.projectId, type: 'continuity.check_completed', actorUserId: actor.userId, payload: { runId, scope, pairs: pairsChecked, findings: total, costMinor, modelId: visionRoute?.modelId ?? null }, now: new Date() }).catch(() => undefined);
  } catch (err) {
    errorCode = err instanceof DomainError ? err.code : 'QC_FAILED';
    errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 400);
    await db.query("UPDATE continuity_check_run SET status = 'failed', finished_at = ?, error_code = ?, error_message = ?, tokens_in = ?, tokens_out = ?, cost_minor = ?, summary_json = ? WHERE id = ?", [new Date().toISOString(), errorCode, errorMessage, tokensIn, tokensOut, costMinor, JSON.stringify({ ...summary, errorCode }), runId]).catch(() => undefined);
  }
  return getContinuityRun(db, input.projectId, runId);
}

async function findingsOfRun(db: DbExecutor, projectId: string, runId: string): Promise<ContinuityFindingRecord[]> {
  const fRows = await db.query<FindingRow>("SELECT * FROM continuity_finding WHERE run_id = ? AND project_id = ? ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC, created_at ASC", [runId, projectId]);
  return fRows.rows.map(mapFinding);
}

export async function getContinuityRun(db: DbExecutor, projectId: string, runId: string): Promise<ContinuityRunRecord> {
  const runRows = await db.query<RunRow>('SELECT * FROM continuity_check_run WHERE id = ? AND project_id = ?', [runId, projectId]);
  const row = runRows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', '穿帮检查记录不存在', { runId });
  return mapRun(row, await findingsOfRun(db, projectId, runId));
}

export async function listContinuityRuns(db: DbExecutor, actor: Actor, projectId: string, limit = 10): Promise<{ runs: ContinuityRunRecord[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<RunRow>('SELECT * FROM continuity_check_run WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', [projectId, Math.min(50, Math.max(1, limit))]);
  const runs: ContinuityRunRecord[] = [];
  for (const r of rows.rows) runs.push(mapRun(r, await findingsOfRun(db, projectId, r.id)));
  return { runs };
}

export async function listFindings(db: DbExecutor, actor: Actor, projectId: string, opts: { status?: string; shotId?: string; limit?: number } = {}): Promise<{ findings: ContinuityFindingRecord[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const where = ['project_id = ?']; const params: unknown[] = [projectId];
  if (opts.status && (FINDING_STATUSES as readonly string[]).includes(opts.status)) { where.push('status = ?'); params.push(opts.status); }
  if (opts.shotId) { where.push('(shot_a_id = ? OR shot_b_id = ?)'); params.push(opts.shotId, opts.shotId); }
  const rows = await db.query<FindingRow>("SELECT * FROM continuity_finding WHERE " + where.join(' AND ') + " ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC, created_at DESC, id DESC LIMIT ?", [...params, Math.min(200, Math.max(1, opts.limit ?? 100))]);
  return { findings: rows.rows.map(mapFinding) };
}

// ---------- finding actions ----------

export interface FindingActionInput { action: 'repair' | 'story_intent' | 'ignore' | 'resolve' | 'reopen'; note?: string; instruction?: string; targetShotId?: string; conversationId?: string; }

export async function updateFindingAction(db: Database, actor: Actor, projectId: string, findingId: string, patch: FindingActionInput): Promise<{ finding: ContinuityFindingRecord; actionRequestId: string | null; conversationId: string | null; memoryKey: string | null }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const rows = await db.query<FindingRow>('SELECT * FROM continuity_finding WHERE id = ? AND project_id = ?', [findingId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', '穿帮问题不存在', { findingId });
  const cur = mapFinding(row);
  const nowIso = new Date().toISOString();
  const note = String(patch.note ?? '').trim().slice(0, 500);
  let memoryKey: string | null = null;
  let actionRequestId: string | null = cur.actionRequestId;
  let actionConversationId: string | null = null;
  let status: FindingStatus = cur.status;
  if (patch.action === 'ignore') status = 'ignored';
  else if (patch.action === 'resolve') status = 'resolved';
  else if (patch.action === 'reopen') { status = 'open'; }
  else if (patch.action === 'story_intent') {
    status = 'story_intent';
    memoryKey = `第${cur.shotANo ?? '?'}→${cur.shotBNo ?? '?'}镜·${cur.title.slice(0, 24)}`;
    try {
      await upsertProjectMemory(db, projectId, {
        category: 'plot', key: memoryKey,
        content: `用户标记为剧情需要（穿帮检查）：${cur.title}。${cur.detail.slice(0, 400)}${note ? ' 补充说明：' + note : ''}`,
        status: 'confirmed', locked: true, source: 'user', userId: actor.userId,
      });
    } catch { memoryKey = null; }
  } else if (patch.action === 'repair') {
    status = 'repairing';
    const targetShotId = patch.targetShotId || cur.shotBId || cur.shotAId;
    const targetShot = await db.query<{ id: string; shot_no: number | string; title: string }>('SELECT id, shot_no, title FROM shot WHERE id = ? AND project_id = ?', [targetShotId ?? '', projectId]);
    if (targetShot.rows[0]) {
      const shotNo = num(targetShot.rows[0].shot_no, cur.shotBNo ?? cur.shotANo ?? 0);
      const instruction = String(patch.instruction ?? '').trim() || ('只修复出现问题的那一镜，保持其他镜头与已定稿角色外观/服装不变：' + cur.title + '。' + cur.suggestion);
      const prompt = `修复第 ${shotNo} 镜的穿帮问题：${cur.title}。\n差异：${cur.detail.slice(0, 500)}\n修复要求：${instruction.slice(0, 800)}\n要求：保留已定稿角色/场景资产的外观与非问题元素，只调整出问题的部分。`;
      // Reference media: the other shot's frame (to keep consistency) + this shot's current frame.
      const otherShotId = targetShotId === cur.shotBId ? cur.shotAId : cur.shotBId;
      const refs: string[] = [];
      for (const sid of [otherShotId, targetShotId]) {
        if (!sid) continue;
        const rr = await db.query<{ media_object_id: string | null; file_id: string | null }>(
          "SELECT ic.media_object_id, ic.file_id FROM image_candidate ic JOIN shot_generation sg ON sg.generation_id = ic.generation_id WHERE ic.project_id = ? AND sg.project_id = ? AND sg.shot_id = ? AND ic.status = 'ready' ORDER BY ic.created_at DESC LIMIT 1",
          [projectId, projectId, sid],
        ).catch(() => ({ rows: [] as Array<{ media_object_id: string | null; file_id: string | null }> }));
        const mo = rr.rows[0]?.media_object_id;
        if (mo && !refs.includes(mo)) refs.push(mo);
      }
      let convId = patch.conversationId ?? null;
      if (convId) {
        await requireConversationAccess(db, actor, convId, 'content_write').catch(() => { convId = null; });
      }
      if (!convId) convId = await ensureProjectQcConversation(db, actor, projectId);
      const action = await createActionRequest(db, {
        conversationId: convId, projectId, actorUserId: actor.userId, toolName: 'generate_image',
        args: { prompt, shotId: targetShotId, candidates: 1, ...(refs.length > 0 ? { referenceMediaIds: refs.slice(0, 4) } : {}) },
      });
      await attachActionCardToTranscript(db, { conversationId: convId, turnId: null, projectId, action });
      actionRequestId = action.id;
      actionConversationId = convId;
    }
  } else {
    throw new DomainError('VALIDATION_FAILED', '未知的穿帮处理动作', { action: patch.action });
  }
  const mergedNote = [cur.actionNote, note].filter(Boolean).join(' | ').slice(-500);
  await db.query('UPDATE continuity_finding SET status = ?, action_note = ?, action_by = ?, action_at = ?, action_request_id = ?, updated_at = ? WHERE id = ?', [status, mergedNote, actor.userId, nowIso, actionRequestId, nowIso, findingId]);
  const updated = (await db.query<FindingRow>('SELECT * FROM continuity_finding WHERE id = ?', [findingId])).rows[0]!;
  return { finding: mapFinding(updated), actionRequestId, conversationId: actionConversationId, memoryKey };
}

export async function ensureProjectQcConversation(db: Database, actor: Actor, projectId: string): Promise<string> {
  const title = 'AI 质检与返修';
  const existing = await db.query<{ id: string }>('SELECT id FROM conversation WHERE project_id = ? AND title = ? ORDER BY created_at ASC LIMIT 1', [projectId, title]);
  if (existing.rows[0]) return existing.rows[0].id;
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query('INSERT INTO conversation (id, project_id, title, created_by, status, context_version, next_event_seq, planning_cost_minor, planning_tokens_in, planning_tokens_out, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, projectId, title, actor.userId, 'active', 1, 0, 0, 0, 0, nowIso, nowIso]);
  return id;
}

// ---------- pre-export local check ----------

export interface PreExportCheckItem { id: string; label: string; status: 'pass' | 'warn' | 'fail'; detail: string; }
export interface PreExportCheckReport { revisionId: string; revisionNo: number; ready: boolean; items: PreExportCheckItem[]; generatedAt: string; }

export async function preExportCheck(db: DbExecutor, actor: Actor, projectId: string, cutRevisionId?: string): Promise<PreExportCheckReport> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rev = cutRevisionId ? await getCutRevision(db, projectId, cutRevisionId) : await getLatestCutRevision(db, projectId);
  if (!rev) throw new DomainError('VALIDATION_FAILED', '还没有保存粗剪版本，无法做导出前检查', { code: 'CUT_REVISION_REQUIRED' });
  const items: PreExportCheckItem[] = [];
  const projRow = await db.query<{ aspect: string | null }>('SELECT aspect FROM project WHERE id = ?', [projectId]);
  const projectAspect = String(projRow.rows[0]?.aspect ?? '16:9');
  const missing: string[] = [];
  const aspectMismatch: string[] = [];
  const clipDims: string[] = [];
  const expectedExp = aspectRatioOf(projectAspect) ?? 16 / 9;
  for (const clip of rev.clips) {
    const media = await db.query<{ file_id: string | null; width: number | null; height: number | null }>(
      'SELECT mo.file_id, mo.width, mo.height FROM cut_clip_media ccm LEFT JOIN media_object mo ON mo.id = ccm.media_object_id WHERE ccm.clip_id = ? LIMIT 1', [clip.id],
    ).catch(() => ({ rows: [] as Array<{ file_id: string | null; width: number | null; height: number | null }> }));
    let m = media.rows[0];
    if ((!m || !m.file_id) && clip.candidateId) {
      const cand = await db.query<{ file_id: string | null; width: number | null; height: number | null }>(
        "SELECT file_id, width, height FROM image_candidate WHERE id = ? AND project_id = ? AND status = 'ready' LIMIT 1", [clip.candidateId, projectId],
      ).catch(() => ({ rows: [] as Array<{ file_id: string | null; width: number | null; height: number | null }> }));
      if (cand.rows[0]?.file_id) m = cand.rows[0];
    }
    if (!m || !m.file_id) { missing.push(`第 ${clip.clipOrder} 段（第 ${clip.shotNo} 镜）`); continue; }
    if (m.width && m.height) {
      const ratio = m.width / m.height;
      if (Math.abs(ratio - expectedExp) / expectedExp > 0.12) aspectMismatch.push(`第 ${clip.shotNo} 镜（${m.width}×${m.height}）`);
      clipDims.push(`${clip.shotNo}:${m.width}×${m.height}`);
    }
  }
  items.push({ id: 'clips', label: '片段与媒体完整性', status: rev.clips.length === 0 || missing.length > 0 ? 'fail' : 'pass', detail: rev.clips.length === 0 ? '时间线没有任何片段' : missing.length > 0 ? '缺少媒体文件：' + missing.join('、') : `共 ${rev.clips.length} 个片段，全部有媒体源` });
  items.push({ id: 'aspect', label: '画幅一致（项目画幅 ' + projectAspect + '）', status: aspectMismatch.length > 0 ? 'warn' : 'pass', detail: aspectMismatch.length > 0 ? '以下片段画幅与项目不一致，渲染会加黑边：' + aspectMismatch.join('、') : (clipDims.length > 0 ? '检测片段尺寸：' + clipDims.join(', ') : '片段未记录像素尺寸，按渲染输出参数缩放') });
  items.push({ id: 'subtitles', label: '字幕轨', status: rev.cues.length === 0 ? 'warn' : 'pass', detail: rev.cues.length === 0 ? '当前粗剪没有字幕（审片/成片可能缺字幕，可先添加字幕轨）' : `已配置 ${rev.cues.length} 条字幕` });
  const clipMediaKinds = await db.query<{ clip_id: string; source_kind: string }>('SELECT clip_id, source_kind FROM cut_clip_media WHERE project_id = ?', [projectId]).catch(() => ({ rows: [] as Array<{ clip_id: string; source_kind: string }> }));
  const clipIds = new Set(rev.clips.map((c) => c.id));
  const kinds = new Set(clipMediaKinds.rows.filter((r) => clipIds.has(r.clip_id)).map((r) => r.source_kind));
  items.push({ id: 'audio', label: '音轨', status: kinds.has('video') ? 'pass' : 'warn', detail: kinds.has('video') ? '包含视频来源片段，渲染时保留原音轨' : '全部为静态首帧/图片片段，将导出静音视频' });
  const jobRows = await db.query<{ state: string }>("SELECT state FROM job WHERE project_id = ? AND kind NOT LIKE 'local.%' ORDER BY created_at DESC LIMIT 40", [projectId]).catch(() => ({ rows: [] as Array<{ state: string }> }));
  const jobStates = jobRows.rows.map((r) => r.state);
  const activeJobs = jobStates.filter((s) => ['queued', 'submitting', 'accepted', 'collecting'].includes(s)).length;
  const failedJobs = jobStates.filter((s) => ['failed', 'rejected', 'expired', 'cancelled'].includes(s)).length;
  items.push({ id: 'jobs', label: '未完成任务', status: activeJobs > 0 ? 'warn' : 'pass', detail: activeJobs > 0 ? `还有 ${activeJobs} 个生成任务进行中，导出前建议等待或手动确认` : (failedJobs > 0 ? `进行中 0 个；历史失败 ${failedJobs} 个（不影响本次导出）` : '没有进行中的生成任务') });
  const blockingRows = await db.query<{ blocking: boolean | number | string | null; status: string | null }>(
    'SELECT a.blocking, r.status AS status FROM review_annotation a LEFT JOIN review_annotation_resolution r ON r.annotation_id = a.id WHERE a.project_id = ?',
    [projectId],
  ).catch(() => ({ rows: [] as Array<{ blocking: boolean | number | string | null; status: string | null }> }));
  const blockingOpen = blockingRows.rows.filter((r) => (r.blocking === true || Number(r.blocking) === 1) && r.status !== 'resolved' && r.status !== 'wont_fix').length;
  items.push({ id: 'blocking', label: '阻断性审片批注', status: blockingOpen > 0 ? 'fail' : 'pass', detail: blockingOpen > 0 ? `还有 ${blockingOpen} 条阻断性批注未解决` : '没有未解决的阻断性批注' });
  const opFindings = await db.query<{ count: number | string | null }>("SELECT COUNT(*) AS count FROM continuity_finding WHERE project_id = ? AND status = 'open' AND severity = 'high'", [projectId]).catch(() => ({ rows: [] as Array<{ count: number | string | null }> }));
  const openHigh = num(opFindings.rows[0]?.count);
  items.push({ id: 'findings', label: '高分穿帮问题', status: openHigh > 0 ? 'warn' : 'pass', detail: openHigh > 0 ? `还有 ${openHigh} 个高严重度穿帮问题未处理（可标记为剧情需要或忽略）` : '没有未处理的高严重度穿帮问题' });
  let ffmpegOk = false;
  try { const tools = resolveFfmpegTools(); const r = await runSpawn(tools.ffmpegPath, ['-version'], 4000); ffmpegOk = r.code === 0; } catch { ffmpegOk = false; }
  items.push({ id: 'ffmpeg', label: '本地渲染引擎', status: ffmpegOk ? 'pass' : 'warn', detail: ffmpegOk ? '本机 ffmpeg 可用，可导出 MP4' : '未检测到本机 ffmpeg，仍可导出审片包 ZIP' });
  const ready = items.every((i) => i.status !== 'fail');
  return { revisionId: rev.id, revisionNo: rev.revisionNo, ready, items, generatedAt: new Date().toISOString() };
}
