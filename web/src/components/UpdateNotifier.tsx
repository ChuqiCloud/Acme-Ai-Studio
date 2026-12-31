import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import {
  appVersion,
  cancelOnlineUpdateDownload,
  checkOnlineUpdate,
  desktopAvailable,
  desktopErrorText,
  installOnlineUpdateNow,
  onlineUpdateProgress,
  startOnlineUpdateDownload,
  type DesktopAppVersion,
  type DesktopOnlineUpdateInfo,
  type DesktopUpdateProgress,
} from '../lib/desktop';
import { formatBytes } from '../lib/bytes';

const AUTO_DOWNLOAD_KEY = 'acme.desktop.autoDownloadUpdate';

function loadAutoDownloadPref(): boolean {
  try { return window.localStorage.getItem(AUTO_DOWNLOAD_KEY) === '1'; } catch { return false; }
}

/**
 * Online update pill + floating panel (desktop shell only). Uses Rust-verified signed manifests from
 * GitHub Pages (never api.github.com) and handles background download progress, mirror fallback,
 * and one-click NSIS in-place upgrade.
 */
export function DesktopOnlineUpdateButton(): JSX.Element | null {
  const [available, setAvailable] = useState<boolean>(() => desktopAvailable());
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [appInfo, setAppInfo] = useState<DesktopAppVersion | null>(null);
  const [info, setInfo] = useState<DesktopOnlineUpdateInfo | null>(null);
  const [progress, setProgress] = useState<DesktopUpdateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoDownload, setAutoDownload] = useState<boolean>(() => loadAutoDownloadPref());
  const [mirrorBusy, setMirrorBusy] = useState(false);
  const [coords, setCoords] = useState<{ top: number; right: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const autoTriggeredRef = useRef(false);

  useEffect(() => {
    const has = desktopAvailable();
    setAvailable(has);
    if (!has) return;
    void appVersion().then(setAppInfo).catch(() => undefined);
  }, []);

  const startDownloadInternal = useCallback(async (useMirrorFirst: boolean) => {
    setMirrorBusy(true);
    setError(null);
    try {
      await startOnlineUpdateDownload(useMirrorFirst);
      setProgress(await onlineUpdateProgress());
    } catch (err) {
      setError(desktopErrorText(err));
    } finally {
      setMirrorBusy(false);
    }
  }, []);

  const runCheck = useCallback(async (fromAuto: boolean) => {
    if (!desktopAvailable()) return;
    setChecking(true);
    setError(null);
    try {
      const res = await checkOnlineUpdate();
      setInfo(res);
      const snap = await onlineUpdateProgress();
      setProgress(snap);
      if (fromAuto && res.update_available && loadAutoDownloadPref() && snap.phase !== 'downloading' && snap.phase !== 'ready' && snap.phase !== 'installing') {
        await startOnlineUpdateDownload(false);
        setProgress(await onlineUpdateProgress());
      }
    } catch (err) {
      setError(desktopErrorText(err));
    } finally {
      setChecking(false);
    }
  }, []);

  // Silent startup check after 12s (does not download unless auto-download pref is on).
  useEffect(() => {
    if (!available || autoTriggeredRef.current) return;
    autoTriggeredRef.current = true;
    const timer = window.setTimeout(() => {
      void runCheck(true).then(async () => {
        try {
          const snap = await onlineUpdateProgress();
          if (snap.phase === 'downloading' || snap.phase === 'ready') setProgress(snap);
        } catch { /* ignore */ }
      });
    }, 12000);
    return () => window.clearTimeout(timer);
  }, [available, runCheck]);

  // Poll progress while downloading/installing or while popover open.
  useEffect(() => {
    if (!available) return;
    let timer: number | null = null;
    const poll = async (): Promise<void> => {
      try {
        const snap = await onlineUpdateProgress();
        setProgress(snap);
      } catch { /* ignore */ }
    };
    if (open || progress?.phase === 'downloading' || progress?.phase === 'installing' || progress?.phase === 'ready') {
      void poll();
      timer = window.setInterval(() => { void poll(); }, 800);
    }
    return () => {
      if (timer !== null) window.clearInterval(timer);
    };
  }, [available, open, progress?.phase]);

  // Anchor the floating panel to the button, never to the viewport corner.
  const place = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const width = 344;
    const margin = 12;
    const right = Math.max(margin, Math.min(window.innerWidth - width - margin, window.innerWidth - r.right));
    setCoords({ top: Math.round(r.bottom + 10), right: Math.round(right) });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        const pop = document.getElementById('acme-update-panel');
        if (pop && pop.contains(ev.target as Node)) return;
        setOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') setOpen(false);
    };
    const onResize = (): void => place();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
    };
  }, [open, place]);

  if (!available) return null;

  const hasNew = Boolean(info?.update_available);
  const downloading = progress?.phase === 'downloading';
  const installing = progress?.phase === 'installing';
  const ready = progress?.phase === 'ready' || progress?.readyToInstall === true;
  const pct = progress && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)) : 0;

  const onDownloadClick = (): void => {
    void (async () => {
      setError(null);
      try {
        await startOnlineUpdateDownload(false);
        setProgress(await onlineUpdateProgress());
      } catch (err) {
        setError(desktopErrorText(err));
      }
    })();
  };

  const onInstallClick = (): void => {
    void (async () => {
      setError(null);
      try {
        await installOnlineUpdateNow();
      } catch (err) {
        setError(desktopErrorText(err));
      }
    })();
  };

  const toggleAutoPref = (): void => {
    const next = !autoDownload;
    setAutoDownload(next);
    try { window.localStorage.setItem(AUTO_DOWNLOAD_KEY, next ? '1' : '0'); } catch { /* ignore */ }
  };

  const currentLabel = appInfo?.release_tag ?? (appInfo ? 'v' + appInfo.version : '…');

  return (
    <div className="upd-wrap" ref={wrapRef}>
      <button
        type="button"
        className={'flat topbar-update-btn upd-pill' + (hasNew ? ' has-update' : '') + (open ? ' is-open' : '') + (downloading ? ' is-busy' : '') + (ready ? ' is-ready' : '')}
        onClick={() => { setOpen((v) => !v); if (!open && info === null && !checking) void runCheck(false); }}
        title="检查并更新桌面版（已通过内置公钥校验签名）"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="upd-pill-icon" aria-hidden="true">
          {downloading ? (
            <svg viewBox="0 0 20 20" width="14" height="14" className="upd-pill-spin"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="30 14" stroke-linecap="round" /></svg>
          ) : ready ? (
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3v9M6.2 9.2 10 13l3.8-3.8M4 16h12" /></svg>
          ) : hasNew ? (
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3v9M6.2 9.2 10 13l3.8-3.8M4 16h12" /></svg>
          ) : (
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M16.2 10.6a6.2 6.2 0 1 1-2-4.9M16.2 3.6v3.6h-3.6" /></svg>
          )}
        </span>
        <span className="upd-pill-label">
          {downloading ? '下载 ' + pct + '%' : installing ? '安装中…' : ready ? '可安装' : hasNew ? '有新版本' : info ? '已是最新' : '更新'}
        </span>
        {hasNew && !downloading && !ready ? <span className="upd-pill-dot" aria-label="有新版本" /> : null}
      </button>

      {open && coords ? (
        <div className="upd-panel" id="acme-update-panel" role="dialog" aria-label="桌面版在线更新" style={{ top: coords.top, right: coords.right }}>
          <div className="upd-panel-head">
            <span className="upd-panel-icon" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3v9M6.2 9.2 10 13l3.8-3.8M4 16h12" /></svg>
            </span>
            <div className="upd-panel-title">
              <b>桌面版更新</b>
              <small>当前 {currentLabel}{appInfo?.target ? ' · ' + appInfo.target : ''}</small>
            </div>
            <button type="button" className="upd-panel-close" onClick={() => setOpen(false)} aria-label="关闭更新面板">
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" /></svg>
            </button>
          </div>

          {checking ? (
            <div className="upd-panel-checking">
              <span className="upd-panel-spinner" aria-hidden="true" />
              <span>正在获取并校验更新清单…</span>
            </div>
          ) : null}
          {error ? <p className="upd-panel-err" role="alert">{error}</p> : null}

          {info && !checking ? (
            <div className="upd-panel-body">
              {info.update_available ? (
                <>
                  <div className="upd-version-row">
                    <span className="upd-version-tag">{currentLabel}</span>
                    <svg viewBox="0 0 20 12" width="18" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 6h17M13.5 1.5 18 6l-4.5 4.5" /></svg>
                    <span className="upd-version-tag new">{info.release_tag ?? 'v' + info.version}</span>
                    <span className="upd-version-size">{formatBytes(info.size)}</span>
                  </div>

                  {downloading || installing ? (
                    <div className="upd-progress">
                      <div className="upd-progress-track"><span style={{ width: pct + '%' }} /></div>
                      <div className="upd-progress-meta">
                        <span>
                          {installing
                            ? '正在启动安装程序，应用即将自动重启…'
                            : formatBytes(progress?.downloadedBytes ?? 0) + ' / ' + formatBytes(progress?.totalBytes ?? info.size) + (progress?.speedBps ? ' · ' + formatBytes(progress.speedBps) + '/s' : '')}
                        </span>
                        {!installing ? (
                          <button type="button" className="upd-text-btn" onClick={() => void cancelOnlineUpdateDownload().catch(() => undefined)}>取消</button>
                        ) : <b>{pct}%</b>}
                      </div>
                    </div>
                  ) : ready ? (
                    <div className="upd-panel-actions">
                      <button type="button" className="upd-btn-primary" onClick={onInstallClick}>立即重启并安装</button>
                      <button type="button" className="upd-btn-ghost" onClick={onDownloadClick}>重新下载</button>
                    </div>
                  ) : (
                    <div className="upd-panel-actions">
                      <button type="button" className="upd-btn-primary" onClick={onDownloadClick}>一键下载更新</button>
                      <button type="button" className="upd-text-btn" disabled={mirrorBusy} onClick={() => void startDownloadInternal(true)}>
                        {mirrorBusy ? '正在尝试镜像…' : '镜像下载'}
                      </button>
                    </div>
                  )}
                  {progress?.error ? <p className="upd-panel-err">{progress.error}</p> : null}
                  <p className="upd-panel-hint">安装包已通过内置公钥校验，安装前再次核对 SHA-256；升级会保留项目数据。</p>
                </>
              ) : (
                <p className="upd-panel-ok">
                  <span className="upd-ok-dot" aria-hidden="true" />
                  当前已是最新版本（{currentLabel}）
                </p>
              )}
            </div>
          ) : null}

          <div className="upd-panel-foot">
            <label className="upd-auto-check">
              <input type="checkbox" checked={autoDownload} onChange={toggleAutoPref} />
              发现新版本时自动下载
            </label>
            <div className="upd-panel-links">
              <button type="button" className="upd-text-btn" disabled={checking} onClick={() => void runCheck(false)}>重新检查</button>
              <a className="upd-text-btn" href="https://chuqicloud.github.io/Acme-Ai-Studio/" target="_blank" rel="noreferrer">官网</a>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
