import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import {
  acceptPlan,
  appendEvent,
  archiveConversation,
  createConversation,
  createTurn,
  failTurn,
  getConversation,
  getPlan,
  getPlanningConfig,
  getTurn,
  listConversations,
  listMessages,
  listPlans,
  listPlanningConfigAudit,
  listToolAudit,
  listTurns,
  supersedeAndCreateTurn,
  markTurnCancelled,
  planningBudgetAllows,
  readEvents,
  requireConversationAccess,
  resolveConfiguredPlanningSubscription,
  resolvePlanningRouteCredential,
  updatePlanningConfig,
  type PlanningLimits,
} from '../domain/conversations.js';
import { runPlanningTurn } from '../domain/agent.js';
import { listAgentModelCandidates, selectAgentModel } from '../domain/agent-model-setup.js';
import { compactConversationNow } from '../domain/context-compaction.js';
import { resolveModelMetadata } from '../domain/model-metadata.js';
import { STUDIO_TOOL_CATALOG, TOOL_NAME_LABELS, decideActionRequest, listActionRequests, readSkillDocuments } from '../domain/agent-actions.js';
import { readGenerationStatus } from '../domain/agent-harness.js';
import { forceCancelJobLocal, getJobRecord, nudgeJobsDueNow, notifyWorkerWake } from '../domain/jobs.js';
import { getImageGeneration, listImageGenerations, repairImageCandidates } from '../domain/image-generation.js';
import { createVideoAdapter } from '../adapters/video.js';
import { requireProjectPermission } from '../domain/projects.js';
import { assertAttachmentsInProject, normalizeAttachmentsInput, type ChatAttachmentInput } from '../domain/chat-attachments.js';
import { saveConversationWorkspaceFocus } from '../domain/project-memory.js';
import {
  auditDetailFor,
  getAgentSafety,
  pruneAgentTelemetry,
  readAgentToolMetrics,
  recordAgentMetric,
  updateAgentSafety,
  AGENT_SAFETY_VERSION,
  type AuditDetailMode,
} from '../domain/agent-safety.js';
import { setConversationShotScope } from '../domain/shot-scope.js';
import {
  DRAFT_OUTCOMES,
  PLAN_SCHEMA_VERSION,
  checkLockedFacts,
  checkLockedSpans,
  salvageJson,
  validateDraft,
  type DraftKind,
  type DraftOutcome,
  type LockedSpanKind,
} from '../domain/plan-schema.js';
import {
  createLockedFact,
  createLockedSpan,
  listDraftAttempts,
  listLockedFacts,
  listLockedSpans,
  listLockedFactsInternal,
  listLockedSpansInternal,
  locksAsInput,
  recordDraftAttempt,
} from '../domain/plan-drafts.js';

/**
 * P2-01 conversation routes.
 *
 * Project members (read):
 *   GET  /v1/projects/{projectId}/conversations, GET /v1/conversations/{conversationId},
 *   GET  /v1/conversations/{conversationId}/messages, /events, /plans, /tool-audit, /planning,
 *   GET  /v1/conversations/{conversationId}/turns/{turnId}.
 * Project members (content_write, i.e. owner/editor):
 *   POST /v1/projects/{projectId}/conversations, POST /v1/conversations/{conversationId}/archive,
 *   POST /v1/conversations/{conversationId}/messages (idempotent by clientMessageId),
 *   POST /v1/conversations/{conversationId}/turns/{turnId}/cancel,
 *   POST /v1/conversations/{conversationId}/plans/{planId}/accept.
 * Instance administrators:
 *   GET/PUT /v1/admin/agent/planning-config, GET /v1/admin/agent/planning-config/audit.
 */

/** Abort handles for turns currently running in this process, keyed by turn id. */
const activeTurnAborts = new Map<string, () => void>();
/**
 * Turns cancelled before their abort handle was registered. The adapter checks this set when it
 * registers, so a cancel that races the background start still stops the provider stream instead
 * of leaving the turn running until its timeout.
 */
const cancelledTurns = new Set<string>();

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' is required');
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', field + ' must be an array of strings');
  const out = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (out.length !== value.length) throw new DomainError('VALIDATION_FAILED', field + ' must contain non-empty strings only');
  return out;
}

function optionalInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new DomainError('VALIDATION_FAILED', field + ' must be an integer');
  return parsed;
}

