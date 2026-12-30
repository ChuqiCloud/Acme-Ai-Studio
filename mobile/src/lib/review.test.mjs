import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone single-shot review presentation rules (P4-03), kept in lockstep with the web panel
 * (web/src/lib/review.ts) and the server's notification payloads.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'review.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'mobile-review-test-'));
const modulePath = join(dir, 'review.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const review = await import(pathToFileURL(modulePath).href);

test('P4-03 review labels: stale decisions never read as a clean pass', () => {
  assert.equal(review.reviewDecisionLabel('approved'), '通过');
  assert.equal(review.reviewDecisionLabel('rejected'), '驳回');
  assert.equal(review.reviewDecisionTone('approved'), 'ok');
  assert.equal(review.reviewDecisionTone('rejected'), 'bad');
  const stale = { needsRecheck: true, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 2 };
  assert.equal(review.reviewShotStatusLabel(stale), '待复核');
  assert.equal(review.reviewShotStatusTone(stale), 'warn');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: { decision: 'approved' }, blockingAnnotationCount: 0, annotationCount: 0 }), '已通过');
  assert.equal(review.reviewShotStatusTone({ needsRecheck: false, latestDecision: { decision: 'rejected' }, blockingAnnotationCount: 0, annotationCount: 0 }), 'bad');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: null, blockingAnnotationCount: 1, annotationCount: 1 }), '有阻断批注');
  assert.equal(review.reviewShotStatusLabel({ needsRecheck: false, latestDecision: null, blockingAnnotationCount: 0, annotationCount: 0 }), '待审');
});

test('P4-03 review labels: candidate tone prefers adopted, then recheck, then decision', () => {
  assert.equal(review.candidateStatusLabel({ adopted: true, needsRecheck: true, blockingAnnotationCount: 3, latestDecision: { decision: 'rejected' } }), '已采纳');
  assert.equal(review.candidateStatusTone({ adopted: true, needsRecheck: true, blockingAnnotationCount: 3, latestDecision: { decision: 'rejected' } }), 'ok');
  assert.equal(review.candidateStatusLabel({ adopted: false, needsRecheck: true, blockingAnnotationCount: 0, latestDecision: { decision: 'approved' } }), '待复核');
  assert.equal(review.candidateStatusTone({ adopted: false, needsRecheck: true, blockingAnnotationCount: 0, latestDecision: null }), 'warn');
  assert.equal(review.candidateStatusTone({ adopted: false, needsRecheck: false, blockingAnnotationCount: 0, latestDecision: { decision: 'approved' } }), 'ok');
  assert.equal(review.candidateStatusTone({ adopted: false, needsRecheck: false, blockingAnnotationCount: 2, latestDecision: null }), 'bad');
  assert.equal(review.candidateStatusTone({ adopted: false, needsRecheck: false, blockingAnnotationCount: 0, latestDecision: null }), 'neutral');
});

test('P4-03 review: annotations anchor to the exact version and frame', () => {
  assert.equal(review.reviewAnnotationAnchor({ scope: 'candidate', candidateVersion: 2, sourceFrame: 12, cutRevisionNo: null, sequenceFrame: null }), '候选 V2 · 源帧 12');
  assert.equal(review.reviewAnnotationAnchor({ scope: 'cut', candidateVersion: null, sourceFrame: null, cutRevisionNo: 1, sequenceFrame: 30 }), '粗剪 R1 · 序列帧 30');
  assert.equal(review.reviewAnnotationAnchor({ scope: 'candidate', candidateVersion: null, sourceFrame: null, cutRevisionNo: null, sequenceFrame: null }), '候选 V? · 源帧 ?');
});

