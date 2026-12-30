/**
 * Stable clientMessageId store for ChatPanel.
 * The server deduplicates planning turns by clientMessageId (`POST /v1/conversations/:id/messages`).
 * Generating a fresh id inside the mutation function makes a network retry after an ambiguous
 * failure create a SECOND paid turn. Instead, one logical send (same conversation + same trimmed
 * text until acknowledged with 2xx) reuses the exact same idempotency key.
 */
export interface ChatClientIdStore {
  idFor(conversationId: string, text: string): string;
  ack(conversationId: string, text: string): void;
}

export function createChatClientIdStore(makeRaw: () => string = defaultRawId): ChatClientIdStore {
  let pending: { conversationId: string; text: string; id: string } | null = null;
  return {
    idFor(conversationId: string, text: string): string {
      const trimmed = text.trim();
      if (pending !== null && pending.conversationId === conversationId && pending.text === trimmed) {
        return pending.id;
      }
      const id = makeRaw();
      pending = { conversationId, text: trimmed, id };
      return id;
    },
    ack(conversationId: string, text: string): void {
      if (pending !== null && pending.conversationId === conversationId && pending.text === text.trim()) {
        pending = null;
      }
    },
  };
}

let counter = 0;
function defaultRawId(): string {
  counter += 1;
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return 'web-' + Date.now().toString(36) + '-' + counter.toString(36) + '-' + rand;
}
