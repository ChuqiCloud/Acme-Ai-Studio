import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createSqliteDatabase } from '../dist/db/sqlite.js';
import { createPostgresDatabase } from '../dist/db/postgres.js';
import { DomainError } from '../dist/domain/errors.js';
import { hashPassword } from '../dist/domain/identity.js';
import { createSecretBox } from '../dist/secrets.js';
import {
  classifyRoute,
  getProjectPolicy,
  getProjectPolicyDetail,
  listAllowedRoutes,
  listPolicyRevisions,
  listRouteClassifications,
  resolveRouteClassification,
  assertEgressAllowed,
  setProjectPolicy,
} from '../dist/domain/egress.js';
import {
  createCapability,
  createChannel,
  resolveRouteCapability,
  routeKeyFor,
  setCapabilityStatus,
  updateChannel,
} from '../dist/domain/channels.js';
import { createProject, createProjectRecord, listAccessibleProjects, listProjectEvents, putProjectMember } from '../dist/domain/projects.js';
import { confirmQuote, createQuote, getQuoteRecord } from '../dist/domain/budget.js';

const box = createSecretBox(Buffer.alloc(32, 5));

async function makeActor(db, role, id, username) {
  const now = new Date().toISOString();
  await db.query('INSERT INTO app_user (id, username, display_name, password_hash, instance_role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [id, username, username, hashPassword('password-123'), role, 'active', now, now]);
  return { userId: id, username, displayName: username, instanceRole: role, sessionId: 's-' + id, csrfToken: 'csrf-token-123456', sessionExpiresAt: '2099-01-01T00:00:00.000Z' };
}

function isDomain(code, detailsCode) {
  return (error) => error instanceof DomainError && error.code === code && (detailsCode === undefined || (error.details && error.details.code === detailsCode));
}

async function createChannelFixture(db, admin, suffix) {
  const internal = await createChannel(db, admin, box, {
    name: 'internal-vllm-' + suffix, protocol: 'internal_http', baseUrl: 'internal://vllm.local:8000', region: 'cn',
    concurrencyLimit: 2, rateLimitPerMinute: 30,
  });
  const external = await createChannel(db, admin, box, {
    name: 'xai-video-' + suffix, protocol: 'xai_video', baseUrl: 'https://api.x.ai/v1', region: 'us',
    concurrencyLimit: 4, rateLimitPerMinute: 60,
  });
  return { internal, external };
}

async function runEgressContract(db, label, dialect) {
  const admin = await makeActor(db, 'admin', 'u-admin', 'egadmin');
  const owner = await makeActor(db, 'member', 'u-owner', 'egowner');
  const editor = await makeActor(db, 'member', 'u-editor', 'egeditor');
  const outsider = await makeActor(db, 'member', 'u-out', 'egout');
  const channels = await createChannelFixture(db, admin, label);
  const intCh = channels.internal;
  const extCh = channels.external;

  // ---- channel zone rules: internal:// must be internal, http(s):// must be external ----
  assert.equal(intCh.zone, 'internal');
  assert.equal(extCh.zone, 'external');
  await assert.rejects(() => createChannel(db, admin, box, {
    name: 'bad-zone-int-' + label, protocol: 'internal_http', baseUrl: 'https://api.example.com', region: 'cn', zone: 'internal', concurrencyLimit: 1, rateLimitPerMinute: 1,
  }), isDomain('VALIDATION_FAILED', 'ZONE_URL_MISMATCH'));
  await assert.rejects(() => createChannel(db, admin, box, {
    name: 'bad-zone-ext-' + label, protocol: 'internal_http', baseUrl: 'internal://local-model', region: 'cn', zone: 'external', concurrencyLimit: 1, rateLimitPerMinute: 1,
  }), isDomain('VALIDATION_FAILED', 'ZONE_URL_MISMATCH'));
  // Omitted zone is inferred from the fixed address.
  const inferredInternal = await createChannel(db, admin, box, {
    name: 'inferred-int-' + label, protocol: 'mock_vendor', baseUrl: 'internal://worker.local', region: 'cn', concurrencyLimit: 1, rateLimitPerMinute: 1,
  });
  assert.equal(inferredInternal.zone, 'internal');
  const inferredExternal = await createChannel(db, admin, box, {
    name: 'inferred-ext-' + label, protocol: 'mock_vendor', baseUrl: 'https://vendor.example.com', region: 'us', concurrencyLimit: 1, rateLimitPerMinute: 1,
  });
  assert.equal(inferredExternal.zone, 'external');
  // Changing the zone must still agree with the fixed URL.
  await assert.rejects(() => updateChannel(db, admin, inferredExternal.id, { zone: 'internal' }), isDomain('VALIDATION_FAILED', 'ZONE_URL_MISMATCH'));

  // ---- project policy defaults and creation ----
  const pExt = await createProject(db, owner, { name: '外发策略项目', budgetLimit: 100 });
  assert.equal(pExt.egressPolicy, 'external_allowed');
  assert.equal(pExt.policyVersion, 1);
  const pInt = await createProject(db, admin, { name: '仅内网项目', budgetLimit: 100, egressPolicy: 'internal_only' });
  assert.equal(pInt.egressPolicy, 'internal_only');
  assert.equal(pInt.policyVersion, 1);
  await assert.rejects(() => createProject(db, admin, { name: 'bad-policy', egressPolicy: 'moon' }), isDomain('VALIDATION_FAILED'));

  // Listing exposes egress policy and version.
  const listed = (await listAccessibleProjects(db, owner)).find((p) => p.id === pExt.id);
  assert.equal(listed.egressPolicy, 'external_allowed');
  assert.equal(listed.policyVersion, 1);
  // Direct schema defaults + CHECK constraints.
  await db.query("INSERT INTO project (id, name) VALUES ('p-default-" + label + "', '默认策略')");
  const defaultRow = await db.query("SELECT egress_policy, policy_version FROM project WHERE id = ?", ['p-default-' + label]);
  assert.deepEqual({ ...defaultRow.rows[0] }, { egress_policy: 'external_allowed', policy_version: 1 });
  await assert.rejects(() => db.query("INSERT INTO project (id, name, egress_policy) VALUES ('p-badp-" + label + "', 'x', 'moon')"), /check/i);
  await assert.rejects(() => db.query("INSERT INTO project (id, name, policy_version) VALUES ('p-badv-" + label + "', 'x', 0)"), /check/i);

  // A baseline revision is written when the project is created.
  const initialRevisions = await listPolicyRevisions(db, pExt.id);
  assert.equal(initialRevisions.length, 1);
  assert.equal(initialRevisions[0].policyVersion, 1);
  assert.equal(initialRevisions[0].egressPolicy, 'external_allowed');
  assert.equal(initialRevisions[0].note, 'initial');
  assert.equal(initialRevisions[0].actorUserId, owner.userId);
  const detail = await getProjectPolicyDetail(db, pExt.id);
  assert.equal(detail.egressPolicy, 'external_allowed');
  assert.equal(detail.policyVersion, 1);
  assert.equal(detail.revisions.length, 1);
  // createProjectRecord also writes the baseline revision.
  await createProjectRecord(db, { id: 'p-helper-' + label, name: '记录助手项目', ownerUserId: admin.userId });
  const helperRevisions = await listPolicyRevisions(db, 'p-helper-' + label);
  assert.equal(helperRevisions.length, 1);
  assert.equal(helperRevisions[0].note, 'initial');

  // ---- policy change rules ----
  await putProjectMember(db, { projectId: pExt.id, userId: editor.userId, role: 'editor', actorUserId: owner.userId });
  await assert.rejects(() => setProjectPolicy(db, editor, { projectId: pExt.id, egressPolicy: 'internal_only' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => setProjectPolicy(db, outsider, { projectId: pExt.id, egressPolicy: 'internal_only' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => setProjectPolicy(db, owner, { projectId: pExt.id, egressPolicy: 'moon' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => setProjectPolicy(db, owner, { projectId: pExt.id, egressPolicy: 'internal_only', note: 42 }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => setProjectPolicy(db, owner, { projectId: 'no-such-project', egressPolicy: 'internal_only' }), isDomain('NOT_FOUND'));

  // Owner may tighten external_allowed -> internal_only; version bumps and a revision + event are appended.
  const tightened = await setProjectPolicy(db, owner, { projectId: pExt.id, egressPolicy: 'internal_only', note: '客户要求仅内网' });
  assert.equal(tightened.changed, true);
  assert.equal(tightened.policy.egressPolicy, 'internal_only');
  assert.equal(tightened.policy.policyVersion, 2);
  assert.ok(tightened.revision);
  assert.equal(tightened.revision.policyVersion, 2);
  assert.equal(tightened.revision.egressPolicy, 'internal_only');
  assert.equal(tightened.revision.actorUserId, owner.userId);
  assert.equal(tightened.revision.note, '客户要求仅内网');

  // Repeating the current policy is a no-op: no version bump, no extra revision.
  const noop = await setProjectPolicy(db, owner, { projectId: pExt.id, egressPolicy: 'internal_only', note: 'again' });
  assert.equal(noop.changed, false);
  assert.equal(noop.policy.policyVersion, 2);
  assert.equal(noop.revision.policyVersion, 2);
  assert.equal(noop.revision.note, '客户要求仅内网');
  assert.equal((await listPolicyRevisions(db, pExt.id)).length, 2);

  // Owner cannot loosen internal_only back to external_allowed; an instance administrator can.
  await assert.rejects(() => setProjectPolicy(db, owner, { projectId: pExt.id, egressPolicy: 'external_allowed' }), isDomain('FORBIDDEN', 'EGRESS_POLICY_ESCALATION_REQUIRES_ADMIN'));
  assert.equal((await getProjectPolicy(db, pExt.id)).policyVersion, 2);
  assert.equal((await getProjectPolicy(db, pExt.id)).egressPolicy, 'internal_only');
  const loosened = await setProjectPolicy(db, admin, { projectId: pExt.id, egressPolicy: 'external_allowed', note: '管理员批准恢复外发' });
  assert.equal(loosened.changed, true);
  assert.equal(loosened.policy.egressPolicy, 'external_allowed');
  assert.equal(loosened.policy.policyVersion, 3);
  assert.equal(loosened.revision.actorUserId, admin.userId);
  // Admin can also tighten a project they are not a member of.
  const adminTighten = await setProjectPolicy(db, admin, { projectId: pExt.id, egressPolicy: 'internal_only', note: '管理员收紧' });
  assert.equal(adminTighten.policy.policyVersion, 4);
  // Restore external_allowed for subsequent quote tests (admin).
  const restored = await setProjectPolicy(db, admin, { projectId: pExt.id, egressPolicy: 'external_allowed', note: 'restore' });
  assert.equal(restored.policy.policyVersion, 5);

  const revisions = await listPolicyRevisions(db, pExt.id);
  assert.deepEqual(revisions.map((r) => [r.policyVersion, r.egressPolicy]), [
    [1, 'external_allowed'], [2, 'internal_only'], [3, 'external_allowed'], [4, 'internal_only'], [5, 'external_allowed'],
  ]);
  // Project events record policy changes.
  const events = await listProjectEvents(db, { projectId: pExt.id, limit: 200 });
  const policyEvents = events.events.filter((e) => e.type === 'policy.egress_changed');
  assert.equal(policyEvents.length, 4);
  assert.deepEqual(policyEvents[0].payload, { from: 'external_allowed', to: 'internal_only', policyVersion: 2 });
  assert.deepEqual(policyEvents[1].payload, { from: 'internal_only', to: 'external_allowed', policyVersion: 3 });
  assert.equal(policyEvents[0].actorUserId, owner.userId);

  // Revisions are append-only and version-unique on both drivers.
  await assert.rejects(() => db.query('UPDATE project_policy_revision SET egress_policy = ? WHERE project_id = ?', ['external_allowed', pExt.id]), /append-only/i);
  await assert.rejects(() => db.query('DELETE FROM project_policy_revision WHERE project_id = ?', [pExt.id]), /append-only/i);
  await assert.rejects(() => db.query('INSERT INTO project_policy_revision (project_id, policy_version, egress_policy) VALUES (?, 2, ?)', [pExt.id, 'external_allowed']), /unique|duplicate|append-only/i);
  await assert.rejects(() => db.query('INSERT INTO project_policy_revision (project_id, policy_version, egress_policy) VALUES (?, 0, ?)', [pExt.id, 'external_allowed']), /check/i);
  await assert.rejects(() => db.query('INSERT INTO project_policy_revision (project_id, policy_version, egress_policy) VALUES (?, 99, ?)', [pExt.id, 'moon']), /check/i);
  if (dialect === 'sqlite') {
    await assert.rejects(() => db.query('INSERT OR REPLACE INTO project_policy_revision (project_id, policy_version, egress_policy) VALUES (?, 2, ?)', [pExt.id, 'external_allowed']), /append-only/i);
  } else {
    await assert.rejects(() => db.query('INSERT INTO project_policy_revision (project_id, policy_version, egress_policy) VALUES (?, 2, ?) ON CONFLICT (project_id, policy_version) DO UPDATE SET egress_policy = EXCLUDED.egress_policy', [pExt.id, 'external_allowed']), /append-only/i);
    await assert.rejects(() => db.query('TRUNCATE project_policy_revision'), /append-only/i);
  }
  assert.equal((await listPolicyRevisions(db, pExt.id)).length, 5);
  assert.equal((await getProjectPolicy(db, pExt.id)).policyVersion, 5);

  // ---- route classification ----
  const capKey = routeKeyFor('grok-imagine-video', '1.0', 'video.generate');
  const capKeyInt = routeKeyFor('local-image', '1', 'image.generate');
  assert.equal(capKey, 'grok-imagine-video:1.0:video.generate');

  await assert.rejects(() => classifyRoute(db, owner, { routeId: capKey, channelId: extCh.id, region: 'us' }), isDomain('FORBIDDEN'));
  await assert.rejects(() => classifyRoute(db, admin, { routeId: '', channelId: extCh.id, region: 'us' }), isDomain('VALIDATION_FAILED'));
  await assert.rejects(() => classifyRoute(db, admin, { routeId: capKey, channelId: 'no-such-channel', region: 'us' }), isDomain('NOT_FOUND'));
  await assert.rejects(() => classifyRoute(db, admin, { routeId: capKey, channelId: extCh.id, region: '   ' }), isDomain('VALIDATION_FAILED'));

  const clsExt = await classifyRoute(db, admin, { routeId: capKey, channelId: extCh.id, region: 'us' });
  assert.equal(clsExt.routeId, capKey);
  assert.equal(clsExt.channelId, extCh.id);
  assert.equal(clsExt.region, 'us');
  assert.equal(clsExt.zone, 'external');
  assert.equal(clsExt.source, 'channel_zone');
  assert.equal(clsExt.classifiedBy, admin.userId);
  assert.ok(clsExt.id);
  // Duplicate classification is rejected.
  await assert.rejects(() => classifyRoute(db, admin, { routeId: capKey, channelId: extCh.id, region: 'us' }), isDomain('CONFLICT', 'ROUTE_ALREADY_CLASSIFIED'));
  const clsInt = await classifyRoute(db, admin, { routeId: capKeyInt, channelId: intCh.id, region: 'cn' });
  assert.equal(clsInt.zone, 'internal');
  assert.equal(clsInt.source, 'channel_zone');

  // A channel referenced by a classification has its zone and region frozen.
  await assert.rejects(() => updateChannel(db, admin, extCh.id, { region: 'eu' }), isDomain('CONFLICT', 'CHANNEL_CLASSIFIED'));
  // Moving a classified channel's zone is also frozen (and the URL/zone rule is checked first).
  await assert.rejects(() => updateChannel(db, admin, extCh.id, { zone: 'internal' }), isDomain('VALIDATION_FAILED', 'ZONE_URL_MISMATCH'));
  await assert.rejects(() => updateChannel(db, admin, extCh.id, { baseUrl: 'internal://moved', zone: 'internal' }), isDomain('CONFLICT', 'CHANNEL_CLASSIFIED'));
  await assert.rejects(() => updateChannel(db, admin, extCh.id, { region: 'eu' }), isDomain('CONFLICT', 'CHANNEL_CLASSIFIED'));
  const renamed = await updateChannel(db, admin, extCh.id, { concurrencyLimit: 9 });
  assert.equal(renamed.concurrencyLimit, 9);
  assert.equal(renamed.region, 'us');

  // Classifications are immutable at the schema level.
  await assert.rejects(() => db.query('UPDATE route_classification SET zone = ? WHERE id = ?', ['internal', clsExt.id]), /immutable/i);
  await assert.rejects(() => db.query('DELETE FROM route_classification WHERE id = ?', [clsExt.id]), /immutable/i);
  await assert.rejects(() => db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES (?, ?, ?, ?, ?)', ['rc-dup', capKey, extCh.id, 'us', 'external']), /unique|duplicate|immutable/i);
  await assert.rejects(() => db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES (?, ?, ?, ?, ?)', ['rc-bad-zone', 'r-x', extCh.id, 'us', 'moon']), /check/i);
  await assert.rejects(() => db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone, source) VALUES (?, ?, ?, ?, ?, ?)', ['rc-bad-src', 'r-y', extCh.id, 'us', 'external', 'manual']), /check/i);
  await assert.rejects(() => db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES (?, ?, ?, ?, ?)', ['rc-bad-fk', 'r-z', 'missing-channel', 'us', 'external']), /foreign key/i);
  if (dialect === 'sqlite') {
    await assert.rejects(() => db.query('INSERT OR REPLACE INTO route_classification (id, route_id, channel_id, region, zone) VALUES (?, ?, ?, ?, ?)', [clsExt.id, capKey, extCh.id, 'us', 'internal']), /immutable/i);
    await assert.rejects(() => db.query('INSERT OR REPLACE INTO route_classification (id, route_id, channel_id, region, zone) VALUES (?, ?, ?, ?, ?)', ['rc-replace-2', capKey, extCh.id, 'us', 'internal']), /immutable/i);
  } else {
    await assert.rejects(() => db.query('INSERT INTO route_classification (id, route_id, channel_id, region, zone) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET zone = EXCLUDED.zone', [clsExt.id, capKey, extCh.id, 'us', 'internal']), /immutable/i);
    await assert.rejects(() => db.query('TRUNCATE route_classification'), /immutable|cannot truncate/i);
  }
  const survived = await db.query('SELECT zone FROM route_classification WHERE id = ?', [clsExt.id]);
  assert.equal(survived.rows[0].zone, 'external');

  // Listing/filtering classifications.
  const allCls = await listRouteClassifications(db);
  assert.ok(allCls.some((c) => c.id === clsExt.id) && allCls.some((c) => c.id === clsInt.id));
  assert.equal((await listRouteClassifications(db, { zone: 'internal' })).every((c) => c.zone === 'internal'), true);
  assert.ok((await listRouteClassifications(db, { channelId: extCh.id })).every((c) => c.channelId === extCh.id));
  await assert.rejects(() => listRouteClassifications(db, { zone: 'moon' }), isDomain('VALIDATION_FAILED'));

  // ---- resolveRouteClassification: unknown routes are forbidden; internal_only blocks external ----
  await assert.rejects(() => resolveRouteClassification(db, { projectId: pInt.id, routeId: 'never-classified' }), isDomain('FORBIDDEN', 'ROUTE_UNCLASSIFIED'));
  await assert.rejects(() => resolveRouteClassification(db, { projectId: 'no-such', routeId: capKey }), isDomain('NOT_FOUND'));
  await assert.rejects(() => resolveRouteClassification(db, { projectId: pInt.id, routeId: capKey }), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));
  const resolvedInt = await resolveRouteClassification(db, { projectId: pInt.id, routeId: capKeyInt });
  assert.equal(resolvedInt.classification.id, clsInt.id);
  assert.equal(resolvedInt.policy.egressPolicy, 'internal_only');
  const resolvedExtAllowed = await resolveRouteClassification(db, { projectId: pExt.id, routeId: capKey });
  assert.equal(resolvedExtAllowed.classification.zone, 'external');
  // assertEgressAllowed is the shared guard.
  assert.throws(() => assertEgressAllowed({ projectId: pInt.id, egressPolicy: 'internal_only', policyVersion: 1, updatedAt: '' }, clsExt), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));

  // Ambiguity: one route id classified on two channels is rejected until channelId/region disambiguate.
  const ambiguousRoute = 'shared-route-' + label;
  const ambInt = await classifyRoute(db, admin, { routeId: ambiguousRoute, channelId: intCh.id, region: 'cn' });
  const ambExt = await classifyRoute(db, admin, { routeId: ambiguousRoute, channelId: extCh.id, region: 'us' });
  await assert.rejects(() => resolveRouteClassification(db, { projectId: pExt.id, routeId: ambiguousRoute }), isDomain('VALIDATION_FAILED', 'ROUTE_AMBIGUOUS'));
  const ambResolved = await resolveRouteClassification(db, { projectId: pExt.id, routeId: ambiguousRoute, channelId: extCh.id, region: 'us' });
  assert.equal(ambResolved.classification.id, ambExt.id);
  await assert.rejects(() => resolveRouteClassification(db, { projectId: pInt.id, routeId: ambiguousRoute, channelId: extCh.id, region: 'us' }), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));
  const ambInternal = await resolveRouteClassification(db, { projectId: pInt.id, routeId: ambiguousRoute, channelId: intCh.id, region: 'cn' });
  assert.equal(ambInternal.classification.id, ambInt.id);

  // ---- capabilities: unclassified root route blocked; zone mismatch blocked; policy enforced ----
  const verifiedAt = '2026-12-28T10:00:00.000Z';
  const extCap = await createCapability(db, admin, extCh.id, {
    modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us',
    documentationUrl: 'https://docs.x.ai/video', status: 'pending_verification',
  });
  const extCapUnclassified = await createCapability(db, admin, extCh.id, {
    modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.extend', region: 'us',
    documentationUrl: 'https://docs.x.ai/video', status: 'pending_verification',
  });
  await setCapabilityStatus(db, admin, extCap.id, { status: 'enabled', lastVerifiedAt: verifiedAt });
  await setCapabilityStatus(db, admin, extCapUnclassified.id, { status: 'enabled', lastVerifiedAt: verifiedAt });
  const intCap = await createCapability(db, admin, intCh.id, {
    modelId: 'local-image', modelVersion: '1', operation: 'image.generate', region: 'cn',
    documentationUrl: 'https://docs.internal/image', status: 'pending_verification',
  });
  await setCapabilityStatus(db, admin, intCap.id, { status: 'enabled', lastVerifiedAt: verifiedAt });

  // Unclassified capability route: never resolvable, regardless of policy.
  await assert.rejects(() => resolveRouteCapability(db, { channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.extend', region: 'us' }), isDomain('FORBIDDEN', 'ROUTE_UNCLASSIFIED'));

  // Classified external route: allowed for external_allowed, blocked for internal_only.
  const resolvedExt = await resolveRouteCapability(db, { channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' });
  assert.equal(resolvedExt.capability.id, extCap.id);
  assert.equal(resolvedExt.routeClassification.id, clsExt.id);
  assert.equal(resolvedExt.routeClassification.zone, 'external');
  await assert.rejects(() => resolveRouteCapability(db, { projectId: pInt.id, channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' }), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));
  const resolvedExtForExtProject = await resolveRouteCapability(db, { projectId: pExt.id, channelId: extCh.id, modelId: 'grok-imagine-video', modelVersion: '1.0', operation: 'video.generate', region: 'us' });
  assert.equal(resolvedExtForExtProject.routeClassification.zone, 'external');
  // Classified internal route: allowed for the internal-only project too.
  const resolvedCapInt = await resolveRouteCapability(db, { projectId: pInt.id, channelId: intCh.id, modelId: 'local-image', modelVersion: '1', operation: 'image.generate', region: 'cn' });
  assert.equal(resolvedCapInt.capability.id, intCap.id);
  assert.equal(resolvedCapInt.routeClassification.id, clsInt.id);
  assert.equal(resolvedCapInt.routeClassification.zone, 'internal');

  // If the channel zone is altered behind the classification, resolution refuses with a conflict.
  await db.query("UPDATE provider_channel SET zone = 'external' WHERE id = ?", [intCh.id]);
  await assert.rejects(() => resolveRouteCapability(db, { projectId: pInt.id, channelId: intCh.id, modelId: 'local-image', modelVersion: '1', operation: 'image.generate', region: 'cn' }), isDomain('CONFLICT', 'ROUTE_ZONE_MISMATCH'));
  // listAllowedRoutes never returns a classification whose zone disagrees with its channel.
  const brokenRoutes = await listAllowedRoutes(db, pInt.id);
  assert.equal(brokenRoutes.routes.some((r) => r.channelId === intCh.id), false);
  await db.query("UPDATE provider_channel SET zone = 'internal' WHERE id = ?", [intCh.id]);

  // ---- listAllowedRoutes filters by policy and channel status ----
  const extAllowed = await listAllowedRoutes(db, pExt.id);
  assert.equal(extAllowed.policy.egressPolicy, 'external_allowed');
  assert.ok(extAllowed.routes.some((r) => r.id === clsExt.id && r.zone === 'external' && r.channelName === extCh.name && r.protocol === 'xai_video' && r.channelStatus === 'active'));
  assert.ok(extAllowed.routes.some((r) => r.id === clsInt.id && r.zone === 'internal'));
  const intAllowed = await listAllowedRoutes(db, pInt.id);
  assert.equal(intAllowed.policy.egressPolicy, 'internal_only');
  assert.ok(intAllowed.routes.length > 0);
  assert.equal(intAllowed.routes.every((r) => r.zone === 'internal'), true);
  assert.equal(intAllowed.routes.some((r) => r.id === clsExt.id), false);
  // Disabled channels drop out of the allowed list; internal_only still sees only internal routes.
  await updateChannel(db, admin, extCh.id, { status: 'disabled' });
  const afterDisable = await listAllowedRoutes(db, pExt.id);
  assert.equal(afterDisable.routes.some((r) => r.channelId === extCh.id), false);
  await updateChannel(db, admin, extCh.id, { status: 'active' });
  assert.ok((await listAllowedRoutes(db, pExt.id)).routes.some((r) => r.id === clsExt.id));
  await assert.rejects(() => listAllowedRoutes(db, 'no-such-project'), isDomain('NOT_FOUND'));

  // ---- quotes: classified route required; internal_only blocks; policy version binds confirmation ----
  const future = '2099-01-01T00:00:00.000Z';
  // Internal-only project: external route blocked, unclassified blocked, zone mismatch blocked, internal route allowed.
  await assert.rejects(() => createQuote(db, {
    projectId: pInt.id, digest: 'd-int-ext', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'motion', operation: 'video.generate', route: capKey, zone: 'external', quantity: 1, unitAmount: 10 }],
  }), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));
  await assert.rejects(() => createQuote(db, {
    projectId: pInt.id, digest: 'd-int-unknown', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'motion', operation: 'video.generate', route: 'mystery-route', zone: 'internal', quantity: 1, unitAmount: 10 }],
  }), isDomain('FORBIDDEN', 'ROUTE_UNCLASSIFIED'));
  await assert.rejects(() => createQuote(db, {
    projectId: pInt.id, digest: 'd-int-zone', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'motion', operation: 'video.generate', route: capKey, zone: 'internal', quantity: 1, unitAmount: 10 }],
  }), isDomain('VALIDATION_FAILED', 'ROUTE_ZONE_MISMATCH'));
  await assert.rejects(() => createQuote(db, {
    projectId: pExt.id, digest: 'd-amb', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'motion', operation: 'video.generate', route: ambiguousRoute, zone: 'internal', quantity: 1, unitAmount: 10 }],
  }), isDomain('VALIDATION_FAILED', 'ROUTE_AMBIGUOUS'));
  const qInt = await createQuote(db, {
    projectId: pInt.id, digest: 'd-int-ok', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'image', operation: 'image.generate', route: capKeyInt, zone: 'internal', quantity: 2, unitAmount: 5 }],
  });
  assert.equal(qInt.policyVersion, 1);
  assert.equal(qInt.items[0].routeClassificationId, clsInt.id);
  // Ambiguous route id works when channelId and region disambiguate.
  const qAmb = await createQuote(db, {
    projectId: pInt.id, digest: 'd-int-amb-ok', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'image', operation: 'image.generate', route: ambiguousRoute, channelId: intCh.id, region: 'cn', zone: 'internal', quantity: 1, unitAmount: 5 }],
  });
  assert.equal(qAmb.items[0].routeClassificationId, ambInt.id);
  const confirmedInt = await confirmQuote(db, { projectId: pInt.id, quoteId: qInt.id, idempotencyKey: 'eg-int-1' });
  assert.equal(confirmedInt.replayed, false);
  assert.equal(confirmedInt.reservation.amount, 10);

  // External-allowed project: quote binds the current policy version (5). Tightening the policy
  // invalidates the old quote on confirmation; re-quoting an internal route succeeds.
  const qExt = await createQuote(db, {
    projectId: pExt.id, digest: 'd-ext-1', rateVersion: 'r1', expiresAt: future,
    items: [
      { skillId: 'motion', operation: 'video.generate', route: capKey, zone: 'external', quantity: 1, unitAmount: 15 },
      { skillId: 'image', operation: 'image.generate', route: capKeyInt, zone: 'internal', quantity: 1, unitAmount: 5 },
    ],
  });
  assert.equal(qExt.policyVersion, 5);
  assert.equal(qExt.totalAmount, 20);
  assert.ok(qExt.items.every((i) => i.routeClassificationId));
  const tightenAgain = await setProjectPolicy(db, owner, { projectId: pExt.id, egressPolicy: 'internal_only', note: '确认前收紧' });
  assert.equal(tightenAgain.policy.policyVersion, 6);
  await assert.rejects(() => confirmQuote(db, { projectId: pExt.id, quoteId: qExt.id, idempotencyKey: 'eg-ext-old' }), (e) => e instanceof DomainError && e.code === 'CONFLICT' && e.details && e.details.code === 'POLICY_CHANGED' && e.details.quotePolicyVersion === 5 && e.details.currentPolicyVersion === 6 && e.details.egressPolicy === 'internal_only');
  assert.equal((await getQuoteRecord(db, qExt.id)).status, 'open', label + ': blocked confirmation leaves the quote open');
  // The old quote can never be confirmed; a fresh quote on internal routes succeeds.
  await assert.rejects(() => createQuote(db, {
    projectId: pExt.id, digest: 'd-ext-2', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'motion', operation: 'video.generate', route: capKey, zone: 'external', quantity: 1, unitAmount: 15 }],
  }), isDomain('FORBIDDEN', 'EGRESS_BLOCKED'));
  const qExt2 = await createQuote(db, {
    projectId: pExt.id, digest: 'd-ext-2', rateVersion: 'r1', expiresAt: future,
    items: [{ skillId: 'image', operation: 'image.generate', route: capKeyInt, zone: 'internal', quantity: 1, unitAmount: 5 }],
  });
  assert.equal(qExt2.policyVersion, 6);
  const confirmedExt2 = await confirmQuote(db, { projectId: pExt.id, quoteId: qExt2.id, idempotencyKey: 'eg-ext-new' });
  assert.equal(confirmedExt2.replayed, false);
  assert.equal(confirmedExt2.reservation.amount, 5);

  // ---- quote_item schema trigger: classified route required and zone must match ----
  await db.query("INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, policy_version, expires_at) VALUES (?, ?, 10, 10, 'd-sql', 'r1', 1, ?)", ['q-sql-' + label, pExt.id, future]);
  await assert.rejects(() => db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, quantity, unit_amount, amount) VALUES (?, ?, 's', 'o', 'r', 'internal', 1, 10, 10)", ['qi-null-' + label, 'q-sql-' + label]), /route|unclassified/i);
  await assert.rejects(() => db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES (?, ?, 's', 'o', 'r', 'internal', ?, 1, 10, 10)", ['qi-mismatch-' + label, 'q-sql-' + label, clsExt.id]), /route|mismatch/i);
  await assert.rejects(() => db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES (?, ?, 's', 'o', 'r', 'internal', ?, 1, 10, 10)", ['qi-missing-cls-' + label, 'q-sql-' + label, 'no-such-cls']), /route|foreign key|mismatch/i);
  await db.query("INSERT INTO quote_item (id, quote_id, skill_id, operation, route, zone, route_classification_id, quantity, unit_amount, amount) VALUES (?, ?, 's', 'o', ?, 'internal', ?, 1, 10, 10)", ['qi-ok-' + label, 'q-sql-' + label, capKeyInt, clsInt.id]);
  await assert.rejects(() => db.query("UPDATE quote_item SET zone = 'external' WHERE id = ?", ['qi-ok-' + label]), /route|mismatch/i);
  const qiRow = await db.query('SELECT zone, route_classification_id FROM quote_item WHERE id = ?', ['qi-ok-' + label]);
  assert.deepEqual({ ...qiRow.rows[0] }, { zone: 'internal', route_classification_id: clsInt.id });

  // Policy detail and revisions for the internal-only project remain readable.
  const pIntDetail = await getProjectPolicyDetail(db, pInt.id);
  assert.equal(pIntDetail.egressPolicy, 'internal_only');
  assert.equal(pIntDetail.revisions.length, 1);
}

test('sqlite: P1-06 project egress policy and route classification contract (local default driver)', async () => {
  const db = createSqliteDatabase(':memory:');
  try {
    await db.migrate();
    await runEgressContract(db, 'sqlite', 'sqlite');
  } finally {
    await db.close();
  }
});

const pgUrl = process.env.DATABASE_URL && !/^sqlite:/i.test(process.env.DATABASE_URL) ? process.env.DATABASE_URL : undefined;
test('postgres: P1-06 project egress policy and route classification contract (online / CI driver)', { skip: !pgUrl }, async () => {
  const url = pgUrl;
  const schema = 'acme_egress_' + randomUUID().replace(/-/g, '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: url });
  await admin.query('CREATE SCHEMA ' + schema);
  const db = createPostgresDatabase(url, { options: '-c search_path=' + schema });
  try {
    await db.migrate();
    await runEgressContract(db, 'postgres', 'postgres');
  } finally {
    await db.close();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  }
});
