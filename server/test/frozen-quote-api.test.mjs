import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-04 frozen quote contract, exercised through the published HTTP API against the real built-in
 * skill releases and the real rate card. The server alone re-compiles the graph and prices it;
 * the client names only the project and the packages.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'owner', { password: 'owner-password-123' });
  const editor = await createUserViaApi(inject, 'editor', { password: 'editor-password-123' });
  const reviewer = await createUserViaApi(inject, 'reviewer', { password: 'reviewer-password-123' });
  const outsider = await createUserViaApi(inject, 'outsider', { password: 'outsider-password-123' });
  const ownerAuth = await loginViaApi(app, 'owner', 'owner-password-123');
  const editorAuth = await loginViaApi(app, 'editor', 'editor-password-123');
  const reviewerAuth = await loginViaApi(app, 'reviewer', 'reviewer-password-123');
  const outsiderAuth = await loginViaApi(app, 'outsider', 'outsider-password-123');

  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '暮色信号', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  for (const [user, role] of [[owner, 'owner'], [editor, 'editor'], [reviewer, 'reviewer']]) {
    const member = await inject({
      method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + user.id,
      payload: { role },
    });
    assert.equal(member.statusCode, 201, member.body);
  }
  return { ...ctx, projectId, ownerAuth, editorAuth, reviewerAuth, outsiderAuth, owner, editor, reviewer, outsider };
}

/** Channel of one operation, with its capability, classification and applied rate card. */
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
  return { channel: ch, capability: cap.json(), classification: cls.json(), routeId };
}

async function seedShots(db, projectId, prefix = '') {
  const now = new Date().toISOString();
  const p = (name) => prefix + name;
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [p('e1'), projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('sc1'), projectId, p('e1'), 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [p('a1'), projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('ar1'), p('a1'), projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('ar2'), p('a1'), projectId, 2, '雨衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [p('ascene'), projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [p('sr1'), p('ascene'), projectId, 1, '夜', '', '{}', null, now]);
  for (const [rawId, no, look] of [['s1', 1, 'ar1'], ['s2', 2, null], ['s3', 3, 'ar1'], ['s5', 5, 'ar2']]) {
    const id = p(rawId);
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, p('e1'), p('sc1'), no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    if (look !== null) {
      await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', [p('b-') + rawId, projectId, id, 'character', p(look), null, now]);
    }
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', [p('bs-') + rawId, projectId, id, 'scene', p('sr1'), null, now]);
  }
}

function postQuote(app, projectId, token, payload) {
  return app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes',
    headers: { authorization: 'Bearer ' + token },
    payload,
  });
}

