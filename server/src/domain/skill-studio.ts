import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { listProjectSkills, resolveEffectiveSkill, writeTeamSkillProjectEnabled } from './skills.js';
import { compileSkillPlan } from './skill-compile.js';
import { freezeSkillQuote, type FrozenQuote } from './frozen-quote.js';
import { listSkillPresets } from './skill-presets.js';
	
/**
 * Skill Studio: the 12-category marketplace overlay, default-on built-in core skill
 * (视觉资产前期制作), project-level enable/disable settings, visual DAG blueprints and the
 * one-click preflight -> frozen quote pipeline. Existing skill_release / compile / quote tables
 * remain the source of truth; this module adds the studio presentation & composition layer.
 */

export interface SkillCategoryInfo { key: string; label: string; builtinSkills: string[]; }

export const SKILL_CATEGORIES: SkillCategoryInfo[] = [
  { key: 'creative', label: '创意策划', builtinSkills: ['小说改编', '短剧策划', '广告策划', '剧情分析'] },
  { key: 'screenwriting', label: '编剧', builtinSkills: ['大纲设计', '人物小传', '对白优化', '剧情续写'] },
  { key: 'director', label: '导演', builtinSkills: ['拆镜', '景别设计', '运镜设计', '节奏控制'] },
  { key: 'art', label: '美术', builtinSkills: ['画风设计', '色彩设计', '视觉规范'] },
  { key: 'character', label: '角色', builtinSkills: ['多视图立绘', '表情设定', '服装设计', '角色一致性'] },
  { key: 'scene', label: '场景', builtinSkills: ['场景设定', '多机位参考', '昼夜变化'] },
  { key: 'prop', label: '道具', builtinSkills: ['道具设定', '细节图', '比例控制'] },
  { key: 'storyboard', label: '分镜', builtinSkills: ['分镜绘制', '构图优化', '关键帧生成'] },
  { key: 'video', label: '视频', builtinSkills: ['文生视频', '图生视频', '首尾帧', '多参考生成'] },
  { key: 'audio', label: '声音', builtinSkills: ['配音', '音色匹配', '音效设计'] },
  { key: 'post', label: '后期', builtinSkills: ['智能剪辑', '字幕', '转场', '色彩调整'] },
  { key: 'quality', label: '质量检查', builtinSkills: ['穿帮检查', '画面一致性', '剧情连续性'] },
];

export interface CoreSkillNode { key: string; label: string; children: string[]; optional?: boolean; }
export interface CoreSkillInfo {
  key: string; title: string; description: string; defaultEnabled: boolean;
  branches: CoreSkillNode[]; depthByTemplate: Record<string, string[]>;
}

export const CORE_VISUAL_ASSET_PREP: CoreSkillInfo = {
  key: 'visual-asset-prep',
  title: '视觉资产前期制作',
  description: '制作漫剧或短剧时，自动分析需要提前准备的视觉资产：先做剧本分析，再按项目类型决定准备深度，输出全局视觉风格、角色资产、场景资产、道具资产与分镜参考的准备清单。简单的产品宣传片不执行完整的人物立绘流程。',
  defaultEnabled: true,
  branches: [
    { key: 'style', label: '全局视觉风格', children: ['风格参考图', '色彩规范', '光影规范', '人物比例规范'] },
    { key: 'characters', label: '角色资产', children: ['角色详细信息', '正面、侧面、背面立绘', '面部特写', '表情参考', '服装版本', '身高比例关系'] },
    { key: 'scenes', label: '场景资产', children: ['全景参考图', '不同机位', '空间布局', '昼夜和天气变化'] },
    { key: 'props', label: '道具资产', children: ['道具设定', '细节图', '比例控制'], optional: true },
    { key: 'storyboard', label: '分镜参考', children: ['构图', '人物位置', '关键帧', '镜头运动'] },
  ],
  depthByTemplate: {
    comic_drama: ['剧本分析', '全局视觉风格', '角色资产（正侧背立绘/面部特写/表情/服装）', '场景资产（全景/机位/布局/昼夜天气）', '道具资产', '分镜参考'],
    live_drama: ['剧本分析', '全局视觉风格（色彩/光影/比例）', '角色定妆与服装版本', '场景勘景参考', '分镜参考'],
    brand_film: ['创意与风格参考', '产品/主体设定', '场景与光影规范', '分镜参考'],
  },
};

