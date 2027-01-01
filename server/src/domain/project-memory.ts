import { randomUUID } from 'node:crypto';
import type { DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import type { Actor } from './identity.js';

/** Categories for project-level long-term creative memory. */
export const MEMORY_CATEGORIES = ['worldview', 'character', 'plot', 'visual', 'production', 'preference'] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  worldview: '世界观',
  character: '人物设定',
  plot: '剧情伏笔',
  visual: '视觉画风',
  production: '制作定稿',
  preference: '用户偏好',
};

export type MemoryStatus = 'draft' | 'inferred' | 'confirmed';
export const MEMORY_STATUS_LABELS: Record<MemoryStatus, string> = {
  draft: '草稿',
  inferred: 'AI 推断',
  confirmed: '用户定稿',
};

export interface ProjectMemoryItem {
  id: string;
  projectId: string;
  category: MemoryCategory;
  key: string;
  content: string;
  status: MemoryStatus;
  locked: boolean;
  source: 'user' | 'agent' | 'import';
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFocus {
  panel?: string;
  mode?: 'normal' | 'pro';
  episodeId?: string | null;
  episodeLabel?: string | null;
  shotIds?: string[];
  shotLabels?: string[];
  assetIds?: string[];
  assetLabels?: string[];
  scriptQuote?: string;
  bookId?: string | null;
  bookTitle?: string | null;
  chapterNos?: number[];
  timecodeSeconds?: number | null;
  note?: string;
  updatedAt?: string;
}

function cleanStr(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.slice(0, max);
}

function cleanStrList(v: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v.slice(0, maxItems)) {
    const s = cleanStr(item, maxLen);
    if (s) out.push(s);
  }
  return out;
}

/** Sanitizes and validates a client-reported workspace focus against project data (never trusts foreign IDs). */
export function sanitizeWorkspaceFocus(raw: unknown): WorkspaceFocus {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_FAILED', 'workspaceFocus 必须是对象或 null');
  }
  const b = raw as Record<string, unknown>;
  const out: WorkspaceFocus = {};
  const panel = cleanStr(b.panel, 40);
  if (panel) out.panel = panel;
  if (b.mode === 'normal' || b.mode === 'pro') out.mode = b.mode;
  if (b.episodeId === null) out.episodeId = null;
  else {
    const ep = cleanStr(b.episodeId, 120);
    if (ep) out.episodeId = ep;
  }
  const episodeLabel = cleanStr(b.episodeLabel, 200);
  if (episodeLabel) out.episodeLabel = episodeLabel;
  const shotIds = cleanStrList(b.shotIds, 50, 120);
  if (shotIds) out.shotIds = shotIds;
  const shotLabels = cleanStrList(b.shotLabels, 50, 200);
  if (shotLabels) out.shotLabels = shotLabels;
  const assetIds = cleanStrList(b.assetIds, 50, 120);
  if (assetIds) out.assetIds = assetIds;
  const assetLabels = cleanStrList(b.assetLabels, 50, 200);
  if (assetLabels) out.assetLabels = assetLabels;
  const scriptQuote = cleanStr(b.scriptQuote, 1200);
  if (scriptQuote) out.scriptQuote = scriptQuote;
  if (b.bookId === null) out.bookId = null;
  else {
    const bid = cleanStr(b.bookId, 120);
    if (bid) out.bookId = bid;
  }
  const bookTitle = cleanStr(b.bookTitle, 200);
  if (bookTitle) out.bookTitle = bookTitle;
  if (Array.isArray(b.chapterNos)) {
    out.chapterNos = b.chapterNos.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0 && n < 1000000).slice(0, 50);
  }
  if (typeof b.timecodeSeconds === 'number' && Number.isFinite(b.timecodeSeconds) && b.timecodeSeconds >= 0) {
    out.timecodeSeconds = Math.min(b.timecodeSeconds, 24 * 3600);
  }
  const note = cleanStr(b.note, 500);
  if (note) out.note = note;
  return out;
}

