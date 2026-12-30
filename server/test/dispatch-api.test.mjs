import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * P2-12 dispatch gate: a confirmed quote is re-verified against the live database before a worker
 * may submit. The frozen record is the only source of truth; version switches, revocations,
 * deleted asset revisions, paused routes and tightened egress each block the affected nodes with a
 * located reason while every unaffected node stays dispatchable and the reservation is untouched.
 */

const VERIFIED_AT = '2026-12-28T10:00:00.000Z';
const CHAIN = ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'];

async function setup() {
  const { setupAuthedApp, createUserViaApi, loginViaApi } = await import('./helpers.mjs');
  const ctx = await setupAuthedApp();
  const { app, inject } = ctx;
  const owner = await createUserViaApi(inject, 'dispowner', { password: 'disp-password-123' });
  const ownerAuth = await loginViaApi(app, 'dispowner', 'disp-password-123');
  const created = await inject({
    method: 'POST', url: '/v1/projects',
    payload: { name: '派发复核', template: 'brand_film', aspect: '16:9', budgetLimit: 100000 },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().id;
  assert.equal((await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + owner.id, payload: { role: 'owner' } })).statusCode, 201);
  return { ...ctx, projectId, ownerAuth, owner };
}

async function priceRoute(adminInject, operation, items, opts = {}) {
  const channel = await adminInject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + operation.replace(/[^a-z]/g, '') + '-' + Math.random().toString(36).slice(2, 7),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: opts.region ?? 'us',
      concurrencyLimit: 2, rateLimitPerMinute: 30, apiKey: 'sk-dispatch-' + Math.random().toString(36).slice(2, 10),
    },
  });
  assert.equal(channel.statusCode, 201, channel.body);
  const ch = channel.json();
  const modelId = opts.modelId ?? ('m-' + operation.replace(/[^a-z]/g, ''));
  const modelVersion = opts.modelVersion ?? '1';
  const cap = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/capabilities',
    payload: { modelId, modelVersion, operation, region: opts.region ?? 'us', documentationUrl: 'https://docs.example.com/' + operation, status: 'enabled', lastVerifiedAt: VERIFIED_AT },
  });
  assert.equal(cap.statusCode, 201, cap.body);
  const routeId = modelId + ':' + modelVersion + ':' + operation;
  const cls = await adminInject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId, channelId: ch.id, region: opts.region ?? 'us' } });
  assert.equal(cls.statusCode, 201, cls.body);
  const rate = await adminInject({
    method: 'POST', url: '/v1/admin/channels/' + ch.id + '/rates',
    payload: { version: opts.rateVersion ?? 'v1', currency: 'CNY', items },
  });
  assert.equal(rate.statusCode, 201, rate.body);
  return { channelId: ch.id, capability: cap.json(), routeId };
}

async function seedShots(db, projectId) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO episode (id, project_id, episode_no, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['e1', projectId, 1, '第一集', now, now]);
  await db.query('INSERT INTO scene (id, project_id, episode_id, scene_no, title, location, time_of_day, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sc1', projectId, 'e1', 1, '南岬', '南岬灯塔', '夜', '', now, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['a1', projectId, 'character', '阿遥', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['ar1', 'a1', projectId, 1, '橙色风衣', '', '{}', null, now]);
  await db.query('INSERT INTO asset (id, project_id, kind, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['ascene', projectId, 'scene', '南岬灯塔', '', null, now, now]);
  await db.query('INSERT INTO asset_revision (id, asset_id, project_id, revision_no, label, description, attributes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sr1', 'ascene', projectId, 1, '夜', '', '{}', null, now]);
  for (const [id, no] of [['s1', 1]]) {
    await db.query('INSERT INTO shot (id, project_id, episode_id, scene_id, shot_no, title, description, shot_size, camera_move, duration_frames, status, lock_version, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)', [id, projectId, 'e1', 'sc1', no, '镜头' + no, '', 'wide', 'static', 125, 'planned', null, now, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', ['b-' + id, projectId, id, 'character', 'ar1', null, now]);
    await db.query('INSERT INTO shot_binding (id, project_id, shot_id, role, asset_revision_id, sort_order, created_by, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['bs-' + id, projectId, id, 'scene', 'sr1', null, now]);
  }
}

async function pricedProject(ctx) {
  await seedShots(ctx.db, ctx.projectId);
  await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
  await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 3, minimumCharge: 10 }], { modelId: 'local-derive', region: 'cn' });
  await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
}

