import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrap, bearer, createUserViaApi, loginViaApi, setupAuthedApp } from './helpers.mjs';

const FUTURE = '2099-01-01T00:00:00.000Z';
const VERIFIED_AT = '2026-12-28T10:00:00.000Z';

async function createChannel(inject, overrides = {}) {
  const res = await inject({
    method: 'POST', url: '/v1/admin/channels',
    payload: {
      name: 'ch-' + Math.random().toString(36).slice(2, 10),
      protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: 'us',
      concurrencyLimit: 2, rateLimitPerMinute: 30, ...overrides,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

async function classify(inject, routeId, channelId, region) {
  const res = await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId, channelId, region } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

test('egress API: project policy read/change permissions, revisions and events', async () => {
  const ctx = await setupAuthedApp();
  const { app, inject, cleanup } = ctx;
  try {
    await createUserViaApi(inject, 'own', { displayName: '项目负责人' });
    await createUserViaApi(inject, 'edit', { displayName: '编辑' });
    await createUserViaApi(inject, 'rev', { displayName: '审核' });
    await createUserViaApi(inject, 'outsider', { displayName: '外部' });
    const own = await loginViaApi(app, 'own');
    const edit = await loginViaApi(app, 'edit');
    const rev = await loginViaApi(app, 'rev');
    const out = await loginViaApi(app, 'outsider');
    const ownH = bearer(own.token);
    const editH = bearer(edit.token);
    const revH = bearer(rev.token);
    const outH = bearer(out.token);

    // Creating a project accepts egressPolicy; default external_allowed; invalid is 400.
    const bad = await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '坏策略', egressPolicy: 'moon' } });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'VALIDATION_FAILED');
    const created = await app.inject({ method: 'POST', url: '/v1/projects', headers: ownH, payload: { name: '仅内网项目', budgetLimit: 100, egressPolicy: 'internal_only' } });
    assert.equal(created.statusCode, 201);
    const project = created.json();
    assert.equal(project.egressPolicy, 'internal_only');
    assert.equal(project.policyVersion, 1);
    const projectId = project.id;

    // Listing exposes the policy and version.
    const list = (await app.inject({ method: 'GET', url: '/v1/projects', headers: ownH })).json().projects;
    assert.equal(list.find((p) => p.id === projectId).egressPolicy, 'internal_only');
    assert.equal(list.find((p) => p.id === projectId).policyVersion, 1);

    // Add members: editor, reviewer.
    await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + edit.user.id, payload: { role: 'editor' } });
    await inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/members/' + rev.user.id, payload: { role: 'reviewer' } });

    // Reads: any member can read the policy + revisions; non-member 403; unknown 404; anonymous 401.
    for (const headers of [ownH, editH, revH]) {
      const got = await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/policy', headers });
      assert.equal(got.statusCode, 200, got.body);
      assert.equal(got.json().egressPolicy, 'internal_only');
      assert.equal(got.json().policyVersion, 1);
      assert.equal(got.json().revisions.length, 1);
      assert.equal(got.json().revisions[0].note, 'initial');
    }
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/policy', headers: outH })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/no-such/policy', headers: ownH })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/policy' })).statusCode, 401);

    // Editors, reviewers and outsiders may not change the policy.
    for (const headers of [editH, revH, outH]) {
      const denied = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers, payload: { egressPolicy: 'external_allowed' } });
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.json().error.code, 'FORBIDDEN');
    }
    // Invalid body.
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: ownH, payload: {} })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: ownH, payload: { egressPolicy: 'moon' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: ownH, payload: [] })).statusCode, 400);

    // The owner cannot loosen internal_only; the error carries the escalation code in details.
    const escalate = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: ownH, payload: { egressPolicy: 'external_allowed' } });
    assert.equal(escalate.statusCode, 403);
    assert.equal(escalate.json().error.code, 'FORBIDDEN');
    assert.equal(escalate.json().error.details.code, 'EGRESS_POLICY_ESCALATION_REQUIRES_ADMIN');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/policy', headers: ownH })).json().policyVersion, 1);

    // An instance administrator (who is not a member) can loosen it; version bumps and a revision is appended.
    const adminInject = inject;
    const loosen = await adminInject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', payload: { egressPolicy: 'external_allowed', note: '管理员放宽' } });
    assert.equal(loosen.statusCode, 200, loosen.body);
    assert.equal(loosen.json().changed, true);
    assert.equal(loosen.json().policy.egressPolicy, 'external_allowed');
    assert.equal(loosen.json().policy.policyVersion, 2);
    assert.equal(loosen.json().revision.policyVersion, 2);
    assert.equal(loosen.json().revision.note, '管理员放宽');

    // The owner can tighten back; repeating the same policy is a no-op without a version bump.
    const tighten = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: ownH, payload: { egressPolicy: 'internal_only', note: '收紧' } });
    assert.equal(tighten.statusCode, 200);
    assert.equal(tighten.json().changed, true);
    assert.equal(tighten.json().policy.policyVersion, 3);
    const noop = await app.inject({ method: 'PUT', url: '/v1/projects/' + projectId + '/policy', headers: ownH, payload: { egressPolicy: 'internal_only', note: '重复' } });
    assert.equal(noop.statusCode, 200);
    assert.equal(noop.json().changed, false);
    assert.equal(noop.json().policy.policyVersion, 3);
    assert.equal(noop.json().revision.policyVersion, 3);

    const detail = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/policy', headers: revH })).json();
    assert.deepEqual(detail.revisions.map((r) => [r.policyVersion, r.egressPolicy, r.note]), [
      [1, 'internal_only', 'initial'], [2, 'external_allowed', '管理员放宽'], [3, 'internal_only', '收紧'],
    ]);

    // Policy changes appear in the project event feed.
    const events = (await app.inject({ method: 'GET', url: '/v1/projects/' + projectId + '/events?limit=200', headers: ownH })).json().events;
    const changed = events.filter((e) => e.type === 'policy.egress_changed');
    assert.equal(changed.length, 2);
    assert.deepEqual(changed[0].payload, { from: 'internal_only', to: 'external_allowed', policyVersion: 2 });
    assert.deepEqual(changed[1].payload, { from: 'external_allowed', to: 'internal_only', policyVersion: 3 });
  } finally {
    await cleanup();
  }
});

