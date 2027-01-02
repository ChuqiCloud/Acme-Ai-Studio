import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, requireProjectExists } from './projects.js';
import type { Actor } from './identity.js';

/**
 * P3-03 asset governance: licence (usage scope + status) and final look revision.
 *
 * Asset revisions are immutable, and the licence/finalization decisions on them are append-only
 * ledgers too: change a licence by appending a new row with the next sequence, promote a revision
 * as final by appending a finalization generation. The effective licence of a revision is its
 * latest row, and a revision with no rows is treated as external_allowed/active so existing
 * projects keep working unchanged.
 */

export const LICENSE_SCOPES = ['internal_only', 'external_allowed'] as const;
export type LicenseScope = (typeof LICENSE_SCOPES)[number];
export const LICENSE_STATUSES = ['active', 'revoked'] as const;
export type LicenseStatus = (typeof LICENSE_STATUSES)[number];

export interface EffectiveLicense {
  scope: LicenseScope;
  status: LicenseStatus;
  implicit: boolean;
  sequence: number;
  reason: string;
  actorUserId: string | null;
  createdAt: string | null;
}

export interface LicenseChangeRecord extends EffectiveLicense {
  id: string;
  assetId: string;
  assetRevisionId: string;
}

export interface FinalizationRecord {
  id: string;
  assetId: string;
  assetRevisionId: string;
  generation: number;
  note: string;
  actorUserId: string | null;
  createdAt: string;
}

export const DEFAULT_LICENSE: EffectiveLicense = {
  scope: 'external_allowed', status: 'active', implicit: true, sequence: 0, reason: '', actorUserId: null, createdAt: null,
};

interface LicenseRow {
  id: string; project_id: string; asset_id: string; asset_revision_id: string; sequence: number | string;
  scope: string; status: string; reason: string; actor_user_id: string | null; created_at: string | Date;
}
interface FinalRow {
  id: string; project_id: string; asset_id: string; asset_revision_id: string; generation: number | string;
  note: string; actor_user_id: string | null; created_at: string | Date;
}
interface RevisionRow { id: string; asset_id: string; project_id: string; }

function iso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}
function toNumber(value: number | string): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}
function mapLicense(row: LicenseRow): LicenseChangeRecord {
  return {
    id: row.id, assetId: row.asset_id, assetRevisionId: row.asset_revision_id,
    scope: row.scope as LicenseScope, status: row.status as LicenseStatus, implicit: false,
    sequence: toNumber(row.sequence), reason: row.reason, actorUserId: row.actor_user_id, createdAt: iso(row.created_at),
  };
}
function mapFinal(row: FinalRow): FinalizationRecord {
  return {
    id: row.id, assetId: row.asset_id, assetRevisionId: row.asset_revision_id,
    generation: toNumber(row.generation), note: row.note, actorUserId: row.actor_user_id, createdAt: iso(row.created_at),
  };
}

function parseScope(value: unknown): LicenseScope {
  if (typeof value === 'string' && (LICENSE_SCOPES as readonly string[]).includes(value)) return value as LicenseScope;
  throw new DomainError('VALIDATION_FAILED', 'scope must be internal_only or external_allowed', { field: 'scope' });
}
function parseStatus(value: unknown): LicenseStatus {
  if (value === undefined) return 'active';
  if (typeof value === 'string' && (LICENSE_STATUSES as readonly string[]).includes(value)) return value as LicenseStatus;
  throw new DomainError('VALIDATION_FAILED', 'status must be active or revoked', { field: 'status' });
}

/** Reads the latest licence row of one revision, or the implicit default when none exists. */
export async function getEffectiveLicense(db: DbExecutor, projectId: string, revisionId: string): Promise<EffectiveLicense> {
  const rows = await db.query<LicenseRow>(
    'SELECT * FROM asset_revision_license WHERE project_id = ? AND asset_revision_id = ? ORDER BY sequence DESC LIMIT 1',
    [projectId, revisionId],
  );
  const row = rows.rows[0];
  if (row === undefined) return { ...DEFAULT_LICENSE };
  const mapped = mapLicense(row);
  return { scope: mapped.scope, status: mapped.status, implicit: false, sequence: mapped.sequence, reason: mapped.reason, actorUserId: mapped.actorUserId, createdAt: mapped.createdAt };
}

