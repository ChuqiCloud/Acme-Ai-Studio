import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const dir = mkdtempSync(join(tmpdir(), 'videostudio-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const outFile = join(dir, 'bundle.mjs');
const webRoot = fileURLToPath(new URL('../../', import.meta.url));
await build({
  stdin: {
    contents: "export * from './src/lib/videoStudio.ts'; export { isChatBrainCandidate, isVideoModelName, isTextModelName } from './src/lib/modelSetup.ts';",
    resolveDir: webRoot,
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: outFile, logLevel: 'silent',
});
const lib = await import(pathToFileURL(outFile).href);

test('video brain filtering blocks video-only channels and video model ids', () => {
  assert.equal(lib.isChatBrainCandidate({ protocol: 'ark_video', modelId: 'h3-native-extrafast-768p' }), false);
  assert.equal(lib.isChatBrainCandidate({ protocol: 'openai_compatible', modelId: 'h3-native-extrafast-768p' }), false);
  assert.equal(lib.isChatBrainCandidate({ protocol: 'openai_compatible', modelId: 'MiniMax-H3-Image' }), true);
  assert.equal(lib.isChatBrainCandidate({ protocol: 'openai_compatible', modelId: 'gpt-6.3-astra' }), true);
  assert.equal(lib.isChatBrainCandidate({ protocol: 'deepseek', modelId: 'deepseek-flash' }), true);
  assert.equal(lib.isChatBrainCandidate({ protocol: 'openai_compatible', modelId: 'text-embedding-3-large' }), false);
});

test('keyframeOptionsForShot prefers adopted candidate and populates mediaObjectId', () => {
  const shot = {
    current: { candidateId: 'c2' },
    candidates: [
      { id: 'c1', status: 'ready', fileId: 'f1', mediaObjectId: null, createdAt: '2026-01-01T00:00:00Z' },
      { id: 'c2', status: 'ready', fileId: 'f2', mediaObjectId: null, createdAt: '2026-01-02T00:00:00Z' },
    ],
  };
  const mos = [{ id: 'mo-f2', fileId: 'f2', kind: 'image', createdAt: '2026-01-02T00:00:00Z' }, { id: 'mo-lib', fileId: 'flib', kind: 'image', createdAt: '2026-01-03T00:00:00Z' }];
  const opts = lib.keyframeOptionsForShot(shot, mos);
  assert.equal(opts[0].fileId, 'f2');
  assert.equal(opts[0].mediaObjectId, 'mo-f2');
  assert.equal(opts[0].origin, 'shot-adopted');
  const def = lib.defaultKeyframeForShot(shot, mos);
  assert.equal(def.mediaObjectId, 'mo-f2');
});

test('placeVideoInDrafts replaces existing shot clip and appends when absent', () => {
  const base = [
    { key: 'a', shotId: 's1', shotNo: 1, title: '镜1', sourceFrames: 50, candidateId: null, inFrame: 0, outFrame: 50, durationFrames: 50, shortageAction: null },
    { key: 'b', shotId: 's2', shotNo: 2, title: '镜2', sourceFrames: 50, candidateId: null, inFrame: 0, outFrame: 50, durationFrames: 50, shortageAction: null },
  ];
  const next = lib.placeVideoInDrafts(base, { id: 's2', shotNo: 2, title: '镜2', durationFrames: 50 }, { id: 'mo-v2', kind: 'video', durationMs: 5000 }, 'new1', 25, 1);
  assert.equal(next.length, 2);
  assert.equal(next[1].mediaObjectId, 'mo-v2');
  assert.equal(next[1].durationFrames, 125);
  assert.equal(next[1].shortageAction, null);
  const appended = lib.placeVideoInDrafts(base, { id: 's3', shotNo: 3, title: '镜3', durationFrames: 50 }, { id: 'mo-v3', kind: 'video', durationMs: null }, 'new2', 25, 1);
  assert.equal(appended.length, 3);
  const inputs = lib.clipsInputFromDrafts(next);
  assert.equal(inputs[1].mediaObjectId, 'mo-v2');
  assert.equal(inputs[1].durationFrames, 125);
  assert.equal(inputs[1].candidateId, undefined);
});

test('buildRoughCutDraftsFromShots prefers explicit video and falls back to latest ready take', () => {
  const shots = [
    { shotId: 's1', shotNo: 1, title: 'A', durationFrames: 50, candidates: [] },
    { shotId: 's2', shotNo: 2, title: 'B', durationFrames: 50, candidates: [{ id: 'c', status: 'ready', mediaObjectId: 'img-2', createdAt: '2026-01-01T00:00:00Z' }] },
    { shotId: 's3', shotNo: 3, title: 'C', durationFrames: 50, candidates: [] },
  ];
  const takes = [
    { jobId: 'j1', shotId: 's1', phase: 'succeeded', fileId: 'vf1', mediaObjectId: 'v-mo-1', model: 'm', durationSeconds: 5, durationMs: 5000, createdAt: '2026-01-02T00:00:00Z' },
    { jobId: 'j2', shotId: 's2', phase: 'running', fileId: null, mediaObjectId: null, model: 'm', durationSeconds: 5, createdAt: '2026-01-03T00:00:00Z' },
  ];
  const drafts = lib.buildRoughCutDraftsFromShots(shots, takes);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].mediaObjectId, 'v-mo-1');
  assert.equal(drafts[1].mediaObjectId, 'img-2');
  assert.equal(lib.hasActiveVideoJobs(takes), true);
  assert.match(lib.videoPipelineSummary(3, 2, 1, 1), /1 个视频任务/);
});
