import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import {
  createImageGeneration,
  getImageGeneration,
  listImageGenerations,
  listVerifiedImageCapabilities,
} from '../domain/image-generation.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/** P3-04 image generation: verified capability catalog plus text-to-image / image-to-image. */
export function registerImageGenerationRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/image-capabilities', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return listVerifiedImageCapabilities(database, actor, projectId);
  });

  app.post('/v1/projects/:projectId/image-generations', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const generation = await createImageGeneration(database, actor, projectId, {
      operation: body.operation,
      prompt: body.prompt,
      ...(body.negativePrompt === undefined ? {} : { negativePrompt: body.negativePrompt }),
      ...(body.references === undefined ? {} : { references: body.references }),
      ...(body.params === undefined ? {} : { params: body.params }),
      ...(body.candidates === undefined ? {} : { candidates: body.candidates }),
      ...(body.shotId === undefined ? {} : { shotId: body.shotId }),
      route: body.route,
    });
    reply.code(201);
    return generation;
  });

  app.get('/v1/projects/:projectId/image-generations', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return { generations: await listImageGenerations(database, actor, projectId) };
  });

  app.get('/v1/projects/:projectId/image-generations/:generationId', async (request) => {
    const actor = requireActor(request);
    const { projectId, generationId } = request.params as { projectId: string; generationId: string };
    return getImageGeneration(database, actor, projectId, generationId);
  });
}
