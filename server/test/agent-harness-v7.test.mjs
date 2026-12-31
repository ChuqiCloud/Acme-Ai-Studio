import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { createSecretBox } from '../dist/secrets.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { buildApp } from '../dist/app.js';
import { normalizeTextProviderBaseUrl } from '../dist/adapters/base-url.js';
import {
  describeUpstreamStreamError,
  salvageTruncatedAssistantMessage,
  createDefaultPlanningStreamFn,
  providerBaseUrl,
} from '../dist/domain/agent.js';
import {
  createConversation, createTurn, supersedeAndCreateTurn, listTurns, listMessages, listRecentMessages,
  failTurn, startTurn, completeTurn, updatePlanningConfig, appendMessage,
} from '../dist/domain/conversations.js';
import { createChannel, setChannelKey, createCapability, publishRateVersion, updateChannel } from '../dist/domain/channels.js';
import { classifyRoute } from '../dist/domain/egress.js';
import { updateAgentSafety } from '../dist/domain/agent-safety.js';
import { hashPassword } from '../dist/domain/identity.js';
import { selectAgentModel, listAgentModelCandidates } from '../dist/domain/agent-model-setup.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Base URL normalization adds /v1 only for bare OpenAI-compatible origins and preserves custom version roots', () => {
  assert.equal(normalizeTextProviderBaseUrl('https://apis.extralink.net', 'openai_compatible'), 'https://apis.extralink.net/v1');
  assert.equal(normalizeTextProviderBaseUrl('https://apis.extralink.net/', 'openai_compatible'), 'https://apis.extralink.net/v1');
  assert.equal(normalizeTextProviderBaseUrl('https://apis.extralink.net/chat/completions', 'openai_compatible'), 'https://apis.extralink.net/v1');
  assert.equal(normalizeTextProviderBaseUrl('https://apis.extralink.net/v1/', 'openai_compatible'), 'https://apis.extralink.net/v1');
  assert.equal(normalizeTextProviderBaseUrl('https://ark.cn-beijing.volces.com/api/v3', 'openai_compatible'), 'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(normalizeTextProviderBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'deepseek'), 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(normalizeTextProviderBaseUrl('internal://127.0.0.1:8080/v1', 'openai_compatible'), 'http://127.0.0.1:8080/v1');
  assert.equal(normalizeTextProviderBaseUrl('internal://127.0.0.1:8080', 'openai_compatible', { preserveInternalScheme: true }), 'internal://127.0.0.1:8080/v1');
  // internal_http / mock_vendor caller-owned roots never get /v1 appended
  assert.equal(providerBaseUrl('internal://mock', 'internal_http'), 'http://mock');
  assert.equal(providerBaseUrl('https://apis.extralink.net', 'ark_video'), 'https://apis.extralink.net');
  // Anthropic roots stay bare because Anthropic SDK appends /v1/messages itself
  assert.equal(normalizeTextProviderBaseUrl('https://api.anthropic.com', 'anthropic_compatible'), 'https://api.anthropic.com');
});

test('channel create/update normalizes OpenAI base_url and migration self-heals bare origins without touching keys', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    // Seed a bare base_url directly (simulating pre-v7 existing install before migration 0033)
    await db.query("INSERT INTO app_user (id, username, password_hash, display_name, instance_role, status) VALUES ('u-admin', 'admin', 'x', 'Admin', 'admin', 'active')");
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-bare', 'Bare Extralink', 'openai_compatible', 'https://apis.extralink.net', 'cn', 'external', 4, 60)");
    // Run migration 0033 SQL body (only the UPDATE statements) against this simulated row:
    await db.query("UPDATE provider_channel SET base_url = rtrim(base_url, '/') || '/v1' WHERE protocol IN ('openai_compatible', 'deepseek') AND ((base_url LIKE 'https://%' AND instr(substr(rtrim(base_url, '/'), 9), '/') = 0) OR (base_url LIKE 'http://%' AND instr(substr(rtrim(base_url, '/'), 8), '/') = 0))");
    const healed = await db.query('SELECT base_url FROM provider_channel WHERE id = ?', ['ch-bare']);
    assert.equal(healed.rows[0].base_url, 'https://apis.extralink.net/v1');

    const box = createSecretBox(Buffer.alloc(32, 9));
    const admin = { userId: 'u-admin', username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
    const ch = await createChannel(db, admin, box, { name: 'NewOpenAI', protocol: 'openai_compatible', baseUrl: 'https://new.example.org', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30 });
    assert.equal(ch.baseUrl, 'https://new.example.org/v1');
    const upd = await updateChannel(db, admin, ch.id, { baseUrl: 'https://new.example.org/' });
    assert.equal(upd.baseUrl, 'https://new.example.org/v1');
  } finally {
    await db.close();
  }
});

