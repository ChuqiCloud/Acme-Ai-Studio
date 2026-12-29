import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { getPlanningConfig, updatePlanningConfig, type PlanningConfigRecord } from './conversations.js';

/**
 * P2-09 Agent safety: the instance switch, the audit retention policy, the tool-call metrics and
 * the use limits an administrator can see.
 *
 * The rules that shape this module:
 *
 * - the switch is not a data delete. Turning the Agent off refuses new turns, and it leaves every
 *   conversation, plan, message and audit row exactly where it was.
 * - an audit row identifies the operator, the tool, the object, the version and the route. The
 *   default detail mode keeps argument keys and result codes only: a prompt body, a draft excerpt or
 *   a provider response is never copied into the audit table.
 * - metrics are append-only counters. Nothing here can rewrite a past turn, so a dashboard built on
 *   them cannot contradict the audit trail.
 * - retention applies to telemetry only. An audit row that can be deleted is not an audit row, so
 *   `agent_tool_audit` stays append-only and permanent; the retention window prunes the metric rows
 *   an operator uses for dashboards. Conversations, plans and messages are the user's work and are
 *   never pruned by a safety setting either.
 */

export const AGENT_SAFETY_VERSION = '2026-12-28.p2-09';

/** How much of an audit detail is retained. codes_only is the safe default. */
export const AUDIT_DETAIL_MODES = ['codes_only', 'keys_and_codes'] as const;
export type AuditDetailMode = (typeof AUDIT_DETAIL_MODES)[number];

export const AGENT_METRICS = ['tool_call', 'tool_blocked', 'turn_started', 'turn_completed', 'turn_failed', 'turn_cancelled'] as const;
export type AgentMetric = (typeof AGENT_METRICS)[number];

export const DEFAULT_TELEMETRY_RETENTION_DAYS = 90;
export const MAX_TELEMETRY_RETENTION_DAYS = 3650;

export interface AgentSafetyState {
  version: string;
  agentEnabled: boolean;
  telemetryRetentionDays: number;
  auditDetailMode: AuditDetailMode;
  updatedBy: string | null;
  updatedAt: string | null;
}

interface SafetyRow {
  agent_enabled: number | string | null;
  telemetry_retention_days: number | string | null;
  audit_detail_mode: string | null;
  updated_by: string | null;
  updated_at: string | Date | null;
}

