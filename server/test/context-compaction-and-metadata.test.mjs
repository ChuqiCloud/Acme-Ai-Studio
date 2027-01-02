import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { buildApp } from '../dist/app.js';
import {
  lookupModelMetadataFromCatalog,
  resolveModelMetadata,
  syncModelMetadataCache,
} from '../dist/domain/model-metadata.js';
import {
  applySelectiveCompactionToMessages,
  buildCompactedCrossTurnHistory,
  compactConversationNow,
} from '../dist/domain/context-compaction.js';
import {
  appendMessage,
  createConversation,
  getConversation,
  getPlanningConfig,
  updatePlanningConfig,
} from '../dist/domain/conversations.js';
import { selectAgentModel } from '../dist/domain/agent-model-setup.js';
import { createChannel, createCapability, listCapabilities, updateCapability, getCapability } from '../dist/domain/channels.js';
import { updateProjectWorkspaceRoot } from '../dist/domain/projects.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const blocks = calls.map((c, i) => ({ type: 'toolCall', id: c.id || ('tc-' + i + '-' + Math.random().toString(36).slice(2, 8)), name: c.name, arguments: c.arguments }));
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

async function makeHarness(streamFn, modelId = 'totally-custom-brain-xyz') {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-cx-media-'));
  const wsDir = await mkdtemp(join(tmpdir(), 'acme-cx-ws-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 9));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: streamFn });
  const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: 'Admin' } });
  const token = boot.json().token;
  const headers = { authorization: 'Bearer ' + token, 'x-csrf-token': boot.json().csrfToken || '' };
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '上下文测试', template: 'brand_film', budgetLimit: 1000 } })).json();
  const adminActor = { userId: boot.json().user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
  const ch = await createChannel(db, adminActor, secretBox, { name: 'CTX-Test-' + Math.random().toString(36).slice(2, 6), protocol: 'openai_compatible', baseUrl: 'https://gateway.test.local/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-valid-test-key-123456' });
  await createCapability(db, adminActor, ch.id, { modelId, modelVersion: 'default', operation: 'text.chat', region: 'cn', status: 'enabled', documentationUrl: 'https://gateway.test.local/docs', lastVerifiedAt: new Date().toISOString(), passedTests: ['text.chat'], limits: {} });
  await selectAgentModel(db, adminActor, { channelId: ch.id, modelId });
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/planning-config', headers, payload: { conversationCostLimitMinor: 100000, turnCostLimitMinor: 10000 } });
  await updateProjectWorkspaceRoot(db, adminActor, proj.id, wsDir);
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '压缩会话' } })).json();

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
        return { turn: t, events: ev };
      }
    }
    throw new Error('turn did not settle');
  };

  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(wsDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { db, app, headers, conv, proj, ch, adminActor, secretBox, wsDir, runAndWait, cleanup };
}

