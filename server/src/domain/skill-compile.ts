import { createHash } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { listProjectSkills, resolveEffectiveSkill, type SkillReleaseRecord } from './skills.js';
import { scopeClause, type ShotScopeRecord } from './shot-scope.js';
import { buildNodePrompt, promptHash, type PromptAssetFact, type PromptSceneFact, type PromptShotFact } from './prompt-builder.js';

/**
 * P2-10 deterministic Skill input/output compiler.
 *
 * A plan is compiled from declared relation ships only - the manifest's \`provides\`, \`requires\`,
 * \`after\` and \`scope\` - never from what the model claims. The output is a DAG of nodes with
 * stable keys, canonical ordering and a digest, so the same selection always compiles to the same
 * graph regardless of the order the user ticked the boxes.
 *
 * Rules taken from docs/architecture.md section 09:
 * - reuse: one node per business object. Two shots sharing one character look get a single
 *   character sheet node; a costume change is a second, separately priced look.
 * - empty shots never pull a character sheet edge, so an empty shot cannot be charged for one.
 * - two skills writing the same output slot is a conflict that must be resolved by the user.
 * - a required slot no selected skill provides is a located missing input (INPUT_MISSING), and the
 *   plan is not confirmable until it is resolved.
 * - dependency cycles are reported with the cycle path instead of silently collapsing.
 */

export const SKILL_COMPILE_VERSION = '2026-12-29.p3-12b';

export const MAX_COMPILE_SKILLS = 12;
export const MAX_COMPILE_SHOTS = 200;
export const MAX_COMPILE_NODES = 500;

/** Slots satisfied by project content or by an asset the project already holds. */
export const PROJECT_SOURCE_SLOTS = [
  'script', 'shots', 'identity', 'look', 'styleReference', 'brief',
  'location', 'time', 'camera', 'duration', 'dialogue',
] as const;

export interface ShotOverride {
  /** Why this shot deliberately departs from the project default; required and non-empty. */
  reason: string;
  /** Package ids that do not apply to this shot (per-shot opt-out). */
  skipPackageIds: string[];
  /** Per-shot video duration in seconds; null keeps the skill default. */
  durationSeconds: number | null;
}

/** Per-shot overrides keyed by shot id. Each entry is bound to one shot and its reason. */
export type ShotOverrides = Record<string, ShotOverride>;

export interface ShotOverrideInput {
  reason?: unknown;
  skipPackageIds?: unknown;
  durationSeconds?: unknown;
}

export const MAX_SHOT_OVERRIDES = 200;
export const MAX_OVERRIDE_DURATION_SECONDS = 120;

export interface CompiledPlanInput {
  projectId: string;
  /** Selected package ids. Selection order is irrelevant: the compiler sorts them. */
  packageIds: string[];
  /** Optional explicit version per package; otherwise the project's effective release is used. */
  versions?: Record<string, string>;
  /** Explicit narrowing of the shot range. Omitted means every shot in the project scope. */
  shotIds?: string[];
  /** Conversation scope; the compile never widens it. */
  scope?: ShotScopeRecord;
  /** Caller-supplied existing assets per slot, e.g. { characterSheet: 'asset-rev-1' }. */
  externalInputs?: Record<string, string>;
  /** Per-shot skill overrides keyed by shot id; each carries its reason. */
  shotOverrides?: Record<string, ShotOverrideInput>;
  scriptRevisionId?: string;
  maxNodes?: number;
}

export interface CompiledEdge {
  from: string;
  to: string;
  slot: string;
  outputIndex: number;
  source: 'skill' | 'asset' | 'project';
}

export interface CompiledNode {
  nodeKey: string;
  ordinal: number;
  skillPackageId: string;
  skillId: string;
  releaseId: string;
  version: string;
  contentHash: string;
  title: string;
  kind: string;
  scope: string;
  units: number;
  shotId: string | null;
  shotNo: number | null;
  /** Business reuse key: identical keys are generated once and shared. */
  reuseKey: string;
  outputSlot: string;
  outputIndex: number;
  tools: string[];
  limits: Record<string, number>;
  permissions: string[];
  requires: string[];
  dependsOn: string[];
  missingInputs: string[];
  reusedAsset: boolean;
  /** True when a per-shot override changed this node (for example its video duration). */
  overridden: boolean;
  /** Reason of the per-shot override that changed this node, when any. */
  overrideReason: string | null;
  /** Resolved prompt the vendor route receives for this node, built from frozen facts only. */
  prompt: string;
  /** sha256 of prompt; the quote digest binds to it so an edit to a fact invalidates the quote. */
  promptHash: string;
}

export interface CompileIssue {
  code: string;
  message: string;
  hint: string;
  nodeKey: string | null;
  skillPackageId: string | null;
  slot: string | null;
  packageIds?: string[];
  cycle?: string[];
  remedies?: string[];
  /** Shot the issue is located at, when it belongs to one shot node. */
  shotId?: string | null;
  /** Visible packages that could fill the missing slot (for the add-prerequisite remedy). */
  providers?: Array<{ packageId: string; title: string }>;
}

export interface CompiledSelection {
  packageId: string;
  releaseId: string;
  version: string;
  contentHash: string;
  title: string;
  kind: string;
  scope: string;
  pinned: boolean;
}

export interface CompiledPlan {
  version: string;
  projectId: string;
  scriptRevisionId: string | null;
  shotIds: string[];
  digest: string;
  confirmable: boolean;
  nodeCount: number;
  selection: CompiledSelection[];
  nodes: CompiledNode[];
  edges: CompiledEdge[];
  issues: CompileIssue[];
  shared: Array<{ nodeKey: string; skillPackageId: string; outputSlot: string; usedByShotCount: number; shotIds: string[] }>;
  externalInputs: Record<string, string>;
  /** Normalized per-shot overrides the graph was compiled with. */
  shotOverrides: ShotOverrides;
}

