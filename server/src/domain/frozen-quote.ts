import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { getProjectRole, requireProjectPermission, type ProjectRole } from './projects.js';
import { getProjectPolicy, listAllowedRoutes, type AllowedRouteRecord } from './egress.js';
import { getRateVersion, resolveRouteCapability, type RateItemRecord, type RateUnit, type RateVersionRecord } from './channels.js';
import { getBudgetSummary, type BudgetSummary } from './budget.js';
import { compileSkillPlan, MAX_COMPILE_NODES, type CompiledNode, type CompiledPlan, type ShotOverrideInput, type ShotOverrides } from './skill-compile.js';
import { resolveEffectiveSkill } from './skills.js';

/**
 * P2-04 frozen quote.
 *
 * A frozen quote is built from the compiled skill graph only, on the server, from the rate card:
 * the client names the project and the packages, never a route, a unit price or an input. Every
 * node is priced by resolving one allowed route, its published rate version and the rate item that
 * matches the node's declared operation and unit, then the whole graph is written in one
 * transaction with the graph digest, the compiler version, the project policy version, the actor's
 * permission version and the budget snapshot it was priced against.
 *
 * Rules from docs/architecture.md sections 09 and 10:
 * - a quote is never partial: any node with no usable route, no published rate or an unresolvable
 *   input fails the whole request with the located reason, because a partial quote would reserve
 *   too little budget.
 * - amounts are integers in minor units and the item amount always equals quantity x unitAmount,
 *   so a minimum charge is applied by lifting the effective unit price for that line, never by
 *   inventing extra units.
 * - token lines are counted in 1,000-token blocks, the same convention the planning cost uses.
 * - the reserve ceiling adds a bounded buffer over the itemised total so a real supplier charge
 *   that lands slightly above the card cannot fail settlement.
 */

export const FROZEN_QUOTE_VERSION = '2026-12-29.p3-12b';
export const DEFAULT_QUOTE_TTL_MINUTES = 30;
export const MAX_QUOTE_TTL_MINUTES = 1440;
/** Largest accepted buffer over the itemised total, in basis points (100% = 10000). */
export const MAX_RESERVE_BUFFER_BPS = 20000;

/** The unit a skill operation is billed in. Unknown operations cannot be priced. */
export const UNIT_BY_OPERATION: Record<string, RateUnit> = {
  'image.generate': 'image',
  'image.reference': 'image',
  'video.firstFrame': 'second',
  'video.generate': 'second',
  'video.extend': 'second',
  'text.generate': 'token',
  'derive.local': 'request',
  'analyze.local': 'request',
};

/** Operations that run inside the deployment and still need a priced route (usually zero). */
export const LOCAL_OPERATIONS = ['derive.local', 'analyze.local'] as const;

export interface FreezeQuoteInput {
  projectId: string;
  packageIds: string[];
  versions?: Record<string, string>;
  shotIds?: string[];
  externalInputs?: Record<string, string>;
  shotOverrides?: Record<string, ShotOverrideInput>;
  scriptRevisionId?: string;
  /** Quote lifetime in minutes; clamped to 1..MAX_QUOTE_TTL_MINUTES. */
  ttlMinutes?: number;
  /** Buffer over the itemised total in basis points; clamped to 0..MAX_RESERVE_BUFFER_BPS. */
  bufferBps?: number;
  maxNodes?: number;
  now?: Date;
}

export interface FrozenQuoteNode {
  nodeKey: string;
  ordinal: number;
  skillPackageId: string;
  skillId: string;
  skillReleaseId: string;
  skillVersion: string;
  contentHash: string;
  outputSlot: string;
  outputIndex: number;
  shotId: string | null;
  reuseKey: string;
  scope: string;
  units: number;
  dependsOn: string[];
  permissions: string[];
  limits: Record<string, number>;
  maxStepAmount: number;
  /** Resolved prompt frozen at quote time; null only for quotes created before P3-12b. */
  prompt: string | null;
  /** sha256 of prompt, bound into the frozen digest. */
  promptHash: string | null;
}

export interface FrozenQuoteItem {
  id: string;
  nodeKey: string | null;
  shotId: string | null;
  skillId: string;
  skillReleaseId: string | null;
  skillVersion: string | null;
  operation: string;
  route: string;
  routeClassificationId: string | null;
  zone: 'internal' | 'external';
  channelId: string | null;
  region: string | null;
  modelId: string | null;
  modelVersion: string | null;
  outputSlot: string | null;
  outputIndex: number | null;
  variant: string | null;
  rateUnit: string | null;
  quantity: number;
  unitAmount: number;
  minimumCharge: number;
  amount: number;
}

export interface FrozenQuoteInputEdge {
  nodeKey: string;
  slot: string;
  source: 'skill' | 'asset' | 'project';
  fromKey: string;
  outputIndex: number;
  licenseState: 'project' | 'asset' | 'produced';
  assetRevisionId: string | null;
  contentHash: string | null;
}

export interface FrozenQuoteReuseInput {
  nodeKey: string;
  slot: string;
  /** Artifact produced by the base batch that this repair quote node reads instead of a new node. */
  artifactId: string;
  checksum: string;
  mediaObjectId: string | null;
  fileId: string | null;
}

export interface FrozenQuote {
  id: string;
  projectId: string;
  status: string;
  currency: string;
  totalAmount: number;
  reserveCeiling: number;
  reservedAmount: number;
  digest: string;
  skillPlanDigest: string | null;
  skillCompileVersion: string | null;
  rateVersion: string;
  policyVersion: number;
  permissionVersion: number | null;
  egressPolicy: string | null;
  budgetLimitAtQuote: number | null;
  committedAtQuote: number | null;
  availableAtQuote: number | null;
  actorUserId: string | null;
  quotedAt: string | null;
  expiresAt: string;
  /** True when the total is above zero and the batch therefore needs a reservation. */
  needsReservation: boolean;
  shotIds: string[];
  selection: Array<{ packageId: string; releaseId: string; version: string; contentHash: string; title: string; kind: string; scope: string; pinned: boolean }>;
  nodes: FrozenQuoteNode[];
  items: FrozenQuoteItem[];
  inputs: FrozenQuoteInputEdge[];
  /** P3-13: produced artifacts frozen as direct inputs of this quote (partial repairs). */
  reuseInputs: FrozenQuoteReuseInput[];
  budget: BudgetSummary;
  /** Frozen selection, so the quote can be re-priced with the same range, versions and overrides. */
  selectionInputs: FrozenQuoteSelection | null;
  /** Set when a newer quote replaced this one (task P2-06); the old quote stays readable. */
  supersededByQuoteId: string | null;
  supersededAt: string | null;
}