test('P2-04 API: frozen quote prices every node on the server, deterministically', async () => {
  const { app, db, inject, cleanup, projectId, ownerAuth, editorAuth, reviewerAuth, outsiderAuth, owner } = await setup();
  try {
    await seedShots(db, projectId);
    await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
    await priceRoute(inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);

    const created = await postQuote(app, projectId, ownerAuth.token, { packageIds: CHAIN, bufferBps: 1000 });
    assert.equal(created.statusCode, 201, created.body);
    const quote = created.json();

    // One node per business object: breakdown + style (project), two looks for the character sheet
    // (the orange coat shared by s1 and s3, the raincoat for s5), one shared scene, four boards
    // and four motions. An empty shot pulls no character sheet.
    const keys = quote.nodes.map((n) => n.nodeKey).sort();
    assert.equal(quote.nodes.length, 13, keys.join(','));
    assert.deepEqual(keys.filter((k) => k.startsWith('character:')), ['character:character:ar1|costume:none', 'character:character:ar2|costume:none']);
    assert.equal(keys.filter((k) => k.startsWith('board:')).length, 4);
    assert.equal(keys.filter((k) => k.startsWith('motion:')).length, 4);
    assert.ok(quote.nodes.every((n) => Number.isInteger(n.ordinal) && n.ordinal >= 0));

    // Quantities come from the declared units: 4 images per character sheet, 2 per scene, 1 per
    // board, 5 seconds per motion, 1 request per local step. The minimum charge lifts the unit
    // price of a small local line so amount still equals quantity x unitAmount.
    const bySkill = (id) => quote.items.filter((i) => i.skillId === id);
    for (const item of bySkill('character')) assert.equal(item.quantity, 4);
    for (const item of bySkill('scene')) assert.equal(item.quantity, 2);
    for (const item of bySkill('board')) assert.equal(item.quantity, 1);
    for (const item of bySkill('motion')) assert.equal(item.quantity, 5);
    assert.equal(bySkill('breakdown').length, 1);
    for (const item of bySkill('breakdown')) {
      assert.equal(item.quantity, 1);
      assert.equal(item.minimumCharge, 10);
      assert.equal(item.unitAmount, 10);
      assert.equal(item.amount, 10);
    }
    for (const item of quote.items) assert.equal(item.amount, item.quantity * item.unitAmount);
    // breakdown 10 + style 10 + character 2x(4x7)=56 + scene 2x7=14 + board 4x7=28 + motion 4x(5x2)=40
    assert.equal(quote.totalAmount, 10 + 10 + 56 + 14 + 28 + 40);
    assert.equal(quote.reserveCeiling, quote.totalAmount + Math.ceil(quote.totalAmount / 10));

    // Every item is bound to a real classified route, channel, model and version; the node keeps
    // the compiler's evidence and the inputs keep their licence state.
    for (const item of quote.items) {
      assert.ok(item.nodeKey);
      assert.ok(item.channelId);
      assert.ok(item.region);
      assert.ok(item.modelId);
      assert.ok(item.rateUnit);
      assert.ok(item.routeClassificationId);
      assert.equal(item.zone, 'external');
      assert.equal(item.route, item.modelId + ':' + item.modelVersion + ':' + item.operation);
    }
    const boardEdges = quote.inputs.filter((i) => i.nodeKey.startsWith('board:') && i.slot === 'characterSheet');
    assert.ok(boardEdges.length >= 1);
    assert.ok(boardEdges.every((e) => e.source === 'skill' && e.licenseState === 'produced'));
    assert.equal(quote.inputs.filter((i) => i.nodeKey === 'board:s2' && i.slot === 'characterSheet').length, 0, 'an empty shot never pulls a character sheet edge');
    assert.ok(quote.inputs.some((e) => e.source === 'project' && e.licenseState === 'project'));
    const motionEdge = quote.inputs.find((i) => i.nodeKey.startsWith('motion:') && i.slot === 'boardFrame');
    assert.equal(motionEdge.source, 'skill');
    assert.equal(motionEdge.licenseState, 'produced');
    assert.ok(quote.inputs.some((e) => e.slot.startsWith('after:') && e.source === 'skill'));

    // The quote binds the plan digest, the compiler version, the policy version, the actor's
    // permission version and the budget snapshot it was priced against.
    assert.equal(quote.status, 'open');
    assert.equal(quote.permissionVersion, 13);
    assert.equal(quote.egressPolicy, 'external_allowed');
    assert.equal(quote.skillCompileVersion, '2026-12-29.p3-12b');
    assert.equal(quote.budgetLimitAtQuote, 100000);
    assert.equal(quote.committedAtQuote, 0);
    assert.equal(quote.availableAtQuote, 100000);
    assert.equal(quote.actorUserId, owner.id);
    assert.equal(quote.needsReservation, true);
    assert.ok(quote.quotedAt);
    assert.deepEqual(quote.shotIds, ['s1', 's2', 's3', 's5']);
    assert.match(quote.skillPlanDigest, /^[0-9a-f]{64}$/);
    assert.match(quote.digest, /^[0-9a-f]{64}$/);
    assert.equal(quote.rateVersion, 'v1');

    // Tick order must not change the frozen prices: the server re-compiles a canonical selection,
    // and nothing from the client names a route or a unit price.
    const reversed = await postQuote(app, projectId, editorAuth.token, { packageIds: [...CHAIN].reverse(), bufferBps: 1000 });
    assert.equal(reversed.statusCode, 201, reversed.body);
    const q2 = reversed.json();
    assert.equal(q2.totalAmount, quote.totalAmount);
    assert.equal(q2.reserveCeiling, quote.reserveCeiling);
    assert.deepEqual(q2.nodes.map((n) => [n.nodeKey, n.ordinal, n.maxStepAmount]), quote.nodes.map((n) => [n.nodeKey, n.ordinal, n.maxStepAmount]));
    assert.notEqual(q2.id, quote.id);
    assert.notEqual(q2.digest, quote.digest, 'a different actor yields a different frozen digest');
    assert.equal(q2.permissionVersion, 12, 'an editor has a lower permission weight than the owner');

    // Read back the stored quote: nodes, items, inputs and budget are the frozen rows.
    const read = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id, headers: { authorization: 'Bearer ' + editorAuth.token } });
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json().items.map((i) => i.nodeKey), quote.items.map((i) => i.nodeKey));
    assert.deepEqual(read.json().inputs, quote.inputs);

    // Authority: a reviewer has no budget_view; an outsider is not a member; both are refused.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id, headers: { authorization: 'Bearer ' + reviewerAuth.token } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id, headers: { authorization: 'Bearer ' + outsiderAuth.token } })).statusCode, 403);
    assert.equal((await postQuote(app, projectId, reviewerAuth.token, { packageIds: CHAIN })).statusCode, 403);
    assert.equal((await postQuote(app, projectId, outsiderAuth.token, { packageIds: CHAIN })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/nope', headers: { authorization: 'Bearer ' + ownerAuth.token } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', payload: { packageIds: CHAIN } })).statusCode, 401);

    // Nothing is reserved by freezing: the budget is untouched and the ledger empty.
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    assert.equal(budget.committed, 0);
    assert.equal(budget.held, 0);
    const ledger = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/ledger', headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    assert.equal(ledger.entries.length, 0);
  } finally {
    await cleanup();
  }
});

