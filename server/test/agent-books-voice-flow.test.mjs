import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, fauxText } from '@earendil-works/pi-ai';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { bootstrap, bearer } from './helpers.mjs';

const TMP_BASE = process.env.TEMP || process.env.TMP || 'D:/tmp/temp';
const BUNDLED_FFMPEG = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffmpeg.exe';
const BUNDLED_FFPROBE = 'C:/Users/Administrator/AppData/Local/Acme AI Studio/ffmpeg/ffprobe.exe';
const ffmpegBin = process.env.ACME_FFMPEG_PATH && existsSync(process.env.ACME_FFMPEG_PATH) ? process.env.ACME_FFMPEG_PATH : (existsSync(BUNDLED_FFMPEG) ? BUNDLED_FFMPEG : 'ffmpeg');
const ffprobeBin = existsSync(BUNDLED_FFPROBE) ? BUNDLED_FFPROBE : 'ffprobe';
const hasFfmpeg = (() => { try { return spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8' }).status === 0; } catch { return false; } })();

function lastToolJson(ctx, toolName) {
  const msgs = Array.isArray(ctx?.messages) ? ctx.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m.role !== 'toolResult' || (toolName && m.toolName !== toolName)) continue;
    const text = Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('') : String(m.content || '');
    try { return JSON.parse(text); } catch { continue; }
  }
  return null;
}

function extractSys(ctx) {
  if (typeof ctx?.systemPrompt === 'string' && ctx.systemPrompt) return ctx.systemPrompt;
  const sysMsg = (ctx?.messages ?? []).find((m) => m.role === 'system');
  if (!sysMsg) return '';
  return typeof sysMsg.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg.content);
}

async function waitForTurn(app, headers, conversationId, turnId, timeoutMs = 25000) {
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
    if (mine.some((e) => ['turn_completed', 'turn_failed', 'turn_cancelled', 'planning_blocked'].includes(e.type))) return mine;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('turn timeout ' + turnId + ': ' + JSON.stringify(seen.slice(-8)));
}

async function setupApp(t) {
  process.env.ACME_FFMPEG_PATH = ffmpegBin;
  process.env.ACME_FFPROBE_PATH = ffprobeBin;
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'books-voice-brain', maxTokens: 4096 }] });
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const mediaDir = await mkdtemp(join(TMP_BASE, 'acme-books-voice-test-'));
  const mediaStore = createLocalMediaStore(mediaDir);
  const secretBox = createSecretBox(Buffer.alloc(32, 17));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox, planningStreamFn: faux.provider.streamSimple });
  const admin = await bootstrap(app);
  const headers = bearer(admin.token);
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
  const chRes = await app.inject({
    method: 'POST', url: '/v1/admin/channels', headers,
    payload: { name: '原著音色测试脑', protocol: 'openai_compatible', baseUrl: 'https://books-voice-brain.example.com/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-books-voice-test-key-1234567890' },
  });
  assert.equal(chRes.statusCode, 201, chRes.body);
  const sel = await app.inject({ method: 'POST', url: '/v1/admin/agent/planning-config/select-model', headers, payload: { channelId: chRes.json().id, modelId: 'books-voice-brain' } });
  assert.equal(sel.statusCode, 200, sel.body);
  t.after(async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(mediaDir, { recursive: true, force: true }).catch(() => undefined);
  });
  return { app, db, headers, faux, mediaStore };
}