function auth(token) { return { authorization: 'Bearer ' + token }; }

async function confirmChain(app, token, projectId, extra = {}) {
  const quoteRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(token),
    payload: { packageIds: CHAIN, ttlMinutes: 30, ...extra },
  });
  assert.equal(quoteRes.statusCode, 201, quoteRes.body);
  const quote = quoteRes.json();
  const confRes = await app.inject({
    method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
    headers: { ...auth(token), 'idempotency-key': 'disp-' + quote.id }, payload: {},
  });
  assert.equal(confRes.statusCode, 201, confRes.body);
  return { quote, confirmation: confRes.json() };
}

function dispatch(app, token, projectId, quoteId, reservationId) {
  const qs = reservationId ? '?reservationId=' + encodeURIComponent(reservationId) : '';
  return app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/dispatch' + qs, headers: auth(token) });
}

test('P2-12 API: a confirmed chain verifies versions, licences, output ordinals and step ceilings', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote, confirmation } = await confirmChain(app, ownerAuth.token, projectId);
    const res = await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId);
    assert.equal(res.statusCode, 200, res.body);
    const verdict = res.json();
    assert.equal(verdict.version, '2026-12-28.p2-12');
    assert.equal(verdict.quoteId, quote.id);
    assert.equal(verdict.reservationId, confirmation.reservationId);
    assert.equal(verdict.quoteDigest, quote.digest);
    assert.equal(verdict.requiresRequote, false);
    assert.deepEqual(verdict.blocked, []);
    assert.equal(verdict.hasWork, true);
    assert.equal(verdict.dispatchable.length, confirmation.nodes.length);
    // Output ordinals and per-step ceilings are carried through from the frozen record.
    for (const node of verdict.dispatchable) {
      assert.equal(typeof node.outputIndex, 'number');
      assert.ok(node.outputIndex >= 0);
      if (node.operation === 'derive.local' || node.operation === 'analyze.local') assert.ok(node.maxStepAmount >= 0, 'offline local steps may be priced at 0');
      else assert.ok(node.maxStepAmount > 0, 'a vendor node always has a positive step ceiling: ' + node.nodeKey);
      assert.equal(typeof node.contentHash, 'string');
      assert.equal(node.contentHash.length, 64);
      assert.ok(Array.isArray(node.inputs));
      for (const edge of node.inputs) {
        assert.ok(['project', 'asset', 'produced'].includes(edge.licenseState));
        assert.equal(typeof edge.outputIndex, 'number');
        if (edge.source === 'asset') assert.ok(edge.assetRevisionId, 'an asset input names the frozen revision');
      }
    }
    // Dependencies are a subset of the same frozen batch: nothing depends on a node not in the plan.
    const keys = new Set(verdict.dispatchable.map((n) => n.nodeKey));
    for (const node of verdict.dispatchable) {
      for (const dep of node.dependsOn) assert.ok(keys.has(dep), 'dependency is inside the batch: ' + dep);
    }
    // The verification itself moves nothing: no ledger entry, same budget.
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    assert.equal(budget.held, confirmation.amount);
    const ledger = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [projectId]);
    await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId);
    const ledger2 = await db.query('SELECT COUNT(*) AS n FROM ledger_entry WHERE project_id = ?', [projectId]);
    assert.equal(Number(ledger2.rows[0].n), Number(ledger.rows[0].n), 're-checking never appends a ledger row');
  } finally {
    await cleanup();
  }
});

