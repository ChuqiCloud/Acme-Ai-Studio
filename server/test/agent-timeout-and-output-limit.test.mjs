import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { buildApp } from '../dist/app.js';
import {
  buildPlanningModel,
  createDefaultPlanningStreamFn,
  isMaxTokensFieldError,
  isMaxTokensValueError,
  extractReportedMaxTokens,
} from '../dist/domain/agent.js';
import { DEFAULT_PLANNING_LIMITS, getPlanningConfig } from '../dist/domain/conversations.js';
import { selectAgentModel, DEFAULT_AGENT_MAX_OUTPUT_TOKENS, DEFAULT_AGENT_TURN_TIMEOUT_MS } from '../dist/domain/agent-model-setup.js';
import { createChannel, createCapability, publishRateVersion } from '../dist/domain/channels.js';
import { updateProjectWorkspaceRoot } from '../dist/domain/projects.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sseResponse(chunks) {
  const body = chunks.map((c) => 'data: ' + JSON.stringify(c)).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
function chunkDelta(delta, finishReason = null) {
  return { id: 'chatcmpl-mt', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'test-model', choices: [{ index: 0, delta, finish_reason: finishReason }] };
}
function fakeRoute(modelId = 'test-model') {
  return {
    routeId: modelId + ':default:text.chat',
    credential: 'sk-dummy-test-key-123456',
    rateVersion: 'v1', currency: 'CNY', region: 'cn', zone: 'external',
    resolution: {
      capability: { modelId, modelVersion: 'default', region: 'cn', operation: 'text.chat' },
      channel: { id: 'ch1', baseUrl: 'https://gateway.test/v1', protocol: 'openai_compatible', zone: 'external' },
    },
  };
}

function pushTextMessage(s, text, stopReason = 'stop') {
  const msg = fauxAssistantMessage([fauxText(text)], { stopReason });
  s.push({ type: 'start', partial: msg });
  s.push({ type: 'text_start', contentIndex: 0, partial: msg });
  s.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: msg });
  s.push({ type: 'text_end', contentIndex: 0, content: text, partial: msg });
  s.push({ type: 'done', reason: stopReason, message: msg });
  s.end(msg);
}

function pushToolMessage(s, calls, stopReason = 'toolUse') {
  const blocks = calls.map((c, i) => ({ type: 'toolCall', id: c.id || ('tc-' + i + '-' + Date.now()), name: c.name, arguments: c.arguments }));
  const msg = fauxAssistantMessage(blocks, { stopReason });
  s.push({ type: 'start', partial: msg });
  blocks.forEach((b, i) => {
    s.push({ type: 'toolcall_start', contentIndex: i, partial: msg });
    s.push({ type: 'toolcall_delta', contentIndex: i, delta: JSON.stringify(b.arguments), partial: msg });
    s.push({ type: 'toolcall_end', contentIndex: i, toolCall: b, partial: msg });
  });
  s.push({ type: 'done', reason: stopReason, message: msg });
  s.end(msg);
}

async function setupTurnHarness(streamFn, configureLimits = {}) {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-mtl-media-'));
  const wsDir = await mkdtemp(join(tmpdir(), 'acme-mtl-ws-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: streamFn });
  const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: 'Admin' } });
  const token = boot.json().token;
  const headers = { authorization: 'Bearer ' + token };
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '限额测试', template: 'brand_film', budgetLimit: 1000 } })).json();
  const adminActor = { userId: boot.json().user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
  const ch = await createChannel(db, adminActor, secretBox, { name: 'MTL-Test', protocol: 'openai_compatible', baseUrl: 'https://gateway.test.local/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-valid-test-key-123456' });
  await publishRateVersion(db, adminActor, ch.id, { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', variant: 'default', unitAmount: 1, minimumCharge: 0, spec: {} }] });
  await createCapability(db, adminActor, ch.id, { modelId: 'test-model', modelVersion: 'default', operation: 'text.chat', region: 'cn', status: 'enabled', documentationUrl: 'https://gateway.test.local/docs', lastVerifiedAt: new Date().toISOString(), passedTests: ['text.chat'], limits: {} });
  await selectAgentModel(db, adminActor, { channelId: ch.id, modelId: 'test-model' });
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/planning-config', headers, payload: { conversationCostLimitMinor: 100000, turnCostLimitMinor: 10000, ...configureLimits } });
  await updateProjectWorkspaceRoot(db, adminActor, proj.id, wsDir);
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '限额会话' } })).json();

  const runAndWait = async (text) => {
    const sent = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { text, clientMessageId: 'cm-' + Math.random().toString(36).slice(2) } });
    assert.equal(sent.statusCode, 202, sent.body);
    const turnId = sent.json().turn.id;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      await sleep(50);
      const t = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/turns/' + turnId, headers })).json();
      if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') {
        const ev = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/events?afterSeq=0&limit=500', headers })).json().events.filter((e) => e.turnId === turnId);
        const msgs = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/messages', headers })).json().messages.filter((m) => m.turnId === turnId && m.role === 'assistant');
        return { turn: t, events: ev, messages: msgs };
      }
    }
    throw new Error('turn did not settle within 20s');
  };

  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(wsDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { db, app, headers, conv, wsDir, runAndWait, cleanup };
}

