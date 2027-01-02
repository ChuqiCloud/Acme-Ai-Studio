import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { appendEvent, listRecentMessages, type ConversationRecord, type MessageRecord, type PlanningLimits, type TurnRecord, type ConversationEventType } from './conversations.js';

/**
 * Two-layer context compaction, 100% local deterministic (zero vendor quota, zero network):
 *
 * Layer 1 — Cross-turn persisted prefix compaction:
 *   Reads ALL uncompacted messages after context_summary_upto_seq by paging seq ASC (never just
 *   "last 100"), summarizes only a contiguous prefix, and atomically advances context_summary +
 *   context_summary_upto_seq in one DB transaction. Original conversation_message rows are never
 *   modified or deleted. Non-contiguous / selective pruning never advances the persisted cursor.
 *
 * Layer 2 — In-turn selective compaction (transformContext + compact_context tool):
 *   Rewrites message bodies in the live in-memory run context (never mutating DB rows or toolCall ids)
 *   so compaction stays effective on subsequent provider calls in the same turn and never bounces back.
 *   NEVER removes messages and NEVER changes toolCall ids or message count; only rewrites toolResult
 *   text bodies, long text bodies, and (outside protected recent turns) oversized toolCall argument
 *   strings on non-signed tool blocks. Guarantees strict tool_call <-> tool_result pairing everywhere.
 */

export const MIN_COMPACTION_BUDGET_TOKENS = 256;
export const DEFAULT_KEEP_RECENT_MESSAGES = 8;

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.05 + other / 3.8);
}

export function estimateMessagesTokens(messages: unknown[]): number {
  let total = 0;
  for (const m of messages) total += estimateTextTokens(extractMessageText(m)) + 8;
  return total;
}

export function extractMessageText(msg: unknown): string {
  if (!msg || typeof msg !== 'object') return '';
  const m = msg as Record<string, unknown>;
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const parts: string[] = [];
    for (const block of c) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'toolCall') {
        let argStr = '';
        try { argStr = JSON.stringify(b.arguments ?? {}); } catch { argStr = String(b.arguments ?? ''); }
        parts.push('[调用工具 ' + String(b.name ?? '') + '] ' + argStr);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractPlainContentText(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent;
  if (!Array.isArray(rawContent)) return '';
  return rawContent.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).filter(Boolean).join('\n');
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return t.slice(0, Math.max(1, max - 1)) + '…';
}

/**
 * Deterministic structured summarizer (no LLM call, zero quota).
 * Extracts user goals/instructions, decisions/confirmations, file paths, IDs, numbers, tool names and open items.
 */
export function summarizeTextLocally(input: string, maxChars = 900, focus?: string): string {
  const clean = input.replace(/\r/g, '').trim();
  if (clean.length <= maxChars) return clean;
  const lines = clean.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const priority: string[] = [];
  const rest: string[] = [];
  const focusWords = (focus ?? '').toLowerCase().split(/[\s,，、]+/).filter((w) => w.length >= 2).slice(0, 8);
  for (const line of lines) {
    const isImportant = /(必须|不要|严禁|确认|决定|已保存|已创建|已生成|已写入|错误|失败|待办|下一步|目标|要求|预算|版本|revision|shot|scene|asset|fileId|mediaId|path|[A-Za-z]:\\|\/[^\s]{3,})/i.test(line)
      || (focusWords.length > 0 && focusWords.some((w) => line.toLowerCase().includes(w)));
    if (isImportant) priority.push(line);
    else rest.push(line);
  }
  const picked = [...priority, ...rest];
  let out = '';
  for (const line of picked) {
    const piece = clip(line, 220);
    if (out.length + piece.length + 1 > maxChars * 0.75 && out.length > 0) continue;
    out += (out ? '\n' : '') + piece;
    if (out.length >= maxChars * 0.85) break;
  }
  if (!out) out = clip(clean, maxChars);
  // Append tail so final conclusions/last state are retained.
  const tail = clip(clean.slice(-Math.floor(maxChars * 0.18)), Math.floor(maxChars * 0.18));
  const combined = out + (tail && !out.includes(tail) ? '\n[末尾要点] ' + tail : '');
  return combined.length > maxChars ? combined.slice(0, maxChars - 1) + '…' : combined;
}

