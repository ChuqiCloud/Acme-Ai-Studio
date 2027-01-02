import type { ConversationEvent, Message, Turn } from './types';

export interface ToolTraceItem {
  id: string;
  toolName: string;
  label: string;
  isError: boolean;
  summary: string;
  running: boolean;
  /** Optional structured result attached to tool_result (e.g. capture_video_frame fileId for inline thumb inside fold). */
  detail?: Record<string, unknown>;
}

export interface TurnTrace {
  turnId: string | null;
  reasoning: string;
  reasoningMs: number | null;
  tools: ToolTraceItem[];
  /** Latest system recovery notice for this turn (e.g. auto-continuing after output token limit). */
  notice: string | null;
  /** Unpersisted assistant text streamed so far (used while active or until messages refetch lands). */
  streamedText: string;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  isActive: boolean;
  hasTerminalEvent: boolean;
  phase: 'thinking' | 'tool' | 'writing' | 'idle';
}

const EMPTY_ARRAY: never[] = [];
export const EMPTY_TRACE: TurnTrace = Object.freeze({
  turnId: null, reasoning: '', reasoningMs: null, tools: EMPTY_ARRAY, notice: null, streamedText: '',
  startedAtMs: null, finishedAtMs: null, isActive: false, hasTerminalEvent: false, phase: 'idle',
});

const isTerminalEv = (t: string): boolean => t === 'turn_completed' || t === 'turn_failed' || t === 'turn_cancelled' || t === 'planning_blocked';

/** Extract a turn's live (or event-log reconstructed) trace from ordered conversation events. */
export function buildTurnTraceFromEvents(
  turnId: string | null,
  events: readonly ConversationEvent[],
  isActive: boolean,
): TurnTrace {
  if (!turnId) return EMPTY_TRACE;
  const mine = events.filter((e) => e.turnId === turnId);
  let reasoning = '';
  let streamedText = '';
  let notice: string | null = null;
  let reasoningFirstAt: number | null = null;
  let reasoningLastAt: number | null = null;
  let startedAtMs: number | null = null;
  let finishedAtMs: number | null = null;
  let hasTerminalEvent = false;
  let lastPhase: TurnTrace['phase'] = 'thinking';
  const toolsByKey = new Map<string, ToolTraceItem>();
  const tools: ToolTraceItem[] = [];

  for (const e of mine) {
    const ts = Date.parse(e.createdAt) || Date.now();
    if (e.type === 'turn_started') {
      if (startedAtMs === null) startedAtMs = ts;
      lastPhase = 'thinking';
    } else if (e.type === 'reasoning_delta') {
      const d = String(e.payload.delta ?? '');
      if (d) {
        reasoning += d;
        if (reasoningFirstAt === null) reasoningFirstAt = ts;
        reasoningLastAt = ts;
        lastPhase = 'thinking';
      }
    } else if (e.type === 'text_delta') {
      const d = String(e.payload.delta ?? '');
      if (d) {
        streamedText += d;
        lastPhase = 'writing';
      }
    } else if (e.type === 'tool_call') {
      const id = String(e.payload.toolCallId ?? e.id);
      const key = id + ':' + toolsByKey.size;
      // Match result back to the specific call id (tool_call ids are unique per call).
      const item: ToolTraceItem = {
        id: id || key,
        toolName: String(e.payload.toolName ?? 'tool'),
        label: String(e.payload.label ?? e.payload.toolName ?? '工具'),
        isError: false, summary: '', running: true,
      };
      tools.push(item);
      if (item.id) toolsByKey.set('id:' + item.id, item);
      toolsByKey.set('n:' + (tools.length - 1), item);
      lastPhase = 'tool';
    } else if (e.type === 'tool_result') {
      const id = String(e.payload.toolCallId ?? '');
      let target = id ? toolsByKey.get('id:' + id) : undefined;
      if (!target) {
        // Fallback: most recent running tool with same toolName
        const toolName = String(e.payload.toolName ?? '');
        for (let i = tools.length - 1; i >= 0; i--) {
          if (tools[i]!.running && tools[i]!.toolName === toolName) { target = tools[i]; break; }
        }
      }
      if (target) {
        target.running = false;
        target.isError = Boolean(e.payload.isError);
        target.summary = String(e.payload.summary ?? '').slice(0, 600);
        if (e.payload.detail && typeof e.payload.detail === 'object' && !Array.isArray(e.payload.detail)) {
          target.detail = e.payload.detail as Record<string, unknown>;
        } else if (target.toolName === 'capture_video_frame' || target.toolName === 'compose_character_dossier') {
          // Fallback: extract fileId from tool result summary JSON string when backend didn't send detail.
          try {
            const p = JSON.parse(target.summary) as Record<string, unknown>;
            if (typeof p.fileId === 'string') target.detail = { fileId: p.fileId, timestampSeconds: p.timestampSeconds };
          } catch { /* ignore */ }
        }
      }
      // After a tool result, model will think again before next action.
      lastPhase = 'thinking';
    } else if (e.type === 'agent_notice') {
      const m = String(e.payload.message ?? '').trim();
      if (m) {
        notice = m;
        reasoning = (reasoning ? reasoning + '\n' : '') + '[系统] ' + m;
      }
      lastPhase = 'thinking';
    } else if (isTerminalEv(e.type)) {
      hasTerminalEvent = true;
      if (finishedAtMs === null) finishedAtMs = ts;
    }
  }

  const active = isActive && !hasTerminalEvent;
  if (!active) {
    for (const t of tools) t.running = false;
  }
  const anyRunningTool = tools.some((t) => t.running);
  const phase: TurnTrace['phase'] = !active ? 'idle' : anyRunningTool ? 'tool' : streamedText.length > 0 && lastPhase === 'writing' ? 'writing' : 'thinking';
  const reasoningMs = reasoningFirstAt !== null && reasoningLastAt !== null
    ? Math.max(0, reasoningLastAt - reasoningFirstAt)
    : null;

  return {
    turnId, reasoning, reasoningMs, tools, notice, streamedText,
    startedAtMs, finishedAtMs: active ? null : (finishedAtMs ?? null),
    isActive: active, hasTerminalEvent, phase,
  };
}