/** Appends a new licence decision for one immutable revision. */
export async function setRevisionLicense(
  db: Database,
  actor: Actor,
  input: { projectId: string; assetId: string; revisionId: string; scope: string; status?: string; reason?: string; now?: Date },
): Promise<LicenseChangeRecord> {
  const scope = parseScope(input.scope);
  const status = parseStatus(input.status);
  if (input.reason !== undefined && typeof input.reason !== 'string') throw new DomainError('VALIDATION_FAILED', 'reason must be a string');
  const reason = (input.reason ?? '').slice(0, 500);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireProjectExists(tx, input.projectId);
    const rev = await tx.query<RevisionRow>(
      'SELECT r.id, r.asset_id, r.project_id FROM asset_revision r JOIN asset a ON a.id = r.asset_id WHERE r.id = ? AND r.asset_id = ? AND a.project_id = ?',
      [input.revisionId, input.assetId, input.projectId],
    );
    if (!rev.rows[0]) throw new DomainError('NOT_FOUND', 'asset revision not found', { assetId: input.assetId, revisionId: input.revisionId });
    const max = await tx.query<{ n: number | string }>(
      'SELECT COALESCE(MAX(sequence), 0) AS n FROM asset_revision_license WHERE asset_revision_id = ?', [input.revisionId],
    );
    const sequence = toNumber(max.rows[0]?.n ?? 0) + 1;
    const id = randomUUID();
    await tx.query(
      'INSERT INTO asset_revision_license (id, project_id, asset_id, asset_revision_id, sequence, scope, status, reason, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, input.assetId, input.revisionId, sequence, scope, status, reason, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.license_changed', actorUserId: actor.userId,
      payload: { assetId: input.assetId, revisionId: input.revisionId, sequence, scope, status, reason }, now: new Date(nowIso),
    });
    const row = (await tx.query<LicenseRow>('SELECT * FROM asset_revision_license WHERE id = ?', [id])).rows[0];
    return mapLicense(row as LicenseRow);
  });
}

/** Appends a finalization generation: the asset's final look revision becomes this revision. */
export async function finalizeAssetRevision(
  db: Database,
  actor: Actor,
  input: { projectId: string; assetId: string; revisionId: string; note?: string; now?: Date },
): Promise<FinalizationRecord> {
  if (input.note !== undefined && typeof input.note !== 'string') throw new DomainError('VALIDATION_FAILED', 'note must be a string');
  const note = (input.note ?? '').slice(0, 500);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireProjectExists(tx, input.projectId);
    const rev = await tx.query<RevisionRow>(
      'SELECT r.id, r.asset_id, r.project_id FROM asset_revision r JOIN asset a ON a.id = r.asset_id WHERE r.id = ? AND r.asset_id = ? AND a.project_id = ?',
      [input.revisionId, input.assetId, input.projectId],
    );
    if (!rev.rows[0]) throw new DomainError('NOT_FOUND', 'asset revision not found', { assetId: input.assetId, revisionId: input.revisionId });
    const max = await tx.query<{ n: number | string }>(
      'SELECT COALESCE(MAX(generation), 0) AS n FROM asset_finalization WHERE asset_id = ?', [input.assetId],
    );
    const generation = toNumber(max.rows[0]?.n ?? 0) + 1;
    const id = randomUUID();
    await tx.query(
      'INSERT INTO asset_finalization (id, project_id, asset_id, asset_revision_id, generation, note, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, input.assetId, input.revisionId, generation, note, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId, type: 'asset.finalized', actorUserId: actor.userId,
      payload: { assetId: input.assetId, revisionId: input.revisionId, generation, note }, now: new Date(nowIso),
    });
    const row = (await tx.query<FinalRow>('SELECT * FROM asset_finalization WHERE id = ?', [id])).rows[0];
    return mapFinal(row as FinalRow);
  });
}

