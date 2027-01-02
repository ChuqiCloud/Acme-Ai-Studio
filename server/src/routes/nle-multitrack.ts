import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  addTrackItem, deleteTrackItem, getNleTimeline, naturalLanguageEditCut, updateTrackItem, upsertClipTransform, upsertTrackMix,
} from '../domain/nle-multitrack.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  return value as Record<string, unknown>;
}

/**
 * Multi-track NLE routes:
 * - GET    /v1/projects/:projectId/nle?revisionId=               full multi-track state (items + transforms + mix)
 * - POST   /v1/projects/:projectId/nle/items                     add overlay/voiceover/music/sfx item
 * - PATCH  /v1/projects/:projectId/nle/items/:itemId             update item timing/volume/position/etc.
 * - DELETE /v1/projects/:projectId/nle/items/:itemId             remove item
 * - PUT    /v1/projects/:projectId/nle/clips/:clipId/transform   per-clip volume/scale/fade transform
 * - PUT    /v1/projects/:projectId/nle/mix                       mix settings (统一对白音量, 音乐音量, 转场)
 * - POST   /v1/projects/:projectId/nle/nl-edit                   natural-language edit preview (apply:false) or save new revision (apply:true)
 */
export function registerNleMultitrackRoutes(app: FastifyInstance, database: Database, _mediaStore?: MediaStore): void {
  app.get('/v1/projects/:projectId/nle', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    return getNleTimeline(database, actor, projectId, q.revisionId || undefined);
  });

  app.post('/v1/projects/:projectId/nle/items', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const res = await addTrackItem(database, actor, projectId, bodyObject(request.body));
    reply.code(201);
    return res;
  });

  app.patch('/v1/projects/:projectId/nle/items/:itemId', async (request) => {
    const actor = requireActor(request);
    const { projectId, itemId } = request.params as { projectId: string; itemId: string };
    return updateTrackItem(database, actor, projectId, itemId, bodyObject(request.body));
  });

  app.delete('/v1/projects/:projectId/nle/items/:itemId', async (request) => {
    const actor = requireActor(request);
    const { projectId, itemId } = request.params as { projectId: string; itemId: string };
    return deleteTrackItem(database, actor, projectId, itemId);
  });

  app.put('/v1/projects/:projectId/nle/clips/:clipId/transform', async (request) => {
    const actor = requireActor(request);
    const { projectId, clipId } = request.params as { projectId: string; clipId: string };
    const b = bodyObject(request.body);
    return upsertClipTransform(database, actor, projectId, clipId, b as never);
  });

  app.put('/v1/projects/:projectId/nle/mix', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const b = bodyObject(request.body);
    const revisionId = typeof b.revisionId === 'string' ? b.revisionId : undefined;
    const { revisionId: _rid, ...patch } = b;
    return upsertTrackMix(database, actor, projectId, patch as never, revisionId ?? null);
  });

  app.post('/v1/projects/:projectId/nle/nl-edit', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const b = bodyObject(request.body);
    if (typeof b.instruction !== 'string' || !b.instruction.trim()) throw new DomainError('VALIDATION_FAILED', 'instruction 不能为空');
    return naturalLanguageEditCut(database, actor, projectId, {
      instruction: b.instruction.trim(),
      revisionId: typeof b.revisionId === 'string' ? b.revisionId : null,
      apply: b.apply === true,
    });
  });
}
