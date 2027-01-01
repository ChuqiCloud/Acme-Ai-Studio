import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnTraceFromEvents, buildTurnTraceFromMessage, summarizeTurnTrace, formatDurationCompact } from './chatTimeline.ts';

const ev = (seq, turnId, type, payload = {}, ms = seq * 1000) => ({ id: 'e' + seq, conversationId: 'c1', turnId, seq, type, payload, createdAt: new Date(Date.UTC(2027, 0, 1, 0, 0, 0) + ms).toISOString() });

test('live trace: thinking -> tool_call -> tool_result -> thinking -> text_delta -> turn_completed collapses cleanly', () => {
  const events = [
    ev(1, 't1', 'turn_started', {}, 0),
    ev(2, 't1', 'reasoning_delta', { delta: '我要先查一下' }, 500),
    ev(3, 't1', 'reasoning_delta', { delta: '项目资产。' }, 2500),
    ev(4, 't1', 'tool_call', { toolCallId: 'c1', toolName: 'list_assets', label: '列出项目资产' }, 3000),
  ];
  let tr = buildTurnTraceFromEvents('t1', events, true);
  assert.equal(tr.isActive, true);
  assert.equal(tr.phase, 'tool');
  let s = summarizeTurnTrace(tr);
  assert.equal(s.running, true);
  assert.match(s.headline, /正在调用「列出项目资产」/);

  events.push(ev(5, 't1', 'tool_result', { toolCallId: 'c1', toolName: 'list_assets', isError: false, summary: '0 items' }, 3500));
  tr = buildTurnTraceFromEvents('t1', events, true);
  assert.equal(tr.phase, 'thinking');
  assert.equal(summarizeTurnTrace(tr).headline, '正在思考…');

  events.push(ev(6, 't1', 'text_delta', { delta: '项目目前有' }, 4000));
  tr = buildTurnTraceFromEvents('t1', events, true);
  assert.equal(tr.phase, 'writing');
  assert.equal(tr.streamedText, '项目目前有');

  // Events arrived terminal BEFORE activeTurn flag turned false -> must ALREADY look settled (no flicker).
  events.push(ev(7, 't1', 'turn_completed', {}, 12000));
  tr = buildTurnTraceFromEvents('t1', events, true);
  assert.equal(tr.isActive, false, 'terminal event must override stale isActive=true immediately');
  assert.equal(tr.streamedText, '项目目前有');
  assert.equal(tr.reasoning, '我要先查一下项目资产。');
  assert.equal(tr.reasoningMs, 2000);
  s = summarizeTurnTrace(tr);
  assert.equal(s.running, false);
  assert.match(s.headline, /思考了 2 秒 · 调用了 1 个工具/);
  assert.equal(s.hint, '用时 12 秒');
});

test('persisted message trace uses contentJson reasoning/toolTrace and turn duration', () => {
  const m = { id: 'm1', conversationId: 'c1', turnId: 't1', seq: 2, role: 'assistant', content: '答', contentJson: { text: '答', reasoning: '思考内容', reasoningMs: 3400, toolTrace: [{ id: 'x', toolName: 'read', label: '读取' }] }, createdAt: '2027-01-01T00:00:15Z' };
  const turn = { id: 't1', conversationId: 'c1', status: 'completed', text: '问', errorCode: null, errorMessage: null, createdAt: '2027-01-01T00:00:00Z', startedAt: '2027-01-01T00:00:01Z', finishedAt: '2027-01-01T00:00:14Z' };
  const tr = buildTurnTraceFromMessage(m, turn);
  assert.equal(tr.reasoning, '思考内容');
  assert.equal(tr.tools.length, 1);
  const s = summarizeTurnTrace(tr, turn);
  assert.equal(s.headline, '思考了 3 秒 · 调用了 1 个工具');
  assert.equal(s.hint, '用时 13 秒');
  assert.equal(formatDurationCompact(65000), '1 分 5 秒');
});
