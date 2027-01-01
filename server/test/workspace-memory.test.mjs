import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, fauxText } from '@earendil-works/pi-ai';
import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createLocalMediaStore } from '../dist/media/store.js';
import { createSecretBox } from '../dist/secrets.js';
import { bootstrap, bearer } from './helpers.mjs';
import { describeWorkspaceFocusForPrompt, describeProjectMemoryForPrompt, sanitizeWorkspaceFocus } from '../dist/domain/project-memory.js';

function extractSys(ctx) {
  if (typeof ctx?.systemPrompt === 'string' && ctx.systemPrompt) return ctx.systemPrompt;
  const sysMsg = (ctx?.messages ?? []).find((m) => m.role === 'system');
  if (!sysMsg) return '';
  return typeof sysMsg.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg.content);
}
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
async function waitForTurn(app, headers, conversationId, turnId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let cursor = null;
  const seen = [];
  while (Date.now() < deadline) {
    const query = cursor === null ? '' : '?after=' + encodeURIComponent(cursor);
    const res = await app.inject({ method: 'GET', url: '/v1/conversations/' + conversationId + '/events' + query, headers });
    const page = res.json();
    for (const ev of page.events) { seen.push(ev); cursor = ev.id; }
    const mine = seen.filter((e) => e.turnId === turnId);
    if (mine.some((e) => ['turn_completed', 'turn_failed', 'turn_cancelled', 'planning_blocked'].includes(e.type))) return mine;
    await new Promise((r) => setTimeout(r, 70));
  }
  throw new Error('turn timeout ' + turnId);
}

async function setup(t) {
  const faux = fauxProvider({ api: 'openai-completions', provider: 'openai', models: [{ id: 'focus-brain', maxTokens: 4096 }] });
  const dir = await mkdtemp(join(tmpdir(), 'acme-focus-mem-'));
  const db = createSqliteDatabase(join(dir, 'db.sqlite'));
  await db.migrate();
  const mediaStore = createLocalMediaStore(join(dir, 'media'));
  const app = buildApp({ logger: false, database: db, mediaStore, secretBox: createSecretBox(Buffer.alloc(32, 11)), planningStreamFn: faux.provider.streamSimple });
  const admin = await bootstrap(app);
  const headers = bearer(admin.token);
  await app.inject({ method: 'PUT', url: '/v1/admin/agent/safety', headers, payload: { agentEnabled: true } });
  const chRes = await app.inject({ method: 'POST', url: '/v1/admin/channels', headers, payload: { name: '焦点记忆脑', protocol: 'openai_compatible', baseUrl: 'https://focus-mem.example.com/v1', region: 'cn', concurrencyLimit: 2, rateLimitPerMinute: 60, apiKey: 'sk-focus-mem-test-1234567890' } });
  assert.equal(chRes.statusCode, 201, chRes.body);
  const sel = await app.inject({ method: 'POST', url: '/v1/admin/agent/planning-config/select-model', headers, payload: { channelId: chRes.json().id, modelId: 'focus-brain' } });
  assert.equal(sel.statusCode, 200, sel.body);
  const wsDir = await mkdtemp(join(tmpdir(), 'acme-focus-ws-'));
  const proj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '焦点记忆项目', template: 'comic_drama', workspaceRoot: wsDir } })).json();
  const conv = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/conversations', headers, payload: { title: '共享上下文对话' } })).json();
  t.after(async () => {
    await app.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    await rm(wsDir, { recursive: true, force: true }).catch(() => undefined);
  });
  return { app, db, headers, faux, proj, conv };
}

