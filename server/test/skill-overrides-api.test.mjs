import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P3-12 API contract: per-shot overrides (skip a skill on one shot, override a video's duration
 * with a mandatory reason), located missing inputs with visible providers and the
 * clear_shot_override remedy, and re-quote/freshness carrying the frozen overrides forward.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'owner', { password: 'owner-password-123' });
  const ownerAuth = await loginViaApi(app, 'owner', 'owner-password-123');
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
  return { ...ctx, projectId, ownerAuth };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 2, rateLimitPerMinute: 30,
      apiKey: 'sk-quote-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  const modelVersion = opts.modelVersion ?? '1';
  const cap = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: {
      modelId, modelVersion, operation, region: opts.region ?? 'us',
      documentationUrl: 'https://docs.example.com/' + operation,
      status: 'enabled', lastVerifiedAt: VERIFIED_AT,
    },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const routeId = modelId + ':' + modelVersion + ':' + operation;
  const cls = await adminInject({
    method: 'POST', url: '/v1/admin/route-classifications',
    payload: { routeId, channelId: ch.id, region: opts.region ?? 'us' },
  });
  assert.equal(cls.statusCode, 201, cls.body);
  const rate = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: opts.rateVersion ?? 'v1', currency: opts.currency ?? 'CNY', items },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  return { channel: ch, routeId };
}

async function seedShots(db, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  for (const [id, no, look] of [['s1', 1, 'ar1'], ['s2', 2, 'ar1']]) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', 'sc1', no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    if (look !== null) {
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + id, projectId, id, 'character', look, null, now]);
    }
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
  }
}

function postPlan(app, projectId, token, payload) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-plans',
    headers: { authorization: 'Bearer ' + token },
    payload,
  });
}

function postQuote(app, projectId, token, payload) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes',
    headers: { authorization: 'Bearer ' + token },
    payload,
  });
}

