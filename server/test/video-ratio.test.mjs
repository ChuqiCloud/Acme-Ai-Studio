import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setupAuthedApp } from './helpers.mjs';
import { createGrokVideoAdapter, createArkVideoAdapter } from '../dist/adapters/video.js';
import { normalizeVideoRatio, resolveVideoRatio, withArkRatioPrompt } from '../dist/domain/video-ratio.js';
import { buildPlanningTools } from '../dist/domain/agent.js';
import { createConversation } from '../dist/domain/conversations.js';
import { createActionRequest, runPaidGeneration } from '../dist/domain/agent-actions.js';
import { preparePayloadForChannelAdapter } from '../dist/domain/media-transfer.js';
import { retryGenerationTargets } from '../dist/domain/generation-ops.js';
import { getJobRecord, enqueueJob } from '../dist/domain/jobs.js';
import { JobWorker } from '../dist/domain/worker.js';
import { createChannel, createCapability, publishRateVersion } from '../dist/domain/channels.js';
import { classifyRoute } from '../dist/domain/egress.js';

test('video ratio normalization: allowed values, priority and invalid rejection', () => {
  assert.equal(normalizeVideoRatio('16:9'), '16:9');
  assert.equal(normalizeVideoRatio(' 9:16 '), '9:16');
  assert.equal(normalizeVideoRatio('ADAPTIVE'), 'adaptive');
  assert.equal(normalizeVideoRatio('4:7'), null);
  assert.equal(normalizeVideoRatio(''), null);
  assert.equal(normalizeVideoRatio(16), null);

  assert.equal(resolveVideoRatio('9:16', '16:9'), '9:16');
  assert.equal(resolveVideoRatio(undefined, '16:9'), '16:9');
  assert.equal(resolveVideoRatio(undefined, '9:16'), '9:16');
  assert.equal(resolveVideoRatio('', '1:1'), '1:1');
  assert.equal(resolveVideoRatio(undefined, undefined), '16:9');
  assert.equal(resolveVideoRatio(undefined, '4:7'), '16:9');
  assert.throws(() => resolveVideoRatio('4:7', '16:9'), /不支持的视频画幅/);

  assert.equal(withArkRatioPrompt('镜头推进', '16:9'), '镜头推进 --ratio 16:9');
  assert.equal(withArkRatioPrompt('镜头推进 --ratio 9:16', '16:9'), '镜头推进 --ratio 9:16');
  assert.equal(withArkRatioPrompt('镜头推进', 'adaptive'), '镜头推进');
});

function fakeResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function createVideoChannel(ctx, protocol, baseUrl, modelId, ratio) {
  const { db, secretBox, admin } = ctx;
  const actor = { userId: admin.user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' };
  const region = protocol === 'xai_video' ? 'us' : 'cn';
  const ch = await createChannel(db, actor, secretBox, {
    name: 'ch-' + protocol + '-' + Math.random().toString(36).slice(2, 7),
    protocol, baseUrl, region, concurrencyLimit: 4, rateLimitPerMinute: 100,
    apiKey: 'sk-video-ratio-test-key-123456',
  });
  await publishRateVersion(db, actor, ch.id, {
    version: 'v1', currency: 'USD',
    items: [{ operation: 'video.generate', unit: 'second', unitAmount: 10, minimumCharge: 0, spec: {} }],
  });
  for (const operation of ['video.generate', 'video.firstFrame']) {
    await createCapability(db, actor, ch.id, {
      modelId, modelVersion: 'default', operation, region, status: 'enabled',
      documentationUrl: baseUrl, lastVerifiedAt: new Date().toISOString(), passedTests: [operation], limits: {},
    });
    await classifyRoute(db, actor, { routeId: modelId + ':default:' + operation, channelId: ch.id, region });
  }
  void ratio;
  return { ch, actor, region, modelId };
}

test('Grok and Ark adapters send structured ratio to upstream (never conflicting aspect_ratio)', async () => {
  const ctx = await setupAuthedApp();
  try {
    const { db, secretBox } = ctx;
    const ch = await createVideoChannel(ctx, 'xai_video', 'https://fake-grok.local/v1', 'h3-movie-enhance-768p');
    const sentBodies = [];
    const fakeFetch = async (url, init) => {
      sentBodies.push({ url: String(url), body: JSON.parse(init.body) });
      return fakeResponse(202, { request_id: 'req-ratio-1' });
    };
    const adapter = createGrokVideoAdapter({ database: db, secretBox, fetchImpl: fakeFetch });

    await adapter.submit({ id: 'j1', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: ch.modelId, prompt: '横屏', durationSeconds: 5, ratio: '16:9' } });
    assert.equal(sentBodies[0].body.ratio, '16:9');
    assert.equal('aspect_ratio' in sentBodies[0].body, false);

    await adapter.submit({ id: 'j2', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: ch.modelId, prompt: '竖屏 16:9', durationSeconds: 5, ratio: '9:16' } });
    assert.equal(sentBodies[1].body.ratio, '9:16');

    // Alias aspectRatio and projectAspect fallback when payload.ratio missing.
    await adapter.submit({ id: 'j3', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: ch.modelId, prompt: '别名', aspectRatio: '4:3' } });
    assert.equal(sentBodies[2].body.ratio, '4:3');
    await adapter.submit({ id: 'j4', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: ch.modelId, prompt: '项目兜底', projectAspect: '21:9' } });
    assert.equal(sentBodies[3].body.ratio, '21:9');
    // Bare job without ratio never leaves ratio undefined (upstream would default to adaptive 4:7).
    await adapter.submit({ id: 'j5', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: ch.modelId, prompt: '无参数' } });
    assert.equal(sentBodies[4].body.ratio, '16:9');

    // Ark prompt-level --ratio when ratio is explicitly on payload, untouched otherwise.
    const arkSent = [];
    const arkAdapter = createArkVideoAdapter({
      database: db, secretBox,
      fetchImpl: async (url, init) => { arkSent.push(JSON.parse(init.body)); return fakeResponse(201, { id: 'ark-1' }); },
    });
    await arkAdapter.submit({ id: 'a1', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: 'doubao-seedance', prompt: '雨夜', ratio: '16:9' } });
    assert.equal(arkSent[0].content[0].text, '雨夜 --ratio 16:9');
    await arkAdapter.submit({ id: 'a2', kind: 'video.generate', channelId: ch.ch.id, attemptNo: 1, payload: { model: 'doubao-seedance', prompt: '雨夜' } });
    assert.equal(arkSent[1].content[0].text, '雨夜');
  } finally {
    await ctx.cleanup();
  }
});

