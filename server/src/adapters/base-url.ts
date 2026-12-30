/**
 * Unified Base URL + version-prefix normalisation.
 *
 * Users paste channel Base URLs from provider consoles in different shapes:
 *   https://creative.tokenfree.dev
 *   https://creative.tokenfree.dev/v1
 *   https://creative.tokenfree.dev/v1/
 *   https://ark.cn-beijing.volces.com/api/v3
 *   internal://127.0.0.1:8080/v1
 *
 * The rule is always the same: if the version prefix is already the trailing path segment,
 * never append it again; if it is missing, append it exactly once. Query/hash strings are
 * preserved untouched (channel base URLs normally carry none, but never corrupt them).
 */
export function normalizeChannelBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  const internal = /^internal:\/\//i.test(trimmed);
  const base = internal ? 'http://' + trimmed.slice('internal://'.length) : trimmed;
  const cleaned = base.replace(/\/+$/, '');
  return cleaned;
}

/** Appends versionPath (e.g. '/v1', '/api/v3') only when base does not already end with it. */
export function joinVersionedUrl(rawBase: string, versionPath: string, resourcePath: string): string {
  const cleanBase = normalizeChannelBaseUrl(rawBase);
  const version = '/' + versionPath.replace(/^\/+|\/+$/g, '');
  const resource = '/' + resourcePath.replace(/^\/+/, '');
  const hasVersion = new RegExp('(?:' + escapeRegExp(version) + ')$', 'i').test(cleanBase);
  return (hasVersion ? cleanBase : cleanBase + version) + resource;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
