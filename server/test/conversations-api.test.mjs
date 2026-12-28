import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai';

/**
 * Wraps the scripted stream so a turn can be held open and cancelled deterministically. While
 * held, the provider stream only starts once the test releases it or the turn is aborted.
 */
function gatedStream(inner) {
  const gate = { hold: false, release: null, held: 0 };
  const streamFn = (model, context, options) => {
    if (!gate.hold) return inner(model, context, options);
    gate.held += 1;
    const stream = createAssistantMessageEventStream();
    const signal = options?.signal;
    const started = new Promise((resolve) => {
      gate.release = () => resolve('released');
      if (signal) {
        if (signal.aborted) resolve('aborted');
        else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
      }
    });
    void started.then(async () => {
      const innerStream = inner(model, context, options);
      try {
        for await (const event of innerStream) stream.push(event);
        stream.end(await innerStream.result());
      } catch (error) {
        stream.end(undefined);
        void error;
      }
    });
    return stream;
  };
  return { gate, streamFn };
}
import { bootstrap, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

/**
 * Boots an app whose planning stream answers with a scripted sequence, so the whole turn
 * lifecycle (queue -> stream -> persist -> complete) runs without network access.
 */
async function setupPlanningApp() {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'planner-1', maxTokens: 4096 }] });
  const gated = gatedStream(faux.provider.streamSimple);
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-conv-api-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: gated.streamFn });
  const admin = await bootstrap(app);
  const adminHeaders = bearer(admin.token);
  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { faux, gate: gated.gate, db, app, admin, adminHeaders, secretBox, cleanup };
}

async function createChannel(adminInject, overrides = {}) {
  const res = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'plan-' + Math.random().toString(36).slice(2, 10),
      protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn',
      concurrencyLimit: 2, rateLimitPerMinute: 30,
      apiKey: 'sk-plan-' + Math.random().toString(36).slice(2, 12),
      ...overrides,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

/** Configures a usable paid planning route on the instance. */
async function configurePlanning(adminInject, channel, opts = {}) {
  const cap = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
    payload: {
      modelId: 'planner-1', modelVersion: 'v1', operation: 'text.chat', region: 'cn',
      documentationUrl: 'https://docs.example.com/planner', status: 'enabled', lastVerifiedAt: VERIFIED_AT,
    },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const cls = await adminInject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId: 'planner-1:v1:text.chat', channelId: channel.id, region: 'cn' },
  });
  assert.equal(cls.statusCode, 201, cls.body);
  const rate = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', unitAmount: 2, minimumCharge: 5 }] },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  const cfg = await adminInject({
    method: 'PUT', url: '/v1/admin/agent/planning-config',
    payload: {
      channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn', operation: 'text.chat',
      conversationCostLimitMinor: 500, turnCostLimitMinor: 100, maxOutputTokens: 512, turnTimeoutMs: 5000,
      ...opts,
    },
  });
  assert.equal(cfg.statusCode, 200, cfg.body);
  return cfg.json();
}