export function summarizeMessageRecordsLocally(messages: MessageRecord[], focus?: string, maxChars = 9000): string {
  const userGoals: string[] = [];
  const assistantDecisions: string[] = [];
  const toolNotes: string[] = [];
  const ids = new Set<string>();
  for (const m of messages) {
    const text = m.content || '';
    for (const match of text.matchAll(/\b(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|[a-z]+_[A-Za-z0-9]{8,})\b/g)) {
      if (ids.size < 60) ids.add(match[0]);
    }
    for (const match of text.matchAll(/(?:[A-Za-z]:\\[^\s"'，。]+|(?:剧本|分镜|提示词|设定|导出|项目)[\/][^\s"'，。]+\.(?:md|txt|json|csv|srt))/g)) {
      if (ids.size < 60) ids.add(match[0]);
    }
    if (m.role === 'user') {
      userGoals.push('- [seq ' + m.seq + '] ' + clip(text, 320));
    } else if (m.role === 'assistant') {
      const toolTrace = (m.contentJson as { toolTrace?: Array<{ toolName?: string; label?: string; isError?: boolean }> } | undefined)?.toolTrace;
      if (Array.isArray(toolTrace) && toolTrace.length > 0) {
        const names = toolTrace.map((t) => String(t.label ?? t.toolName ?? '') + (t.isError ? '(失败)' : '')).slice(0, 12).join('、');
        toolNotes.push('- [seq ' + m.seq + '] 调用工具：' + names);
      }
      if (text.trim()) assistantDecisions.push('- [seq ' + m.seq + '] ' + summarizeTextLocally(text, 360, focus));
    }
  }
  const perBucket = Math.max(600, Math.floor(maxChars / 4));
  const joinBucket = (arr: string[], cap: number): string => {
    if (arr.length === 0) return '（无）';
    let out = '';
    for (const item of arr) {
      if (out.length + item.length + 1 > cap) continue;
      out += (out ? '\n' : '') + item;
    }
    if (!out) out = clip(arr[arr.length - 1]!, Math.min(600, cap));
    return out || ('共 ' + arr.length + ' 条记录');
  };
  const sections = [
    '【用户目标与指令（按时间顺序）】\n' + joinBucket(userGoals, perBucket),
    '【助手回复、关键产出与决策】\n' + joinBucket(assistantDecisions, perBucket),
    '【已执行工具动作摘要】\n' + joinBucket(toolNotes, Math.floor(perBucket * 0.6)),
    '【涉及的关键 ID / 文件路径】\n' + (ids.size > 0 ? [...ids].slice(0, 40).join('、') : '（无）'),
  ];
  const joined = sections.join('\n\n');
  return joined.length > maxChars ? joined.slice(0, maxChars - 1) + '…' : joined;
}

export function mergeContextSummary(previous: string, addition: string, maxChars = 14000): string {
  const prev = previous.trim();
  const add = addition.trim();
  const combined = prev ? (prev + '\n\n--- 后续追加历史摘要 ---\n' + add) : add;
  if (combined.length <= maxChars) return combined;
  // Keep the newest half fully and condense the oldest half locally so recent continuity never breaks.
  const keepNew = Math.floor(maxChars * 0.65);
  const headBudget = maxChars - keepNew - 60;
  const head = summarizeTextLocally(combined.slice(0, combined.length - keepNew), headBudget);
  return head + '\n…（更早摘要已二次压缩）…\n' + combined.slice(combined.length - keepNew);
}

export interface LoadCompactedHistoryResult {
  priorMessages: Array<Record<string, unknown>>;
  summaryText: string;
  summaryUptoSeq: number;
  compactionApplied: boolean;
  beforeChars: number;
  afterChars: number;
}

function toPriorMessage(msg: MessageRecord, api: string, provider: string, modelId: string): Record<string, unknown> | null {
  if (msg.role === 'user') {
    let textForModel = msg.content;
    const cj = msg.contentJson as { attachments?: Array<{ kind?: string; name?: string; fileId?: string }> } | undefined;
    if (Array.isArray(cj?.attachments) && cj.attachments.length > 0) {
      const notes = cj.attachments.map((a) => (a.kind === 'image' ? '图片' : '文件') + '「' + String(a.name ?? '') + '」(fileId=' + String(a.fileId ?? '') + ')').join('、');
      textForModel += '\n[本条消息当时附带了：' + notes + '。]';
    }
    return { role: 'user', content: textForModel, timestamp: Date.parse(msg.createdAt) || Date.now() };
  }
  if (msg.role === 'assistant') {
    return {
      role: 'assistant',
      content: [{ type: 'text', text: msg.content }],
      api,
      provider,
      model: modelId,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: msg.stopReason ?? 'stop',
      timestamp: Date.parse(msg.createdAt) || Date.now(),
    };
  }
  return null;
}

function summaryPriorMessages(summary: string, uptoSeq: number, api: string, provider: string, modelId: string): Array<Record<string, unknown>> {
  if (!summary.trim()) return [];
  return [
    {
      role: 'user',
      content: '[以下为截至消息序号 ' + uptoSeq + ' 的历史对话压缩摘要，请把它视为已发生的事实与上下文继续工作；原始完整记录仍保存在会话中，可通过 read_project_context / 项目工具核对。]\n' + summary,
      timestamp: Date.now() - 10_000,
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '已接收并理解上述历史摘要，我会保留其中的目标、约束、ID 与进度，在此基础上继续处理你的最新要求。' }],
      api,
      provider,
      model: modelId,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: Date.now() - 9_000,
    },
  ];
}

/** Reads uncompacted non-superseded messages with seq > afterSeq in contiguous seq-ascending pages. */
async function listUncompactedMessagesAfterSeq(db: DbExecutor, conversationId: string, afterSeq: number, excludeTurnId?: string): Promise<MessageRecord[]> {
  const out: MessageRecord[] = [];
  let cursor = afterSeq;
  for (let page = 0; page < 40; page++) {
    const res = await db.query<Record<string, unknown>>(
      'SELECT m.*, t.attachments_json AS turn_attachments_json FROM conversation_message m LEFT JOIN conversation_turn t ON t.id = m.turn_id WHERE m.conversation_id = ? AND m.seq > ? AND (m.turn_id IS NULL OR t.superseded_at IS NULL) ORDER BY m.seq ASC LIMIT 500',
      [conversationId, cursor, conversationId],
    ).catch(() => db.query<Record<string, unknown>>(
      'SELECT * FROM conversation_message WHERE conversation_id = ? AND seq > ? AND (turn_id IS NULL OR turn_id IN (SELECT id FROM conversation_turn WHERE conversation_id = ? AND superseded_at IS NULL)) ORDER BY seq ASC LIMIT 500',
      [conversationId, cursor, conversationId],
    ));
    if (res.rows.length === 0) break;
    const mapped: MessageRecord[] = res.rows.map((r) => ({
      id: String(r.id),
      conversationId: String(r.conversation_id),
      turnId: r.turn_id === null || r.turn_id === undefined ? null : String(r.turn_id),
      seq: Number(r.seq),
      role: String(r.role) as MessageRecord['role'],
      content: String(r.content ?? ''),
      contentJson: (() => {
        let base: Record<string, unknown> = {};
        try { const v = typeof r.content_json === 'string' ? JSON.parse(r.content_json) : r.content_json; if (v && typeof v === 'object' && !Array.isArray(v)) base = v as Record<string, unknown>; } catch { /* ignore */ }
        if (!Array.isArray(base.attachments) && r.turn_attachments_json) {
          try { const a = typeof r.turn_attachments_json === 'string' ? JSON.parse(r.turn_attachments_json) : r.turn_attachments_json; if (Array.isArray(a) && a.length > 0) base = { ...base, attachments: a }; } catch { /* ignore */ }
        }
        return base;
      })(),
      stopReason: r.stop_reason === null || r.stop_reason === undefined ? null : String(r.stop_reason),
      tokensInput: r.tokens_input === null || r.tokens_input === undefined ? null : Number(r.tokens_input),
      tokensOutput: r.tokens_output === null || r.tokens_output === undefined ? null : Number(r.tokens_output),
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ''),
    }));
    for (const m of mapped) {
      if (excludeTurnId && m.turnId === excludeTurnId) continue;
      out.push(m);
    }
    const last = mapped[mapped.length - 1]!;
    cursor = last.seq;
    if (res.rows.length < 500) break;
  }
  return out;
}

