/**
 * Pure UI logic for preview hardening (P1-01 consecutive batch confirmations & P1-02 reference images).
 */

/**
 * Per-quote confirmation idempotency key:
 * - same quote retried (e.g. network error) reuses one key -> server returns the existing reservation;
 * - a SECOND, different quote gets a different key -> never collides with the first batch's reservation
 *   (fixes the bug where QuoteCard reused component-level confirmKey across new quotes and hit 409
 *   IDEMPOTENCY_KEY_REUSED).
 */
export function confirmKeyForQuote(quoteId: string): string {
  if (!quoteId || quoteId.trim().length === 0) throw new Error('quoteId is required for confirmation key');
  return 'web-confirm-' + quoteId.trim();
}

export function moveReferenceId(ids: string[], index: number, delta: number): string[] {
  const target = index + delta;
  if (index < 0 || index >= ids.length || target < 0 || target >= ids.length) return ids;
  const next = [...ids];
  const tmp = next[index]!;
  next[index] = next[target]!;
  next[target] = tmp;
  return next;
}

export function toggleReferenceId(ids: string[], id: string, max: number): string[] {
  if (ids.includes(id)) return ids.filter((item) => item !== id);
  if (ids.length >= max || max <= 0) return ids;
  return [...ids, id];
}

/** True when submission may proceed for the chosen operation and ordered references. */
export function canSubmitImageOperation(input: {
  operation: 'image.generate' | 'image.reference';
  prompt: string;
  hasRoute: boolean;
  referenceIds: string[];
  maxReferences: number;
  routeSupportsReferences: boolean;
}): boolean {
  if (!input.hasRoute || input.prompt.trim().length === 0) return false;
  if (input.operation === 'image.generate') return true;
  if (!input.routeSupportsReferences) return false;
  return input.referenceIds.length > 0 && input.referenceIds.length <= input.maxReferences;
}

/** Builds the API payload fields for a generation without ever sending references on text-to-image. */
export function referencePayloadFor(operation: 'image.generate' | 'image.reference', referenceIds: string[]): { references?: string[] } {
  return operation === 'image.reference' ? { references: [...referenceIds] } : {};
}