test('preview.17 defaults lift maxOutputTokens to 32768 and turnTimeoutMs to 30min, migrate legacy rows only, and set max_tokens field', async () => {
  assert.equal(DEFAULT_PLANNING_LIMITS.maxOutputTokens, 32768);
  assert.equal(DEFAULT_PLANNING_LIMITS.turnTimeoutMs, 1800000);
  assert.equal(DEFAULT_AGENT_MAX_OUTPUT_TOKENS, 32768);
  assert.equal(DEFAULT_AGENT_TURN_TIMEOUT_MS, 1800000);

  const m = buildPlanningModel(fakeRoute('kimi-test'), 'openai-completions', 32768);
  assert.equal(m.maxTokens, 32768);
  assert.equal(m.compat?.maxTokensField, 'max_tokens');
  const mAnth = buildPlanningModel(fakeRoute('claude-test'), 'anthropic-messages', 32768);
  assert.equal(mAnth.compat, undefined);

  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  await db.query("INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES ('u1', 'u1_admin', 'a', 'x', 'admin', 'active', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')");
  const admin = { userId: 'u1', username: 'u1_admin', displayName: 'a', instanceRole: 'admin' };
  try {
    const ch = await createChannel(db, admin, secretBox, { name: 'T', protocol: 'mock_vendor', baseUrl: 'https://mock-vendor.test.local', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 10 });
    // Simulate a pre-upgrade install with the old auto-configured limits (8192 / 300000).
    await db.query("INSERT INTO agent_planning_config (id, max_output_tokens, turn_timeout_ms) VALUES ('default', 8192, 300000)");
    // Re-run the 0041 SQL lifting block directly to prove it lifts old defaults but preserves custom values.
    await db.query('UPDATE agent_planning_config SET max_output_tokens = 32768 WHERE max_output_tokens IN (2048, 8192)');
    await db.query('UPDATE agent_planning_config SET turn_timeout_ms = 1800000 WHERE turn_timeout_ms IN (60000, 300000)');
    assert.equal((await getPlanningConfig(db)).limits.maxOutputTokens, 32768);
    assert.equal((await getPlanningConfig(db)).limits.turnTimeoutMs, 1800000);

    await db.query("UPDATE agent_planning_config SET max_output_tokens = 512, turn_timeout_ms = 5000 WHERE id = 'default'");
    await db.query('UPDATE agent_planning_config SET max_output_tokens = 32768 WHERE max_output_tokens IN (2048, 8192)');
    await db.query('UPDATE agent_planning_config SET turn_timeout_ms = 1800000 WHERE turn_timeout_ms IN (60000, 300000)');
    assert.equal((await getPlanningConfig(db)).limits.maxOutputTokens, 512);
    assert.equal((await getPlanningConfig(db)).limits.turnTimeoutMs, 5000);

    await db.query('DELETE FROM agent_planning_config');
    await selectAgentModel(db, admin, { channelId: ch.id, modelId: 'planner-x' });
    assert.equal((await getPlanningConfig(db)).limits.maxOutputTokens, 32768);
    assert.equal((await getPlanningConfig(db)).limits.turnTimeoutMs, 1800000);
  } finally {
    await db.close();
  }
});

