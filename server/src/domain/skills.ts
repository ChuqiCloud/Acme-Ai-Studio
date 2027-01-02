import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { requireInstanceAdmin } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectPermission } from './projects.js';

/**
 * P1-09 Skill registry: built-in and team packages, manifest validation, release lifecycle
 * (draft -> sandbox -> published -> disabled -> retired), per-project grants and version rollback.
 *
 * - Built-in packages live in the reserved "builtin." namespace (origin builtin) and are seeded
 *   as published. Team packages (origin team) are imported by an instance administrator after
 *   static manifest validation; release content is immutable once stored (a change requires a new
 *   version). Package ids must be namespaced ("builtin.<name>" or "team.<owner>.<name>").
 * - Only published releases may be granted, loaded or pinned. Repeating a grant on an active
 *   project is a no-op. Revoking a grant disables future use; a pin to a revoked/disabled release
 *   is rejected so rollback never restores a blocked version.
 * - Rollback pins a project to an older published release granted to that project. Pins and
 *   grants never mutate releases or historical batches; the effective release for a project is
 *   the pinned release when it is still usable, otherwise the newest usable granted release.
 * - Every import, status change, grant, revoke and pin appends an immutable skill_audit row;
 *   grant/revoke/pin also append a project event in the same transaction.
 */

export const SKILL_KINDS = ['local', 'image', 'video', 'workflow', 'guide'] as const;
export type SkillKind = (typeof SKILL_KINDS)[number];

export const SKILL_SCOPES = ['batch', 'shot', 'character-look', 'scene'] as const;
export type SkillScope = (typeof SKILL_SCOPES)[number];

export const SKILL_ORIGINS = ['builtin', 'team'] as const;
export type SkillOrigin = (typeof SKILL_ORIGINS)[number];

export const SKILL_STATUSES = ['draft', 'sandbox', 'published', 'disabled', 'retired'] as const;
export type SkillStatus = (typeof SKILL_STATUSES)[number];

/** Tools a declarative skill may reference. Arbitrary scripts and unknown tools are rejected. */
export const ALLOWED_SKILL_TOOLS = [
  'derive.local', 'image.generate', 'image.reference', 'video.firstFrame', 'video.generate',
  'video.extend', 'text.generate', 'analyze.local',
] as const;

export const ALLOWED_SKILL_PERMISSIONS = ['project.read', 'assets.read', 'media.read', 'budget.read', 'shots.read'] as const;

const MAX_INSTRUCTIONS_LENGTH = 200_000;
const MAX_JSON_FIELD = 100;
const MAX_STEPS = 50;
const EXTERNAL_REF = /^(https?:)?\/\/|^file:\/\/|^javascript:/i;

