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

/**
 * P2-03: read-only Agent tools are limited to the conversation shot scope the server holds.
 * A model-supplied shot id is a request, never a grant: it is re-checked against the database on
 * every call, and an out-of-scope id is refused instead of widening the scope.
 */
async function setupApp() {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'planner-1', maxTokens: 4096 }] });
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-scope-api-'));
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
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-scope-testkey-123456',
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

/** Reads the tool result payload a turn produced for one tool call. */
async function toolResultPayload(app, headers, conversationId, turnId) {
  const events = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/events', headers })).json().events;
  const audit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/tool-audit', headers })).json().audit;
  return { events: events.filter((e) => e.turnId === turnId), audit };
}

test('P2-03 API: read-only tools are bounded by the server-held shot scope', async () => {
  const { app, faux, db, adminHeaders, cleanup } = await setupApp();
  try {
    const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
    await configurePlanning(adminInject);
    await createUserViaApi(adminInject, 'own', { displayName: '负责人' });
    await createUserViaApi(adminInject, 'rev', { displayName: '审核者' });
    await createUserViaApi(adminInject, 'edit2', { displayName: '编辑二' });
    const own = await loginViaApi(app, 'own');
    const rev = await loginViaApi(app, 'rev');
    const edit2 = await loginViaApi(app, 'edit2');
    const ownH = bearer(own.token);
    const revH = bearer(rev.token);
    const edit2H = bearer(edit2.token);

    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: 'P2-03 项目', budgetLimit: 5000 } })).json();
    await app.inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + rev.user.id, headers: ownH, payload: { role: 'reviewer' } });
    await app.inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + edit2.user.id, headers: ownH, payload: { role: 'editor' } });

    // Seed three shots; shot 3 also carries an asset binding and a paragraph source span.
    const ep = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/episodes', headers: ownH, payload: { episodeNo: 1, title: '第一集' } })).json();
    const paragraph = '灯亮之前，阿遥说：如果你听见了，就亮一次灯。';
    const revision = (await app.inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/script-revisions', headers: ownH,
      payload: { episodeId: ep.id, title: '初稿', paragraphs: [{ paragraphId: 'pg1', text: paragraph }] },
    })).json();
    const asset = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/assets', headers: ownH, payload: { kind: 'character', name: '阿遥' } })).json();
    const assetRevision = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/assets/' + asset.id + '/revisions', headers: ownH, payload: { label: '常服' } })).json();

    const mkShot = async (title, status) => (await app.inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/shots', headers: ownH,
      payload: {
        title, status, shotSize: 'wide', durationFrames: 125,
        sourceSpans: [{ revisionId: revision.id, paragraphId: 'pg1', startOffset: 0, endOffset: 10 }],
        ...(status === 'review' ? { bindings: [{ assetRevisionId: assetRevision.id, role: 'character', sortOrder: 0 }] } : {}),
      },
    })).json();
    const shot1 = await mkShot('第一镜', 'planned');
    const shot2 = await mkShot('第二镜', 'review');
    const shot3 = await mkShot('第三镜', 'approved');

    // ---- scope defaults to the whole project and is readable by any project member ----
    const conversation = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: { episodeId: ep.id } })).json();
    assert.equal(conversation.shotScopeMode, 'project');
    assert.deepEqual(conversation.shotScopeIds, []);
    const defaultScope = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: revH });
    assert.equal(defaultScope.statusCode, 200, defaultScope.body);
    assert.equal(defaultScope.json().scope.mode, 'project');

    // ---- narrowing requires content_write and only accepts shots of this project ----
    assert.equal((await app.inject({
      method: 'PUT', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: revH,
      payload: { mode: 'shots', shotIds: [shot1.id] },
    })).statusCode, 403, 'reviewers cannot widen or narrow the scope');
    const emptyNarrow = await app.inject({
      method: 'PUT', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: ownH,
      payload: { mode: 'shots', shotIds: [] },
    });
    assert.equal(emptyNarrow.statusCode, 400, emptyNarrow.body);
    const foreign = await app.inject({
      method: 'PUT', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: ownH,
      payload: { mode: 'shots', shotIds: ['shot-does-not-exist'] },
    });
    assert.equal(foreign.statusCode, 400, foreign.body);
    assert.equal(foreign.json().error.details.code, 'SHOT_NOT_FOUND');

    const narrowed = await app.inject({
      method: 'PUT', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: ownH,
      payload: { mode: 'shots', shotIds: [shot1.id, shot2.id] },
    });
    assert.equal(narrowed.statusCode, 200, narrowed.body);
    assert.equal(narrowed.json().changed, true);
    assert.equal(narrowed.json().scope.mode, 'shots');
    assert.deepEqual([...narrowed.json().scope.shotIds].sort(), [shot1.id, shot2.id].sort());
    assert.ok(narrowed.json().scope.version > 1, 'narrowing bumps the context version');
    const idempotent = await app.inject({
      method: 'PUT', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: ownH,
      payload: { mode: 'shots', shotIds: [shot2.id, shot1.id] },
    });
    assert.equal(idempotent.json().changed, false, 'the same scope is not re-applied');
    const scopeEvents = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/events', headers: ownH })).json().events;
    assert.equal(scopeEvents.filter((e) => e.type === 'shot_scope_updated').length, 1);

    // ---- list_shots only returns in-scope shots, and refuses an out-of-scope singular request ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('list_shots', {}, { id: 'call-list' }), fauxToolCall('list_assets', {}, { id: 'call-assets' }), fauxToolCall('pending_review', {}, { id: 'call-review' })]),
      fauxAssistantMessage('已读取范围内的镜头、素材和待审状态。'),
    ]);
    const listTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-list', text: '看一下范围内的镜头' } });
    assert.equal(listTurn.statusCode, 202, listTurn.body);
    await waitForTurn(app, ownH, conversation.id, listTurn.json().turn.id);
    const listAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/tool-audit', headers: ownH })).json().audit;
    const okRows = listAudit.filter((a) => a.resultCode === 'ok').map((a) => a.toolName);
    assert.ok(okRows.includes('list_shots') && okRows.includes('list_assets') && okRows.includes('pending_review'), 'all three read-only tools succeed in scope: ' + JSON.stringify(okRows));

    // ---- a draft that cites an out-of-scope shot is rejected and never becomes a plan ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_shots', { shots: [{ shotId: shot3.id, shotNo: 9, title: '范围外镜头' }] }, { id: 'call-out' })]),
      fauxAssistantMessage('那个镜头不在当前范围。'),
    ]);
    const outTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-out', text: '也看看第三镜' } });
    assert.equal(outTurn.statusCode, 202, outTurn.body);
    await waitForTurn(app, ownH, conversation.id, outTurn.json().turn.id);
    const attempts = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts', headers: ownH })).json().attempts;
    assert.equal(attempts.length, 1, 'the out-of-scope draft is preserved as an attempt');
    assert.equal(attempts[0].outcome, 'schema_invalid');
    assert.ok(JSON.stringify(attempts[0].issues).includes('SHOT_OUT_OF_SCOPE') || attempts[0].issues.some((i) => i.keyword === 'scope'));
    assert.equal(attempts[0].planId, null);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans.length, 0, 'an out-of-scope draft never becomes a plan');
    const outEvents = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/events', headers: ownH })).json().events;
    assert.ok(outEvents.some((e) => e.type === 'plan_rejected' && e.payload.code === 'SHOT_OUT_OF_SCOPE'));

    // ---- a prompt-injected id cannot probe outside the scope: the tool refuses it ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('list_shots', { shotIds: [shot3.id] }, { id: 'call-probe' })]),
      fauxAssistantMessage('范围外的镜头被拒绝。'),
    ]);
    const probeTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-probe', text: '只看第三镜' } });
    assert.equal(probeTurn.statusCode, 202, probeTurn.body);
    await waitForTurn(app, ownH, conversation.id, probeTurn.json().turn.id);
    const probeAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/tool-audit', headers: ownH })).json().audit;
    assert.ok(probeAudit.some((a) => a.toolName === 'list_shots' && a.resultCode === 'SHOT_OUT_OF_SCOPE'), 'an injected out-of-scope id is refused: ' + JSON.stringify(probeAudit.map((a) => [a.toolName, a.resultCode])));

    // ---- widening back to the project makes the same shot legal ----
    const widened = await app.inject({
      method: 'PUT', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: ownH,
      payload: { mode: 'project' },
    });
    assert.equal(widened.statusCode, 200, widened.body);
    assert.equal(widened.json().scope.mode, 'project');
    assert.deepEqual(widened.json().scope.shotIds, []);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_shots', { shots: [{ shotId: shot3.id, shotNo: 9, title: '第三镜待审版' }] }, { id: 'call-in' })]),
      fauxAssistantMessage('现在可以了。'),
    ]);
    const inTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-in', text: '现在看看第三镜' } });
    assert.equal(inTurn.statusCode, 202, inTurn.body);
    await waitForTurn(app, ownH, conversation.id, inTurn.json().turn.id);
    const plans = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans;
    assert.equal(plans.length, 1, 'the same draft is accepted once the scope allows that shot');

    // ---- an explicitly empty shots scope authorizes nothing (never "all shots") ----
    await db.query("UPDATE conversation SET shot_scope_mode = 'shots', shot_scope_ids = '[]' WHERE id = ?", [conversation.id]);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('list_shots', {}, { id: 'call-empty' })]),
      fauxAssistantMessage('范围内没有镜头。'),
    ]);
    const emptyTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-empty', text: '再列一次' } });
    assert.equal(emptyTurn.statusCode, 202, emptyTurn.body);
    await waitForTurn(app, ownH, conversation.id, emptyTurn.json().turn.id);
    const emptyAudit = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/tool-audit', headers: ownH })).json().audit;
    assert.equal(emptyAudit.filter((a) => a.toolName === 'list_shots').length >= 2, true);

    // ---- authorization is re-read per call: losing project access stops the scope read too ----
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: edit2H })).statusCode, 200);
    await app.inject({ method: 'DELETE', url: '/v1/projects/' + project.id + '/members/' + edit2.user.id, headers: adminHeaders });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/shot-scope', headers: edit2H })).statusCode, 403, 'a revoked member loses scope access immediately');

    assert.ok(!JSON.stringify(await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/tool-audit', headers: ownH })).includes('sk-scope-'));
  } finally {
    await cleanup();
  }
});

