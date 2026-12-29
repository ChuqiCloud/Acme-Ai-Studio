import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMockVendorApp } from '../dist/mock-vendor/server.js';
import { createWorkerLoop } from '../dist/runtime.js';
import { buildNodePrompt, unitPrompt, promptHash, unitViewLabel } from '../dist/domain/prompt-builder.js';

/**
 * P3-12b playable prompts. The prompt a vendor route receives is resolved on the server at
 * compile time from frozen facts (skill directive, shot, scene, bound asset revisions), frozen
 * into quote_node with its sha256, bound into the plan and quote digests, and submitted verbatim
 * by the batch (plus a deterministic view suffix for multi-unit nodes). The full script, unrelated
 * characters and raw skill text never enter a prompt; a video route receives only this shot's
 * prompt and its first frame; image routes receive only the images this node needs.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'ppowner', { password: 'ppowner-pass-12345' });
  const ownerAuth = await loginViaApi(app, 'ppowner', 'ppowner-pass-12345');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '雾港纪事', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  return { ...ctx, projectId, ownerAuth };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 4, rateLimitPerMinute: 60, apiKey: 'sk-prompt-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion: '1', operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  })).statusCode, 201);
  assert.equal((await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: modelId + ':1:' + operation, channelId: ch.id, region: opts.region ?? 'us' } })).statusCode, 201);
  assert.equal((await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: 'v1', currency: 'CNY', items },
  })).statusCode, 201);
  return { channelId: ch.id };
}

async function seed(ctx) {
  const { db, projectId } = ctx;
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '海雾压低', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '橙衣少女', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '衣角磨损', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '旧灯塔', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '灯束扫海', '{}', null, now]);
  const unused = 'SCRIPT_ONLY_MARKER_不要出现';
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s1', projectId, 'e1', 'sc1', 1, '崖边停步', '阿遥在崖边停步', 'wide', 'static', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s2', projectId, 'e1', 'sc1', 2, '灯塔空镜', unused, 'wide', 'static', 125, 'planned', null, now, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-s1', projectId, 's1', 'character', 'ar1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-s1', projectId, 's1', 'scene', 'sr1', null, now]);
  await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-s2', projectId, 's2', 'scene', 'sr1', null, now]);
}

function assetFact(role, name, label, detail = '') {
  return { role, assetId: 'a-' + label, assetName: name, assetDescription: '', revisionId: 'r-' + label, revisionLabel: label, revisionDescription: detail };
}

test('P3-12b prompt builder: deterministic, filtered by output slot, sha256 and view suffix', () => {
  const shot = {
    shotId: 's1', shotNo: 1, title: '崖边停步', description: '阿遥在崖边停步', shotSize: 'wide', cameraMove: 'static', durationFrames: 125,
    scene: { title: '南岬', location: '南岬灯塔', timeOfDay: '夜', description: '' },
    assets: [assetFact('character', '阿遥', '橙色风衣', '衣角磨损'), assetFact('prop', '提灯', '铜制提灯', '铜面有划痕'), assetFact('scene', '南岬灯塔', '夜', '灯束扫海')],
  };
  const base = {
    skill: { packageId: 'builtin.character', title: '角色多视图', description: '正面、侧面、背面与服饰细节', outputSlot: 'characterSheet', scope: 'batch' },
    shot, range: [shot], projectName: '雾港纪事', units: 4, unitsUnit: '张', outputIndex: 0, durationSeconds: null, overrideReason: null,
  };
  const sheet = buildNodePrompt(base);
  assert.equal(sheet, buildNodePrompt({ ...base }), 'same facts, same bytes');
  assert.equal(promptHash(sheet), sha256(sheet));
  assert.match(promptHash(sheet), /^[0-9a-f]{64}$/);
  assert.match(sheet, /^角色多视图（builtin\.character · characterSheet · 4 张）\n要求：正面、侧面、背面与服饰细节/);
  assert.match(sheet, /- 角色：阿遥（橙色风衣） — 衣角磨损/);
  assert.equal(sheet.includes('提灯'), false, 'a character sheet never receives prop or scene lines');
  assert.equal(sheet.includes('南岬灯塔'), false);
  assert.equal(sheet.includes('崖边停步'), false, 'a shared character sheet never carries a representative shot');
  assert.equal(sheet.includes('画面：'), false);

  const scenePrompt = buildNodePrompt({ ...base, skill: { ...base.skill, packageId: 'builtin.scene', title: '场景参考', outputSlot: 'sceneRefs' }, units: 2 });
  assert.match(scenePrompt, /^场景参考（builtin\.scene · sceneRefs · 2 张）/);
  assert.match(scenePrompt, /- 场景：南岬灯塔（夜） — 灯束扫海/);
  assert.equal(scenePrompt.includes('阿遥'), false, 'a scene ref never receives character lines');
  assert.equal(scenePrompt.includes('崖边停步'), false, 'a shared scene ref never carries a representative shot');

  const board = buildNodePrompt({ ...base, skill: { ...base.skill, packageId: 'builtin.board', title: '分镜构图', description: '逐镜绑定设定，构图并输出首帧', outputSlot: 'boardFrame', scope: 'shot' }, units: 1, unitsUnit: '' });
  assert.match(board, /^分镜构图（builtin\.board · boardFrame）\n/);
  assert.match(board, /镜 1「崖边停步」，景别 全景，运镜 固定，时长 5 秒/);
  assert.match(board, /画面：阿遥在崖边停步/);
  assert.match(board, /- 场景：南岬 · 南岬灯塔 · 夜/);
  assert.ok(board.includes('- 角色：阿遥（橙色风衣）'));
  assert.ok(board.includes('- 场景：南岬灯塔（夜）'));

  const project = buildNodePrompt({ ...base, skill: { ...base.skill, packageId: 'builtin.style', title: '统一画风', description: '建立色板、光线、线条与禁改项', outputSlot: 'styleGuide', scope: 'batch' }, shot: null, range: [shot], units: 1, unitsUnit: '' });
  assert.match(project, /项目：雾港纪事/);
  assert.match(project, /镜头范围（1 镜）：/);
  assert.match(project, /- 镜 1「崖边停步」/);

  const video = buildNodePrompt({ ...base, skill: { ...base.skill, packageId: 'builtin.motion', title: '镜头试拍', description: '用分镜作首帧，生成每镜 5 秒候选', outputSlot: 'videoTake', scope: 'shot' }, units: 5, unitsUnit: '秒' });
  assert.match(video, /^镜头试拍（builtin\.motion · videoTake · 5 秒）/);

  // Unit suffix: only multi-unit nodes, deterministic view labels.
  assert.equal(unitPrompt(board, 'boardFrame', 0, 1), board, 'single-unit prompts carry no suffix');
  assert.equal(unitPrompt(sheet, 'characterSheet', 0, 4), sheet + '\n本次输出（1/4）：正面');
  assert.equal(unitPrompt(sheet, 'characterSheet', 3, 4), sheet + '\n本次输出（4/4）：细节');
  assert.equal(unitPrompt(scenePrompt, 'sceneRefs', 1, 2), scenePrompt + '\n本次输出（2/2）：地标细节');
  assert.equal(unitViewLabel('videoTake', 0), '输出1');
});

test('P3-12b compile: prompts resolve from frozen facts per node and change with the facts', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await seed(ctx);
    const auth = { authorization: 'Bearer ' + ownerAuth.token };
    const post = (payload) => app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-plans', headers: auth, payload });
    const first = await post({ packageIds: CHAIN });
    assert.equal(first.statusCode, 200, first.body);
    const plan = first.json();
    const byKey = new Map(plan.nodes.map((n) => [n.nodeKey, n]));
    for (const node of plan.nodes) {
      assert.ok(typeof node.prompt === 'string' && node.prompt.length > 0, 'every node has a resolved prompt: ' + node.nodeKey);
      assert.equal(node.promptHash, sha256(node.prompt), 'promptHash is sha256 of prompt: ' + node.nodeKey);
    }
    const style = byKey.get('style:style|project');
    assert.match(style.prompt, /^统一画风（builtin\.style · styleGuide）\n要求：建立色板、光线、线条与禁改项\n项目：雾港纪事\n镜头范围（2 镜）：/);
    assert.ok(style.prompt.includes('- 镜 1「崖边停步」，景别 全景，运镜 固定，时长 5 秒'));
    assert.ok(style.prompt.includes('- 镜 2「灯塔空镜」，景别 全景，运镜 固定，时长 5 秒'));
    assert.equal(style.prompt.includes('SCRIPT_ONLY_MARKER'), false, 'a project-scope prompt never copies shot descriptions or script text');
    assert.equal(style.prompt.includes('# 镜头试拍'), false, 'raw skill instructions are never copied into a prompt');

    const character = plan.nodes.find((n) => n.skillId === 'character');
    assert.match(character.prompt, /^角色多视图（builtin\.character · characterSheet · 4 张）\n要求：正面、侧面、背面与服饰细节\n出场与设定：\n- 角色：阿遥（橙色风衣） — 衣角磨损$/);
    assert.equal(character.prompt.includes('- 场景：南岬灯塔'), false, 'character sheet prompt filters out scene assets');
    assert.equal(character.prompt.includes('画面：'), false, 'a shared character sheet never carries a shot description');
    const scene = plan.nodes.find((n) => n.skillId === 'scene');
    assert.match(scene.prompt, /^场景参考（builtin\.scene · sceneRefs · 2 张）\n要求：空间全景与地标细节，标注光向\n出场与设定：\n- 场景：南岬灯塔（夜） — 灯束扫海$/);
    assert.equal(scene.prompt.includes('阿遥'), false, 'scene prompt filters out character assets');

    const boardS1 = byKey.get('board:s1');
    assert.match(boardS1.prompt, /^分镜构图（builtin\.board · boardFrame）\n要求：逐镜绑定设定，构图并输出首帧\n镜 1「崖边停步」，景别 全景，运镜 固定，时长 5 秒\n画面：阿遥在崖边停步\n- 场景：南岬 · 南岬灯塔 · 夜 — 海雾压低\n出场与设定：\n- 角色：阿遥（橙色风衣） — 衣角磨损\n- 场景：南岬灯塔（夜） — 灯束扫海$/);
    const boardS2 = byKey.get('board:s2');
    assert.equal(boardS2.prompt.includes('- 角色：'), false, 'an empty shot prompt never pulls in a character');
    assert.ok(boardS2.prompt.includes('- 场景：南岬灯塔（夜）'));
    const motionS1 = byKey.get('motion:s1');
    assert.match(motionS1.prompt, /^镜头试拍（builtin\.motion · videoTake · 5 秒）/);
    assert.ok(motionS1.prompt.includes('镜 1「崖边停步」'));
    assert.equal(motionS1.prompt.includes('SCRIPT_ONLY_MARKER'), false, 'a video prompt carries only its own shot');

    // Selection order cannot change the prompt: identical facts, identical prompt and hash.
    const reversed = await post({ packageIds: [...CHAIN].reverse() });
    assert.equal(reversed.json().digest, plan.digest);
    for (const node of reversed.json().nodes) {
      const same = byKey.get(node.nodeKey);
      assert.equal(node.prompt, same.prompt);
      assert.equal(node.promptHash, same.promptHash);
    }

    // A shot edit changes the prompt hash and the plan digest: the prompt is part of the plan.
    await db.query('UPDATE shot SET title = ? WHERE id = ?', ['崖边回望', 's1']);
    const edited = (await post({ packageIds: CHAIN })).json();
    const editedBoard = edited.nodes.find((n) => n.nodeKey === 'board:s1');
    assert.ok(editedBoard.prompt.includes('镜 1「崖边回望」'));
    assert.notEqual(editedBoard.promptHash, boardS1.promptHash);
    assert.notEqual(edited.digest, plan.digest);
  } finally {
    await cleanup();
  }
});