test('model metadata resolution: explicit limits > models.dev cache > built-in snapshot > default; no vendor prefix / date issues', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const gpt = await lookupModelMetadataFromCatalog(db, 'gpt-4o');
    assert.equal(gpt.contextWindow, 128000);
    assert.equal(gpt.maxOutputTokens, 16384);
    assert.equal(gpt.inputModalities.includes('image'), true);
    assert.equal(gpt.source, 'models.dev-snapshot');

    const ds = await lookupModelMetadataFromCatalog(db, 'deepseek/deepseek-chat');
    assert.equal(ds.contextWindow, 131072);
    assert.equal(ds.toolCall, true);
    assert.equal(ds.reasoning, false);

    const dr = await lookupModelMetadataFromCatalog(db, 'deepseek-reasoner');
    assert.equal(dr.reasoning, true);
    assert.equal(dr.toolCall, true);

    const claudeDated = await lookupModelMetadataFromCatalog(db, 'claude-sonnet-4-5-20250929');
    assert.equal(claudeDated.contextWindow, 200000);

    const unknown = await lookupModelMetadataFromCatalog(db, 'totally-nonexistent-model-xyz-123');
    assert.equal(unknown.source, 'default');
    assert.equal(unknown.contextWindow, 128000);

    // Online payload sync with official provider priority (deepseek beats reseller 302ai).
    let fetchCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => { fetchCalled = true; throw new Error('unexpected network'); };
    try {
      const res = await syncModelMetadataCache(db, { instanceRole: 'admin', userId: 'u1' }, {
        payload: {
          '302ai': { models: { 'custom-sync-model': { id: 'custom-sync-model', limit: { context: 32000, output: 4096 }, modalities: { input: ['text'] } } } },
          'deepseek': { models: { 'custom-sync-model': { id: 'custom-sync-model', limit: { context: 256000, output: 32000 }, modalities: { input: ['text'] }, reasoning: true, tool_call: true } } },
        },
      });
      assert.equal(res.source, 'provided-payload');
      assert.equal(fetchCalled, false, 'payload/offline sync must never call fetch');

      const synced = await lookupModelMetadataFromCatalog(db, 'custom-sync-model');
      assert.equal(synced.source, 'models.dev-cache');
      assert.equal(synced.contextWindow, 256000);
      assert.equal(synced.reasoning, true);

      // offlineOnly never calls fetch and falls back to builtin snapshot
      const off = await syncModelMetadataCache(db, { instanceRole: 'admin', userId: 'u1' }, { forceOnline: false });
      assert.equal(off.source, 'builtin-snapshot');
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Explicit capability limits beat cache and planning defaults; maxOutputTokens never collapses input budget.
    const eff = await resolveModelMetadata(db, 'gpt-4o', { limits: { contextWindow: 64000, maxOutputTokens: 60000 }, planningContextWindow: 200000, planningMaxOutputTokens: 32768 });
    assert.equal(eff.contextWindow, 64000);
    assert.equal(eff.maxOutputTokens, 32000, 'maxOutputTokens capped below half of contextWindow');
    assert.equal(eff.source, 'user');
  } finally {
    await db.close();
  }
});

test('cross-turn compaction advances only a contiguous seq cursor across >100 messages and never deletes history', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const admin = { userId: 'u-adm', username: 'adm', displayName: 'adm', instanceRole: 'admin' };
    const now = new Date().toISOString();
    await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [admin.userId, 'adm', 'adm', 'hash', 'admin', 'active', now, now]);
    const { createProject } = await import('../dist/domain/projects.js');
    const proj = await createProject(db, admin, { name: '长会话分页测试' });
    const conv = await createConversation(db, admin, { projectId: proj.id, title: 'long' });

    // Insert 240 messages each with long content (turn_id NULL, active).
    const big = '第X段内容：必须保持角色设定一致、预算上限 5000 元，文件路径 D:\\剧本\\长剧.md，尚未完成第 3 集分镜。'.repeat(4);
    for (let i = 1; i <= 240; i++) {
      await appendMessage(db, { conversationId: conv.id, role: i % 2 === 1 ? 'user' : 'assistant', content: 'seq第' + i + '条 ' + big });
    }
    const cfg = await updatePlanningConfig(db, admin, { contextWindow: 8192, autoCompactThreshold: 0.5, autoCompactEnabled: true, maxOutputTokens: 2048 });
    const convRow = await getConversation(db, conv.id);
    const turn = { id: 'turn-fake-curr', conversationId: conv.id };
    const r1 = await buildCompactedCrossTurnHistory(db, convRow, turn, cfg.config.limits, { contextWindow: 8192, maxOutputTokens: 2048 }, { api: 'openai-completions', provider: 'openai', modelId: 'custom-x' });
    assert.equal(r1.compactionApplied, true);
    assert.ok(r1.summaryUptoSeq > 0 && r1.summaryUptoSeq < 240);
    assert.ok(r1.summaryText.includes('用户目标与指令'));
    assert.ok(r1.priorMessages.length < 200, 'outgoing priorMessages are compacted');

    // Append 60 more messages -> next compaction must start strictly AFTER previous uptoSeq (contiguous prefix, no gaps).
    for (let i = 241; i <= 300; i++) {
      await appendMessage(db, { conversationId: conv.id, role: i % 2 === 1 ? 'user' : 'assistant', content: 'seq第' + i + '条 ' + big });
    }
    const convRow2 = await getConversation(db, conv.id);
    const r2 = await buildCompactedCrossTurnHistory(db, convRow2, turn, cfg.config.limits, { contextWindow: 8192, maxOutputTokens: 2048 }, { api: 'openai-completions', provider: 'openai', modelId: 'custom-x' });
    const after = await getConversation(db, conv.id);
    assert.ok(Number(after.contextSummaryUptoSeq) >= Number(convRow2.contextSummaryUptoSeq), 'cursor never moves backwards');
    const records = await db.query('SELECT COUNT(*) AS n FROM conversation_message WHERE conversation_id = ?', [conv.id]);
    assert.equal(Number(records.rows[0].n), 300, 'all 300 original messages still exist in DB');

    // Manual compaction with keepRecentMessages >= total never advances cursor.
    const manSmall = await compactConversationNow(db, conv.id, { keepRecentMessages: 500 });
    assert.equal(manSmall.compactedCount, 0);
    assert.equal(manSmall.uptoSeq, after.contextSummaryUptoSeq);
    // Insert 30 fresh messages beyond cursor to guarantee >10 uncompacted items exist.
    for (let i = 301; i <= 330; i++) {
      await appendMessage(db, { conversationId: conv.id, role: i % 2 === 1 ? 'user' : 'assistant', content: '后续消息 ' + i + ' ' + big });
    }
    const beforeMan = Number((await getConversation(db, conv.id)).contextSummaryUptoSeq);
    const man = await compactConversationNow(db, conv.id, { keepRecentMessages: 10 });
    assert.ok(man.compactedCount > 0);
    assert.ok(man.uptoSeq > beforeMan);
    const after2 = await getConversation(db, conv.id);
    assert.equal(after2.contextSummaryUptoSeq, man.uptoSeq);
  } finally {
    await db.close();
  }
});

