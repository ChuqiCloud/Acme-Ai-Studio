import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { requireProjectPermission, roleAllows, type ProjectRole } from './projects.js';
import { listProjectSkills } from './skills.js';
import { listSkillPresets } from './skill-presets.js';
import { checkFrozenQuoteFreshness, readFrozenQuoteRecord, type FreshnessDifference } from './frozen-quote.js';
import { getSettingCard, type ContinuitySettingCard } from './continuity.js';
import { listAllowedRoutes } from './egress.js';
import { getProjectReviewState } from './review.js';
import type { BudgetSummary } from './budget.js';

/**
 * P4-06 cross-client sync overview: one read-only aggregate that the PC workspace and the phone
 * both render so they agree on the project's combination (effective skills and presets), the
 * approval scope of the caller's latest frozen quote (with its live freshness), the setting
 * cards (produced character sheets / scene references), the allowed egress routes and the shots
 * that still need repair. Every field is derived from frozen server records; the caller only
 * names the project.
 *
 * Nothing here mutates state or confirms a quote: the overview reports whether the latest quote
 * can be confirmed right now and which located differences block it, and the confirm endpoint
 * re-checks the same terms inside its reservation transaction.
 */

export const SYNC_OVERVIEW_VERSION = '2026-12-31.p4-06';

export interface SyncProjectSummary {
  id: string;
  name: string;
  template: string;
  aspect: string;
  status: string;
  budgetLimit: number;
  egressPolicy: string;
  policyVersion: number;
  role: ProjectRole;
}

export interface SyncCombinationSkill {
  packageId: string;
  title: string;
  description: string;
  kind: string;
  scope: string;
  origin: string;
  releaseId: string;
  version: string;
  status: string;
  pinned: boolean;
  permissions: string[];
  versions: Array<{ id: string; version: string; status: string; pinned: boolean; granted: boolean; disabledReason: string | null }>;
}

export interface SyncCombination {
  skills: SyncCombinationSkill[];
  pins: Array<{ projectId: string; packageId: string; releaseId: string; note: string; createdAt: string }>;
  presets: Array<{ id: string; name: string; basePreset: string | null; version: number; packageIds: string[]; stopPoint: string | null; createdAt: string }>;
  builtinPresets: Array<{ name: string; title: string; packageIds: string[] }>;
}

export interface SyncApprovalScope {
  quoteId: string;
  status: string;
  currency: string;
  totalAmount: number;
  reserveCeiling: number;
  digest: string;
  skillPlanDigest: string | null;
  scopeMode: 'project' | 'shots';
  scopeShotIds: string[];
  shotIds: string[];
  shots: Array<{ shotId: string; shotNo: number; title: string }>;
  nodeCount: number;
  selection: Array<{ packageId: string; releaseId: string; version: string; contentHash: string; title: string; kind: string; scope: string; pinned: boolean }>;
  expiresAt: string;
  quotedAt: string | null;
  actorUserId: string | null;
  supersededByQuoteId: string | null;
  fresh: boolean;
  checkedAt: string;
  differences: FreshnessDifference[];
  canConfirm: boolean;
  canRequote: boolean;
  blockingReasons: string[];
  batchId: string | null;
  budget: BudgetSummary;
}

export interface SyncSettingPreview {
  artifactId: string;
  fileId: string;
  contentType: string;
  outputSlot: string;
  unitIndex: number;
  checksum: string;
}

export interface SyncSettingCard extends ContinuitySettingCard {
  /** Best image artifact to show inline (adopted first, characterSheet before sceneRefs). */
  preview: SyncSettingPreview | null;
}

export interface SyncEgress {
  egressPolicy: string;
  policyVersion: number;
  updatedAt: string;
  routes: Array<{
    id: string; routeId: string; channelId: string; channelName: string; protocol: string;
    channelStatus: string; region: string; zone: string; classifiedAt: string;
  }>;
}

export interface SyncRepairPlanSummary {
  planId: string;
  sourceKind: 'asset_revision' | 'artifact';
  sourceId: string;
  reason: string;
  totalAmount: number;
  currency: string;
  repairQuoteId: string | null;
  quoteStatus: string | null;
  batchId: string | null;
  redoNodeKeys: string[];
  createdAt: string;
}

