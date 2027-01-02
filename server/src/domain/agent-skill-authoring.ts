import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';
import {
  ALLOWED_SKILL_PERMISSIONS, ALLOWED_SKILL_TOOLS, SKILL_KINDS,
  isTeamSkillProjectEnabled, listSkillReleases, resolveEffectiveSkill, validateSkillManifest, writeTeamSkillProjectEnabled,
  type ImportSkillInput, type SkillKind, type SkillReleaseRecord, type SkillStatus,
} from './skills.js';
import { derivePromptDirectiveFromInstructions } from './prompt-builder.js';

/**
 * Project-scoped agent skill authoring.
 *
 * Unlike admin-managed `importSkillRelease` (instance admin, arbitrary `team.*`), an agent acting
 * inside a conversation can author packages ONLY under its own project's namespace:
 *
 *   team.agent.p<projectTag>.<slug>
 *
 * and only with `content_write` on THAT project (reviewer / non-member -> FORBIDDEN). Ownership is
 * double-checked via both the packageId prefix and `source = 'agent-project:' + projectId`.
 * Release content is immutable: editing a skill always creates a new semver release; lifecycle
 * transitions follow the same draft -> published state machine and per-project skill_grant /
 * skill_pin rows, appending skill_audit and project_event records.
 *
 * Creating or editing a skill NEVER calls a vendor model and never bypasses budget confirmation:
 * billable execution still goes through frozen quotes / confirmation cards, or explicit
 * generate_image / generate_video confirmations in chat.
 */

export const AGENT_SKILL_NAMESPACE_PREFIX = 'team.agent.p';
const AGENT_SKILL_SOURCE_PREFIX = 'agent-project:';
const BUILTIN_SKILL_IDS = new Set(['breakdown', 'style', 'character', 'scene', 'board', 'motion']);
const BUILTIN_OUTPUT_SLOTS = new Set(['shotNotes', 'styleGuide', 'characterSheet', 'sceneRefs', 'boardFrame', 'videoTake']);

export function projectTagOf(projectId: string): string {
  const clean = projectId.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (clean || 'p0').slice(0, 16);
}

export function agentSkillPrefixForProject(projectId: string): string {
  return AGENT_SKILL_NAMESPACE_PREFIX + projectTagOf(projectId) + '.';
}

export function agentSourceTag(projectId: string): string {
  return AGENT_SKILL_SOURCE_PREFIX + projectId;
}

function slugifySlug(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('..') || /[\\/]/.test(trimmed) || trimmed.toLowerCase().startsWith('builtin.')) {
    throw new DomainError('VALIDATION_FAILED', 'slug 不允许包含路径分隔符、.. 或 builtin. 前缀', { code: 'SKILL_SLUG_INVALID', slug: raw });
  }
  const s = trimmed.toLowerCase()
    .replace(/^team\.agent\..*?\./, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .slice(0, 48);
  const cleaned = s.replace(/[.-]/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cleaned) || cleaned.length < 2) {
    throw new DomainError('VALIDATION_FAILED', 'slug 需为至少 2 个字符的英文/数字短标识（如 rain-noir、portrait-look），只允许小写字母、数字、连字符和下划线', {
      code: 'SKILL_SLUG_INVALID', slug: raw,
    });
  }
  return cleaned;
}

export function agentPackageIdFor(projectId: string, slugOrPackageId: string): string {
  const prefix = agentSkillPrefixForProject(projectId);
  const raw = (slugOrPackageId || '').trim();
  if (!raw) throw new DomainError('VALIDATION_FAILED', 'slug 或 packageId 不能为空');
  if (raw.startsWith('team.agent.')) {
    if (!raw.startsWith(prefix)) {
      throw new DomainError('FORBIDDEN', '只能管理当前项目命名空间（' + prefix + '*）下的自建 Skill，不能跨项目修改或授权', {
        code: 'SKILL_NAMESPACE_FORBIDDEN', packageId: raw,
      });
    }
    const slug = slugifySlug(raw.slice(prefix.length));
    return prefix + slug;
  }
  return prefix + slugifySlug(raw);
}

function skillIdForSlug(slug: string): string {
  const base = 'sk_' + slug.replace(/-/g, '_').replace(/[^a-z0-9_]/g, '').slice(0, 40);
  return base.length >= 4 ? base : base + '01';
}

function normalizeAfter(rawAfter: unknown): string[] {
  if (!Array.isArray(rawAfter)) return [];
  const out: string[] = [];
  for (const item of rawAfter) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const t = item.trim();
    const short = t.includes('.') ? (t.split('.').pop() || t) : t;
    const mapped = BUILTIN_SKILL_IDS.has(short) ? short : skillIdForSlug(slugifySlug(short));
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out.slice(0, 20);
}