/** Reads the event log to a terminal turn state, mimicking a client that reconnects by cursor. */
async function waitForTurn(app, headers, conversationId, turnId, options = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? 8000);
  let cursor = null;
  const seen = [];
  while (Date.now() < deadline) {
    const query = cursor === null ? '' : '?after=' + encodeURIComponent(cursor);
    const res = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/events' + query, headers });
    assert.equal(res.statusCode, 200, res.body);
    const page = res.json();
    assert.equal(typeof page.latestSeq, 'number');
    for (const event of page.events) {
      seen.push(event);
      cursor = event.id;
    }
    const mine = seen.filter((e) => e.turnId === turnId);
    if (mine.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled')) {
      const lastSeq = seen.reduce((max, e) => Math.max(max, e.seq), 0);
      return { events: mine, all: seen, lastSeq };
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('turn did not reach a terminal state; events=' + JSON.stringify(seen.map((e) => e.type)));
}

test('conversation API: project ACL, idempotent submissions, streaming events and plan acceptance', async () => {
  const ctx = await setupPlanningApp();
  const { app, faux, gate, adminHeaders, cleanup } = ctx;
  try {
    const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
    const channel = await createChannel(adminInject);

    await createUserViaApi(adminInject, 'own', { displayName: '负责人' });
    await createUserViaApi(adminInject, 'edit', { displayName: '编辑' });
    await createUserViaApi(adminInject, 'rev', { displayName: '审核' });
    await createUserViaApi(adminInject, 'out', { displayName: '外部' });
    const own = await loginViaApi(app, 'own');
    const edit = await loginViaApi(app, 'edit');
    const rev = await loginViaApi(app, 'rev');
    const out = await loginViaApi(app, 'out');
    const ownH = bearer(own.token);
    const editH = bearer(edit.token);
    const revH = bearer(rev.token);
    const outH = bearer(out.token);

    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '对话接口项目', budgetLimit: 5000 } })).json();
    await app.inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + edit.user.id, headers: ownH, payload: { role: 'editor' } });
    await app.inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + rev.user.id, headers: ownH, payload: { role: 'reviewer' } });

    // ---- create/list ----
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: revH, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: outH, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', payload: {} })).statusCode, 401);
    const created = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: editH, payload: { title: '第一轮' } });
    assert.equal(created.statusCode, 201, created.body);
    const conversation = created.json();
    assert.match(conversation.id, /^conv_/);
    assert.equal(conversation.title, '第一轮');
    assert.equal(conversation.status, 'active');
    const convId = conversation.id;

    const listed = await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/conversations', headers: revH });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().conversations.length, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/conversations', headers: outH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId, headers: revH })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId, headers: outH })).statusCode, 403);
    // The instance administrator has no implicit access to a project conversation.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId, headers: adminHeaders })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/conv_missing', headers: ownH })).statusCode, 404);

    // ---- paid planning is blocked until configured ----
    const preflightBlocked = await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/planning', headers: ownH });
    assert.equal(preflightBlocked.statusCode, 200);
    assert.equal(preflightBlocked.json().subscription.configured, false);
    assert.equal(preflightBlocked.json().subscription.paidAllowed, false);
    const blocked = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: editH,
      payload: { clientMessageId: 'cm-blocked', text: '未配置时不应推理' },
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.code, 'CONFLICT');
    assert.equal(blocked.json().error.details.code, 'PLANNING_ROUTE_NOT_CONFIGURED');
    assert.equal(faux.state.callCount, 0);
    // The blocked turn is recorded as failed with a planning_blocked event; no inference happened.
    const blockedTurns = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/turns', headers: ownH })).json().turns;
    assert.equal(blockedTurns.length, 1);
    assert.equal(blockedTurns[0].status, 'failed');
    assert.equal(blockedTurns[0].errorCode, 'PLANNING_ROUTE_NOT_CONFIGURED');
    const blockedEvents = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/events', headers: ownH })).json();
    assert.deepEqual(blockedEvents.events.map((e) => e.type), ['planning_blocked']);

    // ---- configure a paid planning route ----
    await configurePlanning(adminInject, channel, { turnCostLimitMinor: 100, conversationCostLimitMinor: 500 });

    // Only instance administrators may read or change planning config.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/agent/planning-config', headers: ownH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/admin/agent/planning-config', headers: ownH, payload: { conversationCostLimitMinor: 1 } })).statusCode, 403);
    const config = (await adminInject({ method: 'GET', url: '/v1/admin/agent/planning-config' })).json();
    assert.equal(config.config.channelId, channel.id);
    assert.equal(config.config.limits.turnCostLimitMinor, 100);
    const configAudit = (await adminInject({ method: 'GET', url: '/v1/admin/agent/planning-config/audit' })).json().audit;
    assert.ok(configAudit.length >= 1);
    assert.ok(!JSON.stringify(configAudit).includes('sk-plan-'));

    const preflight = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/planning', headers: revH })).json();
    assert.equal(preflight.subscription.paidAllowed, true);
    assert.equal(preflight.conversationBudget.allowed, true);
    assert.equal(preflight.conversationPlanningCostMinor, 0);
    assert.ok(!JSON.stringify(preflight).includes('sk-plan-'), 'preflight must never expose the channel credential');
    assert.ok(!JSON.stringify(preflight).includes('credential'));

    // ---- a reviewed turn streams deltas and persists exactly once ----
    faux.setResponses([
      fauxAssistantMessage([fauxText('先看项目上下文，'), fauxToolCall('read_project_context', { maxChars: 2000 }, { id: 'call-1' })]),
      fauxAssistantMessage([fauxText('镜头一：晨雾中的灯塔。')]),
    ]);
    const accepted = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: editH,
      payload: { clientMessageId: 'cm-1', text: '请给我第一集的镜头方案' },
    });
    assert.equal(accepted.statusCode, 202, accepted.body);
    const acceptedBody = accepted.json();
    assert.equal(acceptedBody.replayed, false);
    assert.equal(acceptedBody.turn.status, 'running');
    assert.equal(acceptedBody.turn.clientMessageId, 'cm-1');

    const finished = await waitForTurn(app, ownH, convId, acceptedBody.turn.id);
    const types = finished.events.map((e) => e.type);
    assert.equal(types[0], 'turn_started');
    assert.ok(types.includes('tool_call'));
    assert.ok(types.includes('tool_result'));
    assert.ok(types.includes('text_delta'));
    assert.ok(types.includes('message_completed'));
    assert.equal(types[types.length - 1], 'turn_completed');
    // Per-conversation sequence numbers are strictly consecutive for cursor-based resume.
    assert.deepEqual(finished.all.map((e) => e.seq), finished.all.map((_, i) => i + 1));
    const textDeltas = finished.events.filter((e) => e.type === 'text_delta').map((e) => e.payload.delta).join('');
    assert.equal(textDeltas, '先看项目上下文，镜头一：晨雾中的灯塔。');
    const toolEvent = finished.events.find((e) => e.type === 'tool_call');
    assert.equal(toolEvent.payload.toolName, 'read_project_context');

    // Idempotent replay: same clientMessageId returns the original turn and never re-infers.
    const callsAfterFirstTurn = faux.state.callCount;
    const replay = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: editH,
      payload: { clientMessageId: 'cm-1', text: '请给我第一集的镜头方案' },
    });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().turn.id, acceptedBody.turn.id);
    assert.equal(faux.state.callCount, callsAfterFirstTurn);

    // Final turn/message state, usage and independent planning cost.
    const turns = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/turns', headers: ownH })).json().turns;
    const doneTurn = turns.find((t) => t.id === acceptedBody.turn.id);
    assert.equal(doneTurn.status, 'completed');
    assert.equal(doneTurn.modelId, 'planner-1');
    assert.equal(doneTurn.routeId, 'planner-1:v1:text.chat');
    assert.equal(doneTurn.zone, 'external');
    assert.equal(doneTurn.currency, 'CNY');
    assert.ok(doneTurn.tokensIn > 0);
    assert.ok(doneTurn.tokensOut > 0);
    // Planning cost uses the token rate with its minimum charge and never touches the project ledger.
    assert.ok(doneTurn.planningCostMinor >= 5);
    const detail = await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/turns/' + acceptedBody.turn.id, headers: revH });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().status, 'completed');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/turns/' + acceptedBody.turn.id, headers: outH })).statusCode, 403);
    const messages = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/messages', headers: ownH })).json().messages;
    const roles = messages.map((m) => m.role);
    assert.ok(roles.includes('user'));
    assert.ok(roles.includes('assistant'));
    const assistant = messages.filter((m) => m.role === 'assistant').pop();
    assert.equal(assistant.content, '先看项目上下文，镜头一：晨雾中的灯塔。');
    assert.equal(assistant.stopReason, 'stop');

    const ledger = (await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/ledger', headers: ownH })).json();
    assert.equal(ledger.entries.length, 0, 'planning cost must not create ledger entries');
    const convAfter = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId, headers: ownH })).json();
    assert.equal(convAfter.planningCostMinor, doneTurn.planningCostMinor);
    assert.equal(convAfter.planningTokensIn, doneTurn.tokensIn);
    assert.ok(convAfter.contextVersion > 1);

    // Credentials and prompt bodies never reach the event log or audit.
    const allEvents = JSON.stringify(finished.events);
    assert.ok(!allEvents.includes('sk-plan-'));
    const audit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: revH })).json().audit;
    assert.ok(audit.length >= 1);
    assert.equal(audit[0].toolName, 'read_project_context');
    assert.equal(audit[0].resultCode, 'ok');
    assert.equal(audit[0].routeId, 'planner-1:v1:text.chat');
    assert.ok(!JSON.stringify(audit).includes('sk-plan-'));
    assert.ok(!JSON.stringify(audit).includes('请给我第一集的镜头方案'));
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: outH })).statusCode, 403);

    // ---- draft tools create versioned plans; acceptance needs content_write ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_shots', { shots: [{ title: '灯塔远景', shotSize: 'wide', durationFrames: 72 }] }, { id: 'call-2' })]),
      fauxAssistantMessage('已生成镜头草案。'),
    ]);
    const draft = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH,
      payload: { clientMessageId: 'cm-2', text: '给出镜头草案' },
    });
    assert.equal(draft.statusCode, 202, draft.body);
    await waitForTurn(app, ownH, convId, draft.json().turn.id);
    const plans = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/plans', headers: revH })).json().plans;
    assert.equal(plans.length, 1);
    assert.equal(plans[0].status, 'draft');
    assert.equal(plans[0].content.kind, 'shots');
    assert.equal(plans[0].content.shots[0].title, '灯塔远景');
    assert.equal(plans[0].scope.kind, 'shots');
    assert.match(plans[0].digest, /^[0-9a-f]{64}$/);
    const planEvents = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/events?afterSeq=' + finished.lastSeq, headers: ownH })).json().events;
    assert.ok(planEvents.some((e) => e.type === 'plan_updated'));
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/plans/' + plans[0].id + '/accept', headers: revH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/plans/' + plans[0].id + '/accept', headers: outH })).statusCode, 403);
    const acceptedPlan = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/plans/' + plans[0].id + '/accept', headers: editH });
    assert.equal(acceptedPlan.statusCode, 200, acceptedPlan.body);
    assert.equal(acceptedPlan.json().status, 'accepted');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/plans/' + plans[0].id + '/accept', headers: editH })).json().status, 'accepted');

    // ---- unknown tool names are rejected by the server, not executed ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('submit_job', { routeId: 'r' }, { id: 'call-3' })]),
      fauxAssistantMessage('该工具不可用。'),
    ]);
    const beforeAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: ownH })).json().audit.length;
    const rejected = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: editH,
      payload: { clientMessageId: 'cm-3', text: '尝试提交' },
    });
    assert.equal(rejected.statusCode, 202, rejected.body);
    await waitForTurn(app, ownH, convId, rejected.json().turn.id);
    const afterAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/tool-audit', headers: ownH })).json().audit;
    assert.equal(afterAudit.length, beforeAudit, 'an unknown tool never reaches the tool audit as a success');
    // No job was submitted and no ledger entry was created by the model.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/ledger', headers: ownH })).json().entries.length, 0);

    // ---- cancel a running turn (the provider stream is held open until aborted) ----
    faux.setResponses([fauxAssistantMessage('慢慢说：' + 'x'.repeat(400))]);
    gate.hold = true;
    const slow = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: ownH,
      payload: { clientMessageId: 'cm-4', text: '说很多' },
    });
    assert.equal(slow.statusCode, 202, slow.body);
    const holdDeadline = Date.now() + 2000;
    while (gate.held === 0 && Date.now() < holdDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(gate.held > 0, 'the provider stream must be held open before cancellation');
    const cancel = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/turns/' + slow.json().turn.id + '/cancel', headers: editH });
    gate.hold = false;
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/turns/' + slow.json().turn.id + '/cancel', headers: revH })).statusCode, 403);
    const settled = await waitForTurn(app, ownH, convId, slow.json().turn.id);
    assert.ok(settled.events.some((e) => e.type === 'turn_cancelled'));
    const cancelledTurn = (await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/turns/' + slow.json().turn.id, headers: ownH })).json();
    assert.equal(cancelledTurn.status, 'cancelled');
    // Cancelling a terminal turn is a no-op, never an error.
    const again = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/turns/' + slow.json().turn.id + '/cancel', headers: editH });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().status, 'cancelled');

    // ---- event cursor validation ----
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/events?limit=0', headers: ownH })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/events?afterSeq=0&limit=2', headers: ownH })).json().events.length, 2);

    // ---- archive blocks new turns ----
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/archive', headers: revH })).statusCode, 403);
    const archived = await app.inject({ method: 'POST', url: '/v1/conversations/' + convId + '/archive', headers: editH });
    assert.equal(archived.statusCode, 200, archived.body);
    assert.equal(archived.json().status, 'archived');
    const afterArchive = await app.inject({
      method: 'POST', url: '/v1/conversations/' + convId + '/messages', headers: editH,
      payload: { clientMessageId: 'cm-5', text: '归档后' },
    });
    assert.equal(afterArchive.statusCode, 409, afterArchive.body);
    assert.equal(afterArchive.json().error.details.code, 'CONVERSATION_ARCHIVED');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + convId + '/messages', headers: ownH })).statusCode, 200);
  } finally {
    await cleanup();
  }
});

