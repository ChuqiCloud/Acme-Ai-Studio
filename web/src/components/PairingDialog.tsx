import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import qrcode from 'qrcode-generator';
import { api } from '../lib/api';
import { desktopAvailable, localServerStatus, localServerSession } from '../lib/desktop';
import { trapTabIndex } from '../lib/a11y';
import {
  countdownLabel, formatPairingCode, PAIRING_POLL_MS, pairingIsLive, pairingQrPayload, pairingSecondsLeft,
} from '../lib/pairing';
import type { PairingCodeCreated, PairingSummary } from '../lib/types';

/**
 * P4-03 phone pairing dialog: issues a one-time six-character code, shows it as a QR payload
 * (acme-studio://pair?code=...) that the phone app scans or types, counts down its TTL and polls
 * the caller's pairing row until the phone claims it. Like the import wizard it is a modal:
 * focus moves inside on open, Tab stays inside, Escape closes and returns focus to the opener.
 * The plaintext code is never stored by the server, so closing the dialog ends the ability to
 * read it again; a new code is one click away.
 */

const PLATFORM_LABEL: Record<string, string> = { ios: 'iOS', android: 'Android', other: '其他设备' };

function buildQr(text: string): { viewBox: string; path: string } {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  let path = '';
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) path += 'M' + col + ' ' + row + 'h1v1h-1z';
    }
  }
  const margin = 2;
  return { viewBox: -margin + ' ' + -margin + ' ' + (count + margin * 2) + ' ' + (count + margin * 2), path };
}

