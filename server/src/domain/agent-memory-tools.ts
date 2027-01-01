import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import type { Database } from '../db/database.js';
import type { Actor } from './identity.js';
import { requireProjectPermission } from './projects.js';
import { listProjectMemory, upsertProjectMemory } from './project-memory.js';

export type MemoryToolName = 'list_project_memory' | 'save_project_memory' | 'forget_project_memory';
export const MEMORY_TOOL_NAMES: readonly MemoryToolName[] = ['list_project_memory', 'save_project_memory', 'forget_project_memory'];

export interface MemoryToolContext {
  db: Database;
  actor: Actor;
  projectId: string;
}

export const MEMORY_TOOL_SPECS: Array<{ name: MemoryToolName; label: string; description: string; parameters: object }> = [
  {
    name: 'list_project_memory',
    label: '读取项目长期记忆',
    description: 'Read project-level long-term memory (worldview, character profiles/voice, plot facts/foreshadowing, visual style, production decisions, user preferences). confirmed = user-confirmed (must follow), inferred/draft = reference only (do not treat as locked fact). Free and local.',
    parameters: obj({ category: opt(str({ maxLength: 30, description: 'worldview | character | plot | visual | production | preference（不传返回全部）' })) }),
  },
  {
    name: 'save_project_memory',
    label: '写入项目长期记忆',
    description: 'Save or update a project memory item. Use status="inferred" for things you inferred from script/novel and have NOT confirmed with the user yet (never mark AI guesses as confirmed), and status="confirmed" only when the user explicitly confirmed/decided it in conversation. Items locked by the user cannot be overwritten by Agent. Free and local.',
    parameters: obj({
      category: str({ maxLength: 30, description: 'worldview | character | plot | visual | production | preference' }),
      key: str({ minLength: 1, maxLength: 120, description: '短标题键，如「阿遥·橙色风衣」「灯塔三年未亮」' }),
      content: str({ minLength: 1, maxLength: 4000, description: '具体设定内容' }),
      status: opt(str({ maxLength: 20, description: 'draft | inferred | confirmed；Agent 推断默认 inferred，用户拍板才 confirmed' })),
    }),
  },
  {
    name: 'forget_project_memory',
    label: '删除未锁定项目记忆',
    description: 'Delete a project memory item by its category and exact key. Locked items can NEVER be deleted by Agent (user must unlock first). Confirmed items require confirmDelete=true only after the user explicitly asked to remove them. Free and local.',
    parameters: obj({
      category: str({ maxLength: 30 }),
      key: str({ minLength: 1, maxLength: 120 }),
      confirmDelete: opt(bool()),
    }),
  },
];

export async function runMemoryTool(
  name: MemoryToolName,
  ctx: MemoryToolContext,
  args: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; objectId?: string | null }> {
  const { db, actor, projectId } = ctx;
  if (name === 'list_project_memory') {
    await requireProjectPermission(db, actor, projectId, 'read');
    const cat = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
    const items = await listProjectMemory(db, projectId, cat ? { category: cat } : {});
    return { result: { count: items.length, items } };
  }
  if (name === 'save_project_memory') {
    await requireProjectPermission(db, actor, projectId, 'content_write');
    const status = typeof args.status === 'string' && ['draft', 'inferred', 'confirmed'].includes(args.status) ? args.status : 'inferred';
    const res = await upsertProjectMemory(db, projectId, {
      category: String(args.category ?? ''),
      key: String(args.key ?? ''),
      content: String(args.content ?? ''),
      status,
      source: 'agent',
      userId: actor.userId,
    });
    return { result: { saved: true, created: res.created, item: res.item }, objectId: res.item.id };
  }
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const cat = String(args.category ?? '').trim();
  const key = String(args.key ?? '').trim();
  const items = await listProjectMemory(db, projectId, { category: cat, limit: 200 });
  const target = items.find((it) => it.key === key);
  if (!target) return { result: { deleted: false, reason: '未找到该记忆项' } };
  if (target.locked) {
    return { result: { deleted: false, locked: true, requiresConfirmation: true, reason: '该记忆已被用户锁定，Agent 不能删除；需请用户本人在项目记忆面板解锁并删除' } };
  }
  if (target.status === 'confirmed' && args.confirmDelete !== true) {
    return { result: { deleted: false, requiresConfirmation: true, reason: '该记忆是用户定稿（confirmed），删除前需用户明确确认' } };
  }
  await db.query('DELETE FROM project_memory WHERE id = ? AND project_id = ?', [target.id, projectId]);
  return { result: { deleted: true, key: target.key, category: target.category } };
}
