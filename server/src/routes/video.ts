import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import { requireActor } from '../auth.js';
import { requireProjectPermission } from '../domain/projects.js';
import { DomainError } from '../domain/errors.js';
import { cancelUpstreamVideoJob, getJobCharge, listJobCharges } from '../domain/video-generation.js';
import { createVideoAdapter } from '../adapters/video.js';

/** P3-05 video billing views and upstream cancellation. */
export function registerVideoRoutes(app: FastifyInstance, database: Database, secretBox: SecretBox): void {
  const adapter = createVideoAdapter({ database, secretBox });

  app.get('/v1/projects/:projectId/job-charges', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return { charges: await listJobCharges(database, actor, projectId) };
  });

  app.get('/v1/projects/:projectId/jobs/:jobId/charge', async (request) => {
    const actor = requireActor(request);
    const { projectId, jobId } = request.params as { projectId: string; jobId: string };
    return getJobCharge(database, actor, projectId, jobId);
  });

  app.post('/v1/projects/:projectId/jobs/:jobId/cancel-upstream', async (request) => {
    const actor = requireActor(request);
    const { projectId, jobId } = request.params as { projectId: string; jobId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    if (adapter.cancel === undefined) throw new DomainError('CONFLICT', 'cancellation is not supported');
    const cancel = adapter.cancel.bind(adapter);
    return cancelUpstreamVideoJob(database, { projectId, jobId, cancel });
  });
}
