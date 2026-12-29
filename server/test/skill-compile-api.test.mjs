import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-10 compiler contract, exercised through the published HTTP API against the real built-in
 * skill releases seeded by migration 0009. No mocks of the compiler itself: the assertions are
 * about the graph the product would actually quote.
 */

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi, bearer } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'owner', { password: 'owner-password-123' });
  const outsider = await createUserViaApi(inject, 'outsider', { password: 'outsider-password-123' });
  const ownerAuth = await loginViaApi(app, 'owner', 'owner-password-123');
  const outsiderAuth = await loginViaApi(app, 'outsider', 'outsider-password-123');

  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '暮色信号', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  const member = await inject({
    method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id,
    payload: { role: 'owner' },
  });
  assert.equal(member.statusCode, 201, member.body);
  return { ...ctx, projectId, ownerAuth, outsiderAuth, owner, outsider, adminAuth: ctx.admin };
}

function compile(app, projectId, token, payload) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-plans',
    headers: { authorization: 'Bearer ' + token },
    payload,
  });
}

test('P2-10 API: selection order, shared looks, empty shots and located dependencies', async () => {
  const { app, db, inject, projectId, ownerAuth, outsiderAuth } = await setup();
  try {
    const now = new Date().toISOString();
    await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
    await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar2', 'a1', projectId, 2, '雨衣', '', '{}', null, now]);
    await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
    await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);

    // s1 and s3 share one character look (orange coat); s5 wears a raincoat (a separate look);
    // s2 is an empty shot: it has a scene but nobody appears in it.
    for (const [id, no, scene, look, title] of [
      ['s1', 1, 'sc1', 'ar1', '崖边停步'],
      ['s2', 2, 'sc1', null, '灯塔空镜'],
      ['s3', 3, 'sc1', 'ar1', '吊桥跑动'],
      ['s5', 5, 'sc1', 'ar2', '换装雨衣'],
    ]) {
      await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', scene, no, title, '', 'wide', 'static', 125, 'planned', null, now, now]);
      if (look !== null) {
        await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + id, projectId, id, 'character', look, null, now]);
      }
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
    }

    const all = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

    const forward = await compile(app, projectId, ownerAuth.token, { packageIds: all });
    assert.equal(forward.statusCode, 200, forward.body);
    const back = await compile(app, projectId, ownerAuth.token, { packageIds: [...all].reverse() });
    assert.equal(back.statusCode, 200, back.body);
    const a = forward.json();
    const b = back.json();
    assert.equal(a.digest, b.digest, 'tick order must not change the compiled plan digest');
    assert.equal(a.confirmable, true, JSON.stringify(a.issues));
    assert.deepEqual(a.nodes.map((n) => n.nodeKey), b.nodes.map((n) => n.nodeKey));

    const byKey = new Map(a.nodes.map((n) => [n.nodeKey, n]));
    const characterNodes = a.nodes.filter((n) => n.skillId === 'character');
    assert.equal(characterNodes.length, 2, 'two looks -> two character sheets, never one per shot');
    const orange = characterNodes.find((n) => n.reuseKey.includes('ar1'));
    assert.ok(orange, 'the orange coat look exists');
    const sharedOrange = a.shared.find((s) => s.nodeKey === orange.nodeKey);
    assert.equal(sharedOrange.usedByShotCount, 2, 'both shots consume the same shared character sheet');
    assert.deepEqual(sharedOrange.shotIds, ['s1', 's3']);

    const sceneNode = a.nodes.find((n) => n.skillId === 'scene');
    assert.ok(sceneNode);
    assert.equal(a.shared.find((s) => s.nodeKey === sceneNode.nodeKey).usedByShotCount, 4);

    const costume = characterNodes.find((n) => n.reuseKey.includes('ar2'));
    assert.ok(costume, 'the raincoat look is its own node');
    assert.notEqual(costume.reuseKey, orange.reuseKey);
    assert.equal(a.shared.find((s) => s.nodeKey === costume.nodeKey).usedByShotCount, 1);

    const emptyBoard = a.nodes.find((n) => n.skillId === 'board' && n.shotId === 's2');
    assert.ok(emptyBoard);
    const emptyEdges = a.edges.filter((e) => e.to === emptyBoard.nodeKey);
    assert.equal(emptyEdges.some((e) => e.slot === 'characterSheet'), false, 'an empty shot must not consume a character sheet');
    assert.equal(characterNodes.some((n) => n.shotId === 's2'), false);
    const actorBoard = a.nodes.find((n) => n.skillId === 'board' && n.shotId === 's1');
    assert.ok(a.edges.some((e) => e.to === actorBoard.nodeKey && e.slot === 'characterSheet'));

    for (const node of a.nodes) {
      for (const dep of node.dependsOn) {
        assert.ok((byKey.get(dep)?.ordinal ?? Infinity) < node.ordinal, node.nodeKey + ' must follow ' + dep);
      }
    }

    // Dropping a prerequisite locates the missing input instead of silently pricing less.
    const broken = await compile(app, projectId, ownerAuth.token, { packageIds: ['builtin.style', 'builtin.motion'] });
    assert.equal(broken.statusCode, 200, broken.body);
    const brokenPlan = broken.json();
    assert.equal(brokenPlan.confirmable, false, 'a plan with missing inputs is not confirmable');
    const motionIssue = brokenPlan.issues.find((i) => i.code === 'INPUT_MISSING' && i.slot === 'boardFrame');
    assert.ok(motionIssue, JSON.stringify(brokenPlan.issues));
    assert.match(motionIssue.nodeKey, /^motion:/);
    assert.deepEqual(motionIssue.remedies, ['select_existing_asset', 'add_prerequisite_skill', 'skip_dependent']);

    // An explicit existing asset satisfies a slot without a new node.
    const reuse = await compile(app, projectId, ownerAuth.token, {
      packageIds: ['builtin.board', 'builtin.motion'],
      externalInputs: { shotNotes: 'notes-1', styleGuide: 'style-1', characterSheet: 'ar1', sceneRefs: 'sr1', boardFrame: 'board-art-1' },
      shotIds: ['s1'],
    });
    assert.equal(reuse.statusCode, 200, reuse.body);
    const reusePlan = reuse.json();
    assert.equal(reusePlan.confirmable, true, JSON.stringify(reusePlan.issues));
    assert.deepEqual(reusePlan.nodes.map((n) => n.skillId).sort(), ['board', 'motion']);
    const motionNode = reusePlan.nodes.find((n) => n.skillId === 'motion');
    assert.ok(reusePlan.edges.some((e) => e.to === motionNode.nodeKey && e.source === 'asset' && e.from === 'asset:boardFrame:board-art-1'));
    assert.equal(motionNode.reusedAsset, true, 'a reused first frame is marked so it is not charged again');

    const nowhere = await compile(app, projectId, ownerAuth.token, { packageIds: ['builtin.board'], shotIds: ['does-not-exist'] });
    assert.equal(nowhere.statusCode, 400, nowhere.body);
    assert.equal(nowhere.json().error.details.code, 'INPUT_MISSING');

    // An explicitly empty range authorizes no shot: it is refused as SHOT_RANGE_EMPTY and never
    // widened to the whole project.
    const emptyRange = await compile(app, projectId, ownerAuth.token, { packageIds: ['builtin.board'], shotIds: [] });
    assert.equal(emptyRange.statusCode, 400, emptyRange.body);
    assert.equal(emptyRange.json().error.details.code, 'SHOT_RANGE_EMPTY');
    assert.equal(emptyRange.json().error.details.shotCount, 0);

    // A package that does not exist is NOT_FOUND; a real one the project was never granted is
    // SKILL_NOT_GRANTED. Neither may be compiled from an unverified release.
    const unknown = await compile(app, projectId, ownerAuth.token, { packageIds: ['team.nobody.secret'] });
    assert.equal(unknown.statusCode, 404, unknown.body);
    assert.equal(unknown.json().error.details.packageId, 'team.nobody.secret');

    const outsider = await compile(app, projectId, outsiderAuth.token, { packageIds: all });
    assert.equal(outsider.statusCode, 403, outsider.body);

    const listed = await inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skills' });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.ok(listed.json().skills.some((s) => s.packageId === 'builtin.board'));
  } finally {
    await app.close();
    await db.close();
  }
});

