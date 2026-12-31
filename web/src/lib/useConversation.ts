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

export function useConversationEvents(conversationId: string | null, active: boolean): StreamState {
  const [events, setEvents] = useState<ConversationEvent[]>([]);
  const cursor = useRef(0);
  const seenIds = useRef(new Set<string>());
  const [activeStartSeq, setActiveStartSeq] = useState<number | null>(null);
  const prevActive = useRef(false);

  useEffect(() => {
    setEvents([]);
    cursor.current = 0;
    seenIds.current = new Set();
    setActiveStartSeq(null);
    prevActive.current = false;
  }, [conversationId]);

  useEffect(() => {
    if (conversationId === null) return undefined;
    let cancelled = false;
    let timer: number | undefined;

    if (active && !prevActive.current) {
      // Mark baseline from already loaded events before new send's events arrive.
      setActiveStartSeq(cursor.current);
    }
    prevActive.current = active;

    const pull = async (): Promise<void> => {
      try {
        const page = await api.events(conversationId, cursor.current);
        if (cancelled) return;
        const fresh = page.events.filter((e) => !seenIds.current.has(e.id));
        if (fresh.length > 0) {
          for (const e of fresh) seenIds.current.add(e.id);
          cursor.current = fresh[fresh.length - 1]!.seq;
          setEvents((prev) => [...prev, ...fresh]);
        }
        if (page.hasMore || active) timer = window.setTimeout(() => void pull(), 400);
      } catch {
        if (!cancelled) timer = window.setTimeout(() => void pull(), 1500);
      }
    };

    void pull();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [conversationId, active]);

  const currentTurnEvents = useMemo(() => {
    if (active && activeStartSeq !== null) {
      return events.filter((e) => e.seq > activeStartSeq);
    }
    // Initial load / idle: restrict to the latest turn so tool badges of ancient turns don't leak
    const lastTurn = [...events].reverse().find((e) => e.type === 'turn_started');
    return lastTurn ? events.filter((e) => e.turnId === lastTurn.turnId && e.seq >= lastTurn.seq) : [];
  }, [events, active, activeStartSeq]);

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