export interface SkillVersionInfo { id: string; version: string; status: string; pinned: boolean; granted: boolean; disabledReason: string | null; }
export interface SkillMarketItem {
  packageId: string; title: string; description: string; kind: string; scope: string; origin: string;
  category: string; categoryLabel: string; enabled: boolean; builtin: boolean;
  effectiveVersion: string; versions: SkillVersionInfo[];
  tools: string[]; requires: string[]; provides: string[]; permissions: string[];
  priceHint: { unit: string; unitAmountMinor: number; currency: string; minimumChargeMinor: number } | null;
  failureHint: string;
}
export interface BlueprintNode { id: string; packageId: string; title?: string; x?: number; y?: number; retryMode?: 'retry_failed_only' | 'skip' | 'requote'; params?: Record<string, string>; }
export interface BlueprintEdge { from: string; to: string; slot?: string; }
export interface SkillBlueprint {
  id: string; projectId: string | null; name: string; category: string; description: string;
  graph: { nodes: BlueprintNode[]; edges: BlueprintEdge[] }; updatedAt: string;
}
export interface SkillStudioState {
  categories: SkillCategoryInfo[];
  coreSkill: CoreSkillInfo;
  items: SkillMarketItem[];
  blueprints: SkillBlueprint[];
  presets: Array<Record<string, unknown>>;
  builtinPresets: Array<{ name: string; title: string; packageIds: string[] }>;
  failureRecovery: Array<{ code: string; label: string; action: string }>;
}
export interface SkillPreflightIssue {
  code: string; message: string; hint: string; nodeKey?: string | null; skillPackageId?: string | null; slot?: string | null;
  remedies?: string[]; providers?: Array<{ packageId: string; title: string }>;
}
export interface SkillStudioPreflight {
  ready: boolean; packageIds: string[]; plan: Record<string, unknown> | null;
  quote: FrozenQuote | null; issues: SkillPreflightIssue[];
  totalMinor: number; currency: string; expiresAt: string | null;
}

export const SKILL_FAILURE_RECOVERY = [
  { code: 'RETRY_FAILED_ONLY', label: '仅重试失败节点', action: '重新预检并报价后，仅对失败节点重新提交，成功结果不重复计费' },
  { code: 'SKIP_FAILED', label: '跳过失败继续', action: '跳过失败分支，继续执行无依赖的下游节点' },
  { code: 'REQUOTE', label: '重新报价', action: '按当前路由与价格重新生成冻结报价，旧报价标记失效' },
  { code: 'CANCEL_BATCH', label: '取消剩余批次', action: '取消批次中尚未执行的节点并释放对应预算预留' },
];

function guessCategory(packageId: string, kind: string): string {
  if (packageId === 'builtin.breakdown') return 'director';
  if (packageId === 'builtin.style') return 'art';
  if (packageId === 'builtin.character') return 'character';
  if (packageId === 'builtin.scene') return 'scene';
  if (packageId === 'builtin.board') return 'storyboard';
  if (packageId === 'builtin.motion') return 'video';
  if (kind === 'video') return 'video';
  if (kind === 'image') return 'storyboard';
  if (kind === 'workflow') return 'director';
  if (kind === 'guide') return 'quality';
  return 'other';
}

function categoryLabel(key: string): string {
  return SKILL_CATEGORIES.find((c) => c.key === key)?.label ?? key;
}

const LOCAL_TOOLS = new Set(['derive.local', 'analyze.local']);
const TOOL_OPERATION: Record<string, string> = {
  'image.generate': 'image.generate', 'image.reference': 'image.reference',
  'video.generate': 'video.generate', 'video.firstFrame': 'video.firstFrame', 'video.extend': 'video.extend',
  'text.generate': 'text.generate',
};

