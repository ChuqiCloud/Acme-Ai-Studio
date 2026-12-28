import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  createAsset,
  createAssetRevision,
  createEpisode,
  createMediaObject,
  createScene,
  createScriptRevision,
  createShot,
  deleteAsset,
  getAsset,
  getAssetRevision,
  getEpisode,
  getMediaObject,
  getScene,
  getScriptRevision,
  getShot,
  listAssetRevisions,
  listAssets,
  listEpisodes,
  listMediaObjects,
  listParagraphUsages,
  listScenes,
  listScriptRevisions,
  listShotRevisions,
  listShots,
  updateAsset,
  updateShot,
  type AssetKind,
  type MediaLinkInput,
  type MediaRole,
  type MediaType,
  type ShotBindingInput,
  type ShotPatch,
  type ShotStatus,
  type SourceSpanInput,
} from '../domain/content.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string');
  return value;
}

function parseMediaLinks(value: unknown): MediaLinkInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'media must be an array');
  return value.map((item) => {
    if (typeof item !== 'object' || item === null) throw new DomainError('VALIDATION_FAILED', 'media items must be objects');
    const obj = item as Record<string, unknown>;
    if (typeof obj.mediaObjectId !== 'string') throw new DomainError('VALIDATION_FAILED', 'media[].mediaObjectId is required');
    return {
      mediaObjectId: obj.mediaObjectId,
      ...(obj.role === undefined ? {} : { role: obj.role as MediaRole }),
      ...(obj.sortOrder === undefined ? {} : { sortOrder: obj.sortOrder as number }),
    } as MediaLinkInput;
  });
}

function parseBindings(value: unknown): ShotBindingInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'bindings must be an array');
  return value.map((item) => {
    if (typeof item !== 'object' || item === null) throw new DomainError('VALIDATION_FAILED', 'bindings items must be objects');
    const obj = item as Record<string, unknown>;
    if (typeof obj.assetRevisionId !== 'string') throw new DomainError('VALIDATION_FAILED', 'bindings[].assetRevisionId is required');
    return {
      assetRevisionId: obj.assetRevisionId,
      ...(obj.role === undefined ? {} : { role: obj.role as ShotBindingInput['role'] }),
      ...(obj.sortOrder === undefined ? {} : { sortOrder: obj.sortOrder as number }),
    } as ShotBindingInput;
  });
}

function parseSpans(value: unknown): SourceSpanInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new DomainError('VALIDATION_FAILED', 'sourceSpans must be an array');
  return value.map((item) => {
    if (typeof item !== 'object' || item === null) throw new DomainError('VALIDATION_FAILED', 'sourceSpans items must be objects');
    const obj = item as Record<string, unknown>;
    return {
      revisionId: obj.revisionId as string,
      paragraphId: obj.paragraphId as string,
      startOffset: obj.startOffset as number,
      endOffset: obj.endOffset as number,
    };
  });
}

function parseOptionalStringOrNull(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', field + ' must be a string or null');
  return value;
}