export async function listCompactionHistory(
  db: DbExecutor,
  conversationId: string,
  options: { limit?: number; currentTurnId?: string } = {},
): Promise<{ messages: MessageRecord[]; summary: string; summaryUptoSeq: number }> {
  const row = await db.query<{ context_summary?: string | null; context_summary_upto_seq?: number | string | null }>(
    'SELECT context_summary, context_summary_upto_seq FROM conversation WHERE id = ?',
    [conversationId],
  );
  const summary = String(row.rows[0]?.context_summary ?? '');
  const uptoSeq = Number(row.rows[0]?.context_summary_upto_seq ?? 0) || 0;
  const limit = Math.min(500, Math.max(1, options.limit ?? 100));
  const allAfter = await listUncompactedMessagesAfterSeq(db, conversationId, uptoSeq, options.currentTurnId);
  return { messages: allAfter.slice(-limit), summary, summaryUptoSeq: uptoSeq };
}

export function computeInputBudgetTokens(limits: Partial<PlanningLimits>, contextWindow: number, maxOutputTokens: number): { budgetTokens: number; reserveOutputTokens: number } {
  const cw = Math.max(1024, contextWindow || limits.contextWindow || 128000);
  const reserveOutputTokens = Math.min(Math.max(256, maxOutputTokens), Math.max(256, Math.floor(cw * 0.5)));
  const threshold = Math.min(0.95, Math.max(0.1, limits.autoCompactThreshold ?? 0.8));
  const thresholdBudget = Math.floor(cw * threshold);
  const windowBudget = cw - reserveOutputTokens;
  const budgetTokens = Math.max(MIN_COMPACTION_BUDGET_TOKENS, Math.min(thresholdBudget, windowBudget));
  return { budgetTokens, reserveOutputTokens };
}

