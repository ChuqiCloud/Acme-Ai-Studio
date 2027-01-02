import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { getStoryboard, mergeShots, reorderStoryboard, splitShot } from '../domain/storyboard.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  return value as Record<string, unknown>;
}

/**
 * Storyboard three-view routes (卡片 / 表格 / 故事板):
 * - GET  /v1/projects/:projectId/storyboard?episodeId=   ordered shots with thumbnails, bindings and candidate info
 * - PUT  /v1/projects/:projectId/storyboard/reorder       persist episode display order (never touches shot_no)
 * - POST /v1/projects/:projectId/shots/:shotId/split      split a shot at a frame boundary (new shot + lineage)
 * - POST /v1/projects/:projectId/shots/merge              merge >=2 shots into the earliest shot
 */
export function registerStoryboardRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/storyboard', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const episodeId = typeof query.episodeId === 'string' && query.episodeId.trim() ? query.episodeId.trim() : null;
    return getStoryboard(database, actor, projectId, episodeId);
  });

  app.put('/v1/projects/:projectId/storyboard/reorder', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (typeof body.episodeId !== 'string' || !body.episodeId.trim()) throw new DomainError('VALIDATION_FAILED', 'episodeId is required');
    if (!Array.isArray(body.shotIds)) throw new DomainError('VALIDATION_FAILED', 'shotIds must be an array');
    return reorderStoryboard(database, actor, projectId, body.episodeId.trim(), body.shotIds.map((x) => String(x)));
  });

  app.post('/v1/projects/:projectId/shots/:shotId/split', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
    const res = await splitShot(database, actor, projectId, shotId, { ...(body.atFrame === undefined ? {} : { atFrame: Number(body.atFrame) }) });
    reply.code(201);
    return res;
  });

  app.post('/v1/projects/:projectId/shots/merge', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (!Array.isArray(body.shotIds)) throw new DomainError('VALIDATION_FAILED', 'shotIds must be an array');
    return mergeShots(database, actor, projectId, body.shotIds.map((x) => String(x)));
  });
}