export interface SkillReleaseRecord {
  id: string;
  packageId: string;
  version: string;
  title: string;
  description: string;
  kind: SkillKind;
  scope: SkillScope;
  origin: SkillOrigin;
  status: SkillStatus;
  tools: string[];
  requires: string[];
  provides: string[];
  permissions: string[];
  manifest: Record<string, unknown>;
  instructions: string;
  contentHash: string;
  source: string;
  license: string;
  checksum: string;
  signedBy: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface SkillGrantRecord {
  id: string;
  releaseId: string;
  projectId: string;
  status: 'active' | 'revoked';
  grantedBy: string | null;
  revokedBy: string | null;
  note: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface SkillPinRecord {
  projectId: string;
  packageId: string;
  releaseId: string;
  pinnedBy: string | null;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface SkillAuditRecord {
  id: string;
  releaseId: string | null;
  projectId: string | null;
  action: string;
  actorUserId: string | null;
  note: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface VisibleSkillRecord {
  packageId: string;
  title: string;
  description: string;
  kind: SkillKind;
  scope: SkillScope;
  origin: SkillOrigin;
  effective: SkillReleaseRecord;
  versions: Array<{ id: string; version: string; status: SkillStatus; pinned: boolean; granted: boolean; disabledReason: string | null }>;
  pinnedReleaseId: string | null;
  permissions: string[];
  /** For team.* packages: whether the package is enabled in this project (skill_project_setting). Always true for builtin. */
  projectEnabled?: boolean;
}

/**
 * Project-level enable switch for team.* packages (including agent-authored team.agent.*).
 * Missing setting row means enabled (grants still govern team packages). Built-in packages
 * intentionally do NOT consult this flag here: for built-ins, skill_project_setting.enabled is
 * Skill Studio's default-selection toggle and never hides built-in skills from chat.
 */
export async function isTeamSkillProjectEnabled(
  db: DbExecutor,
  projectId: string,
  packageIds: string[],
): Promise<Set<string>> {
  const enabled = new Set<string>();
  if (!projectId || packageIds.length === 0) return enabled;
  const unique = [...new Set(packageIds)];
  const placeholders = unique.map(() => '?').join(', ');
  // Fail closed: DB errors propagate to the caller instead of silently treating disabled skills as enabled.
  const rows = await db.query<{ package_id: string; enabled: boolean | number }>(
    'SELECT package_id, enabled FROM skill_project_setting WHERE project_id = ? AND package_id IN (' + placeholders + ')',
    [projectId, ...unique],
  );
  const disabled = new Set(rows.rows.filter((r) => !(r.enabled === true || Number(r.enabled) === 1)).map((r) => r.package_id));
  for (const id of unique) if (!disabled.has(id)) enabled.add(id);
  return enabled;
}

/**
 * Writes skill_project_setting.enabled and appends skill_audit + project_event so a project-level
 * enable/disable is visible in the immutable audit trail (skill_audit.action is a fixed enum:
 * enable uses 'granted' with detail.projectEnabled=true, disable uses 'revoked' with
 * detail.projectEnabled=false; neither touches skill_grant rows).
 */
export async function writeTeamSkillProjectEnabled(
  tx: DbExecutor,
  input: {
    projectId: string; packageId: string; enabled: boolean; category?: string;
    releaseId?: string | null; actorUserId: string; nowIso: string; sourceLabel?: string; note?: string;
  },
): Promise<void> {
  const category = (input.category ?? 'storyboard').trim() || 'other';
  await tx.query(
    'INSERT INTO skill_project_setting (project_id, package_id, enabled, category, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (project_id, package_id) DO UPDATE SET enabled = excluded.enabled, category = excluded.category, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    [input.projectId, input.packageId, input.enabled ? 1 : 0, category, input.actorUserId, input.nowIso],
  );
  const note = input.note ?? ((input.enabled ? '在当前项目启用团队 Skill ' : '在当前项目停用团队 Skill ') + input.packageId + (input.sourceLabel ? '（' + input.sourceLabel + '）' : ''));
  await tx.query(
    'INSERT INTO skill_audit (id, release_id, project_id, action, actor_user_id, note, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      randomUUID(), input.releaseId ?? null, input.projectId, input.enabled ? 'granted' : 'revoked', input.actorUserId,
      note.slice(0, 500), JSON.stringify({ packageId: input.packageId, projectEnabled: input.enabled, settingOnly: true, source: input.sourceLabel ?? 'project' }), input.nowIso,
    ],
  );
  await appendProjectEvent(tx, {
    projectId: input.projectId, type: input.enabled ? 'skill.enabled_in_project' : 'skill.disabled_in_project', actorUserId: input.actorUserId,
    payload: { packageId: input.packageId, enabled: input.enabled, source: input.sourceLabel ?? 'project' }, now: new Date(input.nowIso),
  });
}

export interface ImportSkillInput {
  packageId?: string;
  id?: string;
  version: string;
  title?: string;
  description?: string;
  kind: string;
  scope?: string;
  tools?: string[];
  requires?: string[];
  provides?: string[];
  permissions?: string[];
  steps?: unknown;
  instructions?: string;
  source?: string;
  license?: string;
  contentHash?: string;
  manifest?: Record<string, unknown>;
  status?: string;
}

interface ReleaseRow {
  id: string;
  package_id: string;
  version: string;
  title: string;
  description: string;
  kind: string;
  scope: string;
  origin: string;
  status: string;
  tools: unknown;
  requires: unknown;
  provides: unknown;
  permissions: unknown;
  manifest: unknown;
  instructions: string;
  content_hash: string;
  source: string;
  license: string;
  checksum: string;
  signed_by: string | null;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  published_at: string | Date | null;
}

interface GrantRow {
  id: string;
  release_id: string;
  project_id: string;
  status: string;
  granted_by: string | null;
  revoked_by: string | null;
  note: string;
  created_at: string | Date;
  updated_at: string | Date;
  revoked_at: string | Date | null;
}

interface PinRow {
  project_id: string;
  package_id: string;
  release_id: string;
  pinned_by: string | null;
  note: string;
  created_at: string | Date;
  updated_at: string | Date;
}

interface AuditRow {
  id: string;
  release_id: string | null;
  project_id: string | null;
  action: string;
  actor_user_id: string | null;
  note: string;
  detail: unknown;
  created_at: string | Date;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
    return {};
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseStringArray(value: unknown): string[] {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function mapRelease(row: ReleaseRow): SkillReleaseRecord {
  return {
    id: row.id,
    packageId: row.package_id,
    version: row.version,
    title: row.title,
    description: row.description,
    kind: row.kind as SkillKind,
    scope: row.scope as SkillScope,
    origin: row.origin as SkillOrigin,
    status: row.status as SkillStatus,
    tools: parseStringArray(row.tools),
    requires: parseStringArray(row.requires),
    provides: parseStringArray(row.provides),
    permissions: parseStringArray(row.permissions),
    manifest: parseJsonObject(row.manifest),
    instructions: row.instructions,
    contentHash: row.content_hash,
    source: row.source,
    license: row.license,
    checksum: row.checksum,
    signedBy: row.signed_by,
    createdBy: row.created_by,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
    publishedAt: iso(row.published_at),
  };
}

function mapGrant(row: GrantRow): SkillGrantRecord {
  return {
    id: row.id,
    releaseId: row.release_id,
    projectId: row.project_id,
    status: row.status as 'active' | 'revoked',
    grantedBy: row.granted_by,
    revokedBy: row.revoked_by,
    note: row.note,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
    revokedAt: iso(row.revoked_at),
  };
}

function mapPin(row: PinRow): SkillPinRecord {
  return {
    projectId: row.project_id,
    packageId: row.package_id,
    releaseId: row.release_id,
    pinnedBy: row.pinned_by,
    note: row.note,
    createdAt: iso(row.created_at) as string,
    updatedAt: iso(row.updated_at) as string,
  };
}

function mapAudit(row: AuditRow): SkillAuditRecord {
  return {
    id: row.id,
    releaseId: row.release_id,
    projectId: row.project_id,
    action: row.action,
    actorUserId: row.actor_user_id,
    note: row.note,
    detail: parseJsonObject(row.detail),
    createdAt: iso(row.created_at) as string,
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function toMillis(value: string | Date | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function newestFirst(a: ReleaseRow, b: ReleaseRow): number {
  const byTime = toMillis(b.published_at) - toMillis(a.published_at);
  if (byTime !== 0) return byTime;
  return b.version.localeCompare(a.version, undefined, { numeric: true });
}

function sanitizeNameList(raw: unknown, field: string, max: number): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max) {
    throw new DomainError('VALIDATION_FAILED', field + ' must be an array of at most ' + max + ' strings');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.trim().length > 200) {
      throw new DomainError('VALIDATION_FAILED', field + ' entries must be non-empty strings');
    }
    const value = item.trim();
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** Rejects unsafe string values (external refs, control characters, oversize strings). */
function assertSafeValue(value: unknown, field: string, depth = 0): void {
  if (depth > 10) throw new DomainError('VALIDATION_FAILED', field + ' is nested too deeply', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
  if (typeof value === 'string') {
    if (value.length > 4000) throw new DomainError('VALIDATION_FAILED', field + ' is too long', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
      throw new DomainError('VALIDATION_FAILED', field + ' contains control characters', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    }
    if (EXTERNAL_REF.test(value.trim())) {
      throw new DomainError('VALIDATION_FAILED', field + ' must not reference external resources or scripts', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_FIELD) throw new DomainError('VALIDATION_FAILED', field + ' has too many entries', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    for (const item of value) assertSafeValue(item, field, depth + 1);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length > MAX_JSON_FIELD) throw new DomainError('VALIDATION_FAILED', field + ' has too many fields', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new DomainError('VALIDATION_FAILED', field + ' contains an unsafe field name', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
      }
      assertSafeValue((value as Record<string, unknown>)[key], field + '.' + key, depth + 1);
    }
  }
}

function validateSteps(raw: unknown, tools: string[]): Record<string, unknown>[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new DomainError('VALIDATION_FAILED', 'steps must be an array', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
  if (raw.length > MAX_STEPS) throw new DomainError('VALIDATION_FAILED', 'steps may contain at most ' + MAX_STEPS + ' entries', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
  const steps: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DomainError('VALIDATION_FAILED', 'each step must be an object', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    }
    const step = item as Record<string, unknown>;
    if (!nonEmpty(step.id) || step.id.trim().length > 80) throw new DomainError('VALIDATION_FAILED', 'step id is required', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    const id = step.id.trim();
    if (seen.has(id)) throw new DomainError('VALIDATION_FAILED', 'duplicate step id: ' + id, { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    seen.add(id);
    if (!nonEmpty(step.tool) || !(ALLOWED_SKILL_TOOLS as readonly string[]).includes(step.tool)) {
      throw new DomainError('VALIDATION_FAILED', 'step ' + id + ' uses an unknown or disallowed tool', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    }
    if (!tools.includes(step.tool)) {
      throw new DomainError('VALIDATION_FAILED', 'step ' + id + ' tool must also be declared in tools', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    }
    if (step.input !== undefined && typeof step.input !== 'string') {
      throw new DomainError('VALIDATION_FAILED', 'step ' + id + ' input must be a string selector', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
    }
    const clean: Record<string, unknown> = { id, tool: step.tool };
    if (typeof step.input === 'string' && step.input.trim().length > 0) clean.input = step.input.trim();
    for (const key of ['maxImages', 'maxSeconds', 'maxTokens']) {
      const value = step[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 10000) {
        throw new DomainError('VALIDATION_FAILED', 'step ' + id + ' ' + key + ' must be a positive integer', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
      }
      clean[key] = value;
    }
    steps.push(clean);
  }
  return steps;
}

/**
 * Validates and normalizes a skill manifest. Team packages are untrusted input: only declarative
 * JSON is accepted (no scripts, no external references, bounded sizes), and every tool must be in
 * the allowlist and declared in the package's own tools array.
 */
export function validateSkillManifest(input: ImportSkillInput): {
  packageId: string; version: string; title: string; description: string; kind: SkillKind; scope: SkillScope;
  origin: SkillOrigin; tools: string[]; requires: string[]; provides: string[]; permissions: string[];
  manifest: Record<string, unknown>; instructions: string; source: string; license: string;
  contentHash: string; checksum: string;
} {
  const rawPackageId = nonEmpty(input.packageId) ? input.packageId.trim() : (nonEmpty(input.id) ? input.id.trim() : '');
  if (!rawPackageId || rawPackageId.length > 120) {
    throw new DomainError('VALIDATION_FAILED', 'packageId is required (max 120 chars)', { code: 'SKILL_MANIFEST_INVALID' });
  }
  if (!/^(builtin|team)\.[a-z0-9][a-z0-9._-]*(\.[a-z0-9][a-z0-9._-]*)*$/.test(rawPackageId) || rawPackageId.includes('..')) {
    throw new DomainError('VALIDATION_FAILED', 'packageId must be namespaced as builtin.<name> or team.<owner>.<name>', {
      code: 'SKILL_MANIFEST_INVALID', field: 'packageId',
    });
  }
  if (rawPackageId.startsWith('builtin.')) {
    throw new DomainError('VALIDATION_FAILED', 'the builtin. namespace is reserved for built-in packages', {
      code: 'SKILL_MANIFEST_INVALID', field: 'packageId',
    });
  }
  const origin: SkillOrigin = 'team';
  if (!nonEmpty(input.version) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(input.version.trim())) {
    throw new DomainError('VALIDATION_FAILED', 'version must be semantic version x.y.z', { code: 'SKILL_MANIFEST_INVALID', field: 'version' });
  }
  const version = input.version.trim();
  if (!nonEmpty(input.title) || input.title.trim().length > 120) {
    throw new DomainError('VALIDATION_FAILED', 'title is required (max 120 chars)', { code: 'SKILL_MANIFEST_INVALID', field: 'title' });
  }
  if (!nonEmpty(input.kind) || !(SKILL_KINDS as readonly string[]).includes(input.kind)) {
    throw new DomainError('VALIDATION_FAILED', 'kind must be one of ' + SKILL_KINDS.join(', '), { code: 'SKILL_MANIFEST_INVALID', field: 'kind' });
  }
  const scopeRaw = input.scope ?? 'shot';
  if (!(SKILL_SCOPES as readonly string[]).includes(scopeRaw)) {
    throw new DomainError('VALIDATION_FAILED', 'scope must be one of ' + SKILL_SCOPES.join(', '), { code: 'SKILL_MANIFEST_INVALID', field: 'scope' });
  }
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (description.length > 1000) throw new DomainError('VALIDATION_FAILED', 'description is too long', { code: 'SKILL_MANIFEST_INVALID', field: 'description' });
  const source = nonEmpty(input.source) ? input.source.trim() : 'team-upload';
  if (source.length > 200) throw new DomainError('VALIDATION_FAILED', 'source is too long', { code: 'SKILL_MANIFEST_INVALID', field: 'source' });
  if (EXTERNAL_REF.test(source)) throw new DomainError('VALIDATION_FAILED', 'source must not be an external URL', { code: 'SKILL_MANIFEST_INVALID', field: 'source' });
  const license = nonEmpty(input.license) ? input.license.trim() : 'internal';
  if (license.length > 120) throw new DomainError('VALIDATION_FAILED', 'license is too long', { code: 'SKILL_MANIFEST_INVALID', field: 'license' });

  const tools = sanitizeNameList(input.tools, 'tools', 20);
  if (tools.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'tools must declare at least one tool', { code: 'SKILL_MANIFEST_INVALID', field: 'tools' });
  }
  for (const tool of tools) {
    if (!(ALLOWED_SKILL_TOOLS as readonly string[]).includes(tool)) {
      throw new DomainError('VALIDATION_FAILED', 'unknown or disallowed tool: ' + tool, { code: 'SKILL_MANIFEST_INVALID', field: 'tools' });
    }
  }
  const requires = sanitizeNameList(input.requires, 'requires', 40);
  const provides = sanitizeNameList(input.provides, 'provides', 20);
  if (provides.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'provides must declare at least one output', { code: 'SKILL_MANIFEST_INVALID', field: 'provides' });
  }
  const permissions = sanitizeNameList(input.permissions, 'permissions', 20);
  for (const perm of permissions) {
    if (!(ALLOWED_SKILL_PERMISSIONS as readonly string[]).includes(perm)) {
      throw new DomainError('VALIDATION_FAILED', 'unknown or disallowed permission: ' + perm, { code: 'SKILL_MANIFEST_INVALID', field: 'permissions' });
    }
  }
  const instructions = typeof input.instructions === 'string' ? input.instructions.replace(/\r\n/g, '\n') : '';
  if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
    throw new DomainError('VALIDATION_FAILED', 'instructions exceed the size limit', { code: 'SKILL_MANIFEST_INVALID', field: 'instructions' });
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(instructions)) {
    throw new DomainError('VALIDATION_FAILED', 'instructions contains control characters', { code: 'SKILL_MANIFEST_INVALID', field: 'instructions' });
  }
  const steps = validateSteps(input.steps, tools);
  const manifestInput = input.manifest === undefined ? {} : input.manifest;
  if (typeof manifestInput !== 'object' || manifestInput === null || Array.isArray(manifestInput)) {
    throw new DomainError('VALIDATION_FAILED', 'manifest must be an object', { code: 'SKILL_MANIFEST_INVALID', field: 'manifest' });
  }
  assertSafeValue(manifestInput, 'manifest');
  const manifest: Record<string, unknown> = {
    ...manifestInput,
    packageId: rawPackageId,
    version,
    kind: input.kind,
    scope: scopeRaw,
    tools,
    requires,
    provides,
    permissions,
    steps,
  };
  const manifestText = JSON.stringify(manifest);
  const computedContentHash = sha256(instructions + '\n' + manifestText);
  if (input.contentHash !== undefined) {
    if (typeof input.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(input.contentHash)) {
      throw new DomainError('VALIDATION_FAILED', 'contentHash must be a 64-char lowercase hex digest', { code: 'SKILL_MANIFEST_INVALID', field: 'contentHash' });
    }
    if (input.contentHash !== computedContentHash) {
      throw new DomainError('VALIDATION_FAILED', 'contentHash does not match the supplied manifest and instructions', {
        code: 'SKILL_CHECKSUM_MISMATCH', field: 'contentHash',
      });
    }
  }
  const checksum = sha256(manifestText + '\n' + computedContentHash);
  const statusRaw = input.status ?? 'draft';
  if (statusRaw !== 'draft' && statusRaw !== 'sandbox') {
    throw new DomainError('VALIDATION_FAILED', 'import status must be draft or sandbox; use the status endpoint to publish', {
      code: 'SKILL_MANIFEST_INVALID', field: 'status',
    });
  }
  return {
    packageId: rawPackageId, version, title: input.title.trim(), description, kind: input.kind as SkillKind,
    scope: scopeRaw as SkillScope, origin, tools, requires, provides, permissions, manifest, instructions,
    source, license, contentHash: computedContentHash, checksum,
  };
}

/** Allowed lifecycle transitions. A published release may be disabled; disabled may be re-published or retired. */
const STATUS_TRANSITIONS: Record<SkillStatus, readonly SkillStatus[]> = {
  draft: ['sandbox', 'published', 'retired'],
  sandbox: ['published', 'draft', 'retired'],
  published: ['disabled', 'retired'],
  disabled: ['published', 'retired'],
  retired: [],
};

export function allowedNextStatuses(status: SkillStatus): readonly SkillStatus[] {
  return STATUS_TRANSITIONS[status];
}

async function appendSkillAudit(
  tx: DbExecutor,
  input: { releaseId: string | null; projectId?: string | null; action: string; actorUserId: string | null; note?: string; detail?: Record<string, unknown>; now: string },
): Promise<void> {
  await tx.query(
    'INSERT INTO skill_audit (id, release_id, project_id, action, actor_user_id, note, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [randomUUID(), input.releaseId, input.projectId ?? null, input.action, input.actorUserId, (input.note ?? '').slice(0, 500), JSON.stringify(input.detail ?? {}), input.now],
  );
}

async function readReleaseRow(tx: DbExecutor, releaseId: string): Promise<ReleaseRow> {
  if (!nonEmpty(releaseId)) throw new DomainError('VALIDATION_FAILED', 'releaseId is required');
  const found = await tx.query<ReleaseRow>('SELECT * FROM skill_release WHERE id = ?', [releaseId]);
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'skill release not found', { releaseId });
  return row;
}

/**
 * Imports a team skill release. Admin only. Manifest and content are validated before storage;
 * release content is immutable afterwards. Importing an existing (packageId, version) conflicts.
 */
export async function importSkillRelease(
  db: Database,
  actor: Actor,
  input: ImportSkillInput,
  now: Date = new Date(),
): Promise<SkillReleaseRecord> {
  requireInstanceAdmin(actor);
  const normalized = validateSkillManifest(input);
  const statusRaw = input.status ?? 'draft';
  const status = statusRaw as 'draft' | 'sandbox';
  const nowIso = now.toISOString();
  const id = randomUUID();
  return db.transaction(async (tx) => {
    const existing = await tx.query<{ id: string }>('SELECT id FROM skill_release WHERE package_id = ? AND version = ?', [normalized.packageId, normalized.version]);
    if (existing.rows[0]) {
      throw new DomainError('CONFLICT', 'skill release version already exists', {
        code: 'SKILL_VERSION_CONFLICT', packageId: normalized.packageId, version: normalized.version, releaseId: existing.rows[0].id,
      });
    }
    await tx.query(
      'INSERT INTO skill_release (id, package_id, version, title, description, kind, scope, origin, status, tools, requires, provides, permissions, manifest, instructions, content_hash, source, license, checksum, signed_by, created_by, created_at, updated_at, published_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id, normalized.packageId, normalized.version, normalized.title, normalized.description, normalized.kind, normalized.scope,
        normalized.origin, status, JSON.stringify(normalized.tools), JSON.stringify(normalized.requires), JSON.stringify(normalized.provides),
        JSON.stringify(normalized.permissions), JSON.stringify(normalized.manifest), normalized.instructions, normalized.contentHash,
        normalized.source, normalized.license, normalized.checksum, actor.userId, actor.userId, nowIso, nowIso, null,
      ],
    );
    await appendSkillAudit(tx, {
      releaseId: id, action: 'imported', actorUserId: actor.userId, note: 'imported ' + normalized.packageId + '@' + normalized.version,
      detail: { packageId: normalized.packageId, version: normalized.version, status, origin: normalized.origin, checksum: normalized.checksum },
      now: nowIso,
    });
    return mapRelease(await readReleaseRow(tx, id));
  });
}

/** Changes a release's lifecycle status. Admin only; invalid transitions are 409 SKILL_STATUS_TRANSITION. */
export async function setSkillReleaseStatus(
  db: Database,
  actor: Actor,
  input: { releaseId: string; status: string; note?: string },
  now: Date = new Date(),
): Promise<SkillReleaseRecord> {
  requireInstanceAdmin(actor);
  if (!nonEmpty(input.status) || !(SKILL_STATUSES as readonly string[]).includes(input.status)) {
    throw new DomainError('VALIDATION_FAILED', 'status must be one of ' + SKILL_STATUSES.join(', '));
  }
  if (input.note !== undefined && typeof input.note !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'note must be a string');
  }
  const next = input.status as SkillStatus;
  const note = (input.note ?? '').slice(0, 500);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const current = await readReleaseRow(tx, input.releaseId);
    const from = current.status as SkillStatus;
    if (from === next) {
      return mapRelease(current);
    }
    if (!STATUS_TRANSITIONS[from].includes(next)) {
      throw new DomainError('CONFLICT', 'invalid skill release status transition', {
        code: 'SKILL_STATUS_TRANSITION', releaseId: current.id, from, to: next,
      });
    }
    if (next === 'published' && current.origin === 'builtin') {
      // Built-in packages are seeded as published; re-publishing a disabled built-in is fine.
    }
    const publishedAt = next === 'published' ? nowIso : (current.published_at === null ? null : current.published_at);
    await tx.query('UPDATE skill_release SET status = ?, published_at = ?, updated_at = ? WHERE id = ?', [next, publishedAt, nowIso, current.id]);
    await appendSkillAudit(tx, {
      releaseId: current.id, action: 'status_changed', actorUserId: actor.userId, note,
      detail: { from, to: next, packageId: current.package_id, version: current.version }, now: nowIso,
    });
    return mapRelease(await readReleaseRow(tx, current.id));
  });
}

export async function getSkillRelease(db: DbExecutor, releaseId: string): Promise<SkillReleaseRecord> {
  return mapRelease(await readReleaseRow(db, releaseId));
}

export async function listSkillReleases(
  db: DbExecutor,
  filter: { packageId?: string; status?: string; origin?: string } = {},
): Promise<SkillReleaseRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.packageId !== undefined) { clauses.push('package_id = ?'); params.push(filter.packageId); }
  if (filter.status !== undefined) {
    if (!(SKILL_STATUSES as readonly string[]).includes(filter.status)) throw new DomainError('VALIDATION_FAILED', 'status must be one of ' + SKILL_STATUSES.join(', '));
    clauses.push('status = ?'); params.push(filter.status);
  }
  if (filter.origin !== undefined) {
    if (filter.origin !== 'builtin' && filter.origin !== 'team') throw new DomainError('VALIDATION_FAILED', 'origin must be builtin or team');
    clauses.push('origin = ?'); params.push(filter.origin);
  }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<ReleaseRow>('SELECT * FROM skill_release' + where + ' ORDER BY package_id ASC, version ASC, id ASC', params);
  return rows.rows.map(mapRelease);
}

export async function listSkillGrants(db: DbExecutor, filter: { projectId?: string; releaseId?: string } = {}): Promise<SkillGrantRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId); }
  if (filter.releaseId !== undefined) { clauses.push('release_id = ?'); params.push(filter.releaseId); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<GrantRow>('SELECT * FROM skill_grant' + where + ' ORDER BY created_at ASC, id ASC', params);
  return rows.rows.map(mapGrant);
}

export async function listSkillAudit(db: DbExecutor, filter: { releaseId?: string; projectId?: string } = {}): Promise<SkillAuditRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.releaseId !== undefined) { clauses.push('release_id = ?'); params.push(filter.releaseId); }
  if (filter.projectId !== undefined) { clauses.push('project_id = ?'); params.push(filter.projectId); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<AuditRow>('SELECT * FROM skill_audit' + where + ' ORDER BY created_at ASC, id ASC', params);
  return rows.rows.map(mapAudit);
}

/**
 * Grants a published release to a project. Admin only; the project must exist. Repeating an
 * active grant is a no-op. A revoked grant is re-activated (history stays in skill_audit).
 */
export async function grantSkillToProject(
  db: Database,
  actor: Actor,
  input: { projectId: string; releaseId: string; note?: string },
  now: Date = new Date(),
): Promise<{ grant: SkillGrantRecord; changed: boolean }> {
  requireInstanceAdmin(actor);
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (input.note !== undefined && typeof input.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'note must be a string');
  const note = (input.note ?? '').slice(0, 500);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
    if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    const release = await readReleaseRow(tx, input.releaseId);
    if (release.status !== 'published') {
      throw new DomainError('CONFLICT', 'only published skill releases can be granted', {
        code: 'SKILL_NOT_PUBLISHED', releaseId: release.id, status: release.status,
      });
    }
    const existing = await tx.query<GrantRow>('SELECT * FROM skill_grant WHERE release_id = ? AND project_id = ?', [release.id, input.projectId]);
    const row = existing.rows[0];
    if (row && row.status === 'active') {
      return { grant: mapGrant(row), changed: false };
    }
    if (row) {
      await tx.query("UPDATE skill_grant SET status = 'active', granted_by = ?, revoked_by = NULL, revoked_at = NULL, note = ?, updated_at = ? WHERE id = ?", [
        actor.userId, note, nowIso, row.id,
      ]);
    } else {
      await tx.query(
        "INSERT INTO skill_grant (id, release_id, project_id, status, granted_by, note, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?, ?)",
        [randomUUID(), release.id, input.projectId, actor.userId, note, nowIso, nowIso],
      );
    }
    await appendSkillAudit(tx, {
      releaseId: release.id, projectId: input.projectId, action: 'granted', actorUserId: actor.userId, note,
      detail: { packageId: release.package_id, version: release.version }, now: nowIso,
    });
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'skill.granted', actorUserId: actor.userId,
      payload: { releaseId: release.id, packageId: release.package_id, version: release.version }, now: new Date(nowIso),
    });
    const updated = await tx.query<GrantRow>('SELECT * FROM skill_grant WHERE release_id = ? AND project_id = ?', [release.id, input.projectId]);
    return { grant: mapGrant(updated.rows[0] as GrantRow), changed: true };
  });
}

/**
 * Revokes a project's grant of a release. Admin only. Revoking also clears any pin on that exact
 * release (a pin must never point at an unusable release). Already-revoked or missing grants are
 * reported without side effects.
 */
export async function revokeSkillGrant(
  db: Database,
  actor: Actor,
  input: { projectId: string; releaseId: string; note?: string },
  now: Date = new Date(),
): Promise<{ grant: SkillGrantRecord; changed: boolean }> {
  requireInstanceAdmin(actor);
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (input.note !== undefined && typeof input.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'note must be a string');
  const note = (input.note ?? '').slice(0, 500);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const release = await readReleaseRow(tx, input.releaseId);
    const existing = await tx.query<GrantRow>('SELECT * FROM skill_grant WHERE release_id = ? AND project_id = ?', [release.id, input.projectId]);
    const row = existing.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'skill grant not found', { projectId: input.projectId, releaseId: release.id });
    if (row.status === 'revoked') return { grant: mapGrant(row), changed: false };
    await tx.query("UPDATE skill_grant SET status = 'revoked', revoked_by = ?, revoked_at = ?, note = ?, updated_at = ? WHERE id = ?", [
      actor.userId, nowIso, note || row.note, nowIso, row.id,
    ]);
    const pin = await tx.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ? AND release_id = ?', [input.projectId, release.id]);
    if (pin.rows[0]) {
      await tx.query('DELETE FROM skill_pin WHERE project_id = ? AND release_id = ?', [input.projectId, release.id]);
      await appendSkillAudit(tx, {
        releaseId: release.id, projectId: input.projectId, action: 'unpinned', actorUserId: actor.userId, note: 'grant revoked',
        detail: { reason: 'grant_revoked' }, now: nowIso,
      });
    }
    await appendSkillAudit(tx, {
      releaseId: release.id, projectId: input.projectId, action: 'revoked', actorUserId: actor.userId, note,
      detail: { packageId: release.package_id, version: release.version }, now: nowIso,
    });
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'skill.revoked', actorUserId: actor.userId,
      payload: { releaseId: release.id, packageId: release.package_id, version: release.version }, now: new Date(nowIso),
    });
    const updated = await tx.query<GrantRow>('SELECT * FROM skill_grant WHERE id = ?', [row.id]);
    return { grant: mapGrant(updated.rows[0] as GrantRow), changed: true };
  });
}

