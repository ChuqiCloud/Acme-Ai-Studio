import type { FastifyInstance } from 'fastify';

/**
 * P4-02 desktop shell cross-origin access.
 *
 * The Tauri WebView loads the built web bundle from tauri://localhost (or http://tauri.localhost on
 * Windows) and calls the private instance API directly with a Bearer session token. Browsers send
 * a CORS preflight for those requests because they carry Authorization and JSON headers, so the
 * API answers OPTIONS and echoes an explicit allowlist of desktop origins.
 *
 * Only the desktop shell origins are allowed; ordinary web deployments stay same-origin, and no
 * credentials mode is enabled, so a cookie session on another site is never exposed here.
 */

const DESKTOP_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);

export function isAllowedDesktopOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return false;
  if (DESKTOP_ORIGINS.has(origin)) return true;
  // Embedded local server in the desktop shell can also serve the bundled web UI from a
  // loopback origin; only loopback origins are accepted (never arbitrary websites).
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}

export function registerDesktopCors(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    if (!isAllowedDesktopOrigin(origin)) return;
    reply.header('access-control-allow-origin', origin as string);
    reply.header('vary', 'Origin');
    if (request.method === 'OPTIONS') {
      reply.header('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      reply.header(
        'access-control-allow-headers',
        'authorization,content-type,accept,idempotency-key,x-request-id',
      );
      reply.header('access-control-max-age', '600');
      reply.code(204);
      return reply.send();
    }
  });
}