interface SkillShape {
  release: SkillReleaseRecord;
  skillId: string;
  scope: string;
  units: number;
  output: string;
  requires: string[];
  optionalSlots: string[];
  after: string[];
  tools: string[];
  limits: Record<string, number>;
}

interface ShotFacts {
  shotId: string;
  shotNo: number;
  sceneKey: string | null;
  lookKey: string | null;
  characters: number;
  /** Structured facts the prompt builder resolves; never the whole script. */
  prompt: PromptShotFact;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
}

function optionalMarker(value: string): boolean {
  return value.trim().endsWith('?');
}

function slotName(value: string): string {
  return value.trim().replace(/\?$/, '');
}

/** Reads the declared shape out of one usable release. Malformed declarations are refused. */
export function readSkillShape(release: SkillReleaseRecord): SkillShape {
  const manifest = release.manifest as Record<string, unknown>;
  const rawId = nonEmpty(manifest.id) ? manifest.id.trim() : release.packageId;
  const skillId = rawId.includes('.') ? rawId.split('.').pop() as string : rawId;
  const scope = nonEmpty(manifest.scope) ? manifest.scope.trim() : release.scope;
  const provides = stringList(manifest.provides);
  const declared = nonEmpty(manifest.output) ? [manifest.output.trim()] : provides;
  if (declared.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'skill ' + release.packageId + ' declares no output slot', {
      code: 'SKILL_MANIFEST_INVALID', packageId: release.packageId, field: 'provides',
    });
  }
  const declaredInputs = stringList(manifest.inputs);
  const requires = (declaredInputs.length > 0 ? declaredInputs : stringList(manifest.requires)).map(slotName);
  const optionalSlots = declaredInputs.filter(optionalMarker).map(slotName);
  const steps = Array.isArray(manifest.steps) ? manifest.steps.filter((s): s is Record<string, unknown> => typeof s === 'object' && s !== null && !Array.isArray(s)) : [];
  const limits: Record<string, number> = {};
  for (const key of ['maxImages', 'maxSeconds', 'maxTokens']) {
    let total = 0;
    for (const step of steps) total += Math.max(0, toNumber(step[key], 0));
    if (total > 0) limits[key] = total;
  }
  return {
    release,
    skillId,
    scope,
    units: Math.max(1, toNumber(manifest.units, 1)),
    output: declared[0] as string,
    requires,
    optionalSlots,
    after: stringList(manifest.after),
    tools: release.tools.length > 0 ? release.tools : stringList(manifest.tools),
    limits,
  };
}

/**
 * Canonical serialization: keys sorted, arrays already canonical. The digest is what a later quote
 * binds to, so it must not depend on selection order or incidental formatting.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(record[k])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Deterministic ordering of selected packages: sorted ids, so a tick order cannot change the plan. */
function canonicalPackageIds(packageIds: string[]): string[] {
  const unique: string[] = [];
  for (const id of packageIds) {
    if (nonEmpty(id) && !unique.includes(id.trim())) unique.push(id.trim());
  }
  return unique.sort((a, b) => a.localeCompare(b));
}

