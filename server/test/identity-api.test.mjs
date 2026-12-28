import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrap, bearer, loginViaApi } from './helpers.mjs';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { buildApp } from '../dist/app.js';

async function setup() {
  const db = createSqliteDatabase(':memory:');
  await db.migrate();
  const app = buildApp({ logger: false, database: db });
  return { db, app };
}

async function adminWithUsers() {
  const { db, app } = await setup();
  const admin = await bootstrap(app);
  const adminHeaders = bearer(admin.token);
  const injectAdmin = (opts) => app.inject({ ...opts, headers: { ...adminHeaders, ...(opts.headers ?? {}) } });
  const alice = (await injectAdmin({ method: 'POST', url: '/v1/admin/users', payload: { username: 'alice', password: 'alice-pass-1234', displayName: '阿遥' } })).json();
  const bob = (await injectAdmin({ method: 'POST', url: '/v1/admin/users', payload: { username: 'bob', password: 'bob-pass-1234', displayName: '导演' } })).json();
  const carol = (await injectAdmin({ method: 'POST', url: '/v1/admin/users', payload: { username: 'carol', password: 'carol-pass-1234', displayName: '审片人' } })).json();
  return { db, app, admin, adminHeaders, injectAdmin, alice, bob, carol };
}

test('auth API: bootstrap once, login, bearer and cookie sessions, CSRF on cookie writes, logout revokes', async () => {
  const { db, app } = await setup();
  try {
    // Protected route without a session -> 401.
    const anon = await app.inject({ method: 'GET', url: '/v1/projects' });
    assert.equal(anon.statusCode, 401);
    assert.equal(anon.json().error.code, 'UNAUTHORIZED');

    // Bootstrap creates the first admin + session; second bootstrap is a conflict.
    const boot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'Admin', password: 'admin-pass-1234', displayName: '管理员' } });
    assert.equal(boot.statusCode, 201);
    const admin = boot.json();
    assert.equal(admin.user.username, 'admin');
    assert.equal(admin.user.instanceRole, 'admin');
    assert.ok(admin.token && admin.csrfToken);
    assert.match(String(boot.headers['set-cookie']), /acme_session=/);
    const bootAgain = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'other', password: 'other-pass-1234' } });
    assert.equal(bootAgain.statusCode, 409);
    assert.equal(bootAgain.json().error.code, 'CONFLICT');
    const badBoot = await app.inject({ method: 'POST', url: '/v1/auth/bootstrap', payload: { username: 'x', password: 'short' } });
    assert.equal(badBoot.statusCode, 400);

    // Login: wrong password 401, correct password returns a new session and cookie.
    const wrong = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'admin', password: 'wrong-pass-1234' } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'UNAUTHORIZED');
    const loggedIn = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'admin', password: 'admin-pass-1234' } });
    assert.equal(loggedIn.statusCode, 200);
    const session = loggedIn.json();
    assert.notEqual(session.token, admin.token);
    const cookieHeader = String(loggedIn.headers['set-cookie']).split(';')[0];

    // /v1/auth/me works with Bearer.
    const me = await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(session.token) });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.username, 'admin');
    assert.equal(me.json().session.id, session.session.id);

    // Cookie-only GET is accepted, cookie-only write without CSRF is 403, with CSRF succeeds.
    const projects = await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie: cookieHeader } });
    assert.equal(projects.statusCode, 200);
    const noCsrf = await app.inject({ method: 'POST', url: '/v1/projects', headers: { cookie: cookieHeader }, payload: { name: '项目A' } });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(noCsrf.json().error.code, 'FORBIDDEN');
    const wrongCsrf = await app.inject({ method: 'POST', url: '/v1/projects', headers: { cookie: cookieHeader, 'x-csrf-token': 'nope' }, payload: { name: '项目A' } });
    assert.equal(wrongCsrf.statusCode, 403);
    const withCsrf = await app.inject({ method: 'POST', url: '/v1/projects', headers: { cookie: cookieHeader, 'x-csrf-token': session.csrfToken }, payload: { name: '项目A' } });
    assert.equal(withCsrf.statusCode, 201);
    assert.equal(withCsrf.json().role, 'owner');

    // Logout revokes only this session; replaying the token is 401, the other session still works.
    const logout = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(session.token) });
    assert.equal(logout.statusCode, 200);
    assert.equal(logout.json().revoked, true);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(session.token) })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects', headers: { cookie: cookieHeader } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(admin.token) })).statusCode, 200);
    const logoutAgain = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(session.token) });
    assert.equal(logoutAgain.statusCode, 401);

    // Unknown token / malformed Authorization -> 401.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer('x'.repeat(40)) })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: { authorization: 'Basic abc' } })).statusCode, 401);
    // Public probes stay reachable without a session.
    assert.equal((await app.inject({ method: 'GET', url: '/health/live' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/openapi.json' })).statusCode, 200);
  } finally {
    await app.close();
    await db.close();
  }
});

test('admin API: user administration, last-admin guard, session revocation and disable', async () => {
  const { db, app, admin, adminHeaders, injectAdmin, alice } = await adminWithUsers();
  try {
    // Non-admin member cannot call admin routes.
    const aliceLogin = await loginViaApi(app, 'alice', 'alice-pass-1234');
    const aliceHeaders = bearer(aliceLogin.token);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/users', headers: aliceHeaders })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/users', headers: aliceHeaders, payload: { username: 'x1', password: 'password-12345' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/outbox', headers: aliceHeaders })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/jobs/recover', headers: aliceHeaders, payload: {} })).statusCode, 403);

    // Admin lists and reads users.
    const list = await injectAdmin({ method: 'GET', url: '/v1/admin/users' });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().users.length, 4);
    const one = await injectAdmin({ method: 'GET', url: '/v1/admin/users/' + alice.id });
    assert.equal(one.json().username, 'alice');
    assert.equal((await injectAdmin({ method: 'GET', url: '/v1/admin/users/nope' })).statusCode, 404);
    const dup = await injectAdmin({ method: 'POST', url: '/v1/admin/users', payload: { username: 'alice', password: 'password-12345' } });
    assert.equal(dup.statusCode, 409);

    // Last active admin cannot be demoted or disabled; a second admin can.
    const demote = await injectAdmin({ method: 'PATCH', url: '/v1/admin/users/' + admin.user.id, payload: { instanceRole: 'member' } });
    assert.equal(demote.statusCode, 409);
    assert.equal(demote.json().error.code, 'CONFLICT');
    const disableSelf = await injectAdmin({ method: 'PATCH', url: '/v1/admin/users/' + admin.user.id, payload: { status: 'disabled' } });
    assert.equal(disableSelf.statusCode, 409);
    const secondAdmin = (await injectAdmin({ method: 'POST', url: '/v1/admin/users', payload: { username: 'second', password: 'second-pass-1234', instanceRole: 'admin' } })).json();
    assert.equal(secondAdmin.instanceRole, 'admin');
    const secondLogin = await loginViaApi(app, 'second', 'second-pass-1234');
    const demoted = await injectAdmin({ method: 'PATCH', url: '/v1/admin/users/' + secondAdmin.id, payload: { instanceRole: 'member' } });
    assert.equal(demoted.statusCode, 200);
    assert.equal(demoted.json().user.instanceRole, 'member');
    // Demoted admin's admin route stops working immediately (role reloaded per request).
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/users', headers: bearer(secondLogin.token) })).statusCode, 403);

    // Sessions are listed; revoking all sessions kills existing tokens immediately.
    const sessions = await injectAdmin({ method: 'GET', url: '/v1/admin/users/' + alice.id + '/sessions' });
    assert.equal(sessions.statusCode, 200);
    assert.equal(sessions.json().sessions.length, 1);
    const revoked = await injectAdmin({ method: 'POST', url: '/v1/admin/users/' + alice.id + '/revoke-sessions' });
    assert.equal(revoked.statusCode, 200);
    assert.equal(revoked.json().revokedSessions, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: aliceHeaders })).statusCode, 401);

    // Re-login, then disable the user: session is revoked in the same call and login is refused.
    const aliceAgain = await loginViaApi(app, 'alice', 'alice-pass-1234');
    const disabled = await injectAdmin({ method: 'PATCH', url: '/v1/admin/users/' + alice.id, payload: { status: 'disabled', displayName: '阿遥（停用）' } });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().user.status, 'disabled');
    assert.equal(disabled.json().revokedSessions, 1);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(aliceAgain.token) })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'alice', password: 'alice-pass-1234' } })).statusCode, 403);
    // Re-enable allows login again.
    await injectAdmin({ method: 'PATCH', url: '/v1/admin/users/' + alice.id, payload: { status: 'active' } });
    const aliceThird = await loginViaApi(app, 'alice', 'alice-pass-1234');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(aliceThird.token) })).statusCode, 200);

    // Revoke a single session by id.
    const single = await injectAdmin({ method: 'POST', url: '/v1/admin/sessions/' + aliceThird.session.id + '/revoke', payload: { reason: 'lost laptop' } });
    assert.equal(single.statusCode, 200);
    assert.ok(single.json().session.revokedAt);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(aliceThird.token) })).statusCode, 401);
    assert.equal((await injectAdmin({ method: 'POST', url: '/v1/admin/sessions/nope/revoke' })).statusCode, 404);
    // Admin's own session is still alive; adminHeaders unchanged.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/me', headers: adminHeaders })).statusCode, 200);
  } finally {
    await app.close();
    await db.close();
  }
});