/** Best-effort unit-price hint for the first billable tool a skill declares. */
async function priceHintFor(db: DbExecutor, tools: string[]): Promise<SkillMarketItem['priceHint']> {
  const tool = tools.find((t) => !LOCAL_TOOLS.has(t)) ?? tools[0] ?? '';
  if (!tool) return null;
  if (LOCAL_TOOLS.has(tool)) return { unit: 'request', unitAmountMinor: 0, currency: 'CNY', minimumChargeMinor: 0 };
  const op = TOOL_OPERATION[tool] ?? tool;
  try {
    const rows = await db.query<{ unit: string; unit_amount: number | string; minimum_charge: number | string; currency: string }>(
      "SELECT rvi.unit AS unit, rvi.unit_amount AS unit_amount, rvi.minimum_charge AS minimum_charge, rv.currency AS currency FROM route_capability rc JOIN provider_channel c ON c.id = rc.channel_id JOIN rate_version rv ON rv.channel_id = c.id AND rv.version = c.rate_table_version JOIN rate_version_item rvi ON rvi.rate_version_id = rv.id WHERE rc.status IN ('enabled', 'trial') AND c.status = 'active' AND rc.operation = ? AND rvi.operation = ? ORDER BY c.created_at ASC LIMIT 1",
      [op, op],
    );
    const r = rows.rows[0];
    if (!r) return null;
    return { unit: r.unit, unitAmountMinor: Number(r.unit_amount), currency: r.currency, minimumChargeMinor: Number(r.minimum_charge) };
  } catch { return null; }
}

function failureHintFor(origin: string, kind: string): string {
  if (origin === 'builtin') return '本地或内置能力失败时可单独重试该节点，不重复计费已完成节点；也可跳过或重新报价。';
  return '团队/自定义 Skill 失败时仅重试失败节点；如需排除可冻结版本并重新报价，原报价会标记失效。';
}

function parseGraph(raw: unknown): { nodes: BlueprintNode[]; edges: BlueprintEdge[] } {
  let obj: unknown = raw;
  if (typeof raw === 'string') { try { obj = JSON.parse(raw); } catch { obj = {}; } }
  const rec = (obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}) as Record<string, unknown>;
  const nodes: BlueprintNode[] = Array.isArray(rec.nodes)
    ? rec.nodes.filter((n): n is Record<string, unknown> => Boolean(n && typeof n === 'object')).map((n, i) => ({
        id: typeof n.id === 'string' && n.id.trim() ? n.id.trim() : 'n' + (i + 1),
        packageId: typeof n.packageId === 'string' ? n.packageId.trim() : '',
        ...(typeof n.title === 'string' && n.title ? { title: n.title } : {}),
        ...(typeof n.x === 'number' ? { x: n.x } : {}),
        ...(typeof n.y === 'number' ? { y: n.y } : {}),
        ...(n.retryMode === 'retry_failed_only' || n.retryMode === 'skip' || n.retryMode === 'requote' ? { retryMode: n.retryMode } : {}),
        ...(n.params && typeof n.params === 'object' && !Array.isArray(n.params) ? { params: n.params as Record<string, string> } : {}),
      }))
    : [];
  const edges: BlueprintEdge[] = Array.isArray(rec.edges)
    ? rec.edges.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object')).map((e) => ({
        from: typeof e.from === 'string' ? e.from : '',
        to: typeof e.to === 'string' ? e.to : '',
        ...(typeof e.slot === 'string' && e.slot ? { slot: e.slot } : {}),
      })).filter((e) => e.from && e.to)
    : [];
  return { nodes, edges };
}

function mapBlueprint(r: Record<string, unknown>): SkillBlueprint {
  const graph = parseGraph(r.graph_json);
  return {
    id: String(r.id), projectId: (r.project_id as string | null) ?? null, name: String(r.name ?? ''),
    category: String(r.category ?? 'workflow'), description: String(r.description ?? ''),
    graph, updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at ?? ''),
  };
}