/** Build trace for an already-persisted assistant message from its contentJson metadata + turn record. */
export function buildTurnTraceFromMessage(message: Message, turn: Turn | undefined): TurnTrace {
  const cj = (message.contentJson ?? {}) as Record<string, unknown>;
  const reasoning = typeof cj.reasoning === 'string' ? cj.reasoning : '';
  const reasoningMs = typeof cj.reasoningMs === 'number' && Number.isFinite(cj.reasoningMs) ? cj.reasoningMs : null;
  const rawTools = Array.isArray(cj.toolTrace) ? cj.toolTrace as Array<Record<string, unknown>> : [];
  const tools: ToolTraceItem[] = rawTools.map((t, i) => {
    const toolName = String(t.toolName ?? 'tool');
    let detail: Record<string, unknown> | undefined = (t.detail && typeof t.detail === 'object' && !Array.isArray(t.detail)) ? t.detail as Record<string, unknown> : undefined;
    if (!detail && (toolName === 'capture_video_frame' || toolName === 'compose_character_dossier') && typeof t.summary === 'string') {
      try {
        const p = JSON.parse(t.summary) as Record<string, unknown>;
        if (typeof p.fileId === 'string') detail = { fileId: p.fileId, timestampSeconds: p.timestampSeconds };
      } catch { /* summary is truncated at 600 chars — extract fileId via regex */ }
      if (!detail) {
        const m = String(t.summary).match(/"fileId"\s*:\s*"([0-9a-f-]{36})"/i);
        if (m && m[1]) detail = { fileId: m[1] };
      }
    }
    return {
      id: String(t.id ?? message.id + '-t-' + i),
      toolName,
      label: String(t.label ?? t.toolName ?? '工具'),
      isError: Boolean(t.isError),
      summary: String(t.summary ?? '').slice(0, 900),
      running: false,
      ...(detail ? { detail } : {}),
    };
  });
  const createdMs = Date.parse(message.createdAt) || null;
  const startMs = turn?.startedAt ? Date.parse(turn.startedAt) : (turn?.createdAt ? Date.parse(turn.createdAt) : createdMs);
  const endMs = turn?.finishedAt ? Date.parse(turn.finishedAt) : createdMs;
  return {
    turnId: message.turnId, reasoning, reasoningMs, tools, notice: null,
    streamedText: '', startedAtMs: startMs, finishedAtMs: endMs,
    isActive: false, hasTerminalEvent: true, phase: 'idle',
  };
}

