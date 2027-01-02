import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { getProjectPolicy } from './egress.js';
import {
  readActiveChannelCredential,
  resolveRouteCapability,
  routeKeyFor,
  type ChannelProtocol,
  type ChannelRecord,
  type RateVersionRecord,
  type RouteCapabilityResolution,
} from './channels.js';
import type { SecretBox } from '../secrets.js';

/**
 * P2-01 Agent conversation store: project-scoped conversations, turns, persisted messages, an
 * append-only cursor-ordered event log, plan versions and read-only tool audit.
 *
 * Boundaries (docs/architecture.md section 08):
 * - Conversations live under the project ACL with unpredictable IDs; every call reloads the
 *   actor's project permission from the database.
 * - A client message carries a clientMessageId; the same (conversation, clientMessageId) is a
 *   replay that returns the original turn instead of starting new inference.
 * - Events are appended with a monotonically increasing per-conversation sequence; clients read
 *   by cursor and de-duplicate by event ID, so a reconnect never re-runs a turn.
 * - Planning cost is tracked on the conversation and turn rows and listed separately from
 *   production quotes/ledger entries. A subscription enables paid planning only when a planning
 *   route, a token rate and the instance planning allowance are configured.
 * - Read-only tools never submit, charge, call arbitrary HTTP or run SQL. Tool audit records the
 *   actor, tool, object/version, route and result code without storing full prompt bodies.
 */

export const CONVERSATION_STATUSES = ['active', 'archived'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const TURN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];

export const MESSAGE_ROLES = ['user', 'assistant', 'tool', 'system'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export const CONVERSATION_EVENT_TYPES = [
  'turn_started',
  'text_delta',
  'reasoning_delta',
  'message_completed',
  'tool_call',
  'tool_result',
  'plan_updated',
  'plan_rejected',
  'turn_completed',
  'turn_failed',
  'turn_cancelled',
  'turn_replayed',
  'planning_blocked',
  'shot_scope_updated',
  'action_requested',
  'action_decided',
  'question_requested',
  'question_answered',
  'agent_notice',
] as const;
export type ConversationEventType = (typeof CONVERSATION_EVENT_TYPES)[number];

export const PLAN_STATUSES = ['draft', 'superseded', 'accepted'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const AGENT_OPERATION = 'text.chat';
export const AGENT_SKILL_ID = 'agent.chat';

/** Default planning limits per conversation; administrators may tighten them via config. */
export interface PlanningLimits {
  /** Maximum paid planning cost (minor units) allowed per conversation. */
  conversationCostLimitMinor: number;
  /** Maximum paid planning cost (minor units) allowed per single turn. */
  turnCostLimitMinor: number;
  /** Maximum context characters sent to the planner on a single turn. */
  maxContextChars: number;
  /** Maximum tool calls per turn. */
  maxToolCallsPerTurn: number;
  /** Maximum assistant output tokens per turn. */
  maxOutputTokens: number;
  /** Max model idle time (ms) without any streamed output before a turn is aborted (also caps tool execution when idle). */
  turnTimeoutMs: number;
  /** Model context window in tokens; 0 means auto-follow model metadata (models.dev / explicit model setting). */
  contextWindow: number;
  /** Fraction of context window (0.1-0.95) that triggers automatic cross-turn history compaction. */
  autoCompactThreshold: number;
  /** Whether cross-turn automatic history compaction is enabled. */
  autoCompactEnabled: boolean;
}

export const DEFAULT_PLANNING_LIMITS: PlanningLimits = {
  conversationCostLimitMinor: 0,
  turnCostLimitMinor: 0,
  maxContextChars: 24000,
  maxToolCallsPerTurn: 8,
  maxOutputTokens: 32768,
  turnTimeoutMs: 1800000,
  contextWindow: 0,
  autoCompactThreshold: 0.8,
  autoCompactEnabled: true,
};

export interface PlanningSubscription {
  configured: boolean;
  route: {
    channelId: string;
    modelId: string;
    modelVersion: string;
    operation: string;
    region: string;
    zone: 'internal' | 'external';
    routeId: string;
    channelName: string;
    protocol: ChannelProtocol;
    rateVersion: string | null;
  } | null;
  rate: {
    version: string;
    currency: string;
    operation: string;
    unit: string;
    variant: string;
    unitAmount: number;
    minimumCharge: number;
  } | null;
  limits: PlanningLimits;
  /** True when paid planning may run right now (route + rate + non-zero allowance). */
  paidAllowed: boolean;
  /** Why paid planning is disabled, when it is. */
  disabledReason: string | null;
}

export interface ConversationRecord {
  workspaceFocus?: import('./project-memory.js').WorkspaceFocus | null;
  id: string;
  projectId: string;
  episodeId: string | null;
  title: string;
  createdBy: string | null;
  status: ConversationStatus;
  contextVersion: number;
  /** Persisted cross-turn summary of compacted history prefix (original messages remain untouched). */
  contextSummary?: string;
  contextSummaryUptoSeq?: number;
  contextCompactionCount?: number;
  /** 'project' authorizes every shot in the project; 'shots' authorizes exactly shotScopeIds. */
  shotScopeMode: 'project' | 'shots';
  shotScopeIds: string[];
  lastPlanId: string | null;
  nextEventSeq: number;
  planningCostMinor: number;
  planningTokensIn: number;
  planningTokensOut: number;
  createdAt: string;
  updatedAt: string;
}

export interface TurnRecord {
  workspaceFocus?: import('./project-memory.js').WorkspaceFocus | null;
  id: string;
  conversationId: string;
  projectId: string;
  actorUserId: string | null;
  clientMessageId: string;
  text: string;
  contextVersion: number;
  previousPlanId: string | null;
  status: TurnStatus;
  modelId: string | null;
  modelVersion: string | null;
  channelId: string | null;
  routeId: string | null;
  region: string | null;
  zone: 'internal' | 'external' | null;
  skillId: string;
  operation: string;
  rateVersion: string | null;
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  planningCostMinor: number;
  currency: string;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Non-null when this turn was replaced by a retry or edit-and-resend branch. */
  supersededAt: string | null;
  retryOfTurnId: string | null;
  createdAt: string;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  turnId: string | null;
  seq: number;
  role: MessageRole;
  content: string;
  contentJson: Record<string, unknown>;
  stopReason: string | null;
  tokensInput: number | null;
  tokensOutput: number | null;
  createdAt: string;
}

export interface EventRecord {
  id: string;
  conversationId: string;
  turnId: string | null;
  seq: number;
  type: ConversationEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface PlanRecord {
  id: string;
  conversationId: string;
  projectId: string;
  turnId: string | null;
  version: number;
  status: PlanStatus;
  scope: Record<string, unknown>;
  content: Record<string, unknown>;
  digest: string;
  createdBy: string | null;
  createdAt: string;
}

export interface ToolAuditRecord {
  id: string;
  conversationId: string | null;
  turnId: string | null;
  projectId: string | null;
  actorUserId: string | null;
  toolName: string;
  objectId: string | null;
  objectVersion: string | null;
  routeId: string | null;
  resultCode: string;
  durationMs: number | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** A resolved planning route ready for server-side execution. Never leaves the server. */
export interface ResolvedPlanningRoute {
  resolution: RouteCapabilityResolution;
  routeId: string;
  rateVersion: string | null;
  currency: string;
  unitAmount: number;
  minimumCharge: number;
  credential: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return iso(value);
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function parseJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
    return {};
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}';
}

export function digestPlan(scope: Record<string, unknown>, content: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson({ scope, content })).digest('hex');
}

/** Unpredictable conversation id (256-bit random) under the project ACL. */
export function newConversationId(): string {
  return 'conv_' + randomBytes(24).toString('base64url');
}

// ---------- row mapping ----------

interface ConversationRow {
  workspace_focus_json?: string | null;
  id: string; project_id: string; episode_id: string | null; title: string; created_by: string | null;
  status: string; context_version: number | string; last_plan_id: string | null; next_event_seq: number | string;
  context_summary?: string | null; context_summary_upto_seq?: number | string | null; context_compaction_count?: number | string | null;
  shot_scope_mode: string; shot_scope_ids: unknown;
  planning_cost_minor: number | string; planning_tokens_in: number | string; planning_tokens_out: number | string;
  created_at: string | Date; updated_at: string | Date;
}

function mapConversation(row: ConversationRow): ConversationRecord {
  return {
    workspaceFocus: (() => { try { return row.workspace_focus_json ? JSON.parse(String(row.workspace_focus_json)) : null; } catch { return null; } })(),
    id: row.id,
    projectId: row.project_id,
    episodeId: row.episode_id,
    title: row.title,
    createdBy: row.created_by,
    status: row.status as ConversationStatus,
    contextVersion: toNumber(row.context_version),
    contextSummary: typeof row.context_summary === 'string' ? row.context_summary : '',
    contextSummaryUptoSeq: toNumber(row.context_summary_upto_seq ?? 0),
    contextCompactionCount: toNumber(row.context_compaction_count ?? 0),
    shotScopeMode: row.shot_scope_mode === 'shots' ? 'shots' : 'project',
    shotScopeIds: parseJsonArray(row.shot_scope_ids),
    lastPlanId: row.last_plan_id,
    nextEventSeq: toNumber(row.next_event_seq),
    planningCostMinor: toNumber(row.planning_cost_minor),
    planningTokensIn: toNumber(row.planning_tokens_in),
    planningTokensOut: toNumber(row.planning_tokens_out),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

interface TurnRow {
  id: string; conversation_id: string; project_id: string; actor_user_id: string | null; client_message_id: string;
  text: string; context_version: number | string; previous_plan_id: string | null; status: string;
  model_id: string | null; model_version: string | null; channel_id: string | null; route_id: string | null;
  region: string | null; zone: string | null; skill_id: string; operation: string; rate_version: string | null;
  tokens_in: number | string; tokens_out: number | string; tokens_cache_read: number | string; tokens_cache_write: number | string;
  planning_cost_minor: number | string; currency: string; error_code: string | null; error_message: string | null;
  started_at: string | Date | null; finished_at: string | Date | null; created_at: string | Date;
  superseded_at?: string | Date | null; retry_of_turn_id?: string | null;
  workspace_focus_json?: string | null;
}

function mapTurn(row: TurnRow): TurnRecord {
  return {
    workspaceFocus: (() => { try { return row.workspace_focus_json ? JSON.parse(String(row.workspace_focus_json)) : null; } catch { return null; } })(),
    id: row.id,
    conversationId: row.conversation_id,
    projectId: row.project_id,
    actorUserId: row.actor_user_id,
    clientMessageId: row.client_message_id,
    text: row.text,
    contextVersion: toNumber(row.context_version),
    previousPlanId: row.previous_plan_id,
    status: row.status as TurnStatus,
    modelId: row.model_id,
    modelVersion: row.model_version,
    channelId: row.channel_id,
    routeId: row.route_id,
    region: row.region,
    zone: row.zone === 'internal' || row.zone === 'external' ? row.zone : null,
    skillId: row.skill_id,
    operation: row.operation,
    rateVersion: row.rate_version,
    tokensIn: toNumber(row.tokens_in),
    tokensOut: toNumber(row.tokens_out),
    tokensCacheRead: toNumber(row.tokens_cache_read),
    tokensCacheWrite: toNumber(row.tokens_cache_write),
    planningCostMinor: toNumber(row.planning_cost_minor),
    currency: row.currency,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    startedAt: isoOrNull(row.started_at),
    finishedAt: isoOrNull(row.finished_at),
    supersededAt: isoOrNull(row.superseded_at ?? null),
    retryOfTurnId: row.retry_of_turn_id ?? null,
    createdAt: iso(row.created_at),
  };
}

interface MessageRow {
  id: string; conversation_id: string; turn_id: string | null; seq: number | string; role: string;
  content: string; content_json: unknown; stop_reason: string | null;
  tokens_input: number | string | null; tokens_output: number | string | null; created_at: string | Date;
}

function mapMessage(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    seq: toNumber(row.seq),
    role: row.role as MessageRole,
    content: row.content,
    contentJson: parseJsonObject(row.content_json),
    stopReason: row.stop_reason,
    tokensInput: row.tokens_input === null || row.tokens_input === undefined ? null : toNumber(row.tokens_input),
    tokensOutput: row.tokens_output === null || row.tokens_output === undefined ? null : toNumber(row.tokens_output),
    createdAt: iso(row.created_at),
  };
}

interface EventRow {
  id: string; conversation_id: string; turn_id: string | null; seq: number | string; type: string;
  payload: unknown; created_at: string | Date;
}

function mapEvent(row: EventRow): EventRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    seq: toNumber(row.seq),
    type: row.type as ConversationEventType,
    payload: parseJsonObject(row.payload),
    createdAt: iso(row.created_at),
  };
}

interface PlanRow {
  id: string; conversation_id: string; project_id: string; turn_id: string | null; version: number | string;
  status: string; scope: unknown; content: unknown; digest: string; created_by: string | null; created_at: string | Date;
}

function mapPlan(row: PlanRow): PlanRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    projectId: row.project_id,
    turnId: row.turn_id,
    version: toNumber(row.version),
    status: row.status as PlanStatus,
    scope: parseJsonObject(row.scope),
    content: parseJsonObject(row.content),
    digest: row.digest,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
  };
}

