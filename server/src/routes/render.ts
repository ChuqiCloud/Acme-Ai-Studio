import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import { createRender, getRender, getRenderOutputStorage, listRenders, type RenderServiceOptions } from '../domain/render.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

export interface RenderRouteOptions extends RenderServiceOptions {
  mediaStore?: MediaStore;
}

/**
 * P3-09 render routes:
 * - GET  /v1/projects/:projectId/renders: render history with status and report verdict
 * - POST /v1/projects/:projectId/renders: freeze a cut revision, render MP4 or build a project package
 * - GET  /v1/projects/:projectId/renders/:renderId: snapshot, outputs and probe report
 * - GET  /v1/projects/:projectId/renders/:renderId/outputs/:outputId/content: download an output
 */
export function registerRenderRoutes(app: FastifyInstance, database: Database, options: RenderRouteOptions = {}): void {
  app.get('/v1/projects/:projectId/renders', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return listRenders(database, actor, projectId);
  });

  app.post('/v1/projects/:projectId/renders', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const render = await createRender({
      db: database, actor, projectId,
      input: {
        ...(body.revisionId === undefined ? {} : { revisionId: body.revisionId }),
        ...(body.kind === undefined ? {} : { kind: body.kind }),
        ...(body.format === undefined ? {} : { format: body.format }),
        ...(body.width === undefined ? {} : { width: body.width }),
        ...(body.height === undefined ? {} : { height: body.height }),
        ...(body.burnSubtitles === undefined ? {} : { burnSubtitles: body.burnSubtitles }),
      },
      ...(options.mediaStore === undefined ? {} : { mediaStore: options.mediaStore }),
      options,
    });
    reply.code(201);
    return render;
  });

  app.get('/v1/projects/:projectId/renders/:renderId', async (request) => {
    const actor = requireActor(request);
    const { projectId, renderId } = request.params as { projectId: string; renderId: string };
    return getRender(database, actor, projectId, renderId);
  });

  app.get('/v1/projects/:projectId/renders/:renderId/outputs/:outputId/content', async (request, reply: FastifyReply) => {
    const actor = requireActor(request);
    const { projectId, renderId, outputId } = request.params as { projectId: string; renderId: string; outputId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const stored = await getRenderOutputStorage(database, projectId, renderId, outputId);
    if (stored.output.kind === 'mp4' || stored.output.kind === 'package') {
      await requireProjectPermission(database, actor, projectId, 'file_download');
    }
    const stream = options.mediaStore === undefined ? null : await options.mediaStore.getStream(stored.storageKey);
    if (stream === null) throw new DomainError('NOT_FOUND', 'render output content is missing from the media store', { outputId });
    reply.header('content-type', stored.output.contentType);
    reply.header('x-content-checksum', stored.output.checksum);
    reply.header('cache-control', 'private, no-store');
    reply.header('content-disposition', 'attachment; filename="' + stored.output.name.replace(/["\\\r\n]/g, '_') + '"');
    return reply.send(stream);
  });
}
