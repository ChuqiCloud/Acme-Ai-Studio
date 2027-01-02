import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { MEDIA_BODY_LIMIT_BYTES } from '../config.js';
import {
  updateProjectWorkspaceRoot,
  createProject,
  createProjectFile,
  getProjectFileContent,
  getProjectFileStorage,
  listAccessibleProjects,
  listProjectEvents,
  listProjectFiles,
  listProjectMembers,
  putProjectMember,
  removeProjectMember,
  requireProjectPermission,
  type ProjectRole,
} from '../domain/projects.js';

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function parseLimit(raw: unknown): number {
  if (raw === undefined) return 50;
  const limit = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(limit)) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer');
  return limit;
}

/** P1-02 project membership, project events and private file downloads. */
export function registerProjectRoutes(app: FastifyInstance, database: Database, mediaStore?: MediaStore): void {
  // Only projects the actor is an explicit member of; instance administrators see no extra projects.
  app.get('/v1/projects', async (request) => {
    const actor = requireActor(request);
    return { projects: await listAccessibleProjects(database, actor) };
  });

  app.post('/v1/projects', async (request, reply) => {
    const actor = requireActor(request);
    const body = bodyObject(request.body);
    if (typeof body.name !== 'string') throw new DomainError('VALIDATION_FAILED', 'name is required');
    const project = await createProject(database, actor, {
      name: body.name,
      ...(body.id === undefined ? {} : { id: body.id as string }),
      ...(body.template === undefined ? {} : { template: body.template as string }),
      ...(body.aspect === undefined ? {} : { aspect: body.aspect as string }),
      ...(body.budgetLimit === undefined ? {} : { budgetLimit: body.budgetLimit as number }),
      ...(body.egressPolicy === undefined ? {} : { egressPolicy: body.egressPolicy as string }),
      ...(body.workspaceRoot === undefined ? {} : { workspaceRoot: body.workspaceRoot === null ? null : String(body.workspaceRoot) }),
    });
    reply.code(201);
    return project;
  });

  app.put('/v1/projects/:projectId/workspace', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    const ws = body.workspaceRoot === null || body.workspaceRoot === undefined ? null : String(body.workspaceRoot);
    return updateProjectWorkspaceRoot(database, actor, projectId, ws);
  });

  app.get('/v1/projects/:projectId/members', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { members: await listProjectMembers(database, projectId) };
  });

  app.put('/v1/projects/:projectId/members/:userId', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, userId } = request.params as { projectId: string; userId: string };
    await requireProjectPermission(database, actor, projectId, 'member_manage', { allowInstanceAdmin: true });
    const body = bodyObject(request.body);
    if (typeof body.role !== 'string') throw new DomainError('VALIDATION_FAILED', 'role is required');
    const result = await putProjectMember(database, {
      projectId,
      userId,
      role: body.role as ProjectRole,
      actorUserId: actor.userId,
    });
    reply.code(result.created ? 201 : 200);
    return result;
  });

  app.delete('/v1/projects/:projectId/members/:userId', async (request) => {
    const actor = requireActor(request);
    const { projectId, userId } = request.params as { projectId: string; userId: string };
    await requireProjectPermission(database, actor, projectId, 'member_manage', { allowInstanceAdmin: true });
    await removeProjectMember(database, { projectId, userId, actorUserId: actor.userId });
    return { removed: true, projectId, userId };
  });

  // Event subscription feed: cursor pagination, strictly scoped to one project and its members.
  app.get('/v1/projects/:projectId/events', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const query = request.query as Record<string, unknown>;
    const after = typeof query.after === 'string' && query.after.length > 0 ? query.after : undefined;
    return listProjectEvents(database, {
      projectId,
      limit: parseLimit(query.limit),
      ...(after === undefined ? {} : { after }),
    });
  });

  app.get('/v1/projects/:projectId/files', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { files: await listProjectFiles(database, projectId) };
  });

  // base64 JSON adds ~33%: a 4 MiB decoded file is ~5.6 MiB on the wire, above Fastify's 1 MiB default.
  app.post('/v1/projects/:projectId/files', { bodyLimit: MEDIA_BODY_LIMIT_BYTES }, async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    if (typeof body.name !== 'string' || typeof body.contentType !== 'string' || typeof body.contentBase64 !== 'string') {
      throw new DomainError('VALIDATION_FAILED', 'name, contentType and contentBase64 are required');
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body.contentBase64) || body.contentBase64.length % 4 === 1) {
      throw new DomainError('VALIDATION_FAILED', 'contentBase64 must be valid base64');
    }
    const bytes = new Uint8Array(Buffer.from(body.contentBase64, 'base64'));
    const file = await createProjectFile(database, actor, {
      projectId,
      name: body.name,
      mediaKind: (body.mediaKind ?? 'original') as 'original' | 'proxy',
      contentType: body.contentType,
      content: bytes,
    });
    reply.code(201);
    return file;
  });

  // Download isolation: reviewer never gets originals; no cross-project file ids resolve.
  app.get('/v1/projects/:projectId/files/:fileId/content', async (request, reply: FastifyReply) => {
    const actor = requireActor(request);
    const { projectId, fileId } = request.params as { projectId: string; fileId: string };
    // First check read access, then resolve the file inside the same project, then gate originals.
    await requireProjectPermission(database, actor, projectId, 'read');
    const stored = await getProjectFileStorage(database, projectId, fileId);
    const file = stored.file;
    await requireProjectPermission(
      database,
      actor,
      projectId,
      file.mediaKind === 'original' ? 'file_download_original' : 'file_download',
    );
    if (stored.storageKey !== null && mediaStore) {
      const stream = await mediaStore.getStream(stored.storageKey);
      if (!stream) throw new DomainError('NOT_FOUND', 'file content is missing from the media store', { fileId });
      reply.header('content-type', file.contentType);
      reply.header('x-content-checksum', file.checksum);
      reply.header('cache-control', 'private, no-store');
      return reply.send(stream);
    }
    const fileWithContent = await getProjectFileContent(database, projectId, fileId);
    reply.header('content-type', fileWithContent.contentType);
    reply.header('x-content-checksum', fileWithContent.checksum);
    reply.header('cache-control', 'private, no-store');
    return reply.send(Buffer.from(fileWithContent.content));
  });
}
