import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import { requireActor } from '../auth.js';
import { requireInstanceAdmin } from '../domain/identity.js';
import { DomainError } from '../domain/errors.js';
import {
  contractDefinitions,
  getContractMatrix,
  getContractRun,
  listContractRuns,
  runVendorContract,
} from '../domain/vendor-contracts.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

/**
 * P3-06 vendor contract suite routes (instance administrators only):
 * - GET  /v1/admin/contracts/definitions: the operation x input combination catalog and versions
 * - GET  /v1/admin/contracts/matrix: per capability, each combination's latest run and verification
 * - GET  /v1/admin/contracts/runs and /runs/:runId: append-only run history
 * - POST /v1/admin/channels/:channelId/contracts/run: run one combination against the channel
 */
export function registerVendorContractRoutes(app: FastifyInstance, database: Database, secretBox: SecretBox): void {
  app.get('/v1/admin/contracts/definitions', async (request) => {
    requireInstanceAdmin(requireActor(request));
    return contractDefinitions();
  });

  app.get('/v1/admin/contracts/matrix', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    return getContractMatrix(database, requireActor(request), {
      ...(typeof query.channelId === 'string' && query.channelId.length > 0 ? { channelId: query.channelId } : {}),
    });
  });

  app.get('/v1/admin/contracts/runs', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const query = request.query as Record<string, unknown>;
    return {
      runs: await listContractRuns(database, requireActor(request), {
        ...(typeof query.channelId === 'string' && query.channelId.length > 0 ? { channelId: query.channelId } : {}),
        ...(typeof query.capabilityId === 'string' && query.capabilityId.length > 0 ? { capabilityId: query.capabilityId } : {}),
        ...(typeof query.operation === 'string' && query.operation.length > 0 ? { operation: query.operation } : {}),
        ...(typeof query.limit === 'string' && Number.isFinite(Number(query.limit)) ? { limit: Number(query.limit) } : {}),
      }),
    };
  });

  app.get('/v1/admin/contracts/runs/:runId', async (request) => {
    requireInstanceAdmin(requireActor(request));
    const { runId } = request.params as { runId: string };
    return getContractRun(database, requireActor(request), runId);
  });

  app.post('/v1/admin/channels/:channelId/contracts/run', async (request) => {
    const actor = requireActor(request);
    requireInstanceAdmin(actor);
    const { channelId } = request.params as { channelId: string };
    const body = bodyObject(request.body);
    if (typeof body.operation !== 'string' || body.operation.length === 0) throw new DomainError('VALIDATION_FAILED', 'operation is required');
    if (typeof body.inputCombination !== 'string' || body.inputCombination.length === 0) throw new DomainError('VALIDATION_FAILED', 'inputCombination is required');
    return runVendorContract(database, actor, secretBox, channelId, {
      operation: body.operation,
      inputCombination: body.inputCombination,
      ...(typeof body.capabilityId === 'string' && body.capabilityId.length > 0 ? { capabilityId: body.capabilityId } : {}),
      ...(typeof body.modelId === 'string' && body.modelId.length > 0 ? { modelId: body.modelId } : {}),
      ...(typeof body.modelVersion === 'string' && body.modelVersion.length > 0 ? { modelVersion: body.modelVersion } : {}),
      ...(typeof body.region === 'string' && body.region.length > 0 ? { region: body.region } : {}),
      ...(typeof body.maxPolls === 'number' ? { maxPolls: body.maxPolls } : {}),
      ...(typeof body.pollIntervalMs === 'number' ? { pollIntervalMs: body.pollIntervalMs } : {}),
      ...(body.noPause === true ? { noPause: true } : {}),
    });
  });
}
