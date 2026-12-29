import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import { requireProjectPermission } from '../domain/projects.js';
import { confirmFrozenQuoteBatch, readBatchConfirmation } from '../domain/batch-confirm.js';
import { requoteFrozenQuote } from '../domain/frozen-quote.js';
import { verifyDispatch } from '../domain/dispatch.js';
import { dispatchBatch, readBatchProgress, listBatches, cancelBatch, settleBatchNode } from '../domain/batch-run.js';
import {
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
  type ImportSkillInput,
} from '../domain/skills.js';
import { compileSkillPlan, type ShotOverrideInput } from '../domain/skill-compile.js';
import { checkFrozenQuoteFreshness, freezeSkillQuote, readFrozenQuote } from '../domain/frozen-quote.js';
import { listBatchLineage, listSkillCandidates, adoptAssetCandidate, getArtifactImpact } from '../domain/artifact-lineage.js';
import { listSkillPresets, saveSkillPreset } from '../domain/skill-presets.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' is required');
  return value;
}

function optionalObject(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function parseImportBody(body: Record<string, unknown>): ImportSkillInput {
  const manifest = optionalObject(body.manifest, 'manifest');
  return {
    ...(typeof body.packageId === 'string' ? { packageId: body.packageId } : {}),
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    version: requireString(body.version, 'version'),
    ...(typeof body.title === 'string' ? { title: body.title } : {}),
    ...(typeof body.description === 'string' ? { description: body.description } : {}),
    kind: requireString(body.kind, 'kind'),
    ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
    ...(Array.isArray(body.tools) ? { tools: body.tools as string[] } : {}),
    ...(Array.isArray(body.requires) ? { requires: body.requires as string[] } : {}),
    ...(Array.isArray(body.provides) ? { provides: body.provides as string[] } : {}),
    ...(Array.isArray(body.permissions) ? { permissions: body.permissions as string[] } : {}),
    ...(body.steps === undefined ? {} : { steps: body.steps }),
    ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
    ...(typeof body.source === 'string' ? { source: body.source } : {}),
    ...(typeof body.license === 'string' ? { license: body.license } : {}),
    ...(typeof body.contentHash === 'string' ? { contentHash: body.contentHash } : {}),
    ...(manifest === undefined ? {} : { manifest }),
    ...(typeof body.status === 'string' ? { status: body.status } : {}),
  };
}

/**
 * P1-09 Skill registry routes.
 *
 * Instance administrator only:
 *   GET/POST /v1/admin/skills/import, GET /v1/admin/skills, GET /v1/admin/skills/{releaseId},
 *   POST /v1/admin/skills/{releaseId}/status, GET /v1/admin/skills/{releaseId}/audit,
 *   GET/POST /v1/admin/skill-grants, POST /v1/admin/skill-grants/revoke,
 *   GET/POST /v1/admin/skill-pins, DELETE /v1/admin/skill-pins/{projectId}/{packageId}.
 * Project members (read permission):
 *   GET /v1/projects/{projectId}/skills, GET /v1/projects/{projectId}/skills/{packageId}.
 */
export function registerSkillRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/admin/skills', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    return {
      releases: await listSkillReleases(database, {
        ...(typeof query.packageId === 'string' && query.packageId.length > 0 ? { packageId: query.packageId } : {}),
        ...(typeof query.status === 'string' && query.status.length > 0 ? { status: query.status } : {}),
        ...(typeof query.origin === 'string' && query.origin.length > 0 ? { origin: query.origin } : {}),
      }),
    };
  });

  app.post('/v1/admin/skills/import', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const release = await importSkillRelease(database, actor, parseImportBody(bodyObject(request.body)));
    reply.code(201);
    return release;
  });

  app.get('/v1/admin/skills/:releaseId', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { releaseId } = request.params as { releaseId: string };
    return getSkillRelease(database, releaseId);
  });

  app.post('/v1/admin/skills/:releaseId/status', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { releaseId } = request.params as { releaseId: string };
    const body = bodyObject(request.body);
    return setSkillReleaseStatus(database, actor, {
      releaseId,
      status: requireString(body.status, 'status'),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
  });

  app.get('/v1/admin/skills/:releaseId/audit', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { releaseId } = request.params as { releaseId: string };
    await getSkillRelease(database, releaseId);
    return { audit: await listSkillAudit(database, { releaseId }) };
  });

  app.get('/v1/admin/skill-grants', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    return {
      grants: await listSkillGrants(database, {
        ...(typeof query.projectId === 'string' && query.projectId.length > 0 ? { projectId: query.projectId } : {}),
        ...(typeof query.releaseId === 'string' && query.releaseId.length > 0 ? { releaseId: query.releaseId } : {}),
      }),
    };
  });

  app.post('/v1/admin/skill-grants', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    const result = await grantSkillToProject(database, actor, {
      projectId: requireString(body.projectId, 'projectId'),
      releaseId: requireString(body.releaseId, 'releaseId'),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    if (result.changed) reply.code(201);
    return result;
  });

  app.post('/v1/admin/skill-grants/revoke', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    return revokeSkillGrant(database, actor, {
      projectId: requireString(body.projectId, 'projectId'),
      releaseId: requireString(body.releaseId, 'releaseId'),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
  });

  app.get('/v1/admin/skill-pins', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    const projectId = typeof query.projectId === 'string' && query.projectId.length > 0 ? query.projectId : undefined;
    if (projectId === undefined) throw new DomainError('VALIDATION_FAILED', 'projectId query parameter is required');
    return { pins: await listSkillPins(database, projectId) };
  });

  app.post('/v1/admin/skill-pins', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    const result = await pinSkillRelease(database, actor, {
      projectId: requireString(body.projectId, 'projectId'),
      releaseId: requireString(body.releaseId, 'releaseId'),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    if (result.changed) reply.code(201);
    return result;
  });

  app.delete('/v1/admin/skill-pins/:projectId/:packageId', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { projectId, packageId } = request.params as { projectId: string; packageId: string };
    const query = request.query as Record<string, unknown>;
    return unpinSkillRelease(database, actor, {
      projectId, packageId,
      ...(typeof query.note === 'string' ? { note: query.note } : {}),
    });
  });

  app.get('/v1/projects/:projectId/skills', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const listed = await listProjectSkills(database, actor, projectId);
    const presets = await listSkillPresets(database, actor, projectId);
    return { ...listed, presets: presets.presets, builtinPresets: presets.builtin };
  });

  // P3-11: project skill presets are immutable revisions; saving always appends a new version.
  app.get('/v1/projects/:projectId/skill-presets', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return listSkillPresets(database, actor, projectId);
  });

  app.post('/v1/projects/:projectId/skill-presets', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const overrides = optionalObject(body.overrides, 'overrides');
    const params = optionalObject(body.params, 'params');
    const scope = optionalObject(body.scope, 'scope');
    if (body.packageIds !== undefined && !Array.isArray(body.packageIds)) throw new DomainError('VALIDATION_FAILED', 'packageIds must be an array');
    const packageIds = Array.isArray(body.packageIds) ? body.packageIds.filter((v): v is string => typeof v === 'string') : undefined;
    const lockedAssets = Array.isArray(body.lockedAssets) ? body.lockedAssets.filter((v): v is string => typeof v === 'string') : undefined;
    const result = await saveSkillPreset(database, actor, {
      projectId,
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.basePreset === 'string' ? { basePreset: body.basePreset } : {}),
      ...(typeof body.baseVersion === 'number' ? { baseVersion: body.baseVersion } : {}),
      ...(packageIds === undefined ? {} : { packageIds }),
      ...(overrides === undefined ? {} : { overrides }),
      ...(params === undefined ? {} : { params }),
      ...(scope === undefined ? {} : { scope }),
      ...(lockedAssets === undefined ? {} : { lockedAssets }),
      ...(body.stopPoint === null || typeof body.stopPoint === 'string' ? { stopPoint: body.stopPoint } : {}),
    });
    reply.code(result.merged ? 200 : 201);
    return result;
  });

  // P3-11: candidate list, adoption and lineage/impact.
  app.get('/v1/projects/:projectId/asset-candidates', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const candidates = await listSkillCandidates(database, actor, projectId, {
      ...(typeof query.batchId === 'string' && query.batchId.length > 0 ? { batchId: query.batchId } : {}),
      ...(typeof query.slot === 'string' && query.slot.length > 0 ? { slot: query.slot } : {}),
    });
    return { candidates };
  });

  app.post('/v1/projects/:projectId/asset-candidates/:artifactId/adopt', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    const body = bodyObject(request.body);
    const assetId = requireString(body.assetId, 'assetId');
    if (body.role !== undefined && typeof body.role !== 'string') throw new DomainError('VALIDATION_FAILED', 'role must be a string');
    const adopted = await adoptAssetCandidate(database, actor, {
      projectId, artifactId, assetId,
      ...(typeof body.role === 'string' ? { role: body.role as 'original' | 'reference' | 'proxy' } : {}),
      ...(typeof body.label === 'string' ? { label: body.label } : {}),
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
    });
    reply.code(201);
    return adopted;
  });

  app.get('/v1/projects/:projectId/batches/:batchId/lineage', async (request) => {
    const actor = requireActor(request);
    const { projectId, batchId } = request.params as { projectId: string; batchId: string };
    return { batchId, artifacts: await listBatchLineage(database, actor, projectId, batchId) };
  });

  app.get('/v1/artifacts/:artifactId/impact', async (request) => {
    const actor = requireActor(request);
    const { artifactId } = request.params as { artifactId: string };
    const query = request.query as Record<string, unknown>;
    return getArtifactImpact(database, actor, {
      artifactId,
      ...(typeof query.projectId === 'string' && query.projectId.length > 0 ? { projectId: query.projectId } : {}),
    });
  });

  app.post('/v1/projects/:projectId/skill-plans', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const body = bodyObject(request.body);
    if (!Array.isArray(body.packageIds)) throw new DomainError('VALIDATION_FAILED', 'packageIds must be an array of skill package ids');
    const packageIds = body.packageIds.filter((v): v is string => typeof v === 'string');
    if (body.shotIds !== undefined && !Array.isArray(body.shotIds)) throw new DomainError('VALIDATION_FAILED', 'shotIds must be an array of shot ids');
    const shotIds = Array.isArray(body.shotIds) ? body.shotIds.filter((v): v is string => typeof v === 'string') : undefined;
    const versions = optionalObject(body.versions, 'versions');
    const externalInputs = optionalObject(body.externalInputs, 'externalInputs');
    const shotOverrides = optionalObject(body.shotOverrides, 'shotOverrides') as Record<string, ShotOverrideInput> | undefined;
    const versionEntries: Record<string, string> = {};
    for (const [key, value] of Object.entries(versions ?? {})) {
      if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', 'versions values must be strings');
      versionEntries[key] = value;
    }
    const assetEntries: Record<string, string> = {};
    for (const [key, value] of Object.entries(externalInputs ?? {})) {
      if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', 'externalInputs values must be strings');
      assetEntries[key] = value;
    }
    return compileSkillPlan(database, actor, {
      projectId,
      packageIds,
      ...(shotIds === undefined ? {} : { shotIds }),
      ...(Object.keys(versionEntries).length === 0 ? {} : { versions: versionEntries }),
      ...(Object.keys(assetEntries).length === 0 ? {} : { externalInputs: assetEntries }),
      ...(shotOverrides === undefined ? {} : { shotOverrides }),
      ...(typeof body.scriptRevisionId === 'string' ? { scriptRevisionId: body.scriptRevisionId } : {}),
      ...(body.maxNodes === undefined ? {} : { maxNodes: body.maxNodes as number }),
    });
  });

  app.post('/v1/projects/:projectId/skill-quotes', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (!Array.isArray(body.packageIds)) throw new DomainError('VALIDATION_FAILED', 'packageIds must be an array of skill package ids');
    const packageIds = body.packageIds.filter((v): v is string => typeof v === 'string');
    if (body.shotIds !== undefined && !Array.isArray(body.shotIds)) throw new DomainError('VALIDATION_FAILED', 'shotIds must be an array of shot ids');
    const shotIds = Array.isArray(body.shotIds) ? body.shotIds.filter((v): v is string => typeof v === 'string') : undefined;
    const versions = optionalObject(body.versions, 'versions');
    const externalInputs = optionalObject(body.externalInputs, 'externalInputs');
    const shotOverrides = optionalObject(body.shotOverrides, 'shotOverrides') as Record<string, ShotOverrideInput> | undefined;
    const versionEntries: Record<string, string> = {};
    for (const [key, value] of Object.entries(versions ?? {})) {
      if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', 'versions values must be strings');
      versionEntries[key] = value;
    }
    const assetEntries: Record<string, string> = {};
    for (const [key, value] of Object.entries(externalInputs ?? {})) {
      if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', 'externalInputs values must be strings');
      assetEntries[key] = value;
    }
    const quote = await freezeSkillQuote(database, actor, {
      projectId,
      packageIds,
      ...(shotIds === undefined ? {} : { shotIds }),
      ...(Object.keys(versionEntries).length === 0 ? {} : { versions: versionEntries }),
      ...(Object.keys(assetEntries).length === 0 ? {} : { externalInputs: assetEntries }),
      ...(shotOverrides === undefined ? {} : { shotOverrides }),
      ...(typeof body.scriptRevisionId === 'string' ? { scriptRevisionId: body.scriptRevisionId } : {}),
      ...(body.ttlMinutes === undefined ? {} : { ttlMinutes: body.ttlMinutes as number }),
      ...(body.bufferBps === undefined ? {} : { bufferBps: body.bufferBps as number }),
      ...(body.maxNodes === undefined ? {} : { maxNodes: body.maxNodes as number }),
    });
    reply.code(201);
    return quote;
  });

  app.get('/v1/projects/:projectId/skill-quotes/:quoteId', async (request) => {
    const actor = requireActor(request);
    const { projectId, quoteId } = request.params as { projectId: string; quoteId: string };
    await requireProjectPermission(database, actor, projectId, 'budget_view');
    const quote = await readFrozenQuote(database, actor, quoteId);
    if (quote.projectId !== projectId) throw new DomainError('NOT_FOUND', 'quote not found in this project', { quoteId, projectId });
    return quote;
  });

  app.get('/v1/projects/:projectId/skill-quotes/:quoteId/freshness', async (request) => {
    const actor = requireActor(request);
    const { projectId, quoteId } = request.params as { projectId: string; quoteId: string };
    await requireProjectPermission(database, actor, projectId, 'budget_view');
    const report = await checkFrozenQuoteFreshness(database, actor, quoteId);
    if (report.projectId !== projectId) throw new DomainError('NOT_FOUND', 'quote not found in this project', { quoteId, projectId });
    return report;
  });

  app.post('/v1/projects/:projectId/skill-quotes/:quoteId/requote', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, quoteId } = request.params as { projectId: string; quoteId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    const quote = await requoteFrozenQuote(database, actor, {
      projectId,
      quoteId,
      ...(body.ttlMinutes === undefined ? {} : { ttlMinutes: body.ttlMinutes as number }),
    });
    reply.code(201);
    return quote;
  });

  app.post('/v1/projects/:projectId/skill-quotes/:quoteId/confirm', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, quoteId } = request.params as { projectId: string; quoteId: string };
    await requireProjectPermission(database, actor, projectId, 'budget_confirm');
    const body = bodyObject(request.body);
    const raw = request.headers['idempotency-key'] ?? body.idempotencyKey;
    const headerKey = Array.isArray(raw) ? raw[0] : raw;
    if (typeof headerKey !== 'string' || headerKey.trim().length === 0 || headerKey.length > 200) {
      throw new DomainError('VALIDATION_FAILED', 'Idempotency-Key header is required', { code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    if (body.note !== undefined && typeof body.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'note must be a string');
    const result = await confirmFrozenQuoteBatch(database, actor, {
      projectId,
      quoteId,
      idempotencyKey: headerKey.trim(),
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    });
    reply.code(result.replayed ? 200 : 201);
    return result;
  });

  app.get('/v1/projects/:projectId/batch-confirmations/:idempotencyKey', async (request) => {
    const actor = requireActor(request);
    const { projectId, idempotencyKey } = request.params as { projectId: string; idempotencyKey: string };
    await requireProjectPermission(database, actor, projectId, 'budget_view');
    return readBatchConfirmation(database, actor, projectId, idempotencyKey);
  });

  // P2-12: what a worker may submit right now for a confirmed batch, and what it must hold.
  app.get('/v1/projects/:projectId/skill-quotes/:quoteId/dispatch', async (request) => {
    const actor = requireActor(request);
    const { projectId, quoteId } = request.params as { projectId: string; quoteId: string };
    const query = request.query as Record<string, unknown>;
    await requireProjectPermission(database, actor, projectId, 'read');
    return verifyDispatch(database, actor, {
      projectId, quoteId,
      ...(typeof query.reservationId === 'string' && query.reservationId.length > 0 ? { reservationId: query.reservationId } : {}),
    });
  });

  // P2-07: a confirmed quote becomes one batch whose nodes progress in dependency order.
  app.post('/v1/projects/:projectId/skill-quotes/:quoteId/batch', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, quoteId } = request.params as { projectId: string; quoteId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    const result = await dispatchBatch(database, actor, {
      projectId, quoteId,
      ...(body.maxNodes === undefined ? {} : { maxNodes: body.maxNodes as number }),
    });
    reply.code(result.created ? 201 : 200);
    const { created: _created, ...progress } = result;
    void _created;
    return progress;
  });

  app.get('/v1/projects/:projectId/batches', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { batches: await listBatches(database, actor, projectId) };
  });

  app.get('/v1/projects/:projectId/batches/:batchId', async (request) => {
    const actor = requireActor(request);
    const { projectId, batchId } = request.params as { projectId: string; batchId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return readBatchProgress(database, projectId, batchId);
  });

  app.post('/v1/projects/:projectId/batches/:batchId/cancel', async (request) => {
    const actor = requireActor(request);
    const { projectId, batchId } = request.params as { projectId: string; batchId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    const exclude = Array.isArray(body.excludeNodeKeys) ? (body.excludeNodeKeys as unknown[]).filter((v): v is string => typeof v === 'string') : undefined;
    return cancelBatch(database, actor, { projectId, batchId, ...(exclude === undefined ? {} : { excludeNodeKeys: exclude }) });
  });

  app.post('/v1/projects/:projectId/batches/:batchId/nodes/:nodeKey/settle', async (request) => {
    const actor = requireActor(request);
    const { projectId, batchId, nodeKey } = request.params as { projectId: string; batchId: string; nodeKey: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    return settleBatchNode(database, {
      projectId, batchId, nodeKey,
      state: body.state as 'succeeded' | 'failed',
      ...(body.resultRef === undefined ? {} : { resultRef: body.resultRef as string | null }),
      ...(body.resultChecksum === undefined ? {} : { resultChecksum: body.resultChecksum as string | null }),
      ...(body.errorCode === undefined ? {} : { errorCode: body.errorCode as string | null }),
    });
  });

  app.get('/v1/projects/:projectId/skills/:packageId', async (request) => {
    const actor = requireActor(request);
    const { projectId, packageId } = request.params as { projectId: string; packageId: string };
    const query = request.query as Record<string, unknown>;
    await requireProjectPermission(database, actor, projectId, 'read');
    const version = typeof query.version === 'string' && query.version.length > 0 ? query.version : undefined;
    return resolveEffectiveSkill(database, {
      projectId, packageId,
      ...(version === undefined ? {} : { version }),
    });
  });
}
