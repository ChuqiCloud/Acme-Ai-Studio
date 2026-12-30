import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import {
  cancelJob,
  cleanupJobs,
  enqueueJob,
  getJobRecord,
  listJobs,
  recoverExpiredLeases,
  resolveUnknownJob,
  type ReconcileResolution,
} from '../domain/jobs.js';
import { getOutboxMessage, listOutbox } from '../domain/outbox.js';
import { repairStrandedBatchNodes, settleBatchNodeForJob } from '../domain/batch-run.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DomainError('VALIDATION_FAILED', field + ' is required');
  }
  return value;
}

/** P1-08 durable job and outbox routes. */
export function registerJobRoutes(app: FastifyInstance, database: Database): void {
  app.post('/v1/projects/:projectId/jobs', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    const idempotencyKey = nonEmptyString(body.idempotencyKey, 'idempotencyKey');
    let payload: Record<string, unknown> = {};
    if (body.payload !== undefined) {
      if (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload)) {
        throw new DomainError('VALIDATION_FAILED', 'payload must be a JSON object');
      }
      payload = body.payload as Record<string, unknown>;
    }
    const result = await enqueueJob(database, {
      projectId,
      kind: nonEmptyString(body.kind, 'kind'),
      idempotencyKey,
      payload,
      ...(body.inputDigest === undefined ? {} : { inputDigest: body.inputDigest as string }),
      ...(body.reservationId === undefined ? {} : { reservationId: body.reservationId as string | null }),
      ...(body.channelId === undefined ? {} : { channelId: body.channelId as string | null }),
    });
    reply.code(result.replayed ? 200 : 201);
    return result;
  });

  app.get('/v1/jobs/:jobId', async (request) => {
    const actor = requireActor(request);
    const { jobId } = request.params as { jobId: string };
    const job = await getJobRecord(database, jobId);
    await requireProjectPermission(database, actor, job.projectId, 'read');
    return job;
  });

  app.get('/v1/projects/:projectId/jobs', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const limit = query.limit === undefined ? 50 : Number.parseInt(String(query.limit), 10);
    if (!Number.isFinite(limit)) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer');
    const after = typeof query.after === 'string' && query.after.length > 0 ? query.after : undefined;
    const state = typeof query.state === 'string' && query.state.length > 0 ? (query.state as never) : undefined;
    return listJobs(database, {
      projectId,
      limit,
      ...(after === undefined ? {} : { after }),
      ...(state === undefined ? {} : { state }),
    });
  });

  app.post('/v1/projects/:projectId/jobs/:jobId/cancel', async (request) => {
    const actor = requireActor(request);
    const { projectId, jobId } = request.params as { projectId: string; jobId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const raw = request.body;
    const reason = typeof raw === 'object' && raw !== null && typeof (raw as { reason?: unknown }).reason === 'string'
      ? (raw as { reason: string }).reason
      : undefined;
    const cancelled = await cancelJob(database, { projectId, jobId, ...(reason === undefined ? {} : { reason }) });
    // A cancelled job no longer produces anything, so the batch node waiting on it must not stay
    // "submitting" forever; it fails and its dependants block, which is what the plan already says.
    if (cancelled.state === 'cancelled') await settleBatchNodeForJob(database, { jobId });
    return cancelled;
  });

  app.post('/v1/projects/:projectId/jobs/:jobId/reconcile', async (request) => {
    const actor = requireActor(request);
    const { projectId, jobId } = request.params as { projectId: string; jobId: string };
    await requireProjectPermission(database, actor, projectId, 'job_reconcile');
    const body = bodyObject(request.body);
    const resolution = nonEmptyString(body.resolution, 'resolution') as ReconcileResolution;
    const resolved = await resolveUnknownJob(database, {
      projectId,
      jobId,
      resolution,
      ...(body.remoteId === undefined ? {} : { remoteId: body.remoteId as string }),
      ...(body.note === undefined ? {} : { note: body.note as string }),
    });
    // A reconciliation can close a job that a batch node is still waiting on. Only a terminal
    // resolution needs the mirror; an adopted handle keeps polling as before.
    if (resolved.state === 'failed') await settleBatchNodeForJob(database, { jobId });
    return resolved;
  });

  app.post('/v1/admin/jobs/recover', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const body = request.body === undefined ? {} : bodyObject(request.body);
    const recovered = await recoverExpiredLeases(database, {
      ...(body.now === undefined ? {} : { now: new Date(String(body.now)) }),
      ...(body.limit === undefined ? {} : { limit: body.limit as number }),
    });
    // A worker can die between writing a job's terminal state and mirroring it onto the batch node.
    // Recovery repairs those stranded nodes in the same pass, so progress never sticks at submitting.
    const repair = await repairStrandedBatchNodes(database, {
      ...(body.now === undefined ? {} : { now: new Date(String(body.now)) }),
      ...(body.limit === undefined ? {} : { limit: body.limit as number }),
    });
    return {
      recoveredCount: recovered.recovered.length,
      recovered: recovered.recovered,
      unknownAcceptances: recovered.unknownAcceptances,
      repairedBatchNodes: repair.repaired.length,
    };
  });

  app.post('/v1/admin/jobs/cleanup', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const body = request.body === undefined ? {} : bodyObject(request.body);
    return cleanupJobs(database, {
      ...(body.now === undefined ? {} : { now: new Date(String(body.now)) }),
      ...(body.retentionMs === undefined ? {} : { retentionMs: body.retentionMs as number }),
      ...(body.outboxRetentionMs === undefined ? {} : { outboxRetentionMs: body.outboxRetentionMs as number }),
      ...(body.limit === undefined ? {} : { limit: body.limit as number }),
    });
  });

  app.get('/v1/admin/outbox', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    const limit = query.limit === undefined ? 50 : Number.parseInt(String(query.limit), 10);
    if (!Number.isFinite(limit)) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer');
    const messages = await listOutbox(database, { limit, ...(query.pending === 'true' ? { pendingOnly: true } : {}) });
    return { messages };
  });

  app.get('/v1/admin/outbox/:id', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { id } = request.params as { id: string };
    return getOutboxMessage(database, id);
  });
}
