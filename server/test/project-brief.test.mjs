import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, fauxText } from '@earendil-works/pi-ai';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { createMediaObject } from '../dist/domain/content.js';
import { createUserViaApi, loginViaApi, bootstrap as bootstrapHelper, bearer as bearerHelper } from './helpers.mjs';
import { HARNESS_SKILLS, findHarnessSkill } from '../dist/domain/harness-skills.js';
import { readSkillDocuments } from '../dist/domain/agent-actions.js';
import { describeBriefForPrompt, presetBriefForTemplate, normalizeBriefCategoryValue } from '../dist/domain/project-brief.js';

const TMP_BASE = tmpdir();
const BUNDLED_FFMPEG = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffmpeg.exe';
const BUNDLED_FFPROBE = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffprobe.exe';
const ffmpegBin = process.env.ACME_FFMPEG_PATH && existsSync(process.env.ACME_FFMPEG_PATH) ? process.env.ACME_FFMPEG_PATH : (existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : 'ffmpeg');
const ffprobeBin = existsSync(BUNDLED_FFPROBE) ? BUNDLED_FFPROBE : 'ffprobe';
const hasFfmpeg = (() => { try { return spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8' }).status === 0; } catch { return false; } })();

const bearer = bearerHelper;
const bootstrap = (app) => bootstrapHelper(app, { password: 'admin-password-12345', displayName: 'Admin' });

function extractSys(ctx) {
  if (typeof ctx?.systemPrompt === 'string' && ctx.systemPrompt) return ctx.systemPrompt;
  const sysMsg = (ctx?.messages ?? []).find((m) => m.role === 'system');
  if (!sysMsg) return '';
  return typeof sysMsg.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg.content);
}

async function waitForTurn(app, headers, conversationId, turnId, timeoutMs = 15000) {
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
  throw new Error('turn timeout ' + turnId + ': ' + JSON.stringify(seen.slice(-6)));
}

async function setupApp(t) {
  process.env.ACME_FFMPEG_PATH = ffmpegBin;
  process.env.ACME_FFPROBE_PATH = ffprobeBin;
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'brief-brain', maxTokens: 4096 }] });
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(TMP_BASE, 'acme-brief-test-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 13));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: faux.provider.streamSimple });
  const admin = await bootstrap(app);
  const headers = bearer(admin.token);
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
  const chRes = await app.inject({
    method: 'POST', url: '/v1/admin/channels', headers,
    payload: { name: '定位测试脑渠道', protocol: 'openai_compatible', baseUrl: 'https://brief-brain.example.com/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-brief-brain-test-key-1234567890' },
  });
  assert.equal(chRes.statusCode, 201, chRes.body);
  const sel = await app.inject({ method: 'POST', url: '/v1/admin/agent/planning-config/select-model', headers, payload: { channelId: chRes.json().id, modelId: 'brief-brain' } });
  assert.equal(sel.statusCode, 200, sel.body);
  t.after(async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  });
  return { app, db, headers, faux, mediaStore, admin };
}

