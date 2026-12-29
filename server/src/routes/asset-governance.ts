import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  finalizeAssetRevision,
  getAssetGovernance,
  listProjectAssetGovernance,
  setRevisionLicense,
} from '../domain/asset-governance.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * P3-03 asset library governance routes: licence (external scope + active/revoked) and the final
 * look revision. Both are append-only ledgers on immutable asset revisions; only a member with
 * content_write (owner or editor) may append a decision, and every member with read may inspect it.
 */
export function registerAssetGovernanceRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/asset-governance', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { assets: await listProjectAssetGovernance(database, projectId) };
  });

  app.get('/v1/projects/:projectId/assets/:assetId/governance', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getAssetGovernance(database, projectId, assetId);
  });

  app.post('/v1/projects/:projectId/assets/:assetId/revisions/:revisionId/license', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, assetId, revisionId } = request.params as { projectId: string; assetId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.scope !== 'string') throw new DomainError('VALIDATION_FAILED', 'scope is required');
    const license = await setRevisionLicense(database, actor, {
      projectId, assetId, revisionId, scope: body.scope,
      ...(body.status === undefined ? {} : { status: body.status as string }),
      ...(body.reason === undefined ? {} : { reason: body.reason as string }),
    });
    reply.code(201);
    return license;
  });

  app.post('/v1/projects/:projectId/assets/:assetId/revisions/:revisionId/finalize', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, assetId, revisionId } = request.params as { projectId: string; assetId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    const finalization = await finalizeAssetRevision(database, actor, {
      projectId, assetId, revisionId,
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    reply.code(201);
    return finalization;
  });
}