test('in-turn selective compaction preserves toolCall/toolResult pairing, protects latest user input, and never mutates input array', () => {
  const messages = [
    { role: 'user', content: '最早的用户目标：拍悬疑短片' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: 'read_project_file', arguments: { path: 'a.md' } }, { type: 'toolCall', id: 'call_2', name: 'read_project_file', arguments: { path: 'b.md' } }] },
    { role: 'toolResult', toolCallId: 'call_1', toolName: 'read_project_file', content: [{ type: 'text', text: 'A内容'.repeat(2000) }], isError: false, timestamp: 1 },
    { role: 'toolResult', toolCallId: 'call_2', toolName: 'read_project_file', content: [{ type: 'text', text: 'B内容'.repeat(2000) }], isError: false, timestamp: 2 },
    { role: 'user', content: '[系统自动续写提示] 继续分段写剧本' },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call_3', name: 'write_project_file', arguments: { path: 'b.md', content: 'partial' } }] },
    { role: 'toolResult', toolCallId: 'call_3', toolName: 'write_project_file', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 },
  ];
  const out = applySelectiveCompactionToMessages(messages, [{ mode: 'tool_results', keepRecentMessages: 2 }], { autoKeepRecent: 2, maxToolResultChars: 500 });
  assert.equal(out.messages.length, messages.length);
  assert.equal(out.compactedCount, 2);
  assert.equal(extractText(out.messages[2]).includes('已选择性压缩'), true);
  assert.equal(out.messages[2].toolCallId, 'call_1');
  assert.equal(out.messages[3].toolCallId, 'call_2');
  assert.equal(extractText(out.messages[3]).includes('已选择性压缩'), true);
  // Latest real user instruction + everything after it protected
  assert.equal(extractText(out.messages[6]), 'ok');
  assert.equal(out.messages[4].content, '[系统自动续写提示] 继续分段写剧本');
  // Input original untouched
  assert.equal(messages[2].content[0].text.length, 6000);

  // Regression: in a single user turn (user msg at index 0 followed by 10 tool results),
  // compact_context must still compress older tool results while keeping the user message itself intact.
  const singleTurn = [{ role: 'user', content: '请读取以下10个文件并总结' }];
  for (let i = 0; i < 10; i++) {
    singleTurn.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'c' + i, name: 'read_project_file', arguments: { path: i + '.md' } }] });
    singleTurn.push({ role: 'toolResult', toolCallId: 'c' + i, toolName: 'read_project_file', content: [{ type: 'text', text: '正文'.repeat(3000) }], isError: false, timestamp: 10 + i });
  }
  const stOut = applySelectiveCompactionToMessages(singleTurn, [{ mode: 'tool_results', keepRecentMessages: 4 }]);
  assert.equal(stOut.messages[0].content, '请读取以下10个文件并总结');
  assert.ok(stOut.compactedCount >= 7, 'older tool results after user prompt are compacted, got ' + stOut.compactedCount);
  assert.equal(extractText(stOut.messages[20]), '正文'.repeat(3000), 'newest tool results within keepRecent stay verbatim');
});