/** P1-03 project content: episodes, scenes, scripts, shots, assets and media objects. */
export function registerContentRoutes(app: FastifyInstance, database: Database): void {
  // ---- episodes ----
  app.get('/v1/projects/:projectId/episodes', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { episodes: await listEpisodes(database, projectId) };
  });

  app.post('/v1/projects/:projectId/episodes', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.title !== 'string') throw new DomainError('VALIDATION_FAILED', 'title is required');
    const episode = await createEpisode(database, {
      projectId, title: body.title,
      ...(body.episodeNo === undefined ? {} : { episodeNo: body.episodeNo as number }),
    });
    reply.code(201);
    return episode;
  });

  app.get('/v1/projects/:projectId/episodes/:episodeId', async (request) => {
    const actor = requireActor(request);
    const { projectId, episodeId } = request.params as { projectId: string; episodeId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getEpisode(database, projectId, episodeId);
  });

  // ---- scenes ----
  app.get('/v1/projects/:projectId/scenes', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const episodeId = typeof query.episodeId === 'string' && query.episodeId.length > 0 ? query.episodeId : undefined;
    return { scenes: await listScenes(database, projectId, episodeId) };
  });

  app.post('/v1/projects/:projectId/scenes', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.episodeId !== 'string') throw new DomainError('VALIDATION_FAILED', 'episodeId is required');
    if (typeof body.title !== 'string') throw new DomainError('VALIDATION_FAILED', 'title is required');
    const scene = await createScene(database, {
      projectId, episodeId: body.episodeId, title: body.title,
      ...(body.sceneNo === undefined ? {} : { sceneNo: body.sceneNo as number }),
      ...(body.location === undefined ? {} : { location: body.location as string }),
      ...(body.timeOfDay === undefined ? {} : { timeOfDay: body.timeOfDay as string }),
      ...(body.description === undefined ? {} : { description: body.description as string }),
    });
    reply.code(201);
    return scene;
  });

  app.get('/v1/projects/:projectId/scenes/:sceneId', async (request) => {
    const actor = requireActor(request);
    const { projectId, sceneId } = request.params as { projectId: string; sceneId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getScene(database, projectId, sceneId);
  });

  // ---- script revisions ----
  app.get('/v1/projects/:projectId/script-revisions', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const episodeId = typeof query.episodeId === 'string' && query.episodeId.length > 0 ? query.episodeId : undefined;
    return { revisions: await listScriptRevisions(database, projectId, episodeId) };
  });

  app.post('/v1/projects/:projectId/script-revisions', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.episodeId !== 'string') throw new DomainError('VALIDATION_FAILED', 'episodeId is required');
    if (!Array.isArray(body.paragraphs)) throw new DomainError('VALIDATION_FAILED', 'paragraphs is required');
    const parentRevisionId = body.parentRevisionId === undefined || body.parentRevisionId === null ? undefined : body.parentRevisionId as string;
    const revision = await createScriptRevision(database, actor, {
      projectId, episodeId: body.episodeId,
      paragraphs: body.paragraphs as Array<{ paragraphId?: string; text: string }>,
      ...(parentRevisionId === undefined ? {} : { parentRevisionId }),
      ...(body.title === undefined ? {} : { title: body.title as string }),
      ...(body.summary === undefined ? {} : { summary: body.summary as string }),
    });
    reply.code(201);
    return revision;
  });

  app.get('/v1/projects/:projectId/script-revisions/:revisionId', async (request) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getScriptRevision(database, projectId, revisionId);
  });

  app.get('/v1/projects/:projectId/script-revisions/:revisionId/paragraphs/:paragraphId/usages', async (request) => {
    const actor = requireActor(request);
    const { projectId, revisionId, paragraphId } = request.params as { projectId: string; revisionId: string; paragraphId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return listParagraphUsages(database, projectId, revisionId, paragraphId);
  });

  // ---- media objects ----
  app.get('/v1/projects/:projectId/media-objects', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { mediaObjects: await listMediaObjects(database, projectId) };
  });

  app.post('/v1/projects/:projectId/media-objects', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.fileId !== 'string') throw new DomainError('VALIDATION_FAILED', 'fileId is required');
    if (typeof body.kind !== 'string') throw new DomainError('VALIDATION_FAILED', 'kind is required');
    const media = await createMediaObject(database, actor, {
      projectId, fileId: body.fileId, kind: body.kind as MediaType,
      ...(body.mediaKind === undefined ? {} : { mediaKind: body.mediaKind as 'original' | 'proxy' }),
      ...(body.width === undefined ? {} : { width: body.width as number | null }),
      ...(body.height === undefined ? {} : { height: body.height as number | null }),
      ...(body.durationMs === undefined ? {} : { durationMs: body.durationMs as number | null }),
      ...(body.frameRate === undefined ? {} : { frameRate: body.frameRate as { num: number; den: number } | null }),
    });
    reply.code(201);
    return media;
  });

  app.get('/v1/projects/:projectId/media-objects/:mediaObjectId', async (request) => {
    const actor = requireActor(request);
    const { projectId, mediaObjectId } = request.params as { projectId: string; mediaObjectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getMediaObject(database, projectId, mediaObjectId);
  });

  // ---- assets ----
  app.get('/v1/projects/:projectId/assets', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const kind = typeof query.kind === 'string' && query.kind.length > 0 ? (query.kind as AssetKind) : undefined;
    return { assets: await listAssets(database, projectId, kind === undefined ? {} : { kind }) };
  });

  app.post('/v1/projects/:projectId/assets', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.kind !== 'string') throw new DomainError('VALIDATION_FAILED', 'kind is required');
    if (typeof body.name !== 'string') throw new DomainError('VALIDATION_FAILED', 'name is required');
    let revision: { label?: string; description?: string; attributes?: Record<string, unknown>; media?: MediaLinkInput[] } | undefined;
    if (body.revision !== undefined) {
      const rev = bodyObject(body.revision);
      revision = {
        ...(rev.label === undefined ? {} : { label: rev.label as string }),
        ...(rev.description === undefined ? {} : { description: rev.description as string }),
        ...(rev.attributes === undefined ? {} : { attributes: rev.attributes as Record<string, unknown> }),
        ...(parseMediaLinks(rev.media) === undefined ? {} : { media: parseMediaLinks(rev.media) as MediaLinkInput[] }),
      };
    }
    const asset = await createAsset(database, actor, {
      projectId, kind: body.kind as AssetKind, name: body.name,
      ...(body.description === undefined ? {} : { description: body.description as string }),
      ...(revision === undefined ? {} : { revision }),
    });
    reply.code(201);
    return asset;
  });

  app.get('/v1/projects/:projectId/assets/:assetId', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getAsset(database, projectId, assetId);
  });

  app.patch('/v1/projects/:projectId/assets/:assetId', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    return updateAsset(database, actor, {
      projectId, assetId,
      ...(body.name === undefined ? {} : { name: body.name as string }),
      ...(body.description === undefined ? {} : { description: body.description as string }),
    });
  });

  app.delete('/v1/projects/:projectId/assets/:assetId', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    await deleteAsset(database, actor, { projectId, assetId });
    return { deleted: true, projectId, assetId };
  });

  app.get('/v1/projects/:projectId/assets/:assetId/revisions', async (request) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { revisions: await listAssetRevisions(database, projectId, assetId) };
  });

  app.post('/v1/projects/:projectId/assets/:assetId/revisions', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.label !== 'string') throw new DomainError('VALIDATION_FAILED', 'label is required');
    const media = parseMediaLinks(body.media);
    const revision = await createAssetRevision(database, actor, {
      projectId, assetId, label: body.label,
      ...(body.description === undefined ? {} : { description: body.description as string }),
      ...(body.attributes === undefined ? {} : { attributes: body.attributes as Record<string, unknown> }),
      ...(media === undefined ? {} : { media }),
    });
    reply.code(201);
    return revision;
  });

  app.get('/v1/projects/:projectId/asset-revisions/:revisionId', async (request) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getAssetRevision(database, projectId, revisionId);
  });

  // ---- shots ----
  app.get('/v1/projects/:projectId/shots', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const sceneId = typeof query.sceneId === 'string' && query.sceneId.length > 0 ? query.sceneId : undefined;
    const episodeId = typeof query.episodeId === 'string' && query.episodeId.length > 0 ? query.episodeId : undefined;
    const status = typeof query.status === 'string' && query.status.length > 0 ? (query.status as ShotStatus) : undefined;
    return {
      shots: await listShots(database, projectId, {
        ...(sceneId === undefined ? {} : { sceneId }),
        ...(episodeId === undefined ? {} : { episodeId }),
        ...(status === undefined ? {} : { status }),
      }),
    };
  });

  app.post('/v1/projects/:projectId/shots', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.title !== 'string') throw new DomainError('VALIDATION_FAILED', 'title is required');
    const spans = parseSpans(body.sourceSpans);
    const bindings = parseBindings(body.bindings);
    const shot = await createShot(database, actor, {
      projectId, title: body.title,
      ...(body.shotNo === undefined ? {} : { shotNo: body.shotNo as number }),
      ...(body.description === undefined ? {} : { description: body.description as string }),
      ...(body.shotSize === undefined ? {} : { shotSize: parseOptionalStringOrNull(body.shotSize, 'shotSize') as string | null }),
      ...(body.cameraMove === undefined ? {} : { cameraMove: parseOptionalStringOrNull(body.cameraMove, 'cameraMove') as string | null }),
      ...(body.durationFrames === undefined ? {} : { durationFrames: body.durationFrames as number }),
      ...(body.status === undefined ? {} : { status: body.status as ShotStatus }),
      ...(body.episodeId === undefined ? {} : { episodeId: parseOptionalStringOrNull(body.episodeId, 'episodeId') as string | null }),
      ...(body.sceneId === undefined ? {} : { sceneId: parseOptionalStringOrNull(body.sceneId, 'sceneId') as string | null }),
      ...(spans === undefined ? {} : { sourceSpans: spans }),
      ...(bindings === undefined ? {} : { bindings }),
    });
    reply.code(201);
    return shot;
  });

  app.get('/v1/projects/:projectId/shots/:shotId', async (request) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getShot(database, projectId, shotId);
  });

  app.patch('/v1/projects/:projectId/shots/:shotId', async (request) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.expectedLockVersion !== 'number') throw new DomainError('VALIDATION_FAILED', 'expectedLockVersion is required');
    const patch: ShotPatch = {
      ...(body.title === undefined ? {} : { title: body.title as string }),
      ...(body.description === undefined ? {} : { description: body.description as string }),
      ...(body.shotSize === undefined ? {} : { shotSize: parseOptionalStringOrNull(body.shotSize, 'shotSize') as string | null }),
      ...(body.cameraMove === undefined ? {} : { cameraMove: parseOptionalStringOrNull(body.cameraMove, 'cameraMove') as string | null }),
      ...(body.durationFrames === undefined ? {} : { durationFrames: body.durationFrames as number }),
      ...(body.status === undefined ? {} : { status: body.status as ShotStatus }),
      ...(body.episodeId === undefined ? {} : { episodeId: parseOptionalStringOrNull(body.episodeId, 'episodeId') as string | null }),
      ...(body.sceneId === undefined ? {} : { sceneId: parseOptionalStringOrNull(body.sceneId, 'sceneId') as string | null }),
      ...(body.sourceSpans === undefined ? {} : { sourceSpans: parseSpans(body.sourceSpans) as SourceSpanInput[] }),
      ...(body.bindings === undefined ? {} : { bindings: parseBindings(body.bindings) as ShotBindingInput[] }),
    };
    const summary = optionalString(body.changeSummary, 'changeSummary');
    return updateShot(database, actor, {
      projectId, shotId, expectedLockVersion: body.expectedLockVersion, patch,
      ...(summary === undefined ? {} : { changeSummary: summary }),
    });
  });

  app.get('/v1/projects/:projectId/shots/:shotId/revisions', async (request) => {
    const actor = requireActor(request);
    const { projectId, shotId } = request.params as { projectId: string; shotId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { revisions: await listShotRevisions(database, projectId, shotId) };
  });
}