test('conversation API: internal_only project blocks an external planning route with EGRESS_BLOCKED', async () => {
  const ctx = await setupPlanningApp();
  const { app, faux, adminHeaders, cleanup } = ctx;
  try {
    const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
    const channel = await createChannel(adminInject);
    await createUserViaApi(adminInject, 'own', { displayName: '负责人' });
    const own = await loginViaApi(app, 'own');
    const ownH = bearer(own.token);
    const project = (await app.inject({
      method: 'POST', url: '/v1/projects', headers: ownH,
      payload: { name: '仅内网对话', budgetLimit: 5000, egressPolicy: 'internal_only' },
    })).json();
    assert.equal(project.egressPolicy, 'internal_only');
    await configurePlanning(adminInject, channel, { turnCostLimitMinor: 100, conversationCostLimitMinor: 500 });

    const conversation = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: {} })).json();
    const preflight = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/planning', headers: ownH })).json();
    assert.equal(preflight.subscription.paidAllowed, false);
    assert.equal(preflight.subscription.disabledReason, 'EGRESS_BLOCKED');
    assert.ok(!JSON.stringify(preflight).includes('sk-plan-'));

    const blocked = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH,
      payload: { clientMessageId: 'cm-e1', text: '外发项目不该推理' },
    });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.details.code, 'EGRESS_BLOCKED');
    assert.equal(faux.state.callCount, 0, 'a blocked egress route must never reach the provider');
    const events = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/events', headers: ownH })).json().events;
    assert.deepEqual(events.map((e) => e.type), ['planning_blocked']);
    assert.equal(events[0].payload.reason, 'EGRESS_BLOCKED');
  } finally {
    await cleanup();
  }
});
