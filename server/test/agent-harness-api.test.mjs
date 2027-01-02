import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { bootstrap, bearer } from './helpers.mjs';

async function waitForTurn(app, headers, conversationId, turnId, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let cursor = null;
  const seen = [];
  while (Date.now() < deadline) {
    const query = cursor === null ? '' : '?after=' + encodeURIComponent(cursor);
    const res = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/events' + query, headers });
    assert.equal(res.statusCode, 200, res.body);
    const page = res.json();
    for (const event of page.events) { seen.push(event); cursor = event.id; }
    const mine = seen.filter((e) => e.turnId === turnId);
    if (mine.some((e) => ['turn_completed', 'turn_failed', 'turn_cancelled', 'planning_blocked'].includes(e.type))) return { events: mine, all: seen };
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('turn timeout: ' + JSON.stringify(seen.map((e) => ({ type: e.type, payload: e.payload })).slice(-8)));
}

test('HTTP harness flow: system prompt self-identity, model self-config tool, config confirmation card with password credential, skill-docs and generation-status route', async () => {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'brain-x', maxTokens: 4096 }] });
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-harness-api-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 11));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: faux.provider.streamSimple });
  const admin = await bootstrap(app);
  const headers = bearer(admin.token);
  try {
    const chRes = await app.inject({
      method: 'POST', url: '/v1/admin/channels', headers,
      payload: { name: '主脑渠道', protocol: 'openai_compatible', baseUrl: 'https://brain-main.example.com/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-brain-main-key-1234567890abcdef' },
    });
    assert.equal(chRes.statusCode, 201, chRes.body);
    const brainCh = chRes.json();
    const sel = await app.inject({ method: 'POST', url: '/v1/admin/agent/planning-config/select-model', headers, payload: { channelId: brainCh.id, modelId: 'brain-x' } });
    assert.equal(sel.statusCode, 200, sel.body);

    const projRes = await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: 'Harness API 项目', template: 'comic_drama' } });
    const projectId = projRes.json().id;
    const convRes = await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/conversations', headers, payload: { title: '自我认知与配置' } });
    assert.equal(convRes.statusCode, 201, convRes.body);
    const conversationId = convRes.json().id;

    const docs = await app.inject({ method: 'GET', url: '/v1/agent/skill-docs', headers });
    assert.equal(docs.statusCode, 200, docs.body);
    assert.equal(docs.json().skills.filter((s) => s.harnessBuiltin === true).length, 13);
    const oneSkill = await app.inject({ method: 'GET', url: '/v1/agent/skill-docs?packageId=builtin.pipeline-director', headers });
    assert.equal(oneSkill.statusCode, 200);
    assert.equal(oneSkill.json().skills.length, 1);

    const badStatus = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/generation-status', headers });
    assert.equal(badStatus.statusCode, 400, badStatus.body);

    let capturedSystemPrompt = '';
    faux.setResponses([
      (context) => {
        capturedSystemPrompt = typeof context.systemPrompt === 'string' ? context.systemPrompt : JSON.stringify(context.messages?.slice(0, 1) ?? '');
        return fauxAssistantMessage([fauxToolCall('get_agent_self_config', {}, { id: 'call-self-1' })]);
      },
      (context) => {
        const joined = JSON.stringify(context.messages ?? []);
        assert.ok(joined.includes('brain-x'), 'tool result fed back to model contains brain model id');
        return fauxAssistantMessage('我当前的大脑模型是 brain-x，来自「主脑渠道」（协议 openai_compatible）。');
      },
    ]);

    const send1 = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conversationId + '/messages', headers,
      payload: { clientMessageId: 'cm-h1', text: '你是什么模型？' },
    });
    assert.equal(send1.statusCode, 202, send1.body);
    const turn1 = await waitForTurn(app, headers, conversationId, send1.json().turn.id);
    assert.ok(turn1.events.some((e) => e.type === 'turn_completed'), JSON.stringify(turn1.events.map((e) => e.type)));
    assert.ok(capturedSystemPrompt.includes('brain-x'), 'system prompt contains brain model id');
    assert.ok(capturedSystemPrompt.includes('主脑渠道'), 'system prompt contains channel name');

    const newKey = 'sk-http-card-key-99998888777766665555';
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('configure_provider_channel', {
        name: '对话新增渠道', protocol: 'ark_video', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', region: 'cn', needApiKey: true,
      }, { id: 'call-cfg-1' })]),
      fauxAssistantMessage('已为你生成渠道配置确认卡，请在卡片密码框输入 API Key 后确认。'),
    ]);
    const send2 = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conversationId + '/messages', headers,
      payload: { clientMessageId: 'cm-h2', text: '帮我加一个火山方舟视频渠道' },
    });
    assert.equal(send2.statusCode, 202, send2.body);
    await waitForTurn(app, headers, conversationId, send2.json().turn.id);

    const actionsRes = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/actions', headers });
    assert.equal(actionsRes.statusCode, 200, actionsRes.body);
    const pendingCard = actionsRes.json().actions.find((a) => a.toolName === 'configure_provider_channel' && a.status === 'pending');
    assert.ok(pendingCard, 'expected pending configure_provider_channel action');
    assert.equal(pendingCard.args.needApiKey, true);

    const msgsRes = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/messages', headers });
    const assistantMsgs = msgsRes.json().messages.filter((m) => m.role === 'assistant');
    assert.ok(assistantMsgs.some((m) => Array.isArray(m.contentJson?.cards) && m.contentJson.cards.some((c) => c.actionId === pendingCard.id)));

    const approve = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conversationId + '/actions/' + pendingCard.id + '/decision',
      headers, payload: { decision: 'approve', credential: newKey },
    });
    assert.equal(approve.statusCode, 200, approve.body);
    assert.equal(approve.json().action.status, 'executed', approve.body);
    assert.ok(!approve.body.includes(newKey));

    const msgsAfter = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/messages', headers });
    assert.ok(!msgsAfter.body.includes(newKey), 'chat messages never contain API key');
    const chList = await app.inject({ method: 'GET', url: '/v1/admin/channels', headers });
    assert.equal(chList.statusCode, 200);
    assert.ok(!chList.body.includes(newKey), 'channel list never contains API key');
    assert.ok(chList.json().channels.some((c) => c.name === '对话新增渠道'));
  } finally {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