interface ToolAuditRow {
  id: string; conversation_id: string | null; turn_id: string | null; project_id: string | null;
  actor_user_id: string | null; tool_name: string; object_id: string | null; object_version: string | null;
  route_id: string | null; result_code: string; duration_ms: number | string | null; detail: unknown; created_at: string | Date;
}

function mapToolAudit(row: ToolAuditRow): ToolAuditRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    projectId: row.project_id,
    actorUserId: row.actor_user_id,
    toolName: row.tool_name,
    objectId: row.object_id,
    objectVersion: row.object_version,
    routeId: row.route_id,
    resultCode: row.result_code,
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : toNumber(row.duration_ms),
    detail: parseJsonObject(row.detail),
    createdAt: iso(row.created_at),
  };
}

// ---------- conversation CRUD ----------

async function loadConversationRow(db: DbExecutor, conversationId: string): Promise<ConversationRow> {
  const found = await db.query<ConversationRow>('SELECT * FROM conversation WHERE id = ?', [conversationId]);
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'conversation not found', { conversationId });
  return row;
}

/**
 * Loads a conversation and re-checks the actor's project permission from the database on every
 * call. A missing conversation is 404; a non-member is 403 with no conversation data.
 */
export async function requireConversationAccess(
  db: DbExecutor,
  actor: Actor,
  conversationId: string,
  permission: 'read' | 'content_write' = 'read',
): Promise<{ conversation: ConversationRecord; role: string | null }> {
  const row = await loadConversationRow(db, conversationId);
  const role = await requireProjectPermission(db, actor, row.project_id, permission);
  return { conversation: mapConversation(row), role };
}

export async function createConversation(
  db: Database,
  actor: Actor,
  input: { projectId: string; episodeId?: string | null; title?: string; shotScopeMode?: 'project' | 'shots'; shotScopeIds?: string[]; now?: Date },
): Promise<ConversationRecord> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const title = (input.title ?? '').trim();
  if (title.length > 200) throw new DomainError('VALIDATION_FAILED', 'title must be at most 200 characters');
  // Creating a conversation writes project-scoped state, so it needs content_write (owner/editor).
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  if (input.episodeId) {
    const episode = await db.query<{ id: string }>('SELECT id FROM episode WHERE id = ? AND project_id = ?', [input.episodeId, input.projectId]);
    if (episode.rows.length === 0) throw new DomainError('NOT_FOUND', 'episode not found', { code: 'EPISODE_NOT_FOUND', episodeId: input.episodeId });
  }
  const scopeMode: 'project' | 'shots' = input.shotScopeMode === 'shots' ? 'shots' : 'project';
  const scopeIds = scopeMode === 'shots' ? [...new Set(input.shotScopeIds ?? [])] : [];
  if (scopeMode === 'shots' && scopeIds.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'shotScopeIds is required when shotScopeMode is shots');
  }
  if (scopeMode === 'shots') {
    if (scopeIds.length > 200) throw new DomainError('VALIDATION_FAILED', 'at most 200 shots may be scoped');
    const found = await db.query<{ id: string }>(
      'SELECT id FROM shot WHERE project_id = ? AND id IN (' + scopeIds.map(() => '?').join(', ') + ')',
      [input.projectId, ...scopeIds],
    );
    const known = new Set(found.rows.map((r) => r.id));
    const unknown = scopeIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new DomainError('VALIDATION_FAILED', 'unknown shot ids for this project', { code: 'SHOT_NOT_FOUND', shotIds: unknown });
    }
  }
  const id = newConversationId();
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO conversation (id, project_id, episode_id, title, created_by, status, context_version, next_event_seq, shot_scope_mode, shot_scope_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, input.episodeId ?? null, title, actor.userId, 'active', 1, 0, scopeMode, JSON.stringify(scopeIds), nowIso, nowIso],
    );
  });
  return mapConversation(await loadConversationRow(db, id));
}

export async function listConversations(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
): Promise<ConversationRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<ConversationRow>('SELECT * FROM conversation WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  return rows.rows.map(mapConversation);
}

export async function getConversation(db: DbExecutor, conversationId: string): Promise<ConversationRecord> {
  return mapConversation(await loadConversationRow(db, conversationId));
}

export async function archiveConversation(
  db: Database,
  actor: Actor,
  conversationId: string,
  now: Date = new Date(),
): Promise<ConversationRecord> {
  const { conversation } = await requireConversationAccess(db, actor, conversationId, 'content_write');
  if (conversation.status === 'archived') return conversation;
  await db.query("UPDATE conversation SET status = 'archived', updated_at = ? WHERE id = ?", [now.toISOString(), conversationId]);
  return getConversation(db, conversationId);
}

// ---------- planning subscription & limits ----------

/**
 * Resolves the instance's planning subscription for a project: the configured planning route,
 * the channel's active token rate, and the planning limits. Paid planning is enabled only when a
 * route resolves, a non-negative token rate exists on the channel's rate table, the conversation
 * and turn allowances are both positive, and the project egress policy allows the route zone
 * (enforced by resolveRouteCapability with projectId).
 */
