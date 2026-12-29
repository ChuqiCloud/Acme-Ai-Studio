import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createSecretBox } from '../dist/secrets.js';
import {
  acceptPlan,
  appendEvent,
  appendMessage,
  archiveConversation,
  completeTurn,
  computePlanningCost,
  createConversation,
  createPlan,
  createTurn,
  digestPlan,
  failTurn,
  getConversation,
  getPlanningConfig,
  getTurn,
  listConversations,
  listMessages,
  listPlans,
  listPlanningConfigAudit,
  listToolAudit,
  listTurns,
  markTurnCancelled,
  newConversationId,
  planningBudgetAllows,
  readEvents,
  recordToolAudit,
  requireConversationAccess,
  resolveConfiguredPlanningSubscription,
  resolvePlanningRouteCredential,
  startTurn,
  updatePlanningConfig,
} from '../dist/domain/conversations.js';
import { buildApp } from '../dist/app.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createChannel, createCapability, publishRateVersion, routeKeyFor } from '../dist/domain/channels.js';
import { classifyRoute, setProjectPolicy } from '../dist/domain/egress.js';
import { createProject, putProjectMember } from '../dist/domain/projects.js';

const box = createSecretBox(Buffer.alloc(32, 5));

async function makeActor(db, role, id, username) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [id, username, username, hashPassword('password-123'), role, 'active', now, now]);
  return { userId: id, username, displayName: username, instanceRole: role, sessionId: 's-' + id, csrfToken: 'csrf-token-123456', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

function isDomain(code, detailsCode) {
  return (error) => error instanceof DomainError && error.code === code && (detailsCode === undefined || (error.details && error.details.code === detailsCode));
}

async function buildPlanningRoute(db, admin, suffix) {
  const channel = await createChannel(db, admin, box, {
    name: 'plan-' + suffix, protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn',
    concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-plan-secret-' + suffix,
  });
  await createCapability(db, admin, channel.id, {
    modelId: 'planner-1', modelVersion: 'v1', operation: 'text.chat', region: 'cn',
    documentationUrl: 'https://docs.example.com/planner', status: 'enabled', lastVerifiedAt: '2026-12-28T10:00:00.000Z',
  });
  await classifyRoute(db, admin, { routeId: routeKeyFor('planner-1', 'v1', 'text.chat'), channelId: channel.id, region: 'cn' });
  await publishRateVersion(db, admin, channel.id, {
    version: 'v1', currency: 'CNY',
    items: [{ operation: 'text.chat', unit: 'token', unitAmount: 2, minimumCharge: 10 }],
  });
  return channel;
}

async function runConversationContract(db, label) {
  const admin = await makeActor(db, 'admin', 'u-admin-' + label, 'ad' + label);
  const owner = await makeActor(db, 'member', 'u-owner-' + label, 'ow' + label);
  const editor = await makeActor(db, 'member', 'u-edit-' + label, 'ed' + label);
  const reviewer = await makeActor(db, 'member', 'u-rev-' + label, 'rv' + label);
  const outsider = await makeActor(db, 'member', 'u-out-' + label, 'ou' + label);

  const project = await createProject(db, owner, { name: '对话项目 ' + label, budgetLimit: 1000 });
  await putProjectMember(db, { projectId: project.id, userId: editor.userId, role: 'editor', actorUserId: owner.userId });
  await putProjectMember(db, { projectId: project.id, userId: reviewer.userId, role: 'reviewer', actorUserId: owner.userId });
  const other = await createProject(db, owner, { name: '其他项目 ' + label, budgetLimit: 1000 });

  // ---- unpredictable id + project ACL ----
  const conv = await createConversation(db, owner, { projectId: project.id, title: '第一轮规划' });
  assert.match(conv.id, /^conv_[A-Za-z0-9_-]{32}$/);
  assert.equal(conv.projectId, project.id);
  assert.equal(conv.status, 'active');
  assert.equal(conv.contextVersion, 1);
  assert.equal(conv.nextEventSeq, 0);
  assert.equal(conv.planningCostMinor, 0);
  assert.ok(conv.id !== newConversationId());

  assert.equal((await listConversations(db, owner, project.id)).length, 1);
  assert.equal((await listConversations(db, reviewer, project.id)).length, 1);
  await assert.rejects(() => listConversations(db, outsider, project.id), isDomain('FORBIDDEN'));
  await assert.rejects(() => createConversation(db, reviewer, { projectId: project.id, title: 'x' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => createConversation(db, editor, { projectId: 'no-such-project' }), isDomain('NOT_FOUND'));
  await assert.rejects(() => createConversation(db, editor, { projectId: project.id, episodeId: 'no-such-episode' }), isDomain('NOT_FOUND', 'EPISODE_NOT_FOUND'));
  await assert.rejects(() => requireConversationAccess(db, outsider, conv.id, 'read'), isDomain('FORBIDDEN'));
  // The instance administrator has no implicit project access.
  await assert.rejects(() => requireConversationAccess(db, admin, conv.id, 'read'), isDomain('FORBIDDEN'));
  await assert.rejects(() => requireConversationAccess(db, editor, 'conv_missing', 'read'), isDomain('NOT_FOUND'));

  // ---- idempotent turn submission ----
  const submitted = await createTurn(db, editor, { conversationId: conv.id, clientMessageId: 'cm-1', text: '帮我规划第一集' });
  assert.equal(submitted.replayed, false);
  assert.equal(submitted.turn.status, 'queued');
  assert.equal(submitted.turn.skillId, 'agent.chat');
  assert.equal(submitted.turn.operation, 'text.chat');
  assert.equal(submitted.turn.previousPlanId, null);
  const replay = await createTurn(db, editor, { conversationId: conv.id, clientMessageId: 'cm-1', text: '帮我规划第一集' });
  assert.equal(replay.replayed, true);
  assert.equal(replay.turn.id, submitted.turn.id);
  assert.equal((await listTurns(db, conv.id)).length, 1);
  await assert.rejects(() => createTurn(db, reviewer, { conversationId: conv.id, clientMessageId: 'cm-2', text: 'x' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => createTurn(db, editor, { conversationId: conv.id, clientMessageId: '', text: 'x' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createTurn(db, editor, { conversationId: conv.id, clientMessageId: 'cm-3', text: '' }), isDomain('VALIDATION_FAILED'));

  // ---- turn lifecycle + usage/cost accounting ----
  const turnId = submitted.turn.id;
  assert.throws(() => computePlanningCost(-1, 100), isDomain('VALIDATION_FAILED'));
  assert.equal(computePlanningCost(2, 0, 10), 0);
  assert.equal(computePlanningCost(2, 1200, 0), 3);
  // The minimum charge floors a small token count.
  assert.equal(computePlanningCost(2, 1200, 10), 10);
  assert.equal(computePlanningCost(2, 100, 10), 10);

  const failed = await failTurn(db, turnId, { errorCode: 'PLANNING_BLOCKED', errorMessage: 'blocked' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'PLANNING_BLOCKED');
  assert.ok(failed.finishedAt);
  // A queued turn cannot be started after it failed.
  await assert.rejects(() => startTurn(db, turnId, {
    modelId: 'planner-1', modelVersion: 'v1', channelId: 'c', routeId: 'r', region: 'cn', zone: 'external', rateVersion: 'v1', currency: 'CNY',
  }), isDomain('CONFLICT', 'TURN_NOT_QUEUED'));

  const second = await createTurn(db, owner, { conversationId: conv.id, clientMessageId: 'cm-2', text: '第二句' });
  const running = await startTurn(db, second.turn.id, {
    modelId: 'planner-1', modelVersion: 'v1', channelId: 'chan-1', routeId: 'planner-1:v1:text.chat', region: 'cn', zone: 'internal', rateVersion: 'v1', currency: 'CNY',
  });
  assert.equal(running.status, 'running');
  assert.ok(running.startedAt);

  const userMsg = await appendMessage(db, { conversationId: conv.id, turnId: second.turn.id, role: 'user', content: '第二句' });
  assert.equal(userMsg.seq, 1);
  const completed = await completeTurn(db, second.turn.id, {
    usage: { tokensIn: 400, tokensOut: 200, tokensCacheRead: 0, tokensCacheWrite: 0 },
    stopReason: 'stop', assistantText: '这是计划', assistantContent: { text: '这是计划' },
  });
  assert.equal(completed.turn.status, 'completed');
  assert.equal(completed.turn.tokensIn, 400);
  assert.equal(completed.turn.tokensOut, 200);
  // No rate row for chan-1, so unpriced turns cost 0 while the conversation still records tokens.
  assert.equal(completed.turn.planningCostMinor, 0);
  assert.equal(completed.conversation.planningTokensIn, 400);
  assert.equal(completed.conversation.planningTokensOut, 200);
  assert.equal(completed.conversation.contextVersion, 2);
  assert.equal(completed.message.role, 'assistant');
  assert.equal(completed.message.content, '这是计划');
  assert.equal(completed.message.tokensInput, 400);
  // Completing twice is a conflict and does not double-count usage.
  await assert.rejects(() => completeTurn(db, second.turn.id, {
    usage: { tokensIn: 400, tokensOut: 200, tokensCacheRead: 0, tokensCacheWrite: 0 }, stopReason: 'stop', assistantText: 'again',
  }), isDomain('CONFLICT'));
  assert.equal((await getConversation(db, conv.id)).planningTokensIn, 400);

  const msgs = await listMessages(db, conv.id);
  assert.deepEqual(msgs.map((m) => [m.role, m.content]), [['user', '第二句'], ['assistant', '这是计划']]);
  await assert.rejects(() => listMessages(db, conv.id, 0), isDomain('VALIDATION_FAILED'));

  // ---- cancel / archive ----
  const third = await createTurn(db, owner, { conversationId: conv.id, clientMessageId: 'cm-3', text: '取消我' });
  const cancelled = await markTurnCancelled(db, third.turn.id, { errorCode: 'TURN_CANCELLED', errorMessage: 'cancelled by user' });
  assert.equal(cancelled.status, 'cancelled');
  // failTurn is idempotent: a terminal turn is returned unchanged, never re-failed.
  assert.equal((await failTurn(db, third.turn.id, { errorCode: 'X', errorMessage: 'x' })).status, 'cancelled');
  const archived = await archiveConversation(db, editor, conv.id);
  assert.equal(archived.status, 'archived');
  assert.equal((await archiveConversation(db, editor, conv.id)).status, 'archived');
  await assert.rejects(() => createTurn(db, editor, { conversationId: conv.id, clientMessageId: 'cm-4', text: 'x' }), isDomain('CONFLICT', 'CONVERSATION_ARCHIVED'));

  // ---- append-only cursor event log ----
  const conv2 = await createConversation(db, owner, { projectId: project.id, title: '事件流' });
  const e1 = await appendEvent(db, { conversationId: conv2.id, type: 'turn_started', payload: { n: 1 } });
  const e2 = await appendEvent(db, { conversationId: conv2.id, type: 'text_delta', payload: { delta: '你' } });
  const e3 = await appendEvent(db, { conversationId: conv2.id, type: 'text_delta', payload: { delta: '好' } });
  const e4 = await appendEvent(db, { conversationId: conv2.id, type: 'turn_completed', payload: {} });
  assert.deepEqual([e1.seq, e2.seq, e3.seq, e4.seq], [1, 2, 3, 4]);
  assert.ok(e1.id.startsWith('evt_'));
  const page1 = await readEvents(db, conv2.id, { limit: 2 });
  assert.deepEqual(page1.events.map((e) => e.seq), [1, 2]);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextCursor, e2.id);
  assert.equal(page1.latestSeq, 4);
  // Resume from cursor id: no repeats, no gaps.
  const page2 = await readEvents(db, conv2.id, { after: page1.nextCursor, limit: 2 });
  assert.deepEqual(page2.events.map((e) => e.seq), [3, 4]);
  assert.equal(page2.hasMore, false);
  // Resume by numeric sequence is equivalent.
  const pageBySeq = await readEvents(db, conv2.id, { afterSeq: 2 });
  assert.deepEqual(pageBySeq.events.map((e) => e.seq), [3, 4]);
  // Re-reading from the same cursor is idempotent (reconnects never re-run work).
  const replayPage = await readEvents(db, conv2.id, { afterSeq: 2 });
  assert.deepEqual(replayPage.events.map((e) => e.id), pageBySeq.events.map((e) => e.id));
  // Unknown cursor starts from the beginning rather than failing.
  const unknown = await readEvents(db, conv2.id, { after: 'evt_does-not-exist' });
  assert.equal(unknown.events.length, 4);
  // Events cannot be modified or deleted.
  await assert.rejects(() => db.query("UPDATE conversation_event SET type = 'tampered' WHERE id = ?", [e1.id]), /append-only|no_update|immutable/i);
  await assert.rejects(() => db.query('DELETE FROM conversation_event WHERE id = ?', [e1.id]), /append-only|no_delete|immutable/i);

  // ---- immutable versioned plans ----
  const planV1 = await createPlan(db, { conversationId: conv2.id, turnId: null, scope: { kind: 'skill_plan' }, content: { goal: 'A' }, createdBy: owner.userId });
  assert.equal(planV1.version, 1);
  assert.equal(planV1.status, 'draft');
  assert.equal(planV1.digest, digestPlan({ kind: 'skill_plan' }, { goal: 'A' }));
  const planV2 = await createPlan(db, { conversationId: conv2.id, turnId: null, scope: { kind: 'shots' }, content: { shots: [] }, createdBy: owner.userId });
  assert.equal(planV2.version, 2);
  const plans = await listPlans(db, conv2.id);
  assert.deepEqual(plans.map((p) => [p.version, p.status]), [[1, 'superseded'], [2, 'draft']]);
  assert.equal((await getConversation(db, conv2.id)).lastPlanId, planV2.id);
  const accepted = await acceptPlan(db, editor, planV2.id);
  assert.equal(accepted.status, 'accepted');
  assert.equal((await acceptPlan(db, editor, planV2.id)).status, 'accepted');
  await assert.rejects(() => acceptPlan(db, reviewer, planV2.id), isDomain('FORBIDDEN'));
  const stale = await createPlan(db, { conversationId: conv2.id, turnId: null, scope: {}, content: { goal: 'B' }, createdBy: owner.userId });
  const latest = await createPlan(db, { conversationId: conv2.id, turnId: null, scope: {}, content: { goal: 'C' }, createdBy: owner.userId });
  assert.equal(stale.version, 3);
  assert.equal(latest.version, 4);
  await assert.rejects(() => acceptPlan(db, editor, stale.id), isDomain('CONFLICT', 'PLAN_SUPERSEDED'));
  // Plan content is immutable: changing a draft's content requires a new version.
  await assert.rejects(() => db.query("UPDATE conversation_plan SET content = '{\"goal\":\"tampered\"}' WHERE id = ?", [planV1.id]), /immutable|content_stable/i);

  // ---- read-only tool audit (append-only, no prompt bodies) ----
  const audit = await recordToolAudit(db, {
    conversationId: conv2.id, turnId: null, projectId: project.id, actorUserId: owner.userId,
    toolName: 'list_routes', resultCode: 'OK', durationMs: 12, detail: { argsKeys: [] },
  });
  await recordToolAudit(db, {
    conversationId: conv2.id, projectId: project.id, actorUserId: owner.userId,
    toolName: 'python_exec', resultCode: 'UNKNOWN_TOOL_BLOCKED', detail: { argsKeys: ['code'] },
  });
  const audits = await listToolAudit(db, { conversationId: conv2.id });
  assert.equal(audits.length, 2);
  const byTool = new Map(audits.map((a) => [a.toolName, a]));
  assert.equal(byTool.get('list_routes').actorUserId, owner.userId);
  assert.equal(byTool.get('list_routes').objectId, null);
  assert.equal(byTool.get('list_routes').resultCode, 'OK');
  assert.equal(byTool.get('python_exec').resultCode, 'UNKNOWN_TOOL_BLOCKED');
  // Audit detail records argument key names only, never prompt or argument values.
  assert.equal(JSON.stringify(byTool.get('python_exec').detail).includes('sk-'), false);
  await assert.rejects(() => db.query('DELETE FROM agent_tool_audit WHERE id = ?', [audit.id]), /append-only|no_delete|immutable/i);
  await assert.rejects(() => db.query("UPDATE agent_tool_audit SET result_code = 'OK' WHERE id = ?", [audit.id]), /append-only|no_update|immutable/i);

  // ---- paid planning is disabled until a route, a token rate, and allowances are configured ----
  const initialConfig = await getPlanningConfig(db);
  assert.equal(initialConfig.channelId, null);
  assert.equal(initialConfig.limits.conversationCostLimitMinor, 0);
  assert.equal(initialConfig.limits.turnCostLimitMinor, 0);
  assert.equal(initialConfig.limits.maxToolCallsPerTurn, 8);
  assert.equal((await listPlanningConfigAudit(db)).length, 0);

  const fresh = await createConversation(db, owner, { projectId: project.id, title: '预检' });
  const unconfigured = await resolveConfiguredPlanningSubscription(db, project.id);
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.paidAllowed, false);
  assert.equal(unconfigured.disabledReason, 'PLANNING_ROUTE_NOT_CONFIGURED');
  assert.equal(planningBudgetAllows(fresh, unconfigured.limits).allowed, false);
  assert.equal(planningBudgetAllows(fresh, unconfigured.limits).reason, 'PLANNING_BUDGET_NOT_CONFIGURED');

  const channel = await buildPlanningRoute(db, admin, label);
  // A non-admin cannot change planning config.
  await assert.rejects(() => updatePlanningConfig(db, owner, { channelId: channel.id }), isDomain('FORBIDDEN'));

  // Stage 1: route configured, allowances still 0 -> paid planning remains disabled.
  const step1 = await updatePlanningConfig(db, admin, {
    channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn', operation: 'text.chat', note: 'route only',
  });
  assert.equal(step1.changed, true);
  assert.equal(step1.audit.action, 'created');
  assert.equal(step1.config.channelId, channel.id);
  const sub1 = await resolveConfiguredPlanningSubscription(db, project.id);
  assert.equal(sub1.configured, true);
  assert.equal(sub1.paidAllowed, false);
  assert.equal(sub1.disabledReason, 'PLANNING_BUDGET_NOT_CONFIGURED');
  assert.equal(sub1.route.routeId, routeKeyFor('planner-1', 'v1', 'text.chat'));
  assert.equal(sub1.rate.unitAmount, 2);
  assert.equal(sub1.rate.minimumCharge, 10);
  // No-op updates do not append audit rows.
  const noop = await updatePlanningConfig(db, admin, { channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn', operation: 'text.chat', note: 'repeat' });
  assert.equal(noop.changed, false);
  assert.equal(noop.audit, null);

  // Stage 2: allowances enabled -> paid planning allowed.
  const step2 = await updatePlanningConfig(db, admin, {
    conversationCostLimitMinor: 500, turnCostLimitMinor: 100, maxToolCallsPerTurn: 3, maxOutputTokens: 512, turnTimeoutMs: 5000, note: 'enable',
  });
  assert.equal(step2.changed, true);
  assert.equal(step2.audit.action, 'updated');
  assert.equal(step2.audit.before.limits.conversationCostLimitMinor, 0);
  assert.equal(step2.audit.after.limits.conversationCostLimitMinor, 500);
  assert.equal(step2.audit.after.note, 'enable');
  const sub2 = await resolveConfiguredPlanningSubscription(db, project.id);
  assert.equal(sub2.paidAllowed, true);
  assert.equal(sub2.disabledReason, null);
  assert.equal(sub2.limits.turnCostLimitMinor, 100);
  assert.equal(planningBudgetAllows(fresh, sub2.limits).allowed, true);

  // The audit log is append-only and ordered.
  const configAudit = await listPlanningConfigAudit(db);
  assert.deepEqual(configAudit.map((a) => a.action), ['created', 'updated']);
  // Back-to-back updates can share a millisecond; the audit trail must still be strictly ordered.
  assert.ok(configAudit[0].createdAt < configAudit[1].createdAt, 'planning config audit timestamps must increase');
  await assert.rejects(() => db.query("UPDATE agent_planning_config_audit SET action = 'created'"), /append-only|no_update|immutable/i);

  // Invalid config values are rejected.
  await assert.rejects(() => updatePlanningConfig(db, admin, { conversationCostLimitMinor: -1 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => updatePlanningConfig(db, admin, { maxOutputTokens: 0 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => updatePlanningConfig(db, admin, { turnTimeoutMs: 10 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => updatePlanningConfig(db, admin, { channelId: 'no-such-channel' }), isDomain('NOT_FOUND'));

  // Conversation budget exhaustion blocks further paid turns.
  const spent = await createConversation(db, owner, { projectId: project.id, title: '额度用尽' });
  await db.query('UPDATE conversation SET planning_cost_minor = 500 WHERE id = ?', [spent.id]);
  const exhausted = planningBudgetAllows(await getConversation(db, spent.id), sub2.limits);
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.reason, 'PLANNING_CONVERSATION_LIMIT_REACHED');

  // ---- route credential is loaded only on the server execution path ----
  const route = await resolvePlanningRouteCredential(db, sub2.route, box, project.id);
  assert.equal(route.credential, 'sk-plan-secret-' + label);
  assert.equal(route.routeId, routeKeyFor('planner-1', 'v1', 'text.chat'));
  assert.equal(route.unitAmount, 2);
  assert.equal(route.rateVersion, 'v1');
  assert.equal(route.resolution.channel.protocol, 'mock_vendor');
  assert.equal(JSON.stringify(await getTurn(db, second.turn.id)).includes('sk-plan-secret'), false);

  // ---- internal_only projects can never resolve an external planning route ----
  const internalProject = await createProject(db, owner, { name: '仅内网 ' + label, budgetLimit: 1000, egressPolicy: 'internal_only' });
  const blocked = await resolveConfiguredPlanningSubscription(db, internalProject.id);
  assert.equal(blocked.configured, true);
  assert.equal(blocked.paidAllowed, false);
  assert.equal(blocked.disabledReason, 'EGRESS_BLOCKED');
  await assert.rejects(() => resolvePlanningRouteCredential(db, { ...sub2.route, routeId: sub2.route.routeId }, box, internalProject.id), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));

  // An internal route stays usable for an internal_only project once an internal channel is configured.
  const intChannel = await createChannel(db, admin, box, {
    name: 'int-planner-' + label, protocol: 'internal_http', baseUrl: 'internal://vllm.local:8000', region: 'cn',
    concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-int-' + label,
  });
  await createCapability(db, admin, intChannel.id, {
    modelId: 'local-planner', modelVersion: 'v1', operation: 'text.chat', region: 'cn',
    documentationUrl: 'https://docs.internal/planner', status: 'enabled', lastVerifiedAt: '2026-12-28T10:00:00.000Z',
  });
  await classifyRoute(db, admin, { routeId: routeKeyFor('local-planner', 'v1', 'text.chat'), channelId: intChannel.id, region: 'cn' });
  await publishRateVersion(db, admin, intChannel.id, {
    version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', unitAmount: 1, minimumCharge: 0 }],
  });
  await updatePlanningConfig(db, admin, { channelId: intChannel.id, modelId: 'local-planner', modelVersion: 'v1', region: 'cn' });
  const internalSub = await resolveConfiguredPlanningSubscription(db, internalProject.id);
  assert.equal(internalSub.paidAllowed, true);
  assert.equal(internalSub.route.zone, 'internal');
  const internalRoute = await resolvePlanningRouteCredential(db, internalSub.route, box, internalProject.id);
  assert.equal(internalRoute.resolution.channel.zone, 'internal');
  // Restore the external route as the instance configuration for later assertions.
  await updatePlanningConfig(db, admin, { channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn' });

  // A route with no token rate is disabled rather than silently unpriced.
  const noRateChannel = await createChannel(db, admin, box, {
    name: 'norate-' + label, protocol: 'mock_vendor', baseUrl: 'https://norate.example.com', region: 'cn',
    concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-norate-' + label,
  });
  await createCapability(db, admin, noRateChannel.id, {
    modelId: 'norate-model', modelVersion: 'v1', operation: 'text.chat', region: 'cn',
    documentationUrl: 'https://docs.example.com/norate', status: 'enabled', lastVerifiedAt: '2026-12-28T10:00:00.000Z',
  });
  await classifyRoute(db, admin, { routeId: routeKeyFor('norate-model', 'v1', 'text.chat'), channelId: noRateChannel.id, region: 'cn' });
  await publishRateVersion(db, admin, noRateChannel.id, {
    version: 'v1', currency: 'CNY', items: [{ operation: 'video.generate', unit: 'second', unitAmount: 5 }],
  });
  await updatePlanningConfig(db, admin, { channelId: noRateChannel.id, modelId: 'norate-model', modelVersion: 'v1', region: 'cn' });
  const noRateSub = await resolveConfiguredPlanningSubscription(db, project.id);
  assert.equal(noRateSub.paidAllowed, false);
  assert.equal(noRateSub.disabledReason, 'PLANNING_RATE_NOT_FOUND');
  await updatePlanningConfig(db, admin, { channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn' });

  // A channel without an active key is rejected at credential resolution, not at config time.
  // Credential loading re-checks the route; an unpriced route fails before the key is read.
  await assert.rejects(() => resolvePlanningRouteCredential(db, { ...sub2.route, channelId: noRateChannel.id, modelId: 'norate-model', routeId: routeKeyFor('norate-model', 'v1', 'text.chat') }, box, project.id), isDomain('CONFLICT', 'PLANNING_RATE_NOT_FOUND'));
  // A channel whose key was disabled fails credential resolution rather than silently running unauthenticated.
  const keylessChannel = await createChannel(db, admin, box, {
    name: 'keyless-' + label, protocol: 'mock_vendor', baseUrl: 'https://keyless.example.com', region: 'cn',
    concurrencyLimit: 2, rateLimitPerMinute: 30,
  });
  await createCapability(db, admin, keylessChannel.id, {
    modelId: 'keyless-model', modelVersion: 'v1', operation: 'text.chat', region: 'cn',
    documentationUrl: 'https://docs.example.com/keyless', status: 'enabled', lastVerifiedAt: '2026-12-28T10:00:00.000Z',
  });
  await classifyRoute(db, admin, { routeId: routeKeyFor('keyless-model', 'v1', 'text.chat'), channelId: keylessChannel.id, region: 'cn' });
  await publishRateVersion(db, admin, keylessChannel.id, {
    version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', unitAmount: 1, minimumCharge: 0 }],
  });
  await assert.rejects(() => resolvePlanningRouteCredential(db, { ...sub2.route, channelId: keylessChannel.id, modelId: 'keyless-model', routeId: routeKeyFor('keyless-model', 'v1', 'text.chat') }, box, project.id), isDomain('CONFLICT', 'NO_ACTIVE_KEY'));
  void other;
}

test('sqlite: P2-01 conversation store, event log, plans and planning configuration contract', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runConversationContract(db, 'a');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P2-01 conversation store, event log, plans and planning configuration contract', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_conv_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runConversationContract(db, 'b');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
