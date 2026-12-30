import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';
import { resolveRouteCapability, routeKeyFor, type CapabilityRecord } from './channels.js';
import { enqueueJobWithin } from './jobs.js';

/**
 * P3-04 image generation: text-to-image and image-to-image adapters.
 *
 * - A route is only offered for an image operation when its capability passed the matching
 *   real verification (`text_to_image` / `image_to_image`) and each optional parameter is
 *   listed as verified (`param:size`, `param:seed`, ...). Unverified routes or parameters are
 *   neither listed on the capability catalog nor accepted when a generation is created.
 * - A generation freezes operation, prompt, negative prompt, verified parameters, the ordered
 *   reference media objects and the resolved route into an immutable request hash. Reference
 *   order is part of the hash: swapping two references produces a different request.
 * - Every candidate is a separate appended row with its own job; its recovered file is a new
 *   immutable project_file/media_object. A failed candidate never overwrites the referenced
 *   original and never removes a sibling candidate that already succeeded.
 */

export const IMAGE_GENERATION_VERSION = '2026-12-29.p3-04';
export const IMAGE_OPERATIONS = ['image.generate', 'image.reference'] as const;
export type ImageOperation = (typeof IMAGE_OPERATIONS)[number];
export const MAX_IMAGE_CANDIDATES = 4;
export const MAX_IMAGE_REFERENCES = 8;
export const MAX_IMAGE_PROMPT_LENGTH = 4000;
export const MAX_IMAGE_NEGATIVE_LENGTH = 2000;

/** The real-verification token required before an image operation may be offered. */
export const IMAGE_OPERATION_TOKEN: Record<ImageOperation, string> = {
  'image.generate': 'text_to_image',
  'image.reference': 'image_to_image',
};

export const IMAGE_PARAMETER_TOKENS: Record<string, string> = {
  negativePrompt: 'param:negative_prompt',
  seed: 'param:seed',
  size: 'param:size',
  aspect: 'param:aspect',
  variants: 'param:variants',
  references: 'param:references',
};

export interface ImageCapabilityParameters {
  operation: ImageOperation;
  usable: boolean;
  reason: string | null;
  /** Verified inputs for this operation, always starting with `prompt`. */
  supported: string[];
  maxReferences: number;
  maxVariants: number;
  sizes: string[];
  aspects: string[];
  verifiedAt: string | null;
}

