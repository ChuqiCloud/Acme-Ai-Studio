import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import { hashPassword } from '../dist/domain/identity.js';
import {
  allowedNextStatuses,
  getSkillRelease,
  grantSkillToProject,
  importSkillRelease,
  listProjectSkills,
  listSkillAudit,
  listSkillGrants,
  listSkillPins,
  listSkillReleases,
  pinSkillRelease,
  resolveEffectiveSkill,
  revokeSkillGrant,
  setSkillReleaseStatus,
  unpinSkillRelease,
  validateSkillManifest,
} from '../dist/domain/skills.js';
import { createProject } from '../dist/domain/projects.js';

async function makeActor(db, role, id, username) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [id, username, username, hashPassword('password-123'), role, 'active', now, now]);
  return { userId: id, username, displayName: username, instanceRole: role, sessionId: 's-' + id, csrfToken: 'csrf-token-123456', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

function isDomain(code, detailsCode) {
  return (error) => error instanceof DomainError && error.code === code && (detailsCode === undefined || (error.details && error.details.code === detailsCode));
}

function hashOf(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function runSkillContract(db, label, dialect) {
  const admin = await makeActor(db, 'admin', 'u-admin', 'skadmin');
  const owner = await makeActor(db, 'member', 'u-owner', 'skowner');
  const editor = await makeActor(db, 'member', 'u-editor', 'skeditor');
  const outsider = await makeActor(db, 'member', 'u-out', 'skout');
  const pA = await createProject(db, owner, { name: '技能项目A-' + label });
  const pB = await createProject(db, owner, { name: '技能项目B-' + label });
  await db.query("INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, 'editor', ?, ?)", [pA.id, editor.userId, new Date().toISOString(), new Date().toISOString()]);

  // ---- built-in packages are seeded, published and visible to any project member ----
  const builtins = await listSkillReleases(db, { origin: 'builtin' });
  assert.deepEqual(builtins.map((r) => r.packageId).sort(), [
    'builtin.board', 'builtin.breakdown', 'builtin.character', 'builtin.motion', 'builtin.scene', 'builtin.style',
  ]);
  assert.equal(builtins.every((r) => r.status === 'published' && r.origin === 'builtin'), true);
  assert.equal(builtins.every((r) => r.contentHash.length === 64 && r.checksum.length === 64), true);
  assert.equal(builtins.find((r) => r.packageId === 'builtin.motion').tools[0], 'video.firstFrame');
  assert.equal(builtins.every((r) => r.instructions.length > 0 && typeof r.manifest.tool === 'string' && r.manifest.tool === r.tools[0]), true);

  const visibleA = await listProjectSkills(db, owner, pA.id);
  assert.equal(visibleA.skills.length, 6);
  assert.equal(visibleA.skills.every((s) => s.origin === 'builtin' && s.effective.status === 'published' && s.versions.length === 1), true);
  // Project members (editor) and even reviewers may read; outsiders and anonymous-like non-members cannot.
  const visibleEditor = await listProjectSkills(db, editor, pA.id);
  assert.equal(visibleEditor.skills.length, 6);
  await assert.rejects(() => listProjectSkills(db, outsider, pA.id), isDomain('FORBIDDEN'));
  await assert.rejects(() => listProjectSkills(db, owner, 'no-such-project'), isDomain('NOT_FOUND'));
  // A built-in package resolves to its effective published release.
  const effMotion = await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'builtin.motion' });
  assert.equal(effMotion.packageId, 'builtin.motion');
  assert.equal(effMotion.version, '1.0.0');
  assert.equal(effMotion.status, 'published');
  await assert.rejects(() => resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'builtin.unknown' }), isDomain('NOT_FOUND'));

  // ---- manifest validation ----
  const goodInput = {
    packageId: 'team.acme.consistency', version: '1.0.0', title: '商品一致性', kind: 'workflow', scope: 'shot',
    tools: ['image.reference'], requires: ['identity', 'styleGuide'], provides: ['productSheet'],
    permissions: ['project.read', 'assets.read'], steps: [{ id: 'front', tool: 'image.reference', maxImages: 1 }],
    instructions: '# 商品一致性\n保持 logo 与标准色。', source: 'team-upload', license: 'internal',
  };
  // Admin-only import.
  await assert.rejects(() => importSkillRelease(db, owner, goodInput), isDomain('FORBIDDEN'));
  // Invalid package id: unnamespaced, reserved builtin namespace, traversal.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, packageId: 'consistency' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, packageId: 'builtin.evil' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, packageId: 'team.acme..evil' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  // Invalid version / title / kind / scope.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, version: 'v1' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, title: '   ' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, kind: 'script' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, scope: 'global' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  // Illegal tools and permissions.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, tools: ['shell.exec'] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, tools: [] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, steps: [{ id: 'x', tool: 'shell.exec' }] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, permissions: ['admin.write'] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, provides: [] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  // No source / external references / scripts.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, source: 'https://evil.example.com/pkg' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, manifest: { homepage: 'https://evil.example.com' } }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, manifest: { script: 'javascript:alert(1)' } }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, manifest: { file: 'file:///etc/passwd' } }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  // Duplicate step ids and undeclared step tools.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, steps: [{ id: 'a', tool: 'image.reference' }, { id: 'a', tool: 'image.reference' }] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, steps: [{ id: 'a', tool: 'video.generate' }] }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  // Oversized and control characters.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, instructions: 'x'.repeat(200_001) }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, instructions: 'bad\u0000null' }), isDomain('VALIDATION_FAILED', 'SKILL_MANIFEST_INVALID'));
  // contentHash mismatch is rejected and is checked against the supplied content.
  await assert.rejects(async () => validateSkillManifest({ ...goodInput, contentHash: '0'.repeat(64) }), isDomain('VALIDATION_FAILED', 'SKILL_CHECKSUM_MISMATCH'));
  // Compute the real content hash the same way the domain does (instructions + manifest JSON).
  const normalized = validateSkillManifest(goodInput);
  const exact = await importSkillRelease(db, admin, { ...goodInput, contentHash: normalized.contentHash });
  assert.equal(exact.packageId, 'team.acme.consistency');
  assert.equal(exact.version, '1.0.0');
  assert.equal(exact.status, 'draft');
  assert.equal(exact.origin, 'team');
  assert.equal(exact.contentHash, normalized.contentHash);
  assert.equal(exact.signedBy, admin.userId);
  await assert.rejects(() => importSkillRelease(db, admin, goodInput), isDomain('CONFLICT', 'SKILL_VERSION_CONFLICT'));

  // ---- lifecycle and immutability ----
  assert.deepEqual(allowedNextStatuses('draft'), ['sandbox', 'published', 'retired']);
  assert.equal((await setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'draft' })).status, 'draft');
  await assert.rejects(() => setSkillReleaseStatus(db, owner, { releaseId: exact.id, status: 'published' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'moon' }), isDomain('VALIDATION_FAILED'));
  const sandboxed = await setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'sandbox', note: '沙盒验证' });
  assert.equal(sandboxed.status, 'sandbox');
  assert.equal(sandboxed.publishedAt, null);
  const published = await setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'published', note: '发布给团队' });
  assert.equal(published.status, 'published');
  assert.ok(published.publishedAt);
  // Published -> draft is not allowed; published -> disabled -> published works.
  await assert.rejects(() => setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'draft' }), isDomain('CONFLICT', 'SKILL_STATUS_TRANSITION'));
  const disabled = await setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'disabled', note: '暂停使用' });
  assert.equal(disabled.status, 'disabled');
  assert.ok(disabled.publishedAt);
  const republished = await setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'published' });
  assert.equal(republished.status, 'published');
  const retired = await setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'retired' });
  assert.equal(retired.status, 'retired');
  await assert.rejects(() => setSkillReleaseStatus(db, admin, { releaseId: exact.id, status: 'published' }), isDomain('CONFLICT', 'SKILL_STATUS_TRANSITION'));
  // Release content is immutable at the schema level (status may change, content may not).
  await assert.rejects(() => db.query('UPDATE skill_release SET title = ? WHERE id = ?', ['篡改标题', exact.id]), /immutable/i);
  await assert.rejects(() => db.query('UPDATE skill_release SET instructions = ? WHERE id = ?', ['篡改说明', exact.id]), /immutable/i);
  await assert.rejects(() => db.query('UPDATE skill_release SET content_hash = ? WHERE id = ?', ['a'.repeat(64), exact.id]), /immutable/i);
  await assert.rejects(() => db.query('UPDATE skill_release SET package_id = ? WHERE id = ?', ['team.acme.other', exact.id]), /immutable/i);
  // A retired release cannot be granted or resolved; a fresh published version can.
  await assert.rejects(() => grantSkillToProject(db, admin, { projectId: pA.id, releaseId: exact.id }), isDomain('CONFLICT', 'SKILL_NOT_PUBLISHED'));
  const v2Input = { ...goodInput, version: '2.0.0', title: '商品一致性 v2', instructions: '# 商品一致性 v2\n保持 logo。' };
  const v2Draft = await importSkillRelease(db, admin, v2Input);
  const v2 = await setSkillReleaseStatus(db, admin, { releaseId: v2Draft.id, status: 'published', note: 'v2' });
  assert.equal(v2.version, '2.0.0');

  // ---- grants ----
  await assert.rejects(() => grantSkillToProject(db, owner, { projectId: pA.id, releaseId: v2.id }), isDomain('FORBIDDEN'));
  await assert.rejects(() => grantSkillToProject(db, admin, { projectId: 'no-such-project', releaseId: v2.id }), isDomain('NOT_FOUND'));
  await assert.rejects(() => grantSkillToProject(db, admin, { projectId: pA.id, releaseId: 'no-such-release' }), isDomain('NOT_FOUND'));
  // Before grant the team package is invisible and unresolvable for project A.
  const beforeGrant = await listProjectSkills(db, owner, pA.id);
  assert.equal(beforeGrant.skills.some((s) => s.packageId === 'team.acme.consistency'), false);
  await assert.rejects(() => resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' }), isDomain('FORBIDDEN', 'SKILL_NOT_GRANTED'));
  const g1 = await grantSkillToProject(db, admin, { projectId: pA.id, releaseId: v2Draft.id === v2.id ? v2.id : v2.id, note: '授权 A' });
  // v2Draft was imported as draft then published; only the published release can be granted.
  assert.equal(g1.changed, true);
  assert.equal(g1.grant.status, 'active');
  const g1again = await grantSkillToProject(db, admin, { projectId: pA.id, releaseId: v2.id });
  assert.equal(g1again.changed, false);
  // Project A now sees the team package; project B does not.
  const afterGrant = await listProjectSkills(db, owner, pA.id);
  const teamSkill = afterGrant.skills.find((s) => s.packageId === 'team.acme.consistency');
  assert.ok(teamSkill);
  assert.equal(teamSkill.origin, 'team');
  assert.equal(teamSkill.effective.version, '2.0.0');
  assert.equal((await listProjectSkills(db, owner, pB.id)).skills.some((s) => s.packageId === 'team.acme.consistency'), false);
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '2.0.0');

  // ---- rollback: publish v1.1.0, grant both, pin the older granted release ----
  const v11Draft = await importSkillRelease(db, admin, { ...goodInput, version: '1.1.0', title: '商品一致性 1.1', instructions: '# 商品一致性 1.1' });
  const v11 = await setSkillReleaseStatus(db, admin, { releaseId: v11Draft.id, status: 'published' });
  // Pinning a release not granted to the project is rejected.
  await assert.rejects(() => pinSkillRelease(db, admin, { projectId: pA.id, releaseId: v11.id }), isDomain('FORBIDDEN', 'SKILL_NOT_GRANTED'));
  await assert.rejects(() => pinSkillRelease(db, owner, { projectId: pA.id, releaseId: v11.id }), isDomain('FORBIDDEN'));
  await grantSkillToProject(db, admin, { projectId: pA.id, releaseId: v11.id, note: '授权 1.1' });
  // Without a pin, the newest granted release (1.1.0) is effective.
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '1.1.0');
  // Rolling back to v2.0.0 pins it; the effective release is the pinned one.
  const pin = await pinSkillRelease(db, admin, { projectId: pA.id, releaseId: v2.id, note: '回退到 2.0.0' });
  assert.equal(pin.changed, true);
  assert.equal(pin.pin.releaseId, v2.id);
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '2.0.0');
  const pinnedList = await listProjectSkills(db, owner, pA.id);
  const pinnedSkill = pinnedList.skills.find((s) => s.packageId === 'team.acme.consistency');
  assert.equal(pinnedSkill.pinnedReleaseId, v2.id);
  assert.equal(pinnedSkill.effective.version, '2.0.0');
  assert.equal(pinnedSkill.versions.find((v) => v.id === v2.id).pinned, true);
  assert.equal(pinnedSkill.versions.find((v) => v.id === v11.id).pinned, false);
  // Repeat pin is a no-op; pinning back to 1.1.0 records rolled_back and changes effective.
  assert.equal((await pinSkillRelease(db, admin, { projectId: pA.id, releaseId: v2.id })).changed, false);
  const forward = await pinSkillRelease(db, admin, { projectId: pA.id, releaseId: v11.id, note: '切回 1.1' });
  assert.equal(forward.pin.releaseId, v11.id);
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '1.1.0');
  // Requesting a specific granted version works; an ungranted or unknown version fails.
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency', version: '2.0.0' })).version, '2.0.0');
  await assert.rejects(() => resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency', version: '9.9.9' }), isDomain('FORBIDDEN', 'SKILL_VERSION_UNAVAILABLE'));
  // Admin pins list.
  assert.equal((await listSkillPins(db, pA.id)).length, 1);

  // ---- unsubscribe/unpin and revocation semantics ----
  const unpinned = await unpinSkillRelease(db, admin, { projectId: pA.id, packageId: 'team.acme.consistency' });
  assert.equal(unpinned.changed, true);
  assert.equal((await unpinSkillRelease(db, admin, { projectId: pA.id, packageId: 'team.acme.consistency' })).changed, false);
  // Pin v2.0.0 again, then disable v2.0.0: a disabled release is never effective, and cannot be pinned.
  await pinSkillRelease(db, admin, { projectId: pA.id, releaseId: v2.id });
  await setSkillReleaseStatus(db, admin, { releaseId: v2.id, status: 'disabled', note: '停用旧版' });
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '1.1.0');
  await assert.rejects(() => pinSkillRelease(db, admin, { projectId: pA.id, releaseId: v2.id }), isDomain('CONFLICT', 'SKILL_NOT_PUBLISHED'));
  // Revoking v1.1.0 clears the grant; the project no longer sees or resolves the package.
  const revoked = await revokeSkillGrant(db, admin, { projectId: pA.id, releaseId: v11.id, note: '撤销 1.1' });
  assert.equal(revoked.changed, true);
  assert.equal(revoked.grant.status, 'revoked');
  assert.equal((await revokeSkillGrant(db, admin, { projectId: pA.id, releaseId: v11.id })).changed, false);
  // v2.0.0 is still granted (disabled), so the package has no usable release and is invisible.
  const afterRevoke = await listProjectSkills(db, owner, pA.id);
  assert.equal(afterRevoke.skills.some((s) => s.packageId === 'team.acme.consistency'), false);
  await assert.rejects(() => resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' }), isDomain('FORBIDDEN', 'SKILL_NOT_GRANTED'));
  // Re-enable v2.0.0 and re-grant v1.1.0: pinned v2.0.0 becomes effective again; revoking it clears the pin.
  await setSkillReleaseStatus(db, admin, { releaseId: v2.id, status: 'published', note: '恢复 v2' });
  const regrant = await grantSkillToProject(db, admin, { projectId: pA.id, releaseId: v11.id, note: '重新授权' });
  assert.equal(regrant.changed, true);
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '2.0.0');
  await revokeSkillGrant(db, admin, { projectId: pA.id, releaseId: v2.id, note: '撤销 v2' });
  assert.equal((await listSkillPins(db, pA.id)).some((p) => p.releaseId === v2.id), false);
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'team.acme.consistency' })).version, '1.1.0');
  // Bypassing the domain to call the pin API with a wrong package is rejected by the release lookup.
  await assert.rejects(() => pinSkillRelease(db, admin, { projectId: pA.id, releaseId: 'no-such' }), isDomain('NOT_FOUND'));

  // ---- audit trail: append-only, complete ----
  const audit = await listSkillAudit(db, {});
  const actions = audit.map((a) => a.action);
  assert.ok(actions.includes('imported'));
  assert.ok(actions.includes('status_changed'));
  assert.ok(actions.includes('granted'));
  assert.ok(actions.includes('revoked'));
  assert.ok(actions.includes('pinned'));
  assert.ok(actions.includes('rolled_back'));
  assert.ok(actions.includes('unpinned'));
  const teamAudit = await listSkillAudit(db, { releaseId: v2.id });
  assert.ok(teamAudit.length >= 4);
  await assert.rejects(() => db.query('UPDATE skill_audit SET note = ? WHERE id = ?', ['x', audit[0].id]), /append-only/i);
  await assert.rejects(() => db.query('DELETE FROM skill_audit WHERE id = ?', [audit[0].id]), /append-only/i);
  if (dialect === 'sqlite') {
    await assert.rejects(() => db.query('INSERT OR REPLACE INTO skill_audit (id, action, detail, created_at) VALUES (?, ?, ?, ?)', [audit[0].id, 'imported', '{}', new Date().toISOString()]), /append-only/i);
  } else {
    await assert.rejects(() => db.query('INSERT INTO skill_audit (id, action, detail, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET action = EXCLUDED.action', [audit[0].id, 'imported', '{}', new Date().toISOString()]), /append-only/i);
    await assert.rejects(() => db.query('TRUNCATE skill_audit'), /append-only/i);
  }
  // Project events were appended for grant/revoke/pin.
  const events = await db.query("SELECT type FROM project_event WHERE project_id = ? ORDER BY id ASC", [pA.id]);
  const types = events.rows.map((r) => r.type);
  assert.ok(types.includes('skill.granted'));
  assert.ok(types.includes('skill.revoked'));
  assert.ok(types.includes('skill.pinned'));
  assert.ok(types.includes('skill.unpinned'));

  // ---- built-in packages can coexist with a team package of the same short name ----
  const clash = await importSkillRelease(db, admin, { ...goodInput, packageId: 'team.acme.motion', version: '1.0.0', title: '团队试拍' });
  await setSkillReleaseStatus(db, admin, { releaseId: clash.id, status: 'published' });
  await grantSkillToProject(db, admin, { projectId: pA.id, releaseId: clash.id });
  const coexist = await listProjectSkills(db, owner, pA.id);
  assert.ok(coexist.skills.some((s) => s.packageId === 'builtin.motion'));
  assert.ok(coexist.skills.some((s) => s.packageId === 'team.acme.motion'));
  // A built-in package can be disabled (hidden from effective resolution) and re-published.
  const builtinMotion = builtins.find((r) => r.packageId === 'builtin.motion');
  await setSkillReleaseStatus(db, admin, { releaseId: builtinMotion.id, status: 'disabled', note: '维护' });
  await assert.rejects(() => resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'builtin.motion' }), isDomain('FORBIDDEN', 'SKILL_NOT_GRANTED'));
  await setSkillReleaseStatus(db, admin, { releaseId: builtinMotion.id, status: 'published' });
  assert.equal((await resolveEffectiveSkill(db, { projectId: pA.id, packageId: 'builtin.motion' })).status, 'published');
}

test('sqlite: P1-09 skill registry contract (local default driver)', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runSkillContract(db, 'sqlite', 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P1-09 skill registry contract (online / CI driver)', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_skills_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runSkillContract(db, 'postgres', 'postgres');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
