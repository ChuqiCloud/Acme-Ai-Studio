import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { bootstrap, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

/** P2-10 in the Agent loop: the compile tool is read-only and bounded by the server-held scope. */
async function setupApp() {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'planner-1', maxTokens: 4096 }] });
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-compile-api-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 9));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: faux.provider.streamSimple });
  const admin = await bootstrap(app);
  const adminHeaders = bearer(admin.token);
  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { faux, app, db, adminHeaders, cleanup };
}

async function configurePlanning(adminInject) {
  const ch = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'plan-ch', protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn',
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-compile-testkey-123456',
    },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channel = ch.json();
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
    payload: { modelId: 'planner-1', modelVersion: 'v1', operation: 'text.chat', region: 'cn', documentationUrl: 'https://docs.example.com/p', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'planner-1:v1:text.chat', channelId: channel.id, region: 'cn' } })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/channels/' + channel.id + '/rates', payload: { version: 'v1', currency: 'CNY', items: [{ operation: 'text.chat', unit: 'token', unitAmount: 2, minimumCharge: 5 }] } })).statusCode, 201);
  const cfg = await adminInject({
    method: 'PUT', url: '/v1/admin/agent/planning-config',
    payload: { channelId: channel.id, modelId: 'planner-1', modelVersion: 'v1', region: 'cn', operation: 'text.chat', conversationCostLimitMinor: 500, turnCostLimitMinor: 100, maxOutputTokens: 512, turnTimeoutMs: 5000 },
  });
  assert.equal(cfg.statusCode, 200, cfg.body);
}

async function waitForTurn(app, headers, conversationId, turnId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/events', headers });
    const mine = res.json().events.filter((e) => e.turnId === turnId);
    if (mine.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled')) return mine;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('turn did not finish');
}

test('P2-10 Agent: compile_skill_plan is read-only and refuses shots outside the conversation scope', async () => {
  const { app, faux, db, adminHeaders, cleanup } = await setupApp();
  try {
    const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
    await configurePlanning(adminInject);
    await createUserViaApi(adminInject, 'own', { displayName: '负责人' });
    const own = await loginViaApi(app, 'own');
    const ownH = bearer(own.token);
    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: 'P2-10 项目', budgetLimit: 5000 } })).json();
    const ep = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/episodes', headers: ownH, payload: { episodeNo: 1, title: '第一集' } })).json();
    const shot1 = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', headers: ownH, payload: { title: '第一镜', episodeId: ep.id } })).json();
    const shot2 = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', headers: ownH, payload: { title: '第二镜', episodeId: ep.id } })).json();

    // Narrow the conversation to shot 1 only.
    const conversation = (await app.inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH,
      payload: { episodeId: ep.id, shotScopeMode: 'shots', shotScopeIds: [shot1.id] },
    })).json();
    assert.deepEqual(conversation.shotScopeIds, [shot1.id]);

    // 1. Asking to compile for the whole project is clipped to the server-held scope, not widened.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('compile_skill_plan', { packageIds: ['builtin.board'] }, { id: 'call-compile' })]),
      fauxAssistantMessage('已经按当前镜头范围编译。'),
    ]);
    const turn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-compile', text: '编译分镜流程' } });
    assert.equal(turn.statusCode, 202, turn.body);
    await waitForTurn(app, ownH, conversation.id, turn.json().turn.id);
    const audit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/tool-audit', headers: ownH })).json().audit;
    const compileCall = audit.find((a) => a.toolName === 'compile_skill_plan');
    assert.ok(compileCall, 'compile tool is audited: ' + JSON.stringify(audit.map((a) => [a.toolName, a.resultCode])));
    assert.equal(compileCall.resultCode, 'ok');
    // The tool was allowed to run but must not have created a plan, reserved budget or written a draft.
    const plans = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans;
    assert.equal(plans.length, 0, 'compiling a skill graph is not a draft and creates no conversation plan');
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/budget', headers: ownH })).json();
    assert.equal(budget.held, 0, 'compiling never reserves budget');

    // 2. Asking for a shot outside the scope is refused, not silently dropped.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('compile_skill_plan', { packageIds: ['builtin.board'], shotIds: [shot2.id] }, { id: 'call-out' })]),
      fauxAssistantMessage('范围外的镜头不能编译。'),
    ]);
    const outTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-out', text: '也编译第二镜' } });
    assert.equal(outTurn.statusCode, 202, outTurn.body);
    await waitForTurn(app, ownH, conversation.id, outTurn.json().turn.id);
    const audit2 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/tool-audit', headers: ownH })).json().audit;
    assert.ok(audit2.some((a) => a.toolName === 'compile_skill_plan' && a.resultCode === 'SHOT_OUT_OF_SCOPE'), JSON.stringify(audit2.map((a) => [a.toolName, a.resultCode])));

    assert.ok(!JSON.stringify(audit2).includes('sk-compile-'), 'the planning credential never reaches an audit row');
    const listing = (await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/skills', headers: ownH })).json();
    assert.ok(listing.skills.some((s) => s.packageId === 'builtin.board'));
  } finally {
    await cleanup();
  }
});
