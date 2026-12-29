import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  assignReviewer, createReviewAnnotation, decideReview, getProjectReviewState,
} from '../domain/review.js';
import {
  listNotifications, markAllNotificationsRead, markNotificationRead,
} from '../domain/notifications.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function intQuery(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * P3-10 review routes:
 * - GET  /v1/projects/:projectId/review             whole-project review state (shots, candidates, annotations, decisions)
 * - POST /v1/projects/:projectId/shots/:shotId/review-assignments   assign a reviewer to the exact candidate version
 * - POST /v1/projects/:projectId/review/annotations  append a candidate or cut annotation (optional expectedAdoptionId guard)
 * - POST /v1/projects/:projectId/shots/:shotId/review-decisions     append an approved/rejected decision (stale version -> 409)
 * - GET  /v1/notifications                            the caller's own notifications
 * - POST /v1/notifications/:notificationId/read       mark one read
 * - POST /v1/notifications/read-all                   mark all read
 */
export function registerReviewRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/review', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return getProjectReviewState(database, actor, projectId);
  });

  app.post('/v1/projects/:projectId/shots/:shotId/review-assignments', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    const body = bodyObject(request.body);
    const result = await assignReviewer(database, actor, projectId, shotId, {
      candidateId: body.candidateId,
      assigneeUserId: body.assigneeUserId,
      ...(body.note === undefined ? {} : { note: body.note }),
    });
    reply.code(201);
    return result;
  });

  app.post('/v1/projects/:projectId/review/annotations', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const result = await createReviewAnnotation(database, actor, projectId, {
      scope: body.scope,
      ...(body.shotId === undefined ? {} : { shotId: body.shotId }),
      ...(body.candidateId === undefined ? {} : { candidateId: body.candidateId }),
      ...(body.sourceFrame === undefined ? {} : { sourceFrame: body.sourceFrame }),
      ...(body.cutRevisionId === undefined ? {} : { cutRevisionId: body.cutRevisionId }),
      ...(body.sequenceFrame === undefined ? {} : { sequenceFrame: body.sequenceFrame }),
      body: body.body,
      ...(body.blocking === undefined ? {} : { blocking: body.blocking }),
      ...(body.expectedAdoptionId === undefined ? {} : { expectedAdoptionId: body.expectedAdoptionId }),
    });
    reply.code(201);
    return result;
  });

  app.post('/v1/projects/:projectId/shots/:shotId/review-decisions', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    const body = bodyObject(request.body);
    const result = await decideReview(database, actor, projectId, shotId, {
      candidateId: body.candidateId,
      decision: body.decision,
      ...(body.reason === undefined ? {} : { reason: body.reason }),
      ...(body.expectedAdoptionId === undefined ? {} : { expectedAdoptionId: body.expectedAdoptionId }),
    });
    reply.code(201);
    return result;
  });

  app.get('/v1/notifications', async (request) => {
    const actor = requireActor(request);
    const query = request.query as Record<string, unknown>;
    const unreadOnly = query.unreadOnly === 'true' || query.unreadOnly === '1';
    const limit = intQuery(query.limit);
    return listNotifications(database, actor, {
      unreadOnly,
      ...(limit === undefined ? {} : { limit }),
    });
  });

  app.post('/v1/notifications/:notificationId/read', async (request) => {
    const actor = requireActor(request);
    const { notificationId } = request.params as { notificationId: string };
    return markNotificationRead(database, actor, notificationId);
  });

  app.post('/v1/notifications/read-all', async (request) => {
    const actor = requireActor(request);
    return markAllNotificationsRead(database, actor);
  });
}
