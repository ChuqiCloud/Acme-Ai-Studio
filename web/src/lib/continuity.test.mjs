import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Continuity panel presentation rules (task P3-13) are transpiled from the shipped TypeScript and
 * checked directly: a locked asset reads as locked, empty shots are never listed as affected,
 * and a repair plan separates redo from reuse.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'continuity.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'continuity-test-'));
const modulePath = join(dir, 'continuity.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const continuity = await import(pathToFileURL(modulePath).href);

test('P3-13 continuity labels: slots, lock state, repair actions', () => {
  assert.equal(continuity.slotLabel('boardFrame'), '分镜图');
  assert.equal(continuity.slotLabel('videoTake'), '视频');
  assert.equal(continuity.slotLabel('unknown'), 'unknown');
  assert.equal(continuity.lockActionLabel('lock'), '锁定');
  assert.equal(continuity.lockActionLabel('unlock'), '解锁');
  assert.equal(continuity.repairActionLabel('redo'), '重做');
  assert.equal(continuity.repairActionLabel('reuse'), '沿用');
  assert.equal(continuity.nodeKeyLabel('board:s1'), 'board · s1');

  const unlocked = continuity.effectiveLock({ revisions: [{ revisionId: 'r1', revisionNo: 1 }], lockedRevisionId: null });
  assert.equal(unlocked.locked, false);
  assert.equal(unlocked.label, '未锁定');
  const locked = continuity.effectiveLock({ revisions: [{ revisionId: 'r1', revisionNo: 1 }, { revisionId: 'r2', revisionNo: 2, label: '蓝色风衣' }], lockedRevisionId: 'r2' });
  assert.equal(locked.locked, true);
  assert.equal(locked.label, '已锁定 v2 蓝色风衣');
});

test('P3-13 impact summary counts affected shots, empty shots and cuts', () => {
  const preview = {
    affectedShots: [
      { shotId: 's1', affectedNodeKeys: ['motion:s1', 'board:s1'] },
      { shotId: 's3', affectedNodeKeys: ['board:s3'] },
    ],
    unaffectedEmptyShotIds: ['s2'],
    cutRevisionIds: ['c1'],
  };
  assert.equal(continuity.impactSummary(preview), '受影响 2 镜 · 空镜 1 个不变 · 涉及 1 条剪辑（可回放）');
  assert.deepEqual(continuity.affectedShotIds(preview), ['s1', 's3']);
  assert.deepEqual(continuity.selectableNodeKeys(preview), ['board:s1', 'board:s3', 'motion:s1']);
  assert.equal(continuity.impactSummary({ affectedShots: [], unaffectedEmptyShotIds: ['s2'], cutRevisionIds: [] }), '受影响 0 镜 · 空镜 1 个不变');
});

test('P3-13 repair plan summary separates redo and reuse', () => {
  const plan = {
    selectedNodeKeys: ['board:s1'],
    totalAmount: 7,
    nodes: [
      { action: 'redo' },
      { action: 'reuse' },
      { action: 'reuse' },
    ],
  };
  assert.equal(continuity.planSummary(plan), '重做 1 项 · 沿用 2 项 · 返修报价 7 分');
  assert.equal(continuity.versionLabel({ outputSlot: 'boardFrame', unitIndex: 0, batchId: '1234567890' }), '分镜图 · 批次 12345678');
  assert.equal(continuity.versionLabel({ outputSlot: 'boardFrame', unitIndex: 1, batchId: '1234567890' }), '分镜图 #2 · 批次 12345678');
  assert.equal(continuity.lockRefusalMessage('ASSET_LOCKED'), '该资产已锁定到其他版本，先解锁或改回锁定版本后再试');
  assert.equal(continuity.lockRefusalMessage('ASSET_NOT_LOCKED'), '该资产当前没有锁定');
  assert.equal(continuity.lockRefusalMessage(null), null);
  assert.equal(continuity.shotBindingLabel({ shotNo: 1, title: '开场', role: 'character', revisionNo: 2 }), '第 1 镜 开场 · character v2');
});
