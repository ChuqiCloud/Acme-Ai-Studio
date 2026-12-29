import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  buildMediaManifest, buildSrt, createCutRevision, getCutRevision, getCutState,
} from '../domain/cut-timeline.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * P3-08 rough cut routes:
 * - GET  /v1/projects/:projectId/cut: latest cut revision plus every past snapshot summary
 * - POST /v1/projects/:projectId/cut/revisions: append the next immutable cut revision
 * - GET  /v1/projects/:projectId/cut/revisions/:revisionId: one past snapshot in full
 * - GET  /v1/projects/:projectId/cut/revisions/:revisionId/srt: SRT rendered from integer frames
 * - GET  /v1/projects/:projectId/cut/revisions/:revisionId/manifest: media manifest of used files
 */
export function registerCutTimelineRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/cut', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return getCutState(database, actor, projectId);
  });

  app.post('/v1/projects/:projectId/cut/revisions', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const revision = await createCutRevision(database, actor, projectId, {
      ...(body.parentRevisionId === undefined ? {} : { parentRevisionId: body.parentRevisionId }),
      ...(body.note === undefined ? {} : { note: body.note }),
      ...(body.fpsNum === undefined ? {} : { fpsNum: body.fpsNum }),
      ...(body.fpsDen === undefined ? {} : { fpsDen: body.fpsDen }),
      clips: body.clips,
      ...(body.cues === undefined ? {} : { cues: body.cues }),
    });
    reply.code(201);
    return revision;
  });

  app.get('/v1/projects/:projectId/cut/revisions/:revisionId', async (request) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getCutRevision(database, projectId, revisionId);
  });

  app.get('/v1/projects/:projectId/cut/revisions/:revisionId/srt', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const revision = await getCutRevision(database, projectId, revisionId);
    const srt = buildSrt(revision);
    reply.header('content-type', 'application/x-subrip; charset=utf-8');
    reply.header('content-disposition', 'attachment; filename="cut-r' + revision.revisionNo + '.srt"');
    return srt;
  });

  app.get('/v1/projects/:projectId/cut/revisions/:revisionId/manifest', async (request) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return buildMediaManifest(database, projectId, revisionId);
  });
}