async function readShotFacts(
  db: DbExecutor,
  input: { projectId: string; scope: ShotScopeRecord; shotIds?: string[] },
): Promise<ShotFacts[]> {
  const params: unknown[] = [input.projectId];
  let where = "WHERE project_id = ? AND status <> 'archived'";
  const scoped = scopeClause(input.scope);
  where += scoped.clause;
  params.push(...scoped.params);
  if (input.shotIds && input.shotIds.length > 0) {
    const wanted = [...new Set(input.shotIds)];
    where += ' AND id IN (' + wanted.map(() => '?').join(', ') + ')';
    params.push(...wanted);
  }
  const rows = await db.query<{
    id: string; shot_no: number | string; scene_id: string | null; title: string; description: string;
    shot_size: string | null; camera_move: string | null; duration_frames: number | string;
  }>(
    'SELECT id, shot_no, scene_id, title, description, shot_size, camera_move, duration_frames FROM shot ' + where + ' ORDER BY shot_no ASC, id ASC LIMIT ?',
    [...params, MAX_COMPILE_SHOTS + 1],
  );
  if (rows.rows.length > MAX_COMPILE_SHOTS) {
    throw new DomainError('VALIDATION_FAILED', 'too many shots to compile at once', { code: 'PLAN_TOO_LARGE', maxShots: MAX_COMPILE_SHOTS });
  }
  const ids = rows.rows.map((r) => r.id);
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const bindings = await db.query<{ shot_id: string; role: string; asset_revision_id: string }>(
    'SELECT shot_id, role, asset_revision_id FROM shot_binding WHERE shot_id IN (' + placeholders + ') ORDER BY shot_id ASC, role ASC, sort_order ASC',
    ids,
  );
  const byShot = new Map<string, Array<{ role: string; revisionId: string }>>();
  for (const b of bindings.rows) {
    const list = byShot.get(b.shot_id) ?? [];
    list.push({ role: b.role, revisionId: b.asset_revision_id });
    byShot.set(b.shot_id, list);
  }
  // Structured scene and asset facts resolved on the server, so the prompt a node freezes is
  // built from the exact revisions the shot binds and never from client input.
  const sceneIds = [...new Set(rows.rows.map((r) => r.scene_id).filter((id): id is string => typeof id === 'string'))];
  const sceneById = new Map<string, PromptSceneFact>();
  if (sceneIds.length > 0) {
    const sceneRows = await db.query<{ id: string; title: string; location: string; time_of_day: string; description: string }>(
      'SELECT id, title, location, time_of_day, description FROM scene WHERE project_id = ? AND id IN (' + sceneIds.map(() => '?').join(', ') + ')',
      [input.projectId, ...sceneIds],
    );
    for (const scene of sceneRows.rows) {
      sceneById.set(scene.id, { title: scene.title, location: scene.location, timeOfDay: scene.time_of_day, description: scene.description });
    }
  }
  const revisionIds = [...new Set(bindings.rows.map((b) => b.asset_revision_id))];
  const revisionById = new Map<string, PromptAssetFact>();
  if (revisionIds.length > 0) {
    const revisionRows = await db.query<{
      id: string; asset_id: string; label: string; description: string; kind: string; name: string; asset_description: string; attributes: unknown;
    }>(
      'SELECT r.id AS id, r.asset_id AS asset_id, r.label AS label, r.description AS description, a.kind AS kind, a.name AS name, a.description AS asset_description, r.attributes AS attributes ' +
        'FROM asset_revision r JOIN asset a ON a.id = r.asset_id WHERE r.project_id = ? AND r.id IN (' + revisionIds.map(() => '?').join(', ') + ')',
      [input.projectId, ...revisionIds],
    );
    for (const rev of revisionRows.rows) {
      let parsedAttrs: Record<string, unknown> | undefined;
      if (typeof rev.attributes === 'string') {
        try { const p = JSON.parse(rev.attributes) as unknown; if (p && typeof p === 'object' && !Array.isArray(p)) parsedAttrs = p as Record<string, unknown>; } catch { /* ignore */ }
      } else if (rev.attributes && typeof rev.attributes === 'object' && !Array.isArray(rev.attributes)) {
        parsedAttrs = rev.attributes as Record<string, unknown>;
      }
      revisionById.set(rev.id, {
        role: '', assetId: rev.asset_id, assetName: rev.name, assetDescription: rev.asset_description,
        revisionId: rev.id, revisionLabel: rev.label, revisionDescription: rev.description,
        ...(parsedAttrs ? { attributes: parsedAttrs } : {}),
      });
    }
  }
  return rows.rows.map((row) => {
    const list = byShot.get(row.id) ?? [];
    const characters = list.filter((b) => b.role === 'character');
    const costumes = list.filter((b) => b.role === 'costume');
    const scenes = list.filter((b) => b.role === 'scene');
    const identity = characters[0]?.revisionId ?? null;
    // A look is identity + costume: a costume change is a different look, never a second reuse hit.
    const costume = costumes[0]?.revisionId ?? null;
    const lookKey = identity === null ? null : 'character:' + identity + '|costume:' + (costume ?? 'none');
    const sceneKey = scenes[0]?.revisionId ? 'scene:' + scenes[0].revisionId : (row.scene_id ? 'scene:' + row.scene_id : null);
    const assets: PromptAssetFact[] = [];
    for (const binding of list) {
      const base = revisionById.get(binding.revisionId);
      if (base !== undefined) assets.push({ ...base, role: binding.role });
    }
    return {
      shotId: row.id,
      shotNo: toNumber(row.shot_no, 0),
      sceneKey,
      lookKey,
      characters: characters.length,
      prompt: {
        shotId: row.id,
        shotNo: toNumber(row.shot_no, 0),
        title: row.title,
        description: row.description,
        shotSize: row.shot_size,
        cameraMove: row.camera_move,
        durationFrames: toNumber(row.duration_frames, 125),
        scene: row.scene_id !== null ? (sceneById.get(row.scene_id) ?? null) : null,
        assets,
      },
    };
  });
}

interface RawNode {
  nodeKey: string;
  shape: SkillShape;
  shot: ShotFacts | null;
  reuseKey: string;
  outputIndex: number;
  requires: string[];
  missingInputs: string[];
  dependsOn: string[];
  reusedAsset: boolean;
  unitsOverride: number | null;
  overrideReason: string | null;
}

/**
 * Compiles the selected skills into a node graph. Pure with respect to its inputs: the caller
 * supplies the resolved releases and shot facts, so the same arguments always produce the same
 * graph and the same digest.
 */
