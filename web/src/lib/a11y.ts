/**
 * Keyboard and focus helpers for the studio (task P4-01). Pure functions so tablist roving and
 * focus-trap arithmetic can be unit tested without mounting React or a browser.
 */

export type NavKey = 'ArrowRight' | 'ArrowLeft' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End';

/**
 * Next active index for a tablist/listbox given the pressed key. Returns null when the key is not
 * a navigation key, so the caller leaves default behaviour (activation, typing) alone.
 * Arrow keys wrap around; Home/End jump to the ends (WAI-ARIA tabs pattern, automatic activation).
 */
export function nextRovingIndex(current: number, count: number, key: string, orientation: 'horizontal' | 'vertical' = 'horizontal'): number | null {
  if (count <= 0) return null;
  const forward = orientation === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
  const backward = orientation === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
  const wrapped = ((current % count) + count) % count;
  if (key === forward) return (wrapped + 1) % count;
  if (key === backward) return (wrapped - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/** Index the trap should focus when Tab (delta=1) or Shift+Tab (delta=-1) is pressed. */
export function trapTabIndex(current: number, count: number, delta: 1 | -1): number {
  if (count <= 0) return 0;
  if (current < 0 || current >= count) return delta === 1 ? 0 : count - 1;
  return (current + delta + count) % count;
}

/** True when a keyboard event target is a typing surface where letter shortcuts must not fire. */
export function isTypingTarget(target: { tagName?: string; isContentEditable?: boolean } | null | undefined): boolean {
  if (target === null || target === undefined) return false;
  if (target.isContentEditable === true) return true;
  const tag = (target.tagName ?? '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select';
}
