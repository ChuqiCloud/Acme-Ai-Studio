import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { bootstrap, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';

/**
 * P2-09 agent safety: the instance switch blocks new turns without touching history or money, the
 * audit row identifies operator/tool/route/result while never storing a prompt body, tool and turn
 * metrics are counted, and the retention policy prunes telemetry only.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

async function setupApp() {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'planner-1', maxTokens: 4096 }] });
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-safety-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: faux.provider.streamSimple });
  const admin = await bootstrap(app);
  const adminH = bearer(admin.token);
  const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminH, ...(opts.headers ?? {}) } });
  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { faux, db, app, admin, adminInject, cleanup };
}

async function configurePlanning(adminInject, channel) {
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
    payload: { modelId: 'planner-1', modelVersion: 'v1', operation: 'text.chat', region: 'cn', documentationUrl: 'https://docs.example.com/planner', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'planner-1:v1:text.chat', channelId: channel.id, region: 'cn' } })).statusCode, 201);
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', unitAmount: 2, minimumCharge: 5 }] },
  })).statusCode, 201);
  const cfg = await adminInject({
    method: 'PUT', url: '/v1/admin/agent/planning-config',
    payload: {
      channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn', operation: 'text.chat',
      conversationCostLimitMinor: 500, turnCostLimitMinor: 100, maxOutputTokens: 512, turnTimeoutMs: 5000,
    },
  });
  assert.equal(cfg.statusCode, 200, cfg.body);
}

function auth(token) { return { authorization: 'Bearer ' + token }; }

async function waitForTurn(app, headers, conversationId, deadlineMs = 4000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const turns = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/turns', headers })).json().turns;
    const done = turns.find((t) => ['completed', 'failed', 'cancelled'].includes(t.status));
    if (done) return { turns, done };
  }
  throw new Error('turn did not settle');
}

test('P2-09: the instance switch refuses new turns without touching history or money', async () => {
  const ctx = await setupApp();
  const { app, db, adminInject, cleanup } = ctx;
  try {
    const channel = (await adminInject({
      method: 'POST', url: '/v1/admin/channels',
      payload: { name: 'plan-safety', protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-safety-123456' },
    })).json();
    await configurePlanning(adminInject, channel);

    await createUserViaApi(adminInject, 'sown', { password: 'sown-pass-123' });
    const own = await loginViaApi(app, 'sown', 'sown-pass-123');
    const ownH = auth(own.token);
    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '安全开关项目', budgetLimit: 5000 } })).json();
    const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: { title: '安全对话' } })).json();
    const convId = conv.id;

    // Default: the Agent is on. One successful turn produces history, audit and telemetry.
    const defaultSafety = (await adminInject({ method: 'GET', url: '/v1/admin/agent/safety' })).json();
    assert.equal(defaultSafety.safety.agentEnabled, true);
    assert.equal(defaultSafety.safety.auditDetailMode, 'codes_only');
    assert.equal(defaultSafety.safety.telemetryRetentionDays, 90);

    ctx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('read_project_context', { maxChars: 2000 }, { id: 'call-s1' })]),
      fauxAssistantMessage([fauxText('已把第一镜改成雨夜。')]),
    ]);
    const first = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH, payload: { clientMessageId: 's-1', text: '把第一镜改成雨夜' } });
    assert.equal(first.statusCode, 202, first.body);
    const settled = await waitForTurn(app, ownH, convId);
    assert.equal(settled.done.status, 'completed');

    const beforeMessages = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/messages', headers: ownH })).json();
    const beforePlans = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/plans', headers: ownH })).json();
    const beforeAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: ownH })).json();
    const beforeLedger = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [project.id]);
    const callsBeforeOff = ctx.faux.state.callCount;

    // Turn the Agent off. Only an instance administrator may do it.
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers: ownH, payload: { agentEnabled: false } })).statusCode, 403);
    const offRes = await adminInject({ method: 'PUT', url: '/v1/admin/agent/safety', payload: { agentEnabled: false, telemetryRetentionDays: 30 } });
    assert.equal(offRes.statusCode, 200, offRes.body);
    assert.equal(offRes.json().changed, true);
    assert.equal(offRes.json().safety.agentEnabled, false);
    assert.equal(offRes.json().safety.telemetryRetentionDays, 30);

    // A new turn is refused with a stable code, recorded as a failed turn, and costs nothing.
    const refused = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH, payload: { clientMessageId: 's-2', text: '关掉后不应推理' } });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error.details.code, 'AGENT_DISABLED');
    assert.equal(ctx.faux.state.callCount, callsBeforeOff, 'the provider was not called while the Agent was off');

    // History, plans and audit rows are untouched; the refused turn is only appended.
    const afterMessages = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/messages', headers: ownH })).json();
    assert.equal(afterMessages.messages.length, beforeMessages.messages.length);
    const afterPlans = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/plans', headers: ownH })).json();
    assert.equal(afterPlans.plans.length, beforePlans.plans.length);
    const afterAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: ownH })).json();
    assert.equal(afterAudit.audit.length, beforeAudit.audit.length);
    const afterLedger = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [project.id]);
    assert.equal(Number(afterLedger.rows[0].n), Number(beforeLedger.rows[0].n), 'disabling the agent writes no ledger row');

    // The switch change itself is in the planning-config audit trail.
    const audit = (await adminInject({ method: 'GET', url: '/v1/admin/agent/planning-config/audit' })).json().audit;
    const last = audit[audit.length - 1];
    assert.equal(last.after.agentEnabled, false);
    assert.equal(last.after.telemetryRetentionDays, 30);

    // Turning it back on restores service for the same conversation.
    const onRes = await adminInject({ method: 'PUT', url: '/v1/admin/agent/safety', payload: { agentEnabled: true } });
    assert.equal(onRes.json().safety.agentEnabled, true);
    ctx.faux.setResponses([fauxAssistantMessage([fauxText('恢复后继续。')])]);
    const resumed = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH, payload: { clientMessageId: 's-3', text: '恢复后再来一次' } });
    assert.equal(resumed.statusCode, 202, resumed.body);
    const resumedTurn = await waitForTurn(app, ownH, convId);
    assert.equal(resumedTurn.turns.filter((t) => t.status === 'completed').length >= 1, true);
  } finally {
    await cleanup();
  }
});

test('P2-09: audit rows never store the prompt body and metrics count calls and turns', async () => {
  const ctx = await setupApp();
  const { app, db, adminInject, cleanup } = ctx;
  try {
    const channel = (await adminInject({
      method: 'POST', url: '/v1/admin/channels',
      payload: { name: 'plan-metrics', protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-metrics-123456' },
    })).json();
    await configurePlanning(adminInject, channel);

    await createUserViaApi(adminInject, 'mown', { password: 'mown-pass-123' });
    const own = await loginViaApi(app, 'mown', 'mown-pass-123');
    const ownH = auth(own.token);
    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '指标项目', budgetLimit: 5000 } })).json();
    const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: { title: '指标对话' } })).json();
    const convId = conv.id;

    const SECRET = '机密提示词-只应活在对话里-不写审计';
    ctx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('read_project_context', { maxChars: 2000 }, { id: 'call-m1' })]),
      fauxAssistantMessage([fauxText('已收到。')]),
    ]);
    const posted = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH, payload: { clientMessageId: 'm-1', text: SECRET } });
    assert.equal(posted.statusCode, 202, posted.body);
    await waitForTurn(app, ownH, convId);

    // Audit rows identify operator, tool, route and result, and contain no prompt text.
    const audit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: ownH })).json().audit;
    assert.ok(audit.length > 0, 'a successful turn audited its tool calls');
    for (const row of audit) {
      assert.equal(row.actorUserId, own.user.id);
      assert.equal(row.projectId, project.id);
      assert.ok(row.conversationId === convId);
      assert.ok(row.toolName && row.routeId && row.resultCode);
      assert.equal(JSON.stringify(row).includes(SECRET), false, 'the prompt body is never copied into the audit table');
    }
    // The same holds for the raw table, not just the API view.
    const rawAudit = await db.query('SELECT detail FROM agent_tool_audit WHERE conversation_id = ?', [convId]);
    for (const row of rawAudit.rows) {
      assert.equal(String(row.detail).includes(SECRET), false);
    }
    const rawMessages = await db.query('SELECT COUNT(*) AS n FROM conversation_message WHERE conversation_id = ?', [convId]);
    assert.ok(Number(rawMessages.rows[0].n) >= 2, 'the prompt lives in the conversation, where it belongs');

    // Metrics count the turns and tool calls without any prompt text either.
    const metrics = (await adminInject({ method: 'GET', url: '/v1/admin/agent/metrics' })).json().metrics;
    assert.equal(metrics.turns.started, 1);
    assert.equal(metrics.turns.completed, 1);
    assert.equal(metrics.turns.failed, 0);
    assert.ok(metrics.toolCalls >= 1, 'tool calls were counted: ' + JSON.stringify(metrics.byTool));
    assert.equal(JSON.stringify(metrics).includes(SECRET), false);
    const rawMetrics = await db.query('SELECT COUNT(*) AS n FROM agent_usage_metric WHERE conversation_id = ?', [convId]);
    assert.ok(Number(rawMetrics.rows[0].n) >= 1);
    // A conversation member may read that conversation's own metrics, but not the instance view.
    const convMetrics = await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/agent-metrics', headers: ownH });
    assert.equal(convMetrics.statusCode, 200, convMetrics.body);
    assert.equal(convMetrics.json().metrics.turns.completed, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/agent/metrics', headers: ownH })).statusCode, 403);
    // Telemetry rows are append-only: the database refuses an in-place rewrite.
    await assert.rejects(
      db.query("UPDATE agent_usage_metric SET metric = 'turn_failed' WHERE conversation_id = ?", [convId]),
      /append-only/,
    );
  } finally {
    await cleanup();
  }
});

test('P2-09: retention prunes telemetry only and leaves audit, conversations and plans intact', async () => {
  const ctx = await setupApp();
  const { app, db, adminInject, cleanup } = ctx;
  try {
    const channel = (await adminInject({
      method: 'POST', url: '/v1/admin/channels',
      payload: { name: 'plan-retention', protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-retention-123456' },
    })).json();
    await configurePlanning(adminInject, channel);
    await createUserViaApi(adminInject, 'rown', { password: 'rown-pass-123' });
    const own = await loginViaApi(app, 'rown', 'rown-pass-123');
    const ownH = auth(own.token);
    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '保留项目', budgetLimit: 5000 } })).json();
    const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: { title: '保留对话' } })).json();
    const convId = conv.id;
    ctx.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('read_project_context', { maxChars: 2000 }, { id: 'call-r1' })]),
      fauxAssistantMessage([fauxText('先跑一轮。')]),
    ]);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH, payload: { clientMessageId: 'r-1', text: '先跑一轮' } })).statusCode, 202);
    await waitForTurn(app, ownH, convId);

    // Policy validation: an administrator cannot set a zero or negative retention.
    assert.equal((await adminInject({ method: 'PUT', url: '/v1/admin/agent/safety', payload: { telemetryRetentionDays: 0 } })).statusCode, 400);
    assert.equal((await adminInject({ method: 'PUT', url: '/v1/admin/agent/safety', payload: { telemetryRetentionDays: 999999 } })).statusCode, 400);
    assert.equal((await adminInject({ method: 'PUT', url: '/v1/admin/agent/safety', payload: { auditDetailMode: 'full_prompt' } })).statusCode, 400);
    assert.equal((await adminInject({ method: 'PUT', url: '/v1/admin/agent/safety', payload: { telemetryRetentionDays: 7 } })).statusCode, 200);

    const before = await db.query('SELECT COUNT(*) AS n FROM agent_usage_metric');
    assert.ok(Number(before.rows[0].n) > 0);

    // Pruning far in the future removes the telemetry, but nothing else.
    const farFuture = new Date(Date.now() + 1000 * 24 * 60 * 60 * 1000).toISOString();
    const pruned = await adminInject({ method: 'POST', url: '/v1/admin/agent/metrics/prune', payload: { now: farFuture } });
    assert.equal(pruned.statusCode, 200, pruned.body);
    assert.equal(pruned.json().retentionDays, 7, 'the configured policy applied');
    assert.ok(pruned.json().metricsDeleted > 0);
    const afterMetrics = await db.query('SELECT COUNT(*) AS n FROM agent_usage_metric');
    assert.equal(Number(afterMetrics.rows[0].n), 0);
    // Audit, messages and plans survive the safety prune.
    const auditRows = await db.query('SELECT COUNT(*) AS n FROM agent_tool_audit WHERE conversation_id = ?', [convId]);
    assert.ok(Number(auditRows.rows[0].n) > 0, 'audit rows are permanent');
    const messages = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/messages', headers: ownH })).json();
    assert.ok(messages.messages.length >= 2, 'conversation history survives');
    // The audit table rejects deletion attempts at the database level.
    await assert.rejects(db.query('DELETE FROM agent_tool_audit WHERE conversation_id = ?', [convId]), /append-only/);
    // A non-administrator cannot prune.
    assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/agent/metrics/prune', headers: ownH, payload: {} })).statusCode, 403);
  } finally {
    await cleanup();
  }
});