function buildGraph(input: {
  shapes: SkillShape[];
  shots: ShotFacts[];
  externalInputs: Record<string, string>;
  shotOverrides: ShotOverrides;
  slotProviders: Array<{ packageId: string; title: string; outputSlot: string }>;
}): { nodes: RawNode[]; edges: CompiledEdge[]; issues: CompileIssue[] } {
  const isVideoShape = (shape: SkillShape): boolean => shape.tools.some((tool) => tool.startsWith('video.')) || shape.release.kind === 'video';
  const providersForSlot = (slot: string): Array<{ packageId: string; title: string }> =>
    input.slotProviders.filter((p) => p.outputSlot === slot && !shapes.some((s) => s.release.packageId === p.packageId)).map((p) => ({ packageId: p.packageId, title: p.title }));
  const issues: CompileIssue[] = [];
  const shapes = [...input.shapes].sort((a, b) => a.skillId.localeCompare(b.skillId) || a.release.packageId.localeCompare(b.release.packageId));

  // ---- conflicts: two selected skills writing one output slot must be resolved by the user ----
  const providersBySlot = new Map<string, SkillShape[]>();
  for (const shape of shapes) {
    const list = providersBySlot.get(shape.output) ?? [];
    list.push(shape);
    providersBySlot.set(shape.output, list);
  }
  for (const [slot, list] of [...providersBySlot.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length < 2) continue;
    issues.push({
      code: 'SKILL_CONFLICT',
      message: 'two skills provide output slot ' + slot,
      hint: '输出槽「' + slot + '」被两个 Skill 同时写入，请只保留一个，或分别命名候选后再报价。',
      nodeKey: null,
      skillPackageId: list[0]?.release.packageId ?? null,
      slot,
      packageIds: list.map((s) => s.release.packageId),
      remedies: ['drop_one_skill', 'name_separate_candidates'],
      shotId: null,
      providers: [],
    });
  }

  const nodes: RawNode[] = [];
  const bySkill = new Map<string, RawNode[]>();
  const push = (node: RawNode): void => {
    nodes.push(node);
    const list = bySkill.get(node.shape.skillId) ?? [];
    list.push(node);
    bySkill.set(node.shape.skillId, list);
  };

  for (const shape of shapes) {
    if (shape.scope === 'shot') {
      // One node per shot: a per-shot task is never shared between shots. A per-shot override may
      // skip this skill for one shot or change a video's duration, and that decision stays bound
      // to the shot and its reason so the quote and lineage can show it.
      input.shots.forEach((shot, index) => {
        const override = input.shotOverrides[shot.shotId];
        if (override !== undefined && override.skipPackageIds.includes(shape.release.packageId)) return;
        const duration = override !== undefined && isVideoShape(shape) ? override.durationSeconds : null;
        push({
          nodeKey: shape.skillId + ':' + shot.shotId,
          shape,
          shot,
          reuseKey: shape.skillId + '|shot:' + shot.shotId,
          outputIndex: index,
          requires: shape.requires,
          missingInputs: [],
          dependsOn: [],
          reusedAsset: false,
          unitsOverride: duration !== null && duration !== undefined ? duration : null,
          overrideReason: duration !== null && duration !== undefined ? (override?.reason ?? null) : null,
        });
      });
      continue;
    }
    // Batch scoped skills: one node per business object, so identical objects are generated once.
    // A per-shot override that skips this package excludes that shot from the group, so a shot
    // opting out does not pull the shared generation for itself; a group with no remaining shot
    // produces no node at all.
    const shotsInScope = input.shots.filter((shot) => {
      const override = input.shotOverrides[shot.shotId];
      return override === undefined || !override.skipPackageIds.includes(shape.release.packageId);
    });
    if (shotsInScope.length === 0) continue;
    const groupKeys: Array<{ reuseKey: string; shot: ShotFacts | null }> = [];
    if (shape.requires.includes('look')) {
      for (const shot of shotsInScope) {
        if (shot.lookKey === null) continue;
        if (!groupKeys.some((g) => g.reuseKey === shot.lookKey)) {
          groupKeys.push({ reuseKey: shot.lookKey as string, shot });
        }
      }
      groupKeys.sort((a, b) => a.reuseKey.localeCompare(b.reuseKey));
      if (groupKeys.length === 0) {
        // No shot in range carries a character binding: nothing to reuse, so the slot is missing
        // instead of silently inventing a character sheet.
        issues.push({
          code: 'INPUT_MISSING',
          message: 'no shot in range binds a character look for slot look',
          hint: '所选镜头里没有任何角色绑定，无法为「' + shape.release.title + '」建立造型；请先为镜头绑定角色资产，或改选其他 Skill。',
          nodeKey: null,
          skillPackageId: shape.release.packageId,
          slot: 'look',
          remedies: ['bind_character_asset', 'drop_one_skill'],
          shotId: null,
          providers: [],
        });
        continue;
      }
    } else if (shape.requires.includes('location')) {
      for (const shot of shotsInScope) {
        if (shot.sceneKey === null) continue;
        if (!groupKeys.some((g) => g.reuseKey === shot.sceneKey)) {
          groupKeys.push({ reuseKey: shot.sceneKey as string, shot });
        }
      }
      groupKeys.sort((a, b) => a.reuseKey.localeCompare(b.reuseKey));
      if (groupKeys.length === 0) {
        issues.push({
          code: 'INPUT_MISSING',
          message: 'no shot in range has a scene for slot location',
          hint: '所选镜头里没有任何场景信息，无法为「' + shape.release.title + '」建立场景参考；请先为镜头设置场景或绑定场景资产。',
          nodeKey: null,
          skillPackageId: shape.release.packageId,
          slot: 'location',
          remedies: ['bind_scene_asset', 'drop_one_skill'],
          shotId: null,
          providers: [],
        });
        continue;
      }
    }
    if (groupKeys.length === 0) {
      groupKeys.push({ reuseKey: shape.skillId + '|project', shot: null });
    }
    groupKeys.forEach((group, index) => {
      push({
        nodeKey: shape.skillId + ':' + group.reuseKey,
        shape,
        shot: group.shot,
        reuseKey: group.reuseKey,
        outputIndex: index,
        requires: shape.requires,
        missingInputs: [],
        dependsOn: [],
        reusedAsset: false,
        unitsOverride: null,
        overrideReason: null,
      });
    });
  }

  const edges: CompiledEdge[] = [];
  const projectSlots = new Set<string>([...PROJECT_SOURCE_SLOTS]);

  for (const node of nodes) {
    for (const rawSlot of node.requires) {
      const slot = slotName(rawSlot);
      const optional = node.shape.optionalSlots.includes(slot);
      const providers = (providersBySlot.get(slot) ?? []).filter((p) => p.skillId !== node.shape.skillId);
      const asset = input.externalInputs[slot];

      // An explicitly chosen approved version wins over the combination's own product: the user's
      // named asset version is used as-is and no upstream node is generated for that slot.
      if (asset !== undefined) {
        node.reusedAsset = true;
        edges.push({ from: 'asset:' + slot + ':' + asset, to: node.nodeKey, slot, outputIndex: 0, source: 'asset' });
        continue;
      }

      if (providers.length === 0) {
        if (projectSlots.has(slot)) {
          edges.push({ from: 'project:' + slot, to: node.nodeKey, slot, outputIndex: 0, source: 'project' });
          continue;
        }
        // Empty shots carry no character sheet: the optional slot stays unsatisfied by design.
        if (optional && slot === 'characterSheet' && node.shot !== null && node.shot.characters === 0) continue;
        if (optional) continue;
        node.missingInputs.push(slot);
        issues.push({
          code: 'INPUT_MISSING',
          message: 'required input slot ' + slot + ' is not provided by any selected skill',
          hint: '「' + node.shape.release.title + '」需要输入「' + slot + '」，当前组合里没有提供它的 Skill，也没有可引用的现有资产。',
          nodeKey: node.nodeKey,
          skillPackageId: node.shape.release.packageId,
          slot,
          remedies: ['select_existing_asset', 'add_prerequisite_skill', 'skip_dependent'],
          shotId: node.shot?.shotId ?? null,
          providers: providersForSlot(slot),
        });
        continue;
      }

      const provider = providers[0] as SkillShape;
      const providerNodes = bySkill.get(provider.skillId) ?? [];
      // A per-shot skip is bound to that shot's consumer only: a shared batch node still serves
      // the other shots that did not opt out, so only shot-scoped nodes honour the skip here.
      const skippedForShot = node.shape.scope === 'shot' && node.shot !== null
        && (input.shotOverrides[node.shot.shotId]?.skipPackageIds.includes(provider.release.packageId) ?? false);
      let matched: RawNode | undefined;
      if (skippedForShot) {
        matched = undefined;
      } else if (provider.scope === 'shot') {
        matched = node.shot === null
          ? undefined
          : providerNodes.find((n) => n.shot?.shotId === node.shot?.shotId);
      } else {
        // A batch provider is shared: match the same business object, else the project-wide node.
        if (provider.requires.includes('look')) {
          matched = node.shot?.lookKey == null
            ? undefined
            : providerNodes.find((n) => n.shot !== null && n.shot.lookKey === node.shot?.lookKey);
        } else if (provider.requires.includes('location')) {
          matched = node.shot?.sceneKey == null
            ? undefined
            : providerNodes.find((n) => n.shot !== null && n.shot.sceneKey === node.shot?.sceneKey);
        } else {
          matched = providerNodes.find((n) => n.shot === null);
        }
        // An empty shot cannot consume a character sheet even when the node exists for other shots.
        if (matched !== undefined && node.shot !== null && provider.output === 'characterSheet' && node.shot.characters === 0) {
          matched = undefined;
        }
      }
      if (matched === undefined) {
        if (optional) continue;
        node.missingInputs.push(slot);
        const skippedByOverride = skippedForShot;
        issues.push({
          code: 'INPUT_MISSING',
          message: 'no instance of the providing skill applies to this node for slot ' + slot,
          hint: skippedByOverride
            ? '「' + node.shape.release.title + '」需要的「' + slot + '」在本镜按覆盖规则跳过了提供它的「' + provider.release.title + '」，请取消该镜覆盖、改选现有资产，或本镜跳过这个 Skill。'
            : '「' + node.shape.release.title + '」需要的「' + slot + '」没有可用于本镜头的实例，请补一个提供它的 Skill 或引出现有资产。',
          nodeKey: node.nodeKey,
          skillPackageId: node.shape.release.packageId,
          slot,
          remedies: skippedByOverride
            ? ['clear_shot_override', 'select_existing_asset', 'skip_dependent']
            : ['select_existing_asset', 'add_prerequisite_skill', 'skip_dependent'],
          shotId: node.shot?.shotId ?? null,
          providers: [],
        });
        continue;
      }
      edges.push({ from: matched.nodeKey, to: node.nodeKey, slot, outputIndex: matched.outputIndex, source: 'skill' });
    }
  }

  // ---- declared ordering: \`after\` adds prerequisite edges that no output slot expresses ----
  // Only ordering, never a data slot: the edge carries no payload, so a quote can still tell the
  // two apart. A skill that is not selected is simply not ordered against.
  for (const node of nodes) {
    for (const afterId of node.shape.after) {
      const providerShape = shapes.find((s) => s.skillId === afterId && s.skillId !== node.shape.skillId);
      if (!providerShape) continue;
      if (node.shape.scope === 'shot' && node.shot !== null
        && (input.shotOverrides[node.shot.shotId]?.skipPackageIds.includes(providerShape.release.packageId) ?? false)) continue;
      const providerNodes = bySkill.get(providerShape.skillId) ?? [];
      const applies = providerShape.scope === 'shot'
        ? providerNodes.filter((n) => node.shot !== null && n.shot?.shotId === node.shot.shotId)
        : providerNodes.filter((n) => n.shot === null || (node.shot !== null && n.shot.lookKey !== null && n.shot.lookKey === node.shot.lookKey) || (node.shot !== null && n.shot.sceneKey !== null && n.shot.sceneKey === node.shot.sceneKey));
      for (const provider of applies) {
        const slot = 'after:' + afterId;
        const exists = edges.some((e) => e.from === provider.nodeKey && e.to === node.nodeKey && e.slot === slot);
        if (exists) continue;
        edges.push({ from: provider.nodeKey, to: node.nodeKey, slot, outputIndex: provider.outputIndex, source: 'skill' });
      }
    }
  }

  // ---- cycles: reported with the path so the user can see which declarations loop ----
  // Ordering edges and data edges can join the same pair; the graph is collapsed to unique pairs
  // before topological sorting, otherwise a doubled edge would look like a cycle.
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) adjacency.set(node.nodeKey, []);
  const pairs = new Set<string>();
  for (const edge of edges) {
    if (edge.source !== 'skill' || edge.from === edge.to) continue;
    const list = adjacency.get(edge.from);
    if (!list || list.includes(edge.to)) continue;
    list.push(edge.to);
    pairs.add(edge.from + '\u0000' + edge.to);
  }
  const indegree = new Map<string, number>();
  for (const node of nodes) indegree.set(node.nodeKey, 0);
  for (const key of pairs) {
    const to = key.split('\u0000')[1] as string;
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
  }
  const queue = nodes.filter((n) => (indegree.get(n.nodeKey) ?? 0) === 0).map((n) => n.nodeKey).sort();
  const ordered: string[] = [];
  while (queue.length > 0) {
    const key = queue.shift() as string;
    if (ordered.includes(key)) continue;
    ordered.push(key);
    for (const next of adjacency.get(key) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
    queue.sort();
  }
  const leftover = nodes.map((n) => n.nodeKey).filter((k) => !ordered.includes(k)).sort();
  if (leftover.length > 0) {
    const cycle = findCycle(adjacency, leftover[0] as string);
    issues.push({
      code: 'SKILL_CYCLE',
      message: 'the selected skills declare a dependency cycle',
      hint: '所选 Skill 之间存在循环依赖：' + cycle.join(' → ') + '。请移除其中一个前置条件后重新编译。',
      nodeKey: cycle[0] ?? null,
      skillPackageId: null,
      slot: null,
      cycle,
      remedies: ['drop_one_skill'],
      shotId: null,
      providers: [],
    });
  }

  // Depends-on lists are canonical: provider keys sorted, so equal graphs share a digest.
  for (const node of nodes) {
    const incoming = edges.filter((e) => e.to === node.nodeKey && e.source === 'skill').map((e) => e.from);
    node.dependsOn = [...new Set(incoming)].sort();
    node.missingInputs = [...new Set(node.missingInputs)].sort();
    node.requires = [...node.requires];
  }
  const rank = new Map<string, number>();
  for (const node of nodes) rank.set(node.nodeKey, ordered.includes(node.nodeKey) ? ordered.indexOf(node.nodeKey) : ordered.length + leftover.indexOf(node.nodeKey));
  nodes.sort((a, b) => {
    const byRank = (rank.get(a.nodeKey) ?? 0) - (rank.get(b.nodeKey) ?? 0);
    if (byRank !== 0) return byRank;
    return a.nodeKey.localeCompare(b.nodeKey);
  });
  edges.sort((a, b) => a.to.localeCompare(b.to) || a.slot.localeCompare(b.slot) || a.from.localeCompare(b.from));
  issues.sort((a, b) => (a.nodeKey ?? '').localeCompare(b.nodeKey ?? '') || a.code.localeCompare(b.code) || (a.slot ?? '').localeCompare(b.slot ?? ''));
  return { nodes, edges, issues };
}