test('tool registration & system prompt: 11 new tools registered with labels and instructions injected into Agent brain prompt', async (t) => {
  const { PLANNING_TOOL_NAMES, buildPlanningTools } = await import('../dist/domain/agent.js');
  const { STUDIO_TOOL_CATALOG, TOOL_NAME_LABELS } = await import('../dist/domain/agent-actions.js');
  const expected = [
    'import_book', 'list_books', 'list_book_chapters', 'read_book_chapters', 'search_book', 'analyze_book_characters', 'delete_book',
    'analyze_voice_track', 'extract_reference_voice', 'bind_character_voice', 'list_project_voices',
  ];
  for (const name of expected) {
    assert.ok(PLANNING_TOOL_NAMES.includes(name), 'PLANNING_TOOL_NAMES missing ' + name);
    assert.ok(STUDIO_TOOL_CATALOG.some((c) => c.name === name && c.billing === 'none'), 'catalog missing free tool ' + name);
    assert.ok(TOOL_NAME_LABELS[name] && /[\u4e00-\u9fff]/.test(TOOL_NAME_LABELS[name]), 'Chinese label for ' + name);
  }
  const tools = buildPlanningTools({ db: { kind: 'sqlite' }, actor: { userId: 'u' }, conversation: { id: 'c', projectId: 'p' }, turn: { id: 't' }, routeId: 'r', limits: { maxContextChars: 40000, maxOutputTokens: 4096 }, toolCalls: { count: 0, blocked: 0 }, auditDetailMode: 'codes_only', emit: async () => {} });
  for (const name of expected) assert.ok(tools.some((tl) => tl.name === name), 'buildPlanningTools exposes ' + name);

  const { app, headers, faux } = await setupApp(t);
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '工具可见性项目', template: 'comic_drama' } })).json();
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '工具可见性对话' } })).json();
  let sys = '';
  faux.setResponses([(ctx) => { sys = extractSys(ctx); return fauxAssistantMessage([fauxText('好的')]); }]);
  const send = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { clientMessageId: 'cm-sys-1', text: '你好' } });
  assert.equal(send.statusCode, 202, send.body);
  await waitForTurn(app, headers, conv.id, send.json().turn.id);
  assert.ok(sys.includes('原著小说阅读与高级检索'), 'system prompt mentions novel rules');
  assert.ok(sys.includes('智能提取音轨与角色声音绑定'), 'system prompt mentions voice rules');
  assert.ok(sys.includes('voiceReferenceMode=asset_id'), 'system prompt mentions H3 asset_id rule');
});

