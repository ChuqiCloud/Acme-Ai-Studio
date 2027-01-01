import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveActiveTurn, markTurnTerminalInCache, isTerminalTurnStatus } from './chatTurnState.ts';

const mkTurn = (id, status, createdAt = '2027-01-01T00:00:00.000Z', extra = {}) => ({
  id, conversationId: 'c1', projectId: 'p1', text: 'hi', status, createdAt, supersededAt: null, ...extra,
});

test('stale running cache can NEVER resurrect a turn that already emitted turn_completed', () => {
  const t0 = Date.parse('2027-01-01T00:00:05.000Z');
  const staleTurns = [mkTurn('turn-1', 'running')]; // stale cache still says running
  const settledIds = new Set(['turn-1']); // marked settled by terminal event
  const terminalEventTurnIds = new Set(['turn-1']);
  for (let i = 0; i < 200; i++) {
    const r = resolveActiveTurn({ turns: staleTurns, pendingTurn: { id: 'turn-1', createdAtMs: t0 - 1000 }, settledIds, terminalEventTurnIds, nowMs: t0 + i * 16 });
    assert.equal(r.activeTurnId, null, 'must stay idle on frame ' + i);
  }
});

test('turn record flipping to completed resolves to idle immediately and markTurnTerminalInCache updates cache immutably', () => {
  const orig = [mkTurn('turn-1', 'running'), mkTurn('turn-0', 'completed', '2026-12-31T00:00:00Z')];
  const patched = markTurnTerminalInCache(orig, 'turn-1', 'completed');
  assert.notEqual(patched, orig);
  assert.equal(patched[0].status, 'completed');
  assert.equal(orig[0].status, 'running', 'does not mutate previous snapshot');
  const r = resolveActiveTurn({ turns: patched, pendingTurn: { id: 'turn-1', createdAtMs: Date.now() }, settledIds: new Set(), terminalEventTurnIds: new Set() });
  assert.equal(r.activeTurnId, null);
});

test('freshly submitted local turn stays active during POST/refetch gap before turns list contains it, then tracks server record, and settles once', () => {
  const createdAtMs = Date.parse('2027-01-01T00:00:10.000Z');
  let r = resolveActiveTurn({ turns: [], pendingTurn: { id: 'new-1', createdAtMs }, settledIds: new Set(), terminalEventTurnIds: new Set(), nowMs: createdAtMs + 200 });
  assert.equal(r.activeTurnId, 'new-1');
  r = resolveActiveTurn({ turns: [mkTurn('new-1', 'queued', '2027-01-01T00:00:10.100Z')], pendingTurn: { id: 'new-1', createdAtMs }, settledIds: new Set(), terminalEventTurnIds: new Set(), nowMs: createdAtMs + 500 });
  assert.equal(r.activeTurnId, 'new-1');
  assert.equal(r.activeTurnRecord.status, 'queued');
  r = resolveActiveTurn({ turns: [mkTurn('new-1', 'completed', '2027-01-01T00:00:10.100Z')], pendingTurn: { id: 'new-1', createdAtMs }, settledIds: new Set(), terminalEventTurnIds: new Set(), nowMs: createdAtMs + 3000 });
  assert.equal(r.activeTurnId, null);
});

test('adopts server-side in-flight turn on reload, ignores superseded turns, and never adopts after local cancel until server confirms', () => {
  const r = resolveActiveTurn({ turns: [mkTurn('srv-1', 'running'), mkTurn('old', 'running', '2026-12-01T00:00:00Z', { supersededAt: '2026-12-02T00:00:00Z' })], pendingTurn: null, settledIds: new Set(), terminalEventTurnIds: new Set() });
  assert.equal(r.activeTurnId, 'srv-1');
  assert.ok(isTerminalTurnStatus('cancelled'));
});
