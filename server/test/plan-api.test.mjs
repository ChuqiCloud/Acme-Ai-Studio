import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { bootstrap, bearer, createUserViaApi, loginViaApi } from './helpers.mjs';

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

/**
 * Wraps a scripted response so a tool call's arguments can be emitted as broken raw JSON, the way
 * a real provider streams truncated arguments. The stream reports the text verbatim.
 */
function rawArgumentsStream(inner, script) {
  return (model, context, options) => {
    if (!script.raw) return inner(model, context, options);
    const raw = script.raw;
    script.raw = null;
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const message = fauxAssistantMessage([
        fauxToolCall(script.toolName, {}, { id: script.callId ?? 'call-raw' }),
      ]);
      message.content[0] = {
        type: 'toolCall', id: script.callId ?? 'call-raw', name: script.toolName,
        arguments: {}, argumentsError: raw,
      };
      const base = { ...message, content: [] , stopReason: 'toolUse' };
      stream.push({ type: 'start', partial: base });
      stream.push({ type: 'done', reason: 'toolUse', message });
      stream.end(message);
    })();
    void options;
    return stream;
  };
}

async function setupApp() {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'planner-1', maxTokens: 4096 }] });
  const rawScript = { raw: null, toolName: '', callId: 'call-raw' };
  const streamFn = (model, context, options) => {
    if (rawScript.raw !== null) return rawArgumentsStream(faux.provider.streamSimple, rawScript)(model, context, options);
    return faux.provider.streamSimple(model, context, options);
  };
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(tmpdir(), 'acme-plan-api-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 9));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: streamFn });
  const admin = await bootstrap(app);
  const adminHeaders = bearer(admin.token);
  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  };
  return { faux, rawScript, app, adminHeaders, db, cleanup };
}