/** Drops IDs in the focus that do not belong to this project, and hydrates human-readable labels. */
export async function validateWorkspaceFocusForProject(
  db: DbExecutor,
  projectId: string,
  focus: WorkspaceFocus,
): Promise<WorkspaceFocus> {
  const out: WorkspaceFocus = { ...focus };
  if (focus.shotIds && focus.shotIds.length > 0) {
    const rows = await db.query<{ id: string; shot_no: number | string; title: string }>(
      'SELECT id, shot_no, title FROM shot WHERE project_id = ? AND id IN (' + focus.shotIds.map(() => '?').join(',') + ')',
      [projectId, ...focus.shotIds],
    );
    const found = new Map(rows.rows.map((r) => [r.id, r]));
    out.shotIds = focus.shotIds.filter((id) => found.has(id));
    out.shotLabels = out.shotIds.map((id) => {
      const r = found.get(id)!;
      return '第 ' + String(r.shot_no) + ' 镜' + (r.title ? '·' + r.title : '');
    });
  } else if (focus.shotIds) {
    out.shotIds = [];
    out.shotLabels = [];
  }
  if (focus.assetIds && focus.assetIds.length > 0) {
    const rows = await db.query<{ id: string; name: string; kind: string }>(
      'SELECT id, name, kind FROM asset WHERE project_id = ? AND id IN (' + focus.assetIds.map(() => '?').join(',') + ')',
      [projectId, ...focus.assetIds],
    );
    const found = new Map(rows.rows.map((r) => [r.id, r]));
    out.assetIds = focus.assetIds.filter((id) => found.has(id));
    out.assetLabels = out.assetIds.map((id) => {
      const r = found.get(id)!;
      return r.name + (r.kind === 'character' ? '（角色）' : r.kind === 'scene' ? '（场景）' : '');
    });
  } else if (focus.assetIds) {
    out.assetIds = [];
    out.assetLabels = [];
  }
  if (out.episodeId) {
    const ep = await db.query<{ id: string; episode_no: number | string; title: string }>(
      'SELECT id, episode_no, title FROM episode WHERE project_id = ? AND id = ? LIMIT 1',
      [projectId, out.episodeId],
    );
    if (ep.rows[0]) {
      out.episodeLabel = '第 ' + String(ep.rows[0].episode_no) + ' 集' + (ep.rows[0].title ? '·' + ep.rows[0].title : '');
    } else {
      delete out.episodeId;
      delete out.episodeLabel;
    }
  }
  return out;
}

export async function getConversationWorkspaceFocus(db: DbExecutor, conversationId: string): Promise<WorkspaceFocus | null> {
  const r = await db.query<{ workspace_focus_json: string | null }>(
    'SELECT workspace_focus_json FROM conversation WHERE id = ? LIMIT 1',
    [conversationId],
  );
  const raw = r.rows[0]?.workspace_focus_json;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? (parsed as WorkspaceFocus) : null;
  } catch {
    return null;
  }
}

export async function saveConversationWorkspaceFocus(
  db: DbExecutor,
  projectId: string,
  conversationId: string,
  rawFocus: unknown,
): Promise<WorkspaceFocus | null> {
  const clean = rawFocus === null || rawFocus === undefined ? null : sanitizeWorkspaceFocus(rawFocus);
  const validated = clean ? await validateWorkspaceFocusForProject(db, projectId, clean) : null;
  const withTime = validated ? { ...validated, updatedAt: new Date().toISOString() } : null;
  await db.query('UPDATE conversation SET workspace_focus_json = ?, updated_at = ? WHERE id = ?', [
    withTime ? JSON.stringify(withTime) : null,
    new Date().toISOString(),
    conversationId,
  ]);
  return withTime;
}

const PANEL_LABELS: Record<string, string> = {
  chat: 'AI 对话', brief: '创作定位', books: '原著小说库', script: '编剧工作台', assets: '资产库',
  continuity: '连续性管理', pro: '视频制作', cut: '视频编辑', catalog: '模型配置', ops: '运维基线',
};

/** Renders the workspace focus as a compact, high-priority block for the Agent system prompt. */
export function describeWorkspaceFocusForPrompt(focus: WorkspaceFocus | null | undefined): string {
  if (!focus) return '';
  const lines: string[] = [];
  const where: string[] = [];
  if (focus.panel) where.push('当前面板：' + (PANEL_LABELS[focus.panel] || focus.panel));
  if (focus.mode) where.push('模式：' + (focus.mode === 'pro' ? '专业模式' : '普通模式'));
  if (focus.episodeLabel) where.push('当前剧集：' + focus.episodeLabel + (focus.episodeId ? '（episodeId=' + focus.episodeId + '）' : ''));
  lines.push('## 用户当前正在看的工作区实时状态（随本条消息附带，优先级高于历史对话里的旧猜测）');
  if (where.length > 0) lines.push('- ' + where.join(' ｜ '));
  if (focus.shotLabels && focus.shotLabels.length > 0) {
    lines.push('- 当前选中的镜头：' + focus.shotLabels.join('、') + '（shotIds=' + JSON.stringify(focus.shotIds ?? []) + '）');
  }
  if (focus.assetLabels && focus.assetLabels.length > 0) {
    lines.push('- 当前选中/引用的资产：' + focus.assetLabels.join('、') + '（assetIds=' + JSON.stringify(focus.assetIds ?? []) + '）');
  }
  if (focus.bookTitle || (focus.chapterNos && focus.chapterNos.length > 0)) {
    lines.push('- 正在阅读的原著：' + (focus.bookTitle ? '《' + focus.bookTitle + '》' : '') + (focus.chapterNos && focus.chapterNos.length > 0 ? '第 ' + focus.chapterNos.join('、') + ' 章' : '') + (focus.bookId ? '（bookId=' + focus.bookId + '）' : ''));
  }
  if (typeof focus.timecodeSeconds === 'number') {
    lines.push('- 剪辑时间线当前位置：' + focus.timecodeSeconds.toFixed(2) + ' 秒');
  }
  if (focus.scriptQuote) {
    lines.push('- 用户当前框选/选中的文本片段：「' + focus.scriptQuote.slice(0, 800) + '」');
  }
  if (focus.note) lines.push('- 用户备注：' + focus.note);
  lines.push('规则：当用户说「这里」「这个镜头」「当前这一镜」「把这里改成…」「这段台词改一下」「这几个镜头…」等指代词而没有明确给出镜号/ID 时，必须优先把上面的「当前选中的镜头 / 选中的文本片段 / 当前剧集 / 正在阅读的原著」作为操作目标，不要再反问用户镜号，也不要默认拿项目第一镜（shots[0]）代替！只有当上面没有对应类型的选中对象、或用户明确要求扩大到整集/全项目时，才扩大范围或追问。修改上述对象前先核对它的当前版本与绑定资产（例如改天气保留角色服装发型），并在操作回执里写明实际修改了第几镜/哪个对象。');
  return lines.join('\n');
}

