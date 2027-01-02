/** Pure presentation helpers for image/video generation cards in chat. */

export const GENERATION_TERMINAL_STATUSES = ['succeeded', 'failed', 'partial', 'cancelled', 'not_found'] as const;

/** Tools whose confirmation/action cards track a background media generation or local video task. */
export const GENERATION_TRACKING_TOOLS: ReadonlySet<string> = new Set([
  'generate_image', 'generate_video', 'edit_video', 'concat_videos', 'start_render_export',
]);

/**
 * Frame capture is a synchronous tool, NOT a background generation job: its image belongs inside the
 * collapsible tool-trace row (like other tools), never as a standalone full-width card in the chat flow.
 */
export function isInlineTraceTool(toolName: string): boolean {
  return toolName === 'capture_video_frame' || toolName === 'compose_character_dossier';
}

export interface ActionCardLike {
  status: string;
  toolName: string;
  result?: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

/** Extracts backend generationId / jobId / direct fileIds stored on a confirmation card's result. */
export function resolveCardGenerationRefs(action: ActionCardLike): { generationId: string | null; jobId: string | null; fileIds: string[]; kind: 'image' | 'video' } {
  const res = isRecord(action.result) ? action.result : {};
  const generationId = typeof res.generationId === 'string' && res.generationId ? res.generationId : null;
  const jobId = typeof res.jobId === 'string' && res.jobId ? res.jobId : null;
  const fileIds: string[] = [];
  if (typeof res.fileId === 'string' && res.fileId) fileIds.push(res.fileId);
  if (Array.isArray(res.candidates)) {
    for (const c of res.candidates) {
      if (isRecord(c) && typeof c.fileId === 'string' && c.fileId && !fileIds.includes(c.fileId)) fileIds.push(c.fileId);
    }
  }
  if (Array.isArray(res.readyFiles)) {
    for (const f of res.readyFiles) {
      if (isRecord(f) && typeof f.fileId === 'string' && f.fileId && !fileIds.includes(f.fileId)) fileIds.push(f.fileId);
    }
  }
  const kind: 'image' | 'video' = res.kind === 'video' || (res.kind !== 'image' && (action.toolName === 'generate_video' || action.toolName === 'edit_video' || action.toolName === 'concat_videos')) ? 'video' : 'image';
  return { generationId, jobId, fileIds, kind };
}

export function hasCardGenerationRefs(action: ActionCardLike): boolean {
  const refs = resolveCardGenerationRefs(action);
  return refs.generationId !== null || refs.jobId !== null || refs.fileIds.length > 0;
}

/**
 * Whether a cancelled confirmation card is ONLY "cancelled request" (nothing ever submitted to the
 * background) versus having an underlying background job whose real state must still be shown.
 */
export function shouldShowRealGenerationDespiteCancelled(action: ActionCardLike): boolean {
  return action.status === 'cancelled' && hasCardGenerationRefs(action);
}

/**
 * Decides which non-inline action cards should still surface in the transcript so old tasks from
 * interrupted/failed/cancelled turns can always be seen, cancelled, or deleted.
 */
export function selectVisibleOrphanActions<T extends ActionCardLike & { id: string; createdAt: string }>(
  actions: readonly T[],
  inlineActionIds: ReadonlySet<string>,
  dismissedActionIds: ReadonlySet<string>,
  nowMs: number = Date.now(),
): T[] {
  const out: T[] = [];
  for (const a of actions) {
    if (isInlineTraceTool(a.toolName)) continue; // frame captures live inside the tool trace fold, never as orphan cards
    if (inlineActionIds.has(a.id) || dismissedActionIds.has(a.id)) continue;
    if (a.status === 'pending' || a.status === 'executing') { out.push(a); continue; }
    // Never hide non-config background generation cards that failed to attach to a message
    // (e.g. turn was cancelled or failed before completeTurn) — surface recent ones for management.
    if (GENERATION_TRACKING_TOOLS.has(a.toolName) && hasCardGenerationRefs(a)) {
      const ageMs = nowMs - (Date.parse(a.createdAt) || 0);
      if (ageMs < 7 * 24 * 3600_000 || a.status === 'executed') out.push(a);
    }
  }
  return out;
}

export function isPureCancelledPlaceholder(action: ActionCardLike): boolean {
  return action.status === 'cancelled' && !hasCardGenerationRefs(action);
}

export function isGenerationTerminal(status: string | undefined): boolean {
  return typeof status === 'string' && (GENERATION_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function generationStatusLabel(status: string | undefined, readyCount = 0, totalCount = 1): string {
  switch (status) {
    case 'succeeded': return '生成完成';
    case 'partial': return '部分完成（' + String(readyCount) + '/' + String(totalCount) + '）';
    case 'failed': return '生成失败';
    case 'cancelled': return '已取消';
    case 'not_found': return '记录已不存在';
    case 'error': return '提交异常';
    case 'queued': return '排队等待中';
    default:
      return readyCount > 0
        ? '已出 ' + String(readyCount) + '/' + String(Math.max(totalCount, readyCount)) + ' 张，其余生成中…'
        : '后台生成中';
  }
}

export interface GenerationCandidateLike {
  candidateId?: string;
  status?: string;
  jobState?: string;
  fileId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface GenerationStatusLike {
  status?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  detail?: string;
  protocol?: string | null;
  channelName?: string | null;
  jobState?: string;
  failedCount?: number;
  readyCount?: number;
  candidates?: GenerationCandidateLike[];
}

/** Collects deduplicated human-readable failure/error lines for a generation. */
export function collectGenerationErrors(q: GenerationStatusLike | undefined | null): string[] {
  if (!q) return [];
  const out: string[] = [];
  const push = (msg: string | null | undefined, code?: string | null): void => {
    const clean = (msg ?? '').trim();
    const line = clean
      ? (code && !clean.includes(code) ? '[' + code + '] ' : '') + clean
      : (code ? '错误码：' + code : '');
    if (line && !out.includes(line)) out.push(line);
  };
  for (const c of q.candidates ?? []) {
    if (c.errorCode === 'CANCELLED') continue;
    if (c.status === 'failed' || (c.errorCode && c.status !== 'ready')) {
      push(c.errorMessage, c.errorCode);
    } else if (c.jobState === 'acceptance_unknown' || c.jobState === 'rejected' || c.jobState === 'expired') {
      push(c.errorMessage ?? '任务状态异常（' + String(c.jobState) + '）', c.errorCode);
    }
  }
  if (out.length === 0 && (q.status === 'failed' || q.status === 'partial' || q.status === 'error')) {
    push(q.errorMessage ?? q.detail, q.errorCode);
  }
  // While still running, surface non-fatal last-attempt errors only via detail (not as hard failure banner)
  return out.slice(0, 4);
}

export function protocolShortLabel(protocol: string | null | undefined): string {
  switch (protocol) {
    case 'xai_video': return '视频 /v1/videos 接口';
    case 'ark_video': return '火山原生 /api/v3 接口';
    case 'openai_compatible': return 'OpenAI 兼容接口';
    case 'deepseek': return 'DeepSeek 接口';
    default: return protocol ?? '';
  }
}