export async function resolvePlanningSubscription(
  db: DbExecutor,
  input: {
    projectId: string;
    channelId?: string | null;
    modelId?: string | null;
    modelVersion?: string | null;
    region?: string | null;
    operation?: string;
    limits?: Partial<PlanningLimits>;
  },
): Promise<PlanningSubscription> {
  const limits: PlanningLimits = { ...DEFAULT_PLANNING_LIMITS, ...(input.limits ?? {}) };
  const base = {
    configured: false,
    route: null,
    rate: null,
    limits,
    paidAllowed: false,
    disabledReason: 'PLANNING_ROUTE_NOT_CONFIGURED',
  } satisfies PlanningSubscription;
  if (!nonEmpty(input.channelId) || !nonEmpty(input.modelId) || !nonEmpty(input.modelVersion) || !nonEmpty(input.region)) {
    return base;
  }
  const operation = input.operation ?? AGENT_OPERATION;
  const routeId = routeKeyFor(input.modelId, input.modelVersion, operation);
  let resolution: RouteCapabilityResolution;
  try {
    resolution = await resolveRouteCapability(db, {
      channelId: input.channelId,
      modelId: input.modelId,
      modelVersion: input.modelVersion,
      operation,
      region: input.region,
      projectId: input.projectId,
    });
  } catch (error) {
    if (error instanceof DomainError) {
      return { ...base, configured: true, disabledReason: typeof error.details === 'object' && error.details !== null && 'code' in error.details ? String((error.details as { code: unknown }).code) : error.code };
    }
    throw error;
  }
  const route = {
    channelId: resolution.channel.id,
    modelId: resolution.capability.modelId,
    modelVersion: resolution.capability.modelVersion,
    operation: resolution.capability.operation,
    region: resolution.capability.region,
    zone: resolution.channel.zone,
    routeId,
    channelName: resolution.channel.name,
    protocol: resolution.channel.protocol,
    rateVersion: resolution.rateVersion?.version ?? null,
  };
  const rateItem = resolution.rateVersion?.items.find((item) => item.operation === operation && item.unit === 'token' && item.variant === 'default')
    ?? resolution.rateVersion?.items.find((item) => item.operation === operation && item.unit === 'token');
  if (!rateItem) {
    return { ...base, configured: true, route, disabledReason: 'PLANNING_RATE_NOT_FOUND' };
  }
  const rate = {
    version: resolution.rateVersion!.version,
    currency: resolution.rateVersion!.currency,
    operation: rateItem.operation,
    unit: rateItem.unit,
    variant: rateItem.variant,
    unitAmount: rateItem.unitAmount,
    minimumCharge: rateItem.minimumCharge,
  };
  if (limits.conversationCostLimitMinor <= 0 || limits.turnCostLimitMinor <= 0) {
    return { configured: true, route, rate, limits, paidAllowed: false, disabledReason: 'PLANNING_BUDGET_NOT_CONFIGURED' };
  }
  if (rate.unitAmount < 0 || !Number.isSafeInteger(rate.unitAmount)) {
    return { configured: true, route, rate, limits, paidAllowed: false, disabledReason: 'PLANNING_RATE_INVALID' };
  }
  return { configured: true, route, rate, limits, paidAllowed: true, disabledReason: null };
}

/**
 * Loads and decrypts the active credential for the resolved planning route. Server execution
 * path only: the secret is never logged, returned to clients or persisted on the turn/event rows.
 */
export async function resolvePlanningRouteCredential(
  db: DbExecutor,
  route: NonNullable<PlanningSubscription['route']>,
  box: SecretBox,
  projectId: string,
): Promise<ResolvedPlanningRoute> {
  const resolution = await resolveRouteCapability(db, {
    channelId: route.channelId,
    modelId: route.modelId,
    modelVersion: route.modelVersion,
    operation: route.operation,
    region: route.region,
    projectId,
  });
  const { secret } = await readActiveChannelCredential(db, route.channelId, box);
  const rateItem = resolution.rateVersion?.items.find((item) => item.operation === route.operation && item.unit === 'token' && item.variant === 'default')
    ?? resolution.rateVersion?.items.find((item) => item.operation === route.operation && item.unit === 'token');
  if (!rateItem || !resolution.rateVersion) {
    throw new DomainError('CONFLICT', 'planning route has no token rate', { code: 'PLANNING_RATE_NOT_FOUND' });
  }
  return {
    resolution,
    routeId: route.routeId,
    rateVersion: resolution.rateVersion.version,
    currency: resolution.rateVersion.currency,
    unitAmount: rateItem.unitAmount,
    minimumCharge: rateItem.minimumCharge,
    credential: secret,
  };
}

/** Integer minor-unit cost for planning tokens: per-1k token rate, floored, plus minimum charge. */
export function computePlanningCost(unitAmount: number, tokens: number, minimumCharge = 0): number {
  if (!Number.isSafeInteger(unitAmount) || unitAmount < 0) throw new DomainError('VALIDATION_FAILED', 'invalid planning rate');
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new DomainError('VALIDATION_FAILED', 'invalid token count');
  if (tokens === 0) return 0;
  const raw = Math.ceil((tokens * unitAmount) / 1000);
  return Math.max(minimumCharge, raw);
}

/** True when a turn may start given the conversation's already spent planning cost and limits. */
export function planningBudgetAllows(conversation: ConversationRecord, limits: PlanningLimits): { allowed: boolean; reason: string | null } {
  if (limits.conversationCostLimitMinor <= 0) return { allowed: false, reason: 'PLANNING_BUDGET_NOT_CONFIGURED' };
  if (conversation.planningCostMinor >= limits.conversationCostLimitMinor) {
    return { allowed: false, reason: 'PLANNING_CONVERSATION_LIMIT_REACHED' };
  }
  return { allowed: true, reason: null };
}

// ---------- turns & idempotent message submission ----------

export async function createTurn(
  db: Database,
  actor: Actor,
  input: {
    conversationId: string;
    clientMessageId: string;
    text: string;
    contextVersion?: number;
    previousPlanId?: string | null;
    attachments?: Array<{ fileId: string; name: string; contentType: string; byteSize: number; kind: string }>;
    workspaceFocus?: import('./project-memory.js').WorkspaceFocus | null;
    now?: Date;
  },
): Promise<{ turn: TurnRecord; replayed: boolean; conversation: ConversationRecord }> {
  if (!nonEmpty(input.clientMessageId)) throw new DomainError('VALIDATION_FAILED', 'clientMessageId is required');
  if (input.clientMessageId.length > 200) throw new DomainError('VALIDATION_FAILED', 'clientMessageId is too long');
  if (!nonEmpty(input.text)) throw new DomainError('VALIDATION_FAILED', 'text is required');
  if (input.text.length > 32000) throw new DomainError('VALIDATION_FAILED', 'text is too long');
  const attachmentsJson = JSON.stringify(Array.isArray(input.attachments) ? input.attachments.slice(0, 10) : []);
  const focusJson = input.workspaceFocus ? JSON.stringify(input.workspaceFocus) : null;
  const { conversation } = await requireConversationAccess(db, actor, input.conversationId, 'content_write');
  if (conversation.status !== 'active') {
    throw new DomainError('CONFLICT', 'conversation is archived', { code: 'CONVERSATION_ARCHIVED', conversationId: conversation.id });
  }
  return db.transaction(async (tx) => {
    const existing = await tx.query<TurnRow>(
      'SELECT * FROM conversation_turn WHERE conversation_id = ? AND client_message_id = ?',
      [input.conversationId, input.clientMessageId],
    );
    if (existing.rows[0]) {
      return { turn: mapTurn(existing.rows[0]), replayed: true, conversation: mapConversation(await loadConversationRow(tx, input.conversationId)) };
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const turnId = randomUUID();
    await tx.query(
      'INSERT INTO conversation_turn (id, conversation_id, project_id, actor_user_id, client_message_id, text, context_version, previous_plan_id, status, skill_id, operation, attachments_json, workspace_focus_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        turnId, input.conversationId, conversation.projectId, actor.userId, input.clientMessageId, input.text,
        input.contextVersion ?? conversation.contextVersion, input.previousPlanId ?? conversation.lastPlanId, 'queued',
        AGENT_SKILL_ID, AGENT_OPERATION, attachmentsJson, focusJson, nowIso,
      ],
    );
    const row = await tx.query<TurnRow>('SELECT * FROM conversation_turn WHERE id = ?', [turnId]);
    return { turn: mapTurn(row.rows[0]!), replayed: false, conversation: mapConversation(await loadConversationRow(tx, input.conversationId)) };
  });
}

export async function getTurn(db: DbExecutor, turnId: string): Promise<TurnRecord> {
  const found = await db.query<TurnRow>('SELECT * FROM conversation_turn WHERE id = ?', [turnId]);
  if (!found.rows[0]) throw new DomainError('NOT_FOUND', 'turn not found', { turnId });
  return mapTurn(found.rows[0]);
}

export async function listTurns(
  db: DbExecutor,
  conversationId: string,
  options: { includeSuperseded?: boolean } = {},
): Promise<TurnRecord[]> {
  const where = options.includeSuperseded ? 'WHERE conversation_id = ?' : 'WHERE conversation_id = ? AND superseded_at IS NULL';
  const rows = await db.query<TurnRow>('SELECT * FROM conversation_turn ' + where + ' ORDER BY created_at ASC, id ASC', [conversationId]);
  return rows.rows.map(mapTurn);
}