test('P3-12 API: per-shot override skips a skill and changes duration with a mandatory reason', async () => {
  const { app, db, inject, cleanup, projectId, ownerAuth } = await setup();
  try {
    await seedShots(db, projectId);

    // Missing reason is refused before anything is compiled.
    const noReason = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: CHAIN,
      shotOverrides: { s1: { durationSeconds: 8 } },
    });
    assert.equal(noReason.statusCode, 400, noReason.body);
    assert.equal(noReason.json().error.details.code, 'SHOT_OVERRIDE_REASON_REQUIRED');

    // An override that changes nothing is refused rather than silently stored.
    const empty = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: CHAIN,
      shotOverrides: { s1: { reason: '空操作', skipPackageIds: [], durationSeconds: null } },
    });
    assert.equal(empty.statusCode, 400, empty.body);
    assert.equal(empty.json().error.details.code, 'SHOT_OVERRIDE_EMPTY');

    // Skipping a package that was never selected is refused with the concrete ids.
    const unknownSkip = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: CHAIN.filter((id) => id !== 'builtin.scene'),
      shotOverrides: { s1: { reason: '跳过未选', skipPackageIds: ['builtin.scene'] } },
    });
    assert.equal(unknownSkip.statusCode, 400, unknownSkip.body);
    assert.equal(unknownSkip.json().error.details.code, 'SHOT_OVERRIDE_SKIP_UNKNOWN');
    assert.equal(unknownSkip.json().error.details.packageId, 'builtin.scene');
    assert.equal(unknownSkip.json().error.details.shotId, 's1');

    // Valid override: shot s1 runs motion for 8 seconds and opts out of the board on s1 only.
    const planRes = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: CHAIN,
      shotOverrides: {
        s1: { reason: '这一镜改成长镜头慢推', durationSeconds: 8 },
        s2: { reason: '空镜不需要角色设定', skipPackageIds: ['builtin.character'] },
      },
    });
    assert.equal(planRes.statusCode, 200, planRes.body);
    const plan = planRes.json();
    const motionS1 = plan.nodes.find((n) => n.skillId === 'motion' && n.shotId === 's1');
    assert.ok(motionS1, 'motion node for s1 exists');
    assert.equal(motionS1.units, 8, 'duration override changes the video unit count');
    assert.equal(motionS1.overridden, true);
    assert.equal(motionS1.overrideReason, '这一镜改成长镜头慢推');
    const motionS2 = plan.nodes.find((n) => n.skillId === 'motion' && n.shotId === 's2');
    assert.equal(motionS2.units, 5, 'other shots keep the skill default');
    assert.equal(motionS2.overridden, false);
    assert.equal(motionS2.overrideReason, null);
    assert.deepEqual(Object.keys(plan.shotOverrides), ['s1', 's2']);
    assert.equal(plan.shotOverrides.s1.durationSeconds, 8);
    assert.deepEqual(plan.shotOverrides.s2.skipPackageIds, ['builtin.character']);
    assert.equal(plan.confirmable, true, JSON.stringify(plan.issues));

    // The per-shot skip keeps the shared character sheet for s1 but removes it from s2's board.
    const characterNode = plan.nodes.find((n) => n.skillId === 'character');
    assert.ok(characterNode, 'the shared character sheet still serves the shots that did not opt out');
    assert.equal(plan.shared.find((s) => s.nodeKey === characterNode.nodeKey).usedByShotCount, 1);
    assert.deepEqual(plan.shared.find((s) => s.nodeKey === characterNode.nodeKey).shotIds, ['s1']);
    const boardS1 = plan.nodes.find((n) => n.skillId === 'board' && n.shotId === 's1');
    const boardS2 = plan.nodes.find((n) => n.skillId === 'board' && n.shotId === 's2');
    assert.ok(boardS1 && boardS2);
    assert.equal(plan.edges.filter((e) => e.to === boardS1.nodeKey).some((e) => e.slot === 'characterSheet'), true);
    assert.equal(plan.edges.filter((e) => e.to === boardS2.nodeKey).some((e) => e.slot === 'characterSheet'), false);

    // Same inputs produce the same digest regardless of override key order.
    const again = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: CHAIN,
      shotOverrides: {
        s2: { reason: '空镜不需要角色设定', skipPackageIds: ['builtin.character'] },
        s1: { reason: '这一镜改成长镜头慢推', durationSeconds: 8 },
      },
    });
    assert.equal(again.json().digest, plan.digest);

    // Overrides outside the compiled range are ignored rather than leaking into the graph.
    const narrow = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: CHAIN,
      shotIds: ['s1'],
      shotOverrides: { s2: { reason: '范围外', durationSeconds: 9 } },
    });
    assert.equal(narrow.statusCode, 200, narrow.body);
    const narrowPlan = narrow.json();
    assert.deepEqual(Object.keys(narrowPlan.shotOverrides), []);
    const narrowMotion = narrowPlan.nodes.find((n) => n.skillId === 'motion');
    assert.equal(narrowMotion.units, 5);
  } finally {
    await cleanup();
  }
});