function mapMemoryRow(r: Record<string, unknown>): ProjectMemoryItem {
  const cat = (MEMORY_CATEGORIES as readonly string[]).includes(String(r.category)) ? (r.category as MemoryCategory) : 'worldview';
  const st = (['draft', 'inferred', 'confirmed'].includes(String(r.status)) ? String(r.status) : 'draft') as MemoryStatus;
  const lockedVal = r.locked === true || r.locked === 1 || r.locked === '1' || r.locked === 'true';
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''));
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    category: cat,
    key: String(r.key),
    content: String(r.content),
    status: st,
    locked: lockedVal,
    source: (r.source === 'agent' || r.source === 'import' ? r.source : 'user') as 'user' | 'agent' | 'import',
    createdBy: r.created_by === null || r.created_by === undefined ? null : String(r.created_by),
    updatedBy: r.updated_by === null || r.updated_by === undefined ? null : String(r.updated_by),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listProjectMemory(
  db: DbExecutor,
  projectId: string,
  filter: { category?: string; status?: string; includeLockedOnly?: boolean; limit?: number } = {},
): Promise<ProjectMemoryItem[]> {
  const where = ['project_id = ?'];
  const params: unknown[] = [projectId];
  if (filter.category) { where.push('category = ?'); params.push(filter.category); }
  if (filter.status) { where.push('status = ?'); params.push(filter.status); }
  if (filter.includeLockedOnly) { where.push('locked = ?'); params.push(1); }
  const limit = Math.min(300, Math.max(1, filter.limit ?? 120));
  const r = await db.query(
    'SELECT * FROM project_memory WHERE ' + where.join(' AND ') + ' ORDER BY CASE status WHEN \'confirmed\' THEN 0 WHEN \'draft\' THEN 1 ELSE 2 END, updated_at DESC LIMIT ' + limit,
    params,
  );
  return r.rows.map((row) => mapMemoryRow(row as Record<string, unknown>));
}

export interface UpsertMemoryInput {
  category: string;
  key: string;
  content: string;
  status?: string;
  locked?: boolean;
  source?: 'user' | 'agent' | 'import';
  userId?: string | null;
}