test('Agent tool schema, runPaidGeneration, video page API, preparePayload and retry all carry project ratio', async () => {
  const ctx = await setupAuthedApp();
  const { db, inject, secretBox, mediaStore, admin } = ctx;
  try {
    // Create 16:9 project
    const proj16 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '横屏16:9项目', template: 'brand_film', aspect: '16:9' } })).json();
    assert.equal(proj16.aspect, '16:9');

    const chInfo = await createVideoChannel(ctx, 'xai_video', 'https://fake-h3.local/v1', 'h3-movie-enhance-768p');
    const modelId = chInfo.modelId;

    // 1) buildPlanningTools schema for generate_video exposes ratio
    const conv = await createConversation(db, chInfo.actor, { projectId: proj16.id, title: '画幅测试会话' });
    const tools = buildPlanningTools({
      db, actor: chInfo.actor, conversation: conv, turn: { id: 'turn-ratio-1' }, routeId: 'r-ratio',
      limits: { maxContextChars: 20000, maxToolCallsPerTurn: 40, turnTimeoutMs: 60000, maxOutputTokens: 4096 },
      toolCalls: { count: 0, blocked: 0 }, auditDetailMode: 'codes_only', emit: async () => {},
      mediaStore, secretBox,
    });
    const gvTool = tools.find((t) => t.name === 'generate_video');
    assert.ok(gvTool, 'generate_video tool exists');
    const ratioProp = gvTool.parameters.properties?.ratio;
    assert.ok(ratioProp, 'generate_video schema declares ratio property');

    // 2) Confirmation card without ratio falls back to project.aspect (16:9)
    const cardDefault = await createActionRequest(db, {
      conversationId: conv.id, projectId: proj16.id, actorUserId: admin.user.id,
      toolName: 'generate_video', args: { prompt: '手摸钥匙，冷光', modelId, durationSeconds: 5 },
    });
    assert.equal(cardDefault.args.ratio, '16:9');
    assert.match(cardDefault.title, /16:9/);
    assert.match(cardDefault.summary, /画幅：16:9/);

    // 3) runPaidGeneration without ratio inherits project.aspect = 16:9
    const r1 = await runPaidGeneration(db, chInfo.actor, proj16.id, 'generate_video', {
      prompt: '默认画幅测试', modelId, durationSeconds: 5,
    }, mediaStore);
    assert.equal(r1.ratio, '16:9');
    assert.match(r1.message, /画幅 16:9/);
    const job1 = await getJobRecord(db, r1.jobId);
    assert.equal(job1.payload.ratio, '16:9');

    // 4) Explicit ratio beats project aspect; aspectRatio alias also works
    const r2 = await runPaidGeneration(db, chInfo.actor, proj16.id, 'generate_video', {
      prompt: '显式竖屏', modelId, durationSeconds: 5, ratio: '9:16',
    }, mediaStore);
    assert.equal(r2.ratio, '9:16');
    assert.equal((await getJobRecord(db, r2.jobId)).payload.ratio, '9:16');

    const r3 = await runPaidGeneration(db, chInfo.actor, proj16.id, 'generate_video', {
      prompt: '别名', modelId, aspectRatio: '4:3',
    }, mediaStore);
    assert.equal(r3.ratio, '4:3');

    // Invalid ratio is rejected locally before enqueueing (never costs upstream)
    await assert.rejects(
      () => runPaidGeneration(db, chInfo.actor, proj16.id, 'generate_video', { prompt: '坏画幅', modelId, ratio: '4:7' }, mediaStore),
      /不支持的视频画幅/,
    );

    // 5) Video page API: explicit ratio, fallback to project.aspect, and validation
    const vp1 = await inject({
      method: 'POST', url: '/v1/projects/' + proj16.id + '/video-generations',
      payload: { prompt: '页面默认', modelId, durationSeconds: 5 },
    });
    assert.equal(vp1.statusCode, 201, vp1.body);
    assert.equal(vp1.json().job.payload.ratio, '16:9');

    const vp2 = await inject({
      method: 'POST', url: '/v1/projects/' + proj16.id + '/video-generations',
      payload: { prompt: '页面指定', modelId, durationSeconds: 5, ratio: '1:1' },
    });
    assert.equal(vp2.statusCode, 201, vp2.body);
    assert.equal(vp2.json().job.payload.ratio, '1:1');

    const vpBad = await inject({
      method: 'POST', url: '/v1/projects/' + proj16.id + '/video-generations',
      payload: { prompt: '页面坏画幅', modelId, ratio: '4:7' },
    });
    assert.equal(vpBad.statusCode, 400);

    // Project with 9:16 aspect (comic_drama default) defaults to 9:16, never 16:9 hardcode
    const proj9 = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '竖屏9:16项目', template: 'comic_drama', aspect: '9:16' } })).json();
    assert.equal(proj9.aspect, '9:16');
    const r9 = await runPaidGeneration(db, chInfo.actor, proj9.id, 'generate_video', { prompt: '竖屏项目默认', modelId }, mediaStore);
    assert.equal(r9.ratio, '9:16');

    // 6) preparePayloadForChannelAdapter backfills ratio on legacy jobs lacking ratio
    const legacy = await enqueueJob(db, {
      projectId: proj16.id, channelId: chInfo.ch.id, kind: 'video.generate',
      idempotencyKey: 'legacy-no-ratio-1',
      payload: { model: modelId, operation: 'video.generate', prompt: '旧任务', durationSeconds: 5 },
    });
    const preparedText = await preparePayloadForChannelAdapter(
      db, mediaStore, { id: legacy.job.id, channelId: chInfo.ch.id, payload: legacy.job.payload }, 'xai_video',
    );
    assert.equal(preparedText.ratio, '16:9');

    // Legacy job WITH firstFrameRef also gets ratio after media resolution branch
    const legacyFf = await enqueueJob(db, {
      projectId: proj16.id, channelId: chInfo.ch.id, kind: 'video.generate',
      idempotencyKey: 'legacy-no-ratio-2',
      payload: { model: modelId, operation: 'video.generate', prompt: '旧任务首帧', durationSeconds: 5, firstFrameUrl: 'https://cdn.example/ff.png' },
    });
    const preparedFf = await preparePayloadForChannelAdapter(
      db, mediaStore, { id: legacyFf.job.id, channelId: chInfo.ch.id, payload: legacyFf.job.payload }, 'xai_video',
    );
    assert.equal(preparedFf.ratio, '16:9');

    // 7) Retrying an old job whose payload has no ratio backfills ratio from project.aspect
    const retried = await retryGenerationTargets(db, chInfo.actor, proj16.id, { jobId: legacy.job.id }, { mediaStore, secretBox });
    assert.equal(retried.retried, true);
    const retriedJob = await getJobRecord(db, retried.jobId);
    assert.equal(retriedJob.payload.ratio, '16:9');

    // Retrying an old job linked to a card with args.ratio='9:16' prefers card args ratio
    const cardOld = await createActionRequest(db, {
      conversationId: conv.id, projectId: proj16.id, actorUserId: admin.user.id,
      toolName: 'generate_video', args: { prompt: '旧卡竖屏', modelId, ratio: '9:16' },
    });
    const legacyLinked = await enqueueJob(db, {
      projectId: proj16.id, channelId: chInfo.ch.id, kind: 'video.generate',
      idempotencyKey: 'legacy-linked-card',
      payload: { model: modelId, operation: 'video.generate', prompt: '旧卡竖屏', durationSeconds: 5 },
    });
    await db.query('UPDATE agent_action_request SET result_json = ?, status = ? WHERE id = ?', [
      JSON.stringify({ jobId: legacyLinked.job.id, state: 'failed' }), 'failed', cardOld.id,
    ]);
    const ret2 = await retryGenerationTargets(db, chInfo.actor, proj16.id, { jobId: legacyLinked.job.id }, { mediaStore, secretBox });
    assert.equal((await getJobRecord(db, ret2.jobId)).payload.ratio, '9:16');
  } finally {
    await ctx.cleanup();
  }
});