export interface VerifiedImageRoute {
  routeId: string;
  operation: ImageOperation;
  channelId: string;
  channelName: string;
  protocol: string;
  region: string;
  zone: 'internal' | 'external';
  modelId: string;
  modelVersion: string;
  verifiedAt: string | null;
  parameters: ImageCapabilityParameters;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isImageOperation(value: unknown): value is ImageOperation {
  return value === 'image.generate' || value === 'image.reference';
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : [];
}

function positiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return '{' + entries.map(([key, v]) => JSON.stringify(key) + ':' + canonicalJson(v)).join(',') + '}';
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const SIZE_PATTERN = /^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$/;

/**
 * Derives the verified parameter set of one image capability. A parameter is exposed only when
 * its verification token is present in `passedTests`; a value domain (sizes, aspects, reference
 * or variant bounds) is exposed only when the token and a non-empty bound are both recorded.
 */
export function describeImageCapability(capability: CapabilityRecord): ImageCapabilityParameters {
  const operation: ImageOperation = capability.operation === 'image.reference' ? 'image.reference' : 'image.generate';
  const isImage = (IMAGE_OPERATIONS as readonly string[]).includes(capability.operation);
  const tokens = new Set(capability.passedTests.map((item) => item.trim()));
  const limits = capability.limits ?? {};
  const result: ImageCapabilityParameters = {
    operation,
    usable: false,
    reason: null,
    supported: [],
    maxReferences: 0,
    maxVariants: 0,
    sizes: [],
    aspects: [],
    verifiedAt: capability.lastVerifiedAt,
  };
  if (!isImage) {
    result.reason = 'NOT_IMAGE_OPERATION';
    return result;
  }
  const hasToken = (name: keyof typeof IMAGE_PARAMETER_TOKENS): boolean => {
    const token = IMAGE_PARAMETER_TOKENS[name];
    return token !== undefined && tokens.has(token);
  };
  if (!tokens.has(IMAGE_OPERATION_TOKEN[operation]) || capability.lastVerifiedAt === null) {
    result.reason = 'VERIFICATION_REQUIRED';
    return result;
  }
  result.supported.push('prompt');
  if (hasToken('negativePrompt')) result.supported.push('negativePrompt');
  if (hasToken('seed')) result.supported.push('seed');
  if (hasToken('size')) {
    const sizes = stringList(limits.sizes).filter((item) => SIZE_PATTERN.test(item));
    if (sizes.length > 0) {
      result.sizes = sizes;
      result.supported.push('size');
    }
  }
  if (hasToken('aspect')) {
    const aspects = stringList(limits.aspects);
    if (aspects.length > 0) {
      result.aspects = aspects;
      result.supported.push('aspect');
    }
  }
  if (hasToken('variants')) {
    const maxVariants = Math.min(MAX_IMAGE_CANDIDATES, positiveInt(limits.maxVariants));
    if (maxVariants > 0) {
      result.maxVariants = maxVariants;
      result.supported.push('variants');
    }
  }
  if (operation === 'image.reference') {
    const maxReferences = Math.min(MAX_IMAGE_REFERENCES, positiveInt(limits.maxReferences));
    if (hasToken('references') && maxReferences > 0) {
      result.maxReferences = maxReferences;
      result.supported.push('references');
    } else {
      result.reason = 'REFERENCE_VERIFICATION_REQUIRED';
      return result;
    }
  }
  result.usable = true;
  return result;
}

/** Lists every image route this project may call right now and whose parameters were verified. */
export async function listVerifiedImageCapabilities(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
): Promise<{ routes: VerifiedImageRoute[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<{
    id: string; channel_id: string; model_id: string; model_version: string; operation: string; region: string;
    status: string; last_verified_at: string | Date | null; passed_tests: unknown; limits: unknown;
  }>("SELECT * FROM route_capability WHERE operation IN ('image.generate', 'image.reference') AND status IN ('enabled', 'trial') ORDER BY channel_id ASC, model_id ASC, model_version ASC, operation ASC, region ASC");
  const routes: VerifiedImageRoute[] = [];
  for (const row of rows.rows) {
    let resolved;
    try {
      resolved = await resolveRouteCapability(db, {
        channelId: row.channel_id, modelId: row.model_id, modelVersion: row.model_version,
        operation: row.operation, region: row.region, projectId,
      });
    } catch {
      continue;
    }
    const parameters = describeImageCapability(resolved.capability);
    if (!parameters.usable || resolved.routeClassification === null) continue;
    routes.push({
      routeId: routeKeyFor(row.model_id, row.model_version, row.operation),
      operation: parameters.operation,
      channelId: resolved.channel.id,
      channelName: resolved.channel.name,
      protocol: resolved.channel.protocol,
      region: row.region,
      zone: resolved.routeClassification.zone,
      modelId: row.model_id,
      modelVersion: row.model_version,
      verifiedAt: parameters.verifiedAt,
      parameters,
    });
  }
  return { routes };
}

export interface NormalizedImageParams {
  size?: string;
  aspect?: string;
  seed?: number;
}

function parseParams(raw: unknown, parameters: ImageCapabilityParameters): NormalizedImageParams {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_FAILED', 'params must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['size', 'aspect', 'seed']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new DomainError('VALIDATION_FAILED', 'unknown image parameter: ' + key, { param: key });
  }
  const out: NormalizedImageParams = {};
  if (obj.size !== undefined) {
    if (!parameters.supported.includes('size')) {
      throw new DomainError('VALIDATION_FAILED', 'size is not verified for this route', { code: 'IMAGE_PARAM_NOT_VERIFIED', param: 'size' });
    }
    if (typeof obj.size !== 'string' || !parameters.sizes.includes(obj.size)) {
      throw new DomainError('VALIDATION_FAILED', 'size is not supported by this route', { code: 'IMAGE_PARAM_INVALID', param: 'size', allowed: parameters.sizes });
    }
    out.size = obj.size;
  }
  if (obj.aspect !== undefined) {
    if (!parameters.supported.includes('aspect')) {
      throw new DomainError('VALIDATION_FAILED', 'aspect is not verified for this route', { code: 'IMAGE_PARAM_NOT_VERIFIED', param: 'aspect' });
    }
    if (typeof obj.aspect !== 'string' || !parameters.aspects.includes(obj.aspect)) {
      throw new DomainError('VALIDATION_FAILED', 'aspect is not supported by this route', { code: 'IMAGE_PARAM_INVALID', param: 'aspect', allowed: parameters.aspects });
    }
    out.aspect = obj.aspect;
  }
  if (obj.seed !== undefined) {
    if (!parameters.supported.includes('seed')) {
      throw new DomainError('VALIDATION_FAILED', 'seed is not verified for this route', { code: 'IMAGE_PARAM_NOT_VERIFIED', param: 'seed' });
    }
    if (typeof obj.seed !== 'number' || !Number.isSafeInteger(obj.seed) || obj.seed < 0 || obj.seed > 2147483647) {
      throw new DomainError('VALIDATION_FAILED', 'seed must be an integer between 0 and 2147483647', { code: 'IMAGE_PARAM_INVALID', param: 'seed' });
    }
    out.seed = obj.seed;
  }
  return out;
}

export interface ImageCandidateRecord {
  id: string;
  generationId: string;
  projectId: string;
  candidateIndex: number;
  status: 'pending' | 'ready' | 'failed';
  mediaObjectId: string | null;
  fileId: string | null;
  checksum: string | null;
  contentType: string | null;
  byteSize: number | null;
  width: number | null;
  height: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  jobId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ImageGenerationRecord {
  id: string;
  projectId: string;
  operation: ImageOperation;
  prompt: string;
  negativePrompt: string;
  params: NormalizedImageParams;
  referenceIds: string[];
  baseMediaObjectId: string | null;
  candidateCount: number;
  route: { routeId: string; channelId: string; modelId: string; modelVersion: string; region: string; zone: 'internal' | 'external' };
  requestHash: string;
  status: 'pending' | 'running' | 'succeeded' | 'partial' | 'failed';
  errorCode: string | null;
  errorMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  candidates: ImageCandidateRecord[];
}

interface GenerationRow {
  id: string; project_id: string; operation: string; prompt: string; negative_prompt: string;
  params: unknown; reference_ids: unknown; base_media_object_id: string | null; candidate_count: number | string;
  route_id: string; channel_id: string; model_id: string; model_version: string; region: string; zone: string;
  request_hash: string; status: string; error_code: string | null; error_message: string | null;
  actor_user_id: string | null; created_at: string | Date; started_at: string | Date | null; completed_at: string | Date | null;
}

interface CandidateRow {
  id: string; generation_id: string; project_id: string; candidate_index: number | string; job_id: string | null;
  status: string; media_object_id: string | null; file_id: string | null; checksum: string | null;
  content_type: string | null; byte_size: number | string | null; width: number | string | null; height: number | string | null;
  error_code: string | null; error_message: string | null; created_at: string | Date; completed_at: string | Date | null;
}

function iso(value: string | Date | null): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

function num(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return (value ?? fallback) as T;
}

function mapCandidate(row: CandidateRow): ImageCandidateRecord {
  return {
    id: row.id, generationId: row.generation_id, projectId: row.project_id, candidateIndex: Number(row.candidate_index),
    status: row.status as ImageCandidateRecord['status'], mediaObjectId: row.media_object_id, fileId: row.file_id,
    checksum: row.checksum, contentType: row.content_type, byteSize: num(row.byte_size), width: num(row.width),
    height: num(row.height), errorCode: row.error_code, errorMessage: row.error_message, jobId: row.job_id,
    createdAt: iso(row.created_at) as string, completedAt: iso(row.completed_at),
  };
}

function mapGeneration(row: GenerationRow, candidates: ImageCandidateRecord[]): ImageGenerationRecord {
  return {
    id: row.id, projectId: row.project_id, operation: row.operation as ImageOperation, prompt: row.prompt,
    negativePrompt: row.negative_prompt, params: parseJson<NormalizedImageParams>(row.params, {}),
    referenceIds: parseJson<string[]>(row.reference_ids, []), baseMediaObjectId: row.base_media_object_id,
    candidateCount: Number(row.candidate_count),
    route: { routeId: row.route_id, channelId: row.channel_id, modelId: row.model_id, modelVersion: row.model_version, region: row.region, zone: row.zone as 'internal' | 'external' },
    requestHash: row.request_hash, status: row.status as ImageGenerationRecord['status'],
    errorCode: row.error_code, errorMessage: row.error_message, createdBy: row.actor_user_id,
    createdAt: iso(row.created_at) as string, startedAt: iso(row.started_at), completedAt: iso(row.completed_at),
    candidates,
  };
}

export async function readImageGeneration(db: DbExecutor, projectId: string, generationId: string): Promise<ImageGenerationRecord | null> {
  const rows = await db.query<GenerationRow>('SELECT * FROM image_generation WHERE id = ? AND project_id = ?', [generationId, projectId]);
  const row = rows.rows[0];
  if (row === undefined) return null;
  const candidates = await db.query<CandidateRow>('SELECT * FROM image_candidate WHERE generation_id = ? ORDER BY candidate_index ASC', [generationId]);
  return mapGeneration(row, candidates.rows.map(mapCandidate));
}

function parseRoute(value: unknown): { channelId: string; modelId: string; modelVersion: string; region: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'route must be an object with channelId, modelId, modelVersion and region');
  }
  const raw = value as Record<string, unknown>;
  const channelId = nonEmpty(raw.channelId) ? raw.channelId.trim() : '';
  const modelId = nonEmpty(raw.modelId) ? raw.modelId.trim() : '';
  const modelVersion = nonEmpty(raw.modelVersion) ? raw.modelVersion.trim() : '';
  const region = nonEmpty(raw.region) ? raw.region.trim() : '';
  if (!channelId || !modelId || !modelVersion || !region) {
    throw new DomainError('VALIDATION_FAILED', 'route requires channelId, modelId, modelVersion and region');
  }
  return { channelId, modelId, modelVersion, region };
}