export function formatDurationCompact(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  const sec = Math.round(ms / 1000);
  if (sec < 1) return '不足 1 秒';
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? m + ' 分 ' + s + ' 秒' : m + ' 分钟';
  const h = Math.floor(m / 60);
  return (m % 60 > 0 ? h + ' 小时 ' + (m % 60) + ' 分' : h + ' 小时');
}

export interface TraceSummary {
  headline: string;
  hint: string;
  running: boolean;
  hasDetails: boolean;
}

/**
 * Collapsed-by-default summary shown above an assistant answer (Codex-style).
 * While running it reflects the live activity; once settled it folds into '用时 X 秒' / '思考了 X 秒 · 调用了 N 个工具'.
 */
export function summarizeTurnTrace(trace: TurnTrace, turn?: Turn | null): TraceSummary {
  const toolCount = trace.tools.length;
  const hasReasoning = trace.reasoning.trim().length > 0;
  const hasDetails = hasReasoning || toolCount > 0;
  const totalMs = trace.startedAtMs !== null && trace.finishedAtMs !== null ? Math.max(0, trace.finishedAtMs - trace.startedAtMs) : null;

  if (trace.isActive) {
    if (trace.notice && trace.notice.length > 0) {
      return { headline: trace.notice, hint: toolCount > 0 ? '已调用 ' + toolCount + ' 个工具' : '', running: true, hasDetails };
    }
    if (trace.phase === 'tool') {
      const runningTool = [...trace.tools].reverse().find((t) => t.running);
      const doneCount = trace.tools.filter((t) => !t.running).length;
      return {
        headline: runningTool ? '正在调用「' + runningTool.label + '」…' : '正在调用工具…',
        hint: toolCount > 1 ? '已完成 ' + doneCount + '/' + toolCount + ' 项' : '',
        running: true, hasDetails,
      };
    }
    if (trace.phase === 'writing') {
      return { headline: '正在生成回复…', hint: '', running: true, hasDetails };
    }
    return { headline: '正在思考…', hint: toolCount > 0 ? '已调用 ' + toolCount + ' 个工具' : '', running: true, hasDetails };
  }

  // Settled summary
  const thinkLabel = trace.reasoningMs !== null && trace.reasoningMs >= 1000 ? '思考了 ' + formatDurationCompact(trace.reasoningMs) : hasReasoning ? '已思考' : '';
  if (thinkLabel && toolCount > 0) {
    return { headline: thinkLabel + ' · 调用了 ' + toolCount + ' 个工具', hint: totalMs !== null ? '用时 ' + formatDurationCompact(totalMs) : '', running: false, hasDetails };
  }
  if (thinkLabel) {
    return { headline: thinkLabel, hint: totalMs !== null ? '用时 ' + formatDurationCompact(totalMs) : '', running: false, hasDetails };
  }
  if (toolCount > 0) {
    return { headline: '调用了 ' + toolCount + ' 个工具', hint: totalMs !== null ? '用时 ' + formatDurationCompact(totalMs) : '', running: false, hasDetails };
  }
  if (totalMs !== null && totalMs > 0) {
    return { headline: '用时 ' + formatDurationCompact(totalMs), hint: '', running: false, hasDetails };
  }
  return { headline: turn?.status === 'cancelled' ? '已停止' : '', hint: '', running: false, hasDetails };
}
