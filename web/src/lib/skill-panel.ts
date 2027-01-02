import type { CompileIssue, CompiledNode, CompiledPlan, FrozenQuote, Shot, ShotOverride, ShotOverrideInput, ShotOverrides, Skill, SkillPreset } from './types';

/**
 * P3-12 shared Skill panel rules. Pure functions over the server's compiled plan and frozen
 * quote, kept free of React so the exact TypeScript that ships is unit-tested:
 *
 * - the same panel powers normal and professional mode, so presets, ticks, per-shot overrides
 *   and the shot range live in one place;
 * - a per-shot override always carries its reason (never an anonymous bypass);
 * - shared (batch) fees and per-shot fees are split from the quote's real frozen items, never
 *   re-added by the browser;
 * - locating a missing input turns the server's issue into concrete remedies the user can run
 *   (select an existing asset, add a prerequisite skill, skip on this shot, clear the override).
 */

export const MAX_OVERRIDE_DURATION_SECONDS = 120;

/** Built-in display titles for the three preset names the server seeds. */
export const PRESET_TITLES: Record<string, string> = { full: '全流程', art: '只做设定', shoot: '分镜试拍' };

export function presetTitle(name: string): string {
  return PRESET_TITLES[name] ?? name;
}

/** Toggles a package in the selection and returns the canonical (sorted, unique) list. */
export function togglePackageId(packageIds: string[], packageId: string): string[] {
  const next = packageIds.includes(packageId)
    ? packageIds.filter((id) => id !== packageId)
    : [...packageIds, packageId];
  return [...new Set(next)].sort();
}

/** Applies a preset's package list over the current selection, dropping overrides that named removed packages. */
export function applyPresetPackages(
  presetPackageIds: string[],
  overrides: Record<string, ShotOverrideInput>,
): { packageIds: string[]; removedOverrideShots: string[] } {
  const selected = new Set(presetPackageIds);
  const next: Record<string, ShotOverrideInput> = {};
  const removedOverrideShots: string[] = [];
  for (const [shotId, entry] of Object.entries(overrides)) {
    const remaining = (entry.skipPackageIds ?? []).filter((id) => selected.has(id));
    if ((entry.skipPackageIds ?? []).length > 0 && remaining.length === 0 && (entry.durationSeconds ?? null) === null) {
      removedOverrideShots.push(shotId);
      continue;
    }
    next[shotId] = { ...entry, ...(entry.skipPackageIds === undefined ? {} : { skipPackageIds: remaining }) };
  }
  return { packageIds: [...selected].sort(), removedOverrideShots };
}

export interface OverrideValidation {
  ok: boolean;
  code: string | null;
  message: string | null;
}

/** Validates one shot's override before it is sent; mirrors the server's own rules. */
export function validateOverride(input: ShotOverrideInput): OverrideValidation {
  const reason = (input.reason ?? '').trim();
  if (reason.length === 0) return { ok: false, code: 'SHOT_OVERRIDE_REASON_REQUIRED', message: '按镜覆盖必须填写原因，说明这一镜为什么刻意偏离默认组合。' };
  if (reason.length > 500) return { ok: false, code: 'SHOT_OVERRIDE_INVALID', message: '覆盖原因最多 500 字。' };
  const skip = input.skipPackageIds ?? [];
  const duration = input.durationSeconds ?? null;
  if (skip.length === 0 && duration === null) return { ok: false, code: 'SHOT_OVERRIDE_EMPTY', message: '覆盖至少要跳过一项 Skill 或调整时长。' };
  if (duration !== null) {
    if (!Number.isInteger(duration) || duration < 1 || duration > MAX_OVERRIDE_DURATION_SECONDS) {
      return { ok: false, code: 'SHOT_OVERRIDE_INVALID', message: '时长必须是 1–' + MAX_OVERRIDE_DURATION_SECONDS + ' 秒的整数。' };
    }
  }
  return { ok: true, code: null, message: null };
}

/** Normalizes an override for the wire: trimmed reason, sorted unique skips, duration or null. */
export function normalizeOverride(input: ShotOverrideInput): ShotOverrideInput {
  const skip = [...new Set((input.skipPackageIds ?? []).map((v) => v.trim()).filter((v) => v.length > 0))].sort();
  return {
    reason: (input.reason ?? '').trim(),
    skipPackageIds: skip,
    durationSeconds: input.durationSeconds === undefined ? null : input.durationSeconds,
  };
}