export interface CreateImageGenerationInput {
  operation: unknown;
  prompt: unknown;
  negativePrompt?: unknown;
  references?: unknown;
  params?: unknown;
  candidates?: unknown;
  route?: unknown;
  shotId?: unknown;
  now?: Date;
}

/**
 * Creates one image generation: validates the route (enabled/trial, classified, egress-allowed),
 * the verified parameters and ordered references, freezes the request and enqueues one durable
 * image job per candidate. Nothing is sent to a vendor here.
 */
export async function createImageGeneration(
  db: Database,
  actor: Actor,
  projectId: string,
  input: CreateImageGenerationInput,
): Promise<ImageGenerationRecord> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (!isImageOperation(input.operation)) {
    throw new DomainError('VALIDATION_FAILED', 'operation must be image.generate or image.reference');
  }
  const operation: ImageOperation = input.operation;
  if (!nonEmpty(input.prompt)) throw new DomainError('VALIDATION_FAILED', 'prompt is required');
  const prompt = input.prompt.trim();
  if (prompt.length > MAX_IMAGE_PROMPT_LENGTH) throw new DomainError('VALIDATION_FAILED', 'prompt is too long');
  const negativePrompt = input.negativePrompt === undefined ? '' : typeof input.negativePrompt === 'string' ? input.negativePrompt.trim() : null;
  if (negativePrompt === null || negativePrompt.length > MAX_IMAGE_NEGATIVE_LENGTH) {
    throw new DomainError('VALIDATION_FAILED', 'negativePrompt must be a string (max ' + MAX_IMAGE_NEGATIVE_LENGTH + ' chars)');
  }
  if (input.references !== undefined && !Array.isArray(input.references)) {
    throw new DomainError('VALIDATION_FAILED', 'references must be an array of media object ids');
  }
  const references = (input.references ?? []) as unknown[];
  if (references.some((item) => !nonEmpty(item))) {
    throw new DomainError('VALIDATION_FAILED', 'reference ids must be non-empty strings');
  }
  const referenceIds = references.map((item) => (item as string).trim());
  const routeInput = parseRoute(input.route);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  return db.transaction(async (tx) => {
    let linkedShotId: string | null = null;
    if (input.shotId !== undefined) {
      if (!nonEmpty(input.shotId)) throw new DomainError('VALIDATION_FAILED', 'shotId must be a non-empty string');
      const shot = await tx.query<{ id: string }>('SELECT id FROM shot WHERE id = ? AND project_id = ?', [input.shotId.trim(), projectId]);
      if (shot.rows.length === 0) throw new DomainError('NOT_FOUND', 'shot not found in this project', { code: 'SHOT_NOT_FOUND', shotId: input.shotId });
      linkedShotId = input.shotId.trim();
    }
    const resolved = await resolveRouteCapability(tx, {
      channelId: routeInput.channelId, modelId: routeInput.modelId, modelVersion: routeInput.modelVersion,
      operation, region: routeInput.region, projectId,
    });
    if (resolved.routeClassification === null) {
      throw new DomainError('FORBIDDEN', 'route is not classified', { code: 'ROUTE_UNCLASSIFIED' });
    }
    const parameters = describeImageCapability(resolved.capability);
    if (!parameters.usable) {
      throw new DomainError('VALIDATION_FAILED', 'this image route has not passed the required verification', {
        code: 'IMAGE_CAPABILITY_NOT_VERIFIED', operation, reason: parameters.reason,
        channelId: routeInput.channelId, modelId: routeInput.modelId, modelVersion: routeInput.modelVersion, region: routeInput.region,
      });
    }
    if (negativePrompt.length > 0 && !parameters.supported.includes('negativePrompt')) {
      throw new DomainError('VALIDATION_FAILED', 'negativePrompt is not verified for this route', { code: 'IMAGE_PARAM_NOT_VERIFIED', param: 'negativePrompt' });
    }
    const params = parseParams(input.params, parameters);

    let candidateCount = 1;
    if (input.candidates !== undefined) {
      if (typeof input.candidates !== 'number' || !Number.isSafeInteger(input.candidates) || input.candidates < 1 || input.candidates > MAX_IMAGE_CANDIDATES) {
        throw new DomainError('VALIDATION_FAILED', 'candidates must be an integer between 1 and ' + MAX_IMAGE_CANDIDATES);
      }
      candidateCount = input.candidates;
    }
    if (candidateCount > 1) {
      if (!parameters.supported.includes('variants')) {
        throw new DomainError('VALIDATION_FAILED', 'multiple candidates are not verified for this route', { code: 'IMAGE_PARAM_NOT_VERIFIED', param: 'variants' });
      }
      if (candidateCount > parameters.maxVariants) {
        throw new DomainError('VALIDATION_FAILED', 'candidates exceed the verified maximum', { code: 'IMAGE_PARAM_INVALID', param: 'variants', max: parameters.maxVariants });
      }
    }
    if (operation === 'image.generate' && referenceIds.length > 0) {
      throw new DomainError('VALIDATION_FAILED', 'image.generate takes no references; use image.reference', { code: 'IMAGE_OPERATION_MISMATCH' });
    }
    if (operation === 'image.reference') {
      if (referenceIds.length === 0) {
        throw new DomainError('VALIDATION_FAILED', 'image.reference requires at least one reference image', { code: 'INPUT_MISSING', field: 'references' });
      }
      if (referenceIds.length > parameters.maxReferences) {
        throw new DomainError('VALIDATION_FAILED', 'too many reference images for this route', { code: 'IMAGE_PARAM_INVALID', param: 'references', max: parameters.maxReferences });
      }
      for (let i = 0; i < referenceIds.length; i += 1) {
        const ref = await tx.query<{ id: string; kind: string }>('SELECT id, kind FROM media_object WHERE id = ? AND project_id = ?', [referenceIds[i], projectId]);
        const row = ref.rows[0];
        if (row === undefined) {
          throw new DomainError('VALIDATION_FAILED', 'reference ' + i + ' is not a media object in this project', { code: 'REFERENCE_NOT_FOUND', field: 'references', index: i });
        }
        if (row.kind !== 'image') {
          throw new DomainError('VALIDATION_FAILED', 'reference ' + i + ' is not an image', { code: 'REFERENCE_NOT_IMAGE', field: 'references', index: i });
        }
      }
    }

    const frozenRoute = {
      channelId: resolved.channel.id, modelId: routeInput.modelId, modelVersion: routeInput.modelVersion,
      region: routeInput.region, zone: resolved.routeClassification.zone,
    };
    const requestHash = sha256(canonicalJson({
      operation, prompt, negativePrompt, params, references: referenceIds, candidates: candidateCount, route: frozenRoute,
    }));
    const generationId = randomUUID();
    const generation: GenerationRow = {
      id: generationId, project_id: projectId, operation, prompt, negative_prompt: negativePrompt,
      params: JSON.stringify(params), reference_ids: JSON.stringify(referenceIds),
      base_media_object_id: operation === 'image.reference' ? (referenceIds[0] ?? null) : null, candidate_count: candidateCount,
      route_id: routeKeyFor(routeInput.modelId, routeInput.modelVersion, operation), channel_id: frozenRoute.channelId,
      model_id: routeInput.modelId, model_version: routeInput.modelVersion, region: frozenRoute.region, zone: frozenRoute.zone,
      request_hash: requestHash, status: 'pending', error_code: null, error_message: null, actor_user_id: actor.userId,
      created_at: nowIso, started_at: null, completed_at: null,
    };
    await tx.query(
      'INSERT INTO image_generation (id, project_id, operation, prompt, negative_prompt, params, reference_ids, base_media_object_id, ' +
        'candidate_count, route_id, channel_id, model_id, model_version, region, zone, request_hash, status, actor_user_id, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        generation.id, generation.project_id, generation.operation, generation.prompt, generation.negative_prompt,
        generation.params, generation.reference_ids, generation.base_media_object_id, generation.candidate_count,
        generation.route_id, generation.channel_id, generation.model_id, generation.model_version, generation.region,
        generation.zone, generation.request_hash, generation.status, generation.actor_user_id, generation.created_at,
      ],
    );
    const candidateRows: CandidateRow[] = [];
    for (let index = 0; index < candidateCount; index += 1) {
      const candidateId = randomUUID();
      await tx.query(
        'INSERT INTO image_candidate (id, generation_id, project_id, candidate_index, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [candidateId, generationId, projectId, index, 'pending', nowIso],
      );
      const enqueued = await enqueueJobWithin(tx, {
        projectId,
        // P5-05 real-model integration fix: bind the job to the frozen channel so credential
        // selection, egress policy, rate limits, timeout and per-image billing all apply.
        channelId: frozenRoute.channelId,
        kind: 'image.candidate',
        idempotencyKey: 'image:' + generationId + ':' + index,
        payload: {
          version: IMAGE_GENERATION_VERSION,
          kind: 'image',
          generationId,
          candidateIndex: index,
          operation,
          prompt,
          negativePrompt,
          params,
          references: referenceIds,
          route: frozenRoute,
          model: routeInput.modelId,
        },
        now,
      });
      await tx.query('UPDATE image_candidate SET job_id = ? WHERE id = ?', [enqueued.job.id, candidateId]);
      candidateRows.push({
        id: candidateId, generation_id: generationId, project_id: projectId, candidate_index: index, job_id: enqueued.job.id,
        status: 'pending', media_object_id: null, file_id: null, checksum: null, content_type: null, byte_size: null,
        width: null, height: null, error_code: null, error_message: null, created_at: nowIso, completed_at: null,
      });
    }
    if (linkedShotId !== null) {
      const seqRow = await tx.query<{ m: number | string | null }>('SELECT MAX(sequence) AS m FROM shot_generation WHERE shot_id = ?', [linkedShotId]);
      const sequence = Number(seqRow.rows[0]?.m ?? 0) + 1;
      await tx.query(
        'INSERT INTO shot_generation (id, project_id, shot_id, generation_id, sequence, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [randomUUID(), projectId, linkedShotId, generationId, sequence, actor.userId, nowIso],
      );
    }
    await appendProjectEvent(tx, {
      projectId, type: 'image.generation_created', actorUserId: actor.userId,
      payload: { generationId, operation, candidateCount, routeId: generation.route_id, zone: frozenRoute.zone, requestHash, ...(linkedShotId === null ? {} : { shotId: linkedShotId }) },
      now,
    });
    return mapGeneration(generation, candidateRows.map(mapCandidate));
  });
}

