import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Cross-client sync overview presentation (P4-06): the PC home panel and the phone screen share
 * these labels for skills, approval scope, settings, egress routes and repair shots.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'syncOverview.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'sync-overview-test-'));
const modulePath = join(dir, 'syncOverview.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const sync = await import(pathToFileURL(modulePath).href);

test('P4-06 sync labels: skills, egress, settings, repair reasons and blocking codes', () => {
  assert.equal(sync.syncRoleLabel('owner'), '所有者');
  assert.equal(sync.syncRoleLabel('reviewer'), '审片');
  assert.equal(sync.syncRoleLabel('guest'), 'guest');
  assert.equal(sync.syncSkillKindLabel('image'), '图像');
  assert.equal(sync.syncSkillScopeLabel('character-look'), '角色造型');
  assert.equal(sync.syncSkillStatusLabel('published'), '已发布');
  assert.equal(sync.syncEgressPolicyLabel('internal_only'), '仅内部路由');
  assert.equal(sync.syncEgressPolicyLabel('external_allowed'), '允许外部路由');
  assert.equal(sync.syncZoneLabel('external'), '外部');
  assert.equal(sync.syncSettingKindLabel('character'), '角色');
  assert.equal(sync.syncSlotLabel('characterSheet'), '角色设定');
  assert.equal(sync.syncSlotLabel('sceneRefs'), '场景参考');
  assert.equal(sync.syncApprovalStatusLabel('superseded'), '已被新报价替换');
  assert.equal(sync.syncBlockingLabel('QUOTE_STALE'), '报价条款已变化，需要重新报价');
  assert.equal(sync.syncBlockingLabel('SOMETHING_NEW'), 'SOMETHING_NEW');
  assert.equal(sync.syncRepairReasonLabel('rejected'), '审片退回');
  assert.equal(sync.syncRepairReasonLabel('repair_plan'), '返修计划');
  assert.equal(sync.syncRepairReasonTone('rejected'), 'bad');
  assert.equal(sync.syncRepairReasonTone('blocking_annotation'), 'bad');
  assert.equal(sync.syncRepairReasonTone('needs_recheck'), 'warn');
  assert.equal(sync.syncRepairReasonTone('repair_plan'), 'neutral');
});

test('P4-06 sync differences: server message wins, code label is the fallback', () => {
  assert.equal(sync.syncDifferenceText({ code: 'SKILL_VERSION_CHANGED', field: 'skills', expected: '1.0.0', actual: '1.1.0', message: '技能版本已变化' }), '技能版本已变化');
  assert.equal(sync.syncDifferenceText({ code: 'SKILL_VERSION_CHANGED', field: 'skills', expected: '1.0.0', actual: '1.1.0', message: '' }), '技能版本已变化（skills）');
  assert.equal(sync.syncDifferenceText({ code: 'EGRESS_POLICY_CHANGED', field: 'egressPolicy', expected: 'external_allowed', actual: 'internal_only', message: '   ' }), '外发策略已变化（egressPolicy）');
});

test('P4-06 sync overview: only image artifacts with a file are previewed; headline and facts follow the counts', () => {
  const card = {
    assetId: 'a1', name: '林夏', kind: 'character', lockedRevisionId: null, lockedRevisionNo: null, finalizedRevisionId: null,
    revisions: [], shots: [],
    producedArtifacts: [
      { artifactId: 'art1', outputSlot: 'characterSheet', unitIndex: 0, checksum: 'c1', adoptedRevisionId: 'r1', fileId: 'f1', contentType: 'image/png', mediaObjectId: 'm1' },
      { artifactId: 'art2', outputSlot: 'characterSheet', unitIndex: 1, checksum: 'c2', adoptedRevisionId: null, fileId: null, contentType: 'image/png', mediaObjectId: null },
      { artifactId: 'art3', outputSlot: 'sceneRefs', unitIndex: 0, checksum: 'c3', adoptedRevisionId: null, fileId: 'f3', contentType: 'application/json', mediaObjectId: 'm3' },
    ],
    preview: { artifactId: 'art1', fileId: 'f1', contentType: 'image/png', outputSlot: 'characterSheet', unitIndex: 0, checksum: 'c1' },
  };
  assert.deepEqual(sync.syncSettingImages(card).map((art) => art.artifactId), ['art1']);

  const scope = {
    quoteId: 'q1', status: 'open', currency: 'CNY', totalAmount: 1200, reserveCeiling: 1200, digest: 'd', skillPlanDigest: null,
    scopeMode: 'shots', scopeShotIds: ['s1', 's2'], shotIds: ['s1', 's2'], shots: [], nodeCount: 3, selection: [],
    expiresAt: '2027-01-01T00:00:00.000Z', quotedAt: null, actorUserId: 'u1', supersededByQuoteId: null, fresh: false, checkedAt: 'x',
    differences: [{ code: 'SKILL_VERSION_CHANGED', field: 'skills', expected: '1.0.0', actual: '1.1.0', message: '' }],
    canConfirm: false, canRequote: true, blockingReasons: ['QUOTE_STALE'], batchId: null,
    budget: { projectId: 'p1', budgetLimit: 10000, committed: 0, held: 0, spent: 0, disputed: 0, available: 10000 },
  };
  const overview = {
    version: '2026-12-31.p4-06', generatedAt: '2026-12-31T00:00:00.000Z',
    project: { id: 'p1', name: '雾港夜航', template: 'live_drama', aspect: '9:16', status: 'active', budgetLimit: 10000, egressPolicy: 'internal_only', policyVersion: 2, role: 'owner' },
    combination: { skills: [{}, {}, {}], pins: [], presets: [], builtinPresets: [] },
    approvalScope: scope, settingCards: [card],
    egress: { egressPolicy: 'internal_only', policyVersion: 2, updatedAt: 'x', routes: [{}, {}] },
    repairShots: [{ shotId: 's1' }],
    counts: { skills: 3, settingCards: 1, routes: 2, repairShots: 1 },
  };
  assert.equal(sync.syncOverviewHeadline(overview), '3 项技能 · 1 项设定 · 2 条路由 · 1 个待修复镜头');
  const facts = sync.syncApprovalFacts(overview);
  assert.deepEqual(facts.map((f) => f.label), ['状态', '节点', '范围', '条款', '可确认']);
  assert.equal(facts.find((f) => f.label === '范围').value, '指定 2 个镜头');
  assert.equal(facts.find((f) => f.label === '条款').value, '已变化（1 处差异）');
  assert.equal(facts.find((f) => f.label === '可确认').value, '报价条款已变化，需要重新报价');
  assert.deepEqual(sync.syncApprovalFacts({ ...overview, approvalScope: null }), []);
});