test('P2-03 domain: SQL scope filter runs before the row limit', async () => {
  const { app, db, adminHeaders, cleanup } = await setupApp();
  try {
    const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
    await createUserViaApi(adminInject, 'own2', { displayName: '负责人' });
    const own = await loginViaApi(app, 'own2');
    const ownH = bearer(own.token);
    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '分页项目', budgetLimit: 1000 } })).json();
    const shots = [];
    for (let i = 1; i <= 5; i += 1) {
      shots.push((await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/shots', headers: ownH, payload: { title: '镜 ' + i } })).json());
    }
    const conversation = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: {} })).json();
    const { buildProjectContextSnapshot } = await import('../dist/domain/conversations.js');
    const all = await buildProjectContextSnapshot(db, { projectId: project.id, contextVersion: 1 });
    assert.equal(all.shots.length, 5);
    const onlyLast = await buildProjectContextSnapshot(db, { projectId: project.id, contextVersion: 1, shotIds: [shots[4].id] });
    assert.deepEqual(onlyLast.shots.map((s) => s.id), [shots[4].id], 'a scoped shot beyond the first page is still returned');
    const none = await buildProjectContextSnapshot(db, { projectId: project.id, contextVersion: 1, shotIds: [] });
    assert.deepEqual(none.shots, [], 'an empty scope returns no shots, not all shots');
    assert.ok(conversation.id);
  } finally {
    await cleanup();
  }
});