function parseConfigBody(body: Record<string, unknown>): {
  input: Parameters<typeof updatePlanningConfig>[2];
} {
  const input: Parameters<typeof updatePlanningConfig>[2] = {};
  const stringFields = ['channelId', 'modelId', 'modelVersion', 'region', 'operation', 'note'] as const;
  for (const field of stringFields) {
    if (body[field] === undefined) continue;
    const value = body[field];
    if (value !== null && typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string or null');
    (input as Record<string, unknown>)[field] = value;
  }
  const intFields: Array<keyof PlanningLimits> = ['conversationCostLimitMinor', 'turnCostLimitMinor', 'maxContextChars', 'maxToolCallsPerTurn', 'maxOutputTokens', 'turnTimeoutMs', 'contextWindow'];
  for (const field of intFields) {
    if (body[field] === undefined) continue;
    const value = body[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new DomainError('VALIDATION_FAILED', field + ' must be an integer');
    (input as Record<string, unknown>)[field] = value;
  }
  if (body.autoApprovePaid !== undefined) {
    if (typeof body.autoApprovePaid !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'autoApprovePaid must be a boolean');
    input.autoApprovePaid = body.autoApprovePaid;
  }
  if (body.autoCompactEnabled !== undefined) {
    if (typeof body.autoCompactEnabled !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'autoCompactEnabled must be a boolean');
    input.autoCompactEnabled = body.autoCompactEnabled;
  }
  if (body.autoCompactThreshold !== undefined) {
    if (typeof body.autoCompactThreshold !== 'number' || !Number.isFinite(body.autoCompactThreshold)) throw new DomainError('VALIDATION_FAILED', 'autoCompactThreshold must be a number between 0.1 and 0.95');
    input.autoCompactThreshold = body.autoCompactThreshold;
  }
  return { input };
}

export interface ConversationRouteOptions {
  /** Test hook: replaces the Pi provider stream for planning turns. */
  planningStreamFn?: import('@earendil-works/pi-agent-core').StreamFn;
  /** Test hook: replaces the Pi provider stream for continuity QC vision calls. */
  visionStreamFn?: (model: unknown, context: unknown, options?: unknown) => unknown;
  mediaStore?: import('../media/store.js').MediaStore;
}

export async function startConversationTurnInBackground(
  database: Database,
  box: SecretBox,
  options: ConversationRouteOptions,
  turn: import('../domain/conversations.js').TurnRecord,
  conv: import('../domain/conversations.js').ConversationRecord,
  actor: import('../domain/identity.js').Actor,
  conversationId: string,
): Promise<{ responseTurn: import('../domain/conversations.js').TurnRecord; conversation: import('../domain/conversations.js').ConversationRecord }> {
    const failBlocked = async (reason: string, message: string): Promise<never> => {
      const failed = await failTurn(database, turn.id, { errorCode: reason, errorMessage: message });
      await appendEvent(database, { conversationId, turnId: turn.id, type: 'planning_blocked', payload: { turnId: turn.id, reason, message } });
      throw new DomainError('CONFLICT', message, { code: reason, turnId: failed.id, conversationId });
    };
    const safety = await getAgentSafety(database);
    if (!safety.agentEnabled) {
      return failBlocked('AGENT_DISABLED', 'Agent 当前已被实例管理员关闭');
    }
    const subscription = await resolveConfiguredPlanningSubscription(database, conv.projectId);
    if (!subscription.configured || subscription.disabledReason === 'PLANNING_ROUTE_NOT_CONFIGURED') {
      return failBlocked('PLANNING_ROUTE_NOT_CONFIGURED', '尚未配置对话文本模型，请先选择对话模型');
    }
    if (!subscription.route || !subscription.rate) {
      return failBlocked(subscription.disabledReason ?? 'PLANNING_BUDGET_NOT_CONFIGURED', '对话模型路由未就绪：' + (subscription.disabledReason ?? 'PLANNING_BUDGET_NOT_CONFIGURED'));
    }
    if (!subscription.paidAllowed) {
      return failBlocked(subscription.disabledReason ?? 'PLANNING_BUDGET_NOT_CONFIGURED', '对话模型当前不可用：' + (subscription.disabledReason ?? 'PLANNING_BUDGET_NOT_CONFIGURED'));
    }
    const budget = planningBudgetAllows(conv, subscription.limits);
    if (!budget.allowed) {
      return failBlocked(budget.reason ?? 'PLANNING_CONVERSATION_LIMIT_REACHED', '本对话费用额度已用尽');
    }
    if (subscription.limits.turnCostLimitMinor <= 0) {
      return failBlocked('PLANNING_BUDGET_NOT_CONFIGURED', '未设置单轮对话额度');
    }
    let route;
    try {
      route = await resolvePlanningRouteCredential(database, subscription.route, box, conv.projectId);
    } catch (error) {
      if (error instanceof DomainError) {
        const detailCode = typeof error.details === 'object' && error.details !== null && 'code' in error.details && typeof (error.details as { code?: unknown }).code === 'string'
          ? (error.details as { code: string }).code
          : error.code;
        if (detailCode === 'EGRESS_BLOCKED' || detailCode === 'NO_ACTIVE_KEY' || detailCode === 'PLANNING_RATE_NOT_FOUND') {
          const failed = await failTurn(database, turn.id, { errorCode: detailCode, errorMessage: error.message });
          await appendEvent(database, { conversationId, turnId: turn.id, type: 'planning_blocked', payload: { turnId: turn.id, reason: detailCode, message: error.message } });
          throw new DomainError(error.code, error.message, { ...(typeof error.details === 'object' && error.details !== null ? error.details : {}), code: detailCode, turnId: failed.id, conversationId });
        }
      }
      throw error;
    }
    void (async () => {
      cancelledTurns.delete(turn.id);
      try {
        await runPlanningTurn({
          db: database,
          actor,
          conversation: conv,
          turn,
          subscription,
          route,
          limits: subscription.limits,
          ...(options.planningStreamFn === undefined ? {} : { streamFn: options.planningStreamFn }),
          secretBox: box,
          ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
          ...(options.visionStreamFn === undefined ? {} : { visionStreamFn: options.visionStreamFn }),
          registerAbort: (abort) => {
            activeTurnAborts.set(turn.id, abort);
            if (cancelledTurns.has(turn.id)) abort();
          },
          unregisterAbort: () => {
            activeTurnAborts.delete(turn.id);
            cancelledTurns.delete(turn.id);
          },
        });
      } catch (error) {
        try {
          const latest = await getTurn(database, turn.id);
          if (latest.status === 'queued' || latest.status === 'running') {
            const errMessage = (error instanceof Error ? error.message : 'planning turn failed').slice(0, 500);
            const failed = await failTurn(database, turn.id, {
              errorCode: 'PLANNING_INTERNAL_ERROR',
              errorMessage: errMessage,
            });
            await appendEvent(database, { conversationId, turnId: turn.id, type: 'turn_failed', payload: { turnId: turn.id, errorCode: failed.errorCode ?? 'PLANNING_INTERNAL_ERROR', message: errMessage } });
          }
        } catch {
          // Nothing more can be recorded.
        }
        activeTurnAborts.delete(turn.id);
      }
    })();
  return { responseTurn: { ...turn, status: 'running' as const }, conversation: conv };
}

export function registerConversationRoutes(app: FastifyInstance, database: Database, box: SecretBox, options: ConversationRouteOptions = {}): void {
  const startTurnInBackground = (
    turn: import('../domain/conversations.js').TurnRecord,
    conv: import('../domain/conversations.js').ConversationRecord,
    actor: import('../domain/identity.js').Actor,
    conversationId: string,
  ) => startConversationTurnInBackground(database, box, options, turn, conv, actor, conversationId);

  // ---- project-scoped conversation list/create ----
  app.get('/v1/projects/:projectId/conversations', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return { conversations: await listConversations(database, actor, projectId) };
  });

  app.post('/v1/projects/:projectId/conversations', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = request.body === undefined || request.body === null ? {} : bodyObject(request.body);
    if (body.shotScopeMode !== undefined && body.shotScopeMode !== 'project' && body.shotScopeMode !== 'shots') {
      throw new DomainError('VALIDATION_FAILED', 'shotScopeMode must be project or shots');
    }
    const conversation = await createConversation(database, actor, {
      projectId,
      ...(body.episodeId === undefined ? {} : { episodeId: body.episodeId === null ? null : requireString(body.episodeId, 'episodeId') }),
      ...(body.title === undefined ? {} : { title: requireString(body.title, 'title') }),
      ...(body.shotScopeMode === 'shots' ? { shotScopeMode: 'shots' as const, shotScopeIds: requireStringArray(body.shotScopeIds, 'shotScopeIds') } : {}),
    });
    reply.code(201);
    return conversation;
  });

  // ---- single conversation ----
  app.get('/v1/conversations/:conversationId', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'read');
    return conversation;
  });

  app.post('/v1/conversations/:conversationId/archive', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    return archiveConversation(database, actor, conversationId);
  });

  app.get('/v1/conversations/:conversationId/context', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'read');
    const cfg = await getPlanningConfig(database).catch(() => null);
    const modelId = cfg?.modelId ?? null;
    const resolved = modelId ? await resolveModelMetadata(database, modelId, {
      planningContextWindow: cfg?.limits.contextWindow,
      planningMaxOutputTokens: cfg?.limits.maxOutputTokens,
      planningAutoCompactThreshold: cfg?.limits.autoCompactThreshold,
      planningAutoCompactEnabled: cfg?.limits.autoCompactEnabled,
    }).catch(() => null) : null;
    const rows = await database.query<{ n: number | string }>(
      'SELECT COUNT(*) AS n FROM conversation_message WHERE conversation_id = ? AND (turn_id IS NULL OR turn_id IN (SELECT id FROM conversation_turn WHERE conversation_id = ? AND superseded_at IS NULL))',
      [conversationId, conversationId],
    ).catch(() => ({ rows: [{ n: 0 }] }));
    return {
      contextSummary: (conversation as { contextSummary?: string }).contextSummary ?? '',
      contextSummaryUptoSeq: (conversation as { contextSummaryUptoSeq?: number }).contextSummaryUptoSeq ?? 0,
      contextCompactionCount: (conversation as { contextCompactionCount?: number }).contextCompactionCount ?? 0,
      totalMessages: Number(rows.rows[0]?.n ?? 0),
      autoCompactEnabled: cfg?.limits.autoCompactEnabled ?? true,
      autoCompactThreshold: cfg?.limits.autoCompactThreshold ?? 0.8,
      resolvedModel: resolved,
    };
  });

  app.post('/v1/conversations/:conversationId/compact', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'content_write');
    const body = request.body === undefined || request.body === null ? {} : bodyObject(request.body);
    const keepRecent = typeof body.keepRecentMessages === 'number' ? body.keepRecentMessages : 8;
    if (!Number.isSafeInteger(keepRecent) || keepRecent < 0 || keepRecent > 200) {
      throw new DomainError('VALIDATION_FAILED', 'keepRecentMessages must be an integer between 0 and 200');
    }
    return compactConversationNow(database, conversationId, {
      keepRecentMessages: keepRecent,
      ...(typeof body.focus === 'string' ? { focus: body.focus.slice(0, 500) } : {}),
    });
  });

  // ---- authoritative shot scope (P2-03) ----
  app.get('/v1/conversations/:conversationId/shot-scope', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'read');
    return {
      scope: { mode: conversation.shotScopeMode, shotIds: conversation.shotScopeIds, version: conversation.contextVersion },
    };
  });

  app.put('/v1/conversations/:conversationId/shot-scope', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const body = bodyObject(request.body);
    const mode = requireString(body.mode, 'mode');
    if (mode !== 'project' && mode !== 'shots') throw new DomainError('VALIDATION_FAILED', 'mode must be project or shots');
    const result = await setConversationShotScope(database, actor, {
      conversationId,
      mode,
      ...(mode === 'shots' ? { shotIds: requireStringArray(body.shotIds, 'shotIds') } : {}),
    });
    return { conversation: result.conversation, scope: result.scope, changed: result.changed };
  });

  // ---- planning subscription preflight (display) ----
  app.get('/v1/conversations/:conversationId/planning', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'read');
    const subscription = await resolveConfiguredPlanningSubscription(database, conversation.projectId);
    const budget = planningBudgetAllows(conversation, subscription.limits);
    const safety = await getAgentSafety(database);
    // The client needs to know the Agent is switched off before it offers a composer, otherwise a
    // member composes a request that can only be refused.
    const cfgForSwitch = await getPlanningConfig(database);
    return {
      autoApprovePaid: cfgForSwitch.autoApprovePaid === true,
      subscription,
      conversationBudget: budget,
      conversationPlanningCostMinor: conversation.planningCostMinor,
      agentEnabled: safety.agentEnabled,
      ...(safety.agentEnabled ? {} : { disabledReason: 'AGENT_DISABLED' }),
    };
  });

  // ---- messages (idempotent by clientMessageId) ----
  app.post('/v1/conversations/:conversationId/messages', async (request, reply) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const body = bodyObject(request.body);
    const clientMessageId = requireString(body.clientMessageId, 'clientMessageId');
    const rawText = typeof body.text === 'string' ? body.text : (typeof body.content === 'string' ? body.content : null);
    const attachments: ChatAttachmentInput[] = normalizeAttachmentsInput(body.attachments);
    if (rawText === null && attachments.length === 0) throw new DomainError('VALIDATION_FAILED', 'text is required');
    const text = (rawText ?? '').trim() || (attachments.length > 0 ? '请查看我附带的 ' + String(attachments.length) + ' 个附件' : '');
    if (!text) throw new DomainError('VALIDATION_FAILED', 'text is required');

    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'content_write');
    await assertAttachmentsInProject(database, actor, conversation.projectId, attachments);
    const hasFocusInput = body.workspaceFocus !== undefined;
    const savedFocus = hasFocusInput ? await saveConversationWorkspaceFocus(database, conversation.projectId, conversationId, body.workspaceFocus) : undefined;
    const effectiveFocus = savedFocus !== undefined ? savedFocus : conversation.workspaceFocus ?? null;
    const created = await createTurn(database, actor, {
      conversationId,
      clientMessageId,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(typeof body.contextVersion === 'number' ? { contextVersion: body.contextVersion } : {}),
      ...(effectiveFocus ? { workspaceFocus: effectiveFocus } : {}),
    });
    if (created.replayed) {
      return { replayed: true, turn: created.turn, conversation: created.conversation };
    }
    const started = await startTurnInBackground(created.turn, created.conversation, actor, conversationId);
    reply.code(202);
    return { replayed: false, turn: started.responseTurn, conversation: started.conversation };
  });

  // ---- turns ----
  app.get('/v1/conversations/:conversationId/turns', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    return { turns: await listTurns(database, conversationId) };
  });

  app.get('/v1/conversations/:conversationId/turns/:turnId', async (request) => {
    const actor = requireActor(request);
    const { conversationId, turnId } = request.params as { conversationId: string; turnId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    const turn = await getTurn(database, turnId);
    if (turn.conversationId !== conversationId) throw new DomainError('NOT_FOUND', 'turn not found', { turnId });
    return turn;
  });

  // DeepSeek-style retry: supersede this turn (and any later turns on the branch) and re-run its prompt.
  app.post('/v1/conversations/:conversationId/turns/:turnId/retry', async (request, reply) => {
    const actor = requireActor(request);
    const { conversationId, turnId } = request.params as { conversationId: string; turnId: string };
    const body = request.body === undefined || request.body === null ? {} : bodyObject(request.body);
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'content_write');
    const original = await getTurn(database, turnId);
    if (original.conversationId !== conversationId) throw new DomainError('NOT_FOUND', 'turn not found', { turnId });
    const text = typeof body.text === 'string' && body.text.trim().length > 0 ? body.text : original.text;
    const clientMessageId = typeof body.clientMessageId === 'string' && body.clientMessageId.trim().length > 0
      ? body.clientMessageId.trim()
      : 'retry-' + turnId + '-' + Date.now().toString(36);
    const bodyAtt = body.attachments !== undefined ? normalizeAttachmentsInput(body.attachments) : undefined;
    if (bodyAtt && bodyAtt.length > 0) await assertAttachmentsInProject(database, actor, conversation.projectId, bodyAtt);
    const replaced = await supersedeAndCreateTurn(database, actor, { conversationId, turnId, text, clientMessageId, ...(bodyAtt !== undefined ? { attachments: bodyAtt } : {}) });
    if (replaced.replayed) {
      return { replayed: true, turn: replaced.turn, conversation: replaced.conversation, supersededTurnIds: replaced.supersededTurnIds, supersededMessageCount: replaced.supersededMessageCount };
    }
    await appendEvent(database, {
      conversationId, turnId: replaced.turn.id, type: 'turn_replayed',
      payload: { turnId: replaced.turn.id, retryOfTurnId: turnId, supersededTurnIds: replaced.supersededTurnIds },
    });
    const started = await startTurnInBackground(replaced.turn, conversation, actor, conversationId);
    reply.code(202);
    return { replayed: false, turn: started.responseTurn, conversation: started.conversation, supersededTurnIds: replaced.supersededTurnIds, supersededMessageCount: replaced.supersededMessageCount };
  });

  // DeepSeek-style edit-and-resend: replace a user message's text and re-run from that point onward.
  app.post('/v1/conversations/:conversationId/turns/:turnId/edit-resend', async (request, reply) => {
    const actor = requireActor(request);
    const { conversationId, turnId } = request.params as { conversationId: string; turnId: string };
    const body = bodyObject(request.body);
    const text = requireString(body.text, 'text');
    const clientMessageId = typeof body.clientMessageId === 'string' && body.clientMessageId.trim().length > 0
      ? body.clientMessageId.trim()
      : 'edit-' + turnId + '-' + Date.now().toString(36);
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'content_write');
    const original = await getTurn(database, turnId);
    if (original.conversationId !== conversationId) throw new DomainError('NOT_FOUND', 'turn not found', { turnId });
    const bodyAtt = body.attachments !== undefined ? normalizeAttachmentsInput(body.attachments) : undefined;
    if (bodyAtt && bodyAtt.length > 0) await assertAttachmentsInProject(database, actor, conversation.projectId, bodyAtt);
    const replaced = await supersedeAndCreateTurn(database, actor, { conversationId, turnId, text, clientMessageId, ...(bodyAtt !== undefined ? { attachments: bodyAtt } : {}) });
    if (replaced.replayed) {
      return { replayed: true, turn: replaced.turn, conversation: replaced.conversation, supersededTurnIds: replaced.supersededTurnIds, supersededMessageCount: replaced.supersededMessageCount };
    }
    await appendEvent(database, {
      conversationId, turnId: replaced.turn.id, type: 'turn_replayed',
      payload: { turnId: replaced.turn.id, retryOfTurnId: turnId, edited: true, supersededTurnIds: replaced.supersededTurnIds },
    });
    const started = await startTurnInBackground(replaced.turn, conversation, actor, conversationId);
    reply.code(202);
    return { replayed: false, turn: started.responseTurn, conversation: started.conversation, supersededTurnIds: replaced.supersededTurnIds, supersededMessageCount: replaced.supersededMessageCount };
  });

  app.post('/v1/conversations/:conversationId/turns/:turnId/cancel', async (request) => {
    const actor = requireActor(request);
    const { conversationId, turnId } = request.params as { conversationId: string; turnId: string };
    await requireConversationAccess(database, actor, conversationId, 'content_write');
    const turn = await getTurn(database, turnId);
    if (turn.conversationId !== conversationId) throw new DomainError('NOT_FOUND', 'turn not found', { turnId });
    if (turn.status === 'completed' || turn.status === 'failed' || turn.status === 'cancelled') return turn;
    // The transfer to cancelled happens here, once, so the response is deterministic; the running
    // adapter then aborts its provider stream and does not write a second cancellation.
    cancelledTurns.add(turnId);
    const cancelled = await markTurnCancelled(database, turnId, { errorCode: 'TURN_CANCELLED', errorMessage: 'cancelled by user' });
    await appendEvent(database, { conversationId, turnId, type: 'turn_cancelled', payload: { turnId } });
    activeTurnAborts.get(turnId)?.();
    return cancelled;
  });

  // ---- cursor-based event log ----
  app.get('/v1/conversations/:conversationId/events', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    const query = request.query as Record<string, unknown>;
    const limit = optionalInt(query.limit, 'limit');
    const afterSeq = optionalInt(query.afterSeq, 'afterSeq');
    const after = typeof query.after === 'string' && query.after.length > 0 ? query.after : undefined;
    return readEvents(database, conversationId, {
      ...(after === undefined ? {} : { after }),
      ...(afterSeq === undefined ? {} : { afterSeq }),
      ...(limit === undefined ? {} : { limit }),
      ...(typeof query.turnId === 'string' && query.turnId.length > 0 ? { turnId: query.turnId } : {}),
    });
  });

  // ---- messages & plans ----
  app.get('/v1/conversations/:conversationId/messages', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    const query = request.query as Record<string, unknown>;
    const limit = optionalInt(query.limit, 'limit') ?? 200;
    const windowParam = query.window === 'first' ? 'first' : 'latest';
    return { messages: await listMessages(database, conversationId, limit, { window: windowParam }) };
  });

  app.get('/v1/conversations/:conversationId/plans', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    return { plans: await listPlans(database, conversationId) };
  });

  app.post('/v1/conversations/:conversationId/plans/:planId/accept', async (request) => {
    const actor = requireActor(request);
    const { conversationId, planId } = request.params as { conversationId: string; planId: string };
    await requireConversationAccess(database, actor, conversationId, 'content_write');
    const plan = await getPlan(database, planId);
    if (plan.conversationId !== conversationId) throw new DomainError('NOT_FOUND', 'plan not found', { planId });
    return acceptPlan(database, actor, planId);
  });

  // ---- tool audit ----
  app.get('/v1/conversations/:conversationId/tool-audit', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    const query = request.query as Record<string, unknown>;
    const limit = optionalInt(query.limit, 'limit') ?? 100;
    return { audit: await listToolAudit(database, { conversationId, limit }) };
  });

  // ---- instance planning configuration (admin only) ----
  app.get('/v1/admin/agent/planning-config', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return { config: await getPlanningConfig(database) };
  });

  app.put('/v1/admin/agent/planning-config', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    const { input } = parseConfigBody(body);
    return updatePlanningConfig(database, actor, input);
  });

  app.get('/v1/admin/agent/planning-config/audit', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    const limit = optionalInt(query.limit, 'limit') ?? 50;
    return { audit: await listPlanningConfigAudit(database, limit) };
  });

  // ---- One-click Chat Agent brain model configuration (admin) ----
  app.get('/v1/admin/agent/model-options', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return listAgentModelCandidates(database);
  });

  app.post('/v1/admin/agent/planning-config/select-model', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    return selectAgentModel(database, actor, {
      channelId: requireString(body.channelId, 'channelId'),
      modelId: requireString(body.modelId, 'modelId'),
      ...(typeof body.modelVersion === 'string' ? { modelVersion: body.modelVersion } : {}),
      ...(typeof body.region === 'string' ? { region: body.region } : {}),
      ...(typeof body.tokenUnitAmountMinor === 'number' ? { tokenUnitAmountMinor: body.tokenUnitAmountMinor } : {}),
      ...(typeof body.autoApprovePaid === 'boolean' ? { autoApprovePaid: body.autoApprovePaid } : {}),
      ...(typeof body.conversationCostLimitMinor === 'number' ? { conversationCostLimitMinor: body.conversationCostLimitMinor } : {}),
      ...(typeof body.turnCostLimitMinor === 'number' ? { turnCostLimitMinor: body.turnCostLimitMinor } : {}),
    });
  });

  // ---- Paid action confirmation queue (project-scoped, user-authenticated) ----
  app.get('/v1/conversations/:conversationId/actions', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const q = (request.query ?? {}) as Record<string, unknown>;
    const limit = typeof q.limit === 'string' ? Number.parseInt(q.limit, 10) : undefined;
    const actionIds = typeof q.actionIds === 'string' && q.actionIds.trim()
      ? q.actionIds.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200)
      : undefined;
    return { actions: await listActionRequests(database, actor, conversationId, Number.isFinite(limit) ? limit : 100, actionIds) };
  });

  app.post('/v1/conversations/:conversationId/actions/:actionId/decision', async (request) => {
    const actor = requireActor(request);
    const { conversationId, actionId } = request.params as { conversationId: string; actionId: string };
    const body = bodyObject(request.body);
    const decision = body.decision === 'approve' ? 'approve' : body.decision === 'cancel' ? 'cancel' : null;
    if (!decision) throw new DomainError('VALIDATION_FAILED', 'decision must be approve or cancel');
    // Optional one-time credential from the confirmation card's password field. It is passed
    // straight into SecretBox encryption inside the config executor and never persisted in
    // plaintext, events, audit rows or chat messages.
    const credential = typeof body.credential === 'string' && body.credential.trim().length > 0 ? body.credential.trim() : undefined;
    const action = await decideActionRequest(database, actor, conversationId, actionId, decision, options.mediaStore, box, credential);
    return { action };
  });

  // ---- Generation status (resolves image candidates and direct video jobs to fileIds) ----
  app.get('/v1/projects/:projectId/generation-status', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = request.query as Record<string, unknown>;
    const generationId = typeof q.generationId === 'string' && q.generationId ? q.generationId : undefined;
    const jobId = typeof q.jobId === 'string' && q.jobId ? q.jobId : undefined;
    // Active wake-up: bring forward jobs that are waiting on backoff and tell the in-process worker loop now.
    await nudgeJobsDueNow(database, { ...(generationId ? { generationId } : {}), ...(jobId ? { jobIds: [jobId] } : {}), minAgeMs: 2500 }).catch(() => []);
    notifyWorkerWake();
    await repairImageCandidates(database, { ...(options.mediaStore ? { mediaStore: options.mediaStore } : {}) }).catch(() => undefined);
    return readGenerationStatus(database, actor, projectId, {
      ...(generationId ? { generationId } : {}),
      ...(jobId ? { jobId } : {}),
    });
  });

  // Unified generation feed (image generations + direct video jobs + local video edits) for cards & AI tools, with status/error detail.
  app.get('/v1/projects/:projectId/generations', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const q = request.query as Record<string, unknown>;
    const limit = Math.min(50, Math.max(1, Number(q.limit) || 20));
    const { listDismissedTargetIds } = await import('../domain/generation-ops.js');
    const dismissed = await listDismissedTargetIds(database, projectId).catch(() => ({ actionIds: [], generationIds: [], jobIds: [] }));
    const dismissedGens = new Set(dismissed.generationIds);
    const dismissedJobs = new Set(dismissed.jobIds);
    const gens = (await listImageGenerations(database, actor, projectId)).filter((g) => !dismissedGens.has(g.id));
    const jobs = await database.query<{ id: string; kind: string; state: string; channel_id: string | null; error_code: string | null; error_message: string | null; payload: unknown; created_at: string | Date; updated_at: string | Date }>(
      "SELECT id, kind, state, channel_id, error_code, error_message, payload, created_at, updated_at FROM job WHERE project_id = ? AND (kind LIKE 'video%' OR kind LIKE 'local.video%' OR (kind LIKE '%video%' AND kind <> 'image.candidate')) ORDER BY created_at DESC LIMIT ?",
      [projectId, limit * 2],
    );
    jobs.rows.splice(0, jobs.rows.length, ...jobs.rows.filter((j) => !dismissedJobs.has(j.id)).slice(0, limit));
    const imageItems = await Promise.all(gens.slice(0, limit).map(async (g) => {
      const st = await readGenerationStatus(database, actor, projectId, { generationId: g.id });
      return { ...st, kind: 'image', createdAt: g.createdAt };
    }));
    const videoItems = await Promise.all(jobs.rows.map(async (j) => {
      const st = await readGenerationStatus(database, actor, projectId, { jobId: j.id });
      return { ...st, createdAt: j.created_at instanceof Date ? j.created_at.toISOString() : String(j.created_at) };
    }));
    const items = [...imageItems, ...videoItems]
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      .slice(0, limit);
    // Nudge pending items so calling this endpoint also drives the queue forward
    await nudgeJobsDueNow(database, { minAgeMs: 3000 }).catch(() => []);
    notifyWorkerWake();
    return { items, count: items.length };
  });

  // Retry a failed/cancelled image generation or video job with its original prompt/parameters.
  // Persists the NEW generationId/jobId back onto linked confirmation cards so switching pages never resets to old IDs.
  app.post('/v1/projects/:projectId/generations/retry', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const generationId = typeof body.generationId === 'string' && body.generationId ? body.generationId : undefined;
    const jobId = typeof body.jobId === 'string' && body.jobId ? body.jobId : undefined;
    const actionId = typeof body.actionId === 'string' && body.actionId ? body.actionId : undefined;
    const { retryGenerationTargets } = await import('../domain/generation-ops.js');
    return retryGenerationTargets(database, actor, projectId, {
      ...(generationId ? { generationId } : {}),
      ...(jobId ? { jobId } : {}),
      ...(actionId ? { actionId } : {}),
    }, { ...(options.mediaStore ? { mediaStore: options.mediaStore } : {}), ...(box ? { secretBox: box } : {}) });
  });

  // Cancel any image generation, background video job, or confirmation card (cancels non-terminal jobs locally AND best-effort upstream).
  app.post('/v1/projects/:projectId/generations/cancel', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const generationId = typeof body.generationId === 'string' && body.generationId ? body.generationId : undefined;
    const jobId = typeof body.jobId === 'string' && body.jobId ? body.jobId : undefined;
    const actionId = typeof body.actionId === 'string' && body.actionId ? body.actionId : undefined;
    const reason = typeof body.reason === 'string' && body.reason ? body.reason : undefined;
    if (!generationId && !jobId && !actionId) throw new DomainError('VALIDATION_FAILED', 'generationId、jobId 或 actionId 必填其一');
    const { cancelGenerationTargets } = await import('../domain/generation-ops.js');
    const result = await cancelGenerationTargets(database, actor, projectId, {
      ...(generationId ? { generationId } : {}),
      ...(jobId ? { jobId } : {}),
      ...(actionId ? { actionId } : {}),
      ...(reason ? { reason } : {}),
    }, { ...(box ? { secretBox: box } : {}) });
    return { ...result, ...(result.status ?? {}) };
  });

  // Soft-hide ("删除记录") task cards / generation records from chat and lists.
  // Any still-running linked background job is cancelled FIRST so nothing keeps running invisibly.
  app.post('/v1/projects/:projectId/generations/dismiss', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const strList = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 200) : undefined;
    const { dismissGenerationRecords } = await import('../domain/generation-ops.js');
    return dismissGenerationRecords(database, actor, projectId, {
      actionIds: strList(body.actionIds),
      generationIds: strList(body.generationIds),
      jobIds: strList(body.jobIds),
    }, { ...(box ? { secretBox: box } : {}) });
  });

  // Lists the soft-hidden target IDs of a project so clients can filter inline message cards immediately.
  app.get('/v1/projects/:projectId/generations/dismissed', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const { listDismissedTargetIds } = await import('../domain/generation-ops.js');
    return listDismissedTargetIds(database, projectId);
  });

  // ---- Built-in tool & skill documentation (readable by project members) ----
  app.get('/v1/agent/tool-docs', async (request) => {
    requireActor(request);
    return { tools: STUDIO_TOOL_CATALOG, labels: TOOL_NAME_LABELS };
  });

  app.get('/v1/agent/skill-docs', async (request) => {
    const actor = requireActor(request);
    const query = request.query as Record<string, unknown>;
    return readSkillDocuments(database, actor, {
      ...(typeof query.packageId === 'string' && query.packageId ? { packageId: query.packageId } : {}),
      ...(typeof query.projectId === 'string' && query.projectId ? { projectId: query.projectId } : {}),
      includeInstructions: query.includeInstructions !== 'false',
      limit: typeof query.limit === 'string' ? Number.parseInt(query.limit, 10) || 30 : 30,
    });
  });

  // ---- P2-09 agent safety: instance switch, telemetry, metrics ----
  app.get('/v1/admin/agent/safety', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return { version: AGENT_SAFETY_VERSION, safety: await getAgentSafety(database) };
  });

  app.put('/v1/admin/agent/safety', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    const input: Parameters<typeof updateAgentSafety>[2] = {};
    if (body.agentEnabled !== undefined) {
      if (typeof body.agentEnabled !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'agentEnabled must be a boolean');
      input.agentEnabled = body.agentEnabled;
    }
    const retention = optionalInt(body.telemetryRetentionDays, 'telemetryRetentionDays');
    if (retention !== undefined) input.telemetryRetentionDays = retention;
    if (body.auditDetailMode !== undefined) {
      if (typeof body.auditDetailMode !== 'string') throw new DomainError('VALIDATION_FAILED', 'auditDetailMode must be a string');
      input.auditDetailMode = body.auditDetailMode as AuditDetailMode;
    }
    if (typeof body.note === 'string') input.note = body.note;
    const result = await updateAgentSafety(database, actor, input);
    return { version: AGENT_SAFETY_VERSION, ...result };
  });

  app.get('/v1/admin/agent/metrics', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    const since = typeof query.since === 'string' && query.since.length > 0 ? new Date(query.since) : undefined;
    const until = typeof query.until === 'string' && query.until.length > 0 ? new Date(query.until) : undefined;
    if (since !== undefined && Number.isNaN(since.getTime())) throw new DomainError('VALIDATION_FAILED', 'since must be an ISO timestamp');
    if (until !== undefined && Number.isNaN(until.getTime())) throw new DomainError('VALIDATION_FAILED', 'until must be an ISO timestamp');
    return { version: AGENT_SAFETY_VERSION, metrics: await readAgentToolMetrics(database, {
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
    }) };
  });

  app.post('/v1/admin/agent/metrics/prune', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const body = request.body === undefined ? {} : bodyObject(request.body);
    return {
      version: AGENT_SAFETY_VERSION,
      ...(await pruneAgentTelemetry(database, {
        ...(body.now === undefined ? {} : { now: new Date(String(body.now)) }),
        ...(body.retentionDays === undefined ? {} : { retentionDays: body.retentionDays as number }),
        ...(body.limit === undefined ? {} : { limit: body.limit as number }),
      })),
    };
  });

  app.get('/v1/conversations/:conversationId/agent-metrics', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'read');
    const query = request.query as Record<string, unknown>;
    const since = typeof query.since === 'string' && query.since.length > 0 ? new Date(query.since) : undefined;
    if (since !== undefined && Number.isNaN(since.getTime())) throw new DomainError('VALIDATION_FAILED', 'since must be an ISO timestamp');
    return {
      version: AGENT_SAFETY_VERSION,
      metrics: await readAgentToolMetrics(database, {
        conversationId: conversation.id,
        ...(since === undefined ? {} : { since }),
      }),
    };
  });

  // ---- P2-02 draft validation, preserved drafts and locked content ----
  app.post('/v1/conversations/:conversationId/draft-validation', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'read');
    const body = bodyObject(request.body);
    const kind = requireString(body.kind, 'kind') as DraftKind;
    const raw = typeof body.raw === 'string' ? body.raw : (typeof body.rawJson === 'string' ? body.rawJson : undefined);
    const run = async () => {
      const salvaged = raw !== undefined ? salvageJson(raw) : null;
      const envelope = body.draft !== undefined ? body.draft : salvaged !== null ? salvaged.value : body.payload;
      if (body.draft === undefined && raw !== undefined && (salvaged === null || !salvaged.ok || salvaged.repaired)) {
        const repaired = salvaged !== null && salvaged.ok && salvaged.repaired;
        const message = repaired ? 'draft JSON was truncated; the parseable part was preserved' : (salvaged?.error ?? 'draft is not valid JSON');
        const attempt = await recordDraftAttempt(database, {
          conversationId, projectId: conversation.projectId, actorUserId: actor.userId,
          toolName: 'draft_validate', kind, outcome: 'invalid_json', rawDraft: raw,
          issues: [{ path: '', keyword: 'json', message, field: 'root', hint: repaired ? '草案 JSON 被截断，已保留可解析的部分；请补全后重新提交。' : '草案不是合法 JSON；原文已保留，可在修复后重新提交。' }],
          repairHints: [repaired ? '补全结尾的括号与逗号，或拆成多个较小的草案。' : '检查 JSON 的引号、括号与逗号；或先提交可解析的部分。'],
        });
        return { valid: false, outcome: 'invalid_json', schemaVersion: PLAN_SCHEMA_VERSION, attempt, issues: attempt.issues, repairHints: attempt.repairHints };
      }
      const validated = validateDraft(kind, envelope);
      if (!validated.ok) {
        const attempt = await recordDraftAttempt(database, {
          conversationId, projectId: conversation.projectId, actorUserId: actor.userId,
          toolName: 'draft_validate', kind, outcome: 'schema_invalid', rawDraft: raw ?? JSON.stringify(envelope ?? null),
          issues: validated.issues, repairHints: validated.issues.map((i) => i.hint),
        });
        return { valid: false, outcome: 'schema_invalid', schemaVersion: validated.schemaVersion, attempt, issues: attempt.issues, repairHints: attempt.repairHints };
      }
      if (kind === 'script_revision') {
        const targetRevisionId = conversation.episodeId
          ? (await database.query<{ id: string }>('SELECT id FROM script_revision WHERE project_id = ? AND episode_id = ? ORDER BY revision_no DESC LIMIT 1', [conversation.projectId, conversation.episodeId])).rows[0]?.id ?? null
          : (await database.query<{ id: string }>('SELECT id FROM script_revision WHERE project_id = ? ORDER BY revision_no DESC LIMIT 1', [conversation.projectId])).rows[0]?.id ?? null;
        const [spanRecords, factRecords] = await Promise.all([
          listLockedSpansInternal(database, conversation.projectId, targetRevisionId ?? undefined),
          listLockedFactsInternal(database, conversation.projectId),
        ]);
        const locks = locksAsInput(spanRecords, factRecords);
        const differences = [
          ...checkLockedSpans(locks.spans, validated.value as { paragraphs: Array<{ text: string; source?: { revisionId?: string; paragraphId?: string; startOffset?: number; endOffset?: number } }> }, targetRevisionId),
          ...checkLockedFacts(locks.facts, (bodyObject(validated.value).facts ?? []) as Array<{ label: string; value: string }> | undefined),
        ];
        if (differences.length > 0) {
          const attempt = await recordDraftAttempt(database, {
            conversationId, projectId: conversation.projectId, actorUserId: actor.userId,
            toolName: 'draft_validate', kind, outcome: 'locked_content_modified', rawDraft: raw ?? JSON.stringify(envelope ?? null),
            issues: differences.map((d) => ({ path: d.path, keyword: 'locked', message: d.hint, field: d.path, hint: d.hint })),
            repairHints: differences.map((d) => d.hint),
          });
          return { valid: false, outcome: 'locked_content_modified', schemaVersion: validated.schemaVersion, attempt, differences, issues: attempt.issues, repairHints: attempt.repairHints };
        }
      }
      return { valid: true, outcome: 'accepted', schemaVersion: validated.schemaVersion, value: validated.value, issues: [], repairHints: [] };
    };
    const result = await run();
    return result;
  });

  app.get('/v1/conversations/:conversationId/draft-attempts', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    const query = request.query as Record<string, unknown>;
    const limit = optionalInt(query.limit, 'limit') ?? 100;
    const outcome = typeof query.outcome === 'string' && DRAFT_OUTCOMES.includes(query.outcome as DraftOutcome) ? (query.outcome as DraftOutcome) : undefined;
    return { attempts: await listDraftAttempts(database, { conversationId, limit, ...(outcome === undefined ? {} : { outcome }) }) };
  });

  app.get('/v1/projects/:projectId/locked-spans', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const revisionId = typeof query.revisionId === 'string' && query.revisionId.length > 0 ? query.revisionId : undefined;
    return { spans: await listLockedSpans(database, actor, projectId, revisionId) };
  });

  app.post('/v1/projects/:projectId/locked-spans', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const span = await createLockedSpan(database, actor, {
      projectId,
      revisionId: requireString(body.revisionId, 'revisionId'),
      paragraphId: requireString(body.paragraphId, 'paragraphId'),
      startOffset: typeof body.startOffset === 'number' ? body.startOffset : Number.NaN,
      endOffset: typeof body.endOffset === 'number' ? body.endOffset : Number.NaN,
      kind: requireString(body.kind, 'kind') as LockedSpanKind,
      ...(typeof body.excerpt === 'string' ? { excerpt: body.excerpt } : {}),
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    });
    reply.code(201);
    return span;
  });

  app.get('/v1/projects/:projectId/locked-facts', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return { facts: await listLockedFacts(database, actor, projectId) };
  });

  app.post('/v1/projects/:projectId/locked-facts', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const fact = await createLockedFact(database, actor, {
      projectId,
      label: requireString(body.label, 'label'),
      value: requireString(body.value, 'value'),
      ...(typeof body.source === 'string' ? { source: body.source } : {}),
    });
    reply.code(201);
    return fact;
  });
}

