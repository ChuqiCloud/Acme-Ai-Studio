import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from '../domain/identity.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  CONTINUITY_CATEGORIES, CONTINUITY_CATEGORY_LABELS, FINDING_STATUSES,
  getContinuityRun, listContinuityRuns, listFindings, preExportCheck, runContinuityCheck, updateFindingAction,
} from '../domain/continuity-qc.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * Continuity QC (AI 穿帮检查) routes:
 * - POST /v1/projects/:projectId/continuity/checks            run a check (anchor shot / episode / timeline)
 * - GET  /v1/projects/:projectId/continuity/checks            recent runs with findings + capability info
 * - GET  /v1/projects/:projectId/continuity/checks/:runId     one run with findings
 * - GET  /v1/projects/:projectId/continuity/findings          list findings (filter status/shotId)
 * - POST /v1/projects/:projectId/continuity/findings/:findingId/actions   repair | story_intent | ignore | resolve | reopen
 * - GET  /v1/projects/:projectId/pre-export-check             local pre-export check for a cut revision
 */
export interface ContinuityRouteOptions {
  secretBox?: SecretBox;
  mediaStore?: MediaStore;
  planningStreamFn?: import('@earendil-works/pi-agent-core').StreamFn;
  visionStreamFn?: (model: unknown, context: unknown, options?: unknown) => unknown;
}

export function registerContinuityQcRoutes(app: FastifyInstance, database: Database, options: ContinuityRouteOptions = {}): void {
  app.post('/v1/projects/:projectId/continuity/checks', async (request, reply) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (!options.secretBox) throw new DomainError('CONFLICT', '服务端密钥盒未就绪，无法调用视觉模型做穿帮检查', { code: 'SECRET_BOX_UNAVAILABLE' });
    const scope = body.scope === 'episode' ? 'episode' : body.scope === 'timeline' ? 'timeline' : 'anchor';
    const result = await runContinuityCheck(database, options.secretBox, actor, {
      projectId,
      scope,
      ...(typeof body.shotId === 'string' && body.shotId ? { shotId: body.shotId } : {}),
      ...(typeof body.episodeId === 'string' ? { episodeId: body.episodeId } : {}),
      ...(typeof body.cutRevisionId === 'string' && body.cutRevisionId ? { cutRevisionId: body.cutRevisionId } : {}),
      mode: body.mode === 'rule_only' ? 'rule_only' : 'auto',
      ...(typeof body.modelId === 'string' && body.modelId ? { modelId: body.modelId } : {}),
      ...(typeof body.maxPairs === 'number' ? { maxPairs: body.maxPairs } : {}),
      ...(options.visionStreamFn ? { visionStreamFn: options.visionStreamFn as never } : {}),
      ...(options.mediaStore ? { mediaStore: options.mediaStore } : {}),
    });
    reply.code(result.status === 'failed' ? 200 : 201);
    return result;
  });

  app.get('/v1/projects/:projectId/continuity/checks', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const limit = q.limit ? Number.parseInt(q.limit, 10) : 10;
    const runs = await listContinuityRuns(database, actor, projectId, Number.isFinite(limit) ? limit : 10);
    return { ...runs, categories: CONTINUITY_CATEGORIES, categoryLabels: CONTINUITY_CATEGORY_LABELS, statuses: FINDING_STATUSES };
  });

  app.get('/v1/projects/:projectId/continuity/checks/:runId', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId, runId } = request.params as { projectId: string; runId: string };
    await requireActorRead(database, actor, projectId);
    return getContinuityRun(database, projectId, runId);
  });

  app.get('/v1/projects/:projectId/continuity/findings', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const limit = q.limit ? Number.parseInt(q.limit, 10) : 100;
    return { ...(await listFindings(database, actor, projectId, {
      ...(q.status ? { status: q.status } : {}), ...(q.shotId ? { shotId: q.shotId } : {}), ...(Number.isFinite(limit) ? { limit } : {}),
    })), categoryLabels: CONTINUITY_CATEGORY_LABELS };
  });

  app.post('/v1/projects/:projectId/continuity/findings/:findingId/actions', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId, findingId } = request.params as { projectId: string; findingId: string };
    const body = bodyObject(request.body);
    const action = String(body.action ?? '');
    if (!['repair', 'story_intent', 'ignore', 'resolve', 'reopen'].includes(action)) {
      throw new DomainError('VALIDATION_FAILED', 'action must be repair | story_intent | ignore | resolve | reopen', { field: 'action' });
    }
    return updateFindingAction(database, actor, projectId, findingId, {
      action: action as 'repair' | 'story_intent' | 'ignore' | 'resolve' | 'reopen',
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
      ...(typeof body.instruction === 'string' ? { instruction: body.instruction } : {}),
      ...(typeof body.targetShotId === 'string' ? { targetShotId: body.targetShotId } : {}),
      ...(typeof body.conversationId === 'string' ? { conversationId: body.conversationId } : {}),
    });
  });

  app.get('/v1/projects/:projectId/pre-export-check', async (request) => {
    const actor: Actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    return preExportCheck(database, actor, projectId, q.revisionId || undefined);
  });
}

async function requireActorRead(db: Database, actor: Actor, projectId: string): Promise<void> {
  await requireProjectPermission(db, actor, projectId, 'read');
}
