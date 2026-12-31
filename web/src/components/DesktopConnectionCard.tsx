import { useEffect, useState, type JSX } from 'react';
import { getApiBaseUrl, setApiBaseUrl, setToken } from '../lib/api';
import {
  cacheClear, desktopAvailable, desktopErrorText, desktopModeGet, localServerSession, localServerStatus,
  selectDesktopMode, type LocalServerStatusPayload,
} from '../lib/desktop';
import { switchDesktopConnection, type DesktopConnectionDeps } from '../lib/desktopConnection';
import { mediaCache } from '../lib/mediaCache';
import { useStudio } from '../state/store';
import { useQueryClient } from '@tanstack/react-query';

export function createDesktopDeps(queryClient: { clear(): void }): DesktopConnectionDeps {
  return {
    clearToken: () => setToken(null),
    setToken,
    setApiBaseUrl,
    clearSessionState: () => { useStudio.getState().setSession(null); },
    clearMediaCache: () => { mediaCache.clear(); },
    clearQueryCache: () => { queryClient.clear(); },
    clearDiskCache: async () => { if (desktopAvailable()) await cacheClear(); },
    selectDesktopMode: (mode, externalUrl) => selectDesktopMode(mode, externalUrl),
    localServerSession,
    desktopModeGet,
  };
}

export function DesktopConnectionCard({ compact = false }: { compact?: boolean }): JSX.Element | null {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LocalServerStatusPayload | null>(null);
  const [mode, setMode] = useState<'local' | 'external'>(getApiBaseUrl().startsWith('http://127.0.0.1:') ? 'local' : 'local');
  const [externalUrl, setExternalUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);

  async function refresh(): Promise<void> {
    try {
      const s = await localServerStatus();
      setStatus(s);
      const current = getApiBaseUrl();
      if (current.length > 0 && !current.startsWith('http://127.0.0.1:')) {
        setMode('external');
        setExternalUrl(current);
      }
    } catch { /* ignore */ }
  }

  useEffect(() => {
    if (!desktopAvailable()) return;
    void refresh();
  }, []);

  if (!desktopAvailable()) return null;

  async function applyMode(target: 'local' | 'external'): Promise<void> {
    setBusy(true);
    setError(null);
    setOkMsg(null);
    try {
      const deps = createDesktopDeps(queryClient);
      const result = await switchDesktopConnection(target, externalUrl, deps);
      if (target === 'local' && result.session) {
        useStudio.getState().setSession(result.session);
        setMode('local');
        setOkMsg('已切换到内置本地服务，数据保存在这台电脑上。');
      } else {
        setMode('external');
        setOkMsg('已切换到外部服务器 ' + result.baseUrl + '，请登录该服务器账号。');
      }
      await refresh();
    } catch (err) {
      setError(desktopErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="deskcard" aria-label="服务端连接模式" style={compact ? { marginTop: 12 } : undefined}>
      <header className="problockhead">
        <b>服务端来源</b>
        <small>
          {mode === 'local'
            ? (status?.running ? '内置本地服务运行中 · 127.0.0.1:' + String(status.port ?? '') : '内置本地服务')
            : '外部服务器'}
        </small>
      </header>
      <div className="deskrow">
        <button
          type="button"
          className={mode === 'local' ? 'solid' : 'flat'}
          disabled={busy}
          onClick={() => void applyMode('local')}
        >
          使用内置本地服务（打开即用）
        </button>
        <button
          type="button"
          className={mode === 'external' ? 'solid' : 'flat'}
          disabled={busy}
          onClick={() => setMode('external')}
        >
          连接外部服务器
        </button>
      </div>
      {mode === 'external' ? (
        <div className="deskrow">
          <label className="deskfield grown">
            <span>外部服务器地址</span>
            <input
              value={externalUrl}
              onChange={(e) => setExternalUrl(e.target.value)}
              placeholder="https://studio.example.com"
              aria-label="外部服务器地址"
            />
          </label>
          <button
            type="button"
            className="solid"
            disabled={busy || externalUrl.trim().length === 0}
            onClick={() => void applyMode('external')}
          >
            {busy ? '切换中…' : '连接并登录外部服务器'}
          </button>
        </div>
      ) : null}
      <p className="hint">
        切换服务端来源会先清空当前登录凭证、查询缓存与媒体缓存，再把连接指向新服务端，不会把本机凭证发送给外部服务器。
      </p>
      {status?.running ? (
        <p className="hint">
          手机远程控制：在「手机配对」里扫码或复制配对信息即可通过 P2P 打洞直连（失败自动回退端到端加密中继），无需开放防火墙端口。
          {status.lan_urls.length > 0 ? '（若已与电脑同一局域网并开启局域网直连：' + status.lan_urls.join('、') + '）' : ''}
        </p>
      ) : null}
      {mode === 'local' && status && !status.running && status.error ? (
        <p className="error-inline" role="alert">内置服务端启动异常：{status.error}</p>
      ) : null}
      {error === null ? null : <p className="error-inline" role="alert">{error}</p>}
      {okMsg === null ? null : <p className="hint ok" role="status">{okMsg}</p>}
    </section>
  );
}
