import { createContext, useContext } from 'react';
import type { ApiClient } from '../lib/api';
import type { StoredSession } from '../lib/sessionStore';
import type { User } from '../lib/types';

/**
 * In-memory app session for the phone (P4-03). Held in React context: the token itself lives
 * only inside the SessionStore (secure store); screens see the signed-in user and the API
 * client bound to the current instance and token.
 */
export interface AppSession {
  session: StoredSession | null;
  api: ApiClient | null;
  signIn(session: StoredSession): Promise<void>;
  signOut(): Promise<void>;
  /** Called when any API call answers 401: clears the local session and returns to pairing. */
  expireSession(): Promise<void>;
}

export const SessionContext = createContext<AppSession | null>(null);

export function useAppSession(): AppSession {
  const value = useContext(SessionContext);
  if (value === null) throw new Error('SessionContext is missing a provider');
  return value;
}

export function currentUser(session: StoredSession): User {
  return {
    id: session.user.id,
    username: session.user.username,
    displayName: session.user.displayName,
    instanceRole: session.user.instanceRole,
    status: 'active',
  };
}