/**
 * Layer 1: builds cross-turn prior messages, running local prefix compaction when thresholds are exceeded.
 * Never advances context_summary_upto_seq across un-compacted messages.
 */
export async function buildCompactedCrossTurnHistory(
  db: Database,
  conversation: ConversationRecord,
  turn: TurnRecord,
  limits: PlanningLimits,
  meta: { contextWindow: number; maxOutputTokens: number; autoCompactThreshold?: number; autoCompactEnabled?: boolean },
  options: {
    api: string;
    provider: string;
    modelId: string;
    systemPromptChars?: number;
    toolsChars?: number;
    focus?: string;
    emit?: (type: ConversationEventType, payload: Record<string, unknown>) => Promise<void>;
  },
): Promise<LoadCompactedHistoryResult> {
  const row = await db.query<{ context_summary?: string | null; context_summary_upto_seq?: number | string | null }>(
    'SELECT context_summary, context_summary_upto_seq FROM conversation WHERE id = ?',
    [conversation.id],
  );
  const prevSummary = String(row.rows[0]?.context_summary ?? '');
  const prevUptoSeq = Number(row.rows[0]?.context_summary_upto_seq ?? 0) || 0;
  const uncompacted = await listUncompactedMessagesAfterSeq(db, conversation.id, prevUptoSeq, turn.id);
  // Also include turn_id IS NULL assistant notifications that older listRecentMessages would have included (already in uncompacted).

  const overheadTokens = Math.ceil(((options.systemPromptChars ?? 0) + (options.toolsChars ?? 0)) / 3.5);
  const effectiveLimits: PlanningLimits = {
    ...limits,
    autoCompactThreshold: meta.autoCompactThreshold ?? limits.autoCompactThreshold ?? 0.8,
    autoCompactEnabled: meta.autoCompactEnabled ?? limits.autoCompactEnabled ?? true,
  };
  const { budgetTokens } = computeInputBudgetTokens(effectiveLimits, meta.contextWindow, meta.maxOutputTokens);
  const histChars = uncompacted.reduce((sum, m) => sum + m.content.length, 0);
  const histTokens = estimateMessagesTokens(uncompacted.map((m) => ({ role: m.role, content: m.content })));
  const charBudget = Math.max(1200, Math.min((limits.maxContextChars || 24000) * 4, Math.floor(budgetTokens * 2.8)));

  const autoEnabled = effectiveLimits.autoCompactEnabled !== false;
  const shouldCompact = autoEnabled && uncompacted.length >= 4 && (histTokens + overheadTokens > budgetTokens || histChars > charBudget);

  let summaryText = prevSummary;
  let uptoSeq = prevUptoSeq;
  let compactionApplied = false;
  let keptMessages = uncompacted;
  let afterChars = histChars;

  if (shouldCompact && uncompacted.length > 0) {
    // Pick a contiguous prefix to compact, keeping a tail that fits comfortably inside the budget.
    let keepTail = Math.min(DEFAULT_KEEP_RECENT_MESSAGES, uncompacted.length - 1);
    const minTail = Math.min(2, uncompacted.length - 1);
    while (keepTail > minTail) {
      const tail = uncompacted.slice(uncompacted.length - keepTail);
      const tailChars = tail.reduce((s, m) => s + m.content.length, 0);
      if (Math.ceil(tailChars / 2.6) + overheadTokens < budgetTokens * 0.6) break;
      keepTail -= 1;
    }
    const prefix = uncompacted.slice(0, uncompacted.length - keepTail);
    const tail = uncompacted.slice(uncompacted.length - keepTail);
    const prefixSummary = summarizeMessageRecordsLocally(prefix, options.focus, 9000);
    const merged = mergeContextSummary(prevSummary, prefixSummary, 14000);
    const newUptoSeq = prefix[prefix.length - 1]!.seq;
    const beforeChars = histChars + prevSummary.length;
    const afterCharsCandidate = merged.length + tail.reduce((s, m) => s + m.content.length, 0);
    const recId = randomUUID();
    const nowIso = new Date().toISOString();
    const turnExists = await db.query<{ id: string }>('SELECT id FROM conversation_turn WHERE id = ?', [turn.id]).catch(() => ({ rows: [] as Array<{ id: string }> }));
    const auditTurnId = turnExists.rows[0] ? turn.id : null;
    await db.transaction(async (tx) => {
      await tx.query(
        'UPDATE conversation SET context_summary = ?, context_summary_upto_seq = ?, context_compaction_count = context_compaction_count + 1, updated_at = ? WHERE id = ?',
        [merged, newUptoSeq, nowIso, conversation.id],
      );
      await tx.query(
        'INSERT INTO conversation_context_compaction (id, conversation_id, turn_id, trigger_kind, mode, from_seq, to_seq, before_chars, after_chars, summary, model_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [recId, conversation.id, auditTurnId, 'auto', 'all', prefix[0]!.seq, newUptoSeq, beforeChars, afterCharsCandidate, merged, options.modelId, nowIso],
      );
    });
    summaryText = merged;
    uptoSeq = newUptoSeq;
    compactionApplied = true;
    keptMessages = tail;
    afterChars = afterCharsCandidate;
    if (options.emit) {
      await options.emit('agent_notice', {
        turnId: turn.id,
        kind: 'context_compaction',
        trigger: 'auto',
        message: '上下文已智能压缩：将较早的 ' + prefix.length + ' 条历史消息（序号 ' + prefix[0]!.seq + '–' + newUptoSeq + '）整理为结构化摘要，原始消息完整保留未删除。',
        beforeChars,
        afterChars: afterCharsCandidate,
        compactedMessageCount: prefix.length,
        fromSeq: prefix[0]!.seq,
        toSeq: newUptoSeq,
        summaryPreview: clip(merged, 500),
      }).catch(() => undefined);
    }
  } else {
    // No compaction committed: NEVER advance uptoSeq. Bound the outgoing tail so the request still fits.
    let keptChars = 0;
    const tailReversed: MessageRecord[] = [];
    const safeCharCap = Math.max(800, Math.min(charBudget, Math.floor(Math.max(300, budgetTokens - Math.min(overheadTokens, budgetTokens / 2)) * 2.8)));
    for (let i = uncompacted.length - 1; i >= 0; i--) {
      const m = uncompacted[i]!;
      if (tailReversed.length >= 60 || (keptChars + m.content.length > safeCharCap && tailReversed.length >= 4)) break;
      tailReversed.push(m);
      keptChars += m.content.length;
    }
    keptMessages = tailReversed.reverse();
    afterChars = keptChars + summaryText.length;
  }

  const priorMessages: Array<Record<string, unknown>> = [
    ...summaryPriorMessages(summaryText, uptoSeq, options.api, options.provider, options.modelId),
  ];
  for (const m of keptMessages) {
    const mapped = toPriorMessage(m, options.api, options.provider, options.modelId);
    if (mapped) priorMessages.push(mapped);
  }
  // Guarantee exact alternation cleanliness if needed by some strict OpenAI-compatible gateways:
  // (summary ends with assistant ack; keptMessages starts naturally, OpenAI allows consecutive roles too.)
  return { priorMessages, summaryText, summaryUptoSeq: uptoSeq, compactionApplied, beforeChars: histChars + prevSummary.length, afterChars };
}

