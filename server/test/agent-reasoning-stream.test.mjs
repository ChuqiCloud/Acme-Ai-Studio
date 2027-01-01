import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { createSecretBox } from '../dist/secrets.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { buildApp } from '../dist/app.js';
import {
  modelSupportsReasoningEffort,
  isReasoningUnsupportedError,
  createDefaultPlanningStreamFn,
  buildPlanningModel,
  planningApiForProtocol,
} from '../dist/domain/agent.js';
import { createChannel, createCapability, publishRateVersion } from '../dist/domain/channels.js';
import { selectAgentModel } from '../dist/domain/agent-model-setup.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function sseResponse(chunks) {
  const body = chunks.map((c) => 'data: ' + JSON.stringify(c)).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function chunkDelta(delta, finishReason = null) {
  return { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'deepseek-flash', choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

test('reasoning model detection and unsupported-param classifier stay conservative', () => {
  assert.equal(modelSupportsReasoningEffort('deepseek-flash'), true);
  assert.equal(modelSupportsReasoningEffort('deepseek-reasoner'), true);
  assert.equal(modelSupportsReasoningEffort('deepseek-v3.2'), true);
  assert.equal(modelSupportsReasoningEffort('deepseek-chat'), false);
  assert.equal(modelSupportsReasoningEffort('gpt-4o-mini'), false);
  assert.equal(isReasoningUnsupportedError('400 Unknown parameter: reasoning_effort'), true);
  assert.equal(isReasoningUnsupportedError('reasoning is not supported by this model'), true);
  assert.equal(isReasoningUnsupportedError('401 invalid api key'), false);
  assert.equal(isReasoningUnsupportedError('upstream reasoning stream timed out after 60s'), false);
});

test('createDefaultPlanningStreamFn passes reasoning_effort=low for deepseek-flash and falls back cleanly if gateway rejects it', async () => {
  const fakeRoute = (modelId) => ({
    routeId: modelId + ':default:text.chat',
    credential: 'sk-dummy-test-key-123456',
    rateVersion: 'v1', currency: 'CNY', region: 'cn', zone: 'external',
    resolution: {
      capability: { modelId, modelVersion: 'default', region: 'cn', operation: 'text.chat' },
      channel: { id: 'ch1', baseUrl: 'https://gateway.test/v1', protocol: 'openai_compatible', zone: 'external' },
    },
  });
  const origFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      bodies.push(parsed);
      if (parsed.model === 'deepseek-flash' && parsed.reasoning_effort) {
        return new Response(JSON.stringify({ error: { message: '400 Unknown parameter: reasoning_effort is not supported' } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return sseResponse([
        chunkDelta({ role: 'assistant' }),
        chunkDelta({ reasoning_content: '先想一想。' }),
        chunkDelta({ content: '答案是 391。' }),
        chunkDelta({}, 'stop'),
      ]);
    };
    const model = buildPlanningModel(fakeRoute('deepseek-flash'), planningApiForProtocol('openai_compatible'), 512);
    const streamFn = createDefaultPlanningStreamFn({ route: fakeRoute('deepseek-flash'), maxOutputTokens: 512, sessionId: 's-test' });
    const out = await streamFn(model, { systemPrompt: 'test', messages: [{ role: 'user', content: '17*23=?', timestamp: Date.now() }], tools: [] }, { apiKey: 'sk-dummy-test-key-123456' });
    let thinking = '', text = '';
    for await (const ev of out) {
      if (ev.type === 'thinking_delta') thinking += ev.delta;
      if (ev.type === 'text_delta') text += ev.delta;
    }
    const final = await out.result();
    assert.equal(final.stopReason, 'stop', 'stream must succeed after fallback: ' + String(final.errorMessage));
    assert.equal(bodies.length, 2, 'first attempt with reasoning_effort, second attempt without');
    assert.equal(bodies[0].reasoning_effort, 'low');
    assert.equal(bodies[1].reasoning_effort, undefined);
    assert.equal(text, '答案是 391。');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('createDefaultPlanningStreamFn streams reasoning_content live for deepseek-flash when accepted', async () => {
  const route = {
    routeId: 'deepseek-flash:default:text.chat', credential: 'sk-dummy-test-key-123456', rateVersion: 'v1', currency: 'CNY', region: 'cn', zone: 'external',
    resolution: { capability: { modelId: 'deepseek-flash', modelVersion: 'default', region: 'cn', operation: 'text.chat' }, channel: { id: 'ch1', baseUrl: 'https://gateway.test/v1', protocol: 'openai_compatible', zone: 'external' } },
  };
  const origFetch = globalThis.fetch;
  let seenBody = null;
  try {
    globalThis.fetch = async (_url, init) => {
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      return sseResponse([
        chunkDelta({ role: 'assistant' }),
        chunkDelta({ reasoning_content: '用户问 17*23，' }),
        chunkDelta({ reasoning_content: '可以拆成 17*20+17*3。' }),
        chunkDelta({ content: '391' }),
        chunkDelta({}, 'stop'),
      ]);
    };
    const model = buildPlanningModel(route, planningApiForProtocol('openai_compatible'), 512);
    const streamFn = createDefaultPlanningStreamFn({ route, maxOutputTokens: 512, sessionId: 's-live' });
    const out = await streamFn(model, { systemPrompt: 'test', messages: [{ role: 'user', content: '17*23=?', timestamp: Date.now() }], tools: [] }, { apiKey: 'sk-dummy-test-key-123456' });
    let thinking = '', text = '';
    for await (const ev of out) {
      if (ev.type === 'thinking_delta') thinking += ev.delta;
      if (ev.type === 'text_delta') text += ev.delta;
    }
    assert.equal(seenBody.reasoning_effort, 'low');
    assert.equal(thinking, '用户问 17*23，可以拆成 17*20+17*3。');
    assert.equal(text, '391');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('runPlanningTurn emits ordered reasoning_delta events and persists reasoning + toolTrace on the assistant message', async () => {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-rsn-media-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 7));
  let step = 0;
  const streamFn = () => {
    step += 1;
    const current = step;
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const blocks = current === 1
        ? [{ type: 'thinking', thinking: '需要先读取项目里有哪些资产。' }, { type: 'toolCall', id: 'call_rsn_1', name: 'list_assets', arguments: {} }]
        : [{ type: 'thinking', thinking: '拿到结果了，整理一下回复。' }, fauxText('项目里目前有 0 个资产。')];
      const msg = fauxAssistantMessage(blocks, { stopReason: current === 1 ? 'toolUse' : 'stop' });
      s.push({ type: 'start', partial: msg });
      let idx = 0;
      for (const b of blocks) {
        if (b.type === 'thinking') {
          s.push({ type: 'thinking_start', contentIndex: idx, partial: msg });
          s.push({ type: 'thinking_delta', contentIndex: idx, delta: b.thinking, partial: msg });
          s.push({ type: 'thinking_end', contentIndex: idx, content: b.thinking, partial: msg });
        } else if (b.type === 'text') {
          s.push({ type: 'text_start', contentIndex: idx, partial: msg });
          s.push({ type: 'text_delta', contentIndex: idx, delta: b.text, partial: msg });
          s.push({ type: 'text_end', contentIndex: idx, content: b.text, partial: msg });
        }
        idx += 1;
      }
      s.push({ type: 'done', reason: current === 1 ? 'toolUse' : 'stop', message: msg });
      s.end(msg);
    });
    return s;
  };
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: streamFn });
  try {
    const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'admin', password: 'admin-password-123', displayName: 'Admin' } });
    const headers = { authorization: 'Bearer ' + boot.json().token };
    await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
    const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '推理测试', template: 'brand_film', budgetLimit: 1000 } })).json();
    const adminActor = { userId: boot.json().user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
    const ch = await createChannel(db, adminActor, secretBox, { name: 'DS-Test', protocol: 'openai_compatible', baseUrl: 'https://ds.test.local', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-valid-test-key-123456' });
    await publishRateVersion(db, adminActor, ch.id, { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', variant: 'default', unitAmount: 1, minimumCharge: 0, spec: {} }] });
    await createCapability(db, adminActor, ch.id, { modelId: 'deepseek-flash', modelVersion: 'default', operation: 'text.chat', region: 'cn', status: 'enabled', documentationUrl: 'https://ds.test.local/docs', lastVerifiedAt: new Date().toISOString(), passedTests: ['text.chat'], limits: {} });
    await selectAgentModel(db, adminActor, { channelId: ch.id, modelId: 'deepseek-flash' });
    const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '推理会话' } })).json();
    const sent = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { text: '查一下资产', clientMessageId: 'cm-rsn-1' } });
    assert.equal(sent.statusCode, 202);
    const turnId = sent.json().turn.id;
    let finished = null;
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const ev = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/events?afterSeq=0&limit=500', headers })).json();
      if (ev.events.some((e) => e.turnId === turnId && e.type === 'turn_completed')) { finished = ev; break; }
    }
    assert.ok(finished, 'turn must complete');
    const mine = finished.events.filter((e) => e.turnId === turnId);
    const types = mine.map((e) => e.type);
    const firstTextIdx = types.indexOf('text_delta');
    const rsnBeforeText = types.filter((t, i) => t === 'reasoning_delta' && i < firstTextIdx);
    assert.ok(rsnBeforeText.length >= 2, 'reasoning_delta events emitted before text, got: ' + types.join(','));
    const reasoningText = mine.filter((e) => e.type === 'reasoning_delta').map((e) => e.payload.delta).join('');
    assert.equal(reasoningText, '需要先读取项目里有哪些资产。拿到结果了，整理一下回复。');
    assert.ok(types.indexOf('tool_call') < types.indexOf('tool_result'));
    const msgs = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/messages', headers })).json().messages;
    const am = msgs.find((m) => m.role === 'assistant' && m.turnId === turnId);
    assert.ok(am, 'assistant message persisted');
    assert.equal(am.content, '项目里目前有 0 个资产。');
    assert.equal(am.contentJson.reasoning, '需要先读取项目里有哪些资产。拿到结果了，整理一下回复。');
    assert.ok(Array.isArray(am.contentJson.toolTrace));
    assert.equal(am.contentJson.toolTrace.length, 1);
    assert.equal(am.contentJson.toolTrace[0].toolName, 'list_assets');
    assert.equal(am.contentJson.toolTrace[0].isError, false);
  } finally {
    await app.close();
    await db.close();
    await rm(mediaDir, { recursive: true, force: true });
  }
});