function cleanSlots(raw: unknown, field: string, max: number): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new DomainError('VALIDATION_FAILED', field + ' 必须是字符串数组', { code: 'SKILL_MANIFEST_INVALID', field });
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = item.trim();
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}\??$/.test(t)) {
      throw new DomainError('VALIDATION_FAILED', field + ' 中的槽位名不合法：' + t + '（槽名使用字母数字与连字符，可选槽末尾加 ?）', { code: 'SKILL_MANIFEST_INVALID', field });
    }
    const normalized = t.endsWith('?') ? t.slice(0, -1) + '?' : t;
    if (!out.includes(normalized)) out.push(normalized);
  }
  if (out.length > max) throw new DomainError('VALIDATION_FAILED', field + ' 最多 ' + String(max) + ' 项', { code: 'SKILL_MANIFEST_INVALID', field });
  return out;
}

const DEFAULT_OPERATION_BY_KIND: Record<string, string> = {
  image: 'image.reference',
  video: 'video.firstFrame',
  local: 'derive.local',
  workflow: 'derive.local',
  guide: 'derive.local',
};

function resolveTools(kind: string, operation: unknown, rawTools: unknown): { tools: string[]; primaryOperation: string } {
  let primary = typeof operation === 'string' && operation.trim() ? operation.trim() : (DEFAULT_OPERATION_BY_KIND[kind] ?? 'derive.local');
  if (!(ALLOWED_SKILL_TOOLS as readonly string[]).includes(primary)) {
    throw new DomainError('VALIDATION_FAILED', 'operation 不在允许的技能操作白名单内：' + primary, { code: 'SKILL_MANIFEST_INVALID', field: 'operation', allowed: ALLOWED_SKILL_TOOLS });
  }
  if (rawTools !== undefined) {
    if (!Array.isArray(rawTools) || rawTools.some((t) => typeof t !== 'string')) {
      throw new DomainError('VALIDATION_FAILED', 'tools 必须是字符串数组', { code: 'SKILL_MANIFEST_INVALID', field: 'tools' });
    }
    const list = rawTools.map((t) => (t as string).trim()).filter(Boolean);
    if (list.length > 0 && !operation) primary = list[0]!;
    const ordered = [primary, ...list.filter((t) => t !== primary)];
    return { tools: ordered.slice(0, 20), primaryOperation: primary };
  }
  const ordered = primary === 'derive.local' ? ['derive.local'] : [primary, 'derive.local'];
  return { tools: ordered, primaryOperation: primary };
}

async function requireAuthoringPermission(db: DbExecutor, actor: Actor, projectId: string): Promise<void> {
  // Reviewer / non-member cannot create, edit or toggle skills in a project.
  // Instance admins who are NOT a project member still cannot bypass project isolation unless
  // they hold content_write on the project (allowInstanceAdmin defaults to false).
  await requireProjectPermission(db, actor, projectId, 'content_write');
}

