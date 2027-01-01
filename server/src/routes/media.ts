import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { MEDIA_BODY_LIMIT_BYTES } from '../config.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import { bindCharacterVoice } from '../domain/audio-track.js';
import { analyzeProjectVoiceTrack, extractCharacterVoiceTrack } from '../domain/voice-intelligence.js';
import {
  abortUploadSession,
  completeUploadSession,
  createMediaDerivative,
  createUploadSession,
  getMediaDerivativeWithKey,
  getUploadSession,
  getUploadWithMedia,
  listMediaDerivatives,
  listUploadSessions,
  putUploadPart,
  type DerivativeKind,
} from '../domain/media.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function decodeBase64(value: unknown, field: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0) throw new DomainError('VALIDATION_FAILED', field + ' is required');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be valid base64');
  }
  return new Uint8Array(Buffer.from(value, 'base64'));
}

/** P1-04 private media library: resumable chunked uploads, thumbnails and playback proxies. */
export function registerMediaRoutes(app: FastifyInstance, database: Database, store: MediaStore): void {
  // ---- audio track smart extraction & character reference voice ----
  function compactObj<T>(obj: Record<string, unknown>): T {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
    return out as T;
  }
  app.post('/v1/projects/:projectId/audio/extract/analyze', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const optStr = (k: string): string | undefined => (typeof body[k] === 'string' && (body[k] as string).length > 0 ? (body[k] as string) : undefined);
    return analyzeProjectVoiceTrack(database, store, actor, compactObj({
      projectId,
      mediaObjectId: optStr('mediaObjectId'),
      fileId: optStr('fileId'),
      renderId: optStr('renderId'),
      renderOutputId: optStr('renderOutputId'),
      sourceWorkspaceRelPath: optStr('sourceWorkspaceRelPath'),
      filePath: optStr('filePath'),
      maxAnalyzeSeconds: body.maxAnalyzeSeconds !== undefined ? Number(body.maxAnalyzeSeconds) : undefined,
      topCandidates: body.topCandidates !== undefined ? Number(body.topCandidates) : undefined,
      persistProfile: body.persistProfile === true,
    }));
  });

  app.post('/v1/projects/:projectId/audio/extract', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const optStr = (k: string): string | undefined => (typeof body[k] === 'string' && (body[k] as string).length > 0 ? (body[k] as string) : undefined);
    const result = await extractCharacterVoiceTrack(database, store, actor, compactObj({
      projectId,
      mediaObjectId: optStr('mediaObjectId'),
      fileId: optStr('fileId'),
      renderId: optStr('renderId'),
      renderOutputId: optStr('renderOutputId'),
      sourceWorkspaceRelPath: optStr('sourceWorkspaceRelPath'),
      filePath: optStr('filePath'),
      startMs: body.startMs !== undefined ? Number(body.startMs) : undefined,
      durationMs: body.durationMs !== undefined ? Number(body.durationMs) : undefined,
      cleanup: body.cleanup !== undefined ? (body.cleanup as 'voice' | 'clean' | 'raw') : undefined,
      format: body.format !== undefined ? (body.format as 'wav' | 'mp3') : undefined,
      fullTrack: body.fullTrack !== undefined ? Boolean(body.fullTrack) : undefined,
      useRecommended: body.useRecommended !== undefined ? Boolean(body.useRecommended) : undefined,
      name: typeof body.name === 'string' && body.name.trim().length > 0 ? body.name.trim() : undefined,
    }));
    reply.code(201);
    return result;
  });

  app.post('/v1/projects/:projectId/assets/:assetId/voice', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, assetId } = request.params as { projectId: string; assetId: string };
    const body = bodyObject(request.body);
    const voiceId = body.voiceMediaObjectId === null ? null : (typeof body.voiceMediaObjectId === 'string' && body.voiceMediaObjectId.length > 0 ? body.voiceMediaObjectId : null);
    const upstreamVoiceId = typeof body.upstreamVoiceAssetId === 'string' && body.upstreamVoiceAssetId.trim().length > 0 ? body.upstreamVoiceAssetId.trim() : null;
    if (voiceId === null && upstreamVoiceId === null && !(body.voiceMediaObjectId === null && body.upstreamVoiceAssetId === undefined)) {
      throw new DomainError('VALIDATION_FAILED', 'voiceMediaObjectId or upstreamVoiceAssetId is required');
    }
    if (body.updateLinkedShots !== true) {
      const legacy = await bindCharacterVoice(database, store, actor, {
        projectId, assetId, voiceMediaObjectId: voiceId,
        ...(upstreamVoiceId !== null ? { upstreamVoiceAssetId: upstreamVoiceId } : {}),
        ...(typeof body.label === 'string' && body.label.trim().length > 0 ? { label: body.label.trim() } : {}),
        ...(typeof body.baseRevisionId === 'string' ? { baseRevisionId: body.baseRevisionId } : {}),
        ...(body.copyMedia !== undefined ? { copyMedia: Boolean(body.copyMedia) } : {}),
      });
      reply.code(201);
      return legacy;
    }
    const { bindCharacterVoiceSmart } = await import('../domain/voice-intelligence.js');
    const smart = await bindCharacterVoiceSmart(database, store, actor, {
      projectId, assetId, voiceMediaObjectId: voiceId,
      ...(upstreamVoiceId !== null ? { upstreamVoiceAssetId: upstreamVoiceId } : {}),
      ...(typeof body.label === 'string' && body.label.trim().length > 0 ? { label: body.label.trim() } : {}),
      ...(body.copyMedia !== undefined ? { copyMedia: Boolean(body.copyMedia) } : {}),
      updateLinkedShots: true,
      preserveOtherVoice: body.preserveOtherVoice === true || (voiceId !== null && upstreamVoiceId === null && body.preserveOtherVoice !== false),
    });
    reply.code(201);
    const assetNow = await (await import('../domain/content.js')).getAsset(database, projectId, assetId);
    return { revisionId: smart.revisionId, revisionNo: smart.revisionNo, asset: assetNow, updatedShots: smart.updatedShots, failedShots: smart.failedShots, modelCompatibilityNote: smart.modelCompatibilityNote };
  });

  // Stream an audio media object for preview (<audio> tag / download with Bearer header).
  app.get('/v1/projects/:projectId/audio/:mediaObjectId/content', async (request, reply: FastifyReply) => {
    const actor = requireActor(request);
    const { projectId, mediaObjectId } = request.params as { projectId: string; mediaObjectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    await requireProjectPermission(database, actor, projectId, 'file_download');
    const rows = await database.query<{ storage_key: string | null; content_type: string; checksum: string; name: string; content: unknown }>(
      'SELECT pf.storage_key, pf.content_type, pf.checksum, pf.name, pf.content FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.id = ? AND mo.project_id = ?',
      [mediaObjectId, projectId],
    );
    const r = rows.rows[0];
    if (!r || !r.content_type.startsWith('audio/')) throw new DomainError('NOT_FOUND', 'audio media object not found');
    reply.header('content-type', r.content_type);
    reply.header('x-content-checksum', r.checksum);
    reply.header('cache-control', 'private, no-store');
    reply.header('content-disposition', "inline; filename*=UTF-8''" + encodeURIComponent(r.name));
    if (r.storage_key !== null) {
      const stream = await store.getStream(r.storage_key);
      if (!stream) throw new DomainError('NOT_FOUND', 'audio bytes missing');
      return reply.send(stream);
    }
    const bytes = r.content instanceof Uint8Array ? r.content : new Uint8Array(Buffer.from(String(r.content), 'base64'));
    return reply.send(Buffer.from(bytes));
  });
  // ---- resumable uploads ----
  app.get('/v1/projects/:projectId/uploads', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { uploads: await listUploadSessions(database, projectId) };
  });

  app.post('/v1/projects/:projectId/uploads', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.name !== 'string') throw new DomainError('VALIDATION_FAILED', 'name is required');
    if (typeof body.contentType !== 'string') throw new DomainError('VALIDATION_FAILED', 'contentType is required');
    if (typeof body.byteSize !== 'number') throw new DomainError('VALIDATION_FAILED', 'byteSize is required');
    const upload = await createUploadSession(database, actor, {
      projectId, name: body.name, contentType: body.contentType, byteSize: body.byteSize,
      ...(body.chunkSize === undefined ? {} : { chunkSize: body.chunkSize as number }),
      ...(body.mediaKind === undefined ? {} : { mediaKind: body.mediaKind as 'original' | 'proxy' }),
      ...(body.checksum === undefined ? {} : { checksum: body.checksum as string }),
    });
    reply.code(201);
    return upload;
  });

  // Resume endpoint: which parts are uploaded and which are still missing.
  app.get('/v1/projects/:projectId/uploads/:uploadId', async (request) => {
    const actor = requireActor(request);
    const { projectId, uploadId } = request.params as { projectId: string; uploadId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return getUploadWithMedia(database, projectId, uploadId);
  });

  app.put('/v1/projects/:projectId/uploads/:uploadId/parts/:partNo', { bodyLimit: MEDIA_BODY_LIMIT_BYTES }, async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, uploadId, partNo: rawPartNo } = request.params as { projectId: string; uploadId: string; partNo: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    if (!/^[0-9]{1,9}$/.test(rawPartNo)) {
      throw new DomainError('VALIDATION_FAILED', 'partNo must be a positive integer');
    }
    const partNo = Number.parseInt(rawPartNo, 10);
    const body = bodyObject(request.body);
    const bytes = decodeBase64(body.contentBase64, 'contentBase64');
    const result = await putUploadPart(database, store, {
      projectId, uploadId, partNo, content: bytes,
      ...(body.checksum === undefined ? {} : { checksum: body.checksum as string }),
    });
    reply.code(result.replayed ? 200 : 201);
    return result;
  });

  app.post('/v1/projects/:projectId/uploads/:uploadId/complete', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, uploadId } = request.params as { projectId: string; uploadId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const result = await completeUploadSession(database, store, actor, { projectId, uploadId });
    reply.code(result.replayed ? 200 : 201);
    return result;
  });

  app.post('/v1/projects/:projectId/uploads/:uploadId/abort', async (request) => {
    const actor = requireActor(request);
    const { projectId, uploadId } = request.params as { projectId: string; uploadId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const upload = await abortUploadSession(database, store, { projectId, uploadId });
    return { upload };
  });

  // ---- media derivatives: thumbnails and playback proxies ----
  app.get('/v1/projects/:projectId/media-objects/:mediaObjectId/derivatives', async (request) => {
    const actor = requireActor(request);
    const { projectId, mediaObjectId } = request.params as { projectId: string; mediaObjectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { derivatives: await listMediaDerivatives(database, projectId, mediaObjectId) };
  });

  app.post('/v1/projects/:projectId/media-objects/:mediaObjectId/derivatives', { bodyLimit: MEDIA_BODY_LIMIT_BYTES }, async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, mediaObjectId } = request.params as { projectId: string; mediaObjectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.kind !== 'string') throw new DomainError('VALIDATION_FAILED', 'kind is required');
    if (typeof body.contentType !== 'string') throw new DomainError('VALIDATION_FAILED', 'contentType is required');
    const bytes = decodeBase64(body.contentBase64, 'contentBase64');
    const derivative = await createMediaDerivative(database, store, actor, {
      projectId, mediaObjectId, kind: body.kind as DerivativeKind, contentType: body.contentType, content: bytes,
      ...(body.width === undefined ? {} : { width: body.width as number | null }),
      ...(body.height === undefined ? {} : { height: body.height as number | null }),
    });
    reply.code(201);
    return derivative;
  });

  // Derivative bytes (thumbnail image or playback proxy). Same permission model as file download:
  // read + file_download for proxies; thumbnails are preview images and need only read.
  app.get('/v1/projects/:projectId/media-objects/:mediaObjectId/derivatives/:derivativeId/content', async (request, reply: FastifyReply) => {
    const actor = requireActor(request);
    const { projectId, mediaObjectId, derivativeId } = request.params as { projectId: string; mediaObjectId: string; derivativeId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const derivative = await getMediaDerivativeWithKey(database, projectId, mediaObjectId, derivativeId);
    if (derivative.kind === 'playback_proxy') {
      await requireProjectPermission(database, actor, projectId, 'file_download');
    }
    const stream = await store.getStream(derivative.storageKey);
    if (!stream) throw new DomainError('NOT_FOUND', 'derivative content is missing from the media store', { derivativeId });
    reply.header('content-type', derivative.contentType);
    reply.header('x-content-checksum', derivative.checksum);
    reply.header('cache-control', 'private, no-store');
    return reply.send(stream);
  });
}
