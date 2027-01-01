import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import { DomainError } from '../domain/errors.js';
import { requireActor } from '../auth.js';
import { requireConversationAccess } from '../domain/conversations.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  MEMORY_CATEGORIES, deleteProjectMemoryById, getConversationWorkspaceFocus, listProjectMemory,
  saveConversationWorkspaceFocus, updateProjectMemoryById, upsertProjectMemory,
} from '../domain/project-memory.js';

function bodyObj(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

export function registerWorkspaceMemoryRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/conversations/:conversationId/workspace-focus', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    await requireConversationAccess(database, actor, conversationId, 'read');
    return { focus: await getConversationWorkspaceFocus(database, conversationId) };
  });

  app.put('/v1/conversations/:conversationId/workspace-focus', async (request) => {
    const actor = requireActor(request);
    const { conversationId } = request.params as { conversationId: string };
    const { conversation } = await requireConversationAccess(database, actor, conversationId, 'content_write');
    const body = bodyObj(request.body);
    const focus = await saveConversationWorkspaceFocus(database, conversation.projectId, conversationId, body.focus ?? null);
    return { focus };
  });

  app.get('/v1/projects/:projectId/memory', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const items = await listProjectMemory(database, projectId, { ...(q.category ? { category: q.category } : {}), ...(q.status ? { status: q.status } : {}) });
    return { items, categories: MEMORY_CATEGORIES };
  });

  app.put('/v1/projects/:projectId/memory', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const b = bodyObj(request.body);
    if (typeof b.category !== 'string' || typeof b.key !== 'string' || typeof b.content !== 'string') {
      throw new DomainError('VALIDATION_FAILED', 'category, key, content 为必填字符串');
    }
    const res = await upsertProjectMemory(database, projectId, {
      category: b.category,
      key: b.key,
      content: b.content,
      ...(typeof b.status === 'string' ? { status: b.status } : {}),
      ...(typeof b.locked === 'boolean' ? { locked: b.locked } : {}),
      source: 'user',
      userId: actor.userId,
    });
    return res;
  });

  app.patch('/v1/projects/:projectId/memory/:memoryId', async (request) => {
    const actor = requireActor(request);
    const { projectId, memoryId } = request.params as { projectId: string; memoryId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const b = bodyObj(request.body);
    const item = await updateProjectMemoryById(database, projectId, memoryId, {
      ...(typeof b.content === 'string' ? { content: b.content } : {}),
      ...(typeof b.status === 'string' ? { status: b.status } : {}),
      ...(typeof b.locked === 'boolean' ? { locked: b.locked } : {}),
      ...(typeof b.key === 'string' ? { key: b.key } : {}),
    }, actor.userId);
    return { item };
  });

  app.delete('/v1/projects/:projectId/memory/:memoryId', async (request) => {
    const actor = requireActor(request);
    const { projectId, memoryId } = request.params as { projectId: string; memoryId: string };
    const ok = await deleteProjectMemoryById(database, projectId, memoryId, actor);
    if (!ok) throw new DomainError('NOT_FOUND', '记忆不存在');
    return { deleted: true };
  });
}