function extractText(m) {
  if (typeof m.content === 'string') return m.content;
  return (m.content || []).map((b) => b.text || '').join('');
}

test('HTTP APIs: channel edit + atomic key rotation, model-context smart defaults and manual reset, conversation compact endpoints', async () => {
  const streamFn = () => { const s = createAssistantMessageEventStream(); pushTextMessage(s, 'ok'); return s; };
  const h = await makeHarness(streamFn, 'deepseek-chat');
  try {
    // 1. Edit channel config + API key atomically via PATCH
    const p1 = await h.app.inject({
      method: 'PATCH', url: '/v1/admin/channels/' + h.ch.id, headers: h.headers,
      payload: { name: h.ch.name + '-改名', concurrencyLimit: 7, rateLimitPerMinute: 120, dataPolicy: { noTraining: true }, apiKey: 'sk-rotated-secret-key-99999' },
    });
    assert.equal(p1.statusCode, 200, p1.body);
    assert.equal(p1.json().name, h.ch.name + '-改名');
    assert.equal(p1.json().concurrencyLimit, 7);
    assert.equal(p1.json().dataPolicy.noTraining, true);
    assert.ok(!p1.body.includes('sk-rotated-secret-key-99999'), 'API key never echoed');

    // 2. Lookup model metadata + smart fill defaults on text.chat capability of deepseek-chat
    const look = await h.app.inject({ method: 'GET', url: '/v1/admin/model-metadata/lookup?modelId=deepseek-chat', headers: h.headers });
    assert.equal(look.statusCode, 200);
    assert.equal(look.json().meta.contextWindow, 131072);

    const caps = await listCapabilities(h.db, { channelId: h.ch.id });
    const cap = caps.find((c) => c.operation === 'text.chat');
    const apply = await h.app.inject({ method: 'POST', url: '/v1/admin/capabilities/' + cap.id + '/apply-model-metadata', headers: h.headers, payload: {} });
    assert.equal(apply.statusCode, 200, apply.body);
    assert.equal(apply.json().limits.contextWindow, 131072);

    // PATCH model-context sets explicit window & threshold
    const mc = await h.app.inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + cap.id + '/model-context', headers: h.headers, payload: { contextWindow: 65536, autoCompactThreshold: 0.7, supportsVision: true } });
    assert.equal(mc.statusCode, 200, mc.body);
    assert.equal(mc.json().limits.contextWindow, 65536);
    assert.equal(mc.json().limits.autoCompactThreshold, 0.7);
    assert.equal(mc.json().limits.supportsVision, true);
    assert.equal(mc.json().limits.maxOutputTokens !== undefined, true, 'other limits keys preserved');

    // contextWindow: 0 resets to auto metadata
    const mcReset = await h.app.inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + cap.id + '/model-context', headers: h.headers, payload: { contextWindow: 0 } });
    assert.equal(mcReset.json().limits.contextWindow, undefined);

    // Invalid threshold rejected
    const bad = await h.app.inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + cap.id + '/model-context', headers: h.headers, payload: { autoCompactThreshold: 1.5 } });
    assert.equal(bad.statusCode, 400);

    // 3. Conversation manual compact via HTTP
    for (let i = 0; i < 12; i++) {
      await appendMessage(h.db, { conversationId: h.conv.id, role: i % 2 === 0 ? 'user' : 'assistant', content: '历史消息 ' + i + '：' + '悬疑反转情节设定。'.repeat(40) });
    }
    const beforeCtx = await h.app.inject({ method: 'GET', url: '/v1/conversations/' + h.conv.id + '/context', headers: h.headers });
    assert.equal(beforeCtx.statusCode, 200);
    assert.equal(beforeCtx.json().contextSummaryUptoSeq, 0);

    const cmp = await h.app.inject({ method: 'POST', url: '/v1/conversations/' + h.conv.id + '/compact', headers: h.headers, payload: { keepRecentMessages: 4, focus: '悬疑' } });
    assert.equal(cmp.statusCode, 200, cmp.body);
    assert.ok(cmp.json().compactedCount === 8);
    assert.ok(cmp.json().uptoSeq > 0);

    const afterCtx = await h.app.inject({ method: 'GET', url: '/v1/conversations/' + h.conv.id + '/context', headers: h.headers });
    assert.equal(afterCtx.json().contextSummaryUptoSeq, cmp.json().uptoSeq);
    assert.ok(afterCtx.json().contextSummary.length > 20);
  } finally {
    await h.cleanup();
  }
});