function toNumber(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

function mapSafety(row: SafetyRow | undefined): AgentSafetyState {
  if (!row) {
    return {
      version: AGENT_SAFETY_VERSION,
      agentEnabled: true,
      telemetryRetentionDays: DEFAULT_TELEMETRY_RETENTION_DAYS,
      auditDetailMode: 'codes_only',
      updatedBy: null,
      updatedAt: null,
    };
  }
  const mode = row.audit_detail_mode === 'keys_and_codes' ? 'keys_and_codes' : 'codes_only';
  return {
    version: AGENT_SAFETY_VERSION,
    agentEnabled: toNumber(row.agent_enabled) === 1,
    telemetryRetentionDays: toNumber(row.telemetry_retention_days),
    auditDetailMode: mode,
    updatedBy: row.updated_by,
    updatedAt: iso(row.updated_at),
  };
}

/** Reads the switch and the retention policy. Safe to call on every turn preflight. */
export async function getAgentSafety(db: DbExecutor): Promise<AgentSafetyState> {
  const rows = await db.query<SafetyRow>('SELECT * FROM agent_planning_config WHERE id = ?', ['default']);
  return mapSafety(rows.rows[0]);
}

/**
 * Reads the switch only. A turn asks this before spending anything, and a disabled Agent is refused
 * with a stable code so the client can render one message instead of guessing.
 */
export async function requireAgentEnabled(db: DbExecutor): Promise<void> {
  const safety = await getAgentSafety(db);
  if (!safety.agentEnabled) {
    throw new DomainError('CONFLICT', 'the agent is disabled on this instance', { code: 'AGENT_DISABLED' });
  }
}

/**
 * Updates the switch and the retention policy, appending the same immutable planning-config audit
 * row the other planning settings write. The two cost allowances stay where they are: this is about
 * availability and retention, not about pricing.
 */
export async function updateAgentSafety(
  db: Database,
  actor: Actor,
  input: { agentEnabled?: boolean; telemetryRetentionDays?: number; auditDetailMode?: AuditDetailMode; note?: string },
  now: Date = new Date(),
): Promise<{ safety: AgentSafetyState; config: PlanningConfigRecord; changed: boolean }> {
  if (actor.instanceRole !== 'admin') throw new DomainError('FORBIDDEN', 'instance administrator required');
  if (input.telemetryRetentionDays !== undefined) {
    if (!Number.isSafeInteger(input.telemetryRetentionDays) || input.telemetryRetentionDays < 1 || input.telemetryRetentionDays > MAX_TELEMETRY_RETENTION_DAYS) {
      throw new DomainError('VALIDATION_FAILED', 'telemetryRetentionDays must be an integer between 1 and ' + String(MAX_TELEMETRY_RETENTION_DAYS));
    }
  }
  if (input.auditDetailMode !== undefined && !AUDIT_DETAIL_MODES.includes(input.auditDetailMode)) {
    throw new DomainError('VALIDATION_FAILED', 'auditDetailMode must be one of ' + AUDIT_DETAIL_MODES.join(', '));
  }
  if (input.agentEnabled === undefined && input.telemetryRetentionDays === undefined && input.auditDetailMode === undefined) {
    // Nothing to change: read the current state instead of writing an empty audit row.
    const safety = await getAgentSafety(db);
    return { safety, config: await getPlanningConfig(db), changed: false };
  }
  const current = await getAgentSafety(db);
  const next: AgentSafetyState = {
    version: AGENT_SAFETY_VERSION,
    agentEnabled: input.agentEnabled === undefined ? current.agentEnabled : input.agentEnabled,
    telemetryRetentionDays: input.telemetryRetentionDays === undefined ? current.telemetryRetentionDays : input.telemetryRetentionDays,
    auditDetailMode: input.auditDetailMode === undefined ? current.auditDetailMode : input.auditDetailMode,
    updatedBy: actor.userId,
    updatedAt: now.toISOString(),
  };
  if (next.agentEnabled === current.agentEnabled
    && next.telemetryRetentionDays === current.telemetryRetentionDays
    && next.auditDetailMode === current.auditDetailMode) {
    return { safety: current, config: await getPlanningConfig(db), changed: false };
  }
  const nowIso = now.toISOString();
  await db.transaction(async (tx) => {
    // The row may not exist yet on a fresh install; the switch lives on the same row as the limits.
    const exists = await tx.query<{ id: string }>('SELECT id FROM agent_planning_config WHERE id = ?', ['default']);
    if (exists.rows.length === 0) {
      await tx.query(
        "INSERT INTO agent_planning_config (id, operation, agent_enabled, telemetry_retention_days, audit_detail_mode, updated_by, updated_at) VALUES ('default', 'text.chat', ?, ?, ?, ?, ?)",
        [next.agentEnabled ? 1 : 0, next.telemetryRetentionDays, next.auditDetailMode, actor.userId, nowIso],
      );
    } else {
      await tx.query(
        'UPDATE agent_planning_config SET agent_enabled = ?, telemetry_retention_days = ?, audit_detail_mode = ?, updated_by = ?, updated_at = ? WHERE id = ?',
        [next.agentEnabled ? 1 : 0, next.telemetryRetentionDays, next.auditDetailMode, actor.userId, nowIso, 'default'],
      );
    }
    const auditId = randomUUID();
    const before = { agentEnabled: current.agentEnabled, telemetryRetentionDays: current.telemetryRetentionDays, auditDetailMode: current.auditDetailMode };
    const after = { agentEnabled: next.agentEnabled, telemetryRetentionDays: next.telemetryRetentionDays, auditDetailMode: next.auditDetailMode };
    await tx.query(
      'INSERT INTO agent_planning_config_audit (id, actor_user_id, action, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [auditId, actor.userId, current.updatedAt === null ? 'created' : 'updated', JSON.stringify(before), JSON.stringify(after), nowIso],
    );
  });
  return { safety: next, config: await getPlanningConfig(db), changed: true };
}

/**
 * Builds the audit detail an administrator's policy allows. codes_only keeps the argument keys and
 * the result code, which is enough to reconstruct what a tool did without copying a prompt or a
 * draft body into an append-only table.
 */
export function auditDetailFor(
  mode: AuditDetailMode,
  input: { argsKeys?: string[]; resultCode?: string; errorCode?: string | null; extra?: Record<string, unknown> },
): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  if (input.resultCode !== undefined) detail.resultCode = input.resultCode;
  if (input.errorCode !== undefined && input.errorCode !== null) detail.error = input.errorCode;
  if (mode === 'keys_and_codes' && Array.isArray(input.argsKeys)) detail.argsKeys = [...input.argsKeys].sort();
  if (mode === 'keys_and_codes' && input.extra !== undefined) {
    for (const [key, value] of Object.entries(input.extra)) detail[key] = value;
  }
  return detail;
}