export function PairingDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const [code, setCode] = useState<PairingCodeCreated | null>(null);
  const [summary, setSummary] = useState<PairingSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState<number>(() => Date.now());
  const [linkSecret, setLinkSecret] = useState<string | null>(null);
  const [p2pBroker, setP2pBroker] = useState<string>('connecting');
  const [copyMsg, setCopyMsg] = useState<string | null>(null);

  const dialogRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(typeof document === 'undefined' ? null : document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const startedRef = useRef(false);
  const statusRef = useRef<string | null>(null);
  statusRef.current = summary?.status ?? null;

  async function generate(): Promise<void> {
    setBusy(true);
    setError(null);
    setSummary(null);
    try {
      const created = await api.createPairingCode();
      setCode(created.pairing);
      setNow(Date.now());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  // Focus moves inside on open and returns to the opening control on close.
  useEffect(() => {
    const first = dialogRef.current?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled])');
    if (first !== undefined && first !== null && dialogRef.current?.contains(document.activeElement) !== true) first.focus();
    return () => {
      const opener = openerRef.current;
      if (opener !== null && opener.isConnected) opener.focus();
    };
  }, []);

  // Issue the first code once per opening (StrictMode may run this effect twice in development).
  useEffect(() => {
    if (!desktopAvailable()) return;
    let alive = true;
    const readRealBrokerStatus = async (fallbackSession?: { token?: string; instanceUrl?: string } | null) => {
      try {
        const s = await localServerStatus();
        if (!alive) return;
        if (s.link_secret) setLinkSecret(s.link_secret);
        if (!s.running) { setP2pBroker('offline'); return; }
        const ses = fallbackSession?.token && fallbackSession?.instanceUrl
          ? fallbackSession
          : await localServerSession().catch(() => null);
        if (!alive || !ses?.token || !ses?.instanceUrl) return;
        const res = await fetch(ses.instanceUrl.replace(/\/+$/, '') + '/__acme_local/status', {
          headers: { authorization: 'Bearer ' + ses.token, accept: 'application/json' },
        });
        if (!alive || !res.ok) return;
        const body = await res.json() as { p2p?: { brokerStatus?: string } | null };
        const b = body.p2p?.brokerStatus;
        if (b === 'online' || b === 'connecting' || b === 'offline') setP2pBroker(b);
      } catch { /* keep previous status */ }
    };
    void (async () => {
      await readRealBrokerStatus();
    })();
    const timer = window.setInterval(() => {
      void readRealBrokerStatus();
    }, 4000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void generate();
  }, []);

  // One-second tick drives the countdown label.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Poll the pairing row while the code is still claimable; stop once claimed, cancelled or expired.
  useEffect(() => {
    if (code === null) return;
    const pairingId = code.id;
    let alive = true;
    const timer = window.setInterval(() => {
      if (!alive) return;
      const seen = statusRef.current;
      if (seen === 'claimed' || seen === 'cancelled') return;
      if (!pairingIsLive('pending', code.expiresAt, Date.now())) return;
      api.pairingCode(pairingId)
        .then((result) => {
          if (!alive) return;
          setSummary(result.pairing);
        })
        .catch(() => {
          // A transient poll failure keeps the last known state; the countdown still runs.
        });
    }, PAIRING_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [code]);

  function onDialogKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const root = dialogRef.current;
    if (root === null) return;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>('input, select, textarea, button, [href], [tabindex]:not([tabindex="-1"])'))
      .filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && el.getClientRects().length > 0);
    if (focusables.length === 0) return;
    const index = focusables.indexOf(document.activeElement as HTMLElement);
    if (index < 0) {
      event.preventDefault();
      focusables[0]?.focus();
      return;
    }
    const next = trapTabIndex(index, focusables.length, event.shiftKey ? -1 : 1);
    const wraps = event.shiftKey ? index === 0 : index === focusables.length - 1;
    if (wraps) {
      event.preventDefault();
      focusables[next]?.focus();
    }
  }

  const claimed = summary?.status === 'claimed';
  const secondsLeft = code === null ? 0 : pairingSecondsLeft(code.expiresAt, now);
  const expired = code !== null && secondsLeft <= 0;
  const qrPayload = code === null ? '' : pairingQrPayload(code.code, linkSecret ? { linkSecret } : undefined);
  const qr = code === null ? null : buildQr(qrPayload);

  async function copyPairLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(qrPayload);
      setCopyMsg('已复制配对链接，发给自己手机粘贴即可自动配对');
    } catch {
      setCopyMsg(qrPayload);
    }
  }

  return (
    <section className="wizard pairing" role="dialog" aria-modal="true" aria-labelledby="pairing-title" ref={dialogRef} onKeyDown={onDialogKeyDown}>
      <header className="wizardhead">
        <div>
          <h2 id="pairing-title">手机配对</h2>
          <p className="muted">在手机上打开 Acme Studio，扫码或输入短码即可登录，不用在手机上输入密码。</p>
        </div>
        <button className="icon" type="button" title="关闭配对" aria-label="关闭手机配对" onClick={onClose}>✕</button>
      </header>

      {error === null ? null : <p className="error" role="alert">{error}</p>}

      {claimed && summary !== null ? (
        <div className="pairingdone" role="status" aria-live="polite">
          <b>配对成功</b>
          <p>
            {summary.deviceName.length > 0 ? '「' + summary.deviceName + '」' : '手机'}
            {summary.devicePlatform === null ? '' : '（' + (PLATFORM_LABEL[summary.devicePlatform] ?? '其他设备') + '）'}
            已登录到你的账号。
          </p>
          <p className="hint">这台手机拥有与你相同的账号权限，也会出现在你的登录会话里；你在手机上退出、或管理员撤销会话后立即失效。</p>
          <div className="wizardfoot">
            <button className="solid" type="button" onClick={onClose}>完成</button>
          </div>
        </div>
      ) : code === null ? (
        <p className="muted" role="status">{busy ? '正在生成配对码…' : '还没有生成配对码。'}</p>
      ) : (
        <>
          <div className="pairingbody">
            <div className="pairingqr" role="img" aria-label={'手机配对二维码，也显示为短码 ' + formatPairingCode(code.code)}>
              {qr === null ? null : (
                <svg viewBox={qr.viewBox} shapeRendering="crispEdges" aria-hidden="true" focusable="false">
                  <rect x="-2" y="-2" width="100%" height="100%" fill="#ffffff" />
                  <path d={qr.path} fill="#0b0f14" />
                </svg>
              )}
            </div>
            <div className="pairinginfo">
              <span className="muted">6 位配对短码</span>
              <output className="pairingcode" aria-label="配对短码">{formatPairingCode(code.code)}</output>
              {expired ? (
                <p className="warn" role="status">配对码已过期，请重新生成。</p>
              ) : (
                <p className="muted" role="status">剩余 <b className="pairingtimer">{countdownLabel(secondsLeft)}</b> 后失效，只能使用一次。</p>
              )}
              {linkSecret ? (
                <p className="hint" style={{ color: '#7fd4a8' }}>
                  支持跨网络远程配对与控制：二维码已内置 P2P 加密通道密钥，扫码后自动优先 P2P 打洞直连，打不通自动切换端到端加密中继。信令网络状态：{p2pBroker === 'online' ? '已连接' : '连接中…'}。
                </p>
              ) : (
                <p className="hint">在手机 App 里点「扫码」扫这个二维码，或直接输入上面的 6 位短码（同一实例地址下）。</p>
              )}
              <div className="deskrow" style={{ marginTop: 8 }}>
                <button className="flat" type="button" onClick={() => void copyPairLink()}>复制一键配对链接</button>
              </div>
              {copyMsg === null ? null : <p className="hint" role="status" style={{ wordBreak: 'break-all' }}>{copyMsg}</p>}
            </div>
          </div>
          <div className="wizardfoot">
            <button className="flat" type="button" disabled={busy} onClick={() => void generate()}>
              {busy ? '生成中…' : '重新生成'}
            </button>
            <button className="solid" type="button" onClick={onClose}>关闭</button>
          </div>
        </>
      )}
    </section>
  );
}
