import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * P3-12 shared Skill panel rules are transpiled from the shipped TypeScript and tested directly:
 * presets, per-shot overrides with mandatory reasons, located issues and remedies, and the split
 * between shared and per-shot cost must stay exact.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'skill-panel.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'skill-panel-test-'));
const modulePath = join(dir, 'skill-panel.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const panel = await import(pathToFileURL(modulePath).href);

const SKILLS = [
  { packageId: 'builtin.motion', title: '镜头试拍' },
  { packageId: 'builtin.board', title: '分镜构图' },
  { packageId: 'builtin.scene', title: '场景参考' },
];
const SHOTS = [
  { id: 's1', shotNo: 1, title: '崖边停步' },
  { id: 's2', shotNo: 2, title: '灯塔空镜' },
];

test('skill tick toggles stay canonical and sorted', () => {
  assert.deepEqual(panel.togglePackageId(['builtin.scene'], 'builtin.board'), ['builtin.board', 'builtin.scene']);
  assert.deepEqual(panel.togglePackageId(['builtin.board', 'builtin.scene'], 'builtin.board'), ['builtin.scene']);
});

test('applying a preset drops overrides that named removed packages only', () => {
  const result = panel.applyPresetPackages(['builtin.board', 'builtin.motion'], {
    s1: { reason: '本镜跳过场景', skipPackageIds: ['builtin.scene'], durationSeconds: null },
    s2: { reason: '本镜 8 秒', skipPackageIds: [], durationSeconds: 8 },
  });
  assert.deepEqual(result.packageIds, ['builtin.board', 'builtin.motion']);
  assert.deepEqual(result.removedOverrideShots, ['s1']);
});

test('override validation requires a reason and a real change', () => {
  assert.equal(panel.validateOverride({ reason: '  ', durationSeconds: 8 }).code, 'SHOT_OVERRIDE_REASON_REQUIRED');
  assert.equal(panel.validateOverride({ reason: '原因', skipPackageIds: [], durationSeconds: null }).code, 'SHOT_OVERRIDE_EMPTY');
  assert.equal(panel.validateOverride({ reason: '原因', durationSeconds: 0 }).code, 'SHOT_OVERRIDE_INVALID');
  assert.equal(panel.validateOverride({ reason: '原因', durationSeconds: 121 }).code, 'SHOT_OVERRIDE_INVALID');
  assert.equal(panel.validateOverride({ reason: '原因', durationSeconds: 8 }).ok, true);
  const normalized = panel.normalizeOverride({ reason: ' 长镜头 ', skipPackageIds: ['b', 'a', 'a'], durationSeconds: 8 });
  assert.deepEqual(normalized, { reason: '长镜头', skipPackageIds: ['a', 'b'], durationSeconds: 8 });
});

test('shotRangeParam sends an explicit empty range as-is and falls back to a shots-scoped conversation', () => {
  assert.deepEqual(panel.shotRangeParam([], { scopeMode: 'project', scopeShotIds: [] }), { shotIds: [] });
  assert.deepEqual(panel.shotRangeParam([], { scopeMode: 'shots', scopeShotIds: ['s1'] }), { shotIds: [] });
  assert.deepEqual(panel.shotRangeParam(['s2'], { scopeMode: 'project', scopeShotIds: [] }), { shotIds: ['s2'] });
  assert.deepEqual(panel.shotRangeParam(null, { scopeMode: 'shots', scopeShotIds: ['s1'] }), { shotIds: ['s1'] });
  assert.deepEqual(panel.shotRangeParam(null, { scopeMode: 'project', scopeShotIds: [] }), {});
  assert.notEqual(panel.selectionKey(['builtin.board'], []), panel.selectionKey(['builtin.board'], null));
});

test('liveSkillSelection filters archived shots from display, request range and overrides without widening to whole project', () => {
  const shots = [
    { id: 's1', status: 'draft' },
    { id: 's-archived', status: 'archived' },
    { id: 's2', status: 'draft' },
  ];
  const overrides = {
    's-archived': { reason: '旧镜头覆盖', skipPackageIds: ['builtin.scene'], durationSeconds: null },
    s2: { reason: '有效镜头覆盖', skipPackageIds: ['builtin.scene'], durationSeconds: null },
  };
  // Explicit selection with archived + live shot -> only live shot submitted, archived override dropped.
  const mixed = panel.liveSkillSelection({ shotIds: ['s-archived', 's2'], shotOverrides: overrides }, { scopeMode: 'project', scopeShotIds: [] }, shots, ['builtin.scene']);
  assert.deepEqual(mixed.effectiveShotIds, ['s2']);
  assert.deepEqual(mixed.range, { shotIds: ['s2'] });
  assert.deepEqual(Object.keys(mixed.overrides), ['s2']);
  assert.equal(mixed.archivedFiltered, true);
  assert.equal(mixed.isEmptyRange, false);

  // Explicit selection whose shots were ALL archived -> stays [] (empty range, refused) never whole project {}.
  const allArchived = panel.liveSkillSelection({ shotIds: ['s-archived'], shotOverrides: overrides }, { scopeMode: 'project', scopeShotIds: [] }, shots, ['builtin.scene']);
  assert.deepEqual(allArchived.range, { shotIds: [] });
  assert.deepEqual(allArchived.overrides, {});
  assert.equal(allArchived.isEmptyRange, true);

  // Pinned conversation scope where pinned shots were archived -> stays { shotIds: [] }.
  const pinnedArchived = panel.liveSkillSelection({ shotIds: null, shotOverrides: {} }, { scopeMode: 'shots', scopeShotIds: ['s-archived'] }, shots, []);
  assert.deepEqual(pinnedArchived.range, { shotIds: [] });
  assert.equal(pinnedArchived.isEmptyRange, true);

  // Normal whole-project default has no shotIds key and is not empty when live shots exist.
  const whole = panel.liveSkillSelection({ shotIds: null, shotOverrides: overrides }, { scopeMode: 'project', scopeShotIds: [] }, shots, []);
  assert.deepEqual(whole.range, {});
  assert.deepEqual(whole.effectiveShotIds, ['s1', 's2']);
  assert.equal(whole.pricedShotIds, null);
  assert.deepEqual(Object.keys(whole.overrides), ['s2']);
  assert.equal(whole.archivedFiltered, false);
});

test('pricedShotIds mirrors the range actually sent to the server', () => {
  const project = { scopeMode: 'project', scopeShotIds: [] };
  const pinned = { scopeMode: 'shots', scopeShotIds: ['s1'] };
  assert.equal(panel.pricedShotIds(null, project), null);
  assert.deepEqual(panel.pricedShotIds(null, pinned), ['s1']);
  assert.deepEqual(panel.pricedShotIds([], project), []);
  assert.deepEqual(panel.pricedShotIds([], pinned), []);
  assert.deepEqual(panel.pricedShotIds(['s2'], project), ['s2']);
});

test('default shot range is the conversation scope or the whole project, and an explicit empty list stays empty', () => {
  assert.deepEqual(panel.defaultShotIds(null, { scopeMode: 'project', scopeShotIds: [], allShotIds: ['s1', 's2'] }), ['s1', 's2']);
  assert.deepEqual(panel.defaultShotIds(null, { scopeMode: 'shots', scopeShotIds: ['s2'], allShotIds: ['s1', 's2'] }), ['s2']);
  assert.deepEqual(panel.defaultShotIds([], { scopeMode: 'project', scopeShotIds: [], allShotIds: ['s1', 's2'] }), []);
});

test('pruning keeps only active overrides and selectionKey changes with reason, skips and duration', () => {
  const pruned = panel.pruneOverrides({
    s1: { reason: '有效', durationSeconds: 8 },
    s2: { reason: '', skipPackageIds: [], durationSeconds: null },
  });
  assert.deepEqual(Object.keys(pruned), ['s1']);
  const base = panel.selectionKey(['builtin.board'], ['s1'], { s1: { reason: 'A', durationSeconds: 8 } });
  const reasonChanged = panel.selectionKey(['builtin.board'], ['s1'], { s1: { reason: 'B', durationSeconds: 8 } });
  const durationChanged = panel.selectionKey(['builtin.board'], ['s1'], { s1: { reason: 'A', durationSeconds: 9 } });
  assert.notEqual(base, reasonChanged);
  assert.notEqual(base, durationChanged);
});

test('shared and per-shot cost are split from the frozen quote items without re-adding', () => {
  const quote = {
    totalAmount: 100 + 60 + 40,
    nodes: [
      { nodeKey: 'style:style|project', scope: 'batch' },
      { nodeKey: 'board:s1', scope: 'shot' },
      { nodeKey: 'motion:s1', scope: 'shot' },
    ],
    items: [
      { nodeKey: 'style:style|project', shotId: null, amount: 100 },
      { nodeKey: 'board:s1', shotId: 's1', amount: 60 },
      { nodeKey: 'motion:s1', shotId: 's1', amount: 40 },
    ],
  };
  const split = panel.splitShotCost(quote);
  assert.deepEqual(split, { sharedAmount: 100, perShotAmount: 100, totalAmount: 200 });
  assert.deepEqual(panel.costByShot(quote, ['s1', 's2']), [{ shotId: 's1', amount: 100 }, { shotId: 's2', amount: 0 }]);
});

test('issues expose located shot, providers and remedy labels; clear_shot_override is offered when the server says so', () => {
  const views = panel.issueViews([
    {
      code: 'INPUT_MISSING', message: 'm', hint: '缺场景参考', nodeKey: 'board:s1', skillPackageId: 'builtin.board', slot: 'sceneRefs',
      remedies: ['clear_shot_override', 'select_existing_asset', 'skip_dependent'], shotId: 's1',
      providers: [{ packageId: 'builtin.character', title: '角色多视图' }],
    },
  ], SKILLS);
  assert.equal(views[0].shotId, 's1');
  assert.equal(views[0].skillTitle, '分镜构图');
  assert.deepEqual(views[0].providers.map((p) => p.packageId), ['builtin.character']);
  assert.equal(panel.remedyLabel('clear_shot_override'), '清除该镜覆盖');
  assert.equal(panel.remedyLabel('skip_dependent'), '本镜跳过这个 Skill');
  assert.deepEqual(panel.missingProviders(views[0].__raw ?? { providers: [{ packageId: 'builtin.character', title: '角色多视图' }] }, ['builtin.board']).map((p) => p.packageId), ['builtin.character']);
  assert.deepEqual(panel.missingProviders({ providers: [{ packageId: 'builtin.character', title: '角色多视图' }] }, ['builtin.character']), []);
});

test('override chips resolve shot numbers, titles and skipped skill titles', () => {
  const chips = panel.overrideChips({
    s2: { reason: '空镜不需要角色设定', skipPackageIds: ['builtin.scene'], durationSeconds: null },
    s1: { reason: '改成长镜头', skipPackageIds: [], durationSeconds: 8 },
  }, SHOTS, SKILLS);
  assert.equal(chips.length, 2);
  assert.equal(chips[0].shotId, 's1');
  assert.equal(chips[0].shotNo, 1);
  assert.equal(chips[0].durationSeconds, 8);
  assert.equal(chips[1].shotNo, 2);
  assert.deepEqual(chips[1].skippedTitles, ['场景参考']);
  assert.equal(panel.presetTitle('shoot'), '分镜试拍');
  assert.equal(panel.presetUnavailable({ packageIds: ['builtin.board', 'team.missing'] }, SKILLS).length, 1);
});
