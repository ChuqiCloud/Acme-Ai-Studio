import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Phone pending approval intents (P4-06): the idempotency key is stable per quote + digest, the
 * stored intent round-trips per project, and an intent is only submittable while the same quote
 * and digest are still open, fresh and confirmable. A changed quote, a stale report or a blocked
 * role never submits.
 */
const libDir = fileURLToPath(new URL('src/lib/', new URL('../../', import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), 'mobile-approval-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const source = readFileSync(join(libDir, 'approval.ts'), 'utf8');
const transpiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
writeFileSync(join(dir, 'approval.mjs'), transpiled.code, 'utf8');
const approval = await import(pathToFileURL(join(dir, 'approval.mjs')).href);

function scope(overrides = {}) {
  return {
    quoteId: 'q1',
    status: 'open',
    currency: 'CNY',
    totalAmount: 1200,
    reserveCeiling: 1200,
    digest: 'a'.repeat(64),
    skillPlanDigest: 'b'.repeat(64),
    scopeMode: 'project',
    scopeShotIds: [],
    shotIds: ['s1'],
    shots: [{ shotId: 's1', shotNo: 1, title: '开场' }],
    nodeCount: 2,
    selection: [],
    expiresAt: '2027-01-01T00:00:00.000Z',
    quotedAt: '2026-12-31T00:00:00.000Z',
    actorUserId: 'u1',
    supersededByQuoteId: null,
    fresh: true,
    checkedAt: '2026-12-31T00:00:00.000Z',
    differences: [],
    canConfirm: true,
    canRequote: true,
    blockingReasons: [],
    batchId: null,
    budget: { projectId: 'p1', budgetLimit: 10000, committed: 0, held: 0, spent: 0, disputed: 0, available: 10000 },
    ...overrides,
  };
}

function pending(overrides = {}) {
  return {
    projectId: 'p1', quoteId: 'q1', digest: 'a'.repeat(64), totalAmount: 1200, currency: 'CNY',
    recordedAt: '2026-12-31T00:00:00.000Z', ...overrides,
  };
}

test('P4-06 approval: idempotency key is stable per quote and digest and header-safe', () => {
  const a = approval.approvalIdempotencyKey('q1', 'a'.repeat(64));
  const b = approval.approvalIdempotencyKey('q1', 'a'.repeat(64));
  assert.equal(a, b);
  assert.ok(a.length > 0 && a.length <= 200);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(a, approval.approvalIdempotencyKey('q1', 'c'.repeat(64)), 'a changed digest gets a new key');
  assert.notEqual(a, approval.approvalIdempotencyKey('q2', 'a'.repeat(64)), 'a re-quoted quote gets a new key');
  const weird = approval.approvalIdempotencyKey('q/1 with spaces', 'digest: ' + 'z'.repeat(300));
  assert.match(weird, /^[A-Za-z0-9_-]+$/);
  assert.ok(weird.length <= 200);
});

test('P4-06 approval: stored intents round-trip per project and corrupt entries are dropped', () => {
  const one = pending();
  const two = pending({ projectId: 'p2', quoteId: 'q9', digest: 'd'.repeat(64), totalAmount: 300 });
  let list = approval.upsertPendingApproval([], one);
  list = approval.upsertPendingApproval(list, two);
  assert.equal(list.length, 2);
  const replaced = approval.upsertPendingApproval(list, pending({ quoteId: 'q2', digest: 'e'.repeat(64), totalAmount: 1500 }));
  assert.equal(replaced.length, 2, 'one pending intent per project');
  assert.equal(approval.findPendingApproval(replaced, 'p1').quoteId, 'q2');
  assert.equal(approval.findPendingApproval(replaced, 'missing'), null);
  const decoded = approval.decodePendingApprovals(approval.encodePendingApprovals(replaced));
  assert.deepEqual(decoded, replaced);
  assert.deepEqual(approval.removePendingApproval(replaced, 'p1').map((r) => r.projectId), ['p2']);
  assert.deepEqual(approval.decodePendingApprovals('not json'), []);
  assert.deepEqual(approval.decodePendingApprovals(JSON.stringify({ version: 99, records: [one] })), []);
  const mixed = JSON.stringify({ version: 1, records: [one, { projectId: 'p1' }, null, 'x'] });
  assert.deepEqual(approval.decodePendingApprovals(mixed), [one]);
});

test('P4-06 approval: only the same open, fresh, confirmable quote can be submitted', () => {
  const intent = pending();
  assert.equal(approval.evaluatePendingApproval(intent, scope()).verdict, 'submit');
  assert.equal(approval.evaluatePendingApproval(intent, scope()).message, null);

  const noScope = approval.evaluatePendingApproval(intent, null);
  assert.equal(noScope.verdict, 'stale');

  const reQuoted = approval.evaluatePendingApproval(intent, scope({ quoteId: 'q2', digest: 'f'.repeat(64) }));
  assert.equal(reQuoted.verdict, 'stale');
  assert.ok(reQuoted.message.includes('已作废'));

  const digestChanged = approval.evaluatePendingApproval(intent, scope({ digest: 'f'.repeat(64) }));
  assert.equal(digestChanged.verdict, 'stale', 'a PC skill change that alters the digest invalidates the phone intent');

  assert.equal(approval.evaluatePendingApproval(intent, scope({ status: 'confirmed' })).verdict, 'stale');
  assert.equal(approval.evaluatePendingApproval(intent, scope({ status: 'superseded' })).verdict, 'stale');

  const stale = approval.evaluatePendingApproval(intent, scope({ fresh: false }));
  assert.equal(stale.verdict, 'blocked');

  const blocked = approval.evaluatePendingApproval(intent, scope({ canConfirm: false, blockingReasons: ['ROLE_CANNOT_CONFIRM', 'QUOTE_STALE'] }));
  assert.equal(blocked.verdict, 'blocked');
  assert.ok(blocked.message.includes('当前角色不能确认预算'));
  assert.ok(blocked.message.includes('报价条款已变化'));
});

test('P4-06 approval: freshness differences fall back to a readable label when the server message is empty', () => {
  assert.equal(approval.approvalDifferenceText({ code: 'SKILL_VERSION_CHANGED', field: 'skills', expected: '1.0.0', actual: '1.1.0', message: '技能版本已变化' }), '技能版本已变化');
  assert.equal(approval.approvalDifferenceText({ code: 'SKILL_VERSION_CHANGED', field: 'skills', expected: '1.0.0', actual: '1.1.0', message: '' }), '技能版本已变化（skills）');
  assert.equal(approval.approvalBlockingLabel('UNKNOWN_CODE'), 'UNKNOWN_CODE');
  assert.equal(approval.approvalQuoteStatusLabel('open'), '待确认');
});