/** Manual compression of uncompacted conversation history (POST /v1/conversations/:id/compact). */
export async function compactConversationNow(
  db: Database,
  conversationId: string,
  input: { keepRecentMessages?: number; focus?: string; modelId?: string | null; actorTurnId?: string | null } = {},
): Promise<{ summary: string; uptoSeq: number; compactedCount: number; beforeChars: number; afterChars: number }> {
  const row = await db.query<{ context_summary?: string | null; context_summary_upto_seq?: number | string | null }>(
    'SELECT context_summary, context_summary_upto_seq FROM conversation WHERE id = ?',
    [conversationId],
  );
  const prevSummary = String(row.rows[0]?.context_summary ?? '');
  const prevUptoSeq = Number(row.rows[0]?.context_summary_upto_seq ?? 0) || 0;
  const all = await listUncompactedMessagesAfterSeq(db, conversationId, prevUptoSeq, input.actorTurnId ?? undefined);
  const keepRecent = Math.max(0, Math.min(200, Math.floor(input.keepRecentMessages ?? 8)));
  if (all.length <= keepRecent || all.length === 0) {
    return { summary: prevSummary, uptoSeq: prevUptoSeq, compactedCount: 0, beforeChars: prevSummary.length, afterChars: prevSummary.length };
  }
  const prefix = all.slice(0, all.length - keepRecent);
  const tail = all.slice(all.length - keepRecent);
  const summary = mergeContextSummary(prevSummary, summarizeMessageRecordsLocally(prefix, input.focus, 9000), 14000);
  const newUptoSeq = prefix[prefix.length - 1]!.seq;
  const beforeChars = prevSummary.length + prefix.reduce((s, m) => s + m.content.length, 0) + tail.reduce((s, m) => s + m.content.length, 0);
  const afterChars = summary.length + tail.reduce((s, m) => s + m.content.length, 0);
  const nowIso = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.query(
      'UPDATE conversation SET context_summary = ?, context_summary_upto_seq = ?, context_compaction_count = context_compaction_count + 1, updated_at = ? WHERE id = ?',
      [summary, newUptoSeq, nowIso, conversationId],
    );
    await tx.query(
      'INSERT INTO conversation_context_compaction (id, conversation_id, turn_id, trigger_kind, mode, from_seq, to_seq, before_chars, after_chars, summary, model_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), conversationId, input.actorTurnId && (await tx.query<{ id: string }>('SELECT id FROM conversation_turn WHERE id = ?', [input.actorTurnId]).catch(() => ({ rows: [] }))).rows[0] ? input.actorTurnId : null, 'manual', 'all', prefix[0]!.seq, newUptoSeq, beforeChars, afterChars, summary, input.modelId ?? null, nowIso],
    );
  });
  await appendEvent(db, {
    conversationId,
    turnId: input.actorTurnId ?? null,
    type: 'agent_notice',
    payload: {
      kind: 'context_compaction',
      trigger: 'manual',
      message: '已手动压缩较早的 ' + prefix.length + ' 条历史消息为摘要（原始记录保留未删除）。',
      beforeChars,
      afterChars,
      compactedMessageCount: prefix.length,
    },
  }).catch(() => undefined);
  return { summary, uptoSeq: newUptoSeq, compactedCount: prefix.length, beforeChars, afterChars };
}

