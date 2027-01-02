import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { requireProjectPermission } from '../domain/projects.js';
import { readShotImageRefs, saveShotImageRefRecord } from '../domain/image-refs.js';

/**
 * Image workspace references:
 * - GET  /v1/projects/:projectId/image-refs?shotId=   first/last/reference refs + reference library
 * - POST /v1/projects/:projectId/image-refs          save a generated image as first frame / last frame / reference / library
 */
export function registerImageRefRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/image-refs', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const shotId = typeof query.shotId === 'string' && query.shotId.trim() ? query.shotId.trim() : undefined;
    return readShotImageRefs(database, projectId, shotId);
  });

  app.post('/v1/projects/:projectId/image-refs', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body : {}) as Record<string, unknown>;
    const res = await saveShotImageRefRecord(database, actor, projectId, {
      shotId: typeof body.shotId === 'string' ? body.shotId : null,
      slot: String(body.slot ?? 'reference'),
      mediaObjectId: String(body.mediaObjectId ?? ''),
      ...(typeof body.fileId === 'string' ? { fileId: body.fileId } : {}),
      ...(typeof body.label === 'string' ? { label: body.label } : {}),
      ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
    });
    reply.code(201);
    return res;
  });
}
