/**
 * Deep link and notification routing (P4-03): map an incoming URL or a notification payload onto
 * one screen target. Pure functions so link parsing is unit tested without a native runtime.
 *
 * Accepted URL forms (query parameters may be in any order):
 *   acme-studio://pair?code=ABC-DEF                        -> pairing claim
 *   acme-studio://shot/<projectId>/<shotId>?candidate=<id> -> single-shot review
 *   acme-studio://project/<projectId>/shot/<shotId>        -> same
 *   acme-studio://notifications                            -> notification inbox
 *   https://studio.example/shot/<projectId>/<shotId>       -> universal link
 *   exp://127.0.0.1:8081/--/shot/<projectId>/<shotId>      -> Expo Go development client
 */

export type DeepLinkTarget =
  | { kind: 'pair'; code: string | null; linkSecret?: string; url?: string }
  | { kind: 'shot'; projectId: string; shotId: string; candidateId: string | null }
  | { kind: 'notifications' };

const ROUTE_HEADS = new Set(['pair', 'shot', 'project', 'notifications']);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function queryParam(query: string, name: string): string | null {
  for (const part of query.replace(/^\?/, '').split('&')) {
    if (part.length === 0) continue;
    const eq = part.indexOf('=');
    const key = safeDecode(eq < 0 ? part : part.slice(0, eq));
    if (key === name) return safeDecode(eq < 0 ? '' : part.slice(eq + 1));
  }
  return null;
}

/** True for a host-looking first segment such as "127.0.0.1:8081" or "studio.example". */
function looksLikeHost(segment: string): boolean {
  return segment.includes('.') || segment.includes(':');
}

/** Splits a URL into decoded route segments and its raw query string. */
function splitUrl(trimmed: string): { scheme: string; segments: string[]; query: string } | null {
  const marker = trimmed.indexOf('://');
  if (marker <= 0) return null;
  const scheme = trimmed.slice(0, marker).toLowerCase();
  let rest = trimmed.slice(marker + 3);
  const hash = rest.indexOf('#');
  if (hash >= 0) rest = rest.slice(0, hash);
  const q = rest.indexOf('?');
  const query = q >= 0 ? rest.slice(q) : '';
  const beforeQuery = q >= 0 ? rest.slice(0, q) : rest;
  let segments = beforeQuery.split('/').filter((s) => s.length > 0).map(safeDecode);
  const http = scheme === 'http' || scheme === 'https';
  if (http && segments.length > 0) {
    segments = segments.slice(1);
  } else if (segments.length > 0 && !ROUTE_HEADS.has(segments[0]!.toLowerCase()) && looksLikeHost(segments[0]!)) {
    segments = segments.slice(1);
  }
  // Expo Go puts the app path after "/--/".
  if (segments[0] === '--') segments = segments.slice(1);
  return { scheme, segments, query };
}

/** Parses a deep link into a screen target; unknown or malformed URLs return null. */
export function parseDeepLink(url: string | null | undefined): DeepLinkTarget | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.length === 0) return null;
  const split = splitUrl(trimmed);
  if (split === null) return null;
  const segments = split.segments;
  if (segments.length === 0) return null;
  const head = segments[0]!.toLowerCase();
  if (head === 'pair') {
    const code = queryParam(split.query, 'code');
    const secret = queryParam(split.query, 'secret') ?? queryParam(split.query, 'linkSecret');
    const url = queryParam(split.query, 'url');
    return {
      kind: 'pair',
      code: code === null || code.length === 0 ? null : code,
      ...(secret && secret.length >= 16 ? { linkSecret: secret } : {}),
      ...(url && /^https?:\/\//i.test(url) ? { url } : {}),
    };
  }
  if (head === 'notifications') return { kind: 'notifications' };
  if (head === 'shot' && segments.length >= 3) {
    const candidate = queryParam(split.query, 'candidate');
    return {
      kind: 'shot', projectId: segments[1]!, shotId: segments[2]!,
      candidateId: candidate === null || candidate.length === 0 ? null : candidate,
    };
  }
  if (head === 'project' && segments.length >= 4 && segments[2]!.toLowerCase() === 'shot') {
    const candidate = queryParam(split.query, 'candidate');
    return {
      kind: 'shot', projectId: segments[1]!, shotId: segments[3]!,
      candidateId: candidate === null || candidate.length === 0 ? null : candidate,
    };
  }
  return null;
}

/**
 * Maps a notification payload to the shot it points at. Notification payloads carry ids and
 * numbers only (shotId, candidateId, ...); the project comes from notification.projectId.
 */
export function deepLinkForNotification(notification: { projectId: string | null; payload: Record<string, unknown> }): DeepLinkTarget | null {
  const shotId = notification.payload.shotId;
  if (notification.projectId === null || typeof shotId !== 'string' || shotId.length === 0) return null;
  const rawCandidate = notification.payload.candidateId;
  const candidateId = typeof rawCandidate === 'string' && rawCandidate.length > 0 ? rawCandidate : null;
  return { kind: 'shot', projectId: notification.projectId, shotId, candidateId };
}

/** Builds the in-app path for a target (handy for tests and navigation state). */
export function pathForTarget(target: DeepLinkTarget): string {
  if (target.kind === 'pair') return target.code === null ? '/pair' : '/pair?code=' + encodeURIComponent(target.code);
  if (target.kind === 'notifications') return '/notifications';
  const base = '/shot/' + encodeURIComponent(target.projectId) + '/' + encodeURIComponent(target.shotId);
  return target.candidateId === null ? base : base + '?candidate=' + encodeURIComponent(target.candidateId);
}
