import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  createRepairPlan,
  getRepairPlan,
  getSettingCard,
  listArtifactVersions,
  listAssetLocks,
  listRepairPlans,
  lockAssetRevision,
  previewAssetImpact,
  unlockAsset,
} from '../domain/continuity.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function queryString(query: Record<string, unknown>, key: string): string | undefined {
  const value = query[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * P3-13 continuity routes: setting card, continuity/impact preview, locked asset ledger, partial
 * repair plans and artifact version history. Every response is derived from frozen records; the
 * client names ids only and never supplies prices, prompts or bindings.
 */
export function registerContinuityRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/assets/:assetId/setting-card', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    return getSettingCard(database, actor, projectId, assetId);
  });

  app.get('/v1/projects/:projectId/assets/:assetId/impact', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    const query = request.query as Record<string, unknown>;
    const revisionId = queryString(query, 'revisionId');
    return previewAssetImpact(database, actor, {
      projectId, assetId,
      ...(revisionId === undefined ? {} : { assetRevisionId: revisionId }),
    });
  });

  app.get('/v1/projects/:projectId/asset-locks', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const assetId = queryString(query, 'assetId');
    return { locks: await listAssetLocks(database, projectId, assetId) };
  });

  app.post('/v1/projects/:projectId/assets/:assetId/lock', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    const body = bodyObject(request.body);
    if (typeof body.revisionId !== 'string' || body.revisionId.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'revisionId is required');
    }
    const lock = await lockAssetRevision(database, actor, {
      projectId, assetId, assetRevisionId: body.revisionId,
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    });
    reply.code(201);
    return lock;
  });

  app.post('/v1/projects/:projectId/assets/:assetId/unlock', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    const body = bodyObject(request.body);
    const result = await unlockAsset(database, actor, {
      projectId, assetId,
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    });
    reply.code(201);
    return result;
  });

  app.get('/v1/projects/:projectId/repair-plans', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return { plans: await listRepairPlans(database, actor, projectId) };
  });

  app.post('/v1/projects/:projectId/repair-plans', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (body.sourceKind !== 'asset_revision' && body.sourceKind !== 'artifact') {
      throw new DomainError('VALIDATION_FAILED', 'sourceKind must be asset_revision or artifact');
    }
    if (typeof body.sourceId !== 'string' || body.sourceId.length === 0) {
      throw new DomainError('VALIDATION_FAILED', 'sourceId is required');
    }
    if (!Array.isArray(body.selectedNodeKeys)) {
      throw new DomainError('VALIDATION_FAILED', 'selectedNodeKeys must be an array');
    }
    const selectedNodeKeys = body.selectedNodeKeys.filter((v): v is string => typeof v === 'string');
    const plan = await createRepairPlan(database, actor, {
      projectId,
      sourceKind: body.sourceKind,
      sourceId: body.sourceId,
      selectedNodeKeys,
      ...(typeof body.baseQuoteId === 'string' && body.baseQuoteId.length > 0 ? { baseQuoteId: body.baseQuoteId } : {}),
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      ...(typeof body.ttlMinutes === 'number' ? { ttlMinutes: body.ttlMinutes } : {}),
    });
    reply.code(201);
    return plan;
  });

  app.get('/v1/projects/:projectId/repair-plans/:planId', async (request) => {
    const actor = requireActor(request);
    const { projectId, planId } = request.params as { projectId: string; planId: string };
    return getRepairPlan(database, actor, projectId, planId);
  });

  app.get('/v1/projects/:projectId/artifact-versions', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const nodeKey = queryString(query, 'nodeKey');
    const shotId = queryString(query, 'shotId');
    return {
      versions: await listArtifactVersions(database, actor, projectId, {
        ...(nodeKey === undefined ? {} : { nodeKey }),
        ...(shotId === undefined ? {} : { shotId }),
      }),
    };
  });
}