export async function getImageGeneration(db: DbExecutor, actor: Actor, projectId: string, generationId: string): Promise<ImageGenerationRecord> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const found = await readImageGeneration(db, projectId, generationId);
  if (found === null) throw new DomainError('NOT_FOUND', 'image generation not found', { generationId });
  return found;
}

export async function listImageGenerations(db: DbExecutor, actor: Actor, projectId: string): Promise<ImageGenerationRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<{ id: string }>('SELECT id FROM image_generation WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT 50', [projectId]);
  const out: ImageGenerationRecord[] = [];
  for (const row of rows.rows) {
    const found = await readImageGeneration(db, projectId, row.id);
    if (found !== null) out.push(found);
  }
  return out;
}

// ---------- candidate settlement (worker mirror) ----------

function sniffImageContentType(bytes: Uint8Array | null): string {
  if (bytes !== null && bytes.byteLength >= 12) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  }
  return 'image/png';
}

export interface SettleImageCandidateInput {
  jobId: string;
  now?: Date;
  mediaStore?: MediaStore;
}

/**
 * Mirrors one terminal image job onto its candidate row and recomputes the generation status.
 * Succeeded: the collected bytes are already an immutable object under `private://<key>`; a new
 * immutable project_file + media_object is registered against that key, so the referenced
 * original is never overwritten. Failed/rejected/expired/cancelled: only that candidate is marked
 * failed, sibling candidates that are ready stay ready. Idempotent: a ready candidate is final.
 */