export async function upsertProjectMemory(db: DbExecutor, projectId: string, input: UpsertMemoryInput): Promise<{ item: ProjectMemoryItem; created: boolean }> {
  if (!(MEMORY_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new DomainError('VALIDATION_FAILED', 'category 必须是 ' + MEMORY_CATEGORIES.join('/'));
  }
  const key = String(input.key ?? '').trim().slice(0, 120);
  const content = String(input.content ?? '').trim().slice(0, 6000);
  if (!key) throw new DomainError('VALIDATION_FAILED', '记忆标题 key 不能为空');
  if (!content) throw new DomainError('VALIDATION_FAILED', '记忆内容 content 不能为空');
  const status = input.status && ['draft', 'inferred', 'confirmed'].includes(input.status) ? input.status : 'confirmed';
  const source = input.source ?? 'user';
  const locked = input.locked === true;
  const nowIso = new Date().toISOString();

  const existing = await db.query(
    'SELECT * FROM project_memory WHERE project_id = ? AND category = ? AND key = ? LIMIT 1',
    [projectId, input.category, key],
  );
  const prev = existing.rows[0] ? mapMemoryRow(existing.rows[0] as Record<string, unknown>) : null;
  if (prev && prev.locked && source === 'agent' && prev.content !== content) {
    throw new DomainError('CONFLICT', '记忆「' + key + '」已被用户锁定，Agent 不能直接覆盖；请先请用户解锁或确认修改', { code: 'MEMORY_LOCKED' });
  }
  if (prev) {
    const r = await db.query(
      'UPDATE project_memory SET content = ?, status = ?, locked = ?, updated_by = ?, updated_at = ? WHERE id = ? RETURNING *',
      [content, prev.locked && source === 'agent' ? prev.status : status, (locked || (source === 'agent' ? prev.locked : false)) ? 1 : 0, input.userId ?? null, nowIso, prev.id],
    );
    return { item: mapMemoryRow(r.rows[0] as Record<string, unknown>), created: false };
  }
  const id = randomUUID();
  const r = await db.query(
    'INSERT INTO project_memory (id, project_id, category, key, content, status, locked, source, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *',
    [id, projectId, input.category, key, content, status, locked ? 1 : 0, source, input.userId ?? null, input.userId ?? null, nowIso, nowIso],
  );
  return { item: mapMemoryRow(r.rows[0] as Record<string, unknown>), created: true };
}

export async function updateProjectMemoryById(
  db: DbExecutor,
  projectId: string,
  memoryId: string,
  patch: { content?: string; status?: string; locked?: boolean; key?: string },
  userId?: string | null,
): Promise<ProjectMemoryItem> {
  const cur = await db.query('SELECT * FROM project_memory WHERE id = ? AND project_id = ? LIMIT 1', [memoryId, projectId]);
  if (!cur.rows[0]) throw new DomainError('NOT_FOUND', '记忆不存在');
  const prev = mapMemoryRow(cur.rows[0] as Record<string, unknown>);
  const nextContent = patch.content !== undefined ? String(patch.content).trim().slice(0, 6000) : prev.content;
  const nextKey = patch.key !== undefined ? String(patch.key).trim().slice(0, 120) : prev.key;
  const nextStatus = patch.status && ['draft', 'inferred', 'confirmed'].includes(patch.status) ? patch.status : prev.status;
  const nextLocked = patch.locked !== undefined ? Boolean(patch.locked) : prev.locked;
  if (!nextKey || !nextContent) throw new DomainError('VALIDATION_FAILED', '记忆标题和内容不能为空');
  const r = await db.query(
    'UPDATE project_memory SET key = ?, content = ?, status = ?, locked = ?, updated_by = ?, updated_at = ? WHERE id = ? RETURNING *',
    [nextKey, nextContent, nextStatus, nextLocked ? 1 : 0, userId ?? null, new Date().toISOString(), prev.id],
  );
  return mapMemoryRow(r.rows[0] as Record<string, unknown>);
}

export async function deleteProjectMemoryById(db: DbExecutor, projectId: string, memoryId: string, actor: Actor): Promise<boolean> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const r = await db.query<{ id: string }>('DELETE FROM project_memory WHERE id = ? AND project_id = ? RETURNING id', [memoryId, projectId]);
  return r.rows.length > 0;
}

export async function readLockedKeys(db: DbExecutor, projectId: string): Promise<Set<string>> {
  const r = await db.query<{ category: string; key: string }>('SELECT category, key FROM project_memory WHERE project_id = ? AND locked = ?', [projectId, 1]);
  return new Set(r.rows.map((row) => row.category + '/' + row.key));
}

/** Compact prompt block: confirmed memories are authoritative; inferred/draft ones are labelled as non-final. */
export function describeProjectMemoryForPrompt(items: ProjectMemoryItem[]): string {
  if (!items || items.length === 0) return '';
  const lines: string[] = [
    '## 项目长期创作记忆（跨会话共享；confirmed=用户定稿必须遵守，inferred/draft=参考草稿未经确认不得当作硬性事实写死）',
  ];
  const byCat = new Map<MemoryCategory, ProjectMemoryItem[]>();
  for (const it of items) {
    const arr = byCat.get(it.category) ?? [];
    arr.push(it);
    byCat.set(it.category, arr);
  }
  let budget = 0;
  for (const cat of MEMORY_CATEGORIES) {
    const arr = byCat.get(cat);
    if (!arr || arr.length === 0) continue;
    lines.push('【' + MEMORY_CATEGORY_LABELS[cat] + '】');
    for (const it of arr.slice(0, 20)) {
      const line = '- ' + it.key + '：' + it.content.slice(0, 600) + '（' + MEMORY_STATUS_LABELS[it.status] + (it.locked ? '·已锁定' : '') + '）';
      if (budget + line.length > 9000) break;
      lines.push(line);
      budget += line.length;
    }
  }
  return lines.join('\n');
}