function parseVersionParts(v: string): [number, number, number] {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function compareVersionDesc(a: SkillReleaseRecord, b: SkillReleaseRecord): number {
  const pa = parseVersionParts(a.version);
  const pb = parseVersionParts(b.version);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pb[i]! - pa[i]!;
  return b.createdAt.localeCompare(a.createdAt);
}

function nextPatchVersion(existing: SkillReleaseRecord[]): string {
  if (existing.length === 0) return '1.0.0';
  let best: [number, number, number] = [0, 0, 0];
  for (const r of existing) {
    const p = parseVersionParts(r.version);
    if (p[0] > best[0] || (p[0] === best[0] && p[1] > best[1]) || (p[0] === best[0] && p[1] === best[1] && p[2] > best[2])) best = p;
  }
  return best[0] + '.' + best[1] + '.' + String(best[2] + 1);
}

export interface AgentSkillWriteInput {
  slug?: string;
  packageId?: string;
  newVersionOf?: string;
  title?: string;
  description?: string;
  keywords?: string[] | string;
  kind?: string;
  scope?: string;
  operation?: string;
  tools?: string[];
  inputs?: string[];
  requires?: string[];
  provides?: string[];
  output?: string;
  units?: number;
  after?: string[];
  steps?: unknown;
  permissions?: string[];
  instructions?: string;
  instructionsAppend?: string;
  instructionsPath?: string;
  promptDirective?: string;
  publish?: boolean;
  grantToProject?: boolean;
  pin?: boolean;
  version?: string;
}

async function insertAudit(
  tx: DbExecutor,
  input: { releaseId: string | null; projectId: string | null; action: string; actorUserId: string | null; note: string; detail: Record<string, unknown>; nowIso: string },
): Promise<void> {
  await tx.query(
    'INSERT INTO skill_audit (id, release_id, project_id, action, actor_user_id, note, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [randomUUID(), input.releaseId, input.projectId, input.action, input.actorUserId, input.note.slice(0, 500), JSON.stringify(input.detail), input.nowIso],
  );
}

async function grantReleaseTx(
  tx: DbExecutor,
  input: { releaseId: string; packageId: string; version: string; projectId: string; actor: Actor; nowIso: string; note: string },
): Promise<void> {
  const existing = await tx.query<{ id: string; status: string }>('SELECT id, status FROM skill_grant WHERE release_id = ? AND project_id = ?', [input.releaseId, input.projectId]);
  const row = existing.rows[0];
  if (row && row.status === 'active') return;
  if (row) {
    await tx.query("UPDATE skill_grant SET status = 'active', granted_by = ?, revoked_by = NULL, revoked_at = NULL, note = ?, updated_at = ? WHERE id = ?", [
      input.actor.userId, input.note, input.nowIso, row.id,
    ]);
  } else {
    await tx.query(
      "INSERT INTO skill_grant (id, release_id, project_id, status, granted_by, note, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?, ?)",
      [randomUUID(), input.releaseId, input.projectId, input.actor.userId, input.note, input.nowIso, input.nowIso],
    );
  }
  await insertAudit(tx, {
    releaseId: input.releaseId, projectId: input.projectId, action: 'granted', actorUserId: input.actor.userId,
    note: input.note, detail: { packageId: input.packageId, version: input.version, byAgent: true }, nowIso: input.nowIso,
  });
  await appendProjectEvent(tx, {
    projectId: input.projectId, type: 'skill.granted', actorUserId: input.actor.userId,
    payload: { releaseId: input.releaseId, packageId: input.packageId, version: input.version, byAgent: true }, now: new Date(input.nowIso),
  });
}

async function pinReleaseTx(
  tx: DbExecutor,
  input: { releaseId: string; packageId: string; version: string; projectId: string; actor: Actor; nowIso: string; note: string },
): Promise<void> {
  const existing = await tx.query<{ release_id: string }>('SELECT release_id FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, input.packageId]);
  const prev = existing.rows[0]?.release_id ?? null;
  if (prev === input.releaseId) return;
  if (prev) {
    await tx.query('UPDATE skill_pin SET release_id = ?, pinned_by = ?, note = ?, updated_at = ? WHERE project_id = ? AND package_id = ?', [
      input.releaseId, input.actor.userId, input.note, input.nowIso, input.projectId, input.packageId,
    ]);
  } else {
    await tx.query('INSERT INTO skill_pin (project_id, package_id, release_id, pinned_by, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      input.projectId, input.packageId, input.releaseId, input.actor.userId, input.note, input.nowIso, input.nowIso,
    ]);
  }
  await insertAudit(tx, {
    releaseId: input.releaseId, projectId: input.projectId, action: prev ? 'rolled_back' : 'pinned', actorUserId: input.actor.userId,
    note: input.note, detail: { packageId: input.packageId, version: input.version, fromReleaseId: prev, toVersion: input.version, reason: prev ? 'agent_version_switch' : 'agent_pin' }, nowIso: input.nowIso,
  });
  await appendProjectEvent(tx, {
    projectId: input.projectId, type: 'skill.pinned', actorUserId: input.actor.userId,
    payload: { releaseId: input.releaseId, packageId: input.packageId, version: input.version, fromReleaseId: prev, byAgent: true }, now: new Date(input.nowIso),
  });
}

async function revokePackageForProjectTx(
  tx: DbExecutor,
  input: { packageId: string; projectId: string; actor: Actor; nowIso: string; note: string },
): Promise<number> {
  const active = await tx.query<{ id: string; release_id: string }>(
    "SELECT g.id, g.release_id FROM skill_grant g JOIN skill_release r ON r.id = g.release_id WHERE g.project_id = ? AND g.status = 'active' AND r.package_id = ?",
    [input.projectId, input.packageId],
  );
  for (const row of active.rows) {
    await tx.query("UPDATE skill_grant SET status = 'revoked', revoked_by = ?, revoked_at = ?, note = ?, updated_at = ? WHERE id = ?", [
      input.actor.userId, input.nowIso, input.note, input.nowIso, row.id,
    ]);
    await insertAudit(tx, {
      releaseId: row.release_id, projectId: input.projectId, action: 'revoked', actorUserId: input.actor.userId,
      note: input.note, detail: { packageId: input.packageId, byAgent: true }, nowIso: input.nowIso,
    });
  }
  const pin = await tx.query<{ release_id: string }>('SELECT release_id FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, input.packageId]);
  if (pin.rows[0]) {
    await tx.query('DELETE FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, input.packageId]);
    await insertAudit(tx, {
      releaseId: pin.rows[0].release_id, projectId: input.projectId, action: 'unpinned', actorUserId: input.actor.userId,
      note: 'revoke project access', detail: { packageId: input.packageId, reason: 'agent_project_revoke' }, nowIso: input.nowIso,
    });
  }
  if (active.rows.length > 0 || pin.rows[0]) {
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'skill.revoked', actorUserId: input.actor.userId,
      payload: { packageId: input.packageId, revokedReleases: active.rows.length, byAgent: true }, now: new Date(input.nowIso),
    });
  }
  return active.rows.length;
}

/** Loads a project's own package version list, verifying ownership. */
async function loadOwnedVersions(db: DbExecutor, projectId: string, packageId: string): Promise<SkillReleaseRecord[]> {
  agentPackageIdFor(projectId, packageId); // validates namespace ownership
  const versions = await listSkillReleases(db, { packageId });
  for (const v of versions) {
    if (v.origin !== 'team' || v.source !== agentSourceTag(projectId)) {
      throw new DomainError('FORBIDDEN', '该 Skill 不属于当前项目的 Agent 自建命名空间，拒绝操作', { code: 'SKILL_OWNERSHIP_FORBIDDEN', packageId });
    }
  }
  return [...versions].sort(compareVersionDesc);
}

export async function createOrUpdateAgentSkill(
  db: Database,
  actor: Actor,
  projectId: string,
  input: AgentSkillWriteInput,
  options: { readWorkspaceFileText?: (relPath: string) => Promise<string> } = {},
): Promise<Record<string, unknown>> {
  await requireAuthoringPermission(db, actor, projectId);

  let refSlug = '';
  if (typeof input.newVersionOf === 'string' && input.newVersionOf.trim()) {
    const refPkg = agentPackageIdFor(projectId, input.newVersionOf.trim());
    refSlug = refPkg.slice(agentSkillPrefixForProject(projectId).length);
  }
  // If an explicit full packageId is supplied, validate ownership strictly; never strip a foreign
  // project prefix and silently create a local package with that name instead.
  const explicitPkg = (input.packageId && input.packageId.trim()) || (input.newVersionOf && input.newVersionOf.trim()) || '';
  const explicitPkgClean = explicitPkg && explicitPkg.includes('.') ? agentPackageIdFor(projectId, explicitPkg) : '';
  const slugSource = explicitPkgClean
    ? explicitPkgClean.slice(agentSkillPrefixForProject(projectId).length)
    : ((input.slug && input.slug.trim()) || explicitPkg || refSlug);
  if (!slugSource) {
    throw new DomainError('VALIDATION_FAILED', '请提供 slug（如 "rain-noir"）或 newVersionOf（已有自建 Skill 的 packageId）');
  }
  const slug = slugifySlug(slugSource);
  const packageId = agentPackageIdFor(projectId, slug);
  const existing = await loadOwnedVersions(db, projectId, packageId);
  const prev = existing[0];
  const prevManifest = prev?.manifest ?? {};

  // Resolve instructions: direct string, workspace markdown file, or append to previous version.
  let instructions = typeof input.instructions === 'string' ? input.instructions : '';
  if (typeof input.instructionsPath === 'string' && input.instructionsPath.trim()) {
    if (!options.readWorkspaceFileText) {
      throw new DomainError('VALIDATION_FAILED', '当前调用环境不支持读取工作区文件，请直接传 instructions 字符串');
    }
    const fromFile = await options.readWorkspaceFileText(input.instructionsPath.trim());
    instructions = instructions ? instructions + '\n\n' + fromFile : fromFile;
  }
  if (typeof input.instructionsAppend === 'string' && input.instructionsAppend.trim()) {
    const base = instructions || prev?.instructions || '';
    instructions = (base ? base + '\n\n' : '') + input.instructionsAppend.trim();
  } else if (!instructions && prev) {
    instructions = prev.instructions;
  }
  if (!instructions.trim()) {
    throw new DomainError('VALIDATION_FAILED', '手册正文不能为空：请通过 instructionsMarkdown（或 instructions）传入 Markdown 操作规范，或通过 instructionsPath 提供项目目录内的 .md 文件路径');
  }

  const kindRaw = (input.kind ?? prev?.kind ?? 'image').trim();
  const kind = (SKILL_KINDS as readonly string[]).includes(kindRaw) ? (kindRaw as SkillKind) : ('image' as SkillKind);
  if (kindRaw !== kind) {
    throw new DomainError('VALIDATION_FAILED', 'kind 必须是 ' + SKILL_KINDS.join(' / '));
  }
  const scope = input.scope !== undefined ? input.scope : (prev?.scope ?? 'shot');
  if (scope !== 'batch' && scope !== 'shot') {
    throw new DomainError('VALIDATION_FAILED', '自建 Skill 的 scope 仅支持 batch（按批/角色/场景共享）或 shot（逐镜头执行）；编译器不支持 character-look/scene 作用域', {
      code: 'SKILL_MANIFEST_INVALID', field: 'scope',
    });
  }

  const { tools, primaryOperation } = resolveTools(kind, input.operation, input.tools);
  // Merge step tools into tools (validateSteps requires step.tool to be declared in tools).
  const rawSteps = input.steps !== undefined ? input.steps : undefined;
  if (Array.isArray(rawSteps)) {
    for (const s of rawSteps) {
      if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).tool === 'string') {
        const st = (s as Record<string, unknown>).tool as string;
        if (!tools.includes(st)) tools.push(st);
      }
    }
  }

  const provides = cleanSlots(input.provides ?? prev?.provides, 'provides', 10);
  if (provides.length === 0) provides.push('skOut_' + slug.replace(/[-_]/g, ''));
  const rawOutput = input.output !== undefined ? String(input.output).trim() : (typeof prevManifest.output === 'string' ? prevManifest.output : provides[0]!);
  const output = cleanSlots([rawOutput], 'output', 1)[0]!;

  const defaultInputs = ['shots'];
  const declaredInputs = input.inputs !== undefined
    ? cleanSlots(input.inputs, 'inputs', 40)
    : input.requires !== undefined
      ? cleanSlots(input.requires, 'requires', 40)
      : (Array.isArray(prevManifest.inputs) ? prevManifest.inputs.filter((x): x is string => typeof x === 'string') : (prev ? [...prev.requires] : defaultInputs));
  const optionalSet = new Set(declaredInputs.filter((s) => s.endsWith('?')).map((s) => s.slice(0, -1)));
  const requiredClean = declaredInputs.map((s) => s.replace(/\?$/, '')).filter((s, idx, arr) => !optionalSet.has(s) && arr.indexOf(s) === idx);

  const permissions = input.permissions !== undefined
    ? input.permissions.filter((p): p is string => typeof p === 'string' && (ALLOWED_SKILL_PERMISSIONS as readonly string[]).includes(p))
    : (prev ? prev.permissions : ['project.read', 'assets.read', 'media.read', 'shots.read']);

  let title = (input.title ?? prev?.title ?? slug).trim().slice(0, 120);
  if (!title) title = slug;
  let description = (input.description ?? prev?.description ?? (title + '（Agent 自建创作规范 Skill）')).trim();
  if (input.keywords !== undefined) {
    const kw = Array.isArray(input.keywords) ? input.keywords.filter((k): k is string => typeof k === 'string').join(' ') : String(input.keywords);
    description = (description + ' ' + kw).trim();
  }
  description = description.slice(0, 1000);

  const unitsRaw = input.units !== undefined ? input.units : (prevManifest.units !== undefined ? Number(prevManifest.units) : 1);
  const units = typeof unitsRaw === 'number' && Number.isFinite(unitsRaw) ? Math.min(20, Math.max(1, Math.round(unitsRaw))) : 1;
  const after = input.after !== undefined ? normalizeAfter(input.after) : (Array.isArray(prevManifest.after) ? prevManifest.after.filter((x): x is string => typeof x === 'string') : []);

  let promptDirective = '';
  if (typeof input.promptDirective === 'string' && input.promptDirective.trim()) {
    promptDirective = input.promptDirective.trim().slice(0, 1800);
  } else if (typeof prevManifest.promptDirective === 'string' && !input.instructions && !input.instructionsAppend && !input.instructionsPath) {
    promptDirective = prevManifest.promptDirective;
  } else {
    promptDirective = derivePromptDirectiveFromInstructions(instructions, 1200);
  }

  const publish = input.publish !== false;
  const grantToProject = input.grantToProject !== false;
  const manifestExtra: Record<string, unknown> = {
    id: skillIdForSlug(slug),
    output,
    inputs: declaredInputs,
    units,
    after,
    promptDirective,
    createdByAgent: true,
    ownerProjectId: projectId,
    primaryOperation,
  };
  if (Array.isArray(rawSteps)) manifestExtra.steps = rawSteps;

  // Explicit version only used on first creation; on conflict or repeat updates we bump patch.
  let version = nextPatchVersion(existing);
  const explicitVer = typeof input.version === 'string' ? input.version.trim() : '';
  if (existing.length === 0 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(explicitVer) && !existing.some((r) => r.version === explicitVer)) {
    version = explicitVer;
  }

  const importInput: ImportSkillInput = {
    packageId,
    version,
    title,
    description,
    kind,
    scope,
    tools,
    requires: requiredClean,
    provides,
    permissions,
    manifest: manifestExtra,
    instructions,
    source: agentSourceTag(projectId),
    license: 'internal',
  };
  if (Array.isArray(rawSteps)) importInput.steps = rawSteps;
  const normalized = validateSkillManifest(importInput);

  const nowIso = new Date().toISOString();
  const releaseId = randomUUID();
  const warnings: string[] = [];
  for (const slot of [output, ...provides]) {
    if (BUILTIN_OUTPUT_SLOTS.has(slot)) warnings.push('输出槽「' + slot + '」与内置 Skill 同名，若同时勾选内置对应包会触发 SKILL_CONFLICT，建议改用独立槽名（当前默认独立槽名可避免冲突）。');
  }
  if (primaryOperation !== 'derive.local' && primaryOperation !== 'analyze.local') {
    warnings.push('该 Skill 主计费操作为 ' + primaryOperation + '：正式批量报价（skill-quotes）需要实例已启用对应操作的路由；对话内按规范直接执行（read_skill_doc + generate_image/generate_video）不受批量路由限制，且每次付费生成仍需确认卡。');
  }

  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO skill_release (id, package_id, version, title, description, kind, scope, origin, status, tools, requires, provides, permissions, manifest, instructions, content_hash, source, license, checksum, signed_by, created_by, created_at, updated_at, published_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        releaseId, normalized.packageId, normalized.version, normalized.title, normalized.description, normalized.kind, normalized.scope,
        normalized.origin, 'draft', JSON.stringify(normalized.tools), JSON.stringify(normalized.requires), JSON.stringify(normalized.provides),
        JSON.stringify(normalized.permissions), JSON.stringify(normalized.manifest), normalized.instructions, normalized.contentHash,
        normalized.source, normalized.license, normalized.checksum, actor.userId, actor.userId, nowIso, nowIso, null,
      ],
    );
    await insertAudit(tx, {
      releaseId, projectId: null, action: 'imported', actorUserId: actor.userId,
      note: 'agent created ' + packageId + '@' + version + ' in project ' + projectId,
      detail: { packageId, version, status: 'draft', byAgent: true, ownerProjectId: projectId, checksum: normalized.checksum }, nowIso,
    });

    if (publish) {
      await tx.query("UPDATE skill_release SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?", [nowIso, nowIso, releaseId]);
      // Only the FIRST creation with grantToProject writes an explicit enabled=1 setting (preserving any
      // prior category). Publishing a new version of an already-disabled package NEVER silently re-enables it;
      // re-enabling must go through set_skill_project_access({enabled:true}) or the Skill Studio toggle.
      if (existing.length === 0 && grantToProject) {
        await writeTeamSkillProjectEnabled(tx, {
          projectId, packageId, enabled: true, category: kind === 'video' ? 'video' : kind === 'image' ? 'storyboard' : 'other',
          releaseId, actorUserId: actor.userId, nowIso, sourceLabel: 'Agent create_skill 首次创建',
          note: '创建并启用「' + title + '」v' + version,
        });
      }
      await insertAudit(tx, {
        releaseId, projectId: null, action: 'status_changed', actorUserId: actor.userId,
        note: 'agent published ' + packageId + '@' + version,
        detail: { from: 'draft', to: 'published', packageId, version, byAgent: true }, nowIso,
      });
      if (grantToProject) {
        await grantReleaseTx(tx, { releaseId, packageId, version, projectId, actor, nowIso, note: 'Agent 创建并授权到当前项目' });
      }
      if (input.pin === true) {
        await pinReleaseTx(tx, { releaseId, packageId, version, projectId, actor, nowIso, note: 'Agent 固定使用该版本' });
      } else if (input.pin !== false) {
        const pinRow = await tx.query<{ release_id: string }>('SELECT release_id FROM skill_pin WHERE project_id = ? AND package_id = ?', [projectId, packageId]);
        if (pinRow.rows[0] && pinRow.rows[0].release_id !== releaseId) {
          await pinReleaseTx(tx, { releaseId, packageId, version, projectId, actor, nowIso, note: 'Agent 新版本自动更新项目 pin' });
        }
      }
    }
  });

  return {
    created: true,
    updatedExistingPackage: existing.length > 0,
    packageId,
    slug,
    skillId: manifestExtra.id,
    releaseId,
    version,
    status: publish ? 'published' : 'draft',
    published: publish,
    grantedToCurrentProject: publish && grantToProject,
    pinned: input.pin === true,
    scope,
    kind,
    tools,
    primaryOperation,
    inputs: declaredInputs,
    requiredInputs: requiredClean,
    provides,
    output,
    units,
    promptDirective,
    contentHash: normalized.contentHash,
    checksum: normalized.checksum,
    warnings,
    nextSteps: [
      publish ? (existing.length > 0 ? '已发布新版本 v' + version + '（当前项目启用状态保持不变；若此前处于停用，需用 set_skill_project_access({slug:"' + slug + '", enabled:true}) 显式启用后才会生效）。' : ('已发布并' + (grantToProject ? '授权到当前项目，立即可用：read_skill_doc({packageId:"' + packageId + '"}) 读取完整规范，list_skills 也能检索到。' : '发布（尚未授权当前项目，可用 set_skill_project_access({slug:"' + slug + '", enabled:true}) 启用）。'))) : '已保存为草稿（draft），不会出现在可用列表；确认无误后可再次调用 create_skill 传相同 slug 并 publish:true 发布。',
      '用 compile_skill_plan({packageIds:["' + packageId + '"' + '], externalInputs:{...}}) 自检编译图（项目至少需有 1 个分镜）。',
      '执行付费生成仍必须走 propose_skill_plan / 冻结报价确认，或 generate_image / generate_video 确认卡，绝不绕过用户确认扣费。',
    ],
  };
}

