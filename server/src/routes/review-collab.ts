import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { Actor } from '../domain/identity.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  addAnnotationReply, compareCutVersions, createRepairRequest, getProjectReviewStateWithCollab,
  getVideoReviewView, listAnnotationReplies, listRepairRequests, setAnnotationResolution, updateRepairRequestStatus,
} from '../domain/review-collab.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * Review collaboration routes (审片协作增强):
 * - GET  /v1/projects/:projectId/review/collab                      extended review state (resolution + replies + repair requests)
 * - POST /v1/projects/:projectId/review/annotations/:annotationId/resolution   set open/in_progress/resolved/wont_fix
 * - GET  /v1/projects/:projectId/review/annotations/:annotationId/replies      list replies
 * - POST /v1/projects/:projectId/review/annotations/:annotationId/replies      append a reply
 * - GET  /v1/projects/:projectId/review/repair-requests             list repair requests
 * - POST /v1/projects/:projectId/review/repair-requests             create a repair request from an annotation/finding
 * - PATCH /v1/projects/:projectId/review/repair-requests/:repairId  update repair request status
 * - GET  /v1/projects/:projectId/review/video-view                  video-centric review payload for a cut revision
 * - GET  /v1/projects/:projectId/review/compare                     compare two cut revisions
 */
export function registerReviewCollabRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/review/collab', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return getProjectReviewStateWithCollab(database, actor, projectId);
  });

  app.post('/v1/projects/:projectId/review/annotations/:annotationId/resolution', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId, annotationId } = request.params as { projectId: string; annotationId: string };
    const body = bodyObject(request.body);
    return setAnnotationResolution(database, actor, projectId, annotationId, {
      status: String(body.status ?? ''),
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    });
  });

  app.get('/v1/projects/:projectId/review/annotations/:annotationId/replies', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId, annotationId } = request.params as { projectId: string; annotationId: string };
    return listAnnotationReplies(database, actor, projectId, annotationId);
  });

  app.post('/v1/projects/:projectId/review/annotations/:annotationId/replies', async (request, reply) => {
    const actor: Actor = requireActor(request);
    const { projectId, annotationId } = request.params as { projectId: string; annotationId: string };
    const body = bodyObject(request.body);
    const res = await addAnnotationReply(database, actor, projectId, annotationId, {
      body: String(body.body ?? ''),
      ...(typeof body.clientReplyId === 'string' ? { clientReplyId: body.clientReplyId } : {}),
    });
    reply.code(201);
    return res;
  });

  app.get('/v1/projects/:projectId/review/repair-requests', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    return listRepairRequests(database, actor, projectId, {
      ...(q.shotId ? { shotId: q.shotId } : {}), ...(q.limit ? { limit: Number.parseInt(q.limit, 10) || 100 } : {}),
    });
  });

  app.post('/v1/projects/:projectId/review/repair-requests', async (request, reply) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (typeof body.shotId !== 'string' || !body.shotId.trim()) throw new DomainError('VALIDATION_FAILED', 'shotId is required', { field: 'shotId' });
    const res = await createRepairRequest(database, actor, projectId, {
      shotId: body.shotId.trim(),
      ...(typeof body.annotationId === 'string' && body.annotationId ? { annotationId: body.annotationId } : {}),
      ...(typeof body.findingId === 'string' && body.findingId ? { findingId: body.findingId } : {}),
      ...(typeof body.cutRevisionId === 'string' && body.cutRevisionId ? { cutRevisionId: body.cutRevisionId } : {}),
      ...(typeof body.sequenceFrame === 'number' ? { sequenceFrame: body.sequenceFrame } : {}),
      body: String(body.body ?? ''),
      ...(body.autoDispatch === true ? { autoDispatch: true } : {}),
    });
    reply.code(201);
    return res;
  });

  app.patch('/v1/projects/:projectId/review/repair-requests/:repairId', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId, repairId } = request.params as { projectId: string; repairId: string };
    const body = bodyObject(request.body);
    return updateRepairRequestStatus(database, actor, projectId, repairId, {
      ...(typeof body.status === 'string' ? { status: body.status } : {}),
      ...(body.actionRequestId !== undefined ? { actionRequestId: body.actionRequestId as string | null } : {}),
      ...(body.conversationId !== undefined ? { conversationId: body.conversationId as string | null } : {}),
    });
  });

  app.get('/v1/projects/:projectId/review/video-view', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    return getVideoReviewView(database, actor, projectId, q.revisionId || undefined);
  });

  app.get('/v1/projects/:projectId/review/compare', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    if (!q.baseRevisionId || !q.targetRevisionId) throw new DomainError('VALIDATION_FAILED', 'baseRevisionId and targetRevisionId are required');
    return compareCutVersions(database, actor, projectId, q.baseRevisionId, q.targetRevisionId);
  });
}