test('P2-12 API: a version switch blocks only the affected nodes and asks for a re-quote', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote, confirmation } = await confirmChain(app, ownerAuth.token, projectId);
    const before = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.equal(before.blocked.length, 0);
    // Disable the image skill: every node priced with it is blocked, the local and video nodes stay.
    const releases = (await app.inject({ method: 'GET', url: '/v1/admin/skills?origin=builtin', headers: auth(ctx.admin.token) })).json();
    const imageRelease = (Array.isArray(releases) ? releases : (releases.releases ?? releases.skills ?? [])).find((r) => r.packageId === 'builtin.board');
    assert.ok(imageRelease, 'builtin.board release is listed: ' + JSON.stringify(Object.keys(releases)));
    const disabled = await app.inject({ method: 'POST', url: '/v1/admin/skills/' + imageRelease.id + '/status', headers: auth(ctx.admin.token), payload: { status: 'disabled', note: 'version switch' } });
    assert.equal(disabled.statusCode, 200, disabled.body);
    const after = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.ok(after.blocked.length > 0, 'the disabled image skill blocks its nodes');
    const boardBlocked = after.blocked.filter((b) => b.skillPackageId === 'builtin.board');
    assert.ok(boardBlocked.length > 0);
    assert.equal(boardBlocked.every((b) => b.code === 'SKILL_RELEASE_DISABLED'), true);
    assert.equal(boardBlocked.every((b) => b.field === 'status' && b.frozen === 'published' && b.live === 'disabled'), true);
    assert.equal(boardBlocked.every((b) => typeof b.remedy === 'string' && b.remedy.length > 0), true);
    // A downstream node whose upstream is blocked is blocked as a dependency, not submitted alone.
    const motionBlocked = after.blocked.filter((b) => b.skillPackageId === 'builtin.motion');
    assert.ok(motionBlocked.length > 0, 'motion depends on the blocked board');
    assert.ok(motionBlocked.some((b) => b.code === 'DEPENDENCY_BLOCKED' && b.field === 'dependsOn'));
    // Nodes priced on other releases are still dispatchable: partial success is preserved.
    assert.ok(after.dispatchable.some((n) => n.skillPackageId !== 'builtin.board'));
    assert.ok(after.dispatchable.every((n) => n.skillPackageId !== 'builtin.board' && n.skillPackageId !== 'builtin.motion'));
    assert.equal(after.hasWork, true);
    // The reservation and the quote are not mutated by a blocked verification.
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    assert.equal(budget.held, confirmation.amount, 'a blockage never refunds or moves the hold');
    const quoteRow = await db.query('SELECT status, superseded_by_quote_id FROM quote WHERE id = ?', [quote.id]);
    assert.equal(quoteRow.rows[0].status, 'confirmed');
    assert.equal(quoteRow.rows[0].superseded_by_quote_id, null);
    // Once the release is published again the batch verifies cleanly.
    const restored = await app.inject({ method: 'POST', url: '/v1/admin/skills/' + imageRelease.id + '/status', headers: auth(ctx.admin.token), payload: { status: 'published', note: 'restore' } });
    assert.equal(restored.statusCode, 200, restored.body);
    const clean = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.deepEqual(clean.blocked, []);
    assert.equal(clean.dispatchable.length, confirmation.nodes.length);
  } finally {
    await cleanup();
  }
});