export interface AssetGovernanceView {
  projectId: string;
  assetId: string;
  finalRevisionId: string | null;
  finalGeneration: number | null;
  finalizations: FinalizationRecord[];
  licenses: Array<LicenseChangeRecord & { effective: boolean }>;
  revisions: Array<{ revisionId: string; revisionNo: number; label: string; effectiveLicense: EffectiveLicense; isFinal: boolean }>;
}

/** Full governance view for one asset: revisions with effective licences, final revision, history. */
export async function getAssetGovernance(db: DbExecutor, projectId: string, assetId: string): Promise<AssetGovernanceView> {
  await requireProjectExists(db, projectId);
  const asset = await db.query<{ id: string }>('SELECT id FROM asset WHERE id = ? AND project_id = ?', [assetId, projectId]);
  if (!asset.rows[0]) throw new DomainError('NOT_FOUND', 'asset not found', { assetId });
  const revisions = await db.query<{ id: string; revision_no: number | string; label: string }>(
    'SELECT id, revision_no, label FROM asset_revision WHERE asset_id = ? AND project_id = ? ORDER BY revision_no ASC', [assetId, projectId],
  );
  const licenseRows = await db.query<LicenseRow>(
    'SELECT * FROM asset_revision_license WHERE project_id = ? AND asset_id = ? ORDER BY asset_revision_id ASC, sequence DESC', [projectId, assetId],
  );
  const finalRows = await db.query<FinalRow>(
    'SELECT * FROM asset_finalization WHERE project_id = ? AND asset_id = ? ORDER BY generation DESC', [projectId, assetId],
  );
  const finalizations = finalRows.rows.map(mapFinal);
  const finalRevisionId = finalizations[0]?.assetRevisionId ?? null;
  const latestByRevision = new Map<string, LicenseChangeRecord>();
  for (const row of licenseRows.rows) {
    if (!latestByRevision.has(row.asset_revision_id)) latestByRevision.set(row.asset_revision_id, mapLicense(row));
  }
  const licenses = licenseRows.rows.map((row) => {
    const mapped = mapLicense(row);
    return { ...mapped, effective: latestByRevision.get(row.asset_revision_id)?.id === mapped.id };
  });
  return {
    projectId, assetId,
    finalRevisionId, finalGeneration: finalizations[0]?.generation ?? null,
    finalizations, licenses,
    revisions: revisions.rows.map((r) => {
      const latest = latestByRevision.get(r.id);
      return {
        revisionId: r.id, revisionNo: toNumber(r.revision_no), label: r.label,
        effectiveLicense: latest === undefined ? { ...DEFAULT_LICENSE } : {
          scope: latest.scope, status: latest.status, implicit: false, sequence: latest.sequence,
          reason: latest.reason, actorUserId: latest.actorUserId, createdAt: latest.createdAt,
        },
        isFinal: r.id === finalRevisionId,
      };
    }),
  };
}

/** Lightweight governance summary for every asset in a project (used by the asset library page). */
export async function listProjectAssetGovernance(db: DbExecutor, projectId: string): Promise<Array<{
  assetId: string; finalRevisionId: string | null; finalGeneration: number | null;
  revisions: Array<{ revisionId: string; revisionNo: number; label: string; effectiveLicense: EffectiveLicense; isFinal: boolean }>;
}>> {
  await requireProjectExists(db, projectId);
  const ids = await db.query<{ id: string }>('SELECT id FROM asset WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  const out: Array<{
    assetId: string; finalRevisionId: string | null; finalGeneration: number | null;
    revisions: Array<{ revisionId: string; revisionNo: number; label: string; effectiveLicense: EffectiveLicense; isFinal: boolean }>;
  }> = [];
  for (const row of ids.rows) {
    const view = await getAssetGovernance(db, projectId, row.id);
    out.push({ assetId: view.assetId, finalRevisionId: view.finalRevisionId, finalGeneration: view.finalGeneration, revisions: view.revisions });
  }
  return out;
}

