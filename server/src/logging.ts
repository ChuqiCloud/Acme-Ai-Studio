/**
 * Paths whose values must never reach logs: credentials, signed URLs, prompt text and raw media.
 * Fastify/pino redaction paths cover request headers; the serializer below also scrubs free-form strings.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-csrf-token"]',
  'req.headers["proxy-authorization"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  'headers["x-csrf-token"]',
  '*.apiKey',
  '*.secret',
  '*.token',
  '*.password',
  '*.prompt',
];

/**
 * P4-05 log redaction: in addition to the structured key filter below, free-form log strings are
 * scanned for the credential shapes this server and its clients actually carry: bearer/basic
 * tokens, provider API keys, signed or credentialed URLs (including pairing claim codes), the
 * session cookie value and the CSRF header value. Anything matching is replaced, never logged.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]'],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [redacted]'],
  [/(sk|ghp|github_pat|xai|ark)-[A-Za-z0-9_-]{12,}/g, '[redacted-key]'],
  [/([?&](?:sig|signature|token|code|pairing_code|pairingCode|X-Amz-Signature|Expires)=)[^&\s"]+/gi, '$1[redacted]'],
  [/https?:\/\/[^\s"]*\?[^\s"]+/gi, '[redacted-url]'],
  [/(acme_session=)[^;\s"]+/gi, '$1[redacted]'],
  [/(x-csrf-token\s*[:=]\s*)[^\s",}]+/gi, '$1[redacted]'],
];

export function scrubText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

const SECRET_KEY = /(authorization|cookie|csrf|api[-_]?key|secret|token|password|passwd|passphrase|prompt|signature|sig|private[-_]?key|credential|pairing[-_]?code)/i;

/** Deep-scrub log objects. Returns a new value; never mutates the input. */
export function scrub(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth-limit]';
  if (typeof value === 'string') return scrubText(value).length > 2048 ? '[truncated]' : scrubText(value);
  if (Array.isArray(value)) return value.map((item) => scrub(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : scrub(item, depth + 1);
    }
    return out;
  }
  return value;
}