test('Full worker -> fake local 127.0.0.1 HTTP upstream end-to-end: ratio reaches POST /v1/videos/generations', async () => {
  const received = [];
  // A fake upstream that records POST /v1/videos/generations and simulates async completion.
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url?.endsWith('/v1/videos/generations')) {
      received.push(JSON.parse(raw));
      res.writeHead(200);
      res.end(JSON.stringify({ request_id: 'fake-task-' + received.length, status: 'pending' }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/videos/')) {
      res.writeHead(200);
      res.end(JSON.stringify({ status: 'running' }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const ctx = await setupAuthedApp();
  try {
    const { db, inject, secretBox } = ctx;
    const proj = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: 'E2E 16:9', template: 'brand_film', aspect: '16:9' } })).json();
    const chInfo = await createVideoChannel(ctx, 'xai_video', 'https://fake-xai-e2e.local/v1', 'h3-movie-enhance-768p');
    // Redirect channel base_url to the local 127.0.0.1 fake HTTP server (post-creation, like other adapter tests).
    await db.query('UPDATE provider_channel SET base_url = ? WHERE id = ?', [baseUrl, chInfo.ch.id]);
    const actor = chInfo.actor;

    // Job A: legacy payload without ratio -> worker preparePayload + adapter must send ratio: '16:9' to fake upstream.
    await enqueueJob(db, {
      projectId: proj.id, channelId: chInfo.ch.id, kind: 'video.generate',
      idempotencyKey: 'e2e-legacy-ratio',
      payload: { model: chInfo.modelId, operation: 'video.generate', prompt: '16:9 文字只在提示词里', durationSeconds: 5 },
    });
    // Job B: Agent submitted 9:16 explicitly -> worker must send ratio: '9:16'.
    await enqueueJob(db, {
      projectId: proj.id, channelId: chInfo.ch.id, kind: 'video.generate',
      idempotencyKey: 'e2e-explicit-916',
      payload: { model: chInfo.modelId, operation: 'video.generate', prompt: '竖屏', durationSeconds: 5, ratio: '9:16' },
    });

    const adapter = createGrokVideoAdapter({ database: db, secretBox });
    const worker = new JobWorker({ database: db, workerId: 'ratio-e2e-worker', adapter, leaseMs: 10_000, pollDelayMs: 1000 });
    for (let i = 0; i < 4 && received.length < 2; i += 1) {
      await worker.tick();
    }
    assert.equal(received.length, 2, 'fake local upstream received exactly 2 video requests');
    assert.deepEqual(received.map((r) => r.ratio).sort(), ['16:9', '9:16']);
    assert.equal('aspect_ratio' in received[0], false);
    void actor;
  } finally {
    await ctx.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});
