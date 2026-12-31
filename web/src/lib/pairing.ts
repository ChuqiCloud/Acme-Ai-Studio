/**
 * P4-03 phone pairing helpers for the web studio: the one-time code is shown as a QR payload
 * that the phone app understands (acme-studio://pair?code=ABC-DEF) and as six typed characters,
 * with a live countdown until it expires. Pure functions only, so the scheduling, payload and
 * countdown rules are unit-tested without a DOM.
 */

export const PAIRING_CODE_LENGTH = 6;
/** Same unambiguous alphabet as the server (no 0/O, 1/I/L). */
export const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_CUSTOM_SCHEME = 'acme-studio';
export const PAIRING_TTL_SECONDS = 120;

/** Formats a normalized code as ABC-DEF for display; non-codes are returned unchanged. */
export function formatPairingCode(code: string): string {
  return code.length === PAIRING_CODE_LENGTH ? code.slice(0, 3) + '-' + code.slice(3) : code;
}

/** Uppercases and strips spaces/dashes; returns null unless exactly six alphabet characters remain. */
export function normalizePairingCode(raw: string): string | null {
  const cleaned = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== PAIRING_CODE_LENGTH) return null;
  for (const ch of cleaned) if (!PAIRING_ALPHABET.includes(ch)) return null;
  return cleaned;
}

/**
 * The QR payload scanned by the phone app. Bare call keeps the legacy code-only payload
 * (acme-studio://pair?code=ABC-DEF). When P2P linkSecret is provided, extra query params are
 * appended so scanning once gives the phone both the one-time code and the P2P tunnel address.
 */
export function pairingQrPayload(code: string, extras?: { linkSecret?: string | null; url?: string | null }): string {
  const normalized = normalizePairingCode(code);
  const value = normalized ?? code.trim();
  let out = PAIRING_CUSTOM_SCHEME + '://pair?code=' + encodeURIComponent(formatPairingCode(value));
  if (extras?.linkSecret) {
    out += '&p2p=1&secret=' + encodeURIComponent(extras.linkSecret);
  }
  if (extras?.url) {
    out += '&url=' + encodeURIComponent(extras.url);
  }
  return out;
}

/** Seconds left until a pairing code expires, clamped to >= 0. Unparseable dates count as expired. */
export function pairingSecondsLeft(expiresAt: string, nowMs: number): number {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, Math.ceil((end - nowMs) / 1000));
}

/** mm:ss label for the expiry countdown (0:00 at or past expiry). */
export function countdownLabel(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return String(m) + ':' + (s < 10 ? '0' : '') + String(s);
}

/** A pending code younger than its TTL and not consumed can still be claimed by a phone. */
export function pairingIsLive(status: 'pending' | 'claimed' | 'cancelled', expiresAt: string, nowMs: number): boolean {
  return status === 'pending' && pairingSecondsLeft(expiresAt, nowMs) > 0;
}

/** How often the dialog should re-check a pending code with GET /v1/auth/pairing-codes/:id. */
export const PAIRING_POLL_MS = 2000;
/** Do not poll faster than this even if the server reports a shorter TTL. */
export const PAIRING_MIN_POLL_MS = 500;

export const PAIRING_STATUS_LABEL: Record<'pending' | 'claimed' | 'cancelled', string> = {
  pending: '等待手机扫码或输入',
  claimed: '已配对',
  cancelled: '已失效',
};
