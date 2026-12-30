import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { getProjectFileContent, getProjectFileStorage, requireProjectPermission } from '../domain/projects.js';
import { getMediaDerivativeWithKey, listMediaDerivatives } from '../domain/media.js';
import { getSyncOverview } from '../domain/sync-overview.js';

/**
 * P4-06 cross-client sync routes:
 * - GET /v1/projects/:projectId/sync-overview
 *     One read-only aggregate for the PC workspace and the phone: effective skill combination and
 *     presets, the caller's latest frozen quote with its live freshness and approval scope, the
 *     setting cards (with produced character sheets / scene references), the allowed egress
 *     routes, and the shots still waiting on review or repair.
 * - GET /v1/projects/:projectId/setting-artifacts/:artifactId/preview
 *     Inline image preview of a produced setting artifact (characterSheet / sceneRefs) for any
 *     project member with read permission, mirroring the P4-03 candidate preview: a thumbnail
 *     derivative is preferred, otherwise the immutable artifact image itself is streamed with
 *     private, no-store caching. It is a preview only and never grants original-file download.
 */
export function registerSyncOverviewRoutes(app: FastifyInstance, database: Database, mediaStore?: MediaStore): void {
  app.get('/v1/projects/:projectId/sync-overview', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    return getSyncOverview(database, actor, projectId);
  });

  app.get('/v1/projects/:projectId/setting-artifacts/:artifactId/preview', async (request, reply: FastifyReply) => {
    const actor = requireActor(request);
    const { projectId, artifactId } = request.params as { projectId: string; artifactId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const rows = await database.query<{
      id: string; output_slot: string; media_object_id: string | null; file_id: string | null;
      content_type: string | null; checksum: string;
    }>(
      'SELECT id, output_slot, media_object_id, file_id, content_type, checksum FROM artifact_lineage WHERE id = ? AND project_id = ?',
      [artifactId, projectId],
    );
    const artifact = rows.rows[0];
    if (artifact === undefined || (artifact.output_slot !== 'characterSheet' && artifact.output_slot !== 'sceneRefs')) {
      throw new DomainError('NOT_FOUND', 'setting artifact not found in this project', {
        code: 'SETTING_ARTIFACT_NOT_FOUND', artifactId,
      });
    }
    if (artifact.media_object_id !== null) {
      const derivatives = await listMediaDerivatives(database, projectId, artifact.media_object_id);
      const thumb = derivatives.find((d) => d.kind === 'thumbnail');
      if (thumb !== undefined) {
        const derivative = await getMediaDerivativeWithKey(database, projectId, artifact.media_object_id, thumb.id);
        if (mediaStore !== undefined) {
          const stream = await mediaStore.getStream(derivative.storageKey);
          if (stream) {
            reply.header('content-type', derivative.contentType);
            reply.header('x-content-checksum', derivative.checksum);
            reply.header('x-preview-kind', 'thumbnail');
            reply.header('cache-control', 'private, no-store');
            return reply.send(stream);
          }
        }
      }
    }
    const contentType = artifact.content_type ?? 'application/octet-stream';
    if (!contentType.startsWith('image/') || artifact.file_id === null) {
      throw new DomainError('NOT_FOUND', 'setting artifact preview is not an available image', {
        code: 'SETTING_ARTIFACT_PREVIEW_UNAVAILABLE', artifactId, contentType,
      });
    }
    const stored = await getProjectFileStorage(database, projectId, artifact.file_id);
    if (stored.storageKey !== null && mediaStore !== undefined) {
      const stream = await mediaStore.getStream(stored.storageKey);
      if (!stream) {
        throw new DomainError('NOT_FOUND', 'setting artifact image is missing from the media store', {
          code: 'SETTING_ARTIFACT_PREVIEW_UNAVAILABLE', artifactId,
        });
      }
      reply.header('content-type', contentType);
      reply.header('x-content-checksum', stored.file.checksum);
      reply.header('x-preview-kind', 'original');
      reply.header('cache-control', 'private, no-store');
      return reply.send(stream);
    }
    const inline = await getProjectFileContent(database, projectId, artifact.file_id);
    reply.header('content-type', inline.contentType);
    reply.header('x-content-checksum', inline.checksum);
    reply.header('x-preview-kind', 'original');
    reply.header('cache-control', 'private, no-store');
    return reply.send(Buffer.from(inline.content));
  });
}
