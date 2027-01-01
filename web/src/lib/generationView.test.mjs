import test from 'node:test';
import assert from 'node:assert/strict';
import { isGenerationTerminal, generationStatusLabel, collectGenerationErrors } from './generationView.ts';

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