test('egress API: route classification admin flow, allowed routes, quote and confirm blocking', async () => {
  const ctx = await setupAuthedApp();
  const { app, inject, db, cleanup } = ctx;
  try {
    await createUserViaApi(inject, 'alice', { displayName: '爱丽丝' });
    const alice = await loginViaApi(app, 'alice');
    const aliceH = bearer(alice.token);
    const project = (await app.inject({ method: 'POST', url: '/v1/projects', headers: aliceH, payload: { name: '外发项目', budgetLimit: 100 } })).json();
    const pid = project.id;
    const shot = (await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/shots', headers: aliceH, payload: { title: '第一镜' } })).json();

    // Channels: one internal (internal://), one external; zone/url mismatch is rejected.
    const intCh = await createChannel(inject, { name: 'local-vllm', protocol: 'internal_http', baseUrl: 'internal://vllm.local:8000', region: 'cn' });
    assert.equal(intCh.zone, 'internal');
    const extCh = await createChannel(inject, { name: 'xai-video', protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us' });
    assert.equal(extCh.zone, 'external');
    const mismatch = await inject({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'bad-zone', protocol: 'internal_http', baseUrl: 'https://api.example.com', region: 'cn', zone: 'internal', concurrencyLimit: 1, rateLimitPerMinute: 1 } });
    assert.equal(mismatch.statusCode, 400);
    assert.equal(mismatch.json().error.details.code, 'ZONE_URL_MISMATCH');
    const mismatch2 = await inject({ method: 'POST', url: '/v1/admin/channels', payload: { name: 'bad-zone-2', protocol: 'internal_http', baseUrl: 'internal://vllm.local', region: 'cn', zone: 'external', concurrencyLimit: 1, rateLimitPerMinute: 1 } });
    assert.equal(mismatch2.statusCode, 400);
    assert.equal(mismatch2.json().error.details.code, 'ZONE_URL_MISMATCH');

    // Route classification is admin-only.
    const listForbidden = await app.inject({ method: 'GET', url: '/v1/admin/route-classifications', headers: aliceH });
    assert.equal(listForbidden.statusCode, 403);
    const postForbidden = await app.inject({ method: 'POST', url: '/v1/admin/route-classifications', headers: aliceH, payload: { routeId: 'local-image:1:image.generate', channelId: intCh.id, region: 'cn' } });
    assert.equal(postForbidden.statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/route-classifications' })).statusCode, 401);

    // Validation and errors.
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: '', channelId: intCh.id, region: 'cn' } })).statusCode, 400);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'r', channelId: 'missing', region: 'cn' } })).statusCode, 404);
    assert.equal((await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: 'r', channelId: intCh.id, region: '' } })).statusCode, 400);

    const capRoute = 'grok-imagine-video:1.0:video.generate';
    const intRoute = 'local-image:1:image.generate';
    const clsInt = await classify(inject, intRoute, intCh.id, 'cn');
    assert.equal(clsInt.zone, 'internal');
    assert.equal(clsInt.source, 'channel_zone');
    const clsExt = await classify(inject, capRoute, extCh.id, 'us');
    assert.equal(clsExt.zone, 'external');
    const dup = await inject({ method: 'POST', url: '/v1/admin/route-classifications', payload: { routeId: capRoute, channelId: extCh.id, region: 'us' } });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.details.code, 'ROUTE_ALREADY_CLASSIFIED');

    // Listing and filters.
    const all = await inject({ method: 'GET', url: '/v1/admin/route-classifications' });
    assert.equal(all.statusCode, 200);
    assert.equal(all.json().classifications.length, 2);
    assert.deepEqual((await inject({ method: 'GET', url: '/v1/admin/route-classifications?zone=external' })).json().classifications.map((c) => c.id), [clsExt.id]);
    assert.deepEqual((await inject({ method: 'GET', url: '/v1/admin/route-classifications?channelId=' + intCh.id })).json().classifications.map((c) => c.id), [clsInt.id]);
    assert.equal((await inject({ method: 'GET', url: '/v1/admin/route-classifications?zone=moon' })).statusCode, 400);

    // A classified channel's zone/region is frozen through the admin API.
    const freeze = await inject({ method: 'PATCH', url: '/v1/admin/channels/' + extCh.id, payload: { region: 'eu' } });
    assert.equal(freeze.statusCode, 409);
    assert.equal(freeze.json().error.details.code, 'CHANNEL_CLASSIFIED');
    assert.equal((await inject({ method: 'PATCH', url: '/v1/admin/channels/' + extCh.id, payload: { concurrencyLimit: 5 } })).statusCode, 200);

    // Allowed routes for the project (external_allowed) include both.
    const routesExt = await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/routes', headers: aliceH });
    assert.equal(routesExt.statusCode, 200);
    assert.equal(routesExt.json().policy.egressPolicy, 'external_allowed');
    assert.deepEqual(routesExt.json().routes.map((r) => r.id).sort(), [clsExt.id, clsInt.id].sort());
    assert.equal(routesExt.json().routes.find((r) => r.id === clsExt.id).channelName, 'xai-video');
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/routes', headers: bearer('x'.repeat(40)) })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/no-such/routes', headers: aliceH })).statusCode, 404);

    // Quote creation: unclassified route 403; zone mismatch 400; classified OK.
    const unclassified = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/quotes', headers: aliceH,
      payload: { digest: 'd1', rateVersion: 'r1', expiresAt: FUTURE, items: [{ shotId: shot.id, skillId: 'motion', operation: 'video.firstFrame', route: 'unknown-route', zone: 'internal', quantity: 1, unitAmount: 10 }] },
    });
    assert.equal(unclassified.statusCode, 403);
    assert.equal(unclassified.json().error.code, 'FORBIDDEN');
    assert.equal(unclassified.json().error.details.code, 'ROUTE_UNCLASSIFIED');
    const zoneMismatch = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/quotes', headers: aliceH,
      payload: { digest: 'd2', rateVersion: 'r1', expiresAt: FUTURE, items: [{ shotId: shot.id, skillId: 'motion', operation: 'video.firstFrame', route: capRoute, zone: 'internal', quantity: 1, unitAmount: 10 }] },
    });
    assert.equal(zoneMismatch.statusCode, 400);
    assert.equal(zoneMismatch.json().error.details.code, 'ROUTE_ZONE_MISMATCH');

    const externalQuoteRes = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/quotes', headers: aliceH,
      payload: {
        digest: 'd3', rateVersion: 'r1', expiresAt: FUTURE,
        items: [
          { shotId: shot.id, skillId: 'motion', operation: 'video.firstFrame', route: capRoute, zone: 'external', quantity: 1, unitAmount: 30 },
          { shotId: shot.id, skillId: 'image', operation: 'image.generate', route: intRoute, zone: 'internal', quantity: 2, unitAmount: 5 },
        ],
      },
    });
    assert.equal(externalQuoteRes.statusCode, 201, externalQuoteRes.body);
    const externalQuote = externalQuoteRes.json();
    assert.equal(externalQuote.policyVersion, 1);
    assert.equal(externalQuote.totalAmount, 40);
    assert.equal(externalQuote.items.find((i) => i.route === capRoute).routeClassificationId, clsExt.id);
    assert.equal(externalQuote.items.find((i) => i.route === intRoute).routeClassificationId, clsInt.id);

    // Tightening the project to internal_only: allowed routes now only internal; old quote cannot be
    // confirmed (POLICY_CHANGED); quoting an external route is 403 EGRESS_BLOCKED; re-quote internal works.
    const tighten = await app.inject({ method: 'PUT', url: '/v1/projects/' + pid + '/policy', headers: aliceH, payload: { egressPolicy: 'internal_only', note: '切到仅内网' } });
    assert.equal(tighten.statusCode, 200);
    assert.equal(tighten.json().policy.policyVersion, 2);
    const routesInt = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/routes', headers: aliceH })).json();
    assert.equal(routesInt.policy.egressPolicy, 'internal_only');
    assert.deepEqual(routesInt.routes.map((r) => r.id), [clsInt.id]);

    const blockedQuote = await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/quotes', headers: aliceH,
      payload: { digest: 'd4', rateVersion: 'r1', expiresAt: FUTURE, items: [{ shotId: shot.id, skillId: 'motion', operation: 'video.firstFrame', route: capRoute, zone: 'external', quantity: 1, unitAmount: 30 }] },
    });
    assert.equal(blockedQuote.statusCode, 403);
    assert.equal(blockedQuote.json().error.code, 'FORBIDDEN');
    assert.equal(blockedQuote.json().error.details.code, 'EGRESS_BLOCKED');

    const staleConfirm = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/budget/confirm', headers: { ...aliceH, 'idempotency-key': 'eg-confirm-1' }, payload: { quoteId: externalQuote.id } });
    assert.equal(staleConfirm.statusCode, 409);
    assert.equal(staleConfirm.json().error.code, 'CONFLICT');
    assert.equal(staleConfirm.json().error.details.code, 'POLICY_CHANGED');
    assert.equal(staleConfirm.json().error.details.quotePolicyVersion, 1);
    assert.equal(staleConfirm.json().error.details.currentPolicyVersion, 2);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/quotes/' + externalQuote.id, headers: aliceH })).json().status, 'open');
    // Nothing was reserved by the blocked confirmation.
    const budget = (await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/budget', headers: aliceH })).json();
    assert.equal(budget.committed, 0);

    const internalQuote = (await app.inject({
      method: 'POST', url: '/v1/projects/' + pid + '/quotes', headers: aliceH,
      payload: { digest: 'd5', rateVersion: 'r1', expiresAt: FUTURE, items: [{ shotId: shot.id, skillId: 'image', operation: 'image.generate', route: intRoute, zone: 'internal', quantity: 2, unitAmount: 5 }] },
    })).json();
    assert.equal(internalQuote.policyVersion, 2);
    const confirmed = await app.inject({ method: 'POST', url: '/v1/projects/' + pid + '/budget/confirm', headers: { ...aliceH, 'idempotency-key': 'eg-confirm-2' }, payload: { quoteId: internalQuote.id } });
    assert.equal(confirmed.statusCode, 201, confirmed.body);
    assert.equal(confirmed.json().reservation.amount, 10);

    // Disabled channels disappear from allowed routes.
    await inject({ method: 'PATCH', url: '/v1/admin/channels/' + intCh.id, payload: { status: 'disabled' } });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/routes', headers: aliceH })).json().routes.length, 0);
    await inject({ method: 'PATCH', url: '/v1/admin/channels/' + intCh.id, payload: { status: 'active' } });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/projects/' + pid + '/routes', headers: aliceH })).json().routes.length, 1);

    // Schema-level guard: direct SQL cannot store an unclassified or mismatched quote item.
    await db.query("INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, policy_version, expires_at) VALUES ('q-direct', ?, 5, 5, 'd', 'r1', 2, ?)", [pid, FUTURE]);
    await assert.rejects(() => db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, quantity, unit_amount, amount) VALUES ('qi-x', 'q-direct', 's', 'o', 'r', 'internal', 1, 5, 5)"), /route|unclassified/i);
    await assert.rejects(() => db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('qi-y', 'q-direct', 's', 'o', 'r', 'internal', ?, 1, 5, 5)", [clsExt.id]), /route|mismatch/i);
    await db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES ('qi-z', 'q-direct', 's', 'o', ?, 'internal', ?, 1, 5, 5)", [intRoute, clsInt.id]);
  } finally {
    await cleanup();
  }
});

