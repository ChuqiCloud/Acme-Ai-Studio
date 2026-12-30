import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { appendProjectEvent } from './projects.js';

/**
 * P3-11 built-in skill presets: the three combinations the product ships (full, setup-only,
 * storyboard-shoot) plus project-saved immutable revisions. A preset only names skills and
 * scope/param defaults; it never carries credentials or prices.
 */

export const BUILTIN_PRESETS = [
  { name: 'full', title: '全流程', packageIds: ['builtin.breakdown', 'builtin.style', 'builtin.character', 'builtin.scene', 'builtin.board', 'builtin.motion'] },
  { name: 'art', title: '只做设定', packageIds: ['builtin.style', 'builtin.character', 'builtin.scene'] },
  { name: 'shoot', title: '分镜试拍', packageIds: ['builtin.board', 'builtin.motion'] },
] as const;

export interface SkillPresetRecord {
  id: string;
  projectId: string;
  name: string;
  basePreset: string | null;
  version: number;
  packageIds: string[];
  overrides: Record<string, unknown>;
  params: Record<string, unknown>;
  scope: Record<string, unknown>;
  lockedAssets: string[];
  stopPoint: string | null;
  createdBy: string | null;
  createdAt: string;
}

interface PresetRow {
  id: string; project_id: string; name: string; base_preset: string | null; version: number | string;
  package_ids: unknown; overrides: unknown; params: unknown; scope: unknown; locked_assets: unknown;
  stop_point: string | null; created_by: string | null; created_at: string | Date;
}

function iso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value !== 'string') return value ?? fallback;
  try { return JSON.parse(value) as unknown; } catch { return fallback; }
}

function mapPreset(row: PresetRow): SkillPresetRecord {
  const arr = parseJson(row.package_ids, []);
  const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {});
  const locked = parseJson(row.locked_assets, []);
  return {
    id: row.id, projectId: row.project_id, name: row.name, basePreset: row.base_preset, version: Number(row.version),
    packageIds: Array.isArray(arr) ? arr.filter((v): v is string => typeof v === 'string') : [],
    overrides: obj(parseJson(row.overrides, {})), params: obj(parseJson(row.params, {})), scope: obj(parseJson(row.scope, {})),
    lockedAssets: Array.isArray(locked) ? locked.filter((v): v is string => typeof v === 'string') : [],
    stopPoint: row.stop_point, createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

export interface SaveSkillPresetInput {
  projectId: string;
  name?: string;
  basePreset?: string;
  baseVersion?: number;
  packageIds?: string[];
  overrides?: Record<string, unknown>;
  params?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  lockedAssets?: string[];
  stopPoint?: string | null;
  now?: Date;
}

export async function listSkillPresets(db: DbExecutor, actor: Actor, projectId: string): Promise<{ presets: SkillPresetRecord[]; builtin: Array<{ name: string; title: string; packageIds: string[] }> }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = await db.query<PresetRow>('SELECT * FROM skill_preset_revision WHERE project_id = ? ORDER BY version DESC, created_at DESC, id DESC LIMIT 100', [projectId]);
  return {
    presets: rows.rows.map(mapPreset),
    builtin: BUILTIN_PRESETS.map((p) => ({ name: p.name, title: p.title, packageIds: [...p.packageIds] })),
  };
}

export async function saveSkillPreset(db: Database, actor: Actor, input: SaveSkillPresetInput): Promise<{ preset: SkillPresetRecord; merged: boolean }> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const base = input.basePreset === undefined ? null : BUILTIN_PRESETS.find((p) => p.name === input.basePreset) ?? null;
  if (input.basePreset !== undefined && base === null) throw new DomainError('VALIDATION_FAILED', 'basePreset must be full, art or shoot', { basePreset: input.basePreset });
  const name = (input.name ?? base?.title ?? '自定义组合').trim().slice(0, 120);
  const packageIds = input.packageIds ?? (base === null ? [] : [...base.packageIds]);
  if (packageIds.length === 0) throw new DomainError('VALIDATION_FAILED', 'packageIds must name at least one skill');
  const existing = await db.query<PresetRow>('SELECT * FROM skill_preset_revision WHERE project_id = ? AND name = ? ORDER BY version DESC LIMIT 1', [input.projectId, name]);
  return db.transaction(async (tx) => {
    const latest = existing.rows[0];
    const version = (latest === undefined ? 0 : Number(latest.version)) + 1;
    if (latest !== undefined && input.baseVersion !== undefined && Number(latest.version) !== input.baseVersion) {
      // Concurrency: the caller edited a stale version; return the current one for a merge instead of overwriting.
      return { preset: mapPreset(latest), merged: true };
    }
    const id = randomUUID();
    await tx.query(
      'INSERT INTO skill_preset_revision (id, project_id, name, base_preset, version, package_ids, overrides, params, scope, locked_assets, stop_point, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, name, base?.name ?? null, version, JSON.stringify(packageIds), JSON.stringify(input.overrides ?? {}),
        JSON.stringify(input.params ?? {}), JSON.stringify(input.scope ?? {}), JSON.stringify(input.lockedAssets ?? []),
        input.stopPoint ?? null, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'skill.preset_saved', actorUserId: actor.userId,
      payload: { presetId: id, name, version, basePreset: base?.name ?? null, packageIds }, now,
    });
    const created = await tx.query<PresetRow>('SELECT * FROM skill_preset_revision WHERE id = ?', [id]);
    return { preset: mapPreset(created.rows[0] as PresetRow), merged: false };
  });
}
