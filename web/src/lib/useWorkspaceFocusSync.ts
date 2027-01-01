import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useStudio } from '../state/store';
import { api } from './api';

let timer: ReturnType<typeof setTimeout> | null = null;
let lastSentKey = '';

/** Mount once inside studio shell: debounces local workspace focus changes to the active conversation on server. */
export function useWorkspaceFocusSync(): void {
  const focus = useStudio((s) => s.focus);
  const conversationId = useStudio((s) => s.activeConversationId);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!conversationId) return undefined;
    const clean = { ...focus, updatedAt: undefined };
    const key = conversationId + '|' + JSON.stringify(clean);
    if (key === lastSentKey) return undefined;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      lastSentKey = key;
      api.putWorkspaceFocus(conversationId, clean).then(() => {
        void queryClient.invalidateQueries({ queryKey: ['workspace-focus', conversationId] });
      }).catch(() => { /* non-fatal: turn POST also carries workspaceFocus */ });
    }, 500);
    return () => { if (timer) clearTimeout(timer); };
  }, [focus, conversationId, queryClient]);
}