export async function setAgentSkillProjectAccess(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { slug?: string; packageId?: string; enabled: boolean },
): Promise<Record<string, unknown>> {
  await requireAuthoringPermission(db, actor, projectId);
  const key = (input.packageId ?? input.slug ?? '').trim();
  if (!key) throw new DomainError('VALIDATION_FAILED', 'slug 或 packageId 必填');
  const packageId = agentPackageIdFor(projectId, key);
  const versions = await loadOwnedVersions(db, projectId, packageId);
  if (versions.length === 0) throw new DomainError('NOT_FOUND', '当前项目下未找到自建 Skill ' + key, { code: 'SKILL_NOT_FOUND', packageId });
  if (typeof input.enabled !== 'boolean') throw new DomainError('VALIDATION_FAILED', 'enabled 必须是布尔值 true/false');
  const nowIso = new Date().toISOString();

  const cat = versions[0]?.kind === 'video' ? 'video' : versions[0]?.kind === 'image' ? 'storyboard' : 'other';
  if (!input.enabled) {
    // Project-level disable: keep the grant row active so the card stays visible & re-enableable in
    // Skill Studio, and flip skill_project_setting.enabled=0 which resolveEffectiveSkill / read_skill_doc
    // / list_skills / discoverSkills all honour. Package and other projects are untouched.
    const disabledReleaseId = versions.find((v) => v.status === 'published')?.id ?? versions[0]?.id ?? null;
    await db.transaction(async (tx) => {
      await writeTeamSkillProjectEnabled(tx, {
        projectId, packageId, enabled: false, category: cat, releaseId: disabledReleaseId,
        actorUserId: actor.userId, nowIso, sourceLabel: 'Agent set_skill_project_access',
        note: 'Agent 在当前项目停用自建 Skill「' + (versions[0]?.title ?? packageId) + '」（保留项目授权与版本 pin，不影响其他项目）',
      });
    });
    return {
      packageId, enabled: false, enabledInProject: false,
      message: '已在当前项目停用「' + (versions[0]?.title ?? packageId) + '」：list_skills、read_skill_doc 与 compile_skill_plan 均不能再使用它（Skill Studio 卡片保留可重新开启）。历史批次与包本身保留不变。',
    };
  }

  const published = versions.filter((v) => v.status === 'published');
  if (published.length === 0) {
    throw new DomainError('CONFLICT', '该 Skill 尚无已发布版本，请先调用 create_skill 传 publish:true 发布', { code: 'SKILL_NOT_PUBLISHED', packageId });
  }
  // Prefer the release currently pinned for this project if it is still published, else newest published.
  const pinRow = await db.query<{ release_id: string }>('SELECT release_id FROM skill_pin WHERE project_id = ? AND package_id = ?', [projectId, packageId]);
  const target = published.find((r) => r.id === pinRow.rows[0]?.release_id) ?? published[0]!;
  await db.transaction(async (tx) => {
    await grantReleaseTx(tx, { releaseId: target.id, packageId, version: target.version, projectId, actor, nowIso, note: 'Agent 在当前项目启用该自建 Skill' });
    await writeTeamSkillProjectEnabled(tx, {
      projectId, packageId, enabled: true, category: cat, releaseId: target.id,
      actorUserId: actor.userId, nowIso, sourceLabel: 'Agent set_skill_project_access',
      note: 'Agent 在当前项目启用自建 Skill「' + target.title + '」',
    });
  });
  return {
    packageId, enabled: true, releaseId: target.id, version: target.version,
    message: '已在当前项目启用「' + target.title + '」v' + target.version + '，现在可被 list_skills / read_skill_doc / compile_skill_plan 使用。',
  };
}