/** The exact selection a quote was priced from, kept so the same request can be re-priced. */
export interface FrozenQuoteSelection {
  packageIds: string[];
  versions: Record<string, string>;
  /** Explicit narrowing of the shot range; null means the project scope was used. */
  shotIds: string[] | null;
  scopeMode: 'project' | 'shots';
  scopeShotIds: string[];
  scopeVersion: number;
  externalInputs: Record<string, string>;
  shotOverrides: ShotOverrides;
  scriptRevisionId: string | null;
  reserveBufferBps: number;
  maxNodes: number;
}

export interface FreshnessDifference {
  code: string;
  field: string;
  expected: string | number | null;
  actual: string | number | null;
  message: string;
  nodeKey?: string;
  /** Input slot the difference is located at, when it concerns one node input. */
  slot?: string;
}

export interface FreshnessReport {
  quoteId: string;
  projectId: string;
  fresh: boolean;
  checkedAt: string;
  differences: FreshnessDifference[];
}

interface QuoteRow {
  id: string;
  project_id: string;
  status: string;
  currency: string;
  total_amount: number | string;
  reserve_ceiling: number | string;
  reserved_amount: number | string;
  digest: string;
  rate_version: string;
  policy_version: number | string;
  expires_at: string | Date;
  skill_plan_digest: string | null;
  skill_compile_version: string | null;
  actor_user_id: string | null;
  permission_version: number | string | null;
  egress_policy: string | null;
  budget_limit_at_quote: number | string | null;
  committed_at_quote: number | string | null;
  quoted_at: string | Date | null;
  superseded_by_quote_id: string | null;
  superseded_at: string | Date | null;
}

interface SelectionRow {
  quote_id: string;
  project_id: string;
  package_ids: unknown;
  versions: unknown;
  shot_ids: unknown;
  scope_mode: string;
  scope_shot_ids: unknown;
  scope_version: number | string;
  external_inputs: unknown;
  shot_overrides: unknown;
  script_revision_id: string | null;
  reserve_buffer_bps: number | string;
  max_nodes: number | string;
}

interface NodeRow {
  node_key: string;
  ordinal: number | string;
  skill_package_id: string;
  skill_id: string;
  skill_release_id: string;
  skill_version: string;
  content_hash: string;
  output_slot: string;
  output_index: number | string;
  shot_id: string | null;
  reuse_key: string;
  scope: string;
  units: number | string;
  depends_on: unknown;
  permissions: unknown;
  limits: unknown;
  max_step_amount: number | string;
  prompt: string | null;
  prompt_hash: string | null;
}

interface ItemRow {
  id: string;
  node_key: string | null;
  shot_id: string | null;
  skill_id: string;
  skill_release_id: string | null;
  skill_version: string | null;
  operation: string;
  route: string;
  zone: string;
  route_classification_id: string | null;
  quantity: number | string;
  unit_amount: number | string;
  amount: number | string;
  channel_id: string | null;
  region: string | null;
  model_id: string | null;
  model_version: string | null;
  output_slot: string | null;
  output_index: number | string | null;
  variant: string | null;
  rate_unit: string | null;
  minimum_charge: number | string | null;
}

interface InputRow {
  node_key: string;
  slot: string;
  source: string;
  from_key: string;
  output_index: number | string;
  license_state: string;
  asset_revision_id: string | null;
  content_hash: string | null;
}

interface AssetRevisionRow {
  id: string;
  asset_id: string;
  revision_no: number | string;
  label: string;
  description: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return toNumber(value);
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return null;
}