export function overrideActive(override: ShotOverrideInput | undefined): boolean {
  if (override === undefined) return false;
  return (override.skipPackageIds?.length ?? 0) > 0 || (override.durationSeconds ?? null) !== null;
}

/** Drops empty override entries so an opened-then-cancelled editor never leaves a blank override. */
export function pruneOverrides(overrides: Record<string, ShotOverrideInput>): Record<string, ShotOverrideInput> {
  const out: Record<string, ShotOverrideInput> = {};
  for (const shotId of Object.keys(overrides).sort()) {
    const entry = overrides[shotId];
    if (entry !== undefined && overrideActive(entry)) out[shotId] = normalizeOverride(entry);
  }
  return out;
}

/**
 * The shot range sent to compile/quote. An explicit narrowing is sent as-is — including an empty
 * array, which the server refuses instead of widening it to the whole project. Without a manual
 * narrowing, a conversation pinned to specific shots sends those shots (never an omission that
 * would price every shot); a project-wide conversation sends no range at all.
 */
export function shotRangeParam(
  shotIds: string[] | null,
  scope: { scopeMode: 'project' | 'shots'; scopeShotIds: string[] } = { scopeMode: 'project', scopeShotIds: [] },
): { shotIds?: string[] } {
  if (shotIds !== null) return { shotIds };
  if (scope.scopeMode === 'shots') return { shotIds: scope.scopeShotIds };
  return {};
}

/** Shots visible by default when the user has not narrowed the range: the whole conversation scope or the whole project. */
export interface LiveSkillSelection {
  activeShotIds: string[];
  scopeShotIds: string[];
  /** Effective active shots implied by this selection (explicit narrowing, pinned scope, or whole project). */
  effectiveShotIds: string[];
  /** Shot range fragment to send to compile/quote. Never widens an explicit/narrowed 0-shot range to whole project. */
  range: { shotIds?: string[] };
  /** Shot identity used for pricing/stale comparison (null only for whole-project scope with no narrowing). */
  pricedShotIds: string[] | null;
  /** Pruned overrides restricted to the effective active shot range (archived shots never leak in). */
  overrides: Record<string, ShotOverrideInput>;
  selectionKey: string;
  /** True when the request range resolves to 0 shots — compile and quote must be blocked. */
  isEmptyRange: boolean;
  /** True when archived shots were dropped from an explicit selection or pinned conversation scope. */
  archivedFiltered: boolean;
}

/**
 * Resolves the range and per-shot overrides actually sent to compile/quote from live (non-archived)
 * shots. Display lists and request payloads must derive from the same result so merging/splitting
 * shots (which archives the old rows) can never silently submit archived ids or archived overrides.
 */
export function liveSkillSelection(
  selection: { shotIds: string[] | null; shotOverrides?: Record<string, ShotOverrideInput> },
  scope: { scopeMode: 'project' | 'shots'; scopeShotIds: string[] },
  shots: Array<Pick<Shot, 'id' | 'status'>>,
  packageIds: string[] = [],
): LiveSkillSelection {
  const activeShotIds = shots.filter((s) => s.status !== 'archived').map((s) => s.id);
  const activeSet = new Set(activeShotIds);
  const rawNarrowed = selection.shotIds === null ? null : [...new Set(selection.shotIds)];
  const narrowed = rawNarrowed === null ? null : rawNarrowed.filter((id) => activeSet.has(id));
  const scopeIds = scope.scopeShotIds.filter((id) => activeSet.has(id));
  const range: { shotIds?: string[] } =
    narrowed !== null ? { shotIds: narrowed }
      : scope.scopeMode === 'shots' ? { shotIds: scopeIds }
        : {};
  const effectiveShotIds = range.shotIds ?? activeShotIds;
  const pricedShotIds = range.shotIds ?? (scope.scopeMode === 'shots' ? scopeIds : null);
  const pruned = pruneOverrides(selection.shotOverrides ?? {});
  const inRange = new Set(effectiveShotIds);
  const overrides: Record<string, ShotOverrideInput> = {};
  for (const key of Object.keys(pruned).sort()) {
    if (inRange.has(key)) overrides[key] = pruned[key]!;
  }
  const archivedFiltered =
    (rawNarrowed !== null && narrowed !== null && rawNarrowed.length !== narrowed.length) ||
    scope.scopeShotIds.length !== scopeIds.length;
  return {
    activeShotIds,
    scopeShotIds: scopeIds,
    effectiveShotIds,
    range,
    pricedShotIds,
    overrides,
    selectionKey: selectionKey(packageIds, pricedShotIds, overrides),
    isEmptyRange: range.shotIds !== undefined && range.shotIds.length === 0,
    archivedFiltered,
  };
}