function findCycle(adjacency: Map<string, string[]>, start: string): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = start;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    path.push(current);
    current = (adjacency.get(current) ?? []).find((next) => next === start || !seen.has(next)) ?? undefined;
  }
  if (current === undefined) return path;
  const from = path.indexOf(current);
  return [...path.slice(from < 0 ? 0 : from), current];
}

/**
 * Resolves the project's usable releases, reads the shots in scope and compiles the graph. Every
 * release is re-checked against grants and pins on this call, so a revoked skill can never be
 * compiled into a plan.
 */
/**
 * Normalizes caller-supplied per-shot overrides. Each override must name a shot, carry a non-empty
 * reason (the deliberate deviation is recorded with the shot), and only skip known package ids or
 * set an integer duration inside the bounded range. Malformed input is refused, never guessed.
 */
export function normalizeShotOverrides(raw: Record<string, ShotOverrideInput> | undefined): ShotOverrides {
  const out: ShotOverrides = {};
  if (raw === undefined) return out;
  const entries = Object.entries(raw);
  if (entries.length > MAX_SHOT_OVERRIDES) {
    throw new DomainError('VALIDATION_FAILED', 'at most ' + MAX_SHOT_OVERRIDES + ' shots may carry an override', { code: 'SHOT_OVERRIDE_TOO_MANY' });
  }
  for (const [shotId, value] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!nonEmpty(shotId)) throw new DomainError('VALIDATION_FAILED', 'override shot id must not be empty', { code: 'SHOT_OVERRIDE_INVALID' });
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new DomainError('VALIDATION_FAILED', 'shot override must be an object', { code: 'SHOT_OVERRIDE_INVALID', shotId });
    }
    const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
    if (reason.length === 0) throw new DomainError('VALIDATION_FAILED', 'a shot override must state its reason', { code: 'SHOT_OVERRIDE_REASON_REQUIRED', shotId });
    if (reason.length > 500) throw new DomainError('VALIDATION_FAILED', 'override reason must be at most 500 characters', { code: 'SHOT_OVERRIDE_INVALID', shotId });
    const skipRaw = value.skipPackageIds;
    const skipPackageIds: string[] = [];
    if (skipRaw !== undefined) {
      if (!Array.isArray(skipRaw)) throw new DomainError('VALIDATION_FAILED', 'skipPackageIds must be an array of package ids', { code: 'SHOT_OVERRIDE_INVALID', shotId });
      for (const entry of skipRaw) {
        if (typeof entry !== 'string' || entry.trim().length === 0) throw new DomainError('VALIDATION_FAILED', 'skipPackageIds entries must be non-empty strings', { code: 'SHOT_OVERRIDE_INVALID', shotId });
        if (!skipPackageIds.includes(entry.trim())) skipPackageIds.push(entry.trim());
      }
      skipPackageIds.sort((a, b) => a.localeCompare(b));
    }
    let durationSeconds: number | null = null;
    if (value.durationSeconds !== undefined && value.durationSeconds !== null) {
      if (typeof value.durationSeconds !== 'number' || !Number.isInteger(value.durationSeconds) || value.durationSeconds < 1 || value.durationSeconds > MAX_OVERRIDE_DURATION_SECONDS) {
        throw new DomainError('VALIDATION_FAILED', 'durationSeconds must be an integer between 1 and ' + MAX_OVERRIDE_DURATION_SECONDS, { code: 'SHOT_OVERRIDE_INVALID', shotId });
      }
      durationSeconds = value.durationSeconds;
    }
    if (skipPackageIds.length === 0 && durationSeconds === null) {
      throw new DomainError('VALIDATION_FAILED', 'a shot override must skip a skill or set a duration', { code: 'SHOT_OVERRIDE_EMPTY', shotId });
    }
    out[shotId] = { reason, skipPackageIds, durationSeconds };
  }
  return out;
}