export type SyncRepairReason = 'rejected' | 'needs_recheck' | 'blocking_annotation' | 'repair_plan';

export interface SyncRepairShot {
  shotId: string;
  shotNo: number;
  title: string;
  reasons: SyncRepairReason[];
  latestDecision: 'approved' | 'rejected' | null;
  latestDecisionAt: string | null;
  adoptedCandidateId: string | null;
  adoptedCandidateVersion: number | null;
  blockingAnnotationCount: number;
  needsRecheck: boolean;
  repairPlans: SyncRepairPlanSummary[];
}

export interface SyncOverview {
  version: string;
  generatedAt: string;
  project: SyncProjectSummary;
  combination: SyncCombination;
  approvalScope: SyncApprovalScope | null;
  settingCards: SyncSettingCard[];
  egress: SyncEgress;
  repairShots: SyncRepairShot[];
  counts: { skills: number; settingCards: number; routes: number; repairShots: number };
}

function toNumber(value: number | string): number {
  return typeof value === 'number' ? value : Number(value);
}

interface ProjectRow {
  id: string; name: string; template: string; aspect: string; status: string;
  budget_limit: number | string; egress_policy: string; policy_version: number | string;
}

async function buildCombination(db: DbExecutor, actor: Actor, projectId: string): Promise<SyncCombination> {
  const listed = await listProjectSkills(db, actor, projectId);
  const presets = await listSkillPresets(db, actor, projectId);
  return {
    skills: listed.skills.map((skill) => ({
      packageId: skill.packageId,
      title: skill.title,
      description: skill.description,
      kind: skill.kind,
      scope: skill.scope,
      origin: skill.origin,
      releaseId: skill.effective.id,
      version: skill.effective.version,
      status: skill.effective.status,
      pinned: skill.pinnedReleaseId === skill.effective.id,
      permissions: skill.permissions,
      versions: skill.versions.map((v) => ({
        id: v.id, version: v.version, status: v.status, pinned: v.pinned, granted: v.granted, disabledReason: v.disabledReason,
      })),
    })),
    pins: listed.pins.map((pin) => ({
      projectId: pin.projectId, packageId: pin.packageId, releaseId: pin.releaseId, note: pin.note, createdAt: pin.createdAt,
    })),
    presets: presets.presets.map((preset) => ({
      id: preset.id, name: preset.name, basePreset: preset.basePreset, version: preset.version,
      packageIds: preset.packageIds, stopPoint: preset.stopPoint, createdAt: preset.createdAt,
    })),
    builtinPresets: presets.builtin.map((preset) => ({ name: preset.name, title: preset.title, packageIds: preset.packageIds })),
  };
}

