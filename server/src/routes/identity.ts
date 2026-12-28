import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  bootstrapAdmin,
  createUser,
  getUser,
  listSessionsForUser,
  listUsers,
  login,
  requireInstanceAdmin,
  revokeSession,
  revokeUserSessions,
  updateUser,
  type InstanceRole,
  type UserStatus,
} from '../domain/identity.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function buildCookie(token: string, expiresAt: string): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  return 'acme_session=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + String(maxAge);
}

function clearCookie(): string {
  return 'acme_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

function sendAuth(reply: FastifyReply, result: { token: string; csrfToken: string; expiresAt: string; user: unknown; session: unknown }, status: number) {
  reply.code(status);
  reply.header('set-cookie', buildCookie(result.token, result.expiresAt));
  return result;
}

/** P1-02 authentication, session revocation and instance user administration. */
export function registerIdentityRoutes(app: FastifyInstance, database: Database): void {
  // Public: creates the first administrator and closes itself forever once any user exists.
  app.post('/v1/auth/bootstrap', async (request, reply) => {
    const body = bodyObject(request.body);
    if (typeof body.username !== 'string' || typeof body.password !== 'string') {
      throw new DomainError('VALIDATION_FAILED', 'username and password are required');
    }
    const result = await bootstrapAdmin(database, {
      username: body.username,
      password: body.password,
      ...(body.displayName === undefined ? {} : { displayName: body.displayName as string }),
    });
    return sendAuth(reply, result, 201);
  });

  // Public: username + password -> fresh revocable session (bearer token + HttpOnly cookie).
  app.post('/v1/auth/login', async (request, reply) => {
    const body = bodyObject(request.body);
    if (typeof body.username !== 'string' || typeof body.password !== 'string') {
      throw new DomainError('VALIDATION_FAILED', 'username and password are required');
    }
    const result = await login(database, { username: body.username, password: body.password });
    return sendAuth(reply, result, 200);
  });

  // Authenticated: revokes the caller's current session; replaying it later is rejected.
  app.post('/v1/auth/logout', async (request, reply) => {
    const actor = requireActor(request);
    const session = await revokeSession(database, { sessionId: actor.sessionId, reason: 'logout' });
    reply.header('set-cookie', clearCookie());
    return { revoked: true, session };
  });

  app.get('/v1/auth/me', async (request) => {
    const actor = requireActor(request);
    const user = await getUser(database, actor.userId);
    return {
      user,
      session: { id: actor.sessionId, expiresAt: actor.sessionExpiresAt },
      csrfToken: actor.csrfToken,
    };
  });

  app.get('/v1/admin/users', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return { users: await listUsers(database) };
  });

  app.post('/v1/admin/users', async (request, reply) => {
    requireInstanceAdmin(requireActor(request));
    const body = bodyObject(request.body);
    if (typeof body.username !== 'string' || typeof body.password !== 'string') {
      throw new DomainError('VALIDATION_FAILED', 'username and password are required');
    }
    const user = await createUser(database, {
      username: body.username,
      password: body.password,
      ...(body.displayName === undefined ? {} : { displayName: body.displayName as string }),
      ...(body.instanceRole === undefined ? {} : { instanceRole: body.instanceRole as InstanceRole }),
    });
    reply.code(201);
    return user;
  });

  app.get('/v1/admin/users/:userId', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { userId } = request.params as { userId: string };
    return getUser(database, userId);
  });

  app.patch('/v1/admin/users/:userId', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { userId } = request.params as { userId: string };
    const body = bodyObject(request.body);
    return updateUser(database, {
      userId,
      ...(body.displayName === undefined ? {} : { displayName: body.displayName as string }),
      ...(body.instanceRole === undefined ? {} : { instanceRole: body.instanceRole as InstanceRole }),
      ...(body.status === undefined ? {} : { status: body.status as UserStatus }),
      ...(userId === actor.userId ? { exceptSessionId: actor.sessionId } : {}),
    });
  });

  app.get('/v1/admin/users/:userId/sessions', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { userId } = request.params as { userId: string };
    await getUser(database, userId);
    return { sessions: await listSessionsForUser(database, userId) };
  });

  app.post('/v1/admin/users/:userId/revoke-sessions', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { userId } = request.params as { userId: string };
    await getUser(database, userId);
    const revokedSessions = await database.transaction((tx) =>
      revokeUserSessions(tx, { userId, reason: 'admin revoked sessions' }),
    );
    return { userId, revokedSessions };
  });

  app.post('/v1/admin/sessions/:sessionId/revoke', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { sessionId } = request.params as { sessionId: string };
    const raw = request.body;
    const reason = typeof raw === 'object' && raw !== null && typeof (raw as { reason?: unknown }).reason === 'string'
      ? (raw as { reason: string }).reason
      : 'admin revoked';
    const session = await revokeSession(database, { sessionId, reason });
    return { session };
  });
}