async function readSettings(db: DbExecutor, projectId: string): Promise<Map<string, { enabled: boolean; category: string }>> {
  const rows = await db.query<{ package_id: string; enabled: boolean | number; category: string }>(
    'SELECT package_id, enabled, category FROM skill_project_setting WHERE project_id = ?', [projectId],
  ).catch(() => ({ rows: [] as Array<{ package_id: string; enabled: boolean | number; category: string }> }));
  return new Map(rows.rows.map((r) => [r.package_id, { enabled: r.enabled === true || Number(r.enabled) === 1, category: r.category }]));
}

async function readBlueprints(db: DbExecutor, projectId: string): Promise<SkillBlueprint[]> {
  const rows = await db.query<Record<string, unknown>>(
    'SELECT * FROM skill_workflow_blueprint WHERE project_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100', [projectId],
  ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  return rows.rows.map(mapBlueprint);
}

export async function getSkillStudio(db: DbExecutor, actor: Actor, projectId: string): Promise<SkillStudioState> {
  const listed = await listProjectSkills(db, actor, projectId);
  const presets = await listSkillPresets(db, actor, projectId);
  const settings = await readSettings(db, projectId);
  const blueprints = await readBlueprints(db, projectId);
  const items: SkillMarketItem[] = [];
  for (const s of listed.skills) {
    const st = settings.get(s.packageId);
    const category = st?.category && SKILL_CATEGORIES.some((c) => c.key === st.category) ? st.category : guessCategory(s.packageId, s.kind);
    items.push({
      packageId: s.packageId, title: s.title, description: s.description, kind: s.kind, scope: s.scope, origin: s.origin,
      category, categoryLabel: categoryLabel(category), enabled: st ? st.enabled : true, builtin: s.origin === 'builtin',
      effectiveVersion: s.effective.version,
      versions: s.versions.map((v) => ({ id: v.id, version: v.version, status: v.status, pinned: v.pinned, granted: v.granted, disabledReason: v.disabledReason })),
      tools: s.effective.tools, requires: s.effective.requires, provides: s.effective.provides, permissions: s.permissions,
      priceHint: await priceHintFor(db, s.effective.tools),
      failureHint: failureHintFor(s.origin, s.kind),
    });
  }
  items.sort((a, b) => (a.builtin === b.builtin ? 0 : a.builtin ? -1 : 1) || a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
  return {
    categories: SKILL_CATEGORIES, coreSkill: CORE_VISUAL_ASSET_PREP, items, blueprints,
    presets: presets.presets as unknown as Array<Record<string, unknown>>,
    builtinPresets: presets.builtin, failureRecovery: SKILL_FAILURE_RECOVERY,
  };
}

export async function toggleSkillSetting(db: Database, actor: Actor, projectId: string, packageId: string, enabled: boolean, category?: string): Promise<SkillStudioState> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const pkg = packageId.trim();
  if (!pkg) throw new DomainError('VALIDATION_FAILED', 'packageId is required');
  // Ensure the package is visible (or still actively granted) to this project before storing a setting.
  const listed = await listProjectSkills(db, actor, projectId);
  const found = listed.skills.find((s) => s.packageId === pkg);
  if (!found) {
    const grantCheck = await db.query<{ id: string }>(
      "SELECT g.id FROM skill_grant g JOIN skill_release r ON r.id = g.release_id WHERE g.project_id = ? AND r.package_id = ? AND g.status = 'active' LIMIT 1",
      [projectId, pkg],
    );
    if (!grantCheck.rows[0]) throw new DomainError('NOT_FOUND', 'Skill 包不可用或未授权给当前项目', { packageId: pkg, code: 'SKILL_NOT_GRANTED' });
  }
  const cur = (await readSettings(db, projectId)).get(pkg);
  const cat = category && SKILL_CATEGORIES.some((c) => c.key === category) ? category : (cur?.category ?? guessCategory(pkg, found?.kind ?? 'image'));
  const nowIso = new Date().toISOString();
  if (pkg.startsWith('team.')) {
    // Team package switch = real project enable/disable (enforced by resolveEffectiveSkill & read_skill_doc).
    await db.transaction(async (tx) => {
      await writeTeamSkillProjectEnabled(tx, {
        projectId, packageId: pkg, enabled, category: cat, actorUserId: actor.userId, nowIso,
        releaseId: found?.effective.id ?? null, sourceLabel: 'Skill Studio 开关',
        note: (enabled ? '在 Skill Studio 启用「' : '在 Skill Studio 停用「') + (found?.title ?? pkg) + '」',
      });
    });
    return getSkillStudio(db, actor, projectId);
  }
  await db.query(
    'INSERT INTO skill_project_setting (project_id, package_id, enabled, category, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (project_id, package_id) DO UPDATE SET enabled = excluded.enabled, category = excluded.category, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    [projectId, pkg, enabled ? 1 : 0, cat, actor.userId, nowIso],
  );
  return getSkillStudio(db, actor, projectId);
}

export async function saveSkillBlueprint(db: Database, actor: Actor, projectId: string, input: { id?: string | null; name?: string; category?: string; description?: string; graph?: unknown }): Promise<{ blueprint: SkillBlueprint }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const graph = parseGraph(input.graph);
  if (graph.nodes.length === 0) throw new DomainError('VALIDATION_FAILED', '编排至少需要一个 Skill 节点', { code: 'BLUEPRINT_EMPTY' });
  const ids = new Set<string>();
  for (const n of graph.nodes) {
    if (!n.id.trim() || ids.has(n.id)) throw new DomainError('VALIDATION_FAILED', '节点 id 缺失或重复：' + n.id, { code: 'BLUEPRINT_INVALID' });
    ids.add(n.id);
    if (!n.packageId) throw new DomainError('VALIDATION_FAILED', '节点 ' + n.id + ' 未选择 Skill', { code: 'BLUEPRINT_INVALID' });
  }
  for (const e of graph.edges) {
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) throw new DomainError('VALIDATION_FAILED', '连线指向无效节点', { code: 'BLUEPRINT_INVALID' });
  }
  const name = (input.name ?? '').trim().slice(0, 120) || '自定义编排';
  const category = (input.category ?? 'workflow').trim().slice(0, 40) || 'workflow';
  const description = (input.description ?? '').trim().slice(0, 1000);
  const nowIso = new Date().toISOString();
  const existingId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null;
  if (existingId) {
    const own = await db.query<{ id: string }>('SELECT id FROM skill_workflow_blueprint WHERE id = ? AND project_id = ?', [existingId, projectId]);
    if (own.rows[0]) {
      await db.query('UPDATE skill_workflow_blueprint SET name = ?, category = ?, description = ?, graph_json = ?, updated_at = ? WHERE id = ?', [name, category, description, JSON.stringify(graph), nowIso, existingId]);
      const row = await db.query<Record<string, unknown>>('SELECT * FROM skill_workflow_blueprint WHERE id = ?', [existingId]);
      return { blueprint: mapBlueprint(row.rows[0]!) };
    }
  }
  const id = randomUUID();
  await db.query(
    'INSERT INTO skill_workflow_blueprint (id, project_id, name, category, description, graph_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, projectId, name, category, description, JSON.stringify(graph), actor.userId, nowIso, nowIso],
  );
  const row = await db.query<Record<string, unknown>>('SELECT * FROM skill_workflow_blueprint WHERE id = ?', [id]);
  return { blueprint: mapBlueprint(row.rows[0]!) };
}

