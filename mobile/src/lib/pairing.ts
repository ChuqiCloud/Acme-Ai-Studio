/**
 * Pairing code input helpers (P4-03). Pure functions shared by the pairing screen and its unit
 * tests: the code alphabet matches the server (no 0/O, 1/I/L), so a hand-typed code is either
 * normalized to six alphabet characters or rejected before any network request.
 */

export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Uppercases and strips spaces/dashes; returns null unless exactly six alphabet characters remain. */
export function normalizePairingCode(raw: string): string | null {
  const cleaned = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== PAIRING_CODE_LENGTH) return null;
  for (const ch of cleaned) {
    if (!PAIRING_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

/** Formats a normalized code as ABC-DEF for display; non-codes are returned unchanged. */
export function formatPairingCode(code: string): string {
  return code.length === PAIRING_CODE_LENGTH ? code.slice(0, 3) + '-' + code.slice(3) : code;
}

/** True when every character of the raw input is still a plausible prefix of a pairing code. */
export function isPairingCodePrefix(raw: string): boolean {
  const cleaned = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length > PAIRING_CODE_LENGTH) return false;
  for (const ch of cleaned) {
    if (!PAIRING_ALPHABET.includes(ch)) return false;
  }
  return true;
}

/**
 * Extracts a pairing code from a scanned QR payload. The QR payload is either the bare code
 * (`ABC-DEF`) or a URL whose `code` query parameter carries it, e.g.
 * `acme-studio://pair?code=ABC-DEF`. Returns the normalized six-character code or null.
 */
export function pairingCodeFromQrPayload(payload: string): string | null {
  const trimmed = payload.trim();
  if (trimmed.length === 0) return null;
  const direct = normalizePairingCode(trimmed);
  if (direct !== null) return direct;
  const match = /[?&]code=([^&#]+)/.exec(trimmed);
  if (match !== null && match[1] !== undefined) {
    let decoded = match[1];
    try {
      decoded = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    return normalizePairingCode(decoded);
  }
  return null;
}

/** Seconds remaining until expiry, clamped to >= 0; used by the countdown label. */
export function pairingSecondsLeft(expiresAt: string, nowMs: number): number {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, Math.ceil((end - nowMs) / 1000));
}