test('end-to-end model-driven selective compaction via compact_context tool and transformContext request copies', async () => {
  const capturedContexts = [];
  let step = 0;
  const bigText = '镜头描述：夜色霓虹下的长街追逐，人物内心独白与详细环境刻画。'.repeat(600); // ~ 14,000 chars per read
  const streamFn = (_model, context) => {
    const s = createAssistantMessageEventStream();
    step += 1;
    // Convert TranscriptContext messages into inspectable JSON via context.messages (pi normalizeContext output)
    capturedContexts.push(context.messages.map((m) => JSON.parse(JSON.stringify(m))));
    if (step === 1) {
      pushToolMessage(s, [
        { id: 'read-a', name: 'write_project_file', arguments: { path: '笔记A.md', content: bigText } },
        { id: 'read-b', name: 'write_project_file', arguments: { path: '笔记B.md', content: bigText } },
        { id: 'read-c', name: 'write_project_file', arguments: { path: '笔记C.md', content: bigText } },
      ]);
    } else if (step === 2) {
      pushToolMessage(s, [
        { id: 'compact-1', name: 'compact_context', arguments: { mode: 'all', keepRecentMessages: 3, reason: '写入内容回执与历史工具输出较长' } },
      ]);
    } else {
      pushTextMessage(s, '已完成三次写入并执行了选择性上下文压缩。');
    }
    return s;
  };
  const h = await makeHarness(streamFn);
  try {
    await h.app.inject({ method: 'PUT', url: '/v1/admin/agent/planning-config', headers: h.headers, payload: { maxToolCallsPerTurn: 20 } });
    const res = await h.runAndWait('请依次把三段笔记写到本地文件，写完后如果觉得上下文太长请自行选择性压缩，再汇报结果。');
    assert.equal(res.turn.status, 'completed', JSON.stringify(res.turn));
    assert.ok(capturedContexts.length >= 3, 'at least 3 provider calls');
    const lastCtx = capturedContexts[capturedContexts.length - 1];

    // Verify strict tool pairing on actual outgoing LLM context (OpenAI ToolResultMessage / role tool)
    const toolMsgs = lastCtx.filter((m) => m.role === 'toolResult' || m.role === 'tool');
    const assistantCallIds = new Set();
    for (const m of lastCtx) {
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        for (const b of m.content) if (b.type === 'toolCall') assistantCallIds.add(b.id);
      }
    }
    for (const tm of toolMsgs) {
      const tid = tm.toolCallId || tm.tool_call_id;
      assert.ok(assistantCallIds.has(tid), 'every tool result has matching assistant toolCall id: ' + tid);
    }

    // Verify compaction actually fired (an agent_notice of kind in_turn_context_compaction or older content compressed)
    const notice = res.events.find((e) => e.type === 'agent_notice' && (e.payload.kind === 'in_turn_context_compaction' || e.payload.kind === 'context_compaction'));
    assert.ok(notice, 'expected context_compaction agent_notice event');

    // Original user prompt still present verbatim in outgoing context
    const userTexts = lastCtx.filter((m) => m.role === 'user').map(extractText).join('\n');
    assert.ok(userTexts.includes('请依次把三段笔记写到本地文件'), 'latest real user instruction never compacted');

    // Disk files intact and complete (original tool arguments not compacted retroactively)
    const { readFile } = await import('node:fs/promises');
    const aContent = await readFile(join(h.wsDir, '笔记A.md'), 'utf8');
    assert.equal(aContent, bigText);
  } finally {
    await h.cleanup();
  }
});