export async function deleteSkillBlueprint(db: Database, actor: Actor, projectId: string, blueprintId: string): Promise<{ deleted: boolean }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  await db.query('DELETE FROM skill_workflow_blueprint WHERE id = ? AND project_id = ?', [blueprintId, projectId]);
  return { deleted: true };
}

function localizeIssueText(raw: string, code: string, slot?: string | null): string {
  const s = String(raw ?? '');
  if (/[\u4e00-\u9fa5]/.test(s)) return s;
  const mSlot = s.match(/slot\s+([a-zA-Z0-9_.-]+)/);
  const slotKey = slot || (mSlot ? mSlot[1] : null);
  if (code === 'INPUT_MISSING' || /binds a .* for slot|requires slot|missing slot/i.test(s)) {
    const labels: Record<string, string> = {
      look: '角色定妆（look）', styleGuide: '全局画风规范（styleGuide）', style: '全局画风规范（styleGuide）',
      shotNotes: '镜头拆解清单（shotNotes）', boardFrame: '分镜首帧（boardFrame）', sceneRefs: '场景参考（sceneRefs）',
      brief: '项目创作定位（brief）', character: '角色资产', costume: '服装设定', scene: '场景资产', prop: '道具设定',
    };
    const label = slotKey ? (labels[slotKey] ?? slotKey) : '前置输入';
    return '缺少前置输入槽位「' + label + '」：所选镜头尚未绑定提供该输入的设定资产或上游产物。';
  }
  if (code === 'NO_SHOTS') return '当前项目还没有可用于生成和预检的镜头。';
  if (code === 'SKILL_NOT_GRANTED') return '所选 Skill 尚未授权给当前项目。';
  if (code === 'ROUTE_UNAVAILABLE' || code === 'NO_ROUTE') return '当前项目暂无可用或已验证通过的模型路由。';
  return '当前 Skill 组合在编译校验时发现未满足的条件（' + code + '）。';
}