async function buildApprovalScope(
  db: DbExecutor,
  actor: Actor,
  role: ProjectRole,
  projectId: string,
  quoteId: string,
  now: Date,
): Promise<SyncApprovalScope> {
  const quote = await readFrozenQuoteRecord(db, quoteId);
  const report = await checkFrozenQuoteFreshness(db, actor, quoteId, now);
  const shots: Array<{ shotId: string; shotNo: number; title: string }> = [];
  if (quote.shotIds.length > 0) {
    const rows = await db.query<{ id: string; shot_no: number | string; title: string }>(
      'SELECT id, shot_no, title FROM shot WHERE project_id = ? AND id IN (' + quote.shotIds.map(() => '?').join(', ') + ') ORDER BY shot_no ASC, id ASC',
      [projectId, ...quote.shotIds],
    );
    for (const row of rows.rows) shots.push({ shotId: row.id, shotNo: toNumber(row.shot_no), title: row.title });
  }
  const batchRow = (await db.query<{ id: string }>(
    'SELECT id FROM batch WHERE project_id = ? AND quote_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
    [projectId, quoteId],
  )).rows[0];
  const selection = quote.selectionInputs;

  // Mirror the exact refusals confirmFrozenQuoteBatch applies, so the phone and the PC can show
  // why the button is disabled before the user taps it (the server still re-checks on submit).
  const blockingReasons: string[] = [];
  if (!roleAllows(role, 'budget_confirm')) blockingReasons.push('ROLE_CANNOT_CONFIRM');
  if (quote.actorUserId !== null && quote.actorUserId !== actor.userId) blockingReasons.push('ACTOR_MISMATCH');
  if (quote.status === 'confirmed') blockingReasons.push('QUOTE_ALREADY_CONFIRMED');
  else if (quote.status !== 'open') blockingReasons.push('QUOTE_NOT_OPEN');
  if (!report.fresh) blockingReasons.push('QUOTE_STALE');
  if (quote.nodes.length === 0) blockingReasons.push('QUOTE_EMPTY');
  if (quote.totalAmount <= 0 || quote.reserveCeiling <= 0) blockingReasons.push('QUOTE_ZERO_COST');

  return {
    quoteId: quote.id,
    status: quote.status,
    currency: quote.currency,
    totalAmount: quote.totalAmount,
    reserveCeiling: quote.reserveCeiling,
    digest: quote.digest,
    skillPlanDigest: quote.skillPlanDigest,
    scopeMode: selection?.scopeMode ?? 'project',
    scopeShotIds: selection?.scopeShotIds ?? [],
    shotIds: quote.shotIds,
    shots,
    nodeCount: quote.nodes.length,
    selection: quote.selection.map((entry) => ({
      packageId: entry.packageId, releaseId: entry.releaseId, version: entry.version, contentHash: entry.contentHash,
      title: entry.title, kind: entry.kind, scope: entry.scope, pinned: entry.pinned,
    })),
    expiresAt: quote.expiresAt,
    quotedAt: quote.quotedAt,
    actorUserId: quote.actorUserId,
    supersededByQuoteId: quote.supersededByQuoteId,
    fresh: report.fresh,
    checkedAt: report.checkedAt,
    differences: report.differences,
    canConfirm: blockingReasons.length === 0,
    canRequote: roleAllows(role, 'content_write') && quote.status !== 'confirmed' && selection !== null,
    blockingReasons,
    batchId: batchRow?.id ?? null,
    budget: quote.budget,
  };
}