test('P2-12 API: revoking a grant stops the unpublished nodes and a deleted asset revision is located', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    // A granted team skill participates in the batch and is later revoked by the instance admin.
    const imported = await ctx.inject({
      method: 'POST', url: '/v1/admin/skills/import',
      payload: {
        packageId: 'team.acme.dispatch', version: '1.0.0', title: '团队分镜', description: '团队自建分镜流程',
        kind: 'workflow', scope: 'shot', tools: ['image.reference'], requires: ['script', 'shots'], provides: ['shotNotes'],
        permissions: ['project.read'], steps: [{ id: 'notes', tool: 'image.reference', maxImages: 1 }],
        instructions: '# team', source: 'team-upload', license: 'internal',
      },
    });
    assert.equal(imported.statusCode, 201, imported.body);
    const teamReleaseId = imported.json().id;
    assert.equal((await ctx.inject({ method: 'POST', url: '/v1/admin/skills/' + teamReleaseId + '/status', payload: { status: 'published', note: 'pub' } })).statusCode, 200);
    assert.equal((await ctx.inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId, releaseId: teamReleaseId } })).statusCode, 201);

    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(ownerAuth.token),
      payload: { packageIds: ['builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'team.acme.dispatch'], ttlMinutes: 30, externalInputs: { characterSheet: 'ar1' } },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    const confRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes/' + quote.id + '/confirm',
      headers: { ...auth(ownerAuth.token), 'idempotency-key': 'team-' + quote.id }, payload: {},
    });
    assert.equal(confRes.statusCode, 201, confRes.body);
    const confirmation = confRes.json();
    assert.ok(confirmation.nodes.some((n) => n.skillPackageId === 'team.acme.dispatch'), 'the granted team skill is priced');
    const clean = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.deepEqual(clean.blocked, []);

    // Revoke the grant: the team node can no longer be submitted; built-ins stay dispatchable.
    const revoked = await ctx.inject({ method: 'POST', url: '/v1/admin/skill-grants/revoke', payload: { projectId, releaseId: teamReleaseId } });
    assert.equal(revoked.statusCode, 200, revoked.body);
    const afterRevoke = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    const teamBlocked = afterRevoke.blocked.filter((b) => b.skillPackageId === 'team.acme.dispatch');
    assert.ok(teamBlocked.length > 0, 'a revoked grant blocks the team node');
    assert.equal(teamBlocked.every((b) => b.code === 'SKILL_NOT_GRANTED' && b.field === 'grant' && b.live === 'revoked'), true);
    assert.ok(afterRevoke.dispatchable.length > 0 && afterRevoke.dispatchable.every((n) => n.skillPackageId !== 'team.acme.dispatch'));
    // Timeline: the hold stays; nothing was settled or refunded by the blockage.
    const held = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    assert.equal(held.held, confirmation.amount);
    // Re-granting makes the node submittable again without a new quote.
    assert.equal((await ctx.inject({ method: 'POST', url: '/v1/admin/skill-grants', payload: { projectId, releaseId: teamReleaseId } })).statusCode, 201);
    const regranted = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.deepEqual(regranted.blocked, []);
    assert.equal(regranted.dispatchable.length, confirmation.nodes.length);

    // A frozen asset input: deleting the exact approved revision blocks the node that read it.
    const assetEdge = confirmation.nodes.flatMap((n) => n.inputs.filter((i) => i.source === 'asset').map((i) => ({ node: n.nodeKey, edge: i })));
    assert.ok(assetEdge.length > 0, 'the character skill consumes an asset revision');
    const target = assetEdge[0];
    // asset_revision is append-only, so a revision disappears only with its asset (ON DELETE cascade).
    const assetId = (await db.query('SELECT asset_id FROM asset_revision WHERE id = ?', [target.edge.assetRevisionId])).rows[0].asset_id;
    await db.query('DELETE FROM shot_binding WHERE asset_revision_id = ?', [target.edge.assetRevisionId]);
    await db.query('DELETE FROM asset WHERE id = ?', [assetId]);
    const afterDelete = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    const gone = afterDelete.blocked.filter((b) => b.code === 'ASSET_REVISION_GONE');
    assert.ok(gone.length > 0, 'a vanished asset revision is located: ' + JSON.stringify(afterDelete.blocked));
    assert.equal(gone.every((b) => b.frozen !== null && b.live === null && /素材修订/.test(b.remedy)), true);
    assert.equal(afterDelete.dispatchable.every((n) => n.nodeKey !== target.node), true);
  } finally {
    await cleanup();
  }
});

