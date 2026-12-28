import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  classifyRoute,
  getProjectPolicyDetail,
  listAllowedRoutes,
  listRouteClassifications,
  setProjectPolicy,
} from '../domain/egress.js';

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

/**
 * P1-06 project egress policy and route classification routes.
 *
 * - GET/PUT /v1/projects/:projectId/policy: members with read permission may read the policy and
 *   its revision history; only an instance administrator or the project owner may change it, and
 *   loosening internal_only -> external_allowed requires an instance administrator.
 * - GET /v1/projects/:projectId/routes: routes the project may use right now (classified routes
 *   on active channels filtered by the project's egress policy).
 * - GET/POST /v1/admin/route-classifications: instance administrators classify concrete routes.
 */
export function registerEgressRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/policy', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getProjectPolicyDetail(database, projectId);
  });

  app.put('/v1/projects/:projectId/policy', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    // Instance administrators can adjust policy on any project (e.g. to enforce internal_only);
    // everyone else must be a member; the domain further restricts changes to the project owner.
    if (actor.instanceRole !== 'admin') await requireProjectPermission(database, actor, projectId, 'read');
    const body = bodyObject(request.body);
    const result = await setProjectPolicy(database, actor, {
      projectId,
      egressPolicy: requireString(body.egressPolicy, 'egressPolicy'),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    return { changed: result.changed, policy: result.policy, revision: result.revision };
  });

  app.get('/v1/projects/:projectId/routes', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return listAllowedRoutes(database, projectId);
  });

  app.get('/v1/admin/route-classifications', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    const zone = typeof query.zone === 'string' && query.zone.length > 0 ? query.zone : undefined;
    const channelId = typeof query.channelId === 'string' && query.channelId.length > 0 ? query.channelId : undefined;
    return {
      classifications: await listRouteClassifications(database, {
        ...(zone === undefined ? {} : { zone }),
        ...(channelId === undefined ? {} : { channelId }),
      }),
    };
  });

  app.post('/v1/admin/route-classifications', async (request, reply) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const body = bodyObject(request.body);
    const classification = await classifyRoute(database, actor, {
      routeId: requireString(body.routeId, 'routeId'),
      channelId: requireString(body.channelId, 'channelId'),
      region: requireString(body.region, 'region'),
    });
    reply.code(201);
    return classification;
  });
}