export async function settleImageCandidateForJob(
  db: Database,
  input: SettleImageCandidateInput,
): Promise<ImageCandidateRecord | null> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const jobRows = await db.query<{
    id: string; project_id: string; kind: string; state: string; result_ref: string | null; result_checksum: string | null;
    error_code: string | null; error_message: string | null; payload: unknown;
  }>('SELECT id, project_id, kind, state, result_ref, result_checksum, error_code, error_message, payload FROM job WHERE id = ?', [input.jobId]);
  const job = jobRows.rows[0];
  if (job === undefined || job.kind !== 'image.candidate') return null;
  const terminal = ['succeeded', 'failed', 'rejected', 'cancelled', 'expired'];
  if (!terminal.includes(job.state)) return null;
  const candidates = await db.query<CandidateRow>('SELECT * FROM image_candidate WHERE job_id = ?', [job.id]);
  const candidate = candidates.rows[0];
  if (candidate === undefined) return null;
  if (candidate.status === 'ready') return mapCandidate(candidate);

  if (job.state === 'succeeded' && typeof job.result_ref === 'string' && job.result_ref.startsWith('private://') && typeof job.result_checksum === 'string') {
    const storageKey = job.result_ref.slice('private://'.length);
    let bytes: Uint8Array | null = null;
    if (input.mediaStore !== undefined) {
      bytes = await input.mediaStore.get(storageKey).catch(() => null);
    }
    const contentType = sniffImageContentType(bytes);
    const byteSize = bytes === null ? 0 : bytes.byteLength;
    const payload = parseJson<Record<string, unknown>>(job.payload, {});
    const generationId = typeof payload.generationId === 'string' ? payload.generationId : candidate.generation_id;
    const candidateIndex = num(candidate.candidate_index) ?? 0;
    const fileId = randomUUID();
    const mediaObjectId = randomUUID();
    try {
      await db.transaction(async (tx) => {
        const current = (await tx.query<CandidateRow>('SELECT * FROM image_candidate WHERE id = ?', [candidate.id])).rows[0];
        if (current === undefined || current.status === 'ready') return;
        await tx.query(
          'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [fileId, job.project_id, 'image-' + generationId + '-' + candidateIndex + '.' + (contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1] ?? 'png'), 'original', contentType, storageKey, byteSize, job.result_checksum, null, nowIso],
        );
        await tx.query(
          'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [mediaObjectId, job.project_id, fileId, 'original', 'image', contentType, byteSize, job.result_checksum, null, nowIso],
        );
        await tx.query(
          "UPDATE image_candidate SET status = 'ready', media_object_id = ?, file_id = ?, checksum = ?, content_type = ?, byte_size = ?, error_code = NULL, error_message = NULL, completed_at = ? WHERE id = ?",
          [mediaObjectId, fileId, job.result_checksum, contentType, byteSize, nowIso, candidate.id],
        );
        await finalizeGenerationInTx(tx, job.project_id, generationId, now);
        await appendProjectEvent(tx, {
          projectId: job.project_id, type: 'image.candidate_ready', actorUserId: null,
          payload: { generationId, candidateId: candidate.id, candidateIndex, mediaObjectId, fileId, checksum: job.result_checksum, byteSize },
          now,
        });
      });
    } catch (error) {
      // A race with another worker that already registered this candidate is not a failure.
      const again = await db.query<CandidateRow>('SELECT * FROM image_candidate WHERE id = ?', [candidate.id]);
      if (again.rows[0]?.status === 'ready') return mapCandidate(again.rows[0]);
      throw error;
    }
  } else {
    const code = job.error_code ?? (job.state === 'succeeded' ? 'RESULT_MISSING' : 'IMAGE_GENERATION_' + job.state.toUpperCase());
    const message = job.error_message ?? ('image candidate ended as ' + job.state);
    await db.transaction(async (tx) => {
      const current = (await tx.query<CandidateRow>('SELECT * FROM image_candidate WHERE id = ?', [candidate.id])).rows[0];
      if (current === undefined || current.status === 'ready' || current.status === 'failed') return;
      await tx.query(
        "UPDATE image_candidate SET status = 'failed', error_code = ?, error_message = ?, completed_at = ? WHERE id = ?",
        [code, message, nowIso, candidate.id],
      );
      await finalizeGenerationInTx(tx, job.project_id, candidate.generation_id, now);
      await appendProjectEvent(tx, {
        projectId: job.project_id, type: 'image.candidate_failed', actorUserId: null,
        payload: { generationId: candidate.generation_id, candidateId: candidate.id, candidateIndex: num(candidate.candidate_index) ?? 0, code },
        now,
      });
    });
  }
  const after = await db.query<CandidateRow>('SELECT * FROM image_candidate WHERE id = ?', [candidate.id]);
  return after.rows[0] ? mapCandidate(after.rows[0]) : null;
}