function issueFromError(err: unknown): SkillPreflightIssue {
  if (err instanceof DomainError) {
    const details = (err.details ?? {}) as Record<string, unknown>;
    const code = typeof details.code === 'string' ? details.code : 'PREFLIGHT_FAILED';
    const providers = Array.isArray(details.providers)
      ? (details.providers as Array<Record<string, unknown>>).filter((p) => p && typeof p.packageId === 'string').map((p) => ({ packageId: String(p.packageId), title: String(p.title ?? p.packageId) }))
      : undefined;
    const remedies = Array.isArray(details.remedies) ? (details.remedies as unknown[]).filter((x): x is string => typeof x === 'string') : undefined;
    return {
      code, message: localizeIssueText(err.message, code, typeof details.slot === 'string' ? details.slot : null), hint: hintForCode(code),
      ...(typeof details.slot === 'string' ? { slot: details.slot } : {}),
      ...(typeof details.skillPackageId === 'string' ? { skillPackageId: details.skillPackageId } : {}),
      ...(providers && providers.length ? { providers } : {}),
      ...(remedies && remedies.length ? { remedies } : {}),
    };
  }
  return { code: 'PREFLIGHT_FAILED', message: err instanceof Error ? err.message : String(err), hint: '请检查所选 Skill 是否需要额外输入或路由尚未配置。' };
}

function hintForCode(code: string): string {
  switch (code) {
    case 'SKILL_NOT_GRANTED': return '该团队 Skill 尚未授权给当前项目，请联系管理员授权或从编排中移除。';
    case 'INPUT_MISSING': return '缺少前置输入或所选 Skill 需要提供外部输入/上游 Skill 输出；可补充外部输入或加入提供该槽位的 Skill。';
    case 'NO_SHOTS': return '当前项目还没有可编译的镜头，请先拆分或创建分镜。';
    case 'NO_ROUTE': case 'ROUTE_UNAVAILABLE': return '当前项目没有可用的模型路由，请在模型配置中启用并验证对应能力。';
    case 'PLAN_NOT_CONFIRMABLE': return '编译计划还有未解决的问题，先按问题提示补全后再预检。';
    case 'REQUOTE_REQUIRED': return '报价已失效，请重新预检生成新报价。';
    case 'ROUTE_NOT_PRICED': return '所选路由尚未配置价格表，请管理员补齐计费单价。';
    default: return '请根据提示调整 Skill 组合、外部输入或项目配置后重试。';
  }
}