export interface SupersedeTurnResult {
  turn: TurnRecord;
  conversation: ConversationRecord;
  supersededTurnIds: string[];
  supersededMessageCount: number;
  replayed: boolean;
}

/**
 * DeepSeek-harness style edit-and-resend / retry while keeping append-only audit intact:
 * the target turn (and any later active turns after it) are marked `superseded_at` rather than
 * deleted, and a fresh `queued` turn is inserted in their place. Message history and model
 * context only read non-superseded turns, while events and tool audits remain untouched.
 */
export async function supersedeAndCreateTurn(
  db: Database,
  actor: Actor,
  input: {
    conversationId: string;
    turnId: string;
    text?: string;
    clientMessageId: string;
    attachments?: Array<{ fileId: string; name: string; contentType: string; byteSize: number; kind: string }>;
    now?: Date;
  },
): Promise<SupersedeTurnResult> {
  if (!nonEmpty(input.clientMessageId)) throw new DomainError('VALIDATION_FAILED', 'clientMessageId is required');
  const { conversation } = await requireConversationAccess(db, actor, input.conversationId, 'content_write');
  if (conversation.status !== 'active') {
    throw new DomainError('CONFLICT', 'conversation is archived', { code: 'CONVERSATION_ARCHIVED', conversationId: conversation.id });
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const replayRow = await tx.query<TurnRow>(
      'SELECT * FROM conversation_turn WHERE conversation_id = ? AND client_message_id = ?',
      [input.conversationId, input.clientMessageId],
    );
    if (replayRow.rows[0]) {
      return {
        turn: mapTurn(replayRow.rows[0]),
        conversation: mapConversation(await loadConversationRow(tx, input.conversationId)),
        supersededTurnIds: [],
        supersededMessageCount: 0,
        replayed: true,
      };
    }
    const activeRows = await tx.query<TurnRow>(
      'SELECT * FROM conversation_turn WHERE conversation_id = ? AND superseded_at IS NULL ORDER BY created_at ASC, id ASC',
      [input.conversationId],
    );
    const activeTurns = activeRows.rows.map(mapTurn);
    const idx = activeTurns.findIndex((t) => t.id === input.turnId);
    if (idx < 0) throw new DomainError('NOT_FOUND', 'turn not found on active branch', { turnId: input.turnId });
    const tail = activeTurns.slice(idx);
    const effectiveText = (input.text !== undefined ? input.text : activeTurns[idx]!.text).trim();
    if (!effectiveText) throw new DomainError('VALIDATION_FAILED', 'text is required');
    if (effectiveText.length > 32000) throw new DomainError('VALIDATION_FAILED', 'text is too long');
    const running = tail.find((t) => t.status === 'queued' || t.status === 'running');
    if (running) {
      throw new DomainError('CONFLICT', '当前有正在生成的回复，请先点击「停止」再重试或编辑重发', { code: 'TURN_STILL_RUNNING', turnId: running.id });
    }
    const targetIds = tail.map((t) => t.id);
    for (const id of targetIds) {
      await tx.query('UPDATE conversation_turn SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL', [nowIso, id]);
    }
    const msgCountRow = await tx.query<{ n: number | string }>(
      'SELECT COUNT(*) AS n FROM conversation_message WHERE conversation_id = ? AND turn_id IN (' + targetIds.map(() => '?').join(',') + ')',
      [input.conversationId, ...targetIds],
    );
    const supersededMessageCount = toNumber(msgCountRow.rows[0]?.n ?? 0);
    const turnId = randomUUID();
    let inheritedAtt = '[]';
    if (input.attachments && input.attachments.length > 0) inheritedAtt = JSON.stringify(input.attachments.slice(0, 10));
    else {
      const origAtt = await tx.query<{ attachments_json?: unknown }>('SELECT attachments_json FROM conversation_turn WHERE id = ?', [input.turnId]);
      const v = origAtt.rows[0]?.attachments_json;
      if (typeof v === 'string' && v && v !== '[]') inheritedAtt = v;
      else if (Array.isArray(v) && v.length > 0) inheritedAtt = JSON.stringify(v);
    }
    const origFocus = await tx.query<{ workspace_focus_json?: string | null }>('SELECT workspace_focus_json FROM conversation_turn WHERE id = ?', [input.turnId]);
    const inheritedFocus = origFocus.rows[0]?.workspace_focus_json ?? null;
    await tx.query(
      'INSERT INTO conversation_turn (id, conversation_id, project_id, actor_user_id, client_message_id, text, context_version, previous_plan_id, status, skill_id, operation, retry_of_turn_id, attachments_json, workspace_focus_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        turnId, input.conversationId, conversation.projectId, actor.userId, input.clientMessageId, effectiveText,
        conversation.contextVersion, conversation.lastPlanId, 'queued', AGENT_SKILL_ID, AGENT_OPERATION, input.turnId, inheritedAtt, inheritedFocus, nowIso,
      ],
    );
    const created = await tx.query<TurnRow>('SELECT * FROM conversation_turn WHERE id = ?', [turnId]);
    await tx.query('UPDATE conversation SET updated_at = ? WHERE id = ?', [nowIso, input.conversationId]);
    return {
      turn: mapTurn(created.rows[0]!),
      conversation: mapConversation(await loadConversationRow(tx, input.conversationId)),
      supersededTurnIds: targetIds,
      supersededMessageCount,
      replayed: false,
    };
  });
}

export async function startTurn(
  db: DbExecutor,
  turnId: string,
  input: {
    modelId: string; modelVersion: string; channelId: string; routeId: string; region: string;
    zone: 'internal' | 'external'; rateVersion: string; currency: string; now?: Date;
  },
): Promise<TurnRecord> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const updated = await db.query<TurnRow>(
    "UPDATE conversation_turn SET status = 'running', model_id = ?, model_version = ?, channel_id = ?, route_id = ?, region = ?, zone = ?, rate_version = ?, currency = ?, started_at = ? WHERE id = ? AND status = 'queued' RETURNING *",
    [input.modelId, input.modelVersion, input.channelId, input.routeId, input.region, input.zone, input.rateVersion, input.currency, nowIso, turnId],
  );
  if (!updated.rows[0]) throw new DomainError('CONFLICT', 'turn is not queued', { code: 'TURN_NOT_QUEUED', turnId });
  return mapTurn(updated.rows[0]);
}

export async function markTurnCancelled(
  db: DbExecutor,
  turnId: string,
  input: { errorCode?: string; errorMessage?: string; now?: Date } = {},
): Promise<TurnRecord> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const updated = await db.query<TurnRow>(
    "UPDATE conversation_turn SET status = 'cancelled', error_code = ?, error_message = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running') RETURNING *",
    [input.errorCode ?? 'TURN_CANCELLED', input.errorMessage ?? 'cancelled by user', nowIso, turnId],
  );
  if (!updated.rows[0]) return getTurn(db, turnId);
  return mapTurn(updated.rows[0]);
}

export async function failTurn(
  db: DbExecutor,
  turnId: string,
  input: { errorCode: string; errorMessage: string; now?: Date },
): Promise<TurnRecord> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const updated = await db.query<TurnRow>(
    "UPDATE conversation_turn SET status = 'failed', error_code = ?, error_message = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running') RETURNING *",
    [input.errorCode, input.errorMessage, nowIso, turnId],
  );
  if (!updated.rows[0]) return getTurn(db, turnId);
  return mapTurn(updated.rows[0]);
}

export interface TurnUsageInput {
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
}

/**
 * Completes a running turn: records usage, updates conversation planning totals and writes the
 * assistant message. Usage/cost updates are applied once per turn (compare-and-set on running).
 */