function parseJsonList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonRecord(value: unknown): Record<string, number> {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
    const number = toNumber(raw, -1);
    if (number >= 0) out[key] = number;
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return '{' + entries.map(([key, v]) => JSON.stringify(key) + ':' + canonicalJson(v)).join(',') + '}';
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Monotonic authority stamp: the project policy version dominates and the membership role breaks
 * ties, so losing write or budget rights invalidates a quote even when the policy is unchanged.
 */
export function permissionVersionFor(policyVersion: number, role: ProjectRole): number {
  const weight = role === 'owner' ? 3 : role === 'editor' ? 2 : 1;
  return Math.max(1, Math.trunc(policyVersion)) * 10 + weight;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(Math.max(parsed, min), max);
}

/** The unit one node bills in, taken from its first declared operation. Null when unpriced. */
export function unitForNode(node: CompiledNode): { operation: string; unit: RateUnit } | null {
  for (const tool of node.tools) {
    const unit = UNIT_BY_OPERATION[tool];
    if (unit !== undefined) return { operation: tool, unit };
  }
  return null;
}

/**
 * Billable quantity for one node. Declared units are the business count (four character views,
 * five seconds of motion); an explicit step ceiling caps it, because a ceiling the skill declared
 * with its manifest is the most the step can ever consume.
 */
export function quantityForNode(node: CompiledNode, unit: RateUnit): number {
  const ceiling = node.limits;
  if (unit === 'image') return Math.max(1, Math.trunc(ceiling.maxImages ?? node.units));
  if (unit === 'second') return Math.max(1, Math.trunc(ceiling.maxSeconds ?? node.units));
  if (unit === 'minute') return Math.max(1, Math.ceil((ceiling.maxSeconds ?? node.units * 60) / 60));
  if (unit === 'token') return Math.max(1, Math.ceil((ceiling.maxTokens ?? node.units) / 1000));
  return Math.max(1, Math.trunc(node.units));
}

function pickRateItem(version: RateVersionRecord, operation: string, unit: RateUnit): RateItemRecord | null {
  const matching = version.items
    .filter((item) => item.operation === operation && item.unit === unit)
    .sort((a, b) => a.variant.localeCompare(b.variant));
  return matching.find((item) => item.variant === 'default') ?? matching[0] ?? null;
}

function routesForOperation(routes: AllowedRouteRecord[], operation: string): AllowedRouteRecord[] {
  return routes
    .filter((route) => route.routeId.endsWith(':' + operation))
    .sort((a, b) => a.channelId.localeCompare(b.channelId) || a.region.localeCompare(b.region) || a.id.localeCompare(b.id));
}

function splitRouteId(routeId: string, operation: string): { modelId: string; modelVersion: string } {
  const suffix = ':' + operation;
  const head = routeId.endsWith(suffix) ? routeId.slice(0, routeId.length - suffix.length) : routeId;
  const at = head.lastIndexOf(':');
  if (at <= 0) return { modelId: head, modelVersion: '' };
  return { modelId: head.slice(0, at), modelVersion: head.slice(at + 1) };
}

interface PricedNode {
  node: CompiledNode;
  operation: string;
  unit: RateUnit;
  route: AllowedRouteRecord;
  rateVersion: string;
  currency: string;
  variant: string;
  quantity: number;
  unitAmount: number;
  minimumCharge: number;
  amount: number;
}

/**
 * Resolves the route and the price for one node. Candidates are tried in a stable order so the
 * same graph and the same rate card always price identically; the first fully priced route wins.
 */
async function priceNode(
  tx: DbExecutor,
  input: { projectId: string; node: CompiledNode; routes: AllowedRouteRecord[] },
): Promise<PricedNode> {
  const resolved = unitForNode(input.node);
  if (resolved === null) {
    throw new DomainError('VALIDATION_FAILED', 'skill ' + input.node.skillPackageId + ' declares no priceable operation', {
      code: 'QUOTE_NOT_PRICED',
      nodeKey: input.node.nodeKey,
      skillPackageId: input.node.skillPackageId,
      operations: input.node.tools,
    });
  }
  const { operation, unit } = resolved;
  const candidates = routesForOperation(input.routes, operation);
  if (candidates.length === 0) {
    throw new DomainError('FORBIDDEN', 'no allowed route performs ' + operation, {
      code: 'QUOTE_NOT_PRICED',
      nodeKey: input.node.nodeKey,
      operation,
      unit,
      projectId: input.projectId,
    });
  }
  const failures: Array<Record<string, unknown>> = [];
  for (const route of candidates) {
    // A classified route on an active channel is not enough: the model capability behind it must
    // still be enabled for this project (or in trial for it), exactly as the freshness re-check
    // demands at confirmation time, so a quote is never priced against a paused capability.
    const model = splitRouteId(route.routeId, operation);
    try {
      await resolveRouteCapability(tx, {
        channelId: route.channelId,
        modelId: model.modelId,
        modelVersion: model.modelVersion,
        operation,
        region: route.region,
        projectId: input.projectId,
      });
    } catch (error) {
      const reason = error instanceof DomainError && typeof error.details === 'object' && error.details !== null && 'code' in error.details
        ? String((error.details as { code: unknown }).code)
        : 'ROUTE_NOT_ENABLED';
      failures.push({ channelId: route.channelId, region: route.region, reason, capability: route.routeId });
      continue;
    }
    const channel = await tx.query<{ rate_table_version: string | null }>(
      'SELECT rate_table_version FROM provider_channel WHERE id = ?',
      [route.channelId],
    );
    const version = channel.rows[0]?.rate_table_version ?? null;
    if (version === null) {
      failures.push({ channelId: route.channelId, region: route.region, reason: 'RATE_VERSION_MISSING' });
      continue;
    }
    let rateVersion: RateVersionRecord;
    try {
      rateVersion = await getRateVersion(tx, route.channelId, version);
    } catch {
      failures.push({ channelId: route.channelId, region: route.region, reason: 'RATE_VERSION_NOT_FOUND', rateVersion: version });
      continue;
    }
    const rateItem = pickRateItem(rateVersion, operation, unit);
    if (rateItem === null) {
      failures.push({ channelId: route.channelId, region: route.region, reason: 'RATE_ITEM_MISSING', rateVersion: version, operation, unit });
      continue;
    }
    const quantity = quantityForNode(input.node, unit);
    // The schema pins amount = quantity * unitAmount, so a minimum charge lifts the effective unit
    // price for this line instead of inventing units the supplier never produced.
    const listed = quantity * rateItem.unitAmount;
    const unitAmount = listed < rateItem.minimumCharge ? Math.ceil(rateItem.minimumCharge / quantity) : rateItem.unitAmount;
    const amount = quantity * unitAmount;
    return {
      node: input.node,
      operation,
      unit,
      route,
      rateVersion: rateVersion.version,
      currency: rateVersion.currency,
      variant: rateItem.variant,
      quantity,
      unitAmount,
      minimumCharge: rateItem.minimumCharge,
      amount,
    };
  }
  throw new DomainError('VALIDATION_FAILED', 'no allowed route can price ' + operation, {
    code: 'QUOTE_NOT_PRICED',
    nodeKey: input.node.nodeKey,
    operation,
    unit,
    candidates: failures,
  });
}

async function resolveAssetRevision(
  tx: DbExecutor,
  projectId: string,
  rawValue: string,
): Promise<{ assetRevisionId: string; contentHash: string } | null> {
  const columns = 'SELECT id, asset_id, revision_no, label, description FROM asset_revision';
  const direct = await tx.query<AssetRevisionRow>(columns + ' WHERE id = ? AND project_id = ?', [rawValue, projectId]);
  const byRevision = direct.rows[0];
  if (byRevision !== undefined) {
    // P3-13 locked asset: a quote may not name another revision while the asset is pinned.
    const lock = await tx.query<{ action: string; asset_revision_id: string }>(
      'SELECT action, asset_revision_id FROM asset_lock WHERE project_id = ? AND asset_id = ? ORDER BY sequence DESC LIMIT 1',
      [projectId, byRevision.asset_id],
    );
    const lockRow = lock.rows[0];
    if (lockRow !== undefined && lockRow.action === 'lock' && lockRow.asset_revision_id !== byRevision.id) {
      throw new DomainError('CONFLICT', 'asset is locked to another revision', {
        code: 'ASSET_LOCKED', assetId: byRevision.asset_id, lockedRevisionId: lockRow.asset_revision_id, requestedRevisionId: byRevision.id,
      });
    }
    return assetRevisionHash(byRevision);
  }
  const latest = await tx.query<AssetRevisionRow>(
    columns + ' WHERE asset_id = ? AND project_id = ? ORDER BY revision_no DESC LIMIT 1',
    [rawValue, projectId],
  );
  const byAsset = latest.rows[0];
  if (byAsset !== undefined) {
    // P3-13 locked asset: naming the asset resolves to its pinned revision, not the latest one.
    const lock = await tx.query<{ asset_revision_id: string }>(
      "SELECT asset_revision_id FROM asset_lock WHERE project_id = ? AND asset_id = ? AND action = 'lock' ORDER BY sequence DESC LIMIT 1",
      [projectId, byAsset.asset_id],
    );
    const lockedId = lock.rows[0]?.asset_revision_id;
    if (lockedId !== undefined) {
      const pinned = await tx.query<AssetRevisionRow>(columns + ' WHERE id = ? AND project_id = ?', [lockedId, projectId]);
      if (pinned.rows[0] !== undefined) return assetRevisionHash(pinned.rows[0]);
    }
    return assetRevisionHash(byAsset);
  }
  return null;
}

/** Tolerant readers for json columns: SQLite returns text, PostgreSQL returns parsed json. */
function parseJsonArray(value: unknown): string[] {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

function parseJsonStringRecord(value: unknown): Record<string, string> {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof raw === 'string') out[key] = raw;
  }
  return out;
}