test('maxTokens field and value errors are classified accurately and extract upstream max caps', () => {
  assert.equal(isMaxTokensFieldError('400 Unknown parameter: max_tokens is not supported'), true);
  assert.equal(isMaxTokensFieldError('Unrecognized key(s) in object: max_tokens'), true);
  assert.equal(isMaxTokensFieldError('max_tokens must be <= 16384'), false);
  assert.equal(isMaxTokensValueError('max_tokens: 32768 exceeds maximum of 16384 tokens'), true);
  assert.equal(isMaxTokensValueError('max_completion_tokens is too large, must be <= 8192'), true);
  assert.equal(extractReportedMaxTokens('max_tokens: 32768 exceeds maximum of 16384 tokens'), 16384);
  assert.equal(extractReportedMaxTokens('range: max_tokens must be <= 8192'), 8192);
});

test('createDefaultPlanningStreamFn falls back from max_tokens to max_completion_tokens and halves/clamps oversized maxTokens', async () => {
  const origFetch = globalThis.fetch;
  const bodies = [];
  let mode = 'field';
  try {
    globalThis.fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      bodies.push(parsed);
      if (mode === 'field') {
        if (parsed.max_tokens !== undefined) {
          return new Response(JSON.stringify({ error: { message: '400 Unknown parameter: max_tokens' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
      } else if (parsed.max_tokens > 8192) {
        return new Response(JSON.stringify({ error: { message: 'max_tokens 32768 exceeds maximum 8192 tokens' } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return sseResponse([chunkDelta({ role: 'assistant' }), chunkDelta({ content: 'OK' }), chunkDelta({}, 'stop')]);
    };
    const s1 = createDefaultPlanningStreamFn({ route: fakeRoute(), maxOutputTokens: 32768, sessionId: 's-mt-1' });
    const m1 = buildPlanningModel(fakeRoute(), 'openai-completions', 32768);
    const out1 = await s1(m1, { systemPrompt: 't', messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }], tools: [] }, { apiKey: 'sk-dummy-test-key-123456' });
    for await (const _ of out1) { /* drain */ }
    const r1 = await out1.result();
    assert.equal(r1.stopReason, 'stop', String(r1.errorMessage));
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].max_tokens, 32768);
    assert.equal(bodies[1].max_tokens, undefined);
    assert.equal(bodies[1].max_completion_tokens, 32768);

    mode = 'cap';
    bodies.length = 0;
    const s2 = createDefaultPlanningStreamFn({ route: fakeRoute(), maxOutputTokens: 32768, sessionId: 's-mt-2' });
    const out2 = await s2(m1, { systemPrompt: 't', messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }], tools: [] }, { apiKey: 'sk-dummy-test-key-123456' });
    for await (const _ of out2) { /* drain */ }
    const r2 = await out2.result();
    assert.equal(r2.stopReason, 'stop', String(r2.errorMessage));
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].max_tokens, 32768);
    assert.equal(bodies[1].max_tokens, 8192 * 0.9 | 0); // 90% of reported 8192 safety margin
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('activity-aware timeout: continuous model output well past turnTimeoutMs is NEVER cut off', async () => {
  const totalChunks = 12;
  const intervalMs = 140; // 12 * 140ms = ~1680ms >> 600ms idle budget, zero gap > 600ms
  const streamFn = (_model, _context, options) => {
    const s = createAssistantMessageEventStream();
    void (async () => {
      const base = fauxAssistantMessage([fauxText('')], { stopReason: 'stop' });
      s.push({ type: 'start', partial: base });
      s.push({ type: 'text_start', contentIndex: 0, partial: base });
      for (let i = 0; i < totalChunks; i++) {
        await sleep(intervalMs);
        if (options?.signal?.aborted) { s.end(base); return; }
        const partial = fauxAssistantMessage([fauxText('段' + i + '。')], { stopReason: 'stop' });
        s.push({ type: 'text_delta', contentIndex: 0, delta: '段' + i + '。', partial });
      }
      const finalText = Array.from({ length: totalChunks }, (_, i) => '段' + i + '。').join('');
      const msg = fauxAssistantMessage([fauxText(finalText)], { stopReason: 'stop' });
      s.push({ type: 'text_end', contentIndex: 0, content: finalText, partial: msg });
      s.push({ type: 'done', reason: 'stop', message: msg });
      s.end(msg);
    })();
    return s;
  };
  const h = await setupTurnHarness(streamFn, { turnTimeoutMs: 600 });
  try {
    const started = Date.now();
    const res = await h.runAndWait('持续写一段话');
    const elapsed = Date.now() - started;
    assert.equal(res.turn.status, 'completed', JSON.stringify(res.turn));
    assert.ok(elapsed > hSeconds(0.5), 'turn ran longer than the old fixed idle budget');
    assert.ok(res.messages.length >= 1);
    assert.equal(res.messages[0].content, Array.from({ length: totalChunks }, (_, i) => '段' + i + '。').join(''));
  } finally {
    await h.cleanup();
  }
});
function hSeconds(sec) { return sec * 1000; }

test('activity-aware timeout: a silent hung stream triggers idle timeout quickly with clear message', async () => {
  const streamFn = (_model, _context, options) => {
    const s = createAssistantMessageEventStream();
    const base = fauxAssistantMessage([fauxText('')], { stopReason: 'stop' });
    s.push({ type: 'start', partial: base });
    options?.signal?.addEventListener('abort', () => {
      const ab = { ...base, stopReason: 'aborted', errorMessage: 'Request was aborted' };
      s.push({ type: 'error', reason: 'aborted', error: ab });
      s.end(ab);
    }, { once: true });
    return s;
  };
  const h = await setupTurnHarness(streamFn, { turnTimeoutMs: 500 });
  try {
    const started = Date.now();
    const res = await h.runAndWait('挂起测试');
    const elapsed = Date.now() - started;
    assert.equal(res.turn.status, 'failed');
    assert.equal(res.turn.errorCode, 'TURN_TIMEOUT');
    assert.ok(elapsed < 6000, 'idle timeout must settle fast, took ' + elapsed + 'ms');
    assert.match(String(res.turn.errorMessage), /无输出空闲超时/);
    assert.doesNotMatch(String(res.turn.errorMessage), /超过超时上限（300 秒）/);
  } finally {
    await h.cleanup();
  }
});

test('activity-aware timeout: slow local tool execution (> idle budget) never trips the model idle watchdog', async () => {
  let call = 0;
  const streamFn = () => {
    call += 1;
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (call === 1) pushToolMessage(s, [{ id: 'tc-slow', name: 'list_assets', arguments: {} }]);
      else pushTextMessage(s, '工具执行完毕，拿到了资产列表。');
    });
    return s;
  };
  const h = await setupTurnHarness(streamFn, { turnTimeoutMs: 400 });
  const origQuery = h.db.query.bind(h.db);
  let toolSqlSlept = false;
  h.db.query = async (sql, params) => {
    if (!toolSqlSlept && String(sql).includes('FROM asset a WHERE')) {
      toolSqlSlept = true;
      await sleep(800); // tool takes 2x the 400ms idle budget
    }
    return origQuery(sql, params);
  };
  try {
    const res = await h.runAndWait('列出资产');
    assert.equal(toolSqlSlept, true, 'list_assets SQL must have been delayed');
    assert.equal(res.turn.status, 'completed', JSON.stringify(res.turn));
    assert.equal(res.messages.at(-1).content, '工具执行完毕，拿到了资产列表。');
  } finally {
    await h.cleanup();
  }
});

test('output-token truncation on write_project_file: truncated args are never written, model auto-recovers via overwrite + append chunks', async () => {
  const part1 = '第一集 第一场 雾港码头\n夜色深沉，林远推开锈迹斑斑的铁门。\n'.repeat(12);
  const part2 = '第二段：他听见远处汽笛长鸣，握紧了口袋里的信。\n'.repeat(12);
  const receivedDirectives = [];
  let call = 0;
  const seenOutgoingToolTexts = [];
  const streamFn = (_model, context) => {
    call += 1;
    const n = call;
    for (const m of context.messages) {
      if (m.role === 'toolResult' || m.role === 'tool') {
        const t = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map((b) => b.text || '').join('') : '');
        seenOutgoingToolTexts.push(t);
      }
    }
    for (const m of context.messages) {
      if (m.role === 'user') {
        const txt = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map((b) => b.text || '').join('') : '');
        if (txt.includes('[系统自动续写提示]')) receivedDirectives.push(txt);
      }
    }
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (n === 1) {
        // Simulate model hitting output token limit mid-arguments on a single giant write_project_file call.
        pushToolMessage(s, [{ id: 'tc-trunc-1', name: 'write_project_file', arguments: { path: '剧本/第一集.md', content: '第一集 第一场 雾港码头\n夜色深' } }], 'length');
      } else if (n === 2) {
        pushToolMessage(s, [{ id: 'tc-w1', name: 'write_project_file', arguments: { path: '剧本/第一集.md', mode: 'overwrite', content: part1 } }]);
      } else if (n === 3) {
        pushToolMessage(s, [{ id: 'tc-w2', name: 'write_project_file', arguments: { path: '剧本/第一集.md', mode: 'append', content: part2 } }]);
      } else {
        pushTextMessage(s, '已分两段写入完整剧本《第一集.md》。');
      }
    });
    return s;
  };
  const h = await setupTurnHarness(streamFn, { turnTimeoutMs: 5000, maxToolCallsPerTurn: 20 });
  try {
    const res = await h.runAndWait('把完整的第一集剧本写入本地目录文件');
    assert.equal(res.turn.status, 'completed', JSON.stringify(res.turn));
    const written = await readFile(join(h.wsDir, '剧本', '第一集.md'), 'utf8');
    assert.equal(written, part1 + part2, 'file must contain exactly the two clean chunks with zero truncated prefix');
    assert.ok(receivedDirectives.length >= 1, 'auto-resume directive must be sent to the model');
    assert.match(receivedDirectives[0], /write_project_file/);
    assert.match(receivedDirectives[0], /未执行/);
    const notices = res.events.filter((e) => e.type === 'agent_notice');
    assert.ok(notices.length >= 1, 'agent_notice event emitted for UI');
    assert.match(String(notices[0].payload.message), /自动指示模型分段续写/);
    const toolResults = res.events.filter((e) => e.type === 'tool_result');
    assert.equal(toolResults.some((e) => String(e.payload.summary || '').includes('was not executed')), false, 'user-facing tool trace should only show real executions after recovery, got: ' + JSON.stringify(toolResults.map((t) => t.payload)));
    assert.equal(res.messages.at(-1).content, '已分两段写入完整剧本《第一集.md》。');
    assert.equal(seenOutgoingToolTexts.some((t) => t.includes('was not executed')), false, 'no English was-not-executed toolResult ever sent to model');
  } finally {
    await h.cleanup();
  }
});

test('output-token truncation loop safety: repeated length-stop tool calls stop after bounded auto-resume attempts', async () => {
  let calls = 0;
  const streamFn = () => {
    calls += 1;
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      pushToolMessage(s, [{ id: 'tc-loop-' + calls, name: 'write_project_file', arguments: { path: '永不写入.md', content: '半截内容' } }], 'length');
    });
    return s;
  };
  const h = await setupTurnHarness(streamFn, { turnTimeoutMs: 8000, maxToolCallsPerTurn: 8 });
  try {
    const res = await h.runAndWait('反复触发截断');
    assert.equal(res.turn.status, 'completed');
    assert.ok(calls >= 3 && calls <= 8, 'loop must stop after bounded recovery attempts, got calls=' + calls);
    const notices = res.events.filter((e) => e.type === 'agent_notice');
    assert.ok(notices.some((e) => e.payload.kind === 'output_limit_final'));
    assert.match(res.messages.at(-1).content, /继续/);
    // Never wrote the truncated file to disk.
    await assert.rejects(readFile(join(h.wsDir, '永不写入.md'), 'utf8'), /ENOENT/);
  } finally {
    await h.cleanup();
  }
});