export interface AssetLicenceBlock {
  code: 'ASSET_LICENSE_REVOKED' | 'ASSET_LICENSE_EXTERNAL_BLOCKED';
  assetRevisionId: string;
  field: string;
  frozen: string | null;
  live: string;
  remedy: string;
}

/**
 * Checks every asset edge frozen on one quote node against the live licence ledger. Returns the
 * first blocking reason, if any. A revoked licence blocks the node outright; an internal_only
 * licence blocks the node only when the node's route is external.
 */
export async function checkNodeAssetLicences(
  db: DbExecutor,
  input: { projectId: string; assetRevisionIds: string[]; routeIsExternal: boolean },
): Promise<AssetLicenceBlock | null> {
  for (const revisionId of input.assetRevisionIds) {
    const found = await db.query<{ id: string }>('SELECT id FROM asset_revision WHERE id = ? AND project_id = ?', [revisionId, input.projectId]);
    if (found.rows.length === 0) continue;
    const effective = await getEffectiveLicense(db, input.projectId, revisionId);
    if (effective.status === 'revoked') {
      return {
        code: 'ASSET_LICENSE_REVOKED', assetRevisionId: revisionId, field: 'licenseStatus',
        frozen: 'active', live: effective.status,
        remedy: '素材授权已被撤销，恢复授权或改用已获授权的造型版本后重新报价',
      };
    }
    if (input.routeIsExternal && effective.scope === 'internal_only') {
      return {
        code: 'ASSET_LICENSE_EXTERNAL_BLOCKED', assetRevisionId: revisionId, field: 'licenseScope',
        frozen: 'external_allowed', live: effective.scope,
        remedy: '该素材只允许内部使用，改用内部通道或换用可外发的造型版本',
      };
    }
  }
  return null;
}

/** Blocking codes that mean "the world moved, do not submit this node". */
export const SUBMIT_BLOCK_CODES = [
  'ASSET_LICENSE_REVOKED',
  'ASSET_LICENSE_EXTERNAL_BLOCKED',
  'PERMISSION_REVOKED',
  'EGRESS_BLOCKED',
  'SKILL_RELEASE_DISABLED',
  'SKILL_NOT_GRANTED',
  'SKILL_VERSION_CHANGED',
  'ROUTE_NOT_ALLOWED',
] as const;

export interface SubmitGuardBlock {
  code: (typeof SUBMIT_BLOCK_CODES)[number];
  field: string;
  frozen: string | null;
  live: string | null;
  remedy: string;
}

/**
 * Live check run by the worker right before it submits one batch node's job. The quote's
 * confirming actor must still be able to write to the project, every asset revision frozen
 * on the node must still carry a licence that allows the node's route (revoked always blocks;
 * internal_only blocks external routes), the project's current egress policy must still allow
 * the route's classification, the frozen Skill release must still be published and granted to
 * this project, and the channel capability must still be enabled (not paused/disabled/unclassified).
 * A confirmed batch keeps its frozen pricing (ttl/rate changes do not cancel reserved work), but
 * safety bindings (egress, licence, permission, grant/release, route enablement) are re-read here.
 */
