import test from 'node:test';
import assert from 'node:assert/strict';
import { distanceFromBottom, isNearBottom, bottomScrollTop, createInitialScrollState, applyUserScroll, shouldStickToBottom, shouldAutoScrollForNewMessage } from './chatScroll.ts';

test('distanceFromBottom, isNearBottom and bottomScrollTop compute exact pixel positions', () => {
  assert.equal(distanceFromBottom(0, 600, 5000), 4400);
  assert.equal(bottomScrollTop(5000, 600), 4400);
  assert.equal(bottomScrollTop(100, 600), 0);
  assert.equal(isNearBottom(4330, 600, 5000), true); // 70px from bottom
  assert.equal(isNearBottom(4000, 600, 5000), false); // 400px above
});

test('initial load always sticks to bottom during settling even when starting at scrollTop=0 on tall history', () => {
  let s = createInitialScrollState(1000, 1500);
  assert.equal(shouldStickToBottom(s, 4400, 1010), true, 'first render at scrollTop=0 must snap to bottom');
  assert.equal(shouldStickToBottom(s, 4400, 2000), true, 'still settling while images/cards expand');
  s = applyUserScroll(s, 1200); // user deliberately scrolls up
  assert.equal(s.pinnedToBottom, false);
  assert.equal(shouldStickToBottom(s, 1200, 2100), false, 'user scroll up is respected even inside settle window');
});

test('after settling: stays pinned when near bottom, unpins when user scrolls up, re-pins when user scrolls back to bottom', () => {
  let s = createInitialScrollState(0, 100);
  s = applyUserScroll(s, 400); // user scrolled up to 400px above bottom after settle
  assert.equal(shouldStickToBottom(s, 400, 500), false); // settle expired and user not pinned
  s = applyUserScroll(s, 500);
  assert.equal(shouldStickToBottom(s, 500, 600), false);
  s = applyUserScroll(s, 20);
  assert.equal(shouldStickToBottom(s, 20, 700), true);
});

test('user reading history is never yanked down by new messages, tool completions, or image expansion; re-pins only within 40px', () => {
  let s = createInitialScrollState(1000, 5000); // even during initial settle window
  s = applyUserScroll(s, 1500, { fromUserIntent: true });
  assert.equal(s.pinnedToBottom, false);
  assert.equal(s.settlingInitial, false);
  assert.equal(shouldStickToBottom(s, 1500, 1200), false);
  assert.equal(shouldStickToBottom(s, 1500, 9000), false, 'settle expiry irrelevant when unpinned');
  assert.equal(shouldAutoScrollForNewMessage(s, false, 1500), false, 'incoming assistant message must not pull reader down');
  // Hovering at 60px without explicit re-pin should not flip pinnedToBottom if unpinned and >40px
  s = applyUserScroll(s, 60, { fromUserIntent: true });
  assert.equal(s.pinnedToBottom, false);
  // Scrolling back to <=40px re-engages follow
  s = applyUserScroll(s, 25, { fromUserIntent: true });
  assert.equal(s.pinnedToBottom, true);
  assert.equal(shouldStickToBottom(s, 60, 9500), true);
  // Own message sends scroll to bottom intentionally
  assert.equal(shouldAutoScrollForNewMessage({ pinnedToBottom: false, settlingInitial: false, settleUntilMs: 0 }, true, 2000), true);
});

