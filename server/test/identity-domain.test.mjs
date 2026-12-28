import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import {
  authenticateToken,
  bootstrapAdmin,
  createUser,
  getUser,
  hashPassword,
  listSessionsForUser,
  listUsers,
  login,
  revokeSession,
  revokeUserSessions,
  updateUser,
  verifyPassword,
} from '../dist/domain/identity.js';
import {
  createProject,
  createProjectFile,
  getProjectFileContent,
  getProjectRole,
  listAccessibleProjects,
  listProjectEvents,
  listProjectFiles,
  listProjectMembers,
  permissionsForRole,
  putProjectMember,
  removeProjectMember,
  requireProjectPermission,
  roleAllows,
} from '../dist/domain/projects.js';

/**
 * Shared P1-02 contract on SQLite and PostgreSQL: password hashing, bootstrap-once, login,
 * revocable sessions, immediate invalidation after disabling a user, project roles, last-owner
 * protection, event stream and file isolation, and per-project permission checks.
 */
const isDomain = (code) => (e) => e instanceof DomainError && e.code === code;

async function runIdentityContract(db, label) {
  // Password hashing round-trips and never stores plaintext.
  const hash = hashPassword('correct horse battery');
  assert.ok(hash.startsWith('scrypt$'));
  assert.ok(!hash.includes('correct horse'));
  assert.equal(verifyPassword('correct horse battery', hash), true);
  assert.equal(verifyPassword('wrong password', hash), false);
  assert.equal(verifyPassword('x', 'not-a-hash'), false);

  // Bootstrap creates the first admin and a working session; a second bootstrap is a conflict.
  const adminAuth = await bootstrapAdmin(db, { username: 'Admin', password: 'admin-pass-1234', displayName: '实例管理员' });
  assert.equal(adminAuth.user.username, 'admin');
  assert.equal(adminAuth.user.instanceRole, 'admin');
  assert.equal(adminAuth.user.status, 'active');
  assert.ok(adminAuth.token.length >= 32);
  assert.ok(adminAuth.csrfToken.length >= 16);
  assert.equal(adminAuth.session.revokedAt, null);
  await assert.rejects(() => bootstrapAdmin(db, { username: 'other', password: 'other-pass-1234' }), isDomain('CONFLICT'), label + ': bootstrap closes after first admin');

  // Login works, is case-insensitive on username, rejects wrong password and unknown user.
  const adminLogin = await login(db, { username: 'ADMIN', password: 'admin-pass-1234' });
  assert.notEqual(adminLogin.token, adminAuth.token);
  await assert.rejects(() => login(db, { username: 'admin', password: 'wrong-password' }), isDomain('UNAUTHORIZED'));
  await assert.rejects(() => login(db, { username: 'nobody', password: 'whatever-1234' }), isDomain('UNAUTHORIZED'));

  // Token resolves to the actor; a random token or malformed input does not.
  const actor = await authenticateToken(db, adminLogin.token);
  assert.equal(actor.userId, adminLogin.user.id);
  assert.equal(actor.instanceRole, 'admin');
  assert.equal(actor.sessionId, adminLogin.session.id);
  assert.equal(await authenticateToken(db, 'not-a-real-token-xxxxxxxxxxxxxxxx'), null);
  assert.equal(await authenticateToken(db, 'short'), null);

  // Revoking a session invalidates that token immediately and idempotently, leaving other sessions alone.
  const revoked = await revokeSession(db, { sessionId: adminLogin.session.id, reason: 'logout' });
  assert.ok(revoked.revokedAt);
  assert.equal(await authenticateToken(db, adminLogin.token), null);
  assert.ok(await authenticateToken(db, adminAuth.token));
  const revokedAgain = await revokeSession(db, { sessionId: adminLogin.session.id });
  assert.equal(revokedAgain.revokedAt, revoked.revokedAt);

  // Expired sessions are rejected without needing a revoke.
  const shortLogin = await login(db, { username: 'admin', password: 'admin-pass-1234', now: new Date('2020-01-01T00:00:00Z'), sessionTtlMs: 1000 });
  assert.equal(await authenticateToken(db, shortLogin.token, new Date('2020-01-01T00:00:02Z')), null);
  assert.ok(await authenticateToken(db, shortLogin.token, new Date('2020-01-01T00:00:00.500Z')));

  // Create additional users (admin/member); duplicates and bad input rejected.
  const alice = await createUser(db, { username: 'alice', password: 'alice-pass-1234', displayName: '阿遥' });
  const bob = await createUser(db, { username: 'bob', password: 'bob-pass-1234', displayName: '导演' });
  const carol = await createUser(db, { username: 'carol', password: 'carol-pass-1234', displayName: '审片人' });
  assert.equal(alice.instanceRole, 'member');
  assert.equal((await listUsers(db)).length, 4);
  await assert.rejects(() => createUser(db, { username: 'alice', password: 'another-pass-1234' }), isDomain('CONFLICT'));
  await assert.rejects(() => createUser(db, { username: 'x', password: 'another-pass-1234' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createUser(db, { username: 'dave', password: 'short' }), isDomain('VALIDATION_FAILED'));

  const aliceAuth = await login(db, { username: 'alice', password: 'alice-pass-1234' });
  const bobAuth = await login(db, { username: 'bob', password: 'bob-pass-1234' });
  const carolAuth = await login(db, { username: 'carol', password: 'carol-pass-1234' });
  const aliceActor = (await authenticateToken(db, aliceAuth.token));
  const bobActor = (await authenticateToken(db, bobAuth.token));
  const carolActor = (await authenticateToken(db, carolAuth.token));
  const adminActor = (await authenticateToken(db, adminAuth.token));

  // Disabling a user revokes all their sessions immediately and blocks login; cannot disable last admin.
  const disabled = await updateUser(db, { userId: bob.id, status: 'disabled' });
  assert.equal(disabled.user.status, 'disabled');
  assert.ok(disabled.user.disabledAt);
  assert.equal(disabled.revokedSessions, 1);
  assert.equal(await authenticateToken(db, bobAuth.token), null);
  await assert.rejects(() => login(db, { username: 'bob', password: 'bob-pass-1234' }), isDomain('FORBIDDEN'));
  const bobReenabled = await updateUser(db, { userId: bob.id, status: 'active' });
  assert.equal(bobReenabled.user.status, 'active');
  assert.equal(bobReenabled.user.disabledAt, null);
  const bobLogin2 = await login(db, { username: 'bob', password: 'bob-pass-1234' });
  const bobActor2 = await authenticateToken(db, bobLogin2.token);
  assert.ok(bobActor2);
  await assert.rejects(() => updateUser(db, { userId: adminAuth.user.id, instanceRole: 'member' }), isDomain('CONFLICT'), label + ': last active admin cannot be demoted');
  await assert.rejects(() => updateUser(db, { userId: adminAuth.user.id, status: 'disabled' }), isDomain('CONFLICT'));
  const sessions = await listSessionsForUser(db, bob.id);
  assert.ok(sessions.length >= 2);

  // Projects are private by default: only explicit members see them.
  const p1 = await createProject(db, adminActor, { name: '项目一', template: 'live_drama', budgetLimit: 100 });
  assert.equal(p1.role, 'owner');
  const p2 = await createProject(db, bobActor2, { name: '项目二', template: 'brand_film' });
  assert.equal((await listAccessibleProjects(db, adminActor)).map((p) => p.id).sort().join(',') , p1.id);
  assert.equal((await listAccessibleProjects(db, bobActor2)).map((p) => p.id).join(','), p2.id);
  assert.equal(await getProjectRole(db, p1.id, bob.id), null);

  // Non-member is forbidden even for an instance administrator (no implicit project access).
  await assert.rejects(() => requireProjectPermission(db, adminActor, p2.id, 'read'), isDomain('FORBIDDEN'));
  await assert.rejects(() => requireProjectPermission(db, aliceActor, p1.id, 'read'), isDomain('FORBIDDEN'));
  await assert.rejects(() => requireProjectPermission(db, adminActor, 'no-such-project', 'read'), isDomain('NOT_FOUND'));

  // Member management accepts an instance administrator even without membership.
  const added = await putProjectMember(db, { projectId: p1.id, userId: alice.id, role: 'editor', actorUserId: adminActor.userId });
  assert.equal(added.created, true);
  assert.equal(added.member.role, 'editor');
  assert.equal(added.member.username, 'alice');
  const changed = await putProjectMember(db, { projectId: p1.id, userId: alice.id, role: 'reviewer', actorUserId: adminActor.userId });
  assert.equal(changed.created, false);
  assert.equal(changed.member.role, 'reviewer');
  const members = await listProjectMembers(db, p1.id);
  assert.equal(members.length, 2);
  const events = await listProjectEvents(db, { projectId: p1.id });
  assert.deepEqual(events.events.map((e) => e.type), ['project.created', 'member.added', 'member.role_changed']);

  // Role permissions: reviewer reads and previews proxies only; editor writes but cannot manage budget/admin.
  assert.equal(roleAllows('owner', 'member_manage'), true);
  assert.equal(roleAllows('owner', 'budget_manage'), true);
  assert.equal(roleAllows('owner', 'job_reconcile'), true);
  assert.equal(roleAllows('editor', 'content_write'), true);
  assert.equal(roleAllows('editor', 'budget_confirm'), true);
  assert.equal(roleAllows('editor', 'budget_manage'), false);
  assert.equal(roleAllows('editor', 'member_manage'), false);
  assert.equal(roleAllows('editor', 'job_reconcile'), false);
  assert.equal(roleAllows('reviewer', 'read'), true);
  assert.equal(roleAllows('reviewer', 'content_write'), false);
  assert.equal(roleAllows('reviewer', 'budget_confirm'), false);
  assert.equal(roleAllows('reviewer', 'file_download_original'), false);
  assert.equal(permissionsForRole('owner').includes('file_download_original'), true);

  // Role checks on a real project after membership changes take effect immediately.
  await putProjectMember(db, { projectId: p1.id, userId: bob.id, role: 'editor', actorUserId: adminActor.userId });
  assert.equal(await requireProjectPermission(db, bobActor2, p1.id, 'content_write'), 'editor');
  await assert.rejects(() => requireProjectPermission(db, bobActor2, p1.id, 'budget_manage'), isDomain('FORBIDDEN'));
  await putProjectMember(db, { projectId: p1.id, userId: bob.id, role: 'reviewer', actorUserId: adminActor.userId });
  await assert.rejects(() => requireProjectPermission(db, bobActor2, p1.id, 'content_write'), isDomain('FORBIDDEN'));
  assert.equal(await requireProjectPermission(db, bobActor2, p1.id, 'read'), 'reviewer');
  // Removing bob revokes access at once.
  await removeProjectMember(db, { projectId: p1.id, userId: bob.id, actorUserId: adminActor.userId });
  await assert.rejects(() => requireProjectPermission(db, bobActor2, p1.id, 'read'), isDomain('FORBIDDEN'));

  // Last owner can neither be demoted nor removed; a project always keeps an owner.
  await assert.rejects(() => putProjectMember(db, { projectId: p1.id, userId: adminActor.userId, role: 'editor' }), isDomain('CONFLICT'));
  await assert.rejects(() => removeProjectMember(db, { projectId: p1.id, userId: adminActor.userId }), isDomain('CONFLICT'));
  await putProjectMember(db, { projectId: p1.id, userId: alice.id, role: 'owner' });
  await removeProjectMember(db, { projectId: p1.id, userId: alice.id });
  await assert.rejects(() => putProjectMember(db, { projectId: p1.id, userId: 'ghost-user', role: 'editor' }), isDomain('NOT_FOUND'));
  await assert.rejects(() => removeProjectMember(db, { projectId: p1.id, userId: 'ghost-user' }), isDomain('NOT_FOUND'));

  // Project files: bytes + checksum round-trip; files are scoped to their project.
  const bytes = new Uint8Array([1, 2, 3, 4, 250, 251]);
  const original = await createProjectFile(db, adminActor, {
    projectId: p1.id, name: 'original.mov', mediaKind: 'original', contentType: 'video/quicktime', content: bytes,
  });
  const proxy = await createProjectFile(db, adminActor, {
    projectId: p1.id, name: 'proxy.mp4', mediaKind: 'proxy', contentType: 'video/mp4', content: new Uint8Array([9, 8, 7]),
  });
  assert.equal(original.byteSize, 6);
  assert.match(original.checksum, /^[0-9a-f]{64}$/);
  const loaded = await getProjectFileContent(db, p1.id, original.id);
  assert.deepEqual(Array.from(loaded.content), [1, 2, 3, 4, 250, 251]);
  assert.equal(loaded.checksum, original.checksum);
  assert.deepEqual((await listProjectFiles(db, p1.id)).map((f) => f.mediaKind).sort(), ['original', 'proxy']);
  await assert.rejects(() => getProjectFileContent(db, p2.id, original.id), isDomain('NOT_FOUND'), label + ': cross-project file lookup');
  await assert.rejects(() => listProjectFiles(db, 'no-such-project'), isDomain('NOT_FOUND'));
  assert.ok((await listProjectEvents(db, { projectId: p1.id })).events.some((e) => e.type === 'file.created' && e.payload.fileId === original.id));

  // Event stream is cursor-paginated and strictly per project.
  const p2Events = await listProjectEvents(db, { projectId: p2.id });
  assert.ok(p2Events.events.every((e) => e.projectId === p2.id));
  const p1Events = await listProjectEvents(db, { projectId: p1.id });
  const seen = [];
  let cursor = undefined;
  for (;;) {
    const page = await listProjectEvents(db, { projectId: p1.id, limit: 2, ...(cursor === undefined ? {} : { after: cursor }) });
    seen.push(...page.events.map((e) => e.id));
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, p1Events.events.map((e) => e.id));
  await assert.rejects(() => listProjectEvents(db, { projectId: p1.id, after: 'abc' }), isDomain('VALIDATION_FAILED'));

  // Validation guards.
  await assert.rejects(() => createProject(db, adminActor, { name: '   ' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createProject(db, adminActor, { name: 'x', template: 'nope' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createProject(db, adminActor, { name: 'x', budgetLimit: -1 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => putProjectMember(db, { projectId: p1.id, userId: carol.id, role: 'superuser' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createProjectFile(db, adminActor, { projectId: p1.id, name: 'bad.bin', mediaKind: 'draft', contentType: 'x', content: new Uint8Array([1]) }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => createProjectFile(db, adminActor, { projectId: p1.id, name: 'big.bin', mediaKind: 'original', contentType: 'x', content: new Uint8Array(4 * 1024 * 1024 + 1) }), isDomain('VALIDATION_FAILED'));
  assert.equal((await getUser(db, carol.id)).displayName, '审片人');

  // revokeUserSessions excludes the caller's own session when asked.
  const carolLogin2 = await login(db, { username: 'carol', password: 'carol-pass-1234' });
  const revokedCarol = await revokeUserSessions(db, { userId: carol.id, exceptSessionId: carolLogin2.session.id });
  assert.equal(revokedCarol, 1);
  assert.ok(await authenticateToken(db, carolLogin2.token));
  assert.equal(await authenticateToken(db, carolAuth.token), null);
}

test('sqlite: P1-02 identity, roles, events and files contract', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runIdentityContract(db, 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;

test('postgres: P1-02 identity, roles, events and files contract', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_identity_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runIdentityContract(db, 'postgres');
  } finally {
    await db.close().catch(() => undefined);
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});

test('sqlite: concurrent bootstrap races resolve to exactly one administrator and one conflict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acme-bootstrap-'));
  try {
    const db = createSqliteDatabase(join(dir, 'race.sqlite'));
    try {
      await db.migrate();
      const results = await Promise.allSettled([
        bootstrapAdmin(db, { username: 'first', password: 'first-pass-1234' }),
        bootstrapAdmin(db, { username: 'second', password: 'second-pass-1234' }),
        bootstrapAdmin(db, { username: 'third', password: 'third-pass-1234' }),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r) => r.status === 'rejected');
      assert.equal(ok.length, 1);
      assert.equal(failed.length, 2);
      for (const f of failed) {
        assert.equal(f.reason.code, 'CONFLICT');
      }
      assert.equal((await listUsers(db)).length, 1);
    } finally {
      await db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
