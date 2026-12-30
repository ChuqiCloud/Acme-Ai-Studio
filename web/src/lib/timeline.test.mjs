import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(join(root, 'src', 'lib', 'timeline.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
const dir = mkdtempSync(join(tmpdir(), 'timeline-test-'));
const modulePath = join(dir, 'timeline.mjs');
writeFileSync(modulePath, transpiled.code, 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const tl = await import(pathToFileURL(modulePath).href);

function draft(over = {}) {
  return { key: 'a', shotId: 's1', shotNo: 1, title: '海岬', sourceFrames: 100, candidateId: null, inFrame: 0, outFrame: 100, durationFrames: 100, shortageAction: null, ...over };
}
function clip(over = {}) {
  return { id: 'c1', revisionId: 'r', shotId: 's1', candidateId: null, shotNo: 1, title: '海岬', clipOrder: 1, inFrame: 0, outFrame: 100, holdFrames: 0, durationFrames: 100, targetInFrame: 0, targetOutFrame: 100, shortageFrames: 0, ...over };
}
function cue(over = {}) {
  return { id: 'q1', revisionId: 'r', clipId: null, scope: 'sequence', startFrame: 0, endFrame: 50, text: '旁白', language: 'zh', ...over };
}

test('P3-08 mediaObjectId drafts: build, request payload and re-save round trip never lose the bound video', () => {
  const draftVideo = tl.draftFromMedia({ id: 's1', shotNo: 1, title: '灯塔', durationFrames: 125 }, { id: 'mo-v1', kind: 'video', durationMs: 4000 }, 'k1', 25, 1);
  assert.equal(draftVideo.sourceFrames, 100);
  assert.equal(draftVideo.mediaObjectId, 'mo-v1');
  assert.equal(draftVideo.sourceKind, 'video');
  assert.match(tl.draftHeadline(draftVideo), /视频素材/);
  // Head trim beyond nominal duration is allowed for video (duration verified by ffprobe at render time).
  const trimmed = { ...draftVideo, inFrame: 20, outFrame: 80, durationFrames: 60 };
  assert.equal(tl.clipDraftProblem(trimmed), null);
  const input = tl.clipsInputFromDrafts([trimmed])[0];
  assert.equal(input.mediaObjectId, 'mo-v1');
  assert.equal(input.candidateId, undefined);
  // Reload from a saved revision must preserve mediaObjectId so the next revision still renders the video.
  const reloaded = tl.draftFromRevision({ clips: [clip({ candidateId: null, mediaObjectId: 'mo-v1', sourceKind: 'video', inFrame: 20, outFrame: 80, durationFrames: 60 })] });
  assert.equal(reloaded[0].mediaObjectId, 'mo-v1');
  assert.equal(tl.clipsInputFromDrafts(reloaded)[0].mediaObjectId, 'mo-v1');
});

test('P3-08 helpers: frames, ordering and shortage', () => {
  assert.equal(tl.cutSeconds(120, 25, 1), '4.8 秒');
  assert.equal(tl.cutTimecode(30, 25, 1), '00:01.200');
  assert.equal(tl.shortageOf(draft({ durationFrames: 120 })), 20);
  assert.equal(tl.shortageOf(draft()), 0);
  assert.equal(tl.clipDraftProblem(draft({ durationFrames: 120 })), '素材短缺 20 帧，请选择定帧补足或缩短');
  assert.equal(tl.clipDraftProblem(draft({ durationFrames: 120, shortageAction: 'hold' })), null);
  assert.equal(tl.clipDraftProblem(draft({ inFrame: 10, outFrame: 10 })), '源出点必须大于源入点');
  assert.equal(tl.clipDraftProblem(draft({ outFrame: 101 })), '源出点不能超过镜头时长（100 帧）');
  assert.equal(tl.effectiveDuration(draft({ durationFrames: 120, shortageAction: 'shorten' })), 100);
  // Advisor regression: source 100 frames trimmed to [20, 80) with target 80 is 20 frames short (not 0).
  const partial = draft({ inFrame: 20, outFrame: 80, durationFrames: 80 });
  assert.equal(tl.shortageOf(partial), 20);
  assert.equal(tl.clipDraftProblem(partial), '素材短缺 20 帧，请选择定帧补足或缩短');
  assert.equal(tl.effectiveDuration({ ...partial, shortageAction: 'shorten' }), 60);
  assert.equal(tl.effectiveDuration({ ...partial, shortageAction: 'hold' }), 80);
  // Saving a shortened range and reloading must not resurrect hold frames.
  const savedShort = tl.draftFromRevision({ clips: [clip({ inFrame: 20, outFrame: 80, durationFrames: 60, holdFrames: 0, shortageFrames: 20 })] });
  assert.equal(savedShort[0].shortageAction, null);
  assert.equal(tl.shortageOf(savedShort[0]), 0);
  assert.equal(tl.effectiveDuration(draft({ durationFrames: 120, shortageAction: 'hold' })), 120);
  assert.equal(tl.layoutTotalFrames([draft({ key: 'a', sourceFrames: 100 }), draft({ key: 'b', sourceFrames: 100, inFrame: 20, outFrame: 80, durationFrames: 60 })]), 160);
  const layout = tl.draftLayout([draft({ key: 'a', durationFrames: 100 }), draft({ key: 'b', durationFrames: 120, shortageAction: 'hold' })]);
  assert.deepEqual(layout.map((row) => [row.targetIn, row.targetOut]), [[0, 100], [100, 220]]);
});

test('P3-08 helpers: moving a clip only changes timeline position', () => {
  const list = ['a', 'b', 'c'];
  assert.deepEqual(tl.moveClip(list, 2, -1), ['a', 'c', 'b']);
  assert.deepEqual(tl.moveClip(list, 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(tl.moveClip(list, 0, -1), ['a', 'b', 'c']);
  assert.deepEqual(tl.moveClip(list, 2, 1), ['a', 'b', 'c']);
  const input = tl.clipsInputFromDrafts([draft({ key: 'a', durationFrames: 100 }), draft({ key: 'b', durationFrames: 120, shortageAction: 'shorten' })]);
  assert.deepEqual(input[0], { key: 'a', shotId: 's1', inFrame: 0, outFrame: 100, durationFrames: 100 });
  assert.deepEqual(input[1], { key: 'b', shotId: 's1', inFrame: 0, outFrame: 100, durationFrames: 120, shortageAction: 'shorten' });
  assert.equal(tl.clipHeadline({ shotNo: 3, title: '林间' }), '03 林间');
});

test('P3-08 helpers: clip cues follow their clip, sequence cues stay absolute', () => {
  const rev = {
    id: 'r', projectId: 'p', revisionNo: 2, parentRevisionId: 'r1', note: '', fpsNum: 25, fpsDen: 1, totalFrames: 300, createdBy: null, createdAt: 't',
    clips: [clip({ id: 'c1', clipOrder: 1, targetInFrame: 0, targetOutFrame: 100 }), clip({ id: 'c2', shotId: 's2', shotNo: 2, clipOrder: 2, targetInFrame: 100, targetOutFrame: 300 })],
    cues: [cue({ id: 'q1', clipId: 'c1', scope: 'clip', startFrame: 10, endFrame: 40, text: '跟片段' }), cue({ id: 'q2', scope: 'sequence', startFrame: 50, endFrame: 150, text: '跨镜' })],
  };
  const cues = tl.displayCues(rev);
  assert.deepEqual(cues.map((c) => [c.startFrame, c.endFrame, c.text, c.followsOrder, c.anchorLabel]), [
    [10, 40, '跟片段', 1, '随第 1 段'],
    [50, 150, '跨镜', null, '序列绝对时间'],
  ]);
  assert.equal(tl.clipAtFrame(rev, 0).id, 'c1');
  assert.equal(tl.clipAtFrame(rev, 100).id, 'c2');
  assert.equal(tl.clipAtFrame(rev, 300), null);
  assert.deepEqual(tl.cuesAtFrame(cues, 25).map((c) => c.text), ['跟片段']);
  assert.deepEqual(tl.cuesAtFrame(cues, 120).map((c) => c.text), ['跨镜']);
  assert.equal(tl.cueDraftProblem({ scope: 'clip', clipKey: 'a', startFrame: 0, endFrame: 101, text: 'x' }, [draft({ key: 'a' })], 100), '字幕超出片段时长（100 帧）');
  assert.equal(tl.cueDraftProblem({ scope: 'sequence', clipKey: null, startFrame: 0, endFrame: 101, text: 'x' }, [draft({ key: 'a' })], 100), '字幕超出序列总时长（100 帧）');
  assert.equal(tl.cueDraftProblem({ scope: 'sequence', clipKey: null, startFrame: 0, endFrame: 50, text: '两行\n' }, [draft()], 100), '字幕必须是一行');
  assert.equal(tl.cueDraftProblem({ scope: 'sequence', clipKey: null, startFrame: 0, endFrame: 50, text: '好' }, [draft()], 100), null);
  const drafts = tl.cueDraftsFromRevision(rev);
  assert.equal(drafts[0].clipKey, 's1:1');
  assert.equal(drafts[1].clipKey, undefined);
  assert.deepEqual(tl.cuesInputFromDrafts(drafts)[0], { scope: 'clip', clipKey: 's1:1', startFrame: 10, endFrame: 40, text: '跟片段', language: 'zh' });
});

test('P3-08 helpers: revision rows, badges and manifest summary', () => {
  const rows = tl.revisionRows([
    { id: 'r1', revisionNo: 1, parentRevisionId: null, note: '', fpsNum: 25, fpsDen: 1, totalFrames: 100, clipCount: 1, cueCount: 0, createdAt: 't' },
    { id: 'r2', revisionNo: 2, parentRevisionId: 'r1', note: '', fpsNum: 25, fpsDen: 1, totalFrames: 250, clipCount: 2, cueCount: 3, createdAt: 't' },
  ]);
  assert.equal(rows[0].revisionNo, 2);
  assert.equal(rows[0].isLatest, true);
  assert.equal(rows[1].isLatest, false);
  assert.equal(rows[0].label, 'R2 · 2 段 · 3 条字幕 · 250 帧');
  assert.equal(tl.cutRevisionBadge({ revisionNo: 2, clips: [1, 2], cues: [1], totalFrames: 250 }, 25, 1), 'R2 · 2 段 10.0 秒 · 1 条字幕');
  const manifest = { revisionId: 'r2', revisionNo: 2, projectId: 'p', fpsNum: 25, fpsDen: 1, totalFrames: 250, durationMs: 10000, clips: [{ fileId: 'f1' }, { fileId: null }], cues: [{}, {}] };
  assert.match(tl.manifestSummary(manifest), /2 段 · 2 条字幕 · 10\.0 秒 · 1 段已有媒体文件/);
});