export async function completeTurn(
  db: Database,
  turnId: string,
  input: { usage: TurnUsageInput; stopReason: string; assistantText: string; assistantContent?: Record<string, unknown>; now?: Date },
): Promise<{ turn: TurnRecord; message: MessageRecord; conversation: ConversationRecord }> {
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const turnRow = await tx.query<TurnRow>('SELECT * FROM conversation_turn WHERE id = ?', [turnId]);
    const current = turnRow.rows[0];
    if (!current) throw new DomainError('NOT_FOUND', 'turn not found', { turnId });
    if (current.status !== 'running' && current.status !== 'queued') {
      throw new DomainError('CONFLICT', 'turn already finished', { code: 'TURN_ALREADY_FINISHED', turnId, status: current.status });
    }
    const tokensIn = Math.max(0, Math.trunc(input.usage.tokensIn));
    const tokensOut = Math.max(0, Math.trunc(input.usage.tokensOut));
    const cacheRead = Math.max(0, Math.trunc(input.usage.tokensCacheRead ?? 0));
    const cacheWrite = Math.max(0, Math.trunc(input.usage.tokensCacheWrite ?? 0));
    // Cost is recomputed from the turn's rate version when present; otherwise 0 (unpriced route).
    let costMinor = 0;
    if (current.rate_version && current.channel_id) {
      const rateVersion = await tx.query<{ unit_amount: number | string; minimum_charge: number | string }>(
        'SELECT rvi.unit_amount, rvi.minimum_charge FROM rate_version_item rvi JOIN rate_version rv ON rv.id = rvi.rate_version_id WHERE rv.channel_id = ? AND rv.version = ? AND rvi.operation = ? AND rvi.unit = ? AND rvi.variant = ?',
        [current.channel_id, current.rate_version, current.operation, 'token', 'default'],
      );
      const rateRow = rateVersion.rows[0] ?? (await tx.query<{ unit_amount: number | string; minimum_charge: number | string }>(
        'SELECT rvi.unit_amount, rvi.minimum_charge FROM rate_version_item rvi JOIN rate_version rv ON rv.id = rvi.rate_version_id WHERE rv.channel_id = ? AND rv.version = ? AND rvi.operation = ? AND rvi.unit = ? ORDER BY rvi.variant ASC LIMIT 1',
        [current.channel_id, current.rate_version, current.operation, 'token'],
      )).rows[0];
      if (rateRow) costMinor = computePlanningCost(toNumber(rateRow.unit_amount), tokensIn + tokensOut, toNumber(rateRow.minimum_charge));
    }
    const updated = await tx.query<TurnRow>(
      "UPDATE conversation_turn SET status = 'completed', tokens_in = ?, tokens_out = ?, tokens_cache_read = ?, tokens_cache_write = ?, planning_cost_minor = ?, finished_at = ? WHERE id = ? AND status = 'running' RETURNING *",
      [tokensIn, tokensOut, cacheRead, cacheWrite, costMinor, nowIso, turnId],
    );
    if (!updated.rows[0]) throw new DomainError('CONFLICT', 'turn is not running', { code: 'TURN_NOT_RUNNING', turnId });
    const message = await appendMessage(tx, {
      conversationId: current.conversation_id,
      turnId,
      role: 'assistant',
      content: input.assistantText,
      contentJson: input.assistantContent ?? { text: input.assistantText },
      stopReason: input.stopReason,
      tokensInput: tokensIn,
      tokensOutput: tokensOut,
      ...(input.now ? { now: input.now } : {}),
    });
    await tx.query(
      'UPDATE conversation SET planning_cost_minor = planning_cost_minor + ?, planning_tokens_in = planning_tokens_in + ?, planning_tokens_out = planning_tokens_out + ?, context_version = context_version + 1, updated_at = ? WHERE id = ?',
      [costMinor, tokensIn, tokensOut, nowIso, current.conversation_id],
    );
    return {
      turn: mapTurn(updated.rows[0]),
      message,
      conversation: mapConversation(await loadConversationRow(tx, current.conversation_id)),
    };
  });
}

// ---------- messages ----------

export async function appendMessage(
  db: DbExecutor,
  input: {
    conversationId: string; turnId?: string | null; role: MessageRole; content: string;
    contentJson?: Record<string, unknown>; stopReason?: string | null; tokensInput?: number | null;
    tokensOutput?: number | null; now?: Date;
  },
): Promise<MessageRecord> {
  const id = randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  // Messages are append-only: sequence = current max + 1. Callers that need atomicity run in a tx.
  const seqRow = await db.query<{ max_seq: number | string | null }>('SELECT MAX(seq) AS max_seq FROM conversation_message WHERE conversation_id = ?', [input.conversationId]);
  const seq = toNumber(seqRow.rows[0]?.max_seq ?? 0) + 1;
  await db.query(
    'INSERT INTO conversation_message (id, conversation_id, turn_id, seq, role, content, content_json, stop_reason, tokens_input, tokens_output, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, input.conversationId, input.turnId ?? null, seq, input.role, input.content, JSON.stringify(input.contentJson ?? {}), input.stopReason ?? null, input.tokensInput ?? null, input.tokensOutput ?? null, nowIso],
  );
  const row = await db.query<MessageRow>('SELECT * FROM conversation_message WHERE id = ?', [id]);
  return mapMessage(row.rows[0]!);
}

export async function listMessages(
  db: DbExecutor,
  conversationId: string,
  limit = 100,
  options: { includeSuperseded?: boolean; window?: 'first' | 'latest' } = {},
): Promise<MessageRecord[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 500');
  const activeFilter = options.includeSuperseded
    ? ''
    : ' AND (turn_id IS NULL OR turn_id IN (SELECT id FROM conversation_turn WHERE conversation_id = ? AND superseded_at IS NULL))';
  // window='latest' (used by the chat UI) returns the newest `limit` messages, still ordered oldest->newest
  // so rendering the array directly lands the newest message at the bottom instead of dropping recent history.
  if (options.window === 'latest') {
    const innerParams = options.includeSuperseded ? [conversationId, limit] : [conversationId, conversationId, limit];
    const inner = 'SELECT * FROM conversation_message WHERE conversation_id = ?' + activeFilter + ' ORDER BY seq DESC LIMIT ?';
    const rows = await db.query<MessageRow>('SELECT * FROM (' + inner + ') AS recent_messages ORDER BY seq ASC', innerParams);
    return rows.rows.map(mapMessage);
  }
  const params: unknown[] = options.includeSuperseded ? [conversationId, limit] : [conversationId, conversationId, limit];
  const rows = await db.query<MessageRow>('SELECT * FROM conversation_message WHERE conversation_id = ?' + activeFilter + ' ORDER BY seq ASC LIMIT ?', params);
  return rows.rows.map(mapMessage);
}

/**
 * Returns up to `limit` of the newest messages in sequence order (oldest first). Used to bound the
 * planner's history window so long conversations never send stale leading messages instead of
 * the current context.
 */
export async function listRecentMessages(db: DbExecutor, conversationId: string, limit = 100): Promise<MessageRecord[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 500');
  const rows = await db.query<MessageRow>('SELECT * FROM conversation_message WHERE conversation_id = ? AND (turn_id IS NULL OR turn_id IN (SELECT id FROM conversation_turn WHERE conversation_id = ? AND superseded_at IS NULL)) ORDER BY seq DESC LIMIT ?', [conversationId, conversationId, limit]);
  return rows.rows.reverse().map(mapMessage);
}

// ---------- event log (cursor based) ----------

/**
 * Appends one event to a conversation with the next sequence. The conversation row's
 * next_event_seq is the allocation point: UPDATE ... SET next_event_seq = next_event_seq + 1
 * RETURNING next_event_seq keeps ordering monotonic even under concurrent writers.
 */
export async function appendEvent(
  db: Database | DbExecutor,
  input: { conversationId: string; turnId?: string | null; type: ConversationEventType; payload?: Record<string, unknown>; now?: Date },
): Promise<EventRecord> {
  const run = async (tx: DbExecutor): Promise<EventRecord> => {
    const allocated = await tx.query<{ next_event_seq: number | string }>(
      'UPDATE conversation SET next_event_seq = next_event_seq + 1 WHERE id = ? RETURNING next_event_seq',
      [input.conversationId],
    );
    if (!allocated.rows[0]) throw new DomainError('NOT_FOUND', 'conversation not found', { conversationId: input.conversationId });
    const seq = toNumber(allocated.rows[0].next_event_seq);
    const id = 'evt_' + randomUUID();
    const nowIso = (input.now ?? new Date()).toISOString();
    await tx.query(
      'INSERT INTO conversation_event (id, conversation_id, turn_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, input.conversationId, input.turnId ?? null, seq, input.type, JSON.stringify(input.payload ?? {}), nowIso],
    );
    const row = await tx.query<EventRow>('SELECT * FROM conversation_event WHERE id = ?', [id]);
    return mapEvent(row.rows[0]!);
  };
  if ('transaction' in db && typeof (db as Database).transaction === 'function') {
    return (db as Database).transaction(run);
  }
  return run(db as DbExecutor);
}

/** Reads events after the given cursor (exclusive) in sequence order. */
export async function readEvents(
  db: DbExecutor,
  conversationId: string,
  input: { after?: string; afterSeq?: number; limit?: number; turnId?: string | null } = {},
): Promise<{ events: EventRecord[]; nextCursor: string | null; latestSeq: number; hasMore: boolean }> {
  const limit = input.limit ?? 200;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 500');
  let afterSeq = input.afterSeq ?? 0;
  if (input.after) {
    // Cursor is the event id (or its numeric seq for convenience). Unknown cursors start at 0.
    const cursorRow = await db.query<{ seq: number | string }>('SELECT seq FROM conversation_event WHERE conversation_id = ? AND id = ?', [conversationId, input.after]);
    if (cursorRow.rows[0]) afterSeq = Math.max(afterSeq, toNumber(cursorRow.rows[0].seq));
  }
  const clauses = ['conversation_id = ?', 'seq > ?'];
  const params: unknown[] = [conversationId, afterSeq];
  if (input.turnId) {
    clauses.push('turn_id = ?');
    params.push(input.turnId);
  }
  const rows = await db.query<EventRow>(
    'SELECT * FROM conversation_event WHERE ' + clauses.join(' AND ') + ' ORDER BY seq ASC LIMIT ?',
    [...params, limit + 1],
  );
  const hasMore = rows.rows.length > limit;
  const events = rows.rows.slice(0, limit).map(mapEvent);
  const latest = await db.query<{ max_seq: number | string | null }>('SELECT MAX(seq) AS max_seq FROM conversation_event WHERE conversation_id = ?', [conversationId]);
  return {
    events,
    nextCursor: events.length > 0 ? events[events.length - 1]!.id : (input.after ?? null),
    latestSeq: toNumber(latest.rows[0]?.max_seq ?? 0),
    hasMore,
  };
}