test('P3-12 API: missing input after an override points at providers and clear_shot_override', async () => {
  const { app, db, cleanup, projectId, ownerAuth } = await setup();
  try {
    await seedShots(db, projectId);

    // Without the scene skill selected, the board's required sceneRefs slot is missing and the
    // visible provider is listed so the UI can offer "add prerequisite skill".
    const missing = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.board'],
    });
    assert.equal(missing.statusCode, 200, missing.body);
    const missingPlan = missing.json();
    assert.equal(missingPlan.confirmable, false);
    const boardIssue = missingPlan.issues.find((i) => i.code === 'INPUT_MISSING' && i.slot === 'sceneRefs');
    assert.ok(boardIssue, JSON.stringify(missingPlan.issues));
    assert.equal(boardIssue.shotId, 's1');
    assert.equal(boardIssue.nodeKey, 'board:s1');
    assert.deepEqual(boardIssue.remedies, ['select_existing_asset', 'add_prerequisite_skill', 'skip_dependent']);
    assert.ok(boardIssue.providers.some((p) => p.packageId === 'builtin.scene'), JSON.stringify(boardIssue.providers));
    assert.equal(boardIssue.providers.every((p) => typeof p.title === 'string' && p.title.length > 0), true);
    assert.equal('instructions' in boardIssue.providers[0], false, 'providers expose only packageId and title');

    // On s1, explicitly skipping the scene skill leaves the board without sceneRefs; the issue
    // stays on s1 and now offers clear_shot_override as the first remedy.
    const skipped = await postPlan(app, projectId, ownerAuth.token, {
      packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board'],
      shotOverrides: { s1: { reason: '本镜用实拍素材替代场景图', skipPackageIds: ['builtin.scene'] } },
    });
    assert.equal(skipped.statusCode, 200, skipped.body);
    const skippedPlan = skipped.json();
    assert.equal(skippedPlan.confirmable, false);
    const sceneIssue = skippedPlan.issues.find((i) => i.code === 'INPUT_MISSING' && i.slot === 'sceneRefs');
    assert.ok(sceneIssue, JSON.stringify(skippedPlan.issues));
    assert.equal(sceneIssue.shotId, 's1');
    assert.equal(sceneIssue.nodeKey, 'board:s1');
    assert.deepEqual(sceneIssue.remedies, ['clear_shot_override', 'select_existing_asset', 'skip_dependent']);
    assert.match(sceneIssue.hint, /覆盖/);
    // s2 still has its scene node; only s1 was skipped.
    assert.ok(skippedPlan.nodes.some((n) => n.skillId === 'scene' && (n.shotId === null || n.shotId === 's2')));
    assert.equal(skippedPlan.nodes.some((n) => n.skillId === 'scene' && n.shotId === 's1'), false);
  } finally {
    await cleanup();
  }
});

test('P3-12 API: frozen quote prices overridden units and requote/freshness keep them', async () => {
  const { app, db, inject, cleanup, projectId, ownerAuth } = await setup();
  try {
    await seedShots(db, projectId);
    await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
    await priceRoute(inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);

    const overrides = { s1: { reason: '这一镜做 8 秒长镜头', durationSeconds: 8 } };
    const quoted = await postQuote(app, projectId, ownerAuth.token, { packageIds: CHAIN, shotOverrides: overrides });
    assert.equal(quoted.statusCode, 201, quoted.body);
    const quote = quoted.json();

    // s1 motion is 8 seconds, s2 motion stays 5 seconds.
    const motionS1 = quote.items.find((i) => i.skillId === 'motion' && i.shotId === 's1');
    const motionS2 = quote.items.find((i) => i.skillId === 'motion' && i.shotId === 's2');
    assert.equal(motionS1.quantity, 8);
    assert.equal(motionS2.quantity, 5);
    assert.equal(motionS1.amount, 16);
    assert.equal(motionS2.amount, 10);

    // The frozen selection records the overrides so a re-quote reproduces the same graph.
    assert.deepEqual(quote.selectionInputs.shotOverrides, {
      s1: { reason: '这一镜做 8 秒长镜头', skipPackageIds: [], durationSeconds: 8 },
    });
    const byKey = new Map(quote.nodes.map((n) => [n.nodeKey, n]));
    assert.equal(byKey.get('motion:s1').units, 8);
    assert.equal(byKey.get('motion:s2').units, 5);

    // Freshness is checked against the same overrides: nothing is reported as changed.
    const fresh = await inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/freshness' });
    assert.equal(fresh.statusCode, 200, fresh.body);
    assert.equal(fresh.json().fresh, true, JSON.stringify(fresh.json().differences));

    // Re-quote keeps the overrides and the frozen graph.
    const requoted = await inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/requote', payload: {} });
    assert.equal(requoted.statusCode, 201, requoted.body);
    const next = requoted.json();
    assert.equal(next.totalAmount, quote.totalAmount);
    assert.deepEqual(next.selectionInputs.shotOverrides, quote.selectionInputs.shotOverrides);
    assert.equal(next.items.find((i) => i.skillId === 'motion' && i.shotId === 's1').quantity, 8);
    assert.equal(next.skillPlanDigest, quote.skillPlanDigest, 'same overrides must reproduce the same plan digest');
  } finally {
    await cleanup();
  }
});