/** Appends one usage metric row. Never throws for a business reason; callers treat it as telemetry. */
export async function recordAgentMetric(
  db: DbExecutor,
  input: {
    metric: AgentMetric; projectId?: string | null; conversationId?: string | null; turnId?: string | null;
    actorUserId?: string | null; toolName?: string | null; resultCode?: string | null; modelId?: string | null;
    zone?: 'internal' | 'external' | null; tokensIn?: number; tokensOut?: number; costMinor?: number;
    durationMs?: number | null; now?: Date;
  },
): Promise<void> {
  if (!AGENT_METRICS.includes(input.metric)) throw new DomainError('VALIDATION_FAILED', 'unknown agent metric');
  await db.query(
    'INSERT INTO agent_usage_metric (id, project_id, conversation_id, turn_id, actor_user_id, metric, tool_name, result_code, model_id, zone, tokens_in, tokens_out, cost_minor, duration_ms, occurred_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      randomUUID(), input.projectId ?? null, input.conversationId ?? null, input.turnId ?? null, input.actorUserId ?? null,
      input.metric, input.toolName ?? null, input.resultCode ?? null, input.modelId ?? null, input.zone ?? null,
      input.tokensIn ?? 0, input.tokensOut ?? 0, input.costMinor ?? 0, input.durationMs ?? null,
      (input.now ?? new Date()).toISOString(),
    ],
  );
}

export interface AgentToolMetrics {
  toolCalls: number;
  blockedCalls: number;
  byTool: Array<{ toolName: string; calls: number; blocked: number; errorCodes: Array<{ code: string; count: number }> }>;
  turns: { started: number; completed: number; failed: number; cancelled: number };
  usage: { tokensIn: number; tokensOut: number; costMinor: number };
  windowFrom: string | null;
  windowTo: string;
}

/**
 * Reads tool-call metrics over a window. Counts and codes only: the metrics table has no column for
 * a prompt, a result body or a credential, so this view cannot leak one.
 */