function parseJsonShotOverrides(value: unknown): ShotOverrides {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: ShotOverrides = {};
  for (const [shotId, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const reason = typeof entry.reason === 'string' ? entry.reason : '';
    const skip = Array.isArray(entry.skipPackageIds) ? entry.skipPackageIds.filter((v): v is string => typeof v === 'string') : [];
    const duration = typeof entry.durationSeconds === 'number' && Number.isInteger(entry.durationSeconds) ? entry.durationSeconds : null;
    out[shotId] = { reason, skipPackageIds: skip, durationSeconds: duration };
  }
  return out;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function assetRevisionHash(row: AssetRevisionRow): { assetRevisionId: string; contentHash: string } {
  return {
    assetRevisionId: row.id,
    contentHash: sha256(canonicalJson([row.asset_id, toNumber(row.revision_no), row.label, row.description])),
  };
}

/** Reads one stored frozen quote with its nodes, priced items and input edges. */
async function readStoredQuote(db: DbExecutor, quoteId: string): Promise<FrozenQuote> {
  const quoteRows = await db.query<QuoteRow>('SELECT * FROM quote WHERE id = ?', [quoteId]);
  const quote = quoteRows.rows[0];
  if (quote === undefined) throw new DomainError('NOT_FOUND', 'quote not found', { quoteId });

  const nodeRows = await db.query<NodeRow>('SELECT * FROM quote_node WHERE quote_id = ? ORDER BY ordinal ASC, node_key ASC', [quoteId]);
  const nodes: FrozenQuoteNode[] = nodeRows.rows.map((row) => ({
    nodeKey: row.node_key,
    ordinal: toNumber(row.ordinal),
    skillPackageId: row.skill_package_id,
    skillId: row.skill_id,
    skillReleaseId: row.skill_release_id,
    skillVersion: row.skill_version,
    contentHash: row.content_hash,
    outputSlot: row.output_slot,
    outputIndex: toNumber(row.output_index),
    shotId: row.shot_id,
    reuseKey: row.reuse_key,
    scope: row.scope,
    units: toNumber(row.units),
    dependsOn: parseJsonList(row.depends_on),
    permissions: parseJsonList(row.permissions),
    limits: parseJsonRecord(row.limits),
    maxStepAmount: toNumber(row.max_step_amount),
    prompt: row.prompt ?? null,
    promptHash: row.prompt_hash ?? null,
  }));

  const itemRows = await db.query<ItemRow>('SELECT * FROM quote_item WHERE quote_id = ? ORDER BY node_key ASC, output_index ASC', [quoteId]);
  const items: FrozenQuoteItem[] = itemRows.rows.map((row) => ({
    id: row.id,
    nodeKey: row.node_key,
    shotId: row.shot_id,
    skillId: row.skill_id,
    skillReleaseId: row.skill_release_id,
    skillVersion: row.skill_version,
    operation: row.operation,
    route: row.route,
    routeClassificationId: row.route_classification_id,
    zone: row.zone === 'internal' ? 'internal' : 'external',
    channelId: row.channel_id,
    region: row.region,
    modelId: row.model_id,
    modelVersion: row.model_version,
    outputSlot: row.output_slot,
    outputIndex: toNumberOrNull(row.output_index),
    variant: row.variant,
    rateUnit: row.rate_unit,
    quantity: toNumber(row.quantity),
    unitAmount: toNumber(row.unit_amount),
    minimumCharge: toNumber(row.minimum_charge),
    amount: toNumber(row.amount),
  }));

  const inputRows = await db.query<InputRow>(
    'SELECT * FROM quote_input WHERE quote_id = ? ORDER BY node_key ASC, slot ASC, from_key ASC',
    [quoteId],
  );
  const reuseRows = await db.query<{ node_key: string; slot: string; artifact_id: string; checksum: string; media_object_id: string | null; file_id: string | null }>(
    'SELECT node_key, slot, artifact_id, checksum, media_object_id, file_id FROM quote_reuse_input WHERE quote_id = ? ORDER BY node_key ASC, slot ASC',
    [quoteId],
  );
  const inputs: FrozenQuoteInputEdge[] = inputRows.rows.map((row) => ({
    nodeKey: row.node_key,
    slot: row.slot,
    source: row.source === 'asset' ? 'asset' : row.source === 'project' ? 'project' : 'skill',
    fromKey: row.from_key,
    outputIndex: toNumber(row.output_index),
    licenseState: row.license_state === 'asset' ? 'asset' : row.license_state === 'produced' ? 'produced' : 'project',
    assetRevisionId: row.asset_revision_id,
    contentHash: row.content_hash,
  }));
  const reuseInputs: FrozenQuoteReuseInput[] = reuseRows.rows.map((row) => ({
    nodeKey: row.node_key, slot: row.slot, artifactId: row.artifact_id, checksum: row.checksum,
    mediaObjectId: row.media_object_id, fileId: row.file_id,
  }));

  const totalAmount = toNumber(quote.total_amount);
  return {
    id: quote.id,
    projectId: quote.project_id,
    status: quote.status,
    currency: quote.currency,
    totalAmount,
    reserveCeiling: toNumber(quote.reserve_ceiling),
    reservedAmount: toNumber(quote.reserved_amount),
    digest: quote.digest,
    skillPlanDigest: quote.skill_plan_digest,
    skillCompileVersion: quote.skill_compile_version,
    rateVersion: quote.rate_version,
    policyVersion: toNumber(quote.policy_version),
    permissionVersion: toNumberOrNull(quote.permission_version),
    egressPolicy: quote.egress_policy,
    budgetLimitAtQuote: toNumberOrNull(quote.budget_limit_at_quote),
    committedAtQuote: toNumberOrNull(quote.committed_at_quote),
    availableAtQuote: toNumberOrNull(quote.budget_limit_at_quote) === null || toNumberOrNull(quote.committed_at_quote) === null
      ? null
      : toNumber(quote.budget_limit_at_quote) - toNumber(quote.committed_at_quote),
    actorUserId: quote.actor_user_id,
    quotedAt: iso(quote.quoted_at),
    expiresAt: iso(quote.expires_at) ?? '',
    needsReservation: totalAmount > 0,
    shotIds: [...new Set(nodes.map((node) => node.shotId).filter((id): id is string => typeof id === 'string'))].sort(),
    selection: await selectionFromNodes(db, quote.project_id, nodes),
    nodes,
    items,
    inputs,
    reuseInputs,
    budget: await getBudgetSummary(db, quote.project_id),
    selectionInputs: await readSelectionInputs(db, quoteId),
    supersededByQuoteId: quote.superseded_by_quote_id ?? null,
    supersededAt: iso(quote.superseded_at),
  };
}

/** Reads the frozen selection snapshot; null for a quote created before P2-06. */
async function readSelectionInputs(db: DbExecutor, quoteId: string): Promise<FrozenQuoteSelection | null> {
  const rows = await db.query<SelectionRow>('SELECT * FROM quote_selection WHERE quote_id = ?', [quoteId]);
  const row = rows.rows[0];
  if (row === undefined) return null;
  return {
    packageIds: parseJsonArray(row.package_ids),
    versions: parseJsonStringRecord(row.versions),
    shotIds: row.shot_ids === null ? null : parseJsonArray(row.shot_ids),
    scopeMode: row.scope_mode === 'shots' ? 'shots' : 'project',
    scopeShotIds: parseJsonArray(row.scope_shot_ids),
    scopeVersion: toNumber(row.scope_version),
    externalInputs: parseJsonStringRecord(row.external_inputs),
    shotOverrides: parseJsonShotOverrides(row.shot_overrides),
    scriptRevisionId: row.script_revision_id,
    reserveBufferBps: toNumber(row.reserve_buffer_bps),
    maxNodes: toNumber(row.max_nodes),
  };
}

/** Rebuilds the frozen selection from the release rows and the project's current pins. */
async function selectionFromNodes(db: DbExecutor, projectId: string, nodes: FrozenQuoteNode[]): Promise<FrozenQuote['selection']> {
  const byPackage = new Map<string, FrozenQuote['selection'][number]>();
  for (const node of nodes) {
    if (byPackage.has(node.skillPackageId)) continue;
    const release = await db.query<{ title: string; kind: string; scope: string }>(
      'SELECT title, kind, scope FROM skill_release WHERE id = ?', [node.skillReleaseId],
    );
    const pin = await db.query<{ release_id: string }>(
      'SELECT release_id FROM skill_pin WHERE project_id = ? AND package_id = ?', [projectId, node.skillPackageId],
    );
    const row = release.rows[0];
    byPackage.set(node.skillPackageId, {
      packageId: node.skillPackageId,
      releaseId: node.skillReleaseId,
      version: node.skillVersion,
      contentHash: node.contentHash,
      title: row?.title ?? node.skillId,
      kind: row?.kind ?? node.scope,
      scope: row?.scope ?? node.scope,
      pinned: pin.rows[0]?.release_id === node.skillReleaseId,
    });
  }
  return [...byPackage.values()].sort((a, b) => a.packageId.localeCompare(b.packageId));
}

/**
 * Builds and stores a frozen quote for one compiled skill selection.
 *
 * Everything that decides money or authority is resolved here on the server, in one transaction:
 * the graph, one allowed route per node, the published rate item, the quantities, the ceiling, the
 * project policy version, the actor's permission version and the budget snapshot. Nothing is
 * reserved; P2-05 confirms against exactly these rows.
 */
export async function freezeSkillQuote(db: Database, actor: Actor, input: FreezeQuoteInput): Promise<FrozenQuote> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const ttlMinutes = clampInteger(input.ttlMinutes, DEFAULT_QUOTE_TTL_MINUTES, 1, MAX_QUOTE_TTL_MINUTES);
  const bufferBps = clampInteger(input.bufferBps, 0, 0, MAX_RESERVE_BUFFER_BPS);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();
  const maxNodes = clampInteger(input.maxNodes, MAX_COMPILE_NODES, 1, MAX_COMPILE_NODES);

  const plan: CompiledPlan = await compileSkillPlan(db, actor, {
    projectId: input.projectId,
    packageIds: input.packageIds,
    ...(input.versions === undefined ? {} : { versions: input.versions }),
    ...(input.shotIds === undefined ? {} : { shotIds: input.shotIds }),
    ...(input.externalInputs === undefined ? {} : { externalInputs: input.externalInputs }),
    ...(input.shotOverrides === undefined ? {} : { shotOverrides: input.shotOverrides }),
    ...(input.scriptRevisionId === undefined ? {} : { scriptRevisionId: input.scriptRevisionId }),
    maxNodes,
  });
  if (!plan.confirmable) {
    throw new DomainError('REQUOTE_REQUIRED', 'the compiled plan cannot be quoted until its issues are resolved', {
      code: 'PLAN_NOT_CONFIRMABLE',
      planDigest: plan.digest,
      skillCompileVersion: plan.version,
      issues: plan.issues,
    });
  }

  const role = await getProjectRole(db, input.projectId, actor.userId);
  if (role === null) throw new DomainError('FORBIDDEN', 'not a member of this project', { projectId: input.projectId });

  const quoteId = randomUUID();
  return db.transaction(async (tx) => {
    const policy = await getProjectPolicy(tx, input.projectId);
    const permissionVersion = permissionVersionFor(policy.policyVersion, role);
    const { routes } = await listAllowedRoutes(tx, input.projectId);
    const budget = await getBudgetSummary(tx, input.projectId);

    const priced: PricedNode[] = [];
    for (const node of plan.nodes) {
      priced.push(await priceNode(tx, { projectId: input.projectId, node, routes }));
    }
    const currencies = new Set(priced.map((entry) => entry.currency));
    if (currencies.size > 1) {
      throw new DomainError('VALIDATION_FAILED', 'the selected routes price in more than one currency', {
        code: 'QUOTE_CURRENCY_CONFLICT',
        currencies: [...currencies].sort(),
      });
    }
    const currency = priced[0]?.currency ?? 'CNY';
    const totalAmount = priced.reduce((sum, entry) => sum + entry.amount, 0);
    const reserveCeiling = totalAmount + Math.ceil((totalAmount * bufferBps) / 10_000);
    if (reserveCeiling > budget.available) {
      throw new DomainError('BUDGET_EXCEEDED', 'the quote does not fit the remaining project budget', {
        code: 'BUDGET_EXCEEDED',
        totalAmount,
        reserveCeiling,
        budgetLimit: budget.budgetLimit,
        committed: budget.committed,
        available: budget.available,
        items: priced.map((entry) => ({
          nodeKey: entry.node.nodeKey, skillPackageId: entry.node.skillPackageId,
          operation: entry.operation, route: entry.route.routeId, amount: entry.amount,
        })),
      });
    }
    const rateVersion = [...new Set(priced.map((entry) => entry.rateVersion))].sort().join(',');

    const digest = sha256(canonicalJson({
      version: FROZEN_QUOTE_VERSION,
      projectId: input.projectId,
      actorUserId: actor.userId,
      projectPolicyVersion: policy.policyVersion,
      permissionVersion,
      egressPolicy: policy.egressPolicy,
      planDigest: plan.digest,
      skillCompileVersion: plan.version,
      shotIds: plan.shotIds,
      currency,
      rateVersion,
      expiresAt,
      budget: { budgetLimit: budget.budgetLimit, committed: budget.committed },
      items: priced.map((entry) => [
        entry.node.nodeKey, entry.node.ordinal, entry.operation, entry.route.routeId,
        entry.route.channelId, entry.route.region, entry.quantity, entry.unitAmount, entry.amount,
      ]),
      inputs: plan.edges.map((edge) => [edge.from, edge.to, edge.slot, edge.outputIndex, edge.source]),
      prompts: priced.map((entry) => [entry.node.nodeKey, entry.node.promptHash]),
    }));

    await tx.query(
      'INSERT INTO quote (id, project_id, total_amount, reserve_ceiling, digest, rate_version, policy_version, expires_at, ' +
        'skill_plan_digest, skill_compile_version, actor_user_id, permission_version, egress_policy, budget_limit_at_quote, ' +
        'committed_at_quote, quoted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        quoteId, input.projectId, totalAmount, reserveCeiling, digest, rateVersion, policy.policyVersion, expiresAt,
        plan.digest, plan.version, actor.userId, permissionVersion, policy.egressPolicy, budget.budgetLimit,
        budget.committed, now.toISOString(),
      ],
    );

    // The selection itself is frozen next to the graph: a re-check re-compiles exactly this
    // request (range, versions, external inputs, buffer, node limit), so a change in any of them is
    // detected by digest instead of being guessed from the stored nodes.
    await tx.query(
      'INSERT INTO quote_selection (quote_id, project_id, package_ids, versions, shot_ids, scope_mode, scope_shot_ids, ' +
        'scope_version, external_inputs, shot_overrides, script_revision_id, reserve_buffer_bps, max_nodes) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        quoteId,
        input.projectId,
        JSON.stringify([...input.packageIds].sort()),
        JSON.stringify(input.versions ?? {}),
        input.shotIds === undefined ? null : JSON.stringify([...new Set(input.shotIds)].sort()),
        'project',
        '[]',
        0,
        JSON.stringify(input.externalInputs ?? {}),
        JSON.stringify(plan.shotOverrides),
        input.scriptRevisionId ?? null,
        bufferBps,
        maxNodes,
      ],
    );

    const nodeByKey = new Map(plan.nodes.map((node) => [node.nodeKey, node]));
    const itemByNode = new Map<string, string>();
    for (const entry of priced) {
      const node = entry.node;
      const model = splitRouteId(entry.route.routeId, entry.operation);
      await tx.query(
        'INSERT INTO quote_node (quote_id, node_key, ordinal, project_id, skill_package_id, skill_id, skill_release_id, ' +
          'skill_version, content_hash, output_slot, output_index, shot_id, reuse_key, scope, units, depends_on, ' +
          'permissions, limits, max_step_amount, prompt, prompt_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          quoteId, node.nodeKey, node.ordinal, input.projectId, node.skillPackageId, node.skillId, node.releaseId,
          node.version, node.contentHash, node.outputSlot, node.outputIndex, node.shotId, node.reuseKey, node.scope,
          node.units, JSON.stringify(node.dependsOn), JSON.stringify(node.permissions), JSON.stringify(node.limits),
          entry.amount, node.prompt, node.promptHash,
        ],
      );
      const itemId = randomUUID();
      itemByNode.set(node.nodeKey, itemId);
      await tx.query(
        'INSERT INTO quote_item (id, quote_id, shot_id, skill_id, operation, route, zone, route_classification_id, ' +
          'quantity, unit_amount, amount, node_key, skill_release_id, skill_version, output_slot, output_index, variant, ' +
          'rate_unit, minimum_charge, channel_id, region, model_id, model_version) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          itemId, quoteId, node.shotId, node.skillId, entry.operation, entry.route.routeId, entry.route.zone,
          entry.route.id, entry.quantity, entry.unitAmount, entry.amount, node.nodeKey, node.releaseId, node.version,
          node.outputSlot, node.outputIndex, entry.variant, entry.unit, entry.minimumCharge, entry.route.channelId,
          entry.route.region, model.modelId, model.modelVersion,
        ],
      );
    }

    // Frozen input edges: a skill edge points at the producing node, an asset edge at the exact
    // approved revision (so a later revision cannot silently replace what was priced), and a
    // project edge at project content that is not a file.
    for (const edge of plan.edges) {
      if (edge.source === 'skill') {
        const provider = nodeByKey.get(edge.from);
        await tx.query(
          'INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [quoteId, edge.to, edge.slot, 'skill', edge.from, edge.outputIndex, 'produced', provider?.contentHash ?? null],
        );
        continue;
      }
      if (edge.source === 'project') {
        await tx.query(
          'INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [quoteId, edge.to, edge.slot, 'project', edge.from, edge.outputIndex, 'project', sha256('project:' + input.projectId + ':' + edge.slot)],
        );
        continue;
      }
      const asset = await resolveAssetRevision(tx, input.projectId, edge.from.slice(edge.from.lastIndexOf(':') + 1));
      if (asset === null) {
        throw new DomainError('VALIDATION_FAILED', 'the referenced asset revision is not in this project', {
          code: 'INPUT_MISSING',
          nodeKey: edge.to,
          slot: edge.slot,
          asset: edge.from,
        });
      }
      await tx.query(
        'INSERT INTO quote_input (quote_id, node_key, slot, source, from_key, output_index, license_state, asset_revision_id, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [quoteId, edge.to, edge.slot, 'asset', edge.from, edge.outputIndex, 'asset', asset.assetRevisionId, asset.contentHash],
      );
    }

    return readStoredQuote(tx, quoteId);
  });
}

