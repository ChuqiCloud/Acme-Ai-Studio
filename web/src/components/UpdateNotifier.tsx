import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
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
 * Online update bar button + popover (desktop shell only). Uses Rust-verified signed manifests from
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

  if (!available) return null;

  const hasNew = Boolean(info?.update_available);
  const downloading = progress?.phase === 'downloading';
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

  return (
    <div className="upd-wrap">
      <button
        type="button"
        className={'flat topbar-update-btn' + (hasNew ? ' has-update' : '')}
        onClick={() => { setOpen((v) => !v); if (!open && info === null && !checking) void runCheck(false); }}
        title="检查与下载桌面版在线更新（Ed25519 签名验证）"
      >
        {downloading ? '下载中 ' + pct + '%' : ready ? '可安装' : hasNew ? '有新版本' : '更新'}
        {hasNew && !downloading && !ready ? <span className="upd-dot" aria-label="有新版本" /> : null}
      </button>

      {open ? (
        <div className="upd-popover" role="dialog" aria-label="桌面版在线更新">
          <div className="upd-pop-head">
            <div>
              <b>桌面版在线更新</b>
              <small>当前 v{appInfo?.version ?? '…'}{appInfo?.release_tag ? ' · ' + appInfo.release_tag : ''}</small>
            </div>
            <button type="button" className="flat upd-close" onClick={() => setOpen(false)} aria-label="关闭更新面板">✕</button>
          </div>

          {checking ? <p className="upd-line">正在获取签名更新清单并验证 Ed25519 签名…</p> : null}
          {error ? <p className="upd-err" role="alert">{error}</p> : null}

          {info && !checking ? (
            <div className="upd-body">
              {info.update_available ? (
                <>
                  <p className="upd-highlight">
                    发现新版本 <b>{info.release_tag ?? ('v' + info.version)}</b>
                    <span className="upd-size">（{formatBytes(info.size)}）</span>
                  </p>
                  <p className="upd-muted">签名已通过客户端内置公钥验证，安装前会再次核对 SHA-256。</p>

                  {downloading || (progress?.phase === 'installing') ? (
                    <div className="upd-progress">
                      <div className="upd-progress-bar"><span style={{ width: pct + '%' }} /></div>
                      <div className="upd-progress-meta">
                        <span>
                          {progress?.phase === 'installing'
                            ? '正在启动安装程序，应用即将自动重启…'
                            : formatBytes(progress?.downloadedBytes ?? 0) + ' / ' + formatBytes(progress?.totalBytes ?? info.size) + (progress?.speedBps ? ' · ' + formatBytes(progress.speedBps) + '/s' : '')}
                        </span>
                        {progress?.phase !== 'installing' ? (
                          <button type="button" className="link" onClick={() => void cancelOnlineUpdateDownload().catch(() => undefined)}>取消</button>
                        ) : null}
                      </div>
                    </div>
                  ) : ready ? (
                    <div className="upd-actions">
                      <button type="button" className="solid" onClick={onInstallClick}>立即重启并安装</button>
                      <button type="button" className="flat" onClick={onDownloadClick}>重新下载</button>
                      <p className="upd-muted">将自动关闭内置服务端与当前窗口，覆盖升级后自动打开新版本（项目数据保留）。</p>
                    </div>
                  ) : (
                    <div className="upd-actions">
                      <button type="button" className="solid" onClick={onDownloadClick}>一键下载更新</button>
                      <p className="upd-muted">下载走 GitHub 官方地址；若长时间无速度，可点下方镜像加速。</p>
                      <button
                        type="button"
                        className="link upd-mirror-btn"
                        disabled={mirrorBusy}
                        onClick={() => void startDownloadInternal(true)}
                      >
                        {mirrorBusy ? '正在尝试镜像…' : '试试通过加速镜像下载'}
                      </button>
                    </div>
                  )}
                  {progress?.error ? <p className="upd-err">{progress.error}</p> : null}
                </>
              ) : (
                <p className="upd-ok">当前已是最新版本（v{info.version}{info.release_tag ? ' · ' + info.release_tag : ''}）。</p>
              )}
            </div>
          ) : null}

          <div className="upd-footer">
            <label className="upd-check">
              <input type="checkbox" checked={autoDownload} onChange={toggleAutoPref} />
              检测到新版本时自动下载（安装前仍需确认）
            </label>
            <div className="upd-footer-links">
              <button type="button" className="link" disabled={checking} onClick={() => void runCheck(false)}>重新检查</button>
              <a className="link" href="https://chuqicloud.github.io/Acme-Ai-Studio/" target="_blank" rel="noreferrer">下载官网</a>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