async function finalizeGenerationInTx(tx: DbExecutor, projectId: string, generationId: string, now: Date): Promise<void> {
  const rows = await tx.query<CandidateRow>('SELECT * FROM image_candidate WHERE generation_id = ?', [generationId]);
  const all = rows.rows;
  if (all.length === 0) return;
  const ready = all.filter((row) => row.status === 'ready').length;
  const failed = all.filter((row) => row.status === 'failed').length;
  const pending = all.length - ready - failed;
  const nowIso = now.toISOString();
  const current = await tx.query<{ status: string; started_at: string | Date | null }>('SELECT status, started_at FROM image_generation WHERE id = ? AND project_id = ?', [generationId, projectId]);
  const row = current.rows[0];
  if (row === undefined) return;
  let status: ImageGenerationRecord['status'];
  let errorCode: string | null = null;
  if (pending > 0) {
    status = row.status === 'pending' ? 'pending' : 'running';
    if (row.status === 'running' && row.started_at !== null) errorCode = null;
  } else if (ready === all.length) {
    status = 'succeeded';
  } else if (ready > 0) {
    status = 'partial';
  } else {
    status = 'failed';
    errorCode = all.find((item) => item.error_code !== null)?.error_code ?? 'IMAGE_GENERATION_FAILED';
  }
  if (status === row.status && pending > 0) return;
  const startedAt = row.started_at ?? (status === 'pending' ? null : nowIso);
  const completedAt = pending === 0 ? nowIso : null;
  await tx.query(
    'UPDATE image_generation SET status = ?, error_code = ?, started_at = ?, completed_at = ? WHERE id = ?',
    [status, errorCode, startedAt, completedAt, generationId],
  );
}

/**
 * Crash recovery: any candidate still pending whose job already reached a terminal state is
 * settled from the job row. Idempotent; returns the job ids that were repaired.
 */
export async function repairImageCandidates(
  db: Database,
  input: { now?: Date; mediaStore?: MediaStore } = {},
): Promise<{ repaired: string[] }> {
  const rows = await db.query<{ job_id: string }>(
    "SELECT ic.job_id AS job_id FROM image_candidate ic JOIN job j ON j.id = ic.job_id " +
      "WHERE ic.status = 'pending' AND j.state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'expired') ORDER BY ic.created_at ASC LIMIT 200",
  );
  const repaired: string[] = [];
  for (const row of rows.rows) {
    const settled = await settleImageCandidateForJob(db, { jobId: row.job_id, ...(input.now === undefined ? {} : { now: input.now }), ...(input.mediaStore === undefined ? {} : { mediaStore: input.mediaStore }) });
    if (settled !== null) repaired.push(row.job_id);
  }
  return { repaired };
}