test('P2-10 API: two skills writing one output slot and a declared cycle are both located', async () => {
  const { app, db, inject, projectId, ownerAuth, adminAuth } = await setup();
  try {
    const now = new Date().toISOString();
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', ['s1', projectId, null, null, 1, '第一镜', '', 'wide', 'static', 125, 'planned', null, now, now]);

    const asAdmin = async (url, payload) => app.inject({ method: 'POST', url, headers: { authorization: 'Bearer ' + adminAuth.token }, payload });
    async function publish(body) {
      const res = await asAdmin('/v1/admin/skills/import', body);
      assert.equal(res.statusCode, 201, res.body);
      const release = res.json();
      const published = await asAdmin('/v1/admin/skills/' + release.id + '/status', { status: 'published' });
      assert.equal(published.statusCode, 200, published.body);
      return release;
    }

    const alpha = await publish({
      packageId: 'team.acme.alpha', version: '1.0.0', title: 'Alpha', kind: 'image', scope: 'batch',
      tools: ['image.reference'], requires: ['styleGuide'], provides: ['shotNotes'], status: 'sandbox',
    });
    const beta = await publish({
      packageId: 'team.acme.beta', version: '1.0.0', title: 'Beta', kind: 'image', scope: 'batch',
      tools: ['image.reference'], requires: ['styleGuide'], provides: ['shotNotes'], status: 'sandbox',
    });
    for (const release of [alpha, beta]) {
      const grant = await asAdmin('/v1/admin/skill-grants', { projectId, releaseId: release.id });
      assert.equal(grant.statusCode, 201, grant.body);
    }

    for (const [pkg, required, provided] of [
      ['team.acme.loopa', 'betaOut', 'alphaOut'],
      ['team.acme.loopb', 'alphaOut', 'betaOut'],
    ]) {
      const release = await publish({
        packageId: pkg, version: '1.0.0', title: pkg, kind: 'image', scope: 'batch',
        tools: ['image.reference'], requires: [required], provides: [provided], status: 'sandbox',
      });
      const grant = await asAdmin('/v1/admin/skill-grants', { projectId, releaseId: release.id });
      assert.equal(grant.statusCode, 201, grant.body);
    }

    const conflict = await compile(app, projectId, ownerAuth.token, { packageIds: ['team.acme.alpha', 'team.acme.beta'] });
    assert.equal(conflict.statusCode, 200, conflict.body);
    const conflictPlan = conflict.json();
    assert.equal(conflictPlan.confirmable, false);
    const clash = conflictPlan.issues.find((i) => i.code === 'SKILL_CONFLICT');
    assert.ok(clash, JSON.stringify(conflictPlan.issues));
    assert.equal(clash.slot, 'shotNotes');
    assert.deepEqual([...clash.packageIds].sort(), ['team.acme.alpha', 'team.acme.beta']);
    assert.ok(conflictPlan.issues.some((i) => i.code === 'INPUT_MISSING' && i.slot === 'styleGuide'));

    const cycle = await compile(app, projectId, ownerAuth.token, { packageIds: ['team.acme.loopa', 'team.acme.loopb'] });
    assert.equal(cycle.statusCode, 200, cycle.body);
    const cyclePlan = cycle.json();
    assert.equal(cyclePlan.confirmable, false);
    const loop = cyclePlan.issues.find((i) => i.code === 'SKILL_CYCLE');
    assert.ok(loop, JSON.stringify(cyclePlan.issues));
    assert.ok(Array.isArray(loop.cycle) && loop.cycle.length >= 2, 'the cycle path is reported');

    // A revoked grant removes the skill from compilation immediately.
    const releases = await inject({ method: 'GET', url: '/v1/admin/skills?packageId=team.acme.loopa' });
    assert.equal(releases.statusCode, 200, releases.body);
    const loopaId = releases.json().releases[0].id;
    const revoke = await asAdmin('/v1/admin/skill-grants/revoke', { projectId, releaseId: loopaId });
    assert.equal(revoke.statusCode, 200, revoke.body);
    const afterRevoke = await compile(app, projectId, ownerAuth.token, { packageIds: ['team.acme.loopa', 'team.acme.loopb'] });
    assert.equal(afterRevoke.statusCode, 403, afterRevoke.body);
    assert.equal(afterRevoke.json().error.details.code, 'SKILL_NOT_GRANTED');
  } finally {
    await app.close();
    await db.close();
  }
});
