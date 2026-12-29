/**
 * Budget-narrowing arithmetic for the quote card (task P2-08: 超预算可缩小).
 *
 * When a quote is refused with BUDGET_EXCEEDED the server hands back the priced items it could
 * not freeze. There is no quote object to inspect, so this module must work from those items
 * alone. Per-shot node keys are shaped `<skillId>:<shotId>` (shared nodes use a reuse key that
 * never ends with a shot id), which is how an item is attributed back to a shot without a lookup.
 *
 * Everything here is integer minor units and pure, so the same refusal always proposes the same
 * narrower range and the unit tests can pin the arithmetic.
 */
export interface RefusedItem {
  nodeKey: string;
  skillPackageId: string;
  operation: string;
  route: string;
  amount: number;
}

export interface RefusalInput {
  totalAmount: number;
  reserveCeiling: number;
  available: number;
  items: RefusedItem[];
}

export interface NarrowSuggestion {
  /** Shots to keep for this attempt. */
  remaining: string[];
  /** Shots deferred to a later batch. */
  deferred: string[];
  /** Approximate amount the narrower selection removes from the itemised total. */
  saved: number;
  /** Amount that is fixed regardless of shot count (shared nodes), when the refusal names any. */
  fixedAmount: number;
}

/**
 * Attributes every refused item to a shot, when its node key names one of the scoped shots.
 * Returns the per-shot item totals and the fixed (shared-scope) remainder.
 */
export function splitRefusalByShot(
  items: RefusedItem[],
  scopedShotIds: string[],
): { perShot: Map<string, number>; fixedAmount: number } {
  const perShot = new Map<string, number>();
  let fixedAmount = 0;
  // Longest ids first, so a shot id that is a suffix of another cannot steal an item.
  const ordered = [...scopedShotIds].sort((a, b) => b.length - a.length);
  for (const item of items) {
    const owner = ordered.find((id) => item.nodeKey.endsWith(':' + id));
    if (owner === undefined) fixedAmount += item.amount;
    else perShot.set(owner, (perShot.get(owner) ?? 0) + item.amount);
  }
  return { perShot, fixedAmount };
}

/**
 * Proposes the smallest number of shots to defer so the remaining selection fits `available`,
 * keeping the buffer ratio of the refused quote intact. Returns null when the fixed part alone
 * exceeds the budget (no shot narrowing can help) or when every shot is already deferred.
 */
export function suggestNarrowing(input: RefusalInput, scopedShotIds: string[]): NarrowSuggestion | null {
  const { perShot, fixedAmount } = splitRefusalByShot(input.items, scopedShotIds);
  if (perShot.size === 0) return null;
  const bufferRatio = input.totalAmount > 0 ? input.reserveCeiling / input.totalAmount : 1;
  // The highest itemised total whose buffered ceiling still fits the available budget.
  const allowedItems = input.available <= 0 ? 0 : Math.floor(input.available / bufferRatio);
  if (fixedAmount > allowedItems) return null;

  const entries = [...perShot.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const dropped = new Set<string>();
  let keptTotal = [...perShot.values()].reduce((sum, value) => sum + value, 0);
  for (const [shotId, amount] of entries) {
    if (fixedAmount + keptTotal <= allowedItems) break;
    dropped.add(shotId);
    keptTotal -= amount;
  }
  if (dropped.size === 0) {
    // Already inside the budget on items alone; nothing to defer (the buffered ceiling still
    // applies, so the caller re-quotes and lets the server decide definitively).
    return null;
  }
  const remaining = scopedShotIds.filter((id) => !dropped.has(id));
  if (remaining.length === 0) return null;
  return {
    remaining,
    deferred: scopedShotIds.filter((id) => dropped.has(id)),
    saved: [...perShot.entries()].filter(([id]) => dropped.has(id)).reduce((sum, [, value]) => sum + value, 0),
    fixedAmount,
  };
}
