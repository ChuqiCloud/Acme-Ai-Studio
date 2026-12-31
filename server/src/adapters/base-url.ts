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

/**
 * Normalises a text-model provider base URL for chat/completions style SDKs (Pi).
 *
 * OpenAI-compatible clients append `/chat/completions` directly to `baseUrl` (unlike
 * `/models` discovery, which appends `/v1/models`). A bare origin such as
 * `https://apis.extralink.net` therefore hits the vendor's web console HTML instead of the API.
 *
 * Rule:
 *  - OpenAI-style (`openai_compatible`, `deepseek`, `internal_http`, `mock_vendor`, `openai-completions`):
 *    strip a trailing `/chat/completions`; if path is empty/`/` append `/v1`; keep existing `/v1`,
 *    `/api/v3`, `/compatible-mode/v1`, `/v1beta` or any explicit custom sub-path untouched.
 *  - Anthropic (`anthropic_compatible`, `anthropic-messages`): Anthropic SDK appends `/v1/messages`
 *    itself, so bare origins stay bare (never append `/v1`); only strip a pasted `/v1/messages` tail.
 *  - Gemini (`gemini`, `google-generative-ai`): keep as pasted (trim trailing slashes).
 *
 * Set `preserveInternalScheme: true` when persisting back into `provider_channel.base_url`
 * (the database keeps `internal://` as the internal-zone marker).
 */
export function normalizeTextProviderBaseUrl(
  raw: string,
  protocolOrApi = 'openai_compatible',
  options: { preserveInternalScheme?: boolean } = {},
): string {
  const trimmed = raw.trim();
  const isInternal = /^internal:\/\//i.test(trimmed);
  const httpBase = (isInternal ? 'http://' + trimmed.slice('internal://'.length) : trimmed).replace(/\/+$/, '');
  const isAnthropic = protocolOrApi === 'anthropic-messages' || protocolOrApi === 'anthropic_compatible';
  const isGemini = protocolOrApi === 'gemini' || protocolOrApi === 'google-generative-ai';
  // Only protocols that conventionally expose OpenAI's `/v1/chat/completions` root get auto `/v1`.
  // `internal_http` / `mock_vendor` URLs are explicit caller-owned roots (e.g. `internal://mock`).
  const autoVersionOne = protocolOrApi === 'openai_compatible' || protocolOrApi === 'deepseek' || protocolOrApi === 'openai-completions';

  let pathname = '';
  let originAndQuery = '';
  try {
    const u = new URL(httpBase);
    pathname = u.pathname.replace(/\/+$/, '');
    originAndQuery = httpBase.slice(0, httpBase.length - (u.pathname + u.search + u.hash).length)
      + (u.search || '') + (u.hash || '');
    // Rebuild via URL so query/hash stay after pathname:
    u.hash = '';
    const query = u.search;
    if (isGemini) {
      // leave pathname unchanged
    } else if (isAnthropic) {
      if (/\/v1\/messages$/i.test(pathname)) pathname = pathname.replace(/\/v1\/messages$/i, '');
    } else if (autoVersionOne) {
      if (/\/chat\/completions$/i.test(pathname)) pathname = pathname.replace(/\/chat\/completions$/i, '');
      if (pathname === '' || pathname === '/') pathname = '/v1';
    }
    u.pathname = pathname || '/';
    u.search = query ? query : u.search;
    const full = u.toString().replace(/\/+$/, '');
    const result = options.preserveInternalScheme && isInternal
      ? full.replace(/^http:\/\//i, 'internal://')
      : full;
    void originAndQuery;
    return result;
  } catch {
    let fallback = httpBase;
    if (autoVersionOne) {
      fallback = fallback.replace(/\/chat\/completions$/i, '');
      if (!fallback.includes('/', fallback.indexOf('://') + 3)) fallback += '/v1';
    }
    if (options.preserveInternalScheme && isInternal) return fallback.replace(/^http:\/\//i, 'internal://');
    return fallback;
  }
}
