/** Pure presentation helpers for image/video generation cards in chat. */

export const GENERATION_TERMINAL_STATUSES = ['succeeded', 'failed', 'partial', 'cancelled'] as const;

export function isGenerationTerminal(status: string | undefined): boolean {
  return typeof status === 'string' && (GENERATION_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function generationStatusLabel(status: string | undefined, readyCount = 0, totalCount = 1): string {
  switch (status) {
    case 'succeeded': return '生成完成';
    case 'partial': return '部分完成（' + String(readyCount) + '/' + String(totalCount) + '）';
    case 'failed': return '生成失败';
    case 'cancelled': return '已取消';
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
