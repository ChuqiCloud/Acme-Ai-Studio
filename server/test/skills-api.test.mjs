import test from 'node:test';
import assert from 'node:assert/strict';
import { bearer, createUserViaApi, loginViaApi, setupAuthedApp } from './helpers.mjs';

const TEAM_PKG = {
  packageId: 'team.acme.consistency', version: '1.0.0', title: '商品一致性', kind: 'workflow', scope: 'shot',
  tools: ['image.reference'], requires: ['identity', 'styleGuide'], provides: ['productSheet'],
  permissions: ['project.read', 'assets.read'], steps: [{ id: 'front', tool: 'image.reference', maxImages: 1 }],
  instructions: '# 商品一致性\n保持 logo 与标准色。', source: 'team-upload', license: 'internal',
};

async function importRelease(inject, overrides = {}) {
  const res = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: { ...TEAM_PKG, ...overrides } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function publish(inject, releaseId, note = 'publish') {
  const res = await inject({ method: 'POST', url: '/v1/admin/skills/' + releaseId + '/status', payload: { status: 'published', note } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

test('skills API: admin registry, manifest validation, lifecycle, grants, pins and rollback', async () => {
  const ctx = await setupAuthedApp();
  const { app, inject, cleanup } = ctx;
  try {
    await createUserViaApi(inject, 'skowner', { displayName: '项目所有者' });
    await createUserViaApi(inject, 'skeditor', { displayName: '编辑' });
    await createUserViaApi(inject, 'skout', { displayName: '外部' });
    const owner = await loginViaApi(app, 'skowner');
    const editor = await loginViaApi(app, 'skeditor');
    const outsider = await loginViaApi(app, 'skout');
    const ownerH = bearer(owner.token);
    const editorH = bearer(editor.token);
    const outH = bearer(outsider.token);

    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownerH, payload: { name: '技能项目' } })).json();
    const pid = project.id;
    const other = (await app.inject({ method: 'POST', url: '/v1/projects', headers: ownerH, payload: { name: '另一项目' } })).json();
    await app.inject({ method: 'PUT', url: '/v1/projects/' + pid + '/members/' + editor.user.id, headers: ownerH, payload: { role: 'editor' } });

    // Admin-only endpoints: members get 403, anonymous get 401.
    for (const req of [
      { method: 'GET', url: '/v1/admin/skills' },
      { method: 'POST', url: '/v1/admin/skills/import', payload: TEAM_PKG },
      { method: 'GET', url: '/v1/admin/skill-grants' },
      { method: 'GET', url: '/v1/admin/skill-pins?projectId=' + pid },
    ]) {
      assert.equal((await app.inject({ ...req, headers: ownerH })).statusCode, 403, req.method + ' ' + req.url);
      assert.equal((await app.inject(req)).statusCode, 401, 'anonymous ' + req.method + ' ' + req.url);
    }

    // Seeded built-in releases are listed by the admin API.
    const builtins = (await inject({ method: 'GET', url: '/v1/admin/skills?origin=builtin' })).json().releases;
    assert.equal(builtins.length, 6);
    assert.ok(builtins.every((r) => r.status === 'published' && r.origin === 'builtin'));
    assert.ok(builtins.some((r) => r.packageId === 'builtin.motion' && r.tools[0] === 'video.firstFrame'));
    const motion = builtins.find((r) => r.packageId === 'builtin.motion');
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/skills/' + motion.id })).json().id, motion.id);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/skills/no-such' })).statusCode, 404);

    // Invalid imports.
    const badTool = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: { ...TEAM_PKG, tools: ['shell.exec'] } });
    assert.equal(badTool.statusCode, 400);
    assert.equal(badTool.json().error.details.code, 'SKILL_MANIFEST_INVALID');
    const reserved = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: { ...TEAM_PKG, packageId: 'builtin.evil' } });
    assert.equal(reserved.statusCode, 400);
    const badSource = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: { ...TEAM_PKG, source: 'https://evil.example.com/pkg' } });
    assert.equal(badSource.statusCode, 400);
    const badHash = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: { ...TEAM_PKG, contentHash: '0'.repeat(64) } });
    assert.equal(badHash.statusCode, 400);
    assert.equal(badHash.json().error.details.code, 'SKILL_CHECKSUM_MISMATCH');
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: [] })).statusCode, 400);

    // Import, duplicate conflict, lifecycle.
    const draft = await importRelease(inject);
    assert.equal(draft.status, 'draft');
    assert.equal(draft.origin, 'team');
    assert.equal(draft.contentHash.length, 64);
    const dup = await inject({ method: 'POST', url: '/v1/admin/skills/import', payload: TEAM_PKG });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.details.code, 'SKILL_VERSION_CONFLICT');
    const sandbox = await inject({ method: 'POST', url: '/v1/admin/skills/' + draft.id + '/status', payload: { status: 'sandbox', note: '沙盒' } });
    assert.equal(sandbox.statusCode, 200);
    assert.equal(sandbox.json().status, 'sandbox');
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skills/' + draft.id + '/status', payload: { status: 'moon' } })).statusCode, 400);
    const published = await publish(inject, draft.id);
    assert.equal(published.status, 'published');
    assert.ok(published.publishedAt);
    const badTransition = await inject({ method: 'POST', url: '/v1/admin/skills/' + draft.id + '/status', payload: { status: 'draft' } });
    assert.equal(badTransition.statusCode, 409);
    assert.equal(badTransition.json().error.details.code, 'SKILL_STATUS_TRANSITION');

    // Project member view: built-ins visible to owner/editor; outsider 403; unknown 404; anonymous 401.
    const skillsOwner = await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills', headers: ownerH });
    assert.equal(skillsOwner.statusCode, 200, skillsOwner.body);
    assert.equal(skillsOwner.json().skills.length, 6);
    assert.ok(skillsOwner.json().skills.every((s) => s.origin === 'builtin' && s.effective.status === 'published'));
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills', headers: editorH })).json().skills.length, 6);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills', headers: outH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/no-such/skills', headers: ownerH })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/builtin.motion', headers: ownerH })).json().version, '1.0.0');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/builtin.motion', headers: outH })).statusCode, 403);
    // Team package is not visible before it is granted.
    assert.equal(skillsOwner.json().skills.some((s) => s.packageId === TEAM_PKG.packageId), false);
    const notGranted = await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId, headers: ownerH });
    assert.equal(notGranted.statusCode, 403);
    assert.equal(notGranted.json().error.details.code, 'SKILL_NOT_GRANTED');

    // Grant to project A only.
    const grant = await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: pid, releaseId: draft.id, note: '授权' } });
    assert.equal(grant.statusCode, 201, grant.body);
    assert.equal(grant.json().changed, true);
    assert.equal(grant.json().grant.status, 'active');
    const grantAgain = await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: pid, releaseId: draft.id } });
    assert.equal(grantAgain.statusCode, 200);
    assert.equal(grantAgain.json().changed, false);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: 'no-such', releaseId: draft.id } })).statusCode, 404);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: pid, releaseId: 'no-such' } })).statusCode, 404);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/skill-grants?projectId=' + pid })).json().grants.length, 1);

    const afterGrant = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills', headers: ownerH })).json();
    const team = afterGrant.skills.find((s) => s.packageId === TEAM_PKG.packageId);
    assert.ok(team);
    assert.equal(team.effective.version, '1.0.0');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + other.id + '/skills', headers: ownerH })).json().skills.some((s) => s.packageId === TEAM_PKG.packageId), false);

    // Publish a newer version, grant it, then roll back to 1.0.0 by pinning.
    const v11 = await importRelease(inject, { version: '1.1.0', title: '商品一致性 1.1', instructions: '# v1.1' });
    await publish(inject, v11.id);
    // v1.1 is not granted yet: pinning is 403 and the project still resolves 1.0.0.
    const pinNotGranted = await inject({ method: 'POST', url: '/v1/admin/skill-pins', payload: { projectId: pid, releaseId: v11.id } });
    assert.equal(pinNotGranted.statusCode, 403);
    assert.equal(pinNotGranted.json().error.details.code, 'SKILL_NOT_GRANTED');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId, headers: ownerH })).json().version, '1.0.0');
    await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: pid, releaseId: v11.id } });
    // Newest granted release becomes effective.
    const newest = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId, headers: ownerH })).json();
    assert.equal(newest.version, '1.1.0');
    // Pin 1.0.0 = rollback.
    const pin = await inject({ method: 'POST', url: '/v1/admin/skill-pins', payload: { projectId: pid, releaseId: draft.id, note: '回退到 1.0.0' } });
    assert.equal(pin.statusCode, 201, pin.body);
    assert.equal(pin.json().pin.releaseId, draft.id);
    const pinnedView = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId, headers: ownerH })).json();
    assert.equal(pinnedView.version, '1.0.0');
    assert.equal(pinnedView.id, draft.id);
    const memberView = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills', headers: ownerH })).json();
    const pinnedSkill = memberView.skills.find((s) => s.packageId === TEAM_PKG.packageId);
    assert.equal(pinnedSkill.pinnedReleaseId, draft.id);
    assert.equal(pinnedSkill.effective.version, '1.0.0');
    assert.deepEqual(pinnedSkill.versions.map((v) => [v.version, v.pinned, v.granted]), [['1.0.0', true, true], ['1.1.0', false, true]]);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skill-pins', payload: { projectId: pid, releaseId: draft.id } })).statusCode, 200);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/skill-pins?projectId=' + pid })).json().pins.length, 1);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/skill-pins' })).statusCode, 400);
    // A specific version can be resolved explicitly if granted.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId + '?version=1.1.0', headers: ownerH })).json().version, '1.1.0');
    const badVersion = await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId + '?version=9.9.9', headers: ownerH });
    assert.equal(badVersion.statusCode, 403);
    assert.equal(badVersion.json().error.details.code, 'SKILL_VERSION_UNAVAILABLE');

    // Disabling the pinned release falls back to the newest usable release; disabled releases cannot be pinned.
    await inject({ method: 'POST', url: '/v1/admin/skills/' + draft.id + '/status', payload: { status: 'disabled', note: '停用旧版' } });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId, headers: ownerH })).json().version, '1.1.0');
    const pinDisabled = await inject({ method: 'POST', url: '/v1/admin/skill-pins', payload: { projectId: pid, releaseId: draft.id } });
    assert.equal(pinDisabled.statusCode, 409);
    assert.equal(pinDisabled.json().error.details.code, 'SKILL_NOT_PUBLISHED');

    // Unpin falls back to newest granted; revoking a release hides it from the project.
    const unpin = await inject({ method: 'DELETE', url: '/v1/admin/skill-pins/' + pid + '/' + encodeURIComponent(TEAM_PKG.packageId) });
    assert.equal(unpin.statusCode, 200);
    assert.equal(unpin.json().changed, true);
    assert.equal((await inject({ method: 'DELETE', url: '/v1/admin/skill-pins/' + pid + '/' + encodeURIComponent(TEAM_PKG.packageId) })).json().changed, false);
    const revoke = await inject({ method: 'POST', url: '/v1/admin/skill-grants/revoke', payload: { projectId: pid, releaseId: v11.id, note: '撤销 1.1' } });
    assert.equal(revoke.statusCode, 200);
    assert.equal(revoke.json().grant.status, 'revoked');
    // 1.0.0 remains granted but disabled, so the package is not usable at all.
    const afterRevoke = await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills/' + TEAM_PKG.packageId, headers: ownerH });
    assert.equal(afterRevoke.statusCode, 403);
    assert.equal(afterRevoke.json().error.details.code, 'SKILL_NOT_GRANTED');
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skill-grants/revoke', payload: { projectId: pid, releaseId: 'no-such' } })).statusCode, 404);

    // Audit endpoint records the lifecycle without exposing secrets.
    const audit = (await inject({ method: 'GET', url: '/v1/admin/skills/' + draft.id + '/audit' })).json().audit;
    const actions = audit.map((a) => a.action);
    assert.ok(actions.includes('imported'));
    assert.ok(actions.includes('status_changed'));
    assert.ok(actions.includes('granted'));
    assert.ok(actions.includes('pinned'));
    assert.ok(actions.includes('unpinned'));
    // v1.1.0 was granted and then revoked.
    const v11Audit = (await inject({ method: 'GET', url: '/v1/admin/skills/' + v11.id + '/audit' })).json().audit.map((a) => a.action);
    assert.ok(v11Audit.includes('granted'));
    assert.ok(v11Audit.includes('revoked'));
    const events = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/events?limit=200', headers: ownerH })).json().events;
    assert.ok(events.some((e) => e.type === 'skill.granted' && e.payload.releaseId === draft.id));
    assert.ok(events.some((e) => e.type === 'skill.revoked' && e.payload.releaseId === v11.id));
    assert.ok(events.some((e) => e.type === 'skill.pinned' && e.payload.releaseId === draft.id));

    // Built-in packages and team packages coexist (same short name under different namespaces).
    const teamMotion = await importRelease(inject, { packageId: 'team.acme.motion', version: '1.0.0', title: '团队试拍' });
    await publish(inject, teamMotion.id);
    await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId: pid, releaseId: teamMotion.id } });
    const coexist = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/skills', headers: ownerH })).json().skills;
    assert.ok(coexist.some((s) => s.packageId === 'builtin.motion'));
    assert.ok(coexist.some((s) => s.packageId === 'team.acme.motion'));
  } finally {
    await cleanup();
  }
});