export function defaultShotIds(
  shotIds: string[] | null,
  scope: { scopeMode: 'project' | 'shots'; scopeShotIds: string[]; allShotIds: string[] },
): string[] {
  if (shotIds !== null) return shotIds;
  return scope.scopeMode === 'shots' ? scope.scopeShotIds : scope.allShotIds;
}

/**
 * The range identity a selection was actually priced with: an explicit narrowing, the pinned
 * conversation scope, or null for the whole project (the server stores null when no range is sent).
 */
export function pricedShotIds(
  shotIds: string[] | null,
  scope: { scopeMode: 'project' | 'shots'; scopeShotIds: string[] },
): string[] | null {
  if (shotIds !== null) return shotIds;
  return scope.scopeMode === 'shots' ? scope.scopeShotIds : null;
}

/** Stable identity of a selection (skills + range + overrides) to detect a stale quote. */
export function selectionKey(packageIds: string[], shotIds: string[] | null, overrides: Record<string, ShotOverrideInput> = {}): string {
  const pruned = pruneOverrides(overrides);
  const overrideKey = Object.keys(pruned)
    .map((shotId) => {
      const entry = pruned[shotId] as ShotOverrideInput;
      return shotId + ':' + (entry.reason ?? '') + '|' + (entry.skipPackageIds ?? []).join(',') + '|' + String(entry.durationSeconds ?? '');
    })
    .join(';');
  return [...packageIds].sort().join(',') + '|' + (shotIds === null ? '*' : [...shotIds].sort().join(',')) + '|' + overrideKey;
}

export interface ShotCost {
  /** Total priced amount (minor units) for shared, batch-scoped nodes. */
  sharedAmount: number;
  /** Total priced amount for per-shot nodes. */
  perShotAmount: number;
  totalAmount: number;
}

/**
 * Splits the frozen quote's real items into shared (batch) and per-shot cost using the frozen
 * nodes' scope. An item whose node is unknown is treated as shared so the split never invents a
 * per-shot cost. Nothing is re-added: the totals are the server's own item amounts.
 */
export function splitShotCost(quote: Pick<FrozenQuote, 'items' | 'nodes' | 'totalAmount'>): ShotCost {
  const scopeByNode = new Map<string, string>();
  for (const node of quote.nodes) scopeByNode.set(node.nodeKey, node.scope);
  let sharedAmount = 0;
  let perShotAmount = 0;
  for (const item of quote.items) {
    const scope = item.nodeKey === null ? undefined : scopeByNode.get(item.nodeKey);
    if (scope === 'shot') perShotAmount += item.amount;
    else sharedAmount += item.amount;
  }
  return { sharedAmount, perShotAmount, totalAmount: quote.totalAmount };
}

/** Per-shot priced totals from the frozen quote, in shot order. */
export function costByShot(quote: Pick<FrozenQuote, 'items'>, shotIds: string[]): Array<{ shotId: string; amount: number }> {
  const totals = new Map<string, number>();
  for (const shotId of shotIds) totals.set(shotId, 0);
  for (const item of quote.items) {
    if (item.shotId !== null && totals.has(item.shotId)) totals.set(item.shotId, (totals.get(item.shotId) ?? 0) + item.amount);
  }
  return shotIds.map((shotId) => ({ shotId, amount: totals.get(shotId) ?? 0 }));
}

export interface OverrideChip {
  shotId: string;
  shotNo: number | null;
  title: string;
  reason: string;
  skippedTitles: string[];
  durationSeconds: number | null;
}