test('0038 migration tables & workspace focus validation filters foreign IDs', async (t) => {
  const { app, db, headers, proj, conv } = await setup(t);
  const tables = await db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='project_memory'");
  assert.equal(tables.rows.length, 1);
  const cols = await db.query("PRAGMA table_info('conversation')");
  assert.ok(cols.rows.some((r) => r.name === 'workspace_focus_json'));
  const colsT = await db.query("PRAGMA table_info('conversation_turn')");
  assert.ok(colsT.rows.some((r) => r.name === 'workspace_focus_json'));

  const ep = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/episodes', headers, payload: { episodeNo: 1, title: '灯塔夜话' } })).json();
  const sc = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/scenes', headers, payload: { episodeId: ep.id, sceneNo: 1, location: '海边灯塔', timeOfDay: '黄昏' } })).json();
  // create shot via API shape expected by content routes
  const shotRes = await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/shots', headers, payload: { sceneId: sc.id, shotNo: 1, title: '灯塔远景', shotSize: 'wide', cameraMove: 'push', durationFrames: 120, prompt: '黄昏灯塔海面' } });
  assert.equal(shotRes.statusCode, 201, shotRes.body);
  const shot = shotRes.json();

  // Try to inject a foreign shot id and a cross-project id
  const otherProj = (await app.inject({ method: 'POST', url: '/v1/projects', headers, payload: { name: '别项目', template: 'comic_drama' } })).json();
  const otherEp = (await app.inject({ method: 'POST', url: '/v1/projects/' + otherProj.id + '/episodes', headers, payload: { episodeNo: 1, title: '外项目剧集' } })).json();
  const put = await app.inject({ method: 'PUT', url: '/v1/conversations/' + conv.id + '/workspace-focus', headers, payload: { focus: { panel: 'pro', mode: 'pro', episodeId: ep.id, shotIds: [shot.id, 'nonexistent-shot'], scriptQuote: '海风吹过，远处灯塔熄灭。' } } });
  assert.equal(put.statusCode, 200, put.body);
  const focus = put.json().focus;
  assert.deepEqual(focus.shotIds, [shot.id], 'foreign shot IDs are filtered out');
  assert.equal(focus.episodeLabel, '第 1 集·灯塔夜话');
  assert.match(focus.shotLabels[0], /第 1 镜·灯塔远景/);
  assert.equal(focus.scriptQuote, '海风吹过，远处灯塔熄灭。');

  // Cross-project episode is rejected and dropped
  const put2 = await app.inject({ method: 'PUT', url: '/v1/conversations/' + conv.id + '/workspace-focus', headers, payload: { focus: { episodeId: otherEp.id } } });
  assert.equal(put2.statusCode, 200, put2.body);
  assert.equal(put2.json().focus.episodeId, undefined);
  const got = await app.inject({ method: 'GET', url: '/v1/conversations/' + conv.id + '/workspace-focus', headers });
  assert.equal(got.json().focus.panel, undefined);
  const sanitize = sanitizeWorkspaceFocus({ panel: 'cut', timecodeSeconds: 12.5, shotIds: ['a', 'b'] });
  assert.equal(sanitize.timecodeSeconds, 12.5);
  assert.match(describeWorkspaceFocusForPrompt({ panel: 'pro', shotLabels: ['第 3 镜·海面'], shotIds: [shot.id], scriptQuote: '改成下雨' }), /第 3 镜·海面/);
});

