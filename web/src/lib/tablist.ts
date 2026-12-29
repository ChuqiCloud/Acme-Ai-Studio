import type { KeyboardEvent } from 'react';
import { nextRovingIndex } from './a11y';

/**
 * Keyboard handler for a WAI-ARIA tablist (task P4-01). Arrow keys move between tabs with wrap,
 * Home/End jump to the ends, and the focused tab is activated immediately (automatic activation),
 * so every studio panel is reachable from the keyboard alone.
 */
export function onTablistKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const container = event.currentTarget;
  const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'));
  if (tabs.length === 0) return;
  const current = tabs.findIndex((tab) => tab === document.activeElement);
  if (current < 0) return;
  const orientation = container.getAttribute('aria-orientation') === 'vertical' ? 'vertical' : 'horizontal';
  const next = nextRovingIndex(current, tabs.length, event.key, orientation);
  if (next === null) return;
  event.preventDefault();
  const target = tabs[next];
  if (target === undefined) return;
  target.focus();
  target.click();
}