export interface CompactionDirective {
  mode: 'all' | 'tool_results' | 'range';
  keepRecentMessages?: number;
  startIndex?: number;
  endIndex?: number;
  toolNames?: string[];
  focus?: string;
  reason?: string;
}

function transformContentBlocks(
  rawContent: unknown,
  replacer: (text: string) => string,
  maxBlockLen: number,
  options: { maxArgStringChars?: number; compactArgs?: boolean } = {},
): unknown {
  if (typeof rawContent === 'string') return rawContent.length > maxBlockLen ? replacer(rawContent) : rawContent;
  if (!Array.isArray(rawContent)) return rawContent;
  return rawContent.map((block) => {
    if (!block || typeof block !== 'object') return block;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.length > maxBlockLen) {
      return { ...b, text: replacer(b.text) };
    }
    if (b.type === 'toolCall' && options.compactArgs) {
      // Preserve id, name, and JSON-object shape of arguments so toolCall <-> toolResult pairing and
      // schema validation stay valid. Skip provider-signed thought blocks and compact_context itself.
      if (b.thoughtSignature || b.thought_signature || b.name === 'compact_context') return block;
      if (!b.arguments || typeof b.arguments !== 'object' || Array.isArray(b.arguments)) return block;
      const maxArg = Math.max(200, options.maxArgStringChars ?? 800);
      const nextArgs: Record<string, unknown> = { ...(b.arguments as Record<string, unknown>) };
      let changed = false;
      for (const [key, val] of Object.entries(nextArgs)) {
        if (typeof val === 'string' && val.length > maxArg) {
          const toolName = String(b.name ?? '');
          const hint = (toolName === 'write_project_file' || toolName === 'write_project_files')
            ? '；该历史参数对应的内容已按原样执行写入，如需核对正文请调用 read_project_file 读取'
            : '；该历史调用已完成，如需详情请查看对应工具回执或重新查询';
          nextArgs[key] = '[历史工具参数已选择性压缩，原长度 ' + val.length + ' 字符' + hint + ']';
          changed = true;
        }
      }
      return changed ? { ...b, arguments: nextArgs } : block;
    }
    // Otherwise never touch toolCall blocks — id/name/arguments stay verbatim outside compaction scope.
    return block;
  });
}