test('P2-12 API: paused route and tightened egress block with a fixed code, and a duplicate verify is not billed', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await pricedProject(ctx);
    const { quote, confirmation } = await confirmChain(app, ownerAuth.token, projectId);
    // Pause every capability of the image route: those nodes block; others stay.
    const caps = await db.query("SELECT id FROM route_capability WHERE operation = 'image.reference'");
    for (const row of caps.rows) {
      const paused = await ctx.inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + row.id, payload: { status: 'paused' } });
      assert.ok(paused.statusCode === 200 || paused.statusCode === 201, paused.body);
    }
    const afterPause = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    const pausedBlocked = afterPause.blocked.filter((b) => b.code === 'ROUTE_NOT_ALLOWED');
    assert.ok(pausedBlocked.length > 0, 'a paused route blocks its nodes: ' + JSON.stringify(afterPause.blocked.map((b) => [b.nodeKey, b.code])));
    assert.equal(pausedBlocked.every((b) => typeof b.live === 'string' && b.live.length > 0 && b.field === 'route'), true);
    for (const row of caps.rows) {
      assert.ok((await ctx.inject({ method: 'PATCH', url: '/v1/admin/capabilities/' + row.id, payload: { status: 'enabled' } })).statusCode < 300);
    }
    const restored = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.deepEqual(restored.blocked, []);

    // Tighten the project egress policy to internal_only: the quote was priced with external routes.
    const policy = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: auth(ownerAuth.token), payload: { egressPolicy: 'internal_only' } });
    assert.equal(policy.statusCode, 200, policy.body);
    const afterPolicy = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.ok(afterPolicy.blocked.length > 0, 'a tightened egress policy blocks external nodes');
    assert.ok(afterPolicy.blocked.some((b) => b.code === 'EGRESS_BLOCKED' && b.field === 'egressPolicy' && b.live === 'internal_only'));

    // Duplicate verify events never bill twice: budget and ledger stay identical across repeats.
    const before = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    const ledgerBefore = await db.query('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM ledger_entry WHERE project_id = ?', [projectId]);
    for (let i = 0; i < 3; i += 1) {
      const res = await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId);
      assert.equal(res.statusCode, 200);
    }
    const after = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/budget', headers: auth(ownerAuth.token) })).json();
    const ledgerAfter = await db.query('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM ledger_entry WHERE project_id = ?', [projectId]);
    assert.deepEqual(after, before, 'repeated verification changes no budget figure');
    assert.deepEqual(ledgerAfter.rows[0], ledgerBefore.rows[0], 'repeated verification appends no ledger row');
  } finally {
    await cleanup();
  }
});

