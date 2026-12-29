import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { adoptShotCandidate, getShotAdoptionState, listProShots } from '../domain/shot-adoption.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * P3-07 professional mode routes:
 * - GET  /v1/projects/:projectId/pro-shots: every shot with linked generations, candidates and pointer
 * - GET  /v1/projects/:projectId/shots/:shotId/adoption: one shot's pointer and append-only history
 * - POST /v1/projects/:projectId/shots/:shotId/adoption: adopt a ready candidate (appends a pointer row)
 */
export function registerShotAdoptionRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/pro-shots', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return listProShots(database, actor, projectId);
  });

  app.get('/v1/projects/:projectId/shots/:shotId/adoption', async (request) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    await (await import('../domain/projects.js')).requireProjectPermission(database, actor, projectId, 'read');
    return getShotAdoptionState(database, projectId, shotId);
  });

  app.post('/v1/projects/:projectId/shots/:shotId/adoption', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    const body = bodyObject(request.body);
    const result = await adoptShotCandidate(database, actor, projectId, shotId, {
      candidateId: body.candidateId,
      ...(body.note === undefined ? {} : { note: body.note }),
      ...(body.expectedAdoptionId === undefined ? {} : { expectedAdoptionId: body.expectedAdoptionId }),
    });
    reply.code(201);
    return result;
  });
}