test('Agent multi-turn tool execution (faux model, zero external calls): import_book -> read/search/mine -> analyze/extract/bind voice on synthetic audio', { skip: !hasFfmpeg }, async (t) => {
  const { app, headers, faux } = await setupApp(t);
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '假模型工具链项目', template: 'comic_drama' } })).json();
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '原著与音色自动配音' } })).json();

  const localDir = await mkdtemp(join(TMP_BASE, 'acme-agent-local-'));
  t.after(() => rm(localDir, { recursive: true, force: true }));
  const novelFile = join(localDir, '测试原著.txt');
  const novelText = [
    '第一章 青阳镇', '林炎站在青阳镇门口，握紧拳头。“莫欺少年穷！”林炎喝道。', '绫青竹白衣胜雪，负手立于桥头。“好大的口气，跟我走一趟！”绫青竹冷声道。',
    '第二章 宗门试炼', '试炼场上人山人海，宗主亲自到场。林炎踏上石阶，神色坚定。',
  ].join('\n\n') + '\n' + '少年踏入山门，山雾缭绕。'.repeat(120);
  await writeFile(novelFile, novelText, 'utf8');

  const sr = 24000; const n = sr * 10; const pcm = new Int16Array(n); let ph = 0;
  for (let i = 0; i < n; i++) {
    const tt = i / sr; const env = 0.3 + 0.7 * Math.abs(Math.sin(2 * Math.PI * 4 * tt));
    ph += (2 * Math.PI * (218 + 8 * Math.sin(2 * Math.PI * 3.5 * tt))) / sr;
    pcm[i] = Math.round((Math.sin(ph) + 0.4 * Math.sin(2 * ph)) * 9000 * env);
  }
  const wav = Buffer.alloc(44 + pcm.byteLength);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.byteLength, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(pcm.byteLength, 40); Buffer.from(pcm.buffer).copy(wav, 44);
  const voiceFile = join(localDir, '女声试音.wav');
  await writeFile(voiceFile, wav);

  const shared = {};
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('import_book', { filePath: novelFile, title: '青阳剑录' }, { id: 't-imp' })]),
    fauxAssistantMessage([fauxToolCall('list_books', {}, { id: 't-lb' })]),
    (ctx) => {
      const parsed = lastToolJson(ctx, 'import_book');
      shared.bookId = String(parsed?.bookId || parsed?.book?.id || '');
      assert.match(shared.bookId, /^[0-9a-f-]{36}$/, 'bookId extracted from import_book result');
      return fauxAssistantMessage([fauxToolCall('read_book_chapters', { bookId: shared.bookId, chapterSelectors: ['第一章'] }, { id: 't-read' })]);
    },
    fauxAssistantMessage([fauxToolCall('search_book', { query: '莫欺少年穷', speaker: '林炎' }, { id: 't-search' })]),
    fauxAssistantMessage([fauxToolCall('analyze_book_characters', { limit: 5 }, { id: 't-chars' })]),
    fauxAssistantMessage([fauxToolCall('list_project_voices', {}, { id: 't-lpv' })]),
    fauxAssistantMessage([fauxToolCall('analyze_voice_track', { filePath: voiceFile }, { id: 't-av' })]),
    fauxAssistantMessage([fauxToolCall('extract_reference_voice', { filePath: voiceFile, name: '清冷女声候选' }, { id: 't-ex' })]),
    (ctx) => {
      const parsed = lastToolJson(ctx, 'extract_reference_voice');
      shared.moId = String(parsed?.mediaObjectId || '');
      assert.match(shared.moId, /^[0-9a-f-]{36}$/, 'voice mediaObjectId extracted');
      return fauxAssistantMessage([fauxToolCall('bind_character_voice', { characterName: '绫青竹', voiceMediaObjectId: shared.moId }, { id: 't-bind' })]);
    },
    fauxAssistantMessage([fauxText('已完成《青阳剑录》导入、章节阅读、全文检索、角色挖掘，并为绫青竹匹配绑定了清冷女声参考音色。')]),
  ]);

  const send = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { clientMessageId: 'cm-books-1', text: '导入这本原著，读第一章并给绫青竹配一个适合她的女声音色' } });
  assert.equal(send.statusCode, 202, send.body);
  const events = await waitForTurn(app, headers, conv.id, send.json().turn.id, 30000);

  const failedEvents = events.filter((e) => e.type === 'turn_failed' || e.type === 'planning_blocked');
  assert.equal(failedEvents.length, 0, 'turn did not fail: ' + JSON.stringify(failedEvents).slice(0, 500));
  assert.ok(events.some((e) => e.type === 'turn_completed'), 'turn completed');

  const toolResults = events.filter((e) => e.type === 'tool_result');
  for (const name of ['import_book', 'list_books', 'read_book_chapters', 'search_book', 'analyze_book_characters', 'list_project_voices', 'analyze_voice_track', 'extract_reference_voice', 'bind_character_voice']) {
    const ev = toolResults.find((e) => (e.payload?.toolName || '') === name);
    assert.ok(ev, 'tool_result emitted for ' + name);
    assert.notEqual(ev.payload.isError, true, 'tool ' + name + ' succeeded: ' + JSON.stringify(ev.payload).slice(0, 400));
  }
  assert.equal(shared.moId.length, 36);

  // Second turn: list_book_chapters + delete_book (verifies remaining 2 tools in real turn loop)
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('list_book_chapters', { bookId: shared.bookId, limit: 5 }, { id: 't-lbc' })]),
    fauxAssistantMessage([fauxToolCall('delete_book', { bookId: shared.bookId }, { id: 't-del' })]),
    fauxAssistantMessage([fauxText('已查看目录并清理测试原著。')]),
  ]);
  const send2 = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers, payload: { clientMessageId: 'cm-books-2', text: '再列一下目录然后把测试书删掉' } });
  assert.equal(send2.statusCode, 202, send2.body);
  const events2 = await waitForTurn(app, headers, conv.id, send2.json().turn.id, 25000);
  for (const name of ['list_book_chapters', 'delete_book']) {
    const ev = events2.find((e) => e.type === 'tool_result' && e.payload?.toolName === name);
    assert.ok(ev, 'second turn tool_result for ' + name);
    assert.notEqual(ev.payload.isError, true, 'tool ' + name + ' succeeded');
  }

  const assets = await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/assets?kind=character', headers });
  const body = assets.json();
  const list = Array.isArray(body) ? body : (body.assets ?? []);
  assert.ok(list.some((a) => a.name === '绫青竹'), 'character 绫青竹 auto-created via bind_character_voice');
});