/** Human-readable active overrides for a plan or quote, resolved against the visible skills. */
export function overrideChips(
  overrides: Record<string, ShotOverrideInput> | ShotOverrides | undefined,
  shots: Array<Pick<Shot, 'id' | 'shotNo' | 'title'>>,
  skills: Array<Pick<Skill, 'packageId' | 'title'>>,
): OverrideChip[] {
  if (overrides === undefined) return [];
  const titleOf = (packageId: string): string => skills.find((s) => s.packageId === packageId)?.title ?? packageId;
  return Object.keys(overrides).sort().map((shotId) => {
    const entry = overrides[shotId];
    const shot = shots.find((s) => s.id === shotId);
    return {
      shotId,
      shotNo: shot?.shotNo ?? null,
      title: shot?.title ?? shotId,
      reason: entry?.reason ?? '',
      skippedTitles: (entry?.skipPackageIds ?? []).map(titleOf),
      durationSeconds: entry?.durationSeconds ?? null,
    };
  });
}

export interface IssueView {
  code: string;
  shotId: string | null;
  nodeKey: string | null;
  slot: string | null;
  skillPackageId: string | null;
  message: string;
  hint: string;
  remedies: string[];
  providers: Array<{ packageId: string; title: string }>;
  /** Resolved against the visible skill list for the rendering layer. */
  skillTitle: string;
}

export const REMEDY_LABEL: Record<string, string> = {
  select_existing_asset: '选用现有资产',
  add_prerequisite_skill: '加入前置 Skill',
  skip_dependent: '本镜跳过这个 Skill',
  clear_shot_override: '清除该镜覆盖',
  drop_one_skill: '移除一个 Skill',
  bind_character_asset: '绑定角色资产',
  bind_scene_asset: '绑定场景资产',
  name_separate_candidates: '分别命名候选',
};

export function remedyLabel(remedy: string): string {
  return REMEDY_LABEL[remedy] ?? remedy;
}

/** Turns compiler issues into located, actionable rows; blockers are kept in server order. */
export function issueViews(issues: CompileIssue[], skills: Array<Pick<Skill, 'packageId' | 'title'>>): IssueView[] {
  return issues.map((issue) => {
    const skill = issue.skillPackageId === null ? undefined : skills.find((s) => s.packageId === issue.skillPackageId);
    return {
      code: issue.code,
      shotId: issue.shotId ?? null,
      nodeKey: issue.nodeKey,
      slot: issue.slot,
      skillPackageId: issue.skillPackageId ?? null,
      message: issue.message,
      hint: issue.hint,
      remedies: issue.remedies ?? [],
      providers: issue.providers ?? [],
      skillTitle: skill?.title ?? issue.skillPackageId ?? '组合',
    };
  });
}

/**
 * The suggested "add prerequisite skill" packages for an issue: providers that are visible and
 * not already ticked. Never guesses a package that the server did not name.
 */
export function missingProviders(issue: CompileIssue, selectedPackageIds: string[]): Array<{ packageId: string; title: string }> {
  return (issue.providers ?? []).filter((p) => !selectedPackageIds.includes(p.packageId));
}

/** Nodes that a per-shot override visibly changed, so the quote can mark them. */
export function overriddenNodes(nodes: CompiledNode[]): CompiledNode[] {
  return nodes.filter((node) => node.overridden === true);
}

/** Titles of the three built-in preset packages that are unavailable in this project. */
export function presetUnavailable(preset: Pick<SkillPreset, 'packageIds'> | { packageIds: string[] }, skills: Array<Pick<Skill, 'packageId'>>): string[] {
  return preset.packageIds.filter((id) => !skills.some((s) => s.packageId === id));
}

/** Resolves which compiled plan is current for the panel: the fetched plan if fresh, else null. */
export function planIsCurrent(plan: CompiledPlan | null, key: string): boolean {
  if (plan === null) return false;
  const frozen = plan.shotOverrides ?? {};
  const overrides: Record<string, ShotOverrideInput> = {};
  for (const shotId of Object.keys(frozen)) {
    const entry = frozen[shotId] as ShotOverride;
    overrides[shotId] = { reason: entry.reason, skipPackageIds: entry.skipPackageIds, durationSeconds: entry.durationSeconds };
  }
  const planKey = selectionKey(plan.selection.map((s) => s.packageId), plan.shotIds, overrides);
  return planKey === key;
}
