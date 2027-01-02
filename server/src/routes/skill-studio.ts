import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  deleteSkillBlueprint, getSkillStudio, preflightSkillStudio, saveSkillBlueprint, toggleSkillSetting,
} from '../domain/skill-studio.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  return value as Record<string, unknown>;
}

/**
 * Skill Studio routes:
 * - GET    /v1/projects/:projectId/skill-studio                 12 categories, core skill, market items, blueprints, presets
 * - PUT    /v1/projects/:projectId/skill-studio/settings        enable/disable & categorize a package for this project
 * - POST   /v1/projects/:projectId/skill-studio/blueprints      save a visual DAG composition blueprint
 * - DELETE /v1/projects/:projectId/skill-studio/blueprints/:id  delete a blueprint
 * - POST   /v1/projects/:projectId/skill-studio/preflight       compile + preflight + frozen quote (never charges)
 */
export function registerSkillStudioRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/skill-studio', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return getSkillStudio(database, actor, projectId);
  });

  app.put('/v1/projects/:projectId/skill-studio/settings', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    if (typeof body.packageId !== 'string' || !body.packageId.trim()) throw new DomainError('VALIDATION_FAILED', 'packageId is required');
    const enabled = body.enabled === true || body.enabled === 1 || body.enabled === 'true';
    return toggleSkillSetting(database, actor, projectId, body.packageId, enabled, typeof body.category === 'string' ? body.category : undefined);
  });

  app.post('/v1/projects/:projectId/skill-studio/blueprints', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const res = await saveSkillBlueprint(database, actor, projectId, {
      id: typeof body.id === 'string' ? body.id : null,
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.category === 'string' ? { category: body.category } : {}),
      ...(typeof body.description === 'string' ? { description: body.description } : {}),
      graph: body.graph,
    });
    reply.code(201);
    return res;
  });

  app.delete('/v1/projects/:projectId/skill-studio/blueprints/:blueprintId', async (request) => {
    const actor = requireActor(request);
    const { projectId, blueprintId } = request.params as { projectId: string; blueprintId: string };
    return deleteSkillBlueprint(database, actor, projectId, blueprintId);
  });

  app.post('/v1/projects/:projectId/skill-studio/preflight', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    return preflightSkillStudio(database, actor, projectId, {
      ...(Array.isArray(body.packageIds) ? { packageIds: body.packageIds.filter((x): x is string => typeof x === 'string') } : {}),
      ...(typeof body.blueprintId === 'string' ? { blueprintId: body.blueprintId } : {}),
      ...(Array.isArray(body.shotIds) ? { shotIds: body.shotIds.filter((x): x is string => typeof x === 'string') } : {}),
      ...(body.externalInputs && typeof body.externalInputs === 'object' && !Array.isArray(body.externalInputs) ? { externalInputs: Object.fromEntries(Object.entries(body.externalInputs as Record<string, unknown>).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v as string])) } : {}),
    });
  });
}
