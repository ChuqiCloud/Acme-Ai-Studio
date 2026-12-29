import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { ConversationEvent, Message } from '../lib/types';

/**
 * The conversation is driven by its event log, not by optimistic local state.
 *
 * `POST /messages` answers 202 and the turn streams events afterwards, so the only way to know
 * what the Agent said is to follow the cursor. While a turn is in flight the log is polled; when
 * it settles the poll stops. Reloading the page re-reads the same log from seq 0, which is why the
 * chat survives a refresh and why a cancelled or failed turn stays visible.
 */
export interface StreamState {
  events: ConversationEvent[];
  /** Assistant text accumulated from text_delta events of the latest turn. */
  streamed: string;
  streaming: boolean;
  latestType: string | null;
}

export function useConversationEvents(conversationId: string | null, active: boolean): StreamState {
  const [events, setEvents] = useState<ConversationEvent[]>([]);
  const cursor = useRef(0);

  useEffect(() => {
    setEvents([]);
    cursor.current = 0;
  }, [conversationId]);

  useEffect(() => {
    if (conversationId === null) return undefined;
    let cancelled = false;
    let timer: number | undefined;

    const pull = async (): Promise<void> => {
      try {
        const page = await api.events(conversationId, cursor.current);
        if (cancelled) return;
        if (page.events.length > 0) {
          cursor.current = page.events[page.events.length - 1]!.seq;
          setEvents((prev) => [...prev, ...page.events]);
        }
        // Keep polling while a turn is still open; a settled turn leaves the log idle until the
        // next send, which starts a fresh poll through the `active` flag.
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

  const streamed = useMemo(() => {
    // Only the newest turn's deltas matter for the live bubble; completed text is a message row.
    const lastTurn = [...events].reverse().find((e) => e.type === 'turn_started' || e.type === 'turn_completed' || e.type === 'turn_failed');
    if (lastTurn === undefined) return '';
    return events
      .filter((e) => e.turnId === lastTurn.turnId && e.type === 'text_delta')
      .map((e) => String((e.payload as { delta?: unknown }).delta ?? ''))
      .join('');
  }, [events]);

  const streaming = useMemo(
    () => active && !events.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked'),
    [events, active],
  );

  return {
    events,
    streamed,
    streaming,
    latestType: events.length === 0 ? null : events[events.length - 1]!.type,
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