export async function readAgentToolMetrics(
  db: DbExecutor,
  filter: { projectId?: string; conversationId?: string; since?: Date; until?: Date } = {},
): Promise<AgentToolMetrics> {
  const until = filter.until ?? new Date();
  const since = filter.since ?? new Date(until.getTime() - 30 * 24 * 60 * 60 * 1000);
  const clauses: string[] = ['occurred_at >= ?', 'occurred_at <= ?'];
  const params: unknown[] = [since.toISOString(), until.toISOString()];
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId); }
  if (filter.conversationId !== undefined) { clauses.push('conversation_id = ?'); params.push(filter.conversationId); }
  const where = ' WHERE ' + clauses.join(' AND ');
  const rows = await db.query<{ metric: string; tool_name: string | null; result_code: string | null; n: number | string }>(
    'SELECT metric, tool_name, result_code, COUNT(*) AS n FROM agent_usage_metric' + where + ' GROUP BY metric, tool_name, result_code',
    params,
  );
  const usage = await db.query<{ tokens_in: number | string | null; tokens_out: number | string | null; cost_minor: number | string | null }>(
    'SELECT SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, SUM(cost_minor) AS cost_minor FROM agent_usage_metric' + where,
    params,
  );
  const toolCalls = { total: 0, blocked: 0 };
  const turns = { started: 0, completed: 0, failed: 0, cancelled: 0 };
  const byTool = new Map<string, { calls: number; blocked: number; errorCodes: Map<string, number> }>();
  for (const row of rows.rows) {
    const n = toNumber(row.n);
    if (row.metric === 'tool_call' || row.metric === 'tool_blocked') {
      const name = row.tool_name ?? 'unknown';
      const entry = byTool.get(name) ?? { calls: 0, blocked: 0, errorCodes: new Map<string, number>() };
      if (row.metric === 'tool_blocked') {
        entry.blocked += n;
        toolCalls.blocked += n;
      } else {
        entry.calls += n;
        toolCalls.total += n;
      }
      const code = row.result_code;
      if (code !== null && code !== 'ok') entry.errorCodes.set(code, (entry.errorCodes.get(code) ?? 0) + n);
      byTool.set(name, entry);
    } else if (row.metric === 'turn_started') turns.started += n;
    else if (row.metric === 'turn_completed') turns.completed += n;
    else if (row.metric === 'turn_failed') turns.failed += n;
    else if (row.metric === 'turn_cancelled') turns.cancelled += n;
  }
  return {
    toolCalls: toolCalls.total,
    blockedCalls: toolCalls.blocked,
    byTool: [...byTool.entries()].map(([toolName, entry]) => ({
      toolName,
      calls: entry.calls,
      blocked: entry.blocked,
      errorCodes: [...entry.errorCodes.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
    })).sort((a, b) => b.calls - a.calls || a.toolName.localeCompare(b.toolName)),
    turns,
    usage: {
      tokensIn: toNumber(usage.rows[0]?.tokens_in ?? 0),
      tokensOut: toNumber(usage.rows[0]?.tokens_out ?? 0),
      costMinor: toNumber(usage.rows[0]?.cost_minor ?? 0),
    },
    windowFrom: null,
    windowTo: until.toISOString(),
  };
}

/**
 * Prunes telemetry older than the configured retention window. Only `agent_usage_metric` is pruned:
 * the audit trail is append-only and permanent, and conversations, plans, messages and events are
 * the user's work. Neither is ever touched by a safety setting.
 */
export async function pruneAgentTelemetry(
  db: Database,
  input: { now?: Date; retentionDays?: number; limit?: number } = {},
): Promise<{ retentionDays: number; metricsDeleted: number; cutoff: string }> {
  const now = input.now ?? new Date();
  const retentionDays = input.retentionDays ?? (await getAgentSafety(db)).telemetryRetentionDays;
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_TELEMETRY_RETENTION_DAYS) {
    throw new DomainError('VALIDATION_FAILED', 'retentionDays must be an integer between 1 and ' + String(MAX_TELEMETRY_RETENTION_DAYS));
  }
  const limit = input.limit ?? 1000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 10000');
  }
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  return db.transaction(async (tx) => {
    const metrics = await tx.query<{ id: string }>(
      'SELECT id FROM agent_usage_metric WHERE occurred_at < ? ORDER BY occurred_at ASC LIMIT ?', [cutoff, limit],
    );
    for (const row of metrics.rows) await tx.query('DELETE FROM agent_usage_metric WHERE id = ?', [row.id]);
    return { retentionDays, metricsDeleted: metrics.rows.length, cutoff };
  });
}