test('P4-03 notifications: summaries stay symbolic (ids, versions, frames only)', () => {
  assert.equal(review.notificationKindLabel('review.assigned'), '指派审核');
  assert.equal(review.notificationKindLabel('review.annotated'), '新批注');
  assert.equal(review.notificationKindLabel('review.decided'), '审核结论');
  assert.equal(review.notificationKindLabel('review.version_changed'), '版本变更');
  assert.equal(review.notificationKindTone('review.assigned'), 'blue');
  assert.equal(review.notificationKindTone('review.annotated'), 'warn');
  assert.equal(review.notificationKindTone('review.decided'), 'ok');
  assert.equal(review.notificationKindTone('review.version_changed'), 'bad');
  assert.equal(review.notificationSummary({ kind: 'review.assigned', payload: { shotNo: 3, candidateVersion: 2 } }), '第 3 镜 指派审核 V2');
  assert.equal(review.notificationSummary({ kind: 'review.annotated', payload: { shotNo: 3, candidateVersion: 2, sourceFrame: 12, blocking: true } }), '第 3 镜 V2 源帧 12 新增阻断批注');
  assert.equal(review.notificationSummary({ kind: 'review.annotated', payload: { shotNo: 3, candidateVersion: 2, sourceFrame: 12 } }), '第 3 镜 V2 源帧 12 新增批注');
  assert.equal(review.notificationSummary({ kind: 'review.annotated', payload: { sequenceFrame: 30, cutRevisionNo: 4, blocking: false } }), '粗剪 R4 序列帧 30 新增批注');
  assert.equal(review.notificationSummary({ kind: 'review.decided', payload: { shotNo: 3, candidateVersion: 2, decision: 'rejected' } }), '第 3 镜 V2 审核结论：驳回');
  assert.equal(review.notificationSummary({ kind: 'review.version_changed', payload: { shotNo: 3, candidateVersion: 4 } }), '第 3 镜 版本变更 V4，需要重新核对');
  assert.equal(review.notificationSummary({ kind: 'review.version_changed', payload: {} }), '镜头 版本变更 ，需要重新核对');
});

test('P4-03 review: pickShotReview isolates one shot and orders candidates by version', () => {
  const shot = (shotId, shotNo) => ({
    shotId, shotNo, title: '镜 ' + shotNo, assignment: null, assignments: [], latestDecision: null, decisions: [],
    annotationCount: 0, blockingAnnotationCount: 0, adoptionId: null, adoptedCandidateId: null, adoptedCandidateVersion: null, needsRecheck: false,
  });
  const cand = (candidateId, shotId, version, adopted) => ({
    candidateId, shotId, version, adoptionId: null, adopted, assignment: null, latestDecision: null, annotationCount: 0, blockingAnnotationCount: 0, needsRecheck: false,
  });
  const state = {
    projectId: 'p1',
    shots: [shot('s1', 1), shot('s2', 2)],
    candidates: [cand('c2', 's1', 2, true), cand('c9', 's2', 1, false), cand('c1', 's1', 1, false)],
    annotations: [], decisions: [],
    counts: { assignments: 0, annotations: 0, blockingAnnotations: 0, decisions: 0, needsRecheck: 0 },
  };
  const view = review.pickShotReview(state, 's1');
  assert.equal(view.shot.shotNo, 1);
  assert.deepEqual(view.candidates.map((c) => c.candidateId), ['c1', 'c2'], 'ordered by version');
  assert.equal(review.pickShotReview(state, 'missing'), null);
  assert.equal(review.candidateIsCurrentForShot({ adoptionId: null, adoptedCandidateId: null }, { candidateId: 'c1', adoptionId: null, adopted: false }), true);
  assert.equal(review.candidateIsCurrentForShot({ adoptionId: 'a1', adoptedCandidateId: 'c2' }, { candidateId: 'c2', adoptionId: 'a1', adopted: true }), true);
  assert.equal(review.candidateIsCurrentForShot({ adoptionId: 'a1', adoptedCandidateId: 'c2' }, { candidateId: 'c1', adoptionId: 'a0', adopted: false }), false);
  assert.equal(review.candidatePreviewPath('p1', 'c2'), '/v1/projects/p1/review/candidates/c2/preview');
});