test('creative brief: presets, merge persistence, aspect sync, validation & permission boundaries', async (t) => {
  const { app, headers, db } = await setupApp(t);
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '企业宣传项目', template: 'brand_film', aspect: '16:9' } })).json();
  const projComic = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '漫剧项目', template: 'comic_drama', aspect: '9:16' } })).json();

  const initial = await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/creative-brief', headers });
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal(initial.json().explicit, false);
  assert.equal(initial.json().brief.category, 'corporate_film');
  assert.equal(initial.json().brief.aspect, '16:9');
  assert.ok(initial.json().completeness.recommendedSkillDocs.includes('builtin.genre-corporate-film'));
  assert.equal(initial.json().categories.length, 7);

  const comicInit = (await app.inject({ method: 'GET', url: '/v1/projects/' + projComic.id + '/creative-brief', headers })).json();
  assert.equal(comicInit.brief.category, 'comic_drama');
  assert.equal(comicInit.brief.aspect, '9:16');

  const saved = await app.inject({
    method: 'PUT', url: '/v1/projects/' + proj.id + '/creative-brief', headers,
    payload: { category: 'product_promo', subGenre: 'AI 效率 SaaS', purpose: '新品发布拉新注册', aspect: '16:9', visualStyle: '极简苹果科技风', coreContent: '一键生成周报' },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().brief.category, 'product_promo');
  assert.equal(saved.json().completeness.recommendedSkillDocs.includes('builtin.genre-product-promo'), true);

  // Partial merge keeps prior fields; aspect syncs to project.aspect
  const merged = await app.inject({
    method: 'PUT', url: '/v1/projects/' + proj.id + '/creative-brief', headers,
    payload: { tone: '专业可信', aspect: '9:16' },
  });
  assert.equal(merged.statusCode, 200, merged.body);
  assert.equal(merged.json().brief.purpose, '新品发布拉新注册');
  assert.equal(merged.json().brief.tone, '专业可信');
  assert.equal(merged.json().brief.aspect, '9:16');
  const pRow = await db.query('SELECT aspect FROM project WHERE id = ?', [proj.id]);
  assert.equal(pRow.rows[0].aspect, '9:16', 'project.aspect synced from brief aspect');

  // Invalid aspect rejected
  const bad = await app.inject({ method: 'PUT', url: '/v1/projects/' + proj.id + '/creative-brief', headers, payload: { aspect: '4:7' } });
  assert.equal(bad.statusCode, 400, bad.body);

  // Non-member viewer cannot read or write brief
  await createUserViaApi((opts) => app.inject({ ...opts, headers: { ...headers, ...(opts.headers ?? {}) } }), 'viewer1', { password: 'viewer-pass-12345', displayName: 'Viewer' });
  const login = await loginViaApi(app, 'viewer1', 'viewer-pass-12345');
  const vh = bearer(login.token);
  const forbidden = await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/creative-brief', headers: vh });
  assert.equal(forbidden.statusCode, 403, forbidden.body);

  // Category normalization & prompt preset wording
  assert.equal(normalizeBriefCategoryValue('软件 / App 产品宣传片'), 'product_promo');
  assert.equal(normalizeBriefCategoryValue('漫剧 / 动态漫'), 'comic_drama');
  assert.equal(normalizeBriefCategoryValue('企业宣传片 / 品牌宣传片'), 'corporate_film');
  assert.ok(describeBriefForPrompt(presetBriefForTemplate('brand_film', '16:9'), '16:9', false).includes('尚未与用户确认'));
});

test('genre skills: 13 harness docs registered, positioning/genre/dossier/authoring manuals readable via read_skill_doc', async (t) => {
  const { db } = await setupApp(t);
  assert.equal(HARNESS_SKILLS.length, 13);
  const expected = [
    'builtin.creative-brief', 'builtin.genre-comic-drama', 'builtin.genre-live-drama',
    'builtin.genre-corporate-film', 'builtin.genre-product-promo', 'builtin.genre-ecommerce-ad', 'builtin.genre-mv-trailer',
  ];
  for (const id of expected) {
    const doc = findHarnessSkill(id);
    assert.ok(doc, 'missing harness skill ' + id);
    assert.ok(doc.instructions.length > 500, id + ' instructions should be substantial');
  }
  assert.ok(findHarnessSkill('builtin.genre-product-promo').instructions.includes('真实'));
  const listed = await readSkillDocuments(db, { userId: 'u', username: 'u', displayName: 'U', instanceRole: 'admin' }, { limit: 30 });
  assert.equal(listed.skills.filter((s) => s.harnessBuiltin === true).length, 13);
  const single = await readSkillDocuments(db, { userId: 'u', username: 'u', displayName: 'U', instanceRole: 'admin' }, { packageId: 'builtin.genre-product-promo' });
  assert.equal(single.skills.length, 1);
  assert.match(String(single.skills[0].instructions), /UI|界面/);
});