/**
 * Pins a project to a specific release of a package (version rollback or explicit selection).
 * Admin only. The release must be published, granted to the project and belong to the package.
 */
export async function pinSkillRelease(
  db: Database,
  actor: Actor,
  input: { projectId: string; releaseId: string; note?: string },
  now: Date = new Date(),
): Promise<{ pin: SkillPinRecord; changed: boolean }> {
  requireInstanceAdmin(actor);
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (input.note !== undefined && typeof input.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'note must be a string');
  const note = (input.note ?? '').slice(0, 500);
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
    if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    const release = await readReleaseRow(tx, input.releaseId);
    if (release.status !== 'published') {
      throw new DomainError('CONFLICT', 'only published skill releases can be pinned', {
        code: 'SKILL_NOT_PUBLISHED', releaseId: release.id, status: release.status,
      });
    }
    const grant = await tx.query<GrantRow>("SELECT * FROM skill_grant WHERE release_id = ? AND project_id = ? AND status = 'active'", [release.id, input.projectId]);
    if (!grant.rows[0]) {
      throw new DomainError('FORBIDDEN', 'release is not granted to this project', {
        code: 'SKILL_NOT_GRANTED', releaseId: release.id, projectId: input.projectId,
      });
    }
    const existing = await tx.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, release.package_id]);
    const current = existing.rows[0];
    if (current && current.release_id === release.id) {
      return { pin: mapPin(current), changed: false };
    }
    if (current) {
      await tx.query('UPDATE skill_pin SET release_id = ?, pinned_by = ?, note = ?, updated_at = ? WHERE project_id = ? AND package_id = ?', [
        release.id, actor.userId, note, nowIso, input.projectId, release.package_id,
      ]);
    } else {
      await tx.query('INSERT INTO skill_pin (project_id, package_id, release_id, pinned_by, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        input.projectId, release.package_id, release.id, actor.userId, note, nowIso, nowIso,
      ]);
    }
    const action = current ? 'rolled_back' : 'pinned';
    await appendSkillAudit(tx, {
      releaseId: release.id, projectId: input.projectId, action, actorUserId: actor.userId, note,
      detail: { packageId: release.package_id, version: release.version, fromReleaseId: current ? current.release_id : null }, now: nowIso,
    });
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'skill.pinned', actorUserId: actor.userId,
      payload: { releaseId: release.id, packageId: release.package_id, version: release.version, fromReleaseId: current ? current.release_id : null }, now: new Date(nowIso),
    });
    const updated = await tx.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, release.package_id]);
    return { pin: mapPin(updated.rows[0] as PinRow), changed: true };
  });
}

