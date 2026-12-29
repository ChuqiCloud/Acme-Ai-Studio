import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * The professional mode presentation rules are transpiled from the shipped TypeScript and tested
 * directly: preview vs in-cut vs adopted vs pending must stay textually distinct so no viewport
 * can confuse them.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'pro.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'pro-test-'));
const modulePath = join(dir, 'pro.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const pro = await import(pathToFileURL(modulePath).href);

function candidate(over = {}) {
  return {
    id: 'c1', generationId: 'g1', projectId: 'p', candidateIndex: 0, status: 'ready', mediaObjectId: 'm1', fileId: 'f1',
    checksum: 'x', contentType: 'image/png', byteSize: 10, width: 1, height: 1, errorCode: null, errorMessage: null, jobId: 'j1',
    createdAt: 't', completedAt: 't', version: 1, variantCount: 1, operation: 'image.generate', prompt: 'p',
    route: { routeId: 'r', channelId: 'ch', modelId: 'm', modelVersion: '1', region: 'cn', zone: 'external' },
    generationStatus: 'succeeded', generationCreatedAt: 't', reviewState: 'pending', ...over,
  };
}
function adoption(over = {}) {
  return { id: 'a1', projectId: 'p', shotId: 's1', generationId: 'g1', candidateId: 'c1', sequence: 1, previousAdoptionId: null, note: '', adoptedBy: 'u', createdAt: 't', ...over };
}
function shot(over = {}) {
  return {
    shotId: 's1', projectId: 'p', shotNo: 1, title: '第一镜', shotStatus: 'planned', shotSize: 'wide', cameraMove: 'static',
    durationFrames: 120, lockVersion: 1, updatedAt: 't', current: null, history: [], generations: [],
    candidates: [candidate()], counts: { total: 1, ready: 1, pending: 0, failed: 0, adopted: 0, unsaved: 1 }, ...over,
  };
}

test('preview, in-cut, adopted, pending and replaced read differently', () => {
  const adopted = candidate({ id: 'a', reviewState: 'adopted' });
  const pending = candidate({ id: 'p', reviewState: 'pending' });
  const replaced = candidate({ id: 'r', reviewState: 'replaced' });
  const generating = candidate({ id: 'g', status: 'pending', reviewState: 'pending' });
  const failed = candidate({ id: 'f', status: 'failed', reviewState: 'failed' });
  assert.equal(pro.candidateStateLabel(adopted), '已采纳 · 入剪');
  assert.equal(pro.candidateStateLabel(pending), '待审 · 未采纳');
  assert.equal(pro.candidateStateLabel(replaced), '已替换 · 未入剪');
  assert.equal(pro.candidateStateLabel(generating), '生成中');
  assert.equal(pro.candidateStateLabel(failed), '生成失败');
  // A preview marker never replaces the underlying state, it adds to it.
  assert.equal(pro.candidateChipLabel(pending, true), '待审 · 未采纳 · 当前预览');
  assert.equal(pro.candidateChipLabel(adopted, true), '已采纳 · 入剪 · 当前预览');
  // Tones differ so colour-blind or text-only views still rely on text.
  assert.equal(pro.candidateStateTone(adopted), 'ok');
  assert.equal(pro.candidateStateTone(pending), 'warn');
  assert.equal(pro.candidateStateTone(replaced), 'neutral');
  assert.equal(pro.candidateStateTone(generating), 'blue');
  assert.equal(pro.candidateStateTone(failed), 'bad');
});

test('shot review state prioritises unsaved ready candidates over an existing cut', () => {
  assert.equal(pro.shotReview(shot()), 'review');
  assert.equal(pro.shotReviewLabel(shot()), '待审');
  assert.equal(pro.shotReview(shot({ counts: { total: 1, ready: 0, pending: 1, failed: 0, adopted: 0, unsaved: 0 } })), 'generating');
  assert.equal(pro.shotReview(shot({ current: adoption(), counts: { total: 1, ready: 1, pending: 0, failed: 0, adopted: 1, unsaved: 0 } })), 'adopted');
  assert.equal(pro.shotReviewLabel(shot({ current: adoption(), counts: { total: 1, ready: 1, pending: 0, failed: 0, adopted: 1, unsaved: 0 } })), '已采纳');
  assert.equal(pro.shotReview(shot({ candidates: [], counts: { total: 0, ready: 0, pending: 0, failed: 0, adopted: 0, unsaved: 0 } })), 'empty');
  // A shot with an adopted cut and a new ready unsaved candidate is "review" so nothing hides.
  assert.equal(pro.shotReview(shot({ current: adoption(), counts: { total: 2, ready: 2, pending: 0, failed: 0, adopted: 1, unsaved: 1 } })), 'review');
});

test('default preview follows the cut, otherwise the newest ready candidate; preview never adopts', () => {
  const c1 = candidate({ id: 'c1', version: 1, reviewState: 'adopted' });
  const c2 = candidate({ id: 'c2', version: 2 });
  const withCut = shot({ candidates: [c1, c2], current: adoption({ candidateId: 'c1' }) });
  assert.equal(pro.defaultPreviewCandidateId(withCut), 'c1', 'the cut is previewed first');
  const noCut = shot({ candidates: [c1, c2] });
  assert.equal(pro.defaultPreviewCandidateId(noCut), 'c2', 'newest ready candidate is previewed when nothing is adopted');
  const onlyPending = shot({ candidates: [candidate({ id: 'p', status: 'pending' })] });
  assert.equal(pro.defaultPreviewCandidateId(onlyPending), null);
  assert.equal(pro.resolvePreviewId(withCut, 'c2'), 'c2');
  assert.equal(pro.resolvePreviewId(withCut, 'gone'), 'c1');
  // Preview labels explicitly mark a non-adopted preview as not in the cut.
  assert.equal(pro.previewTitle(c1), '预览 V1（当前入剪）');
  assert.equal(pro.previewTitle(c2), '预览 V2 · 未入剪');
  assert.equal(pro.adoptedTitle(withCut), '入剪 V1 · 已采纳');
  assert.equal(pro.adoptedTitle(noCut), '入剪：尚未采纳候选');
  assert.equal(pro.inCutLabel(withCut), '入剪 V1');
  assert.equal(pro.inCutLabel(noCut), null);
});

test('variant labels, adopt guards, history rows and filtering', () => {
  assert.equal(pro.candidateVersionLabel(candidate({ version: 2, candidateIndex: 0, variantCount: 1 })), 'V2');
  assert.equal(pro.candidateVersionLabel(candidate({ version: 2, candidateIndex: 1, variantCount: 2 })), 'V2-2');
  assert.match(pro.adoptBlockReason(candidate({ reviewState: 'adopted' })), /已是当前入剪版本/);
  assert.match(pro.adoptBlockReason(candidate({ status: 'pending' })), /尚未生成完成/);
  assert.match(pro.adoptBlockReason(candidate({ status: 'failed', reviewState: 'failed' })), /不能采纳/);
  assert.equal(pro.adoptBlockReason(candidate({ id: 'c2' })), null);

  const c1 = candidate({ id: 'c1', version: 1, reviewState: 'replaced' });
  const c2 = candidate({ id: 'c2', version: 2, reviewState: 'adopted' });
  const s = shot({
    candidates: [c1, c2],
    current: adoption({ id: 'a2', candidateId: 'c2', sequence: 2, previousAdoptionId: 'a1', note: '第二版更好' }),
    history: [adoption({ id: 'a1', candidateId: 'c1', sequence: 1 }), adoption({ id: 'a2', candidateId: 'c2', sequence: 2, previousAdoptionId: 'a1', note: '第二版更好' })],
  });
  const rows = pro.adoptionHistoryRows(s);
  assert.equal(rows.length, 2, 'history rows are never dropped');
  assert.equal(rows[0].id, 'a2');
  assert.equal(rows[0].isCurrent, true);
  assert.equal(rows[0].versionLabel, 'V2');
  assert.equal(rows[1].isCurrent, false, 'the earlier pointer is visibly replaced');
  assert.equal(rows[1].versionLabel, 'V1');

  // Filter: pending and current shots stay; a shot with nothing to review and no cut is hidden.
  const reviewShot = shot({ shotId: 'r' });
  const currentShot = shot({ shotId: 'c', current: adoption(), counts: { total: 1, ready: 1, pending: 0, failed: 0, adopted: 1, unsaved: 0 } });
  const emptyShot = shot({ shotId: 'e', candidates: [], counts: { total: 0, ready: 0, pending: 0, failed: 0, adopted: 0, unsaved: 0 } });
  assert.deepEqual(pro.filterProShots([reviewShot, currentShot, emptyShot], 'review').map((x) => x.shotId), ['r', 'c']);
  assert.equal(pro.filterProShots([reviewShot, currentShot, emptyShot], 'all').length, 3);
  const summary = pro.proSummary([reviewShot, currentShot, emptyShot]);
  assert.deepEqual([summary.review, summary.adopted, summary.empty, summary.unsaved], [1, 1, 1, 1]);
  assert.equal(pro.framesToSeconds(120), '5.0 秒');
});