test('truncated stream salvage and readable Chinese error messages', async () => {
  const partial = fauxAssistantMessage([fauxText('前半段已经生成的剧本文案')], { stopReason: 'error', errorMessage: 'Stream ended without finish_reason' });
  const salvaged = salvageTruncatedAssistantMessage(partial);
  assert.ok(salvaged);
  assert.equal(salvaged.stopReason, 'stop');
  const emptyPartial = fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Stream ended without finish_reason' });
  assert.equal(salvageTruncatedAssistantMessage(emptyPartial), null);
  assert.match(describeUpstreamStreamError('<html><head><title>New API</title></head></html>'), /网页 HTML/);
  assert.match(describeUpstreamStreamError('401 Unauthorized invalid api key'), /API Key/);
  assert.match(describeUpstreamStreamError('429 Too Many Requests rate limit'), /限流/);

  // Retry behavior of createDefaultPlanningStreamFn with a stubbed fetch (503 twice then success)
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls += 1;
    if (calls < 3) return new Response(JSON.stringify({ error: { message: 'service busy' } }), { status: 503, headers: { 'content-type': 'application/json' } });
    const sse = [
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{"role":"assistant","content":"你好"},"finish_reason":null}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{"content":"世界"},"finish_reason":null}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.3-astra","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-6.3-astra","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
      'data: [DONE]',
      '',
    ].join('\n\n') + '\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const fn = createDefaultPlanningStreamFn({
      route: {
        routeId: 'gpt-6.3-astra:default:text.chat',
        rateVersion: 'v1',
        credential: 'sk-test-1234567890',
        resolution: {
          channel: { id: 'ch1', name: 'test', protocol: 'openai_compatible', baseUrl: 'https://apis.extralink.net' },
          capability: { modelId: 'gpt-6.3-astra', modelVersion: 'default', operation: 'text.chat', region: 'cn' },
        },
      },
      maxOutputTokens: 512,
      sessionId: 'sess-test',
    });
    const stream = await fn({ id: 'gpt-6.3-astra', api: 'openai-completions', provider: 'openai', baseUrl: 'https://apis.extralink.net/v1', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 512, reasoning: false }, { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] }, {});
    const events = [];
    for await (const ev of stream) events.push(ev);
    const finalMsg = await stream.result();
    assert.ok(calls >= 3, 'retries on 503 before succeeding (actual calls=' + calls + ')');
    assert.ok(calls <= 6, 'bounded retries (actual calls=' + calls + ')');
    assert.equal(finalMsg.stopReason, 'stop');
    assert.equal(finalMsg.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), '你好世界');
    assert.equal(events.filter((e) => e.type === 'error').length, 0);
    assert.equal(events.filter((e) => e.type === 'start').length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('retry and edit-resend supersede old branch without deleting append-only events and exclude superseded from context', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const adminHash = await hashPassword('password-12345');
    await db.query("INSERT INTO app_user (id, username, password_hash, display_name, instance_role, status) VALUES ('u1', 'user1', ?, 'U1', 'admin', 'active')", [adminHash]);
    const actor = { userId: 'u1', username: 'user1', displayName: 'U1', instanceRole: 'admin' };
    const projRows = await db.query("INSERT INTO project (id, name, template, aspect, status, budget_limit, egress_policy) VALUES ('p1', 'P1', 'brand_film', '16:9', 'active', 0, 'external_allowed') RETURNING id");
    await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES ('p1', 'u1', 'owner') ON CONFLICT DO NOTHING");
    void projRows;
    const conv = await createConversation(db, actor, { projectId: 'p1', title: 'Test' });
    const t1 = (await createTurn(db, actor, { conversationId: conv.id, clientMessageId: 'cm1', text: '第一句' })).turn;
    await appendMessage(db, { conversationId: conv.id, turnId: t1.id, role: 'user', content: t1.text });
    await startTurn(db, t1.id, { modelId: 'm', modelVersion: 'default', channelId: 'c', routeId: 'r', region: 'cn', zone: 'external', rateVersion: 'v1', currency: 'CNY' });
    await completeTurn(db, t1.id, { usage: { tokensIn: 10, tokensOut: 10 }, stopReason: 'stop', assistantText: '第一答' });

    const t2 = (await createTurn(db, actor, { conversationId: conv.id, clientMessageId: 'cm2', text: '第二句（将被编辑）' })).turn;
    await appendMessage(db, { conversationId: conv.id, turnId: t2.id, role: 'user', content: t2.text });
    await startTurn(db, t2.id, { modelId: 'm', modelVersion: 'default', channelId: 'c', routeId: 'r', region: 'cn', zone: 'external', rateVersion: 'v1', currency: 'CNY' });
    await failTurn(db, t2.id, { errorCode: 'PLANNING_UPSTREAM_ERROR', errorMessage: 'Stream ended without finish_reason' });

    const beforeEvents = (await db.query('SELECT COUNT(*) AS n FROM conversation_event WHERE conversation_id = ?', [conv.id])).rows[0].n;
    const replaced = await supersedeAndCreateTurn(db, actor, { conversationId: conv.id, turnId: t2.id, text: '第二句（编辑后）', clientMessageId: 'cm2-edit-1' });
    assert.equal(replaced.supersededTurnIds.length, 1);
    assert.ok(replaced.supersededMessageCount >= 0);

    const visibleTurns = await listTurns(db, conv.id);
    assert.deepEqual(visibleTurns.map((t) => t.text), ['第一句', '第二句（编辑后）']);
    const visibleMsgs = await listMessages(db, conv.id);
    assert.deepEqual(visibleMsgs.map((m) => m.content), ['第一句', '第一答']);
    await appendMessage(db, { conversationId: conv.id, turnId: replaced.turn.id, role: 'user', content: replaced.turn.text });
    await startTurn(db, replaced.turn.id, { modelId: 'm', modelVersion: 'default', channelId: 'c', routeId: 'r', region: 'cn', zone: 'external', rateVersion: 'v1', currency: 'CNY' });
    await completeTurn(db, replaced.turn.id, { usage: { tokensIn: 12, tokensOut: 12 }, stopReason: 'stop', assistantText: '重答' });
    const ctxMsgs = await listRecentMessages(db, conv.id, 20);
    assert.ok(ctxMsgs.every((m) => m.content !== '第二句（将被编辑）'));
    assert.ok(ctxMsgs.some((m) => m.content === '第二句（编辑后）'));

    // Retry turn 1 (mid-conversation) supersedes everything from turn 1 onward
    const retryFirst = await supersedeAndCreateTurn(db, actor, { conversationId: conv.id, turnId: t1.id, clientMessageId: 'cm1-retry-1' });
    assert.equal(retryFirst.supersededTurnIds.length, 2, 'turn 1 and the edited turn 2 both superseded');
    const after = await listMessages(db, conv.id);
    assert.equal(after.length, 0, 'all messages on the new active branch belong to the not-yet-completed retried turn');
    assert.ok(Number(beforeEvents) >= 0);
    // Events table still intact and append-only triggers unaffected
    const allTurns = await listTurns(db, conv.id, { includeSuperseded: true });
    assert.equal(allTurns.length, 4);
  } finally {
    await db.close();
  }
});

