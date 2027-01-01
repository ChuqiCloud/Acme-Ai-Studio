import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isGenerationTerminal, resolveCardGenerationRefs, shouldShowRealGenerationDespiteCancelled,
  selectVisibleOrphanActions, isPureCancelledPlaceholder, generationStatusLabel,
} from './generationView.ts';

test('cancelled card with underlying running jobId is NOT treated as cancelled placeholder', () => {
  const card = {
    status: 'cancelled', toolName: 'generate_video',
    result: { kind: 'video', jobId: 'job-running-123' },
  };
  assert.equal(shouldShowRealGenerationDespiteCancelled(card), true);
  assert.equal(isPureCancelledPlaceholder(card), false);

  const pureCancel = { status: 'cancelled', toolName: 'generate_video', result: {} };
  assert.equal(shouldShowRealGenerationDespiteCancelled(pureCancel), false);
  assert.equal(isPureCancelledPlaceholder(pureCancel), true);
});

test('resolveCardGenerationRefs extracts generationId / jobId / direct fileIds and kind', () => {
  assert.deepEqual(
    resolveCardGenerationRefs({ status: 'executed', toolName: 'generate_video', result: { jobId: 'j1' } }),
    { generationId: null, jobId: 'j1', fileIds: [], kind: 'video' },
  );
  assert.deepEqual(
    resolveCardGenerationRefs({ status: 'executed', toolName: 'capture_video_frame', result: { kind: 'image', fileId: 'f1' } }),
    { generationId: null, jobId: null, fileIds: ['f1'], kind: 'image' },
  );
  assert.deepEqual(
    resolveCardGenerationRefs({ status: 'executed', toolName: 'edit_video', result: {} }).kind,
    'video',
  );
});

test('not_found is terminal so purged legacy cards never spin forever', () => {
  assert.equal(isGenerationTerminal('not_found'), true);
  assert.equal(isGenerationTerminal('running'), false);
  assert.equal(isGenerationTerminal('error'), false);
  assert.equal(generationStatusLabel('not_found'), '记录已不存在');
});

test('selectVisibleOrphanActions surfaces background cards from cancelled/failed turns that never attached to a message', () => {
  const now = Date.now();
  const actions = [
    { id: 'inline-1', status: 'executed', toolName: 'generate_image', createdAt: new Date(now - 1000).toISOString(), result: { generationId: 'g1' } },
    { id: 'orphan-executed', status: 'executed', toolName: 'generate_video', createdAt: new Date(now - 1000).toISOString(), result: { jobId: 'j1' } },
    { id: 'orphan-pending', status: 'pending', toolName: 'generate_image', createdAt: new Date(now - 1000).toISOString(), result: {} },
    { id: 'orphan-pure-cancelled', status: 'cancelled', toolName: 'generate_video', createdAt: new Date(now - 1000).toISOString(), result: {} },
    { id: 'dismissed-1', status: 'executed', toolName: 'generate_video', createdAt: new Date(now - 1000).toISOString(), result: { jobId: 'j9' } },
  ];
  const visible = selectVisibleOrphanActions(actions, new Set(['inline-1']), new Set(['dismissed-1']), now);
  const ids = visible.map((a) => a.id).sort();
  assert.deepEqual(ids, ['orphan-executed', 'orphan-pending']);
});