// ---------- plans ----------

export async function createPlan(
  db: Database,
  input: {
    conversationId: string;
    turnId?: string | null;
    scope: Record<string, unknown>;
    content: Record<string, unknown>;
    createdBy: string;
    now?: Date;
  },
): Promise<PlanRecord> {
  return db.transaction(async (tx) => {
    const conv = await loadConversationRow(tx, input.conversationId);
    const maxVersion = await tx.query<{ max_version: number | string | null }>('SELECT MAX(version) AS max_version FROM conversation_plan WHERE conversation_id = ?', [input.conversationId]);
    const version = toNumber(maxVersion.rows[0]?.max_version ?? 0) + 1;
    const id = randomUUID();
    const digest = digestPlan(input.scope, input.content);
    const nowIso = (input.now ?? new Date()).toISOString();
    // Older draft plans become superseded; the plan content itself stays immutable.
    await tx.query("UPDATE conversation_plan SET status = 'superseded' WHERE conversation_id = ? AND status = 'draft'", [input.conversationId]);
    await tx.query(
      'INSERT INTO conversation_plan (id, conversation_id, project_id, turn_id, version, status, scope, content, digest, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.conversationId, conv.project_id, input.turnId ?? null, version, 'draft', JSON.stringify(input.scope), JSON.stringify(input.content), digest, input.createdBy, nowIso],
    );
    await tx.query('UPDATE conversation SET last_plan_id = ?, updated_at = ? WHERE id = ?', [id, nowIso, input.conversationId]);
    const row = await tx.query<PlanRow>('SELECT * FROM conversation_plan WHERE id = ?', [id]);
    return mapPlan(row.rows[0]!);
  });
}

export async function listPlans(db: DbExecutor, conversationId: string): Promise<PlanRecord[]> {
  const rows = await db.query<PlanRow>('SELECT * FROM conversation_plan WHERE conversation_id = ? ORDER BY version ASC', [conversationId]);
  return rows.rows.map(mapPlan);
}

export async function getPlan(db: DbExecutor, planId: string): Promise<PlanRecord> {
  const found = await db.query<PlanRow>('SELECT * FROM conversation_plan WHERE id = ?', [planId]);
  if (!found.rows[0]) throw new DomainError('NOT_FOUND', 'plan not found', { planId });
  return mapPlan(found.rows[0]);
}

export async function acceptPlan(db: Database, actor: Actor, planId: string, now: Date = new Date()): Promise<PlanRecord> {
  const existing = await getPlan(db, planId);
  await requireProjectPermission(db, actor, existing.projectId, 'content_write');
  if (existing.status === 'accepted') return existing;
  if (existing.status === 'superseded') {
    throw new DomainError('CONFLICT', 'plan was superseded by a newer version', { code: 'PLAN_SUPERSEDED', planId, version: existing.version });
  }
  await db.query("UPDATE conversation_plan SET status = 'accepted' WHERE id = ? AND status = 'draft'", [planId]);
  return getPlan(db, planId);
}

// ---------- read-only tool audit ----------

export async function recordToolAudit(
  db: DbExecutor,
  input: {
    conversationId?: string | null; turnId?: string | null; projectId?: string | null; actorUserId?: string | null;
    toolName: string; objectId?: string | null; objectVersion?: string | null; routeId?: string | null;
    resultCode: string; durationMs?: number | null; detail?: Record<string, unknown>; now?: Date;
  },
): Promise<ToolAuditRecord> {
  const id = randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.query(
    'INSERT INTO agent_tool_audit (id, conversation_id, turn_id, project_id, actor_user_id, tool_name, object_id, object_version, route_id, result_code, duration_ms, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      id, input.conversationId ?? null, input.turnId ?? null, input.projectId ?? null, input.actorUserId ?? null,
      input.toolName, input.objectId ?? null, input.objectVersion ?? null, input.routeId ?? null,
      input.resultCode, input.durationMs ?? null, JSON.stringify(input.detail ?? {}), nowIso,
    ],
  );
  const row = await db.query<ToolAuditRow>('SELECT * FROM agent_tool_audit WHERE id = ?', [id]);
  return mapToolAudit(row.rows[0]!);
}

export async function listToolAudit(
  db: DbExecutor,
  filter: { conversationId?: string; projectId?: string; limit?: number },
): Promise<ToolAuditRecord[]> {
  const limit = filter.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 500');
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.conversationId) { clauses.push('conversation_id = ?'); params.push(filter.conversationId); }
  if (filter.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<ToolAuditRow>('SELECT * FROM agent_tool_audit' + where + ' ORDER BY created_at ASC, id ASC LIMIT ?', [...params, limit]);
  return rows.rows.map(mapToolAudit);
}

// ---------- context & planning preflight ----------

export interface ProjectContextSnapshot {
  projectId: string;
  projectName: string;
  template: string;
  aspect: string;
  status: string;
  projectBrief?: unknown;
  egressPolicy: string;
  policyVersion: number;
  budget: { budgetLimit: number; committed: number; held: number; spent: number; disputed: number; available: number; currency: string };
  shots: Array<{ id: string; shotNo: number; title: string; status: string; shotSize: string | null; cameraMove: string | null; durationFrames: number }>;
  assets: Array<{ id: string; kind: string; name: string }>;
  characters: Array<{ id: string; kind: string; name: string }>;
  scriptExcerpt: Array<{ revisionId: string; paragraphId: string; index: number; text: string }>;
  /**
   * Skill metadata only (task P2-11): package id, title, kind, scope, declared slots and the
   * effective version. Instructions, steps and manifest bodies are never placed in the context, so
   * a disabled or hostile package body cannot reach the model.
   */
  skills: Array<{
    packageId: string; title: string; kind: string; scope: string;
    provides: string[]; requires: string[]; effectiveVersion: string;
  }>;
  contextVersion: number;
  truncated: boolean;
}

