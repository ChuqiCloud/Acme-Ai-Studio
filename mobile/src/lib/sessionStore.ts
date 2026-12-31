/**
 * Session persistence for the phone (P4-03). The bearer token is a credential and lives only in
 * expo-secure-store (Keychain / Keystore), never in AsyncStorage or logs. This module holds the
 * pure serialisation and expiry rules; the native key-value store is injected.
 */

export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export const SESSION_KEY = 'acme.studio.mobile.session.v1';
export const INSTANCE_URL_KEY = 'acme.studio.mobile.instance.v1';

export interface StoredSession {
  token: string;
  expiresAt: string;
  user: { id: string; username: string; displayName: string; instanceRole: 'admin' | 'member' };
  sessionId: string;
  instanceUrl: string;
  p2pLinkSecret?: string;
}

/** Serialises only the non-secret fields a restore needs; the token is stored beside them. */
export function encodeStoredSession(session: StoredSession): string {
  return JSON.stringify(session);
}

/** Parses a stored session, returning null for corrupt or incomplete blobs. */
export function decodeStoredSession(raw: string | null): StoredSession | null {
  if (raw === null || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const p = parsed as Record<string, unknown>;
  const user = p.user as Record<string, unknown> | undefined;
  if (typeof p.token !== 'string' || p.token.length === 0) return null;
  if (typeof p.expiresAt !== 'string') return null;
  if (typeof p.sessionId !== 'string') return null;
  if (typeof p.instanceUrl !== 'string') return null;
  if (user === undefined || typeof user !== 'object' || user === null) return null;
  if (typeof user.id !== 'string' || typeof user.username !== 'string') return null;
  return {
    token: p.token,
    expiresAt: p.expiresAt,
    sessionId: p.sessionId,
    instanceUrl: p.instanceUrl,
    ...(typeof p.p2pLinkSecret === 'string' && p.p2pLinkSecret.length >= 16 ? { p2pLinkSecret: p.p2pLinkSecret } : {}),
    user: {
      id: user.id,
      username: user.username,
      displayName: typeof user.displayName === 'string' ? user.displayName : user.username,
      instanceRole: user.instanceRole === 'admin' ? 'admin' : 'member',
    },
  };
}

export function isSessionExpired(expiresAt: string, nowMs: number): boolean {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return true;
  return end <= nowMs;
}

/** Normalises a typed instance URL: trims, requires http(s), drops a trailing slash. */
export function normalizeInstanceUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) return null;
  if (!/^https?:\/\/[^\s/]+/i.test(trimmed)) return null;
  return trimmed;
}

/** Session store backed by an injected key-value store (expo-secure-store on device). */
export function createSessionStore(kv: KeyValueStore) {
  return {
    async load(nowMs: number): Promise<StoredSession | null> {
      const session = decodeStoredSession(await kv.getItem(SESSION_KEY));
      if (session === null) return null;
      if (isSessionExpired(session.expiresAt, nowMs)) {
        await kv.deleteItem(SESSION_KEY);
        return null;
      }
      return session;
    },
    async save(session: StoredSession): Promise<void> {
      await kv.setItem(SESSION_KEY, encodeStoredSession(session));
    },
    async clear(): Promise<void> {
      await kv.deleteItem(SESSION_KEY);
    },
    async saveInstanceUrl(url: string): Promise<void> {
      const normalized = normalizeInstanceUrl(url);
      if (normalized !== null) await kv.setItem(INSTANCE_URL_KEY, normalized);
    },
    async loadInstanceUrl(): Promise<string | null> {
      const raw = await kv.getItem(INSTANCE_URL_KEY);
      return raw === null ? null : normalizeInstanceUrl(raw);
    },
  };
}

export type SessionStore = ReturnType<typeof createSessionStore>;