test('in-turn selective compaction persists across MULTIPLE subsequent provider requests and folds huge historical write args', async () => {
  const captured = [];
  let reqNo = 0;
  const bigText = '雨夜长街：主角撑黑伞穿过霓虹积水，远处传来轮船汽笛与日语广播声。\n'.repeat(420); // ~15KB per file
  const streamFn = (_model, context) => {
    const s = createAssistantMessageEventStream();
    reqNo += 1;
    const snap = context.messages.map((m) => JSON.parse(JSON.stringify(m)));
    captured.push(snap);
    if (reqNo === 1) {
      pushToolMessage(s, [
        { id: 'w1', name: 'write_project_file', arguments: { path: '长稿/一.md', mode: 'overwrite', content: bigText } },
        { id: 'w2', name: 'write_project_file', arguments: { path: '长稿/二.md', mode: 'overwrite', content: bigText } },
      ]);
    } else if (reqNo === 2) {
      pushToolMessage(s, [
        { id: 'r1', name: 'read_project_file', arguments: { path: '长稿/一.md' } },
        { id: 'r2', name: 'read_project_file', arguments: { path: '长稿/二.md' } },
      ]);
    } else if (reqNo === 3) {
      // Compress everything except the last 4 messages (protects r2's tool result + compact_context call/result,
      // leaving w1/w2 args and r1's huge read result outside the protected tail).
      pushToolMessage(s, [
        { id: 'cc1', name: 'compact_context', arguments: { mode: 'all', keepRecentMessages: 3, reason: '读取正文与写入参数较长，先释放上下文' } },
      ]);
    } else if (reqNo === 4) {
      pushToolMessage(s, [{ id: 'la1', name: 'list_assets', arguments: {} }]);
    } else {
      pushTextMessage(s, '多轮后续请求压缩持续有效。');
    }
    return s;
  };
  const h = await makeHarness(streamFn);
  try {
    await h.app.inject({ method: 'PUT', url: '/v1/admin/agent/planning-config', headers: h.headers, payload: { maxToolCallsPerTurn: 30 } });
    const res = await h.runAndWait('把两篇长稿写入项目目录再读回来，觉得占上下文就自行压缩，最后简短汇报。');
    assert.equal(res.turn.status, 'completed', JSON.stringify(res.turn));
    assert.ok(captured.length >= 5, 'expected at least 5 provider calls, got ' + captured.length);

    // Sanity: before compaction (request 3), r1 read result really is huge.
    const beforeCompact = captured[2].filter((m) => m.role === 'toolResult' || m.role === 'tool').find((m) => (m.toolCallId || m.tool_call_id) === 'r1');
    const beforeText = beforeCompact ? (Array.isArray(beforeCompact.content) ? beforeCompact.content.map((b) => b.text || '').join('') : String(beforeCompact.content)) : '';
    assert.ok(beforeText.length > 10000, 'precondition: r1 toolResult must be large before compaction, got ' + beforeText.length);

    // Check request 4 (first after compact_context) AND request 5 (second after directives drained).
    for (const idx of [3, 4]) {
      const ctx = captured[idx];
      const toolMsgs = ctx.filter((m) => m.role === 'toolResult' || m.role === 'tool');
      const assistantCallIds = new Set();
      for (const m of ctx) {
        if (m.role === 'assistant' && Array.isArray(m.content)) {
          for (const b of m.content) if (b.type === 'toolCall') assistantCallIds.add(b.id);
        }
      }
      for (const tm of toolMsgs) {
        assert.ok(assistantCallIds.has(tm.toolCallId || tm.tool_call_id), 'unpaired tool result in request ' + (idx + 1));
      }
      const userTexts = ctx.filter((m) => m.role === 'user').map(extractText).join('\n');
      assert.ok(userTexts.includes('把两篇长稿写入项目目录再读回来'), 'user instruction intact in request ' + (idx + 1));

      const r1Result = toolMsgs.find((m) => (m.toolCallId || m.tool_call_id) === 'r1');
      assert.ok(r1Result, 'r1 toolResult present');
      const r1Text = (Array.isArray(r1Result.content) ? r1Result.content.map((b) => b.text || '').join('') : String(r1Result.content || ''));
      assert.ok(r1Text.includes('已选择性压缩') && r1Text.length < 1500, 'r1 result must remain compacted in request ' + (idx + 1) + ', got len=' + r1Text.length);

      for (const wid of ['w1', 'w2']) {
        let foundToolCall = false;
        for (const m of ctx) {
          if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
          for (const b of m.content) {
            if (b.type === 'toolCall' && b.id === wid) {
              foundToolCall = true;
              const argsText = JSON.stringify(b.arguments || b.args || {});
              assert.ok(argsText.length < 4000, wid + ' write args must be folded in request ' + (idx + 1) + ', got ' + argsText.length);
            }
          }
        }
        assert.ok(foundToolCall, wid + ' toolCall block must still exist in request ' + (idx + 1));
      }
    }
    // Disk files remain byte-exact (compaction only affects model context, never written artifacts).
    const { readFile } = await import('node:fs/promises');
    assert.equal(await readFile(join(h.wsDir, '长稿', '一.md'), 'utf8'), bigText);
    assert.equal(await readFile(join(h.wsDir, '长稿', '二.md'), 'utf8'), bigText);
  } finally {
    await h.cleanup();
  }
});