test('P2-04 API: a quote is never partial, never over budget and never over an unresolved plan', async () => {
  const { app, db, inject, cleanup, projectId, ownerAuth, owner } = await setup();
  try {
    await seedShots(db, projectId);
    await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    const imageRoute = await priceRoute(inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);

    // Every route except video is priced: the whole chain fails on the motion nodes, and the
    // reasons locate the first missing operation. No partial quote row is left behind.
    const missingVideo = await postQuote(app, projectId, ownerAuth.token, { packageIds: CHAIN });
    assert.equal(missingVideo.statusCode, 403, missingVideo.body);
    assert.equal(missingVideo.json().error.code, 'FORBIDDEN');
    assert.equal(missingVideo.json().error.details.code, 'QUOTE_NOT_PRICED');
    assert.equal(missingVideo.json().error.details.operation, 'video.firstFrame');
    assert.equal(missingVideo.json().error.details.unit, 'second');
    const noQuotes = (await db.query('SELECT COUNT(*) AS n FROM quote WHERE project_id = ?', [projectId])).rows[0];
    assert.equal(Number(noQuotes.n), 0, 'a failed quote must not leave a partial quote behind');

    // An explicitly empty shot range is refused, never quoted as the whole project.
    const emptyRange = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style'], shotIds: [] });
    assert.equal(emptyRange.statusCode, 400, emptyRange.body);
    assert.equal(emptyRange.json().error.details.code, 'SHOT_RANGE_EMPTY');
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM quote WHERE project_id = ?', [projectId])).rows[0].n, 0);

    // A route exists, but its published card has no item for the operation: 400 with the reasons.
    const channelId = imageRoute.channel.id;
    const newRate = await inject({
      method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates',
      payload: { version: 'v2', currency: 'CNY', items: [{ operation: 'image.generate', unit: 'image', unitAmount: 1 }] },
    });
    assert.equal(newRate.statusCode, 201, newRate.body);
    const noItem = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.breakdown'] });
    assert.equal(noItem.statusCode, 400, noItem.body);
    assert.equal(noItem.json().error.code, 'VALIDATION_FAILED');
    assert.equal(noItem.json().error.details.code, 'QUOTE_NOT_PRICED');
    assert.ok(noItem.json().error.details.candidates.some((c) => c.reason === 'RATE_ITEM_MISSING'));
    await inject({
      method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates',
      payload: { version: 'v3', currency: 'CNY', items: [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }] },
    });

    // An unresolved plan (board without the skills that produce its inputs) is not quotable.
    const unresolved = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.board'] });
    assert.equal(unresolved.statusCode, 409, unresolved.body);
    assert.equal(unresolved.json().error.code, 'REQUOTE_REQUIRED');
    assert.equal(unresolved.json().error.details.code, 'PLAN_NOT_CONFIRMABLE');
    assert.ok(unresolved.json().error.details.issues.some((i) => i.code === 'INPUT_MISSING' && i.slot === 'shotNotes'));

    // All routes priced, but a small budget cannot cover the ceiling: 422 with the amounts.
    const chainNoVideo = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board'];
    const cheap = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '小预算', template: 'brand_film', budgetLimit: 50 } })).json();
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + cheap.id + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
    await seedShots(db, cheap.id, 'c');
    const over = await postQuote(app, cheap.id, ownerAuth.token, { packageIds: chainNoVideo });
    assert.equal(over.statusCode, 422, over.body);
    assert.equal(over.json().error.code, 'BUDGET_EXCEEDED');
    assert.equal(over.json().error.details.reserveCeiling, 10 + 10 + 56 + 14 + 28);
    assert.equal(over.json().error.details.available, 50);
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM quote WHERE project_id = ?', [cheap.id])).rows[0].n, 0);

    // A buffer raises the ceiling above the itemised total.
    const buffered = await postQuote(app, projectId, ownerAuth.token, { packageIds: chainNoVideo, bufferBps: 500 });
    assert.equal(buffered.statusCode, 201, buffered.body);
    assert.equal(buffered.json().totalAmount, 118);
    assert.equal(buffered.json().reserveCeiling, 118 + Math.ceil(118 * 500 / 10000));
    assert.equal(buffered.json().budget.available, 100000);

    // A named approved asset is frozen as an asset edge with its exact revision and content hash.
    const withAsset = await postQuote(app, projectId, ownerAuth.token, {
      packageIds: chainNoVideo, shotIds: ['s1'], externalInputs: { characterSheet: 'ar2' },
    });
    assert.equal(withAsset.statusCode, 201, withAsset.body);
    const assetQuote = withAsset.json();
    const assetEdge = assetQuote.inputs.find((i) => i.slot === 'characterSheet');
    assert.equal(assetEdge.source, 'asset');
    assert.equal(assetEdge.licenseState, 'asset');
    assert.equal(assetEdge.assetRevisionId, 'ar2');
    assert.match(assetEdge.contentHash, /^[0-9a-f]{64}$/);
    const boardNode = assetQuote.nodes.find((n) => n.skillId === 'board');
    assert.equal(assetQuote.inputs.filter((i) => i.nodeKey === boardNode.nodeKey && i.slot === 'characterSheet' && i.source === 'skill').length, 0, 'a named approved asset replaces the upstream skill edge');
    assert.equal(assetQuote.totalAmount, 10 + 10 + 28 + 14 + 7);
    assert.ok(assetQuote.items.some((i) => i.skillId === 'character' && i.quantity === 4));

    // A named asset that is not in this project cannot be frozen.
    const badAsset = await postQuote(app, projectId, ownerAuth.token, {
      packageIds: chainNoVideo, shotIds: ['s1'], externalInputs: { characterSheet: 'ar-does-not-exist' },
    });
    assert.equal(badAsset.statusCode, 400, badAsset.body);
    assert.equal(badAsset.json().error.details.code, 'INPUT_MISSING');

    // A quote named for a project that does not match the path is a 404.
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + cheap.id + '/skill-quotes/' + buffered.json().id, headers: { authorization: 'Bearer ' + ownerAuth.token } })).statusCode, 404);

    // A revoked team skill cannot be quoted: the graph is compiled from granted releases only.
    const imported = await inject({
      method: 'POST', url: '/v1/admin/skills/import',
      payload: {
        packageId: 'team.acme.quote', version: '1.0.0', title: '报价测试包', kind: 'image', scope: 'shot',
        tools: ['image.reference'], requires: ['identity', 'styleGuide'], provides: ['quoteProbe'],
        permissions: ['project.read', 'assets.read'], steps: [{ id: 'one', tool: 'image.reference', maxImages: 1 }],
        instructions: '# probe', source: 'team-upload', license: 'internal',
      },
    });
    assert.equal(imported.statusCode, 201, imported.body);
    const releaseId = imported.json().id;
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/skills/' + releaseId + '/status', payload: { status: 'published', note: 'publish' } })).statusCode, 200);
    const granted = await inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId, releaseId } });
    assert.equal(granted.statusCode, 201, granted.body);
    const withTeam = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style', 'team.acme.quote'], shotIds: ['s1'] });
    assert.equal(withTeam.statusCode, 201, withTeam.body);
    const teamItem = withTeam.json().items.find((i) => i.outputSlot === 'quoteProbe');
    assert.ok(teamItem, 'the granted team package is priced like any other node');
    assert.equal(teamItem.skillReleaseId, releaseId);
    assert.equal(teamItem.quantity, 1);
    const revoke = await inject({ method: 'POST', url: '/v1/admin/skill-grants/revoke', payload: { projectId, releaseId } });
    assert.equal(revoke.statusCode, 200, revoke.body);
    const afterRevoke = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style', 'team.acme.quote'], shotIds: ['s1'] });
    assert.equal(afterRevoke.statusCode, 403, afterRevoke.body);
    assert.equal(afterRevoke.json().error.details.code, 'SKILL_NOT_GRANTED');

    // A disabled built-in release is no longer available either.
    const disabled = await inject({ method: 'POST', url: '/v1/admin/skills/builtin-style-1.0.0/status', payload: { status: 'disabled', note: '停用' } });
    assert.equal(disabled.statusCode, 200, disabled.body);
    const afterDisable = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style'] });
    assert.equal(afterDisable.statusCode, 403, afterDisable.body);
    assert.equal(afterDisable.json().error.details.code, 'SKILL_NOT_GRANTED');
  } finally {
    await cleanup();
  }
});

