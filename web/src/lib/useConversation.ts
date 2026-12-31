import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { ConversationEvent, Message } from '../lib/types';

/**
 * The conversation is driven by its event log, not by optimistic local state.
 * Re-opening a turn tracks the log cursor of THIS poll session so old turns' settled events
 * never prematurely stop a new turn's streaming indicator.
 */
export interface StreamState {
  events: ConversationEvent[];
  /** Assistant text accumulated from text_delta events of the current (or latest) turn. */
  streamed: string;
  streaming: boolean;
  latestType: string | null;
  /** Events belonging to the active turn (or all if none active), for tool call display. */
  currentTurnEvents: ConversationEvent[];
}

export function useConversationEvents(conversationId: string | null, active: boolean, activeTurnId?: string | null): StreamState {
  const [events, setEvents] = useState<ConversationEvent[]>([]);
  const activeRef = useRef(active);
  const activeTurnIdRef = useRef<string | null>(activeTurnId ?? null);
  activeRef.current = active;
  activeTurnIdRef.current = activeTurnId ?? null;

  // Single polling loop per conversationId, independent of active flag so rapid state changes
  // (retry/edit) can never leave two loops racing or stop the timer permanently.
  useEffect(() => {
    setEvents([]);
    if (conversationId === null) return undefined;
    let cancelled = false;
    let timer: number | undefined;
    let cursor = 0;
    const seenIds = new Set<string>();

    const pull = async (): Promise<void> => {
      let nextDelay = 2500;
      try {
        const page = await api.events(conversationId, cursor);
        if (cancelled) return;
        const fresh = page.events.filter((e) => !seenIds.has(e.id));
        if (fresh.length > 0) {
          for (const e of fresh) seenIds.add(e.id);
          cursor = Math.max(cursor, fresh[fresh.length - 1]!.seq);
          setEvents((prev) => [...prev, ...fresh]);
        }
        const targetTurn = activeTurnIdRef.current;
        const hasFreshTerminal = targetTurn !== null && fresh.some((e) => e.turnId === targetTurn && (e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked'));
        if (page.hasMore) nextDelay = 60;
        else if (activeRef.current && !hasFreshTerminal) nextDelay = 350;
        else if (activeRef.current) nextDelay = 600;
        else nextDelay = 2000;
      } catch {
        nextDelay = 1500;
      }
      if (!cancelled) timer = window.setTimeout(() => void pull(), nextDelay);
    };

    void pull();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [conversationId]);

  const currentTurnEvents = useMemo(() => {
    if (activeTurnId) {
      return events.filter((e) => e.turnId === activeTurnId);
    }
    const lastTurn = [...events].reverse().find((e) => e.type === 'turn_started');
    return lastTurn ? events.filter((e) => e.turnId === lastTurn.turnId && e.seq >= lastTurn.seq) : [];
  }, [events, activeTurnId]);

  const streamed = useMemo(() => {
    const scope = currentTurnEvents.length > 0 ? currentTurnEvents : events;
    const lastTurn = [...scope].reverse().find((e) => e.type === 'turn_started' || e.type === 'turn_completed' || e.type === 'turn_failed');
    if (lastTurn === undefined) return '';
    return scope
      .filter((e) => e.turnId === lastTurn.turnId && e.type === 'text_delta')
      .map((e) => String((e.payload as { delta?: unknown }).delta ?? ''))
      .join('');
  }, [events, currentTurnEvents]);

  const streaming = useMemo(() => {
    if (!active) return false;
    // Only settle once the NEW turn has actually emitted turn_started or a terminal event
    const scope = currentTurnEvents;
    const hasStarted = scope.some((e) => e.type === 'turn_started');
    if (!hasStarted) return true;
    return !scope.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked');
  }, [currentTurnEvents, active]);

  return {
    events,
    currentTurnEvents,
    streamed,
    streaming,
    latestType: currentTurnEvents.length === 0 ? null : currentTurnEvents[currentTurnEvents.length - 1]!.type,
  };
}

export function useMessages(conversationId: string | null): { messages: Message[]; isLoading: boolean } {
  const query = useQuery({
    queryKey: ['messages', conversationId],
    queryFn: async () => (conversationId === null ? { messages: [] } : api.messages(conversationId)),
    enabled: conversationId !== null,
  });
  return { messages: query.data?.messages ?? [], isLoading: query.isLoading };
}
