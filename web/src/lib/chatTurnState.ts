import type { Turn } from './types';

export const TERMINAL_TURN_STATUSES: ReadonlySet<Turn['status']> = new Set(['completed', 'failed', 'cancelled']);

export function isTerminalTurnStatus(status: string | undefined | null): boolean {
  return status !== undefined && status !== null && TERMINAL_TURN_STATUSES.has(status as Turn['status']);
}
export function isActiveTurnStatus(status: string | undefined | null): boolean {
  return status === 'queued' || status === 'running';
}

export interface ActiveTurnResolution {
  /** The single turn that should be shown as in-flight right now (null when idle). */
  activeTurnId: string | null;
  /** Record from turnsQuery if already present. */
  activeTurnRecord: Turn | null;
}

/**
 * Pure, monotonic resolution of the active turn — immune to stale React Query cache resurrection.
 *
 * Why this exists: previously ChatPanel cleared activeTurnId on turn_completed, then immediately
 * ran an adoption effect that read turnsQuery.data BEFORE the refetch finished. The stale cache
 * still said status='running', so it re-adopted the finished turn, then settled again, looping
 * at 60fps and making Stop / Thinking / live bubbles flicker nonstop.
 *
 * Rules here:
 *  1. Any turn id in `settledIds` (or already known terminal in `turns`, or having emitted a terminal
 *     event in `terminalEventTurnIds`) can NEVER become active again.
 *  2. Server-reported non-superseded queued/running turns win when fresh data confirms them.
 *  3. A freshly created local turn (`pendingTurn`) stays active until EITHER fresh turns data
 *     confirms it OR the turn is explicitly reported terminal (never dropped due to stale cache).
 */
export function resolveActiveTurn(input: {
  turns: readonly Turn[];
  pendingTurn: { id: string; createdAtMs: number } | null;
  settledIds: ReadonlySet<string>;
  terminalEventTurnIds: ReadonlySet<string>;
  nowMs?: number;
  localGraceMs?: number;
}): ActiveTurnResolution {
  const { turns, pendingTurn, settledIds, terminalEventTurnIds } = input;
  const nowMs = input.nowMs ?? Date.now();
  const localGraceMs = input.localGraceMs ?? 15000;
  const isDone = (id: string): boolean => settledIds.has(id) || terminalEventTurnIds.has(id);

  // 1. Explicitly tracked local/pending turn takes priority while it is legitimately unresolved.
  if (pendingTurn && !isDone(pendingTurn.id)) {
    const rec = turns.find((t) => t.id === pendingTurn.id);
    if (rec && isActiveTurnStatus(rec.status)) {
      return { activeTurnId: rec.id, activeTurnRecord: rec };
    }
    if (rec && isTerminalTurnStatus(rec.status)) {
      // Terminal according to turn records — never resurrect.
    } else if (!rec) {
      // Not in current turns list yet: keep only within a bounded grace window (covers POST->refetch lag).
      const newestTurnMs = turns.reduce((mx, t) => Math.max(mx, Date.parse(t.createdAt) || 0), 0);
      const staleWindowExceeded = nowMs - pendingTurn.createdAtMs > localGraceMs && newestTurnMs > pendingTurn.createdAtMs;
      if (!staleWindowExceeded) {
        return { activeTurnId: pendingTurn.id, activeTurnRecord: null };
      }
    }
  }

  // 2. Adopt server-known in-flight turn (e.g. page reload or another device started a turn).
  const serverActive = [...turns].reverse().find((t) => isActiveTurnStatus(t.status) && !isDone(t.id) && !t.supersededAt);
  if (serverActive) {
    // Guard against adopting a turn we JUST cancelled locally while cancel response/refetch is still in flight.
    if (pendingTurn && pendingTurn.id !== serverActive.id && isDone(serverActive.id)) return { activeTurnId: null, activeTurnRecord: null };
    return { activeTurnId: serverActive.id, activeTurnRecord: serverActive };
  }

  return { activeTurnId: null, activeTurnRecord: null };
}

/**
 * Immutable cache patch: when a terminal event arrives, immediately flip the turn record in the
 * cached turns array to a terminal status so concurrent renders never see stale status='running'.
 */
export function markTurnTerminalInCache(turns: Turn[] | undefined, turnId: string, terminalStatus: 'completed' | 'failed' | 'cancelled'): Turn[] | undefined {
  if (!turns) return turns;
  let changed = false;
  const next = turns.map((t) => {
    if (t.id !== turnId || isTerminalTurnStatus(t.status)) return t;
    changed = true;
    return { ...t, status: terminalStatus, finishedAt: t.finishedAt ?? new Date().toISOString() };
  });
  return changed ? next : turns;
}