export async function listAgentSkills(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { slug?: string; packageId?: string; includeInstructions?: boolean } = {},
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const prefix = agentSkillPrefixForProject(projectId);
  const rows = await db.query<{ package_id: string }>('SELECT DISTINCT package_id FROM skill_release WHERE package_id LIKE ? ORDER BY package_id ASC', [prefix + '%']);
  const wantedPkg = input.packageId || input.slug ? agentPackageIdFor(projectId, (input.packageId || input.slug)!) : null;
  const packages: Array<Record<string, unknown>> = [];
  const grants = await db.query<{ release_id: string; status: string }>('SELECT release_id, status FROM skill_grant WHERE project_id = ?', [projectId]);
  const activeGrantSet = new Set(grants.rows.filter((g) => g.status === 'active').map((g) => g.release_id));
  const pins = await db.query<{ package_id: string; release_id: string }>('SELECT package_id, release_id FROM skill_pin WHERE project_id = ?', [projectId]);
  const pinMap = new Map(pins.rows.map((p) => [p.package_id, p.release_id]));
  const teamEnabled = await isTeamSkillProjectEnabled(db, projectId, rows.rows.map((r) => r.package_id));

  for (const row of rows.rows) {
    if (wantedPkg && row.package_id !== wantedPkg) continue;
    if (!row.package_id.startsWith(prefix)) continue;
    const versions = await listSkillReleases(db, { packageId: row.package_id });
    const owned = versions.filter((v) => v.source === agentSourceTag(projectId));
    if (owned.length === 0) continue;
    const sorted = [...owned].sort(compareVersionDesc);
    const published = sorted.filter((v) => v.status === 'published');
    const granted = published.filter((v) => activeGrantSet.has(v.id));
    const isEnabled = teamEnabled.has(row.package_id);
    const usable = isEnabled ? granted : [];
    const pinId = pinMap.get(row.package_id) ?? null;
    const pinnedRow = pinId ? usable.find((v) => v.id === pinId) : undefined;
    const effective = pinnedRow ?? usable[0] ?? null;
    const head = sorted[0]!;
    const latestPublished = published[0] ?? null;
    const showInstr = wantedPkg ? input.includeInstructions !== false : input.includeInstructions === true;
    packages.push({
      packageId: row.package_id,
      slug: row.package_id.slice(prefix.length),
      skillId: typeof head.manifest.id === 'string' ? head.manifest.id : '',
      title: head.title,
      description: head.description,
      kind: head.kind,
      scope: head.scope,
      enabledInProject: Boolean(effective),
      grantedInProject: granted.length > 0,
      effectiveVersion: effective?.version ?? null,
      latestPublishedVersion: latestPublished?.version ?? null,
      pinnedReleaseId: pinId,
      latestStatus: head.status as SkillStatus,
      inputs: Array.isArray(head.manifest.inputs) ? head.manifest.inputs : head.requires,
      requiredInputs: head.requires,
      provides: head.provides,
      output: typeof head.manifest.output === 'string' ? head.manifest.output : (head.provides[0] ?? null),
      // promptDirective is distilled from the manual body: never return it for disabled/ungranted packages.
      promptDirective: effective && typeof effective.manifest.promptDirective === 'string' ? effective.manifest.promptDirective : '',
      tools: head.tools,
      versions: sorted.map((v) => ({ id: v.id, version: v.version, status: v.status, granted: activeGrantSet.has(v.id), pinned: pinId === v.id })),
      // Only expose full manual text for a package that is currently enabled & granted in this project;
      // disabled packages expose metadata only (latestStatus/effectiveVersion) so bodies never leak after disable.
      ...(showInstr && effective ? { instructions: effective.instructions } : { instructionsIncluded: false }),
    });
  }
  if (wantedPkg && packages.length === 0) {
    throw new DomainError('NOT_FOUND', '当前项目下未找到自建 Skill ' + wantedPkg, { code: 'SKILL_NOT_FOUND', packageId: wantedPkg });
  }
  return { projectId, namespacePrefix: prefix, count: packages.length, packages };
}

/** Resolves the release read_skill_doc may show for a project (respects grant, published status and pin). */
export async function resolveProjectReadableSkillDoc(
  db: DbExecutor,
  projectId: string,
  packageId: string,
): Promise<SkillReleaseRecord | null> {
  try {
    return await resolveEffectiveSkill(db, { projectId, packageId });
  } catch {
    return null;
  }
}