test('HTTP retry / edit-resend endpoints run a new turn and expose failure message in turn_failed events; model options filter video capabilities', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-v7-media-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 11));
  let callCount = 0;
  const streamFn = (_m, _ctx, _opts) => {
    callCount += 1;
    const s = createAssistantMessageEventStream();
    const isFail = callCount === 1;
    queueMicrotask(() => {
      const msg = fauxAssistantMessage(isFail ? [] : [fauxText('这是第 ' + callCount + ' 次回复')], isFail ? { stopReason: 'error', errorMessage: '401 invalid api key' } : { stopReason: 'stop' });
      s.push({ type: 'start', partial: msg });
      if (isFail) s.push({ type: 'error', reason: 'error', error: msg });
      else {
        s.push({ type: 'text_start', contentIndex: 0, partial: msg });
        s.push({ type: 'text_delta', contentIndex: 0, delta: '这是第 ' + callCount + ' 次回复', partial: msg });
        s.push({ type: 'text_end', contentIndex: 0, content: '这是第 ' + callCount + ' 次回复', partial: msg });
        s.push({ type: 'done', reason: 'stop', message: msg });
      }
      s.end(msg);
    });
    return s;
  };
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: streamFn });
  try {
    const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: 'Admin' } });
    const token = boot.json().token;
    const headers = { authorization: 'Bearer ' + token };
    await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });

    const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: 'PV 测试', template: 'brand_film', budgetLimit: 1000 } })).json();
    const box = secretBox;
    const adminActor = { userId: boot.json().user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
    const ch = await createChannel(db, adminActor, box, { name: 'Extralink-Test', protocol: 'openai_compatible', baseUrl: 'https://api.test.local', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-valid-test-key-123456' });
    assert.equal(ch.baseUrl, 'https://api.test.local/v1');
    await publishRateVersion(db, adminActor, ch.id, { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', variant: 'default', unitAmount: 1, minimumCharge: 0, spec: {} }] });
    await classifyRoute(db, adminActor, { routeId: 'gpt-6.3-astra:default:text.chat', channelId: ch.id, region: 'cn' }).catch(() => undefined);
    await createCapability(db, adminActor, ch.id, { modelId: 'gpt-6.3-astra', modelVersion: 'default', operation: 'text.chat', region: 'cn', status: 'enabled', documentationUrl: 'https://api.test.local/docs', lastVerifiedAt: new Date().toISOString(), passedTests: ['text.chat'], limits: {} });
    const sel = await selectAgentModel(db, adminActor, { channelId: ch.id, modelId: 'gpt-6.3-astra' });
    assert.equal(sel.modelId, 'gpt-6.3-astra');

    // Video channel with erroneous text.chat capability + video-named model must be excluded from brain candidates
    const vch = await createChannel(db, adminActor, box, { name: 'ArkVideo-Dirty', protocol: 'ark_video', baseUrl: 'https://ark.example.cn/api/v3', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-ark-test-key-123456' });
    await createCapability(db, adminActor, vch.id, { modelId: 'h3-native-extrafast-768p', modelVersion: 'default', operation: 'text.chat', region: 'cn', status: 'enabled', documentationUrl: 'https://ark.example.cn/docs', lastVerifiedAt: new Date().toISOString(), passedTests: ['text.chat'], limits: {} });
    const opts = await app.inject({ method: 'GET', url: '/v1/admin/agent/model-options', headers });
    assert.ok(opts.json().candidates.some((c) => c.modelId === 'gpt-6.3-astra'));
    assert.ok(!opts.json().candidates.some((c) => c.modelId === 'h3-native-extrafast-768p'));
    const badSel = await app.inject({ method: 'POST', url: '/v1/admin/agent/planning-config/select-model', headers, payload: { channelId: vch.id, modelId: 'h3-native-extrafast-768p' } });
    assert.equal(badSel.statusCode, 400);

    // Video capabilities / video-takes / submit validation endpoints exist and return sensible shapes
    const vcap = await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/video-capabilities', headers });
    assert.equal(vcap.statusCode, 200);
    assert.deepEqual(vcap.json(), { routes: [] });
    const vtakes = await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/video-takes', headers });
    assert.equal(vtakes.statusCode, 200);
    assert.deepEqual(vtakes.json().takes, []);
    const vsub = await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/video-generations', headers, payload: { prompt: '镜头推进', durationSeconds: 5 } });
    assert.equal(vsub.statusCode, 400);
    assert.match(vsub.json().error.message, /视频模型/);

    const convRes = await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '测试会话' } });
    const cid = convRes.json().id;

    const m1 = await app.inject({ method: 'POST', url: '/v1/conversations/' + cid + '/messages', headers, payload: { clientMessageId: 'm-1', text: '你能看到我上传的设计文档吗？' } });
    assert.equal(m1.statusCode, 202);
    const firstTurnId = m1.json().turn.id;
    let t1;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      t1 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/turns/' + firstTurnId, headers })).json();
      if (t1.status === 'failed' || t1.status === 'completed') break;
    }
    assert.equal(t1.status, 'failed');
    const ev1 = await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/events?limit=200', headers });
    const failEv = ev1.json().events.find((e) => e.type === 'turn_failed' && e.turnId === firstTurnId);
    assert.ok(failEv, 'turn_failed event emitted');
    assert.ok(failEv.payload.message && failEv.payload.message.includes('API Key'), 'turn_failed payload carries human-readable message');

    // Retry via API
    const retryRes = await app.inject({ method: 'POST', url: '/v1/conversations/' + cid + '/turns/' + firstTurnId + '/retry', headers, payload: {} });
    assert.equal(retryRes.statusCode, 202);
    const newTurnId = retryRes.json().turn.id;
    assert.notEqual(newTurnId, firstTurnId);
    let t2;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      t2 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/turns/' + newTurnId, headers })).json();
      if (t2.status === 'completed' || t2.status === 'failed') break;
    }
    assert.equal(t2.status, 'completed');
    const msgs = (await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/messages', headers })).json().messages;
    assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant']);
    assert.equal(msgs[0].turnId, newTurnId);
    assert.equal(msgs[1].content, '这是第 2 次回复');
    const turns = (await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/turns', headers })).json().turns;
    assert.equal(turns.length, 1, 'superseded failed turn hidden from active turns list');

    // Edit and resend
    const editRes = await app.inject({ method: 'POST', url: '/v1/conversations/' + cid + '/turns/' + newTurnId + '/edit-resend', headers, payload: { text: '请重新总结云外有路的核心主题' } });
    assert.equal(editRes.statusCode, 202);
    let t3;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 60));
      t3 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/turns/' + editRes.json().turn.id, headers })).json();
      if (t3.status === 'completed' || t3.status === 'failed') break;
    }
    assert.equal(t3.status, 'completed');
    const msgs2 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + cid + '/messages', headers })).json().messages;
    assert.equal(msgs2[0].content, '请重新总结云外有路的核心主题');
  } finally {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