test('project memory CRUD: confirmed vs inferred, lock protects from agent overwrite, delete', async (t) => {
  const { app, headers, proj } = await setup(t);
  const put = await app.inject({ method: 'PUT', url: '/v1/projects/' + proj.id + '/memory', headers, payload: { category: 'character', key: '阿遥·服装', content: '橙色风衣是定稿标志，非剧情需要不换色', status: 'confirmed', locked: true } });
  assert.equal(put.statusCode, 200, put.body);
  const item = put.json().item;
  assert.equal(item.status, 'confirmed');
  assert.equal(item.locked, true);
  const put2 = await app.inject({ method: 'PUT', url: '/v1/projects/' + proj.id + '/memory', headers, payload: { category: 'visual', key: '画风', content: '国漫厚涂，冷暖对比', status: 'inferred' } });
  assert.equal(put2.statusCode, 200);
  assert.equal(put2.json().item.status, 'inferred');

  const list = (await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/memory', headers })).json();
  assert.equal(list.items.length, 2);
  // confirmed first, inferred second
  assert.equal(list.items[0].status, 'confirmed');

  const patch = await app.inject({ method: 'PATCH', url: '/v1/projects/' + proj.id + '/memory/' + item.id, headers, payload: { content: '橙色风衣 + 黑色短发' } });
  assert.equal(patch.statusCode, 200);
  assert.equal(patch.json().item.locked, true);
  const del = await app.inject({ method: 'DELETE', url: '/v1/projects/' + proj.id + '/memory/' + item.id, headers });
  assert.equal(del.statusCode, 200);
  const after = (await app.inject({ method: 'GET', url: '/v1/projects/' + proj.id + '/memory', headers })).json();
  assert.equal(after.items.length, 1);
  // prompt rendering distinguishes confirmed vs inferred
  const prompt = describeProjectMemoryForPrompt([
    { id: '1', projectId: proj.id, category: 'character', key: '阿遥·服装', content: '橙色风衣', status: 'confirmed', locked: true, source: 'user', createdBy: null, updatedBy: null, createdAt: '', updatedAt: '' },
    { id: '2', projectId: proj.id, category: 'plot', key: '灯塔熄灭', content: '可能三年未亮', status: 'inferred', locked: false, source: 'agent', createdBy: null, updatedBy: null, createdAt: '', updatedAt: '' },
  ]);
  assert.match(prompt, /用户定稿必须遵守/);
  assert.match(prompt, /参考草稿未经确认/);
});

test('Agent turn: system prompt gets workspace focus & memory; memory tools work; queued turn keeps its focus snapshot when user switches shot', async (t) => {
  const { app, db, headers, faux, proj, conv } = await setup(t);
  const ep = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/episodes', headers, payload: { episodeNo: 1, title: '第1集' } })).json();
  const sc = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/scenes', headers, payload: { episodeId: ep.id, sceneNo: 1, location: '灯塔', timeOfDay: '黄昏' } })).json();
  const s3 = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/shots', headers, payload: { sceneId: sc.id, shotNo: 3, title: '阿遥扶栏', shotSize: 'medium', cameraMove: 'static', durationFrames: 125, prompt: '黄昏灯塔，阿遥穿橙色风衣扶栏' } })).json();
  const s4 = (await app.inject({ method: 'POST', url: '/v1/projects/' + proj.id + '/shots', headers, payload: { sceneId: sc.id, shotNo: 4, title: '灯塔空镜', shotSize: 'wide', cameraMove: 'push', durationFrames: 100, prompt: '黄昏灯塔海面' } })).json();

  // Seed a confirmed memory item
  await app.inject({ method: 'PUT', url: '/v1/projects/' + proj.id + '/memory', headers, payload: { category: 'character', key: '阿遥·风衣', content: '橙色风衣，不能换成其他颜色', status: 'confirmed' } });

  let firstSys = '';
  const shared = {};
  faux.setResponses([
    (ctx) => {
      firstSys = extractSys(ctx);
      return fauxAssistantMessage([fauxToolCall('save_project_memory', { category: 'character', key: '阿遥·发型', content: '黑色利落短发，戴银色发卡', status: 'inferred' }, { id: 't-sm1' })]);
    },
    (ctx) => {
      const saved = lastToolJson(ctx, 'save_project_memory');
      assert.equal(saved?.saved, true);
      return fauxAssistantMessage([fauxToolCall('list_project_memory', {}, { id: 't-lm1' })]);
    },
    (ctx) => {
      const listed = lastToolJson(ctx, 'list_project_memory');
      shared.memCount = listed?.count;
      return fauxAssistantMessage([fauxToolCall('forget_project_memory', { category: 'character', key: '阿遥·风衣' }, { id: 't-fm1' })]);
    },
    (ctx) => {
      const forgot = lastToolJson(ctx, 'forget_project_memory');
      shared.forgotLockedReq = forgot?.requiresConfirmation === true && forgot?.deleted === false;
      return fauxAssistantMessage([fauxText('好的，已记下阿遥的发型，并发现风衣定稿被锁定不能直接删除。')]);
    },
  ]);

  // Send message with workspaceFocus pointing at shot 3 (pro panel, mode pro)
  const send = await app.inject({
    method: 'POST', url: '/v1/conversations/' + conv.id + '/messages', headers,
    payload: {
      clientMessageId: 'cm-focus-1',
      text: '把这里改成下雨，人物不要变。',
      workspaceFocus: { panel: 'pro', mode: 'pro', episodeId: ep.id, shotIds: [s3.id], scriptQuote: '阿遥站在灯塔栏杆前。' },
    },
  });
  assert.equal(send.statusCode, 202, send.body);
  const turnId = send.json().turn.id;
  // While the turn is running, user switches to shot 4 and updates conversation focus (simulating click during generation)
  const putFocus = await app.inject({ method: 'PUT', url: '/v1/conversations/' + conv.id + '/workspace-focus', headers, payload: { focus: { panel: 'pro', mode: 'pro', episodeId: ep.id, shotIds: [s4.id] } } });
  assert.equal(putFocus.statusCode, 200);

  const events = await waitForTurn(app, headers, conv.id, turnId, 25000);
  const failed = events.filter((e) => e.type === 'turn_failed' || e.type === 'planning_blocked');
  assert.equal(failed.length, 0, JSON.stringify(failed).slice(0, 400));
  assert.ok(firstSys.includes('第 3 镜·阿遥扶栏'), 'system prompt carries the snapshotted selected shot: ' + firstSys.slice(0, 300));
  assert.ok(firstSys.includes('阿遥站在灯塔栏杆前。'), 'system prompt carries selected text snippet');
  assert.ok(firstSys.includes('橙色风衣，不能换成其他颜色'), 'system prompt carries confirmed memory');
  assert.ok(firstSys.includes('用户当前正在看的工作区实时状态'), 'prompt has workspace focus header');
  assert.equal(shared.memCount, 2, 'list_project_memory sees seeded confirmed + newly saved inferred');
  assert.equal(shared.forgotLockedReq, true, 'forget_project_memory refuses locked/confirmed without confirmation');

  for (const name of ['save_project_memory', 'list_project_memory', 'forget_project_memory']) {
    const ev = events.find((e) => e.type === 'tool_result' && e.payload?.toolName === name);
    assert.ok(ev, 'tool_result for ' + name);
    assert.notEqual(ev.payload.isError, true, 'tool ' + name + ' succeeded: ' + JSON.stringify(ev.payload).slice(0, 300));
  }
  // Snapshot preserved on turn row even though conversation focus moved to shot 4
  const turnRow = await db.query('SELECT workspace_focus_json FROM conversation_turn WHERE id = ?', [turnId]);
  const snap = JSON.parse(String(turnRow.rows[0].workspace_focus_json));
  assert.deepEqual(snap.shotIds, [s3.id], 'turn snapshot stays on shot 3 after user clicked shot 4');
  assert.ok(!snap.shotIds.includes(s4.id));

  // Retry/edit keeps same focus snapshot
  const retry = await app.inject({ method: 'POST', url: '/v1/conversations/' + conv.id + '/turns/' + turnId + '/retry', headers, payload: {} });
  assert.equal(retry.statusCode, 202, retry.body);
  const retryTurn = retry.json().turn;
  const retryRow = await db.query('SELECT workspace_focus_json FROM conversation_turn WHERE id = ?', [retryTurn.id]);
  assert.equal(JSON.parse(String(retryRow.rows[0].workspace_focus_json)).shotIds[0], s3.id);
  faux.setResponses([fauxAssistantMessage([fauxText('重试完成')])]);
  await waitForTurn(app, headers, conv.id, retryTurn.id, 15000);
});