test('truncated toolResult rewrite matches ONLY synthetic errors (isError + truncated id), preserves real reads of error text, and gives tool-specific resume hints', async () => {
  const { mkdir, writeFile: writeFs } = await import('node:fs/promises');
  const seenUserTexts = [];
  let realReadResultText = '';
  let truncNonFileText = '';
  let truncFileText = '';
  const rawErrorText = 'Tool call "write_project_file" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.';
  let call = 0;
  const streamFn = (_model, context) => {
    call += 1;
    const n = call;
    if (n === 1) {
      // Snapshot step-2 observations will be made on call 2; prepare a workspace file containing the English error text.
    }
    for (const m of context.messages) {
      if (m.role === 'user') {
        const txt = extractText(m);
        if (txt.includes('[系统自动续写提示]') && !seenUserTexts.includes(txt)) seenUserTexts.push(txt);
      }
      if (m.role === 'toolResult' || m.role === 'tool') {
        const tid = m.toolCallId || m.tool_call_id;
        const txt = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map((b) => b.text || '').join('') : '');
        if (tid === 'tc-nonfile-trunc') truncNonFileText = txt;
        if (tid === 'tc-file-trunc') truncFileText = txt;
        if (tid === 'tc-real-read') realReadResultText = txt;
      }
    }
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (n === 1) {
        pushToolMessage(s, [
          { id: 'tc-nonfile-trunc', name: 'read_project_files', arguments: { files: [{ path: 'a.md' }] } },
          { id: 'tc-file-trunc', name: 'write_project_file', arguments: { path: '半截.md', content: '没写完' } },
        ], 'length');
      } else if (n === 2) {
        pushToolMessage(s, [{ id: 'tc-real-read', name: 'read_project_file', arguments: { path: 'error-notes.md' } }]);
      } else {
        pushTextMessage(s, '已核对日志并继续。');
      }
    });
    return s;
  };
  const h = await makeHarness(streamFn);
  await h.app.inject({ method: 'PUT', url: '/v1/admin/agent/planning-config', headers: h.headers, payload: { turnTimeoutMs: 8000, maxToolCallsPerTurn: 20 } });
  await writeFs(join(h.wsDir, 'error-notes.md'), '排障记录原文：\n' + rawErrorText + '\n以上内容仅作为资料引用。', 'utf8');
  try {
    const res = await h.runAndWait('测试截断恢复与日志读取互不干扰');
    assert.equal(res.turn.status, 'completed', JSON.stringify(res.turn));
    assert.ok(seenUserTexts.length >= 1, 'resume steering message sent');
    const directive = seenUserTexts[0];
    assert.ok(directive.includes('非文件工具'), 'directive must carry non-file tool hint');
    assert.ok(directive.includes('read_project_files'), 'directive names non-file tool');
    assert.ok(directive.includes('严禁 overwrite 覆盖'), 'file rule warns against overwriting already-written prefix');

    assert.ok(truncNonFileText.includes('系统已拦截未执行') && truncNonFileText.includes('read_project_files'), 'non-file synthetic result rewritten with tool name: ' + truncNonFileText);
    assert.ok(!truncNonFileText.includes('overwrite + append'), 'non-file note must NOT instruct overwrite+append: ' + truncNonFileText);
    assert.ok(truncFileText.includes('系统已拦截未执行') && truncFileText.includes('write_project_file') && truncFileText.includes('append'), 'file note includes segmented append hint: ' + truncFileText);

    assert.ok(realReadResultText.includes('was not executed') && realReadResultText.includes('output token limit'), 'successful read of file containing the error text is NEVER rewritten, got: ' + realReadResultText.slice(0, 200));
  } finally {
    await h.cleanup();
  }
});