test('egress API: capability gating via HTTP admin routes and channel zone freeze', async () => {
  const ctx = await setupAuthedApp();
  const { app, inject, cleanup } = ctx;
  try {
    await createUserViaApi(inject, 'bob', { displayName: '鲍勃' });
    const bob = await loginViaApi(app, 'bob');
    const bobH = bearer(bob.token);
    const internalProject = (await app.inject({ method: 'POST', url: '/v1/projects', headers: bobH, payload: { name: '内网项目', egressPolicy: 'internal_only' } })).json();
    const extCh = await createChannel(inject, { name: 'ext-ch', protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us' });
    const intCh = await createChannel(inject, { name: 'int-ch', protocol: 'internal_http', baseUrl: 'internal://vllm.local:8000', region: 'cn' });

    // Capability routes exist on the admin API; classification is separate and explicit.
    const capExt = (await inject({
      method: 'POST', url: '/v1/admin/channels/' + extCh.id + '/capabilities',
      payload: { modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us', documentationUrl: 'https://docs.x.ai', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
    })).json();
    const capInt = (await inject({
      method: 'POST', url: '/v1/admin/channels/' + intCh.id + '/capabilities',
      payload: { modelId: 'local-image', modelVersion: '1', operation: 'image.generate', region: 'cn', documentationUrl: 'https://docs.internal', status: 'enabled', lastVerifiedAt: VERIFIED_AT },
    })).json();
    assert.equal(capExt.status, 'enabled');
    assert.equal(capInt.status, 'enabled');

    // Domain-level resolution mirrors the HTTP tests: internal_only project may resolve only classified internal routes.
    const { resolveRouteCapability, routeKeyFor } = await import('../dist/domain/channels.js');
    const { classifyRoute } = await import('../dist/domain/egress.js');
    const adminActor = { userId: ctx.admin.user.id, username: 'admin', displayName: '管理员', instanceRole: 'admin', sessionId: 's', csrfToken: 'c', sessionExpiresAt: FUTURE };
    await classifyRoute(ctx.db, adminActor, { routeId: routeKeyFor('local-image', '1', 'image.generate'), channelId: intCh.id, region: 'cn' });
    await assert.rejects(() => resolveRouteCapability(ctx.db, { projectId: internalProject.id, channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' }), (e) => e.code === 'FORBIDDEN' && e.details.code === 'ROUTE_UNCLASSIFIED');
    await classifyRoute(ctx.db, adminActor, { routeId: routeKeyFor('grok-imagine-video', '1.0', 'video.generate'), channelId: extCh.id, region: 'us' });
    await assert.rejects(() => resolveRouteCapability(ctx.db, { projectId: internalProject.id, channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' }), (e) => e.code === 'FORBIDDEN' && e.details.code === 'EGRESS_BLOCKED');
    const noProject = await resolveRouteCapability(ctx.db, { channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' });
    assert.equal(noProject.capability.id, capExt.id);
    assert.equal(noProject.routeClassification.zone, 'external');
    const ok = await resolveRouteCapability(ctx.db, { projectId: internalProject.id, channelId: intCh.id, modelId: 'local-image', modelVersion: '1', operation: 'image.generate', region: 'cn' });
    assert.equal(ok.capability.id, capInt.id);
    assert.equal(ok.routeClassification.zone, 'internal');

    // HTTP: updating the classified channel's region/zone is 409 CHANNEL_CLASSIFIED.
    const freezeZone = await inject({ method: 'PATCH', url: '/v1/admin/channels/' + intCh.id, payload: { region: 'eu' } });
    assert.equal(freezeZone.statusCode, 409);
    assert.equal(freezeZone.json().error.details.code, 'CHANNEL_CLASSIFIED');
    const freezeUrl = await inject({ method: 'PATCH', url: '/v1/admin/channels/' + intCh.id, payload: { baseUrl: 'https://public.example.com', zone: 'external' } });
    assert.equal(freezeUrl.statusCode, 409);
    assert.equal(freezeUrl.json().error.details.code, 'CHANNEL_CLASSIFIED');

    // Externally allowed project can list both routes and quote external routes.
    const extProject = (await app.inject({ method: 'POST', url: '/v1/projects', headers: bobH, payload: { name: '外网项目' } })).json();
    const allowed = (await app.inject({ method: 'GET', url: '/v1/projects/' + extProject.id + '/routes', headers: bobH })).json();
    assert.equal(allowed.routes.length, 2);
    assert.equal(allowed.routes.some((r) => r.zone === 'external'), true);
  } finally {
    await cleanup();
  }
});