test('isolation API: reads, writes, events, jobs, quotes and downloads are separated per project and role', async () => {
  const { db, app, admin, adminHeaders, injectAdmin, alice, bob, carol } = await adminWithUsers();
  try {
    // P1-06: quotes need a classified route; this is an internal route on an internal channel.
    await db.query("INSERT INTO provider_channel (id, name, protocol, base_url, region, zone, concurrency_limit, rate_limit_per_minute) VALUES ('ch-int', '内网渠道', 'internal_http', 'internal://mock', 'cn', 'internal', 2, 30)");
    await db.query("INSERT INTO route_classification (id, route_id, channel_id, region, zone, classified_by) VALUES ('rc-r', 'r', 'ch-int', 'cn', 'internal', ?)", [admin.user.id]);
    const p1 = (await injectAdmin({ method: 'POST', url: '/v1/projects', payload: { name: '项目一', budgetLimit: 100 } })).json();
    const p2 = (await injectAdmin({ method: 'POST', url: '/v1/projects', payload: { name: '项目二', budgetLimit: 50 } })).json();
    // admin owns p1; bob owns p2; alice editor on p1; carol reviewer on p1.
    const bobLogin = await loginViaApi(app, 'bob', 'bob-pass-1234');
    const aliceLogin = await loginViaApi(app, 'alice', 'alice-pass-1234');
    const carolLogin = await loginViaApi(app, 'carol', 'carol-pass-1234');
    const bobH = bearer(bobLogin.token);
    const aliceH = bearer(aliceLogin.token);
    const carolH = bearer(carolLogin.token);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects', headers: bobH, payload: { name: '项目二' } })).statusCode, 201);
    // The second POST above created another project for bob; create p2 through admin + reassign cleanly:
    // Instead, use the first project bob owns via listing.
    const bobProjects = (await app.inject({ method: 'GET', url: '/v1/projects', headers: bobH })).json().projects;
    const bobOwn = bobProjects[0];
    assert.ok(bobOwn && bobOwn.role === 'owner');
    await injectAdmin({ method: 'PUT', url: '/v1/projects/' + p1.id + '/members/' + alice.id, payload: { role: 'editor' } });
    await injectAdmin({ method: 'PUT', url: '/v1/projects/' + p1.id + '/members/' + carol.id, payload: { role: 'reviewer' } });

    // Listing only shows own projects.
    const adminList = (await app.inject({ method: 'GET', url: '/v1/projects', headers: adminHeaders })).json().projects;
    assert.ok(adminList.every((p) => p.id !== bobOwn.id), 'admin must not see bob private project');
    const aliceList = (await app.inject({ method: 'GET', url: '/v1/projects', headers: aliceH })).json().projects;
    assert.deepEqual(aliceList.map((p) => p.id), [p1.id]);
    // Instance admin cannot read a project they are not a member of (no implicit access).
    const crossRead = await app.inject({ method: 'GET', url: '/v1/projects/' + bobOwn.id + '/events', headers: adminHeaders });
    assert.equal(crossRead.statusCode, 403);
    const crossBudget = await app.inject({ method: 'GET', url: '/v1/projects/' + bobOwn.id + '/budget', headers: adminHeaders });
    assert.equal(crossBudget.statusCode, 403);

    // Member of p1 can read p1 events, never p2's; non-member gets 403 on both reads and writes.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/events', headers: aliceH })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + bobOwn.id + '/events', headers: aliceH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/events', headers: bobH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/no-such/events', headers: aliceH })).statusCode, 404);

    // Reviewer can read but cannot write content, budgets or members.
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/files', headers: carolH, payload: { name: 'a.bin', contentType: 'application/octet-stream', contentBase64: 'AQID' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/quotes', headers: carolH, payload: { digest: 'd', rateVersion: 'r', expiresAt: '2099-01-01T00:00:00.000Z', items: [{ skillId: 's', operation: 'o', route: 'r', zone: 'internal', quantity: 1, unitAmount: 1 }] } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/jobs', headers: carolH, payload: { idempotencyKey: 'r-job', kind: 'video.generate' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/projects/' + p1.id + '/members/' + bob.id, headers: carolH, payload: { role: 'editor' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/budget', headers: carolH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/members', headers: carolH })).statusCode, 200);

    // Files: editor uploads original and proxy; reviewer downloads proxy but not original; cross-project id is 404/403.
    const original = (await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/files', headers: aliceH, payload: { name: 'raw.mov', mediaKind: 'original', contentType: 'video/quicktime', contentBase64: 'AQIDBA==' } })).json();
    const proxy = (await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/files', headers: aliceH, payload: { name: 'low.mp4', mediaKind: 'proxy', contentType: 'video/mp4', contentBase64: 'BwgJ' } })).json();
    assert.equal(original.byteSize, 4);
    const downloadOriginalOwner = await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/files/' + original.id + '/content', headers: aliceH });
    assert.equal(downloadOriginalOwner.statusCode, 200);
    assert.deepEqual(Array.from(downloadOriginalOwner.rawPayload), [1, 2, 3, 4]);
    assert.equal(downloadOriginalOwner.headers['x-content-checksum'], original.checksum);
    const reviewerProxy = await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/files/' + proxy.id + '/content', headers: carolH });
    assert.equal(reviewerProxy.statusCode, 200);
    assert.deepEqual(Array.from(reviewerProxy.rawPayload), [7, 8, 9]);
    const reviewerOriginal = await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/files/' + original.id + '/content', headers: carolH });
    assert.equal(reviewerOriginal.statusCode, 403);
    // Cross-project: asking p2's URL for a p1 file id must not leak it.
    const crossFile = await app.inject({ method: 'GET', url: '/v1/projects/' + bobOwn.id + '/files/' + original.id + '/content', headers: bobH });
    assert.equal(crossFile.statusCode, 404);
    const nonMemberFile = await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/files/' + proxy.id + '/content', headers: bobH });
    assert.equal(nonMemberFile.statusCode, 403);

    // Events are per-project and cursor-paginated.
    const p1Events = (await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/events?limit=2', headers: aliceH })).json();
    assert.equal(p1Events.events.length, 2);
    assert.ok(p1Events.nextCursor);
    assert.ok(p1Events.events.every((e) => e.projectId === p1.id));
    const bobEvents = (await app.inject({ method: 'GET', url: '/v1/projects/' + bobOwn.id + '/events', headers: bobH })).json();
    assert.ok(bobEvents.events.every((e) => e.projectId === bobOwn.id));
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/events?after=bad', headers: aliceH })).statusCode, 400);

    // Cross-project job/quote ids: a non-member gets 403 (not the object's data).
    const quote = (await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/quotes', headers: aliceH, payload: { digest: 'dq', rateVersion: 'r', expiresAt: '2099-01-01T00:00:00.000Z', items: [{ skillId: 's', operation: 'o', route: 'r', zone: 'internal', quantity: 1, unitAmount: 5 }] } })).json();
    assert.equal((await app.inject({ method: 'GET', url: '/v1/quotes/' + quote.id, headers: aliceH })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/quotes/' + quote.id, headers: bobH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/quotes/' + quote.id, headers: carolH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/quotes/nope', headers: aliceH })).statusCode, 404);
    const job = (await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/jobs', headers: aliceH, payload: { idempotencyKey: 'iso-1', kind: 'video.generate' } })).json();
    assert.equal((await app.inject({ method: 'GET', url: '/v1/jobs/' + job.job.id, headers: bobH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/jobs/' + job.job.id, headers: aliceH })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/jobs', headers: bobH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + bobOwn.id + '/jobs', headers: aliceH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/jobs', headers: carolH })).statusCode, 200);
    // Editor may cancel own-project queued job, but cannot reconcile (owner only).
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/jobs/' + job.job.id + '/cancel', headers: aliceH, payload: {} })).statusCode, 200);

    // Budget permissions: editor can quote & confirm; cannot settle, release or post manual ledger entries.
    const confirmed = await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/budget/confirm', headers: { ...aliceH, 'idempotency-key': 'iso-c1' }, payload: { quoteId: quote.id } });
    assert.equal(confirmed.statusCode, 201);
    const reservation = confirmed.json().reservation;
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/reservations/' + reservation.id + '/settle', headers: aliceH, payload: { actualAmount: 5 } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/reservations/' + reservation.id + '/release', headers: aliceH, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/ledger', headers: aliceH, payload: { entryType: 'adjust', amount: 1 } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + p1.id + '/reservations/' + reservation.id + '/settle', headers: adminHeaders, payload: { actualAmount: 5 } })).statusCode, 200);
    // Reviewer cannot see budget or ledger.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/ledger', headers: carolH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/budget', headers: carolH })).statusCode, 403);

    // Removing a member cuts all their project access on the next request.
    await injectAdmin({ method: 'DELETE', url: '/v1/projects/' + p1.id + '/members/' + alice.id });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/events', headers: aliceH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + p1.id + '/files/' + proxy.id + '/content', headers: aliceH })).statusCode, 403);
    // Project owner cannot be removed while they are the last owner.
    const lastOwner = await injectAdmin({ method: 'DELETE', url: '/v1/projects/' + p1.id + '/members/' + admin.user.id });
    assert.equal(lastOwner.statusCode, 409);
    assert.equal(lastOwner.json().error.code, 'CONFLICT');
  } finally {
    await app.close();
    await db.close();
  }
});