test('Agent full flow: update_project_brief -> ask_user_question card -> answer auto-continues with new system prompt & auto brief patch; skip path & idempotency', async (t) => {
  const { app, headers, faux, db } = await setupApp(t);
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '共创定位项目', template: 'brand_film', aspect: '16:9' } })).json();
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '定位共创对话' } })).json();

  // Turn 1: model updates brief + asks 2 clickable questions, then closes politely.
  let sysPrompt1 = '';
  faux.setResponses([
    (ctx) => { sysPrompt1 = extractSys(ctx); return fauxAssistantMessage([fauxToolCall('update_project_brief', { category: 'product_promo', coreContent: 'AI 智能周报 SaaS 软件' }, { id: 'c-brief-1' })]); },
    fauxAssistantMessage([fauxToolCall('ask_user_question', {
      title: '确认软件宣传片方向',
      contextText: '我先按软件产品宣传片方向准备，有两个关键点请你点选：',
      questions: [
        {
          id: 'q_style', field: 'visualStyle', question: '更喜欢哪种视觉画风？',
          options: [
            { id: 'opt_clean', label: '极简科技感', recommended: true, description: '干净通透、突出 UI' },
            { id: 'opt_neon', label: '赛博霓虹', description: '酷炫灯光与粒子' },
          ],
        },
        {
          id: 'q_aspect', field: 'aspect', question: '主要播放画幅？', multi: false,
          options: [
            { id: 'opt_16_9', label: '16:9 横屏（官网/发布会）', recommended: true },
            { id: 'opt_9_16', label: '9:16 竖屏（抖音/视频号）' },
          ],
        },
      ],
    }, { id: 'c-ask-1' })]),
    fauxAssistantMessage([fauxText('已为你生成两个方向的选项卡，点击你偏好的选项后我就继续写宣传片方案。')]),
  ]);

  const send1 = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { clientMessageId: 'cm-b1', text: '我想做一个软件宣传片，帮我策划一下' } });
  assert.equal(send1.statusCode, 202, send1.body);
  const turn1Id = send1.json().turn.id;
  await waitForTurn(app, headers, conv.id, turn1Id);
  assert.ok(sysPrompt1.includes('尚未与用户确认'), 'turn 1 system prompt marks template preset as unconfirmed');

  const qs1 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/questions', headers })).json().questions;
  assert.equal(qs1.length, 1, 'exactly one question card created');
  const card1 = qs1[0];
  assert.equal(card1.status, 'pending');
  assert.equal(card1.turnId, turn1Id, 'question card linked to originating turn');
  assert.equal(card1.questions.length, 2);
  assert.equal(card1.questions[0].options[0].recommended, true);

  // Question card does NOT pollute message cards or generate standalone action cards
  const msgsAfter1 = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/messages', headers })).json().messages;
  assert.ok(!msgsAfter1.some((m) => Array.isArray(m.contentJson?.cards) && m.contentJson.cards.some((c) => c.type === 'question_card')));

  // User answers: style=opt_neon + custom note, aspect=opt_16_9
  faux.setResponses([
    (ctx) => {
      const sys = extractSys(ctx);
      assert.ok(sys.includes('赛博霓虹'), 'new turn system prompt reflects answered visualStyle in brief: ' + sys.slice(0, 600));
      assert.ok(sys.includes('产品宣传片') || sys.includes('软件'), 'system prompt includes product_promo category');
      return fauxAssistantMessage([fauxToolCall('get_project_brief', {}, { id: 'c-brief-read' })]);
    },
    fauxAssistantMessage('收到！已按「赛博霓虹 + 16:9 横屏」定位写好软件宣传片创意方案。'),
  ]);

  const ans = await app.inject({
    method: 'POST', url: '/v1/conversations/' + conv.id + '/questions/' + card1.id + '/answer', headers,
    payload: { answers: { q_style: ['opt_neon'], q_aspect: ['opt_16_9'] }, customInputs: { q_style: '带点数据流光效' } },
  });
  assert.equal(ans.statusCode, 200, ans.body);
  assert.equal(ans.json().card.status, 'answered');
  assert.deepEqual(ans.json().card.answers.q_style, ['opt_neon']);
  assert.equal(ans.json().card.customInputs.q_style, '带点数据流光效');

  // Idempotency: re-answering does not start another turn
  const ansAgain = await app.inject({
    method: 'POST', url: '/v1/conversations/' + conv.id + '/questions/' + card1.id + '/answer', headers,
    payload: { answers: { q_style: ['opt_clean'] } },
  });
  assert.equal(ansAgain.statusCode, 200, ansAgain.body);
  assert.equal(ansAgain.json().alreadyAnswered, true);
  assert.equal(ansAgain.json().turnStarted, false);

  const briefAfter = (await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/creative-brief', headers })).json();
  assert.equal(briefAfter.explicit, true);
  assert.equal(briefAfter.brief.category, 'product_promo');
  assert.equal(briefAfter.brief.aspect, '16:9');
  assert.ok(briefAfter.brief.visualStyle.includes('赛博霓虹'));
  assert.ok(briefAfter.brief.visualStyle.includes('带点数据流光效'));

  // Wait for the auto-started continuation turn to finish
  const deadline = Date.now() + 15000;
  let turn2 = null;
  while (Date.now() < deadline) {
    const turns = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/turns', headers })).json().turns;
    const others = turns.filter((x) => x.id !== turn1Id && !x.supersededAt);
    if (others.length > 0) {
      turn2 = others[others.length - 1];
      if (turn2.status === 'completed' || turn2.status === 'failed' || turn2.status === 'cancelled') break;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(turn2, 'continuation turn created after answer');
  assert.equal(turn2.status, 'completed', JSON.stringify(turn2));
  const qEvents = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/events', headers })).json().events;
  assert.ok(qEvents.some((e) => e.type === 'question_requested'));
  assert.ok(qEvents.some((e) => e.type === 'question_answered'));

  // Skip path with startTurn=false (no model call needed) still marks skipped and applies briefPatch
  const { createQuestionCard } = await import('../dist/domain/project-brief.js');
  const manual = await createQuestionCard(db, {
    projectId: proj.id, conversationId: conv.id, turnId: null, title: '跳过测试卡',
    questions: [{ id: 'qq', question: '要不要字幕？', options: [{ id: 'a', label: '要' }, { id: 'b', label: '不要' }] }],
    briefPatch: { pacing: '快节奏卡点' },
  });
  const skipRes = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/questions/' + manual.id + '/answer', headers, payload: { action: 'skip', startTurn: false } });
  assert.equal(skipRes.statusCode, 200, skipRes.body);
  assert.equal(skipRes.json().card.status, 'skipped');
});

test('capture_video_frame tool writes toolTrace.detail.fileId and creates NO standalone generation card in message cards', { skip: !hasFfmpeg }, async (t) => {
  const { app, headers, faux, db, mediaStore, admin } = await setupApp(t);
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '抽帧折叠测试', template: 'brand_film' } })).json();
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '抽帧测试' } })).json();

  // Generate a tiny real 2s mp4 with local ffmpeg into mediaStore + project_file
  const workDir = await mkdtemp(join(TMP_BASE, 'acme-frame-e2e-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }).catch(() => undefined); });
  const mp4Path = join(workDir, 'demo.mp4');
  const r = spawnSync(ffmpegBin, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=24', '-pix_fmt', 'yuv420p', mp4Path], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(mp4Path);
  const storageKey = 'uploads/' + proj.id + '/demo.mp4';
  await mediaStore.put(storageKey, new Uint8Array(bytes));
  const now = new Date().toISOString();
  const pf = await db.query("INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, 'demo.mp4', 'original', 'video/mp4', ?, ?, ?, ?, ?) RETURNING id",
    [crypto.randomUUID(), proj.id, storageKey, bytes.byteLength, 'a'.repeat(64), admin.user.id, now]);
  const fileId = pf.rows[0].id;
  const mo = await createMediaObject(db, { userId: admin.user.id, username: 'admin', displayName: 'Admin', instanceRole: 'admin' }, { projectId: proj.id, fileId, kind: 'video', width: 320, height: 180, durationMs: 2000 });

  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('capture_video_frame', { mediaObjectId: mo.id, timestampSeconds: 1.0 }, { id: 'call-frame-1' })]),
    fauxAssistantMessage('已截取 1 秒处的画面，展开上方工具调用即可查看。'),
  ]);
  const send = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { clientMessageId: 'cm-frame-1', text: '帮我截取这个视频第 1 秒的画面' } });
  assert.equal(send.statusCode, 202, send.body);
  const turn = await waitForTurn(app, headers, conv.id, send.json().turn.id);
  assert.ok(turn.events.some((e) => e.type === 'turn_completed'), JSON.stringify(turn.events.map((e) => e.type)));

  const msgs = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/messages', headers })).json().messages;
  const assistantMsg = msgs.find((m) => m.role === 'assistant' && m.turnId === send.json().turn.id);
  assert.ok(assistantMsg, 'assistant message persisted');
  const cards = assistantMsg.contentJson?.cards ?? [];
  assert.equal(cards.filter((c) => c.type === 'action_card').length, 0, 'capture_video_frame must NOT attach an action_card to message');

  const trace = assistantMsg.contentJson?.toolTrace ?? [];
  const frameTool = trace.find((x) => x.toolName === 'capture_video_frame');
  assert.ok(frameTool, 'toolTrace contains capture_video_frame entry');
  assert.ok(frameTool.detail && typeof frameTool.detail.fileId === 'string', 'toolTrace entry carries detail.fileId: ' + JSON.stringify(frameTool));
  assert.equal(frameTool.detail.width, 320);

  // Frame image bytes are readable via file download endpoint used by MediaView
  const actions = (await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/actions', headers })).json().actions;
  assert.ok(actions.some((a) => a.toolName === 'capture_video_frame' && a.status === 'executed'), 'audit action record kept');
});
