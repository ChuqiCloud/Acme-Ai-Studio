/**
 * Paths whose values must never reach logs: credentials, signed URLs, prompt text and raw media.
 * Fastify/pino redaction paths cover request headers; the serializer below also scrubs free-form strings.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  '*.apiKey',
  '*.secret',
  '*.token',
  '*.password',
  '*.prompt',
];

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]'],
  [/(sk|ghp|github_pat|xai|ark)-[A-Za-z0-9_-]{12,}/g, '[redacted-key]'],
  [/([?&](?:sig|signature|token|X-Amz-Signature|Expires)=)[^&\s"]+/gi, '$1[redacted]'],
  [/https?:\/\/[^\s"]*\?[^\s"]+/gi, '[redacted-url]'],
];

export function scrubText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

const SECRET_KEY = /(authorization|cookie|api[-_]?key|secret|token|password|prompt|signature|sig)/i;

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
