import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { ConversationEvent, Message } from '../lib/types';

/**
 * Event-log driven conversation stream.
 * currentTurnEvents is ALWAYS scoped strictly to activeTurnId when one is provided — it never
 * falls back to an older turn's events, so starting a new turn never briefly renders the previous
 * answer's streamed text or tool calls.
 */
export interface StreamState {
  events: ConversationEvent[];
  /** Assistant text accumulated from text_delta events of the current turn. */
  streamed: string;
  /** Reasoning text accumulated from reasoning_delta events of the current turn. */
  reasoning: string;
  streaming: boolean;
  latestType: string | null;
  currentTurnEvents: ConversationEvent[];
}

export function useConversationEvents(conversationId: string | null, active: boolean, activeTurnId?: string | null): StreamState {
  const [events, setEvents] = useState<ConversationEvent[]>([]);
  const activeRef = useRef(active);
  const activeTurnIdRef = useRef<string | null>(activeTurnId ?? null);
  activeRef.current = active;
  activeTurnIdRef.current = activeTurnId ?? null;

  useEffect(() => {
    setEvents([]);
    if (conversationId === null || conversationId === '') return undefined;
    let cancelled = false;
    let timer: number | undefined;
    let cursor = 0;
    const seenIds = new Set<string>();

    const pull = async (): Promise<void> => {
      let nextDelay = 1500;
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
        const hasFreshTerminal = targetTurn !== null && page.events.some((e) => e.turnId === targetTurn && (e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked'));
        if (page.hasMore) nextDelay = 40;
        else if (activeRef.current && !hasFreshTerminal) nextDelay = 280;
        else if (activeRef.current) nextDelay = 400;
        else nextDelay = 1800;
      } catch {
        nextDelay = 1800;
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
    if (activeTurnId) return events.filter((e) => e.turnId === activeTurnId);
    return [];
  }, [events, activeTurnId]);

  const streamed = useMemo(() => currentTurnEvents
    .filter((e) => e.type === 'text_delta')
    .map((e) => String((e.payload as { delta?: unknown }).delta ?? ''))
    .join(''), [currentTurnEvents]);

  const reasoning = useMemo(() => currentTurnEvents
    .filter((e) => e.type === 'reasoning_delta')
    .map((e) => String((e.payload as { delta?: unknown }).delta ?? ''))
    .join(''), [currentTurnEvents]);

  const streaming = useMemo(() => {
    if (!active) return false;
    const scope = currentTurnEvents;
    return !scope.some((e) => e.type === 'turn_completed' || e.type === 'turn_failed' || e.type === 'turn_cancelled' || e.type === 'planning_blocked');
  }, [currentTurnEvents, active]);

  return {
    events,
    currentTurnEvents,
    streamed,
    reasoning,
    streaming,
    latestType: currentTurnEvents.length === 0 ? null : currentTurnEvents[currentTurnEvents.length - 1]!.type,
  };
}

export function useMessages(conversationId: string | null): { messages: Message[]; isLoading: boolean } {
  const query = useQuery({
    queryKey: ['messages', conversationId],
    queryFn: async () => (conversationId === null || conversationId === '' ? { messages: [] } : api.messages(conversationId, 200)),
    enabled: conversationId !== null && conversationId !== '',
  });
  return { messages: query.data?.messages ?? [], isLoading: query.isLoading };
}
