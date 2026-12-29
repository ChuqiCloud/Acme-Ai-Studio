import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Review panel presentation rules (task P3-10) are transpiled from the shipped TypeScript and
 * checked directly: a stale decision must never read as a clean pass, and notification summaries
 * must stay symbolic.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'review.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'review-test-'));
const modulePath = join(dir, 'review.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const review = await import(pathToFileURL(modulePath).href);

test('P3-10 review labels: decisions, scopes, anchors and stale status', () => {
  assert.equal(review.reviewDecisionLabel('approved'), '通过');
  assert.equal(review.reviewDecisionLabel('rejected'), '驳回');
  assert.equal(review.reviewDecisionTone('approved'), 'ok');
  assert.equal(review.reviewDecisionTone('rejected'), 'bad');
  assert.equal(review.reviewScopeLabel('candidate'), '候选帧');
  assert.equal(review.reviewScopeLabel('cut'), '粗剪序列');
  assert.equal(review.reviewAnnotationAnchor({ scope: 'candidate', candidateVersion: 2, sourceFrame: 12, cutRevisionNo: null, sequenceFrame: null }), '候选 V2 · 源帧 12');
  assert.equal(review.reviewAnnotationAnchor({ scope: 'cut', candidateVersion: null, sourceFrame: null, cutRevisionNo: 1, sequenceFrame: 30 }), '粗剪 R1 · 序列帧 30');

  const staleRow = { needsRecheck: true, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 2 };
  assert.equal(review.reviewShotStatusLabel(staleRow), '待复核');
  assert.equal(review.reviewShotStatusTone(staleRow), 'warn', 'a stale approval must not read as a clean pass');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 0 }), '已通过');
  assert.equal(review.reviewShotStatusTone({ needsRecheck: false, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 0 }), 'ok');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: { decision: 'rejected' }, blockingAnnotationCount: 0, annotationCount: 0 }), '已驳回');
  assert.equal(review.reviewShotStatusTone({ needsRecheck: false, latestDecision: { decision: 'rejected' }, blockingAnnotationCount: 0, annotationCount: 0 }), 'bad');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: null, blockingAnnotationCount: 1, annotationCount: 1 }), '有阻断批注');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: null, blockingAnnotationCount: 0, annotationCount: 1 }), '有批注');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: null, blockingAnnotationCount: 0, annotationCount: 0 }), '待审');
  assert.equal(review.reviewShotStatusTone({ needsRecheck: false, latestDecision: null, blockingAnnotationCount: 1, annotationCount: 1 }), 'bad');
  assert.equal(review.reviewShotAssigneeLabel({ assignment: null }), '尚未指派审核人');
  assert.equal(review.reviewShotAssigneeLabel({ assignment: { assigneeDisplayName: '林审核', candidateVersion: 2 } }), '林审核（V2）');
});

test('P3-10 notifications: kind labels and symbolic summaries never carry text', () => {
  assert.equal(review.notificationKindLabel('review.assigned'), '指派审核');
  assert.equal(review.notificationKindLabel('review.annotated'), '新批注');
  assert.equal(review.notificationKindLabel('review.decided'), '审核结论');
  assert.equal(review.notificationKindLabel('review.version_changed'), '版本变更');
  assert.equal(review.notificationKindTone('review.assigned'), 'blue');
  assert.equal(review.notificationKindTone('review.annotated'), 'warn');
  assert.equal(review.notificationKindTone('review.decided'), 'ok');
  assert.equal(review.notificationKindTone('review.version_changed'), 'bad');

  const assigned = { kind: 'review.assigned', payload: { shotNo: 1, candidateVersion: 1, note: '不要出现的备注' } };
  assert.equal(review.notificationSummary(assigned), '第 1 镜 指派审核 V1');
  assert.ok(!review.notificationSummary(assigned).includes('备注'));
  assert.equal(review.notificationSummary({ kind: 'review.annotated', payload: { shotNo: 1, candidateVersion: 2, sourceFrame: 12, blocking: true, body: '不要出现的批注' } }), '第 1 镜 V2 源帧 12 新增阻断批注');
  assert.equal(review.notificationSummary({ kind: 'review.annotated', payload: { cutRevisionNo: 1, sequenceFrame: 30, blocking: false } }), '粗剪 R1 序列帧 30 新增批注');
  assert.equal(review.notificationSummary({ kind: 'review.decided', payload: { shotNo: 2, candidateVersion: 1, decision: 'rejected', reason: '不要出现的理由' } }), '第 2 镜 V1 审核结论：驳回');
  assert.equal(review.notificationSummary({ kind: 'review.version_changed', payload: { shotNo: 3, candidateVersion: 2 } }), '第 3 镜 版本变更 V2，需要重新核对');
});