/**
 * Re-compiles the frozen selection without storing anything and returns the resulting plan digest.
 * A digest that differs from the one frozen in the quote means the world the quote was priced
 * against moved: a shot, a binding, a script revision, a package release or an external input.
 * Returns null when the selection can no longer be compiled at all (e.g. a package was revoked,
 * which the caller reports separately), so a revocation is not misreported as a graph change.
 */
async function recompileSelectionDigest(db: DbExecutor, actor: Actor, quote: FrozenQuote): Promise<string | null> {
  const selection = quote.selectionInputs;
  if (selection === null) return null;
  try {
    const plan: CompiledPlan = await compileSkillPlan(db, actor, {
      projectId: quote.projectId,
      packageIds: selection.packageIds,
      versions: selection.versions,
      ...(selection.shotIds === null ? {} : { shotIds: selection.shotIds }),
      externalInputs: selection.externalInputs,
      ...(Object.keys(selection.shotOverrides).length === 0 ? {} : { shotOverrides: selection.shotOverrides }),
      ...(selection.scriptRevisionId === null ? {} : { scriptRevisionId: selection.scriptRevisionId }),
      maxNodes: selection.maxNodes,
    });
    return plan.digest;
  } catch {
    return null;
  }
}

/**
 * Re-quotes a frozen quote from its own selection snapshot (task P2-06).
 *
 * The new quote is built by exactly the same server-side pipeline as the original, from the frozen
 * range, versions, external inputs, buffer and node limit, so the client never has to reconstruct
 * the request. When the price or the graph moved, the old quote is marked as superseded in the same
 * transaction, so it can never be confirmed afterwards. A quote that is already confirmed cannot be
 * re-quoted: that work is reserved and must be settled, not re-priced.
 */
