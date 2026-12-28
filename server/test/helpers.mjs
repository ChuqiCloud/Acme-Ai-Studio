import { buildApp } from '../dist/app.js';
import { createSqliteDatabase } from '../dist/db/sqlite.js';

/** Bootstraps the first administrator through the public API and returns the session. */
export async function bootstrap(app, overrides = {}) {
  const body = { username: 'admin', password: 'admin-password-123', displayName: '管理员', ...overrides };
  const res = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: body });
  if (res.statusCode !== 201) throw new Error('bootstrap failed: ' + res.statusCode + ' ' + res.body);
  return res.json();
}

export function bearer(token) {
  return { authorization: 'Bearer ' + token };
}

/** Creates a SQLite app with one bootstrapped admin and a Bearer-authenticated inject helper. */
export async function setupAuthedApp() {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const app = buildApp({ logger: false, database: db });
  const admin = await bootstrap(app);
  const headers = bearer(admin.token);
  const inject = (opts) => app.inject({ ...opts, headers: { ...headers, ...(opts.headers ?? {}) } });
  return { db, app, admin, token: admin.token, headers, inject };
}

/** Creates a second user via the admin API and returns the created user record. */
export async function createUserViaApi(inject, username, opts = {}) {
  const res = await inject({
    method: 'POST',
    url: '/v1/admin/users',
    payload: { username, password: opts.password ?? 'password-12345', displayName: opts.displayName ?? username, ...(opts.instanceRole ? { instanceRole: opts.instanceRole } : {}) },
  });
  if (res.statusCode !== 201) throw new Error('create user failed: ' + res.statusCode + ' ' + res.body);
  return res.json();
}

/** Logs a user in through the public API and returns { token, csrfToken, user, session }. */
export async function loginViaApi(app, username, password = 'password-12345') {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username, password } });
  if (res.statusCode !== 200) throw new Error('login failed: ' + res.statusCode + ' ' + res.body);
  return res.json();
}
