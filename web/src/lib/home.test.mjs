import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * The project home helpers are pure rules the browser applies before it writes anything:
 * template metadata (the only template ids the server accepts), script splitting for the import
 * wizard and the activity-line translator. They are tested against the same TypeScript source
 * the app compiles, bundled by the esbuild copy Vite already depends on so the module graph is
 * the real one rather than hand-copied logic.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'home-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const entry = join(dir, 'entry.ts');
writeFileSync(
  entry,
  "export * from " + JSON.stringify(join(root, 'src', 'lib', 'templates').replace(/\\/g, '/')) + ";\n" +
  "export * as wizard from " + JSON.stringify(join(root, 'src', 'lib', 'wizard').replace(/\\/g, '/')) + ";\n" +
  "export * as events from " + JSON.stringify(join(root, 'src', 'lib', 'events').replace(/\\/g, '/')) + ";\n",
  'utf8',
);
const outfile = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', outfile, logLevel: 'silent' });
const mod = await import(pathToFileURL(outfile).href);
const templates = mod;
const wizard = mod.wizard;
const events = mod.events;

test('the three template entries are the server accepted template ids', () => {
  assert.deepEqual(templates.PROJECT_TEMPLATES.map((t) => t.id).sort(), ['brand_film', 'comic_drama', 'live_drama']);
  assert.equal(templates.isProjectTemplateId('comic_drama'), true);
  assert.equal(templates.isProjectTemplateId('short_drama'), false);
  assert.equal(templates.templateLabel('comic_drama'), '漫剧');
  assert.equal(templates.templateLabel('legacy_value'), 'legacy_value');
  assert.equal(templates.templateDefaultAspect('brand_film'), '16:9');
  assert.equal(templates.templateDefaultAspect('live_drama'), '9:16');
});

test('script text splits on blank lines and drops empty blocks', () => {
  assert.deepEqual(wizard.splitScript('第一段\n还是第一段\n\n\n第二段\r\n\r\n   \n\n第三段'), [
    '第一段\n还是第一段',
    '第二段',
    '第三段',
  ]);
  assert.deepEqual(wizard.splitScript('   '), []);
  assert.deepEqual(wizard.splitScript('\uFEFF只有一段'), ['只有一段']);
});

test('script limits are reported before anything is created', () => {
  assert.equal(wizard.scriptProblem(['ok', 'fine']), null);
  assert.match(wizard.scriptProblem(Array.from({ length: 501 }, () => 'x')), /最多 500 段/);
  assert.match(wizard.scriptProblem(['ok', 'x'.repeat(50001)]), /第 2 段超过/);
});

test('budget input becomes integer minor units or null', () => {
  assert.equal(wizard.parseBudgetInput(''), 0);
  assert.equal(wizard.parseBudgetInput('90'), 9000);
  assert.equal(wizard.parseBudgetInput(' 90.5 '), 9050);
  assert.equal(wizard.parseBudgetInput('133.00'), 13300);
  assert.equal(wizard.parseBudgetInput('0.09'), 9);
  assert.equal(wizard.parseBudgetInput('12.345'), null);
  assert.equal(wizard.parseBudgetInput('-3'), null);
  assert.equal(wizard.parseBudgetInput('abc'), null);
  assert.equal(wizard.parseBudgetInput('1e3'), null);
});

test('activity records become readable lines and unknown types are kept', () => {
  const at = '2026-12-29T10:00:00.000Z';
  const line = (type, payload) => events.describeProjectEvent({ id: '1', projectId: 'p', type, actorUserId: null, payload, createdAt: at });
  assert.deepEqual(line('project.created', { name: '雾港夜航', template: 'live_drama', egressPolicy: 'internal_only' }), {
    title: '创建项目', detail: '雾港夜航 · 短剧 · 仅内网',
  });
  assert.deepEqual(line('script.revision_created', { revisionNo: 2, paragraphCount: 7 }), {
    title: '保存剧本修订', detail: '第 2 版 · 7 段',
  });
  assert.deepEqual(line('shot.created', { shotNo: 3, title: '阿遥抬头看灯' }), {
    title: '新增镜头', detail: '#3 · 阿遥抬头看灯',
  });
  assert.deepEqual(line('file.created', { name: '剧本.md', byteSize: 2048 }), {
    title: '上传文件', detail: '剧本.md · 2.0 KB',
  });
  assert.deepEqual(line('asset.created', { kind: 'character', name: '阿遥' }), {
    title: '新建资产', detail: '角色 · 阿遥',
  });
  assert.deepEqual(line('skill.revoked', { packageId: 'builtin.board', version: '1.0.0' }), {
    title: '撤回 Skill 授权', detail: 'builtin.board · 1.0.0',
  });
  assert.deepEqual(line('some.future_event', {}), { title: 'some.future_event', detail: '' });
});