export async function compileSkillPlan(
  db: DbExecutor,
  actor: Actor,
  input: CompiledPlanInput,
): Promise<CompiledPlan> {
  await requireProjectPermission(db, actor, input.projectId, 'read');
  const maxNodes = Math.min(Math.max(1, input.maxNodes ?? MAX_COMPILE_NODES), MAX_COMPILE_NODES);
  const packageIds = canonicalPackageIds(input.packageIds);
  if (packageIds.length === 0) throw new DomainError('VALIDATION_FAILED', 'packageIds must name at least one skill package');
  if (packageIds.length > MAX_COMPILE_SKILLS) throw new DomainError('VALIDATION_FAILED', 'at most ' + MAX_COMPILE_SKILLS + ' skills may be compiled at once', { code: 'PLAN_TOO_LARGE' });

  const selection: CompiledSelection[] = [];
  const shapes: SkillShape[] = [];
  for (const packageId of packageIds) {
    const version = input.versions?.[packageId];
    const release = await resolveEffectiveSkill(db, {
      projectId: input.projectId, packageId,
      ...(version === undefined ? {} : { version }),
    });
    const pinRows = await db.query<{ release_id: string }>('SELECT release_id FROM skill_pin WHERE project_id = ? AND package_id = ?', [input.projectId, packageId]);
    const pinnedReleaseId = pinRows.rows[0]?.release_id ?? null;
    const shape = readSkillShape(release);
    if (shape.scope !== 'batch' && shape.scope !== 'shot') {
      throw new DomainError('VALIDATION_FAILED', 'skill ' + packageId + ' has an unsupported scope ' + shape.scope, {
        code: 'SKILL_MANIFEST_INVALID', packageId, scope: shape.scope,
      });
    }
    shapes.push(shape);
    selection.push({
      packageId: release.packageId, releaseId: release.id, version: release.version,
      contentHash: release.contentHash, title: release.title, kind: release.kind,
      scope: shape.scope, pinned: pinnedReleaseId === release.id,
    });
  }
  if (new Set(shapes.map((s) => s.skillId)).size !== shapes.length) {
    throw new DomainError('VALIDATION_FAILED', 'two selected packages declare the same skill id', { code: 'SKILL_CONFLICT' });
  }

  const scope: ShotScopeRecord = input.scope ?? { mode: 'project', shotIds: [], version: 0 };
  const requested = input.shotIds === undefined ? undefined : [...new Set(input.shotIds)];
  if (requested !== undefined && requested.length === 0) {
    // An explicit empty range authorizes no shot: it is never widened to the whole project.
    throw new DomainError('VALIDATION_FAILED', 'the requested shot range is empty', {
      code: 'SHOT_RANGE_EMPTY', scopeMode: scope.mode, shotCount: 0,
    });
  }
  if (requested !== undefined && requested.length > MAX_COMPILE_SHOTS) {
    throw new DomainError('VALIDATION_FAILED', 'at most ' + MAX_COMPILE_SHOTS + ' shots may be compiled', { code: 'PLAN_TOO_LARGE' });
  }
  const shots = await readShotFacts(db, {
    projectId: input.projectId,
    scope,
    ...(requested === undefined ? {} : { shotIds: requested }),
  });
  if (shots.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'no shots in the requested range', {
      code: 'INPUT_MISSING', scopeMode: scope.mode, shotCount: scope.shotIds.length,
    });
  }

  const externalInputs: Record<string, string> = {};
  for (const slot of Object.keys(input.externalInputs ?? {}).sort()) {
    const value = (input.externalInputs ?? {})[slot];
    if (nonEmpty(value)) externalInputs[slot] = value.trim();
  }

  // Per-shot overrides only apply to shots inside the compiled range; an override bound to a
  // shot outside the narrowed range stays out of the graph and its digest.
  const normalizedOverrides = normalizeShotOverrides(input.shotOverrides);
  const inRange = new Set(shots.map((s) => s.shotId));
  const shotOverrides: ShotOverrides = {};
  for (const shotId of Object.keys(normalizedOverrides).sort()) {
    const entry = normalizedOverrides[shotId];
    if (entry !== undefined && inRange.has(shotId)) shotOverrides[shotId] = entry;
  }
  for (const shotId of Object.keys(shotOverrides)) {
    const entry = shotOverrides[shotId] as ShotOverride;
    for (const packageId of entry.skipPackageIds) {
      if (!packageIds.includes(packageId)) {
        throw new DomainError('VALIDATION_FAILED', 'a shot override may only skip a selected package', {
          code: 'SHOT_OVERRIDE_SKIP_UNKNOWN', shotId, packageId,
        });
      }
    }
  }

  // Visible packages that could fill a missing slot: the remedy names real options the caller can
  // add without inventing skills, and only visible summaries are exposed (never instructions).
  const visible = await listProjectSkills(db, actor, input.projectId);
  const slotProviders: Array<{ packageId: string; title: string; outputSlot: string }> = [];
  for (const skill of visible.skills) {
    const manifest = skill.effective.manifest as Record<string, unknown>;
    const provides = Array.isArray(manifest.provides) ? manifest.provides.filter((v): v is string => typeof v === 'string') : [];
    const declared = nonEmpty(manifest.output) ? [manifest.output.trim()] : provides;
    for (const slotValue of declared) slotProviders.push({ packageId: skill.packageId, title: skill.title, outputSlot: slotValue });
  }

  const graph = buildGraph({ shapes, shots, externalInputs, shotOverrides, slotProviders });
  if (graph.nodes.length > maxNodes) {
    throw new DomainError('VALIDATION_FAILED', 'the compiled plan exceeds the node limit', {
      code: 'PLAN_TOO_LARGE', nodeCount: graph.nodes.length, maxNodes,
    });
  }

  const projectRow = await db.query<{ name: string }>('SELECT name FROM project WHERE id = ?', [input.projectId]);
  const projectName = projectRow.rows[0]?.name ?? '';
  const shotByKey = new Map(shots.map((s) => [s.shotId, s]));
  const nodes: CompiledNode[] = graph.nodes.map((node, ordinal) => {
    const units = node.unitsOverride ?? node.shape.units;
    const override = node.shot === null ? undefined : shotOverrides[node.shot.shotId];
    const isVideo = node.shape.tools.some((tool) => tool.startsWith('video.')) || node.shape.release.kind === 'video';
    const prompt = buildNodePrompt({
      skill: {
        packageId: node.shape.release.packageId, title: node.shape.release.title,
        description: node.shape.release.description, outputSlot: node.shape.output, scope: node.shape.scope,
        ...(typeof node.shape.release.manifest.promptDirective === 'string' && node.shape.release.manifest.promptDirective.trim()
          ? { promptDirective: node.shape.release.manifest.promptDirective } : {}),
      },
      shot: node.shot === null ? null : (shotByKey.get(node.shot.shotId)?.prompt ?? null),
      range: shots.map((s) => s.prompt),
      projectName,
      units,
      unitsUnit: isVideo ? '秒' : node.shape.release.kind === 'image' ? '张' : '',
      outputIndex: node.outputIndex,
      durationSeconds: isVideo && node.unitsOverride !== null ? node.unitsOverride : null,
      overrideReason: override?.reason ?? null,
    });
    return {
    nodeKey: node.nodeKey,
    ordinal,
    skillPackageId: node.shape.release.packageId,
    skillId: node.shape.skillId,
    releaseId: node.shape.release.id,
    version: node.shape.release.version,
    contentHash: node.shape.release.contentHash,
    title: node.shape.release.title,
    kind: node.shape.release.kind,
    scope: node.shape.scope,
    units: node.unitsOverride ?? node.shape.units,
    shotId: node.shot?.shotId ?? null,
    shotNo: node.shot?.shotNo ?? null,
    reuseKey: node.reuseKey,
    outputSlot: node.shape.output,
    outputIndex: node.outputIndex,
    tools: node.shape.tools,
    limits: node.shape.limits,
    permissions: node.shape.release.permissions,
    requires: node.requires,
    dependsOn: node.dependsOn,
    missingInputs: node.missingInputs,
    reusedAsset: node.reusedAsset,
    overridden: node.unitsOverride !== null,
    overrideReason: node.overrideReason,
    prompt,
    promptHash: promptHash(prompt),
    };
  });

  // Shared counting is what makes a quote legible: a batch node used by three shots is charged
  // once, and the count only includes shots that really consume it through a data slot.
  const nodeByKey = new Map(graph.nodes.map((n) => [n.nodeKey, n]));
  const shared = nodes
    .filter((n) => n.scope === 'batch')
    .map((n) => {
      const shotIds = [...new Set(graph.edges
        .filter((e) => e.from === n.nodeKey && e.source === 'skill' && !e.slot.startsWith('after:'))
        .map((e) => nodeByKey.get(e.to)?.shot?.shotId)
        .filter((id): id is string => typeof id === 'string'))].sort();
      return { nodeKey: n.nodeKey, skillPackageId: n.skillPackageId, outputSlot: n.outputSlot, usedByShotCount: shotIds.length, shotIds };
    });

  const digest = sha256(canonicalJson({
    version: SKILL_COMPILE_VERSION,
    projectId: input.projectId,
    scriptRevisionId: input.scriptRevisionId ?? null,
    shotIds: shots.map((s) => s.shotId),
    selection: selection.map((s) => [s.packageId, s.releaseId, s.version, s.contentHash]),
    nodes: nodes.map((n) => [n.nodeKey, n.ordinal, n.skillPackageId, n.releaseId, n.reuseKey, n.outputSlot, n.outputIndex, n.shotId, n.dependsOn, n.units, n.promptHash]),
    edges: graph.edges.map((e) => [e.from, e.to, e.slot, e.outputIndex, e.source]),
    externalInputs,
    shotOverrides: Object.keys(shotOverrides).sort().map((shotId) => {
      const o = shotOverrides[shotId] as ShotOverride;
      return [shotId, o.skipPackageIds, o.durationSeconds, o.reason];
    }),
  }));

  const blocking = graph.issues.some((i) => i.code === 'SKILL_CONFLICT' || i.code === 'INPUT_MISSING' || i.code === 'SKILL_CYCLE');
  return {
    version: SKILL_COMPILE_VERSION,
    projectId: input.projectId,
    scriptRevisionId: input.scriptRevisionId ?? null,
    shotIds: shots.map((s) => s.shotId),
    digest,
    confirmable: !blocking,
    nodeCount: nodes.length,
    selection,
    nodes,
    edges: graph.edges,
    issues: graph.issues,
    shared,
    externalInputs,
    shotOverrides,
  };
}
