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

/** User scrolled (wheel/touch/keyboard or scrollbar): update pinnedToBottom based on current position. */
export function applyUserScroll(state: ScrollFollowState, distancePx: number): ScrollFollowState {
  const pinned = distancePx <= BOTTOM_THRESHOLD_PX;
  return { ...state, pinnedToBottom: pinned, settlingInitial: pinned ? state.settlingInitial : false, settleUntilMs: pinned ? state.settleUntilMs : 0 };
}

export function shouldStickToBottom(state: ScrollFollowState, distancePx: number, nowMs: number): boolean {
  if (state.settlingInitial && nowMs <= state.settleUntilMs) return distancePx < 2000 || state.pinnedToBottom;
  return state.pinnedToBottom || distancePx <= BOTTOM_THRESHOLD_PX;
}