/** Reads a json array column of strings on both drivers. */
function parseStringList(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

export function estimateTokens(text: string): number {
  // Deterministic local estimate for preflight display; actual usage comes from the provider.
  return Math.ceil(text.length / 4);
}

/**
 * Reads only the project context the actor may see (already authorized by requireProjectPermission
 * before calling), bounded to the planning context budget. Never returns raw media bytes or signed
 * URLs; only counts and short identifiers/excerpts.
 */
export async function buildProjectContextSnapshot(
  db: DbExecutor,
  input: { projectId: string; episodeId?: string | null; maxChars?: number; shotIds?: string[]; contextVersion?: number },
): Promise<ProjectContextSnapshot> {
  const maxChars = input.maxChars ?? DEFAULT_PLANNING_LIMITS.maxContextChars;
  const project = await db.query<{
    id: string; name: string; template: string; aspect: string; status: string; budget_limit: number | string;
  }>('SELECT id, name, template, aspect, status, budget_limit FROM project WHERE id = ?', [input.projectId]);
  const p = project.rows[0];
  if (!p) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
  const policy = await getProjectPolicy(db, input.projectId);
  const summary = await db.query<{ entry_type: string; total: number | string | null }>(
    'SELECT entry_type, SUM(amount) AS total FROM ledger_entry WHERE project_id = ? GROUP BY entry_type',
    [input.projectId],
  );
  let committed = 0, held = 0, spent = 0, disputed = 0;
  for (const row of summary.rows) {
    const total = toNumber(row.total ?? 0);
    committed += total;
    if (row.entry_type === 'reserve' || row.entry_type === 'release') held += total;
    else if (row.entry_type === 'settle' || row.entry_type === 'refund') spent += total;
    else if (row.entry_type === 'dispute') disputed += total;
  }
  const currencyRow = await db.query<{ currency: string }>('SELECT currency FROM ledger_entry WHERE project_id = ? ORDER BY created_at ASC LIMIT 1', [input.projectId]);
  const budgetLimit = toNumber(p.budget_limit);
  // The scope filter runs in SQL, before the row limit, so an authorized shot beyond the first
  // page is still visible. An explicitly empty scope yields no shots, never "all shots".
  const shotClause = input.shotIds === undefined ? '' : (input.shotIds.length === 0 ? ' AND 1 = 0' : ' AND id IN (' + input.shotIds.map(() => '?').join(', ') + ')');
  const shotParams: unknown[] = input.shotIds === undefined ? [] : [...input.shotIds];
  const shots = await db.query<{ id: string; shot_no: number | string; title: string; status: string; shot_size: string | null; camera_move: string | null; duration_frames: number | string }>(
    "SELECT id, shot_no, title, status, shot_size, camera_move, duration_frames FROM shot WHERE project_id = ? AND status <> 'archived'" + shotClause + ' ORDER BY shot_no ASC LIMIT 200',
    [input.projectId, ...shotParams],
  );
  const assets = await db.query<{ id: string; kind: string; name: string }>('SELECT id, kind, name FROM asset WHERE project_id = ? ORDER BY created_at ASC LIMIT 200', [input.projectId]);
  const scriptSql = input.episodeId
    ? 'SELECT p.revision_id, p.paragraph_id, p.ordinal, p.text FROM script_paragraph p JOIN script_revision r ON r.id = p.revision_id WHERE r.project_id = ? AND r.episode_id = ? ORDER BY r.revision_no DESC, p.ordinal ASC LIMIT 40'
    : 'SELECT p.revision_id, p.paragraph_id, p.ordinal, p.text FROM script_paragraph p JOIN script_revision r ON r.id = p.revision_id WHERE r.project_id = ? ORDER BY r.revision_no DESC, p.ordinal ASC LIMIT 40';
  const script = await db.query<{ revision_id: string; paragraph_id: string; ordinal: number | string; text: string }>(
    scriptSql,
    input.episodeId ? [input.projectId, input.episodeId] : [input.projectId],
  );
  // Skill metadata for the context: bounded, metadata-only, and only packages this project can
  // actually use. A package whose body is disabled never appears here at all.
  // Same visibility rules as listProjectSkills: a built-in package is usable as published, a team
  // package only through an active grant (or a pin to that exact release). A package nobody granted
  // this project must not appear in the context, or the model would plan work it cannot price.
  const usableSkills = await db.query<{ id: string; package_id: string; title: string; kind: string; scope: string; provides: unknown; requires: unknown; version: string; origin: string; granted: number | string | null; pinned: number | string | null }>(
    "SELECT r.id, r.package_id, r.title, r.kind, r.scope, r.provides, r.requires, r.version, r.origin, " +
      "(SELECT COUNT(*) FROM skill_grant g WHERE g.release_id = r.id AND g.project_id = ? AND g.status = 'active') AS granted, " +
      "(SELECT COUNT(*) FROM skill_pin sp WHERE sp.project_id = ? AND sp.package_id = r.package_id AND sp.release_id = r.id) AS pinned " +
      "FROM skill_release r WHERE r.status = 'published' ORDER BY r.package_id ASC, r.version DESC, r.id ASC",
    [input.projectId, input.projectId],
  );
  const skillByPackage = new Map<string, ProjectContextSnapshot['skills'][number]>();
  const pinnedPackages = new Set<string>();
  for (const row of usableSkills.rows) {
    const visible = row.origin === 'builtin' || toNumber(row.granted ?? 0) > 0 || toNumber(row.pinned ?? 0) > 0;
    if (!visible) continue;
    // A pin wins over the newest usable release, exactly as the effective-release resolver does.
    const isPinned = toNumber(row.pinned ?? 0) > 0;
    if (skillByPackage.has(row.package_id) && (!isPinned || pinnedPackages.has(row.package_id))) continue;
    if (isPinned) pinnedPackages.add(row.package_id);
    skillByPackage.set(row.package_id, {
      packageId: row.package_id,
      title: row.title,
      kind: row.kind,
      scope: row.scope,
      provides: parseStringList(row.provides),
      requires: parseStringList(row.requires),
      effectiveVersion: row.version,
    });
  }
  const skills = [...skillByPackage.values()].slice(0, 24);

  let used = 0;
  let truncated = false;
  const scriptExcerpt: ProjectContextSnapshot['scriptExcerpt'] = [];
  for (const row of script.rows) {
    const remaining = maxChars - used;
    if (remaining <= 0) { truncated = true; break; }
    const text = row.text.length > remaining ? row.text.slice(0, remaining) : row.text;
    if (text.length < row.text.length) truncated = true;
    scriptExcerpt.push({ revisionId: row.revision_id, paragraphId: row.paragraph_id, index: toNumber(row.ordinal), text });
    used += text.length;
  }
  const { getProjectCreativeBrief } = await import('./project-brief.js');
  const briefResult = await getProjectCreativeBrief(db, input.projectId).catch(() => null);
  return {
    projectId: p.id,
    projectName: p.name,
    template: p.template,
    aspect: briefResult?.brief.aspect || p.aspect,
    status: p.status,
    ...(briefResult ? { projectBrief: { ...briefResult.brief, explicit: briefResult.explicit } } : {}),
    egressPolicy: policy.egressPolicy,
    policyVersion: policy.policyVersion,
    budget: { budgetLimit, committed, held, spent, disputed, available: budgetLimit - committed, currency: currencyRow.rows[0]?.currency ?? 'CNY' },
    shots: shots.rows.map((s) => ({
      id: s.id, shotNo: toNumber(s.shot_no), title: s.title, status: s.status,
      shotSize: s.shot_size, cameraMove: s.camera_move, durationFrames: toNumber(s.duration_frames),
    })),
    assets: assets.rows.map((a) => ({ id: a.id, kind: a.kind, name: a.name })),
    characters: assets.rows.filter((a) => a.kind === 'character').map((a) => ({ id: a.id, kind: a.kind, name: a.name })),
    scriptExcerpt,
    skills,
    contextVersion: input.contextVersion ?? 1,
    truncated,
  };
}

// ---------- instance planning configuration (P2-01) ----------

export interface PlanningConfigRecord {
  channelId: string | null;
  modelId: string | null;
  modelVersion: string | null;
  region: string | null;
  operation: string;
  autoApprovePaid?: boolean;
  limits: PlanningLimits;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface PlanningConfigAuditRecord {
  id: string;
  actorUserId: string | null;
  action: 'created' | 'updated';
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  createdAt: string;
}

interface PlanningConfigRow {
  id: string; channel_id: string | null; model_id: string | null; model_version: string | null;
  region: string | null; operation: string;
  conversation_cost_limit_minor: number | string; turn_cost_limit_minor: number | string;
  max_context_chars: number | string; max_tool_calls_per_turn: number | string;
  max_output_tokens: number | string; turn_timeout_ms: number | string;
  context_window?: number | string | null; auto_compact_threshold?: number | string | null; auto_compact_enabled?: number | string | null;
  auto_approve_paid?: number | string | null;
  updated_by: string | null; updated_at: string | Date;
}

function mapPlanningConfig(row: PlanningConfigRow | undefined): PlanningConfigRecord {
  if (!row) {
    return {
      channelId: null, modelId: null, modelVersion: null, region: null, operation: AGENT_OPERATION,
      autoApprovePaid: false,
      limits: { ...DEFAULT_PLANNING_LIMITS }, updatedBy: null, updatedAt: null,
    };
  }
  return {
    channelId: row.channel_id,
    modelId: row.model_id,
    modelVersion: row.model_version,
    region: row.region,
    operation: row.operation,
    autoApprovePaid: row.auto_approve_paid !== undefined && row.auto_approve_paid !== null && toNumber(row.auto_approve_paid) === 1,
    limits: {
      conversationCostLimitMinor: toNumber(row.conversation_cost_limit_minor),
      turnCostLimitMinor: toNumber(row.turn_cost_limit_minor),
      maxContextChars: toNumber(row.max_context_chars),
      maxToolCallsPerTurn: toNumber(row.max_tool_calls_per_turn),
      maxOutputTokens: toNumber(row.max_output_tokens),
      turnTimeoutMs: toNumber(row.turn_timeout_ms),
      contextWindow: row.context_window !== undefined && row.context_window !== null ? Math.max(0, toNumber(row.context_window)) : DEFAULT_PLANNING_LIMITS.contextWindow,
      autoCompactThreshold: row.auto_compact_threshold !== undefined && row.auto_compact_threshold !== null ? Math.min(0.95, Math.max(0.1, toNumber(row.auto_compact_threshold) / 100)) : DEFAULT_PLANNING_LIMITS.autoCompactThreshold,
      autoCompactEnabled: row.auto_compact_enabled === undefined || row.auto_compact_enabled === null ? DEFAULT_PLANNING_LIMITS.autoCompactEnabled : toNumber(row.auto_compact_enabled) === 1,
    },
    updatedBy: row.updated_by,
    updatedAt: iso(row.updated_at),
  };
}

export async function getPlanningConfig(db: DbExecutor): Promise<PlanningConfigRecord> {
  const rows = await db.query<PlanningConfigRow>("SELECT * FROM agent_planning_config WHERE id = 'default'");
  return mapPlanningConfig(rows.rows[0]);
}

function requireNonNegativeInt(value: unknown, field: string, options: { min?: number } = {}): number {
  const min = options.min ?? 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be an integer >= ' + min);
  }
  return value;
}

/**
 * Updates the single instance planning configuration row and appends an immutable audit row.
 * Paid planning stays disabled while either cost allowance is 0 (schema default).
 */
export async function updatePlanningConfig(
  db: Database,
  actor: Actor,
  input: {
    channelId?: string | null;
    modelId?: string | null;
    modelVersion?: string | null;
    region?: string | null;
    operation?: string;
    conversationCostLimitMinor?: number;
    turnCostLimitMinor?: number;
    maxContextChars?: number;
    maxToolCallsPerTurn?: number;
    maxOutputTokens?: number;
    turnTimeoutMs?: number;
    contextWindow?: number;
    autoCompactThreshold?: number;
    autoCompactEnabled?: boolean;
    autoApprovePaid?: boolean;
    note?: string;
  },
  now: Date = new Date(),
): Promise<{ config: PlanningConfigRecord; changed: boolean; audit: PlanningConfigAuditRecord | null }> {
  if (actor.instanceRole !== 'admin') throw new DomainError('FORBIDDEN', 'instance administrator required');
  if (input.autoApprovePaid !== undefined && typeof input.autoApprovePaid !== 'boolean') {
    throw new DomainError('VALIDATION_FAILED', 'autoApprovePaid must be a boolean');
  }
  if (input.autoCompactEnabled !== undefined && typeof input.autoCompactEnabled !== 'boolean') {
    throw new DomainError('VALIDATION_FAILED', 'autoCompactEnabled must be a boolean');
  }
  if (input.autoCompactThreshold !== undefined && (typeof input.autoCompactThreshold !== 'number' || !Number.isFinite(input.autoCompactThreshold) || input.autoCompactThreshold < 0.1 || input.autoCompactThreshold > 0.95)) {
    throw new DomainError('VALIDATION_FAILED', 'autoCompactThreshold must be a number between 0.1 and 0.95');
  }
  const current = await getPlanningConfig(db);
  const clean = (value: string | null | undefined, field: string, max: number): string | null | undefined => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string');
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (trimmed.length > max) throw new DomainError('VALIDATION_FAILED', field + ' is too long');
    return trimmed;
  };
  const channelId = clean(input.channelId, 'channelId', 200);
  const modelId = clean(input.modelId, 'modelId', 200);
  const modelVersion = clean(input.modelVersion, 'modelVersion', 100);
  const region = clean(input.region, 'region', 64);
  const operationRaw = clean(input.operation, 'operation', 100);
  const operation = operationRaw === undefined ? current.operation : (operationRaw ?? AGENT_OPERATION);
  const next: PlanningConfigRecord = {
    channelId: channelId === undefined ? current.channelId : channelId,
    modelId: modelId === undefined ? current.modelId : modelId,
    modelVersion: modelVersion === undefined ? current.modelVersion : modelVersion,
    region: region === undefined ? current.region : region,
    operation,
    autoApprovePaid: input.autoApprovePaid === undefined ? (current.autoApprovePaid ?? false) : input.autoApprovePaid,
    limits: {
      conversationCostLimitMinor: input.conversationCostLimitMinor === undefined ? current.limits.conversationCostLimitMinor : requireNonNegativeInt(input.conversationCostLimitMinor, 'conversationCostLimitMinor'),
      turnCostLimitMinor: input.turnCostLimitMinor === undefined ? current.limits.turnCostLimitMinor : requireNonNegativeInt(input.turnCostLimitMinor, 'turnCostLimitMinor'),
      maxContextChars: input.maxContextChars === undefined ? current.limits.maxContextChars : requireNonNegativeInt(input.maxContextChars, 'maxContextChars', { min: 256 }),
      maxToolCallsPerTurn: input.maxToolCallsPerTurn === undefined ? current.limits.maxToolCallsPerTurn : requireNonNegativeInt(input.maxToolCallsPerTurn, 'maxToolCallsPerTurn'),
      maxOutputTokens: input.maxOutputTokens === undefined ? current.limits.maxOutputTokens : requireNonNegativeInt(input.maxOutputTokens, 'maxOutputTokens', { min: 1 }),
      turnTimeoutMs: input.turnTimeoutMs === undefined ? current.limits.turnTimeoutMs : requireNonNegativeInt(input.turnTimeoutMs, 'turnTimeoutMs', { min: 100 }),
      contextWindow: input.contextWindow === undefined ? (current.limits.contextWindow ?? DEFAULT_PLANNING_LIMITS.contextWindow) : requireNonNegativeInt(input.contextWindow, 'contextWindow', { min: 0 }),
      autoCompactThreshold: input.autoCompactThreshold === undefined ? (current.limits.autoCompactThreshold ?? DEFAULT_PLANNING_LIMITS.autoCompactThreshold) : input.autoCompactThreshold,
      autoCompactEnabled: input.autoCompactEnabled === undefined ? (current.limits.autoCompactEnabled ?? DEFAULT_PLANNING_LIMITS.autoCompactEnabled) : input.autoCompactEnabled,
    },
    updatedBy: actor.userId,
    updatedAt: now.toISOString(),
  };
  const comparable = (value: PlanningConfigRecord) => JSON.stringify({ ...value, updatedAt: null, updatedBy: null });
  if (comparable(current) === comparable(next)) return { config: current, changed: false, audit: null };
  if (next.channelId !== null) {
    const channel = await db.query<{ id: string }>('SELECT id FROM provider_channel WHERE id = ?', [next.channelId]);
    if (channel.rows.length === 0) throw new DomainError('NOT_FOUND', 'channel not found', { channelId: next.channelId });
  }
  const before = { ...current };
  const action: 'created' | 'updated' = current.updatedAt === null ? 'created' : 'updated';
  return db.transaction(async (tx) => {
    const nowIso = now.toISOString();
    await tx.query(
      'INSERT INTO agent_planning_config (id, channel_id, model_id, model_version, region, operation, conversation_cost_limit_minor, turn_cost_limit_minor, max_context_chars, max_tool_calls_per_turn, max_output_tokens, turn_timeout_ms, updated_by, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT (id) DO UPDATE SET channel_id = ?, model_id = ?, model_version = ?, region = ?, operation = ?, conversation_cost_limit_minor = ?, turn_cost_limit_minor = ?, max_context_chars = ?, max_tool_calls_per_turn = ?, max_output_tokens = ?, turn_timeout_ms = ?, updated_by = ?, updated_at = ?',
      [
        'default', next.channelId, next.modelId, next.modelVersion, next.region, next.operation,
        next.limits.conversationCostLimitMinor, next.limits.turnCostLimitMinor, next.limits.maxContextChars,
        next.limits.maxToolCallsPerTurn, next.limits.maxOutputTokens, next.limits.turnTimeoutMs, actor.userId, nowIso,
        next.channelId, next.modelId, next.modelVersion, next.region, next.operation,
        next.limits.conversationCostLimitMinor, next.limits.turnCostLimitMinor, next.limits.maxContextChars,
        next.limits.maxToolCallsPerTurn, next.limits.maxOutputTokens, next.limits.turnTimeoutMs, actor.userId, nowIso,
      ],
    );
    await tx.query('UPDATE agent_planning_config SET auto_approve_paid = ?, context_window = ?, auto_compact_threshold = ?, auto_compact_enabled = ? WHERE id = ?', [next.autoApprovePaid ? 1 : 0, next.limits.contextWindow, Math.round(next.limits.autoCompactThreshold * 100), next.limits.autoCompactEnabled ? 1 : 0, 'default']);
    const auditId = randomUUID();
    // Two updates can land in the same millisecond (SQLite stores millisecond text); keep the
    // audit trail strictly ordered by moving created_at past the previous row when needed.
    const latestRow = await tx.query<{ latest: string | Date | null }>('SELECT MAX(created_at) AS latest FROM agent_planning_config_audit');
    const latest = latestRow.rows[0]?.latest ?? null;
    const latestIso = latest === null ? null : iso(latest);
    const auditCreatedAt = latestIso !== null && latestIso >= nowIso
      ? new Date(Date.parse(latestIso) + 1).toISOString()
      : nowIso;
    await tx.query(
      'INSERT INTO agent_planning_config_audit (id, actor_user_id, action, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [auditId, actor.userId, action, JSON.stringify(before), JSON.stringify({ ...next, ...(input.note === undefined ? {} : { note: input.note }) }), auditCreatedAt],
    );
    const stored = await tx.query<PlanningConfigRow>("SELECT * FROM agent_planning_config WHERE id = 'default'");
    const auditRow = await tx.query<{ id: string; actor_user_id: string | null; action: string; before: unknown; after: unknown; created_at: string | Date }>('SELECT * FROM agent_planning_config_audit WHERE id = ?', [auditId]);
    const a = auditRow.rows[0]!;
    return {
      config: mapPlanningConfig(stored.rows[0]),
      changed: true,
      audit: { id: a.id, actorUserId: a.actor_user_id, action: a.action as 'created' | 'updated', before: parseJsonObject(a.before), after: parseJsonObject(a.after), createdAt: iso(a.created_at) },
    };
  });
}

export async function listPlanningConfigAudit(db: DbExecutor, limit = 50): Promise<PlanningConfigAuditRecord[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  const rows = await db.query<{ id: string; actor_user_id: string | null; action: string; before: unknown; after: unknown; created_at: string | Date }>(
    'SELECT * FROM agent_planning_config_audit ORDER BY created_at ASC, id ASC LIMIT ?', [limit],
  );
  return rows.rows.map((a) => ({ id: a.id, actorUserId: a.actor_user_id, action: a.action as 'created' | 'updated', before: parseJsonObject(a.before), after: parseJsonObject(a.after), createdAt: iso(a.created_at) }));
}

/** Resolves the project's planning subscription from the persisted instance configuration. */
export async function resolveConfiguredPlanningSubscription(db: DbExecutor, projectId: string): Promise<PlanningSubscription> {
  const config = await getPlanningConfig(db);
  return resolvePlanningSubscription(db, {
    projectId,
    channelId: config.channelId,
    modelId: config.modelId,
    modelVersion: config.modelVersion,
    region: config.region,
    operation: config.operation,
    limits: config.limits,
  });
}