export async function guardNodeSubmit(
  db: DbExecutor,
  input: { projectId: string; quoteId: string; nodeKey: string; now?: Date },
): Promise<SubmitGuardBlock | null> {
  const quoteRow = await db.query<{ actor_user_id: string | null }>(
    'SELECT actor_user_id FROM quote WHERE id = ? AND project_id = ?', [input.quoteId, input.projectId],
  );
  const actorUserId = quoteRow.rows[0]?.actor_user_id ?? null;
  if (actorUserId !== null) {
    const member = await db.query<{ role: string }>(
      'SELECT role FROM project_member WHERE project_id = ? AND user_id = ?', [input.projectId, actorUserId],
    );
    const role = member.rows[0]?.role ?? null;
    if (role !== 'owner' && role !== 'editor') {
      return {
        code: 'PERMISSION_REVOKED', field: 'role', frozen: 'editor', live: role ?? 'none',
        remedy: '确认人的编辑权限已被撤销，恢复权限或由仍具权限的成员重新报价后再提交',
      };
    }
  }
  const items = await db.query<{
    zone: string; channel_id: string | null; model_id: string | null; model_version: string | null;
    operation: string | null; region: string | null; skill_release_id: string | null;
    skill_version: string | null; route: string | null;
  }>(
    'SELECT zone, channel_id, model_id, model_version, operation, region, skill_release_id, skill_version, route ' +
      'FROM quote_item WHERE quote_id = ? AND node_key = ?',
    [input.quoteId, input.nodeKey],
  );

  // Project egress policy: tightening to internal_only after confirmation must stop external nodes
  // that have not been submitted yet, even if they are already queued as jobs.
  const policyRows = await db.query<{ egress_policy: string }>(
    'SELECT egress_policy FROM project WHERE id = ?', [input.projectId],
  );
  const liveEgress = policyRows.rows[0]?.egress_policy ?? 'external_allowed';
  const frozenEgressRow = await db.query<{ egress_policy: string | null }>(
    'SELECT egress_policy FROM quote WHERE id = ?', [input.quoteId],
  );
  const frozenEgress = frozenEgressRow.rows[0]?.egress_policy ?? null;
  if (liveEgress === 'internal_only' && (frozenEgress === 'external_allowed' || items.rows.some((row) => row.zone !== 'internal'))) {
    const external = items.rows.filter((row) => row.zone !== 'internal');
    for (const item of external) {
      const cls = item.channel_id !== null && item.region !== null
        ? await db.query<{ zone: string }>(
            'SELECT rc.zone FROM route_classification rc WHERE rc.channel_id = ? AND rc.region = ? LIMIT 1',
            [item.channel_id, item.region],
          )
        : { rows: [] as Array<{ zone: string }> };
      // Classified internal channels remain allowed; external channels and unclassified external
      // zone items are blocked.
      const zone = cls.rows[0]?.zone ?? item.zone;
      if (zone !== 'internal') {
        return {
          code: 'EGRESS_BLOCKED', field: 'egressPolicy', frozen: frozenEgress ?? item.zone, live: liveEgress,
          remedy: '项目外发策略已收紧为 internal_only，未提交的外部路由节点已停止；改用内部通道后重新报价',
        };
      }
    }
  }

  // Skill release / grant: a disabled release, removed release, unpinned version change or a
  // revoked project grant must stop unsubmitted nodes (P2-12).
  for (const item of items.rows) {
    if (item.skill_release_id === null) continue;
    const releaseRows = await db.query<{ version: string; status: string; origin: string; package_id: string }>(
      'SELECT version, status, origin, package_id FROM skill_release WHERE id = ?', [item.skill_release_id],
    );
    const release = releaseRows.rows[0];
    if (release === undefined || release.status !== 'published') {
      return {
        code: 'SKILL_RELEASE_DISABLED', field: 'skillReleaseId', frozen: 'published',
        live: release === undefined ? null : release.status,
        remedy: 'Skill 发布版本已停用或被移除，未提交节点已停止；恢复发布或重新报价',
      };
    }
    if (item.skill_version !== null && release.version !== item.skill_version) {
      return {
        code: 'SKILL_VERSION_CHANGED', field: 'skillVersion', frozen: item.skill_version, live: release.version,
        remedy: 'Skill 版本已切换，未提交节点已停止；确认新版本后重新报价',
      };
    }
    if (release.origin !== 'builtin') {
      const grantRows = await db.query<{ id: string }>(
        "SELECT id FROM skill_grant WHERE release_id = ? AND project_id = ? AND status = 'active' LIMIT 1",
        [item.skill_release_id, input.projectId],
      );
      if (grantRows.rows.length === 0) {
        return {
          code: 'SKILL_NOT_GRANTED', field: 'grant', frozen: 'granted', live: 'revoked',
          remedy: '项目已失去该 Skill 的授权，未提交节点已停止；恢复授权后重新报价',
        };
      }
      // Fail closed on project-level enable/disable: a team Skill turned off in this project
      // (via Skill Studio toggle or set_skill_project_access) stops unsubmitted nodes immediately.
      const settingRows = await db.query<{ enabled: boolean | number }>(
        'SELECT enabled FROM skill_project_setting WHERE project_id = ? AND package_id = ?',
        [input.projectId, release.package_id],
      );
      if (settingRows.rows.some((s) => !(s.enabled === true || Number(s.enabled) === 1))) {
        return {
          code: 'SKILL_NOT_GRANTED', field: 'projectEnabled', frozen: 'enabled', live: 'disabled_in_project',
          remedy: '该团队 Skill 已在当前项目停用，未提交节点已停止；重新启用后或重新报价后再提交',
        };
      }
    }
  }

  // Route capability: the channel and its (model, version, operation, region) capability must
  // still be enabled right now, not paused/disabled/unclassified. Trial routes additionally
  // require the project to remain on the trial allow-list.
  for (const item of items.rows) {
    if (item.channel_id === null || item.model_id === null || item.region === null || item.operation === null) continue;
    const capRows = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM route_capability WHERE channel_id = ? AND model_id = ? AND model_version = ? AND operation = ? AND region = ?',
      [item.channel_id, item.model_id, item.model_version ?? '', item.operation, item.region],
    );
    const cap = capRows.rows[0];
    const chRows = await db.query<{ status: string; zone: string }>(
      'SELECT status, zone FROM provider_channel WHERE id = ?', [item.channel_id],
    );
    const ch = chRows.rows[0];
    let trialAllowed = true;
    if (cap !== undefined && cap.status === 'trial') {
      const tRows = await db.query<{ project_id: string }>(
        'SELECT project_id FROM route_capability_trial_project WHERE capability_id = ? AND project_id = ? LIMIT 1',
        [cap.id, input.projectId],
      );
      trialAllowed = tRows.rows.length > 0;
    }
    const clsRows = await db.query<{ zone: string }>(
      'SELECT zone FROM route_classification WHERE channel_id = ? AND region = ? AND route_id = ?',
      [item.channel_id, item.region, (item.model_id ?? '') + ':' + (item.model_version ?? '') + ':' + item.operation],
    );
    const clsOk = clsRows.rows[0] !== undefined && clsRows.rows[0].zone === (ch?.zone ?? '');
    if (cap === undefined || (cap.status !== 'enabled' && cap.status !== 'trial') || !trialAllowed || ch === undefined || ch.status !== 'active' || !clsOk) {
      return {
        code: 'ROUTE_NOT_ALLOWED', field: 'route', frozen: item.route,
        live: cap?.status ?? ch?.status ?? 'unavailable',
        remedy: '该节点绑定的模型路由已暂停、停用或未分类，未提交节点已停止；恢复路由或重新报价',
      };
    }
  }

  const routeIsExternal = items.rows.some((row) => row.zone !== 'internal');
  const inputs = await db.query<{ asset_revision_id: string }>(
    "SELECT asset_revision_id FROM quote_input WHERE quote_id = ? AND node_key = ? AND source = 'asset' AND asset_revision_id IS NOT NULL",
    [input.quoteId, input.nodeKey],
  );
  const licence = await checkNodeAssetLicences(db, {
    projectId: input.projectId,
    assetRevisionIds: inputs.rows.map((row) => row.asset_revision_id),
    routeIsExternal,
  });
  if (licence !== null) {
    return { code: licence.code, field: licence.field, frozen: licence.frozen, live: licence.live, remedy: licence.remedy };
  }
  return null;
}