test('archived shots are excluded from skill compilation and Skill Studio empty shotIds never widens to whole project', async () => {
  const { createProject } = await import('../dist/domain/projects.js');
  const { compileSkillPlan } = await import('../dist/domain/skill-compile.js');
  const { preflightSkillStudio } = await import('../dist/domain/skill-studio.js');
  const { listProjectSkills } = await import('../dist/domain/skills.js');
  const { randomUUID } = await import('node:crypto');
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  try {
    const now = new Date().toISOString();
    await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['u-arch', 'u_arch', 'ArchAdmin', 'hash', 'admin', 'active', now, now]);
    const admin = { userId: 'u-arch', username: 'u_arch', displayName: 'ArchAdmin', instanceRole: 'admin' };
    const proj = await createProject(db, admin, { name: '归档范围项目' });
    const liveId = randomUUID();
    const archId = randomUUID();
    await db.query("INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, NULL, NULL, 1, '有效镜头', '有效描述', NULL, NULL, 120, 'planned', 1, ?, ?, ?)", [liveId, proj.id, admin.userId, now, now]);
    await db.query("INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, NULL, NULL, 2, '已合并旧镜头', '归档描述', NULL, NULL, 120, 'archived', 1, ?, ?, ?)", [archId, proj.id, admin.userId, now, now]);

    const visible = await listProjectSkills(db, admin, proj.id);
    assert.ok(visible.skills.length > 0, 'builtin skill packages visible after seed migration');
    const usablePkg = visible.skills.some((s) => s.packageId === 'builtin.style') ? 'builtin.style' : visible.skills[0].packageId;

    // Explicit shotIds containing an archived id only compiles the live one.
    const compiled = await compileSkillPlan(db, admin, { projectId: proj.id, packageIds: [usablePkg], shotIds: [liveId, archId] });
    assert.deepEqual(compiled.shotIds, [liveId], 'archived shot never appears in compiled shotIds, got ' + JSON.stringify(compiled.shotIds));
    assert.equal(compiled.nodes.some((n) => n.shotId === archId), false, 'no node bound to archived shot');

    // Explicit shotIds containing ONLY archived ids resolves to 0 active shots and is refused, never widened.
    await assert.rejects(
      compileSkillPlan(db, admin, { projectId: proj.id, packageIds: [usablePkg], shotIds: [archId] }),
      (err) => err.details?.code === 'SHOT_RANGE_EMPTY' || err.details?.code === 'INPUT_MISSING',
    );

    // Skill Studio preflight with shotIds: [] must report SHOT_RANGE_EMPTY issue and ready:false, never price whole project.
    const pf = await preflightSkillStudio(db, admin, proj.id, { packageIds: [usablePkg], shotIds: [] });
    assert.equal(pf.ready, false);
    assert.equal(pf.quote, null);
    assert.ok(pf.issues.some((i) => i.code === 'SHOT_RANGE_EMPTY'), 'expected SHOT_RANGE_EMPTY issue, got ' + JSON.stringify(pf.issues));

    // Default (no shotIds) preflight ignores archived shots in node ranges.
    const pfAll = await preflightSkillStudio(db, admin, proj.id, { packageIds: [usablePkg] });
    if (pfAll.plan) {
      assert.equal(pfAll.plan.nodes.some((n) => n.shotId === archId), false, 'preflight plan excludes archived shot');
    }
  } finally {
    await db.close();
  }
});
