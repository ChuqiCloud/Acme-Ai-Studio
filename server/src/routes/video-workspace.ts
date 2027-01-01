/**
 * In-page video studio routes for「视频制作」and「视频编辑」.
 */
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  listVideoCapabilitiesForProject,
  listVideoTakes,
  submitVideoTake,
} from '../domain/video-workspace.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

export function registerVideoWorkspaceRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/video-capabilities', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return listVideoCapabilitiesForProject(database, actor, projectId);
  });

  app.get('/v1/projects/:projectId/video-takes', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const shotId = typeof query.shotId === 'string' && query.shotId.trim() ? query.shotId.trim() : undefined;
    const limit = query.limit !== undefined ? Number.parseInt(String(query.limit), 10) : undefined;
    if (limit !== undefined && !Number.isFinite(limit)) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer');
    return listVideoTakes(database, actor, projectId, {
      ...(shotId !== undefined ? { shotId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
  });

  app.post('/v1/projects/:projectId/video-generations', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const result = await submitVideoTake(database, actor, projectId, {
      prompt: typeof body.prompt === 'string' ? body.prompt : '',
      ...(typeof body.channelId === 'string' ? { channelId: body.channelId } : {}),
      ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
      ...(typeof body.modelVersion === 'string' ? { modelVersion: body.modelVersion } : {}),
      ...(typeof body.region === 'string' ? { region: body.region } : {}),
      ...(body.durationSeconds !== undefined ? { durationSeconds: Number(body.durationSeconds) } : {}),
      ...(typeof (body.ratio ?? body.aspectRatio) === 'string' ? { ratio: String(body.ratio ?? body.aspectRatio) } : {}),
      ...(typeof body.shotId === 'string' ? { shotId: body.shotId } : {}),
      ...(typeof body.firstFrameMediaId === 'string' ? { firstFrameMediaId: body.firstFrameMediaId } : {}),
      ...(typeof body.clientRequestId === 'string' ? { clientRequestId: body.clientRequestId } : {}),
    });
    reply.code(result.replayed ? 200 : 201);
    return result;
  });
}
