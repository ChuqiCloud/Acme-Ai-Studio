import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { attachActionCardToTranscript, createActionRequest, listActionRequests } from '../domain/agent-actions.js';
import { ensureProjectQcConversation } from '../domain/continuity-qc.js';
import {
  adoptCompareSlot, getCompareSession, listCompareRoutes, listCompareSessions, prepareCompareBatch, rateCompareSlot,
} from '../domain/model-compare.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  return value as Record<string, unknown>;
}

export function registerModelCompareRoutes(app: FastifyInstance, database: Database, _mediaStore?: MediaStore): void {
  app.get('/v1/projects/:projectId/compare-routes', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    return listCompareRoutes(database, actor, projectId, q.kind === 'video' ? 'video' : 'image');
  });

  app.get('/v1/projects/:projectId/model-compares', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return listCompareSessions(database, actor, projectId);
  });

  app.get('/v1/projects/:projectId/model-compares/:sessionId', async (request) => {
    const actor = requireActor(request);
    const { projectId, sessionId } = request.params as { projectId: string; sessionId: string };
    return getCompareSession(database, actor, projectId, sessionId);
  });

  app.post('/v1/projects/:projectId/model-compares', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const b = bodyObject(request.body);
    const res = await prepareCompareBatch(database, actor, projectId, {
      kind: b.kind === 'video' ? 'video' : 'image',
      prompt: String(b.prompt ?? ''),
      negativePrompt: typeof b.negativePrompt === 'string' ? b.negativePrompt : '',
      referenceMediaIds: Array.isArray(b.referenceMediaIds) ? b.referenceMediaIds.map(String) : [],
      ...(typeof b.ratio === 'string' && b.ratio ? { ratio: b.ratio } : {}),
      ...(typeof b.durationSeconds === 'number' ? { durationSeconds: b.durationSeconds } : {}),
      shotId: typeof b.shotId === 'string' ? b.shotId : null,
      models: Array.isArray(b.models) ? b.models.map((m) => {
        const r = m as Record<string, unknown>;
        return { channelId: String(r.channelId ?? ''), modelId: String(r.modelId ?? ''), ...(typeof r.modelVersion === 'string' ? { modelVersion: r.modelVersion } : {}), ...(typeof r.region === 'string' ? { region: r.region } : {}) };
      }) : [],
    }, {
      createActionRequest,
      ensureConversationId: () => ensureProjectQcConversation(database, actor, projectId),
    });
    if (res.session.conversationId) {
      const found = (await listActionRequests(database, actor, res.session.conversationId, 20, [res.actionRequest.id])).find((a) => a.id === res.actionRequest.id);
      if (found) await attachActionCardToTranscript(database, { conversationId: res.session.conversationId, turnId: null, projectId, action: found });
    }
    reply.code(201);
    return res;
  });

  app.post('/v1/projects/:projectId/model-compares/:sessionId/slots/:slotId/rate', async (request) => {
    const actor = requireActor(request);
    const { projectId, sessionId, slotId } = request.params as { projectId: string; sessionId: string; slotId: string };
    const b = bodyObject(request.body);
    return rateCompareSlot(database, actor, projectId, sessionId, slotId, { rating: typeof b.rating === 'number' ? b.rating : null, ...(typeof b.note === 'string' ? { note: b.note } : {}) });
  });

  app.post('/v1/projects/:projectId/model-compares/:sessionId/slots/:slotId/adopt', async (request) => {
    const actor = requireActor(request);
    const { projectId, sessionId, slotId } = request.params as { projectId: string; sessionId: string; slotId: string };
    return adoptCompareSlot(database, actor, projectId, sessionId, slotId);
  });
}