/** Lists pins for a project (admin view). */
export async function listSkillPins(db: DbExecutor, projectId: string): Promise<SkillPinRecord[]> {
  if (!nonEmpty(projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const project = await db.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [projectId]);
  if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
  const rows = await db.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ? ORDER BY package_id ASC', [projectId]);
  return rows.rows.map(mapPin);
}

/** Removes a project's pin (the project falls back to the newest usable granted release). Admin only. */
export async function unpinSkillRelease(
  db: Database,
  actor: Actor,
  input: { projectId: string; packageId: string; note?: string },
  now: Date = new Date(),
): Promise<{ changed: boolean }> {
  requireInstanceAdmin(actor);
  if (!nonEmpty(input.projectId) || !nonEmpty(input.packageId)) throw new DomainError('VALIDATION_FAILED', 'projectId and packageId are required');
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const existing = await tx.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, input.packageId]);
    const current = existing.rows[0];
    if (!current) return { changed: false };
    await tx.query('DELETE FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, input.packageId]);
    await appendSkillAudit(tx, {
      releaseId: current.release_id, projectId: input.projectId, action: 'unpinned', actorUserId: actor.userId, note: '',
      detail: { packageId: input.packageId }, now: nowIso,
    });
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'skill.unpinned', actorUserId: actor.userId,
      payload: { packageId: input.packageId, releaseId: current.release_id }, now: new Date(nowIso),
    });
    return { changed: true };
  });
}

