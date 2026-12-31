/**
 * Desktop connection mode logic (embedded local server vs external server).
 *
 * Credential isolation invariant (security-critical):
 *   BEFORE any request can be sent to a newly selected baseUrl, we always:
 *     1. clear in-memory + localStorage token
 *     2. clear in-memory session + query cache + media blob cache
 *     3. clear the Rust disk cache
 *   only AFTER that do we change apiBaseUrl or apply a local session token.
 *   This guarantees the embedded localhost token is never sent to an external server and
 *   vice versa.
 */

export interface SessionUserShape {
  id: string;
  username: string;
  displayName: string;
  instanceRole: 'admin' | 'member';
  status: 'active';
}

export interface AppliedSessionShape {
  token: string;
  csrfToken: string;
  expiresAt: string;
  user: SessionUserShape;
  session: { id: string };
}

export interface DesktopConnectionDeps {
  clearToken(): void;
  setToken(token: string | null): void;
  setApiBaseUrl(url: string): void;
  clearSessionState(): void;
  clearMediaCache(): void;
  clearQueryCache(): void;
  clearDiskCache(): Promise<void>;
  selectDesktopMode(mode: 'local' | 'external', externalUrl?: string): Promise<{
    mode: 'local' | 'external';
    instanceUrl: string;
    token?: string;
    csrfToken?: string;
    expiresAt?: string;
    user?: Omit<SessionUserShape, 'status'>;
    session?: { id: string };
  }>;
  localServerSession(): Promise<{
    token: string;
    csrfToken?: string;
    expiresAt: string;
    user: Omit<SessionUserShape, 'status'>;
    session: { id: string };
    instanceUrl: string;
  }>;
  desktopModeGet(): Promise<{ mode: string; external_url: string }>;
}

export interface DesktopBootResult {
  mode: 'local' | 'external';
  connectedLocal: boolean;
  baseUrl: string;
  session: AppliedSessionShape | null;
  error: string | null;
}

export async function wipeDesktopCredentials(deps: DesktopConnectionDeps): Promise<void> {
  deps.clearToken();
  deps.setToken(null);
  deps.clearSessionState();
  deps.clearMediaCache();
  deps.clearQueryCache();
  try { await deps.clearDiskCache(); } catch { throw new Error('清理本机磁盘缓存失败，已中止服务器切换以防旧凭据泄露'); }
}

/**
 * Resolves what the desktop app should connect to on launch.
 * Default on a fresh install is ALWAYS the embedded local server (open & use immediately).
 * Only a user who explicitly chose external mode previously restores that external URL
 * (with token=null so they authenticate on the external server, never reusing local token).
 */
export async function bootDesktopConnection(deps: DesktopConnectionDeps): Promise<DesktopBootResult> {
  deps.clearToken();
  deps.setToken(null);
  deps.clearSessionState();
  deps.clearMediaCache();
  deps.clearQueryCache();
  await deps.clearDiskCache().catch(() => undefined);
  let modePref = { mode: 'local', external_url: '' };
  try { modePref = await deps.desktopModeGet(); } catch { /* default local */ }

  if (modePref.mode === 'external' && modePref.external_url.trim().length > 0) {
    const trimmed = modePref.external_url.trim().replace(/\/+$/, '');
    deps.setApiBaseUrl(trimmed);
    return { mode: 'external', connectedLocal: false, baseUrl: trimmed, session: null, error: null };
  }

  try {
    const local = await deps.localServerSession();
    deps.setApiBaseUrl(local.instanceUrl);
    deps.setToken(local.token);
    const session: AppliedSessionShape = {
      token: local.token,
      csrfToken: local.csrfToken ?? '',
      expiresAt: local.expiresAt,
      user: { ...local.user, status: 'active' as const },
      session: local.session,
    };
    return { mode: 'local', connectedLocal: true, baseUrl: local.instanceUrl, session, error: null };
  } catch (err) {
    return {
      mode: 'local',
      connectedLocal: false,
      baseUrl: '',
      session: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Explicit user switch from settings panel or login screen. Never leaks prior credentials. */
export async function switchDesktopConnection(
  mode: 'local' | 'external',
  externalUrl: string,
  deps: DesktopConnectionDeps,
): Promise<{ baseUrl: string; session: AppliedSessionShape | null }> {
  await wipeDesktopCredentials(deps);
  if (mode === 'external') {
    const res = await deps.selectDesktopMode('external', externalUrl);
    const url = res.instanceUrl.trim().replace(/\/+$/, '');
    deps.setApiBaseUrl(url);
    return { baseUrl: url, session: null };
  }
  const res = await deps.selectDesktopMode('local');
  if (!res.token || !res.user || !res.expiresAt || !res.session) {
    throw new Error('内置服务端未返回有效的本地会话');
  }
  const url = res.instanceUrl.trim().replace(/\/+$/, '');
  deps.setApiBaseUrl(url);
  deps.setToken(res.token);
  return {
    baseUrl: url,
    session: {
      token: res.token,
      csrfToken: res.csrfToken ?? '',
      expiresAt: res.expiresAt,
      user: { ...res.user, status: 'active' as const },
      session: res.session,
    },
  };
}