async function configurePlanning(adminInject) {
  const ch = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'plan-ch', protocol: 'mock_vendor', baseUrl: 'https://planner.example.com', region: 'cn',
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-plan-testkey-123456',
    },
  });
  assert.equal(ch.statusCode, 201, ch.body);
  const channel = ch.json();
  const cap = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + channel.id + '/capabilities',
    payload: { modelId: 'planner-1', modelVersion: 'v1', operation: 'text.chat', region: 'cn', documentationUrl: 'https://docs.example.com/p', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  assert.equal(cap.statusCode, 201, cap.body);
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
    const events = res.json().events;
    const mine = events.filter((e) => e.turnId === turnId);
    if (mine.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled')) return mine;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('turn did not finish');
}

test('P2-02 API: invalid JSON keeps a preserved draft with hints, locked text cannot be rewritten, valid drafts are not displaced', async () => {
  const ctx = await setupApp();
  const { app, faux, rawScript, adminHeaders, cleanup } = ctx;
  try {
    const adminInject = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
    await configurePlanning(adminInject);
    await createUserViaApi(adminInject, 'own', { displayName: '负责人' });
    await createUserViaApi(adminInject, 'rev', { displayName: '审核者' });
    const own = await loginViaApi(app, 'own');
    const rev = await loginViaApi(app, 'rev');
    const ownH = bearer(own.token);
    const revH = bearer(rev.token);

    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: 'P2-02 项目', budgetLimit: 5000 } })).json();
    await app.inject({ method: 'PUT', url: '/v1/projects/' + project.id + '/members/' + rev.user.id, headers: ownH, payload: { role: 'reviewer' } });

    // seed an episode + script revision so locked spans can be derived from stored text
    const ep = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/episodes', headers: ownH, payload: { episodeNo: 1, title: '第一集' } });
    assert.equal(ep.statusCode, 201, ep.body);
    const paragraph = '灯亮之前，阿遥说：如果你听见了，就亮一次灯。';
    const revRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + project.id + '/script-revisions', headers: ownH,
      payload: { episodeId: ep.json().id, title: '初稿', paragraphs: [{ paragraphId: 'pg1', text: paragraph }] },
    });
    assert.equal(revRes.statusCode, 201, revRes.body);
    const revision = revRes.json();
    const conversation = (await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/conversations', headers: ownH, payload: { episodeId: ep.json().id } })).json();

    // ---- locking requires content_write and refuses invented text ----
    const dialogue = '如果你听见了，就亮一次灯';
    const start = paragraph.indexOf(dialogue);
    const end = start + dialogue.length;
    const spanBody = { revisionId: revision.id, paragraphId: 'pg1', startOffset: start, endOffset: end, kind: 'dialogue' };
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/locked-spans', headers: revH, payload: spanBody })).statusCode, 403);
    const badLock = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/locked-spans', headers: ownH, payload: { ...spanBody, excerpt: '自己编的台词' } });
    assert.equal(badLock.statusCode, 400, badLock.body);
    assert.equal(badLock.json().error.details.code, 'LOCK_EXCERPT_MISMATCH');
    const lockRes = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/locked-spans', headers: ownH, payload: spanBody });
    assert.equal(lockRes.statusCode, 201, lockRes.body);
    assert.equal(lockRes.json().excerpt, dialogue);
    const factRes = await app.inject({ method: 'POST', url: '/v1/projects/' + project.id + '/locked-facts', headers: ownH, payload: { label: 'slogan', value: '听见就亮灯', source: '品牌手册' } });
    assert.equal(factRes.statusCode, 201, factRes.body);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + project.id + '/locked-spans?revisionId=' + revision.id, headers: revH })).json().spans.length, 1);

    // ---- draft tool: invalid JSON is preserved with a repair hint and creates no plan ----
    rawScript.raw = '{"paragraphs":[{"text":"未闭合';
    rawScript.toolName = 'draft_script_revision';
    rawScript.callId = 'call-bad';
    faux.setResponses([fauxAssistantMessage('草案 JSON 不完整。')]);
    const badTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-bad', text: '写一版脚本草案' } });
    assert.equal(badTurn.statusCode, 202, badTurn.body);
    await waitForTurn(app, ownH, conversation.id, badTurn.json().turn.id);

    const attempts1 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts', headers: ownH })).json().attempts;
    assert.equal(attempts1.length, 1, 'the invalid draft must be preserved as an attempt');
    assert.equal(attempts1[0].outcome, 'invalid_json');
    assert.equal(attempts1[0].rawDraft, '{"paragraphs":[{"text":"未闭合');
    assert.ok(attempts1[0].repairHints.length >= 1);
    assert.equal(attempts1[0].planId, null);
    const eventsAfterBad = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/events', headers: ownH })).json().events;
    assert.ok(eventsAfterBad.some((e) => e.type === 'plan_rejected' && e.payload.code === 'DRAFT_INVALID_JSON'));
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans.length, 0, 'a broken draft never becomes a plan');

    // ---- a valid draft succeeds ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_shots', { shots: [{ shotNo: 1, title: '灯塔远景', shotSize: 'wide', durationFrames: 72 }] }, { id: 'call-ok' })]),
      fauxAssistantMessage('已生成一版镜头草案。'),
    ]);
    const okTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-ok', text: '给一版镜头草案' } });
    assert.equal(okTurn.statusCode, 202, okTurn.body);
    await waitForTurn(app, ownH, conversation.id, okTurn.json().turn.id);
    const plansAfterOk = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans;
    assert.equal(plansAfterOk.length, 1);
    assert.equal(plansAfterOk[0].status, 'draft');
    assert.equal(plansAfterOk[0].content.shots[0].shotNo, 1);

    // ---- a later invalid draft must not supersede the valid draft ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('propose_shots', { shots: [{ shotNo: 1, title: 'A' }, { shotNo: 1, title: 'B' }] }, { id: 'call-dup' })]),
      fauxAssistantMessage('镜序重复了，需要修正。'),
    ]);
    const dupTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-dup', text: '再给一版' } });
    assert.equal(dupTurn.statusCode, 202, dupTurn.body);
    await waitForTurn(app, ownH, conversation.id, dupTurn.json().turn.id);
    const plansStill = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans;
    assert.equal(plansStill.length, 1, 'an invalid draft must not create or supersede a plan');
    assert.equal(plansStill[0].status, 'draft');
    const attempts2 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts?outcome=schema_invalid', headers: ownH })).json().attempts;
    assert.equal(attempts2.length, 1);
    assert.ok(attempts2[0].issues.some((i) => i.keyword === 'uniqueItems'));
    assert.match(attempts2[0].repairHints[0], /镜序/);

    // ---- rewriting the locked dialogue is rejected with a diff and preserved ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('draft_script_revision', {
        paragraphs: [{ text: '灯亮之前，阿遥说：要是你听见了，就闪一下灯。', source: { revisionId: revision.id, paragraphId: 'pg1', startOffset: start, endOffset: end } }],
      }, { id: 'call-locked' })]),
      fauxAssistantMessage('锁定台词不能改写。'),
    ]);
    const lockedTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-locked', text: '改一下语气' } });
    assert.equal(lockedTurn.statusCode, 202, lockedTurn.body);
    await waitForTurn(app, ownH, conversation.id, lockedTurn.json().turn.id);
    const lockedAttempts = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts?outcome=locked_content_modified', headers: ownH })).json().attempts;
    assert.equal(lockedAttempts.length, 1, 'the rewritten draft is preserved, not silently dropped');
    assert.ok(lockedAttempts[0].issues.length >= 1);
    assert.match(JSON.stringify(lockedAttempts[0].issues), /不能由模型自动改写/);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/plans', headers: ownH })).json().plans.length, 1);

    // ---- rewriting locked ad copy is rejected too ----
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('draft_script_revision', {
        paragraphs: [{ text: paragraph, source: { revisionId: revision.id, paragraphId: 'pg1', startOffset: start, endOffset: end } }],
        facts: [{ label: 'slogan', value: '听见就关灯' }],
      }, { id: 'call-fact' })]),
      fauxAssistantMessage('广告事实被改动了。'),
    ]);
    const factTurn = await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/messages', headers: ownH, payload: { clientMessageId: 'cm-fact', text: '改一下口号' } });
    assert.equal(factTurn.statusCode, 202, factTurn.body);
    await waitForTurn(app, ownH, conversation.id, factTurn.json().turn.id);
    const factAttempts = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts?outcome=locked_content_modified', headers: ownH })).json().attempts;
    assert.equal(factAttempts.length, 2);
    assert.ok(factAttempts.some((a) => JSON.stringify(a.issues).includes('广告原文与已确认事实')));

    // ---- the validation endpoint works on a raw payload and preserves rejected JSON ----
    const validateBad = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conversation.id + '/draft-validation', headers: ownH,
      payload: { kind: 'shot_inputs', raw: 'not json {' },
    });
    assert.equal(validateBad.statusCode, 200, validateBad.body);
    assert.equal(validateBad.json().valid, false);
    assert.equal(validateBad.json().outcome, 'invalid_json');
    assert.equal(validateBad.json().attempt.rawDraft, 'not json {');
    const validateGood = await app.inject({
      method: 'POST', url: '/v1/conversations/' + conversation.id + '/draft-validation', headers: ownH,
      payload: { kind: 'shot_inputs', draft: { items: [{ shotId: 'shot03', revision: 8, operation: 'video.image', routeVersion: 'studio-video-A-3', inputs: [{ role: 'first_frame', assetRevision: 'board03-v2' }], targetFrames: 125, fps: [25, 1], aspect: '16:9', resolution: '720p', candidates: 1 }] } },
    });
    assert.equal(validateGood.statusCode, 200, validateGood.body);
    assert.equal(validateGood.json().valid, true);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/conversations/' + conversation.id + '/draft-validation', headers: revH, payload: { kind: 'shots', raw: '{' } })).statusCode, 200, 'reviewers may validate drafts read-only');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts', headers: bearer('nope') })).statusCode, 401);
    const allAttempts = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conversation.id + '/draft-attempts', headers: ownH })).json().attempts;
    assert.ok(allAttempts.length >= 6);
    assert.ok(!JSON.stringify(allAttempts).includes('sk-plan-'));
  } finally {
    await cleanup();
  }
});