/**
 * Lists the skill packages visible to a project member: built-in published releases are visible to
 * every project; team releases are visible only when granted (or pinned, which implies a grant).
 * Disabled/retired/ungranted releases never expose instructions or manifest details. The effective
 * release is the pinned release when it is still published and granted; otherwise the newest
 * published granted release of the package.
 */
export async function listProjectSkills(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
): Promise<{ skills: VisibleSkillRecord[]; pins: SkillPinRecord[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const releases = await db.query<ReleaseRow>('SELECT * FROM skill_release ORDER BY package_id ASC, version ASC, id ASC');
  const grants = await db.query<GrantRow>('SELECT * FROM skill_grant WHERE project_id = ?', [projectId]);
  const pins = await db.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ?', [projectId]);
  const activeGrants = new Map(grants.rows.filter((g) => g.status === 'active').map((g) => [g.release_id, g]));
  const pinByPackage = new Map(pins.rows.map((p) => [p.package_id, p]));
  const teamPkgIds = [...new Set(releases.rows.filter((r) => r.origin !== 'builtin').map((r) => r.package_id))];
  const teamEnabledSet = await isTeamSkillProjectEnabled(db, projectId, teamPkgIds);
  const packages = new Map<string, ReleaseRow[]>();
  for (const row of releases.rows) {
    const list = packages.get(row.package_id) ?? [];
    list.push(row);
    packages.set(row.package_id, list);
  }
  const skills: VisibleSkillRecord[] = [];
  for (const [packageId, rows] of packages) {
    const first = rows[0];
    if (!first) continue;
    const isBuiltin = first.origin === 'builtin';
    const usable = rows.filter((r) => r.status === 'published' && (isBuiltin || activeGrants.has(r.id)));
    const visibleRows = isBuiltin ? rows : rows.filter((r) => activeGrants.has(r.id) || pinByPackage.get(packageId)?.release_id === r.id);
    if (usable.length === 0) continue;
    const pin = pinByPackage.get(packageId);
    const pinnedRow = pin ? usable.find((r) => r.id === pin.release_id) : undefined;
    const sorted = [...usable].sort(newestFirst);
    const effectiveRow = pinnedRow ?? sorted[0];
    if (!effectiveRow) continue;
    const effective = mapRelease(effectiveRow);
    skills.push({
      packageId,
      title: effective.title,
      description: effective.description,
      kind: effective.kind,
      scope: effective.scope,
      origin: effective.origin,
      effective,
      versions: visibleRows.map((r) => {
        const granted = isBuiltin || activeGrants.has(r.id);
        let disabledReason: string | null = null;
        if (r.status !== 'published') disabledReason = 'status:' + r.status;
        else if (!granted) disabledReason = 'not_granted';
        return { id: r.id, version: r.version, status: r.status as SkillStatus, pinned: pin?.release_id === r.id, granted, disabledReason };
      }),
      pinnedReleaseId: pin?.release_id ?? null,
      permissions: effective.permissions,
      projectEnabled: isBuiltin ? true : teamEnabledSet.has(packageId),
    });
  }
  return { skills, pins: pins.rows.map(mapPin) };
}

/**
 * Resolves a package to the effective release a project may use right now. Grants are re-checked
 * on every call, so a revoked or disabled release can never be returned; when a specific version
 * is requested, it must be that project's usable release of the package.
 */
export async function resolveEffectiveSkill(
  db: DbExecutor,
  input: { projectId: string; packageId: string; version?: string },
): Promise<SkillReleaseRecord> {
  if (!nonEmpty(input.projectId) || !nonEmpty(input.packageId)) {
    throw new DomainError('VALIDATION_FAILED', 'projectId and packageId are required');
  }
  const project = await db.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [input.projectId]);
  if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
  const rows = await db.query<ReleaseRow>('SELECT * FROM skill_release WHERE package_id = ? ORDER BY version ASC, id ASC', [input.packageId]);
  const first = rows.rows[0];
  if (!first) throw new DomainError('NOT_FOUND', 'skill package not found', { packageId: input.packageId });
  const origin = first.origin;
  const grants = await db.query<GrantRow>("SELECT * FROM skill_grant WHERE project_id = ? AND status = 'active'", [input.projectId]);
  const grantedIds = new Set(grants.rows.map((g) => g.release_id));
  const usable = rows.rows.filter((r) => r.status === 'published' && (origin === 'builtin' || grantedIds.has(r.id)));
  if (usable.length === 0) {
    throw new DomainError('FORBIDDEN', 'skill package is not available to this project', {
      code: 'SKILL_NOT_GRANTED', packageId: input.packageId, projectId: input.projectId,
    });
  }
  if (origin !== 'builtin') {
    const enabledSet = await isTeamSkillProjectEnabled(db, input.projectId, [input.packageId]);
    if (!enabledSet.has(input.packageId)) {
      throw new DomainError('FORBIDDEN', '该 Skill 已在当前项目停用，重新启用后方可使用', {
        code: 'SKILL_DISABLED_IN_PROJECT', packageId: input.packageId, projectId: input.projectId,
      });
    }
  }
  if (input.version !== undefined) {
    if (!nonEmpty(input.version)) throw new DomainError('VALIDATION_FAILED', 'version must be a non-empty string');
    const exact = usable.find((r) => r.version === input.version);
    if (!exact) {
      throw new DomainError('FORBIDDEN', 'skill version is not available to this project', {
        code: 'SKILL_VERSION_UNAVAILABLE', packageId: input.packageId, version: input.version, projectId: input.projectId,
      });
    }
    return mapRelease(exact);
  }
  const pin = await db.query<PinRow>('SELECT * FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, input.packageId]);
  const pinRow = pin.rows[0];
  const pinned = pinRow ? usable.find((r) => r.id === pinRow.release_id) : undefined;
  if (pinned) return mapRelease(pinned);
  const sorted = [...usable].sort(newestFirst);
  const top = sorted[0];
  if (!top) {
    throw new DomainError('FORBIDDEN', 'skill package is not available to this project', {
      code: 'SKILL_NOT_GRANTED', packageId: input.packageId, projectId: input.projectId,
    });
  }
  return mapRelease(top);
}
