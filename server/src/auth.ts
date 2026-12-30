import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from './db/database.js';
import { DomainError } from './domain/errors.js';
import { authenticateToken, type Actor } from './domain/identity.js';

/**
 * P1-02 request authentication.
 *
 * Every route under /v1 requires an active session except the three public entry points
 * (/v1/auth/bootstrap, /v1/auth/login and the health/openapi probes). The session token is
 * accepted either as "Authorization: Bearer <token>" (API clients, tests) or as the HttpOnly
 * "acme_session" cookie. Cookie-authenticated mutating requests additionally require the
 * session's CSRF token in the "x-csrf-token" header, so a cross-site form cannot ride on a
 * logged-in browser session. The actor is reloaded from the database on every request, so a
 * revoked session or disabled user is rejected immediately.
 */

export const SESSION_COOKIE = 'acme_session';

const PUBLIC_PATHS = new Set([
  '/health/live',
  '/health/ready',
  '/openapi.json',
  '/v1/auth/bootstrap',
  '/v1/auth/login',
  // P4-03: the phone exchanges a one-time pairing code for its own session here (code itself is the credential).
  '/v1/auth/pairing/claim',
]);

interface AuthRequestState {
  actor?: Actor;
  viaCookie?: boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function getActor(request: FastifyRequest): Actor | null {
  const state = (request as unknown as { authState?: AuthRequestState }).authState;
  return state?.actor ?? null;
}

export function requireActor(request: FastifyRequest): Actor {
  const actor = getActor(request);
  if (!actor) throw new DomainError('UNAUTHORIZED', 'authentication required');
  return actor;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.length === 0) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function bearerToken(request: FastifyRequest): string | null {
  const raw = request.headers.authorization;
  if (typeof raw !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match && match[1] ? match[1].trim() : null;
}

export function cookieToken(request: FastifyRequest): string | null {
  const raw = request.headers.cookie;
  if (typeof raw !== 'string') return null;
  const cookies = parseCookies(raw);
  return cookies[SESSION_COOKIE] ?? null;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function buildSessionCookie(token: string, expiresAt: string): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  return SESSION_COOKIE + '=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + String(maxAge);
}

export function buildClearCookie(): string {
  return SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: string): void {
  reply.header('set-cookie', buildSessionCookie(token, expiresAt));
}

/**
 * onRequest hook: resolves the actor and rejects unauthenticated requests to protected routes.
 * Fastify runs onRequest before body parsing, so an anonymous caller cannot even force the
 * server to parse a large payload for a protected route.
 */
export function registerAuthHook(app: FastifyInstance, database: Database): void {
  app.addHook('onRequest', async (request) => {
    const state: AuthRequestState = {};
    (request as unknown as { authState?: AuthRequestState }).authState = state;
    const path = request.url.split('?')[0] ?? '';
    const method = request.method.toUpperCase();
    const publicPath = PUBLIC_PATHS.has(path);
    const bearer = bearerToken(request);
    const cookie = bearer === null ? cookieToken(request) : null;
    const token = bearer ?? cookie;
    if (token) {
      const actor = await authenticateToken(database, token);
      if (actor) {
        state.actor = actor;
        state.viaCookie = bearer === null && cookie !== null;
      }
    }
    if (publicPath) return;
    if (!path.startsWith('/v1/')) return;
    if (!state.actor) {
      throw new DomainError('UNAUTHORIZED', 'authentication required');
    }
    if (state.viaCookie && !SAFE_METHODS.has(method)) {
      const csrf = request.headers['x-csrf-token'];
      const provided = Array.isArray(csrf) ? csrf[0] : csrf;
      if (typeof provided !== 'string' || !safeEqual(provided, state.actor.csrfToken)) {
        throw new DomainError('FORBIDDEN', 'missing or invalid CSRF token', { code: 'CSRF_INVALID' });
      }
    }
  });
}

export function isViaCookie(request: FastifyRequest): boolean {
  return (request as unknown as { authState?: AuthRequestState }).authState?.viaCookie === true;
}