export async function requoteFrozenQuote(
  db: Database,
  actor: Actor,
  input: { projectId: string; quoteId: string; ttlMinutes?: number; now?: Date },
): Promise<FrozenQuote> {
  const previous = await readFrozenQuote(db, actor, input.quoteId);
  if (previous.projectId !== input.projectId) {
    throw new DomainError('NOT_FOUND', 'quote not found in this project', { quoteId: input.quoteId, projectId: input.projectId });
  }
  if (previous.status === 'confirmed') {
    throw new DomainError('CONFLICT', 'a confirmed quote is already reserved and cannot be re-quoted', {
      code: 'QUOTE_ALREADY_CONFIRMED', quoteId: previous.id, quoteStatus: previous.status,
    });
  }
  const selection = previous.selectionInputs;
  if (selection === null) {
    throw new DomainError('VALIDATION_FAILED', 'this quote has no frozen selection and cannot be re-quoted', {
      code: 'QUOTE_SELECTION_MISSING', quoteId: previous.id,
    });
  }
  const next = await freezeSkillQuote(db, actor, {
    projectId: input.projectId,
    packageIds: selection.packageIds,
    ...(Object.keys(selection.versions).length === 0 ? {} : { versions: selection.versions }),
    ...(selection.shotIds === null ? {} : { shotIds: selection.shotIds }),
    ...(Object.keys(selection.externalInputs).length === 0 ? {} : { externalInputs: selection.externalInputs }),
    ...(Object.keys(selection.shotOverrides).length === 0 ? {} : { shotOverrides: selection.shotOverrides }),
    ...(selection.scriptRevisionId === null ? {} : { scriptRevisionId: selection.scriptRevisionId }),
    bufferBps: selection.reserveBufferBps,
    maxNodes: selection.maxNodes,
    ...(input.ttlMinutes === undefined ? {} : { ttlMinutes: input.ttlMinutes }),
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  // Only a quote that is still open can be superseded; a concurrent confirmation has already used
  // it, so the link is left unset rather than overwriting the audit trail.
  await db.transaction(async (tx) => {
    await tx.query(
      "UPDATE quote SET superseded_by_quote_id = ?, superseded_at = ? WHERE id = ? AND status = 'open' AND superseded_by_quote_id IS NULL",
      [next.id, new Date().toISOString(), previous.id],
    );
  });
  return next;
}

/** Reads one frozen quote. Members with budget visibility may see it; others may not. */
export async function readFrozenQuote(db: DbExecutor, actor: Actor, quoteId: string): Promise<FrozenQuote> {
  const rows = await db.query<{ project_id: string }>('SELECT project_id FROM quote WHERE id = ?', [quoteId]);
  const project = rows.rows[0];
  if (project === undefined) throw new DomainError('NOT_FOUND', 'quote not found', { quoteId });
  await requireProjectPermission(db, actor, project.project_id, 'budget_view');
  return readStoredQuote(db, quoteId);
}

/**
 * Reads one stored frozen quote with no caller permission check. Internal server paths only (the
 * outbox dispatcher and the per-node pre-submit guard): the quote id comes from a frozen record
 * the server itself wrote, never from a client request.
 */
export async function readFrozenQuoteRecord(db: DbExecutor, quoteId: string): Promise<FrozenQuote> {
  if (typeof quoteId !== 'string' || quoteId.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
  }
  return readStoredQuote(db, quoteId);
}

/**
 * Re-checks everything a frozen quote was bound to (task P2-06). The caller decides what to do;
 * this only reports the differences so the client can show exactly what changed and re-plan.
 */
export async function checkFrozenQuoteFreshness(db: DbExecutor, actor: Actor, quoteId: string, now: Date = new Date()): Promise<FreshnessReport> {
  const quote = await readFrozenQuote(db, actor, quoteId);
  const differences: FreshnessDifference[] = [];
  const policy = await getProjectPolicy(db, quote.projectId);
  const role = await getProjectRole(db, quote.projectId, actor.userId);
  const permissionVersion = role === null ? null : permissionVersionFor(policy.policyVersion, role);

  if (quote.supersededByQuoteId !== null) {
    differences.push({
      code: 'QUOTE_SUPERSEDED', field: 'supersededByQuoteId', expected: null, actual: quote.supersededByQuoteId,
      message: '报价已被新的报价取代，需要按新报价确认',
    });
  }
  if (quote.status !== 'open') {
    differences.push({
      code: 'QUOTE_NOT_OPEN', field: 'status', expected: 'open', actual: quote.status,
      message: '报价已不在可确认状态',
    });
  }
  if (quote.expiresAt.length > 0 && Date.parse(quote.expiresAt) <= now.getTime()) {
    differences.push({
      code: 'QUOTE_EXPIRED', field: 'expiresAt', expected: '> ' + now.toISOString(), actual: quote.expiresAt,
      message: '报价期限已过，需要重新报价',
    });
  }
  if (quote.policyVersion !== policy.policyVersion) {
    differences.push({
      code: 'POLICY_CHANGED', field: 'policyVersion', expected: quote.policyVersion, actual: policy.policyVersion,
      message: '项目策略版本已变化',
    });
  }
  if (quote.egressPolicy !== policy.egressPolicy) {
    differences.push({
      code: 'EGRESS_POLICY_CHANGED', field: 'egressPolicy', expected: quote.egressPolicy, actual: policy.egressPolicy,
      message: '外发策略已变化',
    });
  }
  if (quote.permissionVersion !== permissionVersion) {
    differences.push({
      code: 'PERMISSION_CHANGED', field: 'permissionVersion', expected: quote.permissionVersion, actual: permissionVersion,
      message: '当前账号对本项目的权限已变化',
    });
  }
  if (quote.budget.available < quote.reserveCeiling) {
    differences.push({
      code: 'BUDGET_CHANGED', field: 'available', expected: quote.reserveCeiling, actual: quote.budget.available,
      message: '可用预算已低于报价预留',
    });
  }

  const { routes } = await listAllowedRoutes(db, quote.projectId);
  const allowed = new Set(routes.map((route) => route.id));

  // Rate cards are frozen per channel: a newly published rate table version changes the bound
  // version even though the price list is immutable history.
  const channelIds = [...new Set(quote.items.map((item) => item.channelId).filter((id): id is string => typeof id === 'string'))].sort();
  const currentRateVersions: string[] = [];
  for (const channelId of channelIds) {
    const row = await db.query<{ rate_table_version: string | null }>('SELECT rate_table_version FROM provider_channel WHERE id = ?', [channelId]);
    const current = row.rows[0]?.rate_table_version ?? null;
    if (current === null) {
      differences.push({
        code: 'RATE_CHANGED', field: 'rateTableVersion', expected: quote.rateVersion, actual: null,
        message: '该通道还没有发布费率',
      });
    }
    currentRateVersions.push(current ?? '');
  }
  const combined = currentRateVersions.filter((v) => v.length > 0).length === channelIds.length
    ? [...new Set(currentRateVersions)].sort().join(',')
    : null;
  if (combined !== null && combined !== quote.rateVersion) {
    differences.push({
      code: 'RATE_CHANGED', field: 'rateVersion', expected: quote.rateVersion, actual: combined,
      message: '通道费率版本已更新，需要重新报价',
    });
  }
  for (const item of quote.items) {
    if (item.routeClassificationId === null || !allowed.has(item.routeClassificationId)) {
      differences.push({
        code: 'ROUTE_CHANGED', field: 'route', expected: item.route, actual: null,
        message: '该节点使用的路由已不可用', ...(item.nodeKey === null ? {} : { nodeKey: item.nodeKey }),
      });
      continue;
    }
    // The classification row still exists, but the model behind the route may have moved: the
    // capability can be paused, retired or in trial for other projects only, and the channel's
    // rate table id may no longer match what was priced. Re-resolve the concrete route.
    if (item.channelId !== null && item.modelId !== null && item.modelVersion !== null) {
      try {
        await resolveRouteCapability(db, {
          channelId: item.channelId,
          modelId: item.modelId,
          modelVersion: item.modelVersion,
          operation: item.operation,
          region: item.region ?? '',
          projectId: quote.projectId,
        });
      } catch (error) {
        const code = error instanceof DomainError && typeof error.details === 'object' && error.details !== null && 'code' in error.details
          ? String((error.details as { code: unknown }).code)
          : 'ROUTE_NOT_ENABLED';
        differences.push({
          code: 'MODEL_CHANGED', field: 'capability', expected: item.route, actual: code,
          message: '该节点使用的模型能力已不可用或不再对本项目开放',
          ...(item.nodeKey === null ? {} : { nodeKey: item.nodeKey }),
        });
      }
    }
  }

  // Asset edges point at an exact approved revision; if that revision is gone or its content
  // changed (label, description, attributes) the priced input no longer holds.
  for (const edge of quote.inputs) {
    if (edge.source !== 'asset' || edge.assetRevisionId === null) continue;
    const revision = await db.query<AssetRevisionRow & { attributes?: unknown }>(
      'SELECT id, asset_id, revision_no, label, description FROM asset_revision WHERE id = ? AND project_id = ?',
      [edge.assetRevisionId, quote.projectId],
    );
    const row = revision.rows[0];
    if (row === undefined) {
      differences.push({
        code: 'ASSET_CHANGED', field: 'assetRevisionId', expected: edge.assetRevisionId, actual: null,
        message: '引用的素材修订已不存在', nodeKey: edge.nodeKey, slot: edge.slot,
      });
      continue;
    }
    const nowHash = assetRevisionHash(row).contentHash;
    if (edge.contentHash !== null && edge.contentHash !== nowHash) {
      differences.push({
        code: 'ASSET_CHANGED', field: 'contentHash', expected: edge.contentHash, actual: nowHash,
        message: '引用的素材修订内容已变化', nodeKey: edge.nodeKey, slot: edge.slot,
      });
    }
  }

  // Shots that were priced: a shot that was removed, or a binding that was swapped to another
  // asset revision, invalidates the frozen graph.
  for (const shotId of quote.shotIds) {
    const shot = await db.query<{ id: string }>('SELECT id FROM shot WHERE id = ? AND project_id = ?', [shotId, quote.projectId]);
    if (shot.rows.length === 0) {
      differences.push({
        code: 'SHOT_CHANGED', field: 'shotId', expected: shotId, actual: null,
        message: '报价中的镜头已不存在',
      });
    }
  }
  if (quote.selectionInputs !== null) {
    const upstream = await recompileSelectionDigest(db, actor, quote);
    if (upstream !== null && quote.skillPlanDigest !== null && upstream !== quote.skillPlanDigest) {
      differences.push({
        code: 'PLAN_CHANGED', field: 'skillPlanDigest', expected: quote.skillPlanDigest, actual: upstream,
        message: '选中范围、镜头绑定、素材或脚本修订已变化，图与报价不一致',
      });
    }
  }

  const packages = [...new Set(quote.nodes.map((node) => node.skillPackageId))].sort();
  for (const packageId of packages) {
    let effectiveId: string | null = null;
    try {
      const release = await resolveEffectiveSkill(db, { projectId: quote.projectId, packageId });
      effectiveId = release.id;
    } catch (error) {
      const code = error instanceof DomainError && typeof error.details === 'object' && error.details !== null && 'code' in error.details
        ? String((error.details as { code: unknown }).code)
        : 'SKILL_UNAVAILABLE';
      differences.push({
        code: code === 'SKILL_NOT_GRANTED' ? 'SKILL_REVOKED' : 'SKILL_CHANGED',
        field: 'packageId', expected: packageId, actual: null,
        message: '组合中的 Skill 已撤权或不可用',
      });
      continue;
    }
    const quoted = quote.nodes.filter((node) => node.skillPackageId === packageId).map((node) => node.skillReleaseId);
    if (quoted.some((releaseId) => releaseId !== effectiveId)) {
      differences.push({
        code: 'SKILL_VERSION_CHANGED', field: 'releaseId', expected: [...new Set(quoted)].sort().join(','), actual: effectiveId,
        message: '组合中的 Skill 版本已切换',
      });
    }
  }

  return {
    quoteId: quote.id,
    projectId: quote.projectId,
    fresh: differences.length === 0,
    checkedAt: now.toISOString(),
    differences,
  };
}