/**
 * Layer 2 core: applies selective compaction directives to a COPY of AgentMessage[].
 * Invariant: output.length === input.length, every message keeps its role, toolCallId, and toolCall blocks.
 */
export function applySelectiveCompactionToMessages<T extends Record<string, unknown>>(
  input: T[],
  directives: CompactionDirective[],
  options: { autoKeepRecent?: number; maxToolResultChars?: number; maxToolArgStringChars?: number } = {},
): { messages: T[]; compactedCount: number; beforeChars: number; afterChars: number } {
  if (directives.length === 0 && !options.autoKeepRecent && !options.maxToolResultChars && !options.maxToolArgStringChars) {
    const len = input.reduce((s, m) => s + extractMessageText(m).length, 0);
    return { messages: input, compactedCount: 0, beforeChars: len, afterChars: len };
  }
  const total = input.length;
  const lastRealUserIdx = (() => {
    for (let i = total - 1; i >= 0; i--) {
      const m = input[i] as { role?: string; content?: unknown };
      if (m.role !== 'user') continue;
      const text = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('') : '');
      // Steering messages like [系统自动续写提示] must ALSO be preserved; they are user role anyway.
      if (text.length >= 0) return i;
    }
    return -1;
  })();

  const compactedFlags = new Array<boolean>(total).fill(false);
  let messages: T[] = input.map((m) => ({ ...m }));

  const plainTextLen = (rawContent: unknown): number => {
    if (typeof rawContent === 'string') return rawContent.length;
    if (!Array.isArray(rawContent)) return 0;
    return rawContent.reduce((s: number, b: unknown) => {
      if (b && typeof b === 'object' && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string') {
        return s + ((b as { text: string }).text.length);
      }
      return s;
    }, 0);
  };

  const compactOne = (idx: number, maxChars: number, prefixLabel: string, focus?: string, compactArgs = false): void => {
    if (compactedFlags[idx]) return;
    const orig = input[idx] as { role?: string; content?: unknown; toolName?: string };
    if (orig.role === 'system' || idx === lastRealUserIdx) return;
    const fullText = extractMessageText(orig);
    const visibleTextLen = plainTextLen(orig.content);
    const argCandidate = compactArgs && orig.role === 'assistant' && Array.isArray(orig.content) && orig.content.some((b) => {
      if (!b || typeof b !== 'object') return false;
      const blk = b as Record<string, unknown>;
      if (blk.type !== 'toolCall' || blk.thoughtSignature || blk.thought_signature || blk.name === 'compact_context') return false;
      if (!blk.arguments || typeof blk.arguments !== 'object') return false;
      return Object.values(blk.arguments as Record<string, unknown>).some((v) => typeof v === 'string' && v.length > 800);
    });
    if (visibleTextLen <= maxChars && !argCandidate && (orig.role !== 'toolResult' || fullText.length <= maxChars)) return;
    const basisText = visibleTextLen > 0 ? extractPlainContentText(orig.content) : fullText;
    const summary = summarizeTextLocally(basisText.slice(0, 12000), Math.max(220, Math.floor(maxChars * 0.75)), focus);
    const placeholder = '[已选择性压缩 · ' + prefixLabel + '] 原长度 ' + Math.max(basisText.length, fullText.length) + ' 字符。要点：' + summary;
    compactedFlags[idx] = true;
    if (orig.role === 'toolResult') {
      messages[idx] = {
        ...messages[idx]!,
        content: [{ type: 'text', text: placeholder }],
      };
    } else {
      messages[idx] = {
        ...messages[idx]!,
        content: transformContentBlocks(orig.content, () => placeholder, maxChars, { maxArgStringChars: 800, compactArgs }),
      };
    }
  };

  for (const d of directives) {
    if (d.mode === 'all') {
      const keep = Math.max(0, Math.min(total, Math.floor(d.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES)));
      const protectFrom = Math.max(0, total - keep);
      for (let i = 0; i < protectFrom; i++) {
        const m = input[i] as { role?: string };
        if (m.role === 'toolResult') compactOne(i, 450, '历史工具结果', d.focus);
        else if (m.role === 'assistant') compactOne(i, 700, '较早助手回复', d.focus, true);
        else if (m.role === 'user') compactOne(i, 900, '较早用户消息', d.focus);
      }
    } else if (d.mode === 'tool_results') {
      const protectFrom = Math.max(0, total - Math.max(0, Math.floor(d.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES)));
      const filterNames = Array.isArray(d.toolNames) && d.toolNames.length > 0 ? new Set(d.toolNames) : null;
      for (let i = 0; i < protectFrom; i++) {
        const m = input[i] as { role?: string; toolName?: string };
        if (m.role !== 'toolResult') continue;
        if (filterNames && !filterNames.has(String(m.toolName ?? ''))) continue;
        compactOne(i, 450, '工具结果(' + String(m.toolName ?? '') + ')', d.focus);
      }
    } else if (d.mode === 'range') {
      const start = Math.max(0, Math.floor(d.startIndex ?? 0));
      const end = Math.min(total - 1, Math.floor(d.endIndex ?? total - 1));
      for (let i = start; i <= end; i++) {
        if (i === lastRealUserIdx) continue; // never compact the newest user instruction itself
        const m = input[i] as { role?: string };
        if (m.role === 'toolResult') compactOne(i, 450, '区间工具结果', d.focus);
        else if (m.role === 'assistant') compactOne(i, 700, '区间助手消息', d.focus, true);
        else compactOne(i, 800, '区间消息', d.focus);
      }
    }
  }

  // Automatic safety net: if very large tool results are sitting outside the protected recent tail, fold them.
  if (options.maxToolResultChars && options.maxToolResultChars > 0) {
    const keep = Math.max(2, options.autoKeepRecent ?? DEFAULT_KEEP_RECENT_MESSAGES);
    const protectFrom = Math.max(0, total - keep);
    for (let i = 0; i < protectFrom; i++) {
      const m = input[i] as { role?: string };
      if (m.role === 'toolResult' && extractMessageText(m).length > options.maxToolResultChars) {
        compactOne(i, 650, '自动折叠超大工具结果');
      }
    }
  }

  // Automatic argument-bloat net: huge write_project_file / read payloads embedded in older assistant
  // toolCall arguments are folded too (outside the recent tail, keeping id/name & valid JSON args).
  if (options.maxToolArgStringChars && options.maxToolArgStringChars > 0) {
    const keep = Math.max(2, options.autoKeepRecent ?? DEFAULT_KEEP_RECENT_MESSAGES);
    const protectFrom = Math.max(0, total - keep);
    for (let i = 0; i < protectFrom; i++) {
      const m = input[i] as { role?: string; content?: unknown };
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      const hasBigArg = m.content.some((b) => {
        if (!b || typeof b !== 'object') return false;
        const blk = b as Record<string, unknown>;
        if (blk.type !== 'toolCall' || blk.thoughtSignature || blk.thought_signature || blk.name === 'compact_context') return false;
        if (!blk.arguments || typeof blk.arguments !== 'object') return false;
        return Object.values(blk.arguments as Record<string, unknown>).some((v) => typeof v === 'string' && v.length > options.maxToolArgStringChars!);
      });
      if (hasBigArg) compactOne(i, 700, '历史工具调用参数', undefined, true);
    }
  }

  const beforeChars = input.reduce((s, m) => s + extractMessageText(m).length, 0);
  const afterChars = messages.reduce((s, m) => s + extractMessageText(m).length, 0);
  return { messages, compactedCount: compactedFlags.filter(Boolean).length, beforeChars, afterChars };
}