function pickPreview(artifacts: ContinuitySettingCard['producedArtifacts']): SyncSettingPreview | null {
  const images = artifacts.filter((art) => art.fileId !== null && art.contentType.startsWith('image/'));
  if (images.length === 0) return null;
  // Adopted sheets win, then character sheets over scene references; ties keep creation order
  // (the first unit is the front view of a multi-view sheet).
  const ranked = images
    .map((art, index) => ({ art, index, score: (art.adoptedRevisionId !== null ? 4 : 0) + (art.outputSlot === 'characterSheet' ? 2 : 1) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const best = ranked[0];
  if (best === undefined) return null;
  const fileId = best.art.fileId;
  if (fileId === null) return null;
  return {
    artifactId: best.art.artifactId,
    fileId,
    contentType: best.art.contentType,
    outputSlot: best.art.outputSlot,
    unitIndex: best.art.unitIndex,
    checksum: best.art.checksum,
  };
}

async function buildSettingCards(db: DbExecutor, actor: Actor, projectId: string): Promise<SyncSettingCard[]> {
  const assets = await db.query<{ id: string }>(
    'SELECT id FROM asset WHERE project_id = ? ORDER BY created_at ASC, id ASC LIMIT 100',
    [projectId],
  );
  const cards: SyncSettingCard[] = [];
  for (const asset of assets.rows) {
    const card = await getSettingCard(db, actor, projectId, asset.id);
    cards.push({ ...card, preview: pickPreview(card.producedArtifacts) });
  }
  return cards;
}

interface RepairPlanRow {
  id: string; source_kind: string; source_id: string; asset_id: string | null; reason: string;
  total_amount: number | string; currency: string; created_at: string | Date;
  repair_quote_id: string | null; quote_status: string | null; batch_id: string | null;
}

interface RepairPlanShot {
  plan: SyncRepairPlanSummary;
  shotIds: string[];
}

async function loadOpenRepairPlans(db: DbExecutor, projectId: string): Promise<RepairPlanShot[]> {
  // A repair plan is still pending while its frozen repair quote is open, or confirmed without a
  // dispatched batch yet. Once a batch exists the rework is in flight and leaves the list.
  const rows = await db.query<RepairPlanRow>(
    'SELECT p.id AS id, p.source_kind AS source_kind, p.source_id AS source_id, p.asset_id AS asset_id, p.reason AS reason, ' +
      'p.total_amount AS total_amount, p.currency AS currency, p.created_at AS created_at, p.repair_quote_id AS repair_quote_id, ' +
      'q.status AS quote_status, ' +
      '(SELECT b.id FROM batch b WHERE b.quote_id = p.repair_quote_id AND b.project_id = p.project_id ORDER BY b.created_at DESC, b.id DESC LIMIT 1) AS batch_id ' +
      'FROM repair_plan p LEFT JOIN quote q ON q.id = p.repair_quote_id ' +
      'WHERE p.project_id = ? ORDER BY p.created_at DESC, p.id DESC LIMIT 100',
    [projectId],
  );
  const out: RepairPlanShot[] = [];
  for (const row of rows.rows) {
    if (row.repair_quote_id !== null) {
      if (row.quote_status === 'confirmed' && row.batch_id !== null) continue;
      if (row.quote_status !== null && row.quote_status !== 'open' && row.quote_status !== 'confirmed') continue;
    }
    const nodes = await db.query<{ node_key: string; shot_id: string | null }>(
      "SELECT node_key, shot_id FROM repair_node WHERE plan_id = ? AND action = 'redo' ORDER BY ordinal ASC",
      [row.id],
    );
    const shotIds = new Set<string>();
    for (const node of nodes.rows) if (node.shot_id !== null) shotIds.add(node.shot_id);
    if (shotIds.size === 0 && row.asset_id !== null) {
      // A plan that only redoes shared setup (character sheet / scene reference) still belongs to
      // the shots bound to that asset, so the client can show which shots are waiting on it.
      const bound = await db.query<{ shot_id: string }>(
        'SELECT DISTINCT sb.shot_id AS shot_id FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id ' +
          'WHERE sb.project_id = ? AND r.asset_id = ?',
        [projectId, row.asset_id],
      );
      for (const shot of bound.rows) shotIds.add(shot.shot_id);
    }
    out.push({
      plan: {
        planId: row.id,
        sourceKind: row.source_kind === 'artifact' ? 'artifact' : 'asset_revision',
        sourceId: row.source_id,
        reason: row.reason,
        totalAmount: toNumber(row.total_amount),
        currency: row.currency,
        repairQuoteId: row.repair_quote_id,
        quoteStatus: row.quote_status,
        batchId: row.batch_id,
        redoNodeKeys: nodes.rows.map((node) => node.node_key),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      },
      shotIds: [...shotIds],
    });
  }
  return out;
}

async function buildRepairShots(db: DbExecutor, actor: Actor, projectId: string): Promise<SyncRepairShot[]> {
  const review = await getProjectReviewState(db, actor, projectId);
  const plans = await loadOpenRepairPlans(db, projectId);
  const plansByShot = new Map<string, SyncRepairPlanSummary[]>();
  for (const entry of plans) {
    for (const shotId of entry.shotIds) {
      const list = plansByShot.get(shotId) ?? [];
      list.push(entry.plan);
      plansByShot.set(shotId, list);
    }
  }
  const knownShotIds = new Set(review.shots.map((shot) => shot.shotId));
  const shots: SyncRepairShot[] = [];
  for (const shot of review.shots) {
    const reasons: SyncRepairReason[] = [];
    const latest = shot.latestDecision;
    if (latest !== null && latest.decision === 'rejected') reasons.push('rejected');
    if (shot.needsRecheck) reasons.push('needs_recheck');
    if (shot.blockingAnnotationCount > 0) reasons.push('blocking_annotation');
    const shotPlans = plansByShot.get(shot.shotId) ?? [];
    if (shotPlans.length > 0) reasons.push('repair_plan');
    if (reasons.length === 0) continue;
    shots.push({
      shotId: shot.shotId,
      shotNo: shot.shotNo,
      title: shot.title,
      reasons,
      latestDecision: latest === null ? null : (latest.decision === 'approved' ? 'approved' : 'rejected'),
      latestDecisionAt: latest?.createdAt ?? null,
      adoptedCandidateId: shot.adoptedCandidateId,
      adoptedCandidateVersion: shot.adoptedCandidateVersion,
      blockingAnnotationCount: shot.blockingAnnotationCount,
      needsRecheck: shot.needsRecheck,
      repairPlans: shotPlans,
    });
  }
  // A repair plan may name a shot the review state did not list (removed later); keep it visible
  // rather than silently dropping pending rework.
  for (const [shotId, shotPlans] of plansByShot) {
    if (knownShotIds.has(shotId)) continue;
    const row = (await db.query<{ id: string; shot_no: number | string; title: string }>(
      'SELECT id, shot_no, title FROM shot WHERE id = ? AND project_id = ?', [shotId, projectId],
    )).rows[0];
    if (row === undefined) continue;
    shots.push({
      shotId: row.id, shotNo: toNumber(row.shot_no), title: row.title, reasons: ['repair_plan'],
      latestDecision: null, latestDecisionAt: null, adoptedCandidateId: null, adoptedCandidateVersion: null,
      blockingAnnotationCount: 0, needsRecheck: false, repairPlans: shotPlans,
    });
  }
  shots.sort((a, b) => a.shotNo - b.shotNo || a.shotId.localeCompare(b.shotId));
  return shots;
}

/** Reads the cross-client sync overview for one project. Requires only project read permission. */
export async function getSyncOverview(db: Database, actor: Actor, projectId: string, now: Date = new Date()): Promise<SyncOverview> {
  const role = await requireProjectPermission(db, actor, projectId, 'read');
  const effectiveRole: ProjectRole = role ?? 'reviewer';
  const projectRow = (await db.query<ProjectRow>(
    'SELECT id, name, template, aspect, status, budget_limit, egress_policy, policy_version FROM project WHERE id = ?',
    [projectId],
  )).rows[0];
  if (projectRow === undefined) {
    // requireProjectPermission already proved existence; keep the type total for safety.
    throw new Error('project vanished while building the sync overview');
  }

  const combination = await buildCombination(db, actor, projectId);

  let approvalScope: SyncApprovalScope | null = null;
  if (roleAllows(effectiveRole, 'budget_view')) {
    // The caller's own latest quote (or a legacy quote frozen without an actor). Quotes frozen by
    // another account can only be confirmed by that account (ACTOR_MISMATCH), so they are not the
    // caller's approval scope. A superseded quote yields to its replacement.
    const latest = (await db.query<{ id: string }>(
      'SELECT id FROM quote WHERE project_id = ? AND (actor_user_id = ? OR actor_user_id IS NULL) ' +
        'ORDER BY CASE WHEN superseded_by_quote_id IS NULL THEN 0 ELSE 1 END ASC, created_at DESC, id DESC LIMIT 1',
      [projectId, actor.userId],
    )).rows[0];
    if (latest !== undefined) approvalScope = await buildApprovalScope(db, actor, effectiveRole, projectId, latest.id, now);
  }

  const settingCards = await buildSettingCards(db, actor, projectId);
  const allowed = await listAllowedRoutes(db, projectId);
  const egress: SyncEgress = {
    egressPolicy: allowed.policy.egressPolicy,
    policyVersion: allowed.policy.policyVersion,
    updatedAt: allowed.policy.updatedAt,
    routes: allowed.routes.map((route) => ({
      id: route.id, routeId: route.routeId, channelId: route.channelId, channelName: route.channelName,
      protocol: route.protocol, channelStatus: route.channelStatus, region: route.region, zone: route.zone,
      classifiedAt: route.createdAt,
    })),
  };
  const repairShots = await buildRepairShots(db, actor, projectId);

  return {
    version: SYNC_OVERVIEW_VERSION,
    generatedAt: now.toISOString(),
    project: {
      id: projectRow.id,
      name: projectRow.name,
      template: projectRow.template,
      aspect: projectRow.aspect,
      status: projectRow.status,
      budgetLimit: toNumber(projectRow.budget_limit),
      egressPolicy: projectRow.egress_policy,
      policyVersion: toNumber(projectRow.policy_version),
      role: effectiveRole,
    },
    combination,
    approvalScope,
    settingCards,
    egress,
    repairShots,
    counts: {
      skills: combination.skills.length,
      settingCards: settingCards.length,
      routes: egress.routes.length,
      repairShots: repairShots.length,
    },
  };
}
