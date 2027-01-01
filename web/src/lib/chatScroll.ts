/** Pure helpers for chat transcript auto-scrolling. */

export const BOTTOM_THRESHOLD_PX = 80;

export function distanceFromBottom(scrollTop: number, clientHeight: number, scrollHeight: number): number {
  return Math.max(0, scrollHeight - (scrollTop + clientHeight));
}

export function isNearBottom(scrollTop: number, clientHeight: number, scrollHeight: number, thresholdPx = BOTTOM_THRESHOLD_PX): boolean {
  return distanceFromBottom(scrollTop, clientHeight, scrollHeight) <= thresholdPx;
}

export function bottomScrollTop(scrollHeight: number, clientHeight: number): number {
  return Math.max(0, Math.ceil(scrollHeight - clientHeight));
}

export interface ScrollFollowState {
  /** Whether the user is currently following the bottom (true by default on mount/conversation switch). */
  pinnedToBottom: boolean;
  /** True during the initial window where new layout/images must snap to bottom unconditionally. */
  settlingInitial: boolean;
  /** Epoch ms until which settlingInitial should remain active (or 0 if not settling). */
  settleUntilMs: number;
}

export function createInitialScrollState(nowMs: number, settleMs = 1500): ScrollFollowState {
  return { pinnedToBottom: true, settlingInitial: true, settleUntilMs: nowMs + settleMs };
}

export const REPIN_THRESHOLD_PX = 40;

/** User scrolled (wheel/touch/keyboard or scrollbar): update pinnedToBottom based on current position. */
export function applyUserScroll(state: ScrollFollowState, distancePx: number, opts?: { fromUserIntent?: boolean }): ScrollFollowState {
  // Unpin aggressively when scrolling up away from bottom, re-pin only when genuinely near the bottom (<=40px).
  // For programmatic-driven scroll events outside user intent, do not re-pin beyond what pinnedToBottom already allows.
  const pinned = state.pinnedToBottom
    ? (opts?.fromUserIntent ? distancePx <= BOTTOM_THRESHOLD_PX : distancePx <= REPIN_THRESHOLD_PX)
    : (opts?.fromUserIntent !== false && distancePx <= REPIN_THRESHOLD_PX);
  return { ...state, pinnedToBottom: pinned, settlingInitial: pinned ? state.settlingInitial : false, settleUntilMs: pinned ? state.settleUntilMs : 0 };
}

export function shouldStickToBottom(state: ScrollFollowState, distancePx: number, nowMs: number): boolean {
  // Once user scrolls away (pinnedToBottom=false), NEVER force-scroll them back while they read history.
  if (!state.pinnedToBottom) return false;
  if (state.settlingInitial && nowMs <= state.settleUntilMs) return true;
  return distancePx <= BOTTOM_THRESHOLD_PX;
}

/** Decide whether a newly appended message should auto-scroll to bottom: only if user is following or it is the user's own message. */
export function shouldAutoScrollForNewMessage(state: ScrollFollowState, isOwnMessage: boolean, distancePx: number): boolean {
  if (isOwnMessage) return true;
  return state.pinnedToBottom && distancePx <= BOTTOM_THRESHOLD_PX;
}