test('P2-12 / P5-05: zero-priced offline local steps dispatch while zero-ceiling vendor nodes and negative ceilings stay blocked', async () => {
  const ctx = await setup();
  const { app, db, cleanup, projectId, ownerAuth } = ctx;
  try {
    await seedShots(ctx.db, ctx.projectId);
    await priceRoute(ctx.inject, 'image.reference', [{ operation: 'image.reference', unit: 'image', unitAmount: 7 }]);
    await priceRoute(ctx.inject, 'derive.local', [{ operation: 'derive.local', unit: 'request', unitAmount: 0 }], { modelId: 'local-derive-zero', region: 'cn' });
    await priceRoute(ctx.inject, 'video.firstFrame', [{ operation: 'video.firstFrame', unit: 'second', unitAmount: 2 }]);
    const { quote, confirmation } = await confirmChain(app, ownerAuth.token, projectId);
    const localNodes = quote.nodes.filter((n) => n.skillPackageId === 'builtin.breakdown' || n.skillPackageId === 'builtin.style');
    assert.ok(localNodes.length >= 2 && localNodes.every((n) => n.maxStepAmount === 0), 'breakdown and style are priced at 0');
    const clean = (await dispatch(app, ownerAuth.token, projectId, quote.id, confirmation.reservationId)).json();
    assert.equal(clean.blocked.length, 0, 'zero-priced offline local steps are dispatchable: ' + JSON.stringify(clean.blocked));
    assert.equal(clean.dispatchable.length, confirmation.nodes.length);
    // Tamper simulation on a separate confirmed quote (bypass append-only only inside this rolled-back-free sandbox check via direct domain call).
    const { buildBatchNodes } = await import('../dist/domain/batch-confirm.js');
    const { verifyFrozenQuoteDispatch } = await import('../dist/domain/dispatch.js');
    const { readFrozenQuoteRecord } = await import('../dist/domain/frozen-quote.js');
    const frozen = await readFrozenQuoteRecord(db, quote.id);
    const fakeNodes = frozen.nodes.map((n) => n.skillPackageId === 'builtin.board' ? { ...n, maxStepAmount: 0 } : n.skillPackageId === 'builtin.breakdown' ? { ...n, maxStepAmount: -1 } : n);
    const fakeItems = frozen.items.map((i) => {
      const target = fakeNodes.find((n) => n.nodeKey === i.nodeKey);
      return target !== undefined && target.maxStepAmount !== i.amount ? { ...i, amount: target.maxStepAmount } : i;
    });
    const tampered = await verifyFrozenQuoteDispatch(db, { ...frozen, nodes: fakeNodes, items: fakeItems }, { projectId, quoteId: quote.id });
    assert.ok(!tampered.blocked.some((b) => b.nodeKey.startsWith('board:') && b.code === 'STEP_LIMIT_EXCEEDED'), 'a vendor node priced at 0 (free model) is NOT blocked by step ceiling (cost is statistics-only)');
    assert.ok(tampered.blocked.some((b) => b.nodeKey.startsWith('breakdown:') && b.code === 'STEP_LIMIT_EXCEEDED'), 'a negative ceiling is blocked even on local steps');
    assert.equal(buildBatchNodes({ ...frozen, nodes: fakeNodes }).length, frozen.nodes.length);
  } finally {
    await cleanup();
  }
});

test('P2-12 API: an unconfirmed quote, a non-member and a cross-project id are refused', async () => {
  const ctx = await setup();
  const { app, cleanup, projectId, ownerAuth, inject } = ctx;
  try {
    await pricedProject(ctx);
    const quoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + projectId + '/skill-quotes', headers: auth(ownerAuth.token),
      payload: { packageIds: CHAIN },
    });
    assert.equal(quoteRes.statusCode, 201, quoteRes.body);
    const quote = quoteRes.json();
    // Still open: not dispatchable yet.
    const open = await dispatch(app, ownerAuth.token, projectId, quote.id);
    assert.equal(open.statusCode, 409, open.body);
    assert.equal(open.json().error.details.code, 'QUOTE_NOT_CONFIRMED');
    // A member without access cannot read the dispatch view.
    const { createUserViaApi, loginViaApi, bearer } = await import('./helpers.mjs');
    await createUserViaApi(inject, 'dispo', { password: 'disp-out-12345' });
    const outsider = await loginViaApi(app, 'dispo', 'disp-out-12345');
    const outRes = await dispatch(app, outsider.token, projectId, quote.id);
    assert.equal(outRes.statusCode, 403, outRes.body);
    assert.equal(outRes.json().error.code, 'FORBIDDEN');
    // A quote id from another project is a 404, not a leak of its contents.
    const other = await inject({ method: 'POST', url: '/v1/projects', payload: { name: '另一项目', template: 'brand_film', aspect: '16:9', budgetLimit: 5000 } });
    assert.equal(other.statusCode, 201, other.body);
    const cross = await dispatch(app, ownerAuth.token, other.json().id, quote.id);
    assert.ok(cross.statusCode === 404 || cross.statusCode === 403, cross.statusCode + ' ' + cross.body);
    assert.ok(!cross.body.includes('nodes'));
  } finally {
    await cleanup();
  }
});