import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import { getProjectFileContent, getProjectFileStorage } from '../domain/projects.js';
import { getMediaDerivativeWithKey, listMediaDerivatives } from '../domain/media.js';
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
export function registerReviewRoutes(app: FastifyInstance, database: Database, mediaStore?: MediaStore): void {
  // P4-03 single-shot review preview: a reviewer (read permission) can display a ready candidate
  // image without gaining the general original-file download right. Only image candidates are
  // served; when a thumbnail derivative exists it is preferred, otherwise the candidate's own
  // stored image bytes are streamed. Bytes are never cacheable by shared caches.
  app.get('/v1/projects/:projectId/review/candidates/:candidateId/preview', async (request, reply: FastifyReply) => {
    const actor = requireActor(request);
    const { projectId, candidateId } = request.params as { projectId: string; candidateId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const rows = await database.query<{
      id: string; status: string; media_object_id: string | null; file_id: string | null;
      content_type: string | null; checksum: string | null;
    }>(
      'SELECT id, status, media_object_id, file_id, content_type, checksum FROM image_candidate WHERE id = ? AND project_id = ?',
      [candidateId, projectId],
    );
    const candidate = rows.rows[0];
    if (candidate === undefined) {
      throw new DomainError('NOT_FOUND', 'candidate not found in this project', { code: 'CANDIDATE_NOT_FOUND', candidateId });
    }
    if (candidate.status !== 'ready' || candidate.media_object_id === null || candidate.file_id === null) {
      throw new DomainError('NOT_FOUND', 'candidate has no preview yet', { code: 'CANDIDATE_PREVIEW_UNAVAILABLE', candidateId, status: candidate.status });
    }
    // Prefer an explicit immutable thumbnail (it is a preview by contract and needs only read).
    const derivatives = await listMediaDerivatives(database, projectId, candidate.media_object_id);
    const thumb = derivatives.find((d) => d.kind === 'thumbnail');
    if (thumb !== undefined) {
      const derivative = await getMediaDerivativeWithKey(database, projectId, candidate.media_object_id, thumb.id);
      if (mediaStore !== undefined) {
        const stream = await mediaStore.getStream(derivative.storageKey);
        if (stream) {
          reply.header('content-type', derivative.contentType);
          reply.header('x-content-checksum', derivative.checksum);
          reply.header('x-preview-kind', 'thumbnail');
          reply.header('cache-control', 'private, no-store');
          return reply.send(stream);
        }
      }
    }
    const contentType = candidate.content_type ?? 'application/octet-stream';
    if (!contentType.startsWith('image/')) {
      throw new DomainError('NOT_FOUND', 'candidate preview is not an image', { code: 'CANDIDATE_PREVIEW_UNAVAILABLE', candidateId, contentType });
    }
    const stored = await getProjectFileStorage(database, projectId, candidate.file_id);
    if (stored.storageKey !== null && mediaStore !== undefined) {
      const stream = await mediaStore.getStream(stored.storageKey);
      if (!stream) throw new DomainError('NOT_FOUND', 'candidate image is missing from the media store', { candidateId });
      reply.header('content-type', contentType);
      reply.header('x-content-checksum', stored.file.checksum);
      reply.header('x-preview-kind', 'original');
      reply.header('cache-control', 'private, no-store');
      return reply.send(stream);
    }
    const inline = await getProjectFileContent(database, projectId, candidate.file_id);
    reply.header('content-type', inline.contentType);
    reply.header('x-content-checksum', inline.checksum);
    reply.header('x-preview-kind', 'original');
    reply.header('cache-control', 'private, no-store');
    return reply.send(Buffer.from(inline.content));
  });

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
      ...(body.expectedCandidateVersion === undefined ? {} : { expectedCandidateVersion: body.expectedCandidateVersion }),
      ...(body.expectedLatestCandidateVersion === undefined ? {} : { expectedLatestCandidateVersion: body.expectedLatestCandidateVersion }),
      ...(body.clientAnnotationId === undefined ? {} : { clientAnnotationId: body.clientAnnotationId }),
    });
    reply.code(result.replayed ? 200 : 201);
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
      ...(body.expectedCandidateVersion === undefined ? {} : { expectedCandidateVersion: body.expectedCandidateVersion }),
      ...(body.expectedLatestCandidateVersion === undefined ? {} : { expectedLatestCandidateVersion: body.expectedLatestCandidateVersion }),
      ...(body.clientDecisionId === undefined ? {} : { clientDecisionId: body.clientDecisionId }),
    });
    reply.code(result.replayed ? 200 : 201);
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