export async function preflightSkillStudio(
  db: Database, actor: Actor, projectId: string,
  input: { packageIds?: string[]; blueprintId?: string; shotIds?: string[]; externalInputs?: Record<string, string> },
): Promise<SkillStudioPreflight> {
  await requireProjectPermission(db, actor, projectId, 'read');
  let packageIds = Array.isArray(input.packageIds) ? input.packageIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()) : [];
  if (packageIds.length === 0 && input.blueprintId) {
    const bp = (await readBlueprints(db, projectId)).find((b) => b.id === input.blueprintId);
    if (!bp) throw new DomainError('NOT_FOUND', '编排方案不存在', { blueprintId: input.blueprintId });
    packageIds = [...new Set(bp.graph.nodes.map((n) => n.packageId).filter((x) => x.length > 0))];
  }
  packageIds = [...new Set(packageIds)];
  if (packageIds.length === 0) {
    return {
      ready: false, packageIds: [], plan: null, quote: null,
      issues: [{ code: 'EMPTY_SELECTION', message: '尚未选择任何 Skill 包', hint: '请从 Skill 市场或节点的下拉列表中添加至少一个 Skill。' }],
      totalMinor: 0, currency: 'CNY', expiresAt: null,
    };
  }
  const externalInputs = input.externalInputs && typeof input.externalInputs === 'object' ? input.externalInputs : {};
  let plan: Awaited<ReturnType<typeof compileSkillPlan>>;
  try {
    plan = await compileSkillPlan(db, actor, {
      projectId, packageIds,
      ...(Array.isArray(input.shotIds) ? { shotIds: input.shotIds } : {}),
      ...(Object.keys(externalInputs).length > 0 ? { externalInputs } : {}),
    });
  } catch (err) {
    return { ready: false, packageIds, plan: null, quote: null, issues: [issueFromError(err)], totalMinor: 0, currency: 'CNY', expiresAt: null };
  }
  const issues: SkillPreflightIssue[] = (plan.issues ?? []).map((it) => ({
    code: it.code, message: localizeIssueText(it.message, it.code, (it as { slot?: string | null }).slot), hint: it.hint,
    nodeKey: it.nodeKey, skillPackageId: it.skillPackageId, slot: it.slot,
    ...(it.remedies && it.remedies.length ? { remedies: it.remedies } : {}),
    ...(it.providers && it.providers.length ? { providers: it.providers.map((p) => ({ packageId: p.packageId, title: p.title })) } : {}),
  }));
  if (!plan.confirmable) {
    return {
      ready: false, packageIds,
      plan: { version: plan.version, digest: plan.digest, nodeCount: plan.nodeCount, selection: plan.selection, nodes: plan.nodes, edges: plan.edges, shared: plan.shared },
      quote: null, issues: issues.length ? issues : [{ code: 'PLAN_NOT_CONFIRMABLE', message: '编译计划尚有未解决的问题', hint: hintForCode('PLAN_NOT_CONFIRMABLE') }],
      totalMinor: 0, currency: 'CNY', expiresAt: null,
    };
  }
  try {
    const quote = await freezeSkillQuote(db, actor, {
      projectId, packageIds,
      ...(Array.isArray(input.shotIds) ? { shotIds: input.shotIds } : {}),
      ...(Object.keys(externalInputs).length > 0 ? { externalInputs } : {}),
    });
    return {
      ready: true, packageIds,
      plan: { version: plan.version, digest: plan.digest, nodeCount: plan.nodeCount, selection: plan.selection, nodes: plan.nodes, edges: plan.edges, shared: plan.shared },
      quote, issues, totalMinor: quote.totalAmount, currency: quote.currency, expiresAt: quote.expiresAt,
    };
  } catch (err) {
    return {
      ready: false, packageIds,
      plan: { version: plan.version, digest: plan.digest, nodeCount: plan.nodeCount, selection: plan.selection, nodes: plan.nodes, edges: plan.edges, shared: plan.shared },
      quote: null, issues: [...issues, issueFromError(err)],
      totalMinor: 0, currency: 'CNY', expiresAt: null,
    };
  }
}

export { resolveEffectiveSkill };
