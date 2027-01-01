import test from 'node:test';
import assert from 'node:assert/strict';
import { isGenerationTerminal, generationStatusLabel, collectGenerationErrors, isInlineTraceTool, selectVisibleOrphanActions, GENERATION_TRACKING_TOOLS } from './generationView.ts';

test('capture_video_frame is an inline trace tool, never tracked as a generation card or surfaced as orphan card', () => {
  assert.equal(isInlineTraceTool('capture_video_frame'), true);
  assert.equal(isInlineTraceTool('generate_video'), false);
  assert.equal(GENERATION_TRACKING_TOOLS.has('capture_video_frame'), false);
  const orphanFrame = { id: 'a-frame', toolName: 'capture_video_frame', status: 'executed', createdAt: new Date().toISOString(), result: { fileId: 'f1' } };
  const orphanGen = { id: 'a-gen', toolName: 'generate_video', status: 'executed', createdAt: new Date().toISOString(), result: { jobId: 'j1' } };
  const out = selectVisibleOrphanActions([orphanFrame, orphanGen], new Set(), new Set(), Date.now());
  assert.deepEqual(out.map((a) => a.id), ['a-gen']);
});

test('isGenerationTerminal stops polling on every terminal state including cancelled', () => {
  for (const s of ['succeeded', 'failed', 'partial', 'cancelled']) assert.equal(isGenerationTerminal(s), true, s);
  for (const s of ['pending', 'running', 'queued', 'error', undefined]) assert.equal(isGenerationTerminal(s), false, String(s));
});

test('generationStatusLabel shows progressive partial output count', () => {
  assert.equal(generationStatusLabel('running', 1, 3), '已出 1/3 张，其余生成中…');
  assert.equal(generationStatusLabel('succeeded'), '生成完成');
  assert.equal(generationStatusLabel('cancelled'), '已取消');
});

test('collectGenerationErrors extracts candidate upstream errors and deduplicates', () => {
  const errs = collectGenerationErrors({
    status: 'partial',
    candidates: [
      { status: 'ready' },
      { status: 'failed', errorCode: 'UPSTREAM_AUTH_403', errorMessage: '上游拒绝访问（HTTP 403）：当前服务拥挤' },
      { status: 'failed', errorCode: 'UPSTREAM_AUTH_403', errorMessage: '上游拒绝访问（HTTP 403）：当前服务拥挤' },
    ],
  });
  assert.equal(errs.length, 1);
  assert.match(errs[0], /HTTP 403/);
  assert.deepEqual(collectGenerationErrors({ status: 'succeeded', candidates: [{ status: 'ready' }] }), []);
});