test('P2-04 API: freshness reports every bound field that moved', async () => {
  const { app, db, inject, cleanup, projectId, ownerAuth } = await setup();
  try {
    await seedShots(db, projectId);
    const deriveRoute = await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
    const created = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style'] });
    assert.equal(created.statusCode, 201, created.body);
    const quote = created.json();
    assert.equal(quote.totalAmount, 10);
    const freshnessUrl = '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/freshness';

    // A ttl over the maximum is clamped to 24 hours instead of being refused or honoured as-is.
    const clamped = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style'], ttlMinutes: 999999 });
    assert.equal(clamped.statusCode, 201, clamped.body);
    const hours = (Date.parse(clamped.json().expiresAt) - Date.parse(clamped.json().quotedAt)) / 3600000;
    assert.ok(hours > 23.9 && hours <= 24, 'ttlMinutes must clamp to at most 24 hours');
    const zeroTtl = await postQuote(app, projectId, ownerAuth.token, { packageIds: ['builtin.style'], ttlMinutes: 0 });
    assert.equal(zeroTtl.statusCode, 201, zeroTtl.body);
    const zeroMinutes = (Date.parse(zeroTtl.json().expiresAt) - Date.parse(zeroTtl.json().quotedAt)) / 60000;
    assert.ok(zeroMinutes >= 0.9 && zeroMinutes <= 1.1, 'ttlMinutes is clamped up to at least one minute');

    const fresh = await app.inject({ method: 'GET', url: freshnessUrl, headers: { authorization: 'Bearer ' + ownerAuth.token } });
    assert.equal(fresh.statusCode, 200, fresh.body);
    assert.equal(fresh.json().fresh, true, fresh.body);
    assert.deepEqual(fresh.json().differences, []);
    assert.equal(fresh.json().quoteId, quote.id);
    assert.equal((await app.inject({ method: 'GET', url: freshnessUrl })).statusCode, 401);

    // Publishing a new rate card version changes the bound rate version.
    const channelId = deriveRoute.channel.id;
    const rates = await inject({ method: 'POST', url: '/v1/admin/channels/' + channelId + '/rates', payload: { version: 'v2', currency: 'CNY', items: [{ operation: 'derive.local', unit: 'request', unitAmount: 12 }] } });
    assert.equal(rates.statusCode, 201, rates.body);
    const rateMoved = (await app.inject({ method: 'GET', url: freshnessUrl, headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    assert.equal(rateMoved.fresh, false);
    assert.ok(rateMoved.differences.some((d) => d.code === 'RATE_CHANGED' && d.expected === 'v1' && d.actual === 'v2'));

    // Tightening the project egress policy changes the policy and egress binding; the external
    // derive route is no longer allowed, and the owner's permission version moves with it.
    const policy = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: { egressPolicy: 'internal_only', note: '收紧' } });
    assert.equal(policy.statusCode, 200, policy.body);
    const policyMoved = (await app.inject({ method: 'GET', url: freshnessUrl, headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    assert.equal(policyMoved.fresh, false);
    assert.ok(policyMoved.differences.some((d) => d.code === 'POLICY_CHANGED' && d.expected === 1 && d.actual === 2));
    assert.ok(policyMoved.differences.some((d) => d.code === 'EGRESS_POLICY_CHANGED' && d.actual === 'internal_only'));
    assert.ok(policyMoved.differences.some((d) => d.code === 'PERMISSION_CHANGED' && d.expected === 13 && d.actual === 23));
    assert.ok(policyMoved.differences.some((d) => d.code === 'ROUTE_CHANGED' && d.nodeKey === 'style:style|project'));

    // Changing the budget below the ceiling shows the shortfall.
    const tightBudget = (await inject({ method: 'POST', url: '/v1/projects', payload: { name: '快用完', template: 'brand_film', budgetLimit: 12 } })).json();
    const ownerId = (await db.query('SELECT id FROM app_user WHERE username = ?', ['owner'])).rows[0].id;
    assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + tightBudget.id + '/members/' + ownerId, payload: { role: 'owner' } })).statusCode, 201);
    await seedShots(db, tightBudget.id, 't');
    const tightRoute = await priceRoute(inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive-2', region: 'cn' });
    assert.ok(tightRoute.routeId);
    const tightQuote = await postQuote(app, tightBudget.id, ownerAuth.token, { packageIds: ['builtin.style'] });
    assert.equal(tightQuote.statusCode, 201, tightQuote.body);
    // Spend part of the budget through the manual ledger so the available amount drops.
    const adjust = await inject({ method: 'POST', url: '/v1/projects/' + tightBudget.id + '/ledger', headers: { authorization: 'Bearer ' + ownerAuth.token }, payload: { entryType: 'adjust', amount: 5, note: '占用' } });
    assert.equal(adjust.statusCode, 201, adjust.body);
    const budgetMoved = (await app.inject({ method: 'GET', url: '/v1/projects/' + tightBudget.id + '/skill-quotes/' + tightQuote.json().id + '/freshness', headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    const budgetDiff = budgetMoved.differences.find((d) => d.code === 'BUDGET_CHANGED');
    assert.ok(budgetDiff, JSON.stringify(budgetMoved.differences));
    assert.equal(budgetDiff.expected, tightQuote.json().reserveCeiling);
    assert.equal(budgetDiff.actual, 12 - 5);
    assert.ok(tightQuote.json().reserveCeiling > 12 - 5);

    // An aged quote is reported expired.
    await db.query("UPDATE quote SET expires_at = ? WHERE id = ?", ['2020-01-01T00:00:00.000Z', quote.id]);
    const expired = (await app.inject({ method: 'GET', url: freshnessUrl, headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    assert.ok(expired.differences.some((d) => d.code === 'QUOTE_EXPIRED' && d.actual === '2020-01-01T00:00:00.000Z'));

    // A cancelled quote is no longer open and is reported as such.
    await db.query("UPDATE quote SET status = 'cancelled' WHERE id = ?", [quote.id]);
    const cancelled = (await app.inject({ method: 'GET', url: freshnessUrl, headers: { authorization: 'Bearer ' + ownerAuth.token } })).json();
    assert.ok(cancelled.differences.some((d) => d.code === 'QUOTE_NOT_OPEN' && d.actual === 'cancelled'));
  } finally {
    await cleanup();
  }
});
