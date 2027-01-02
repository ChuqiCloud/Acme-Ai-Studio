import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { readFrozenQuote, readFrozenQuoteRecord, type FrozenQuote } from './frozen-quote.js';
import { buildBatchNodes, type BatchPlanNode } from './batch-confirm.js';
import { LOCAL_OPERATIONS } from './frozen-quote.js';
import { resolveRouteCapability } from './channels.js';
import { getProjectPolicy } from './egress.js';
import { checkNodeAssetLicences } from './asset-governance.js';

/**
 * P2-12 dispatch gate.
 *
 * A confirmed batch is not yet a licence to submit. Between confirmation and submission the world
 * can move: a skill release can be disabled or revoked, a pinned version can roll back, an approved
 * asset revision can be deleted, a model can be paused, the project policy can tighten to
 * internal-only, or a member can lose the permission the node was priced under. This module
 * re-verifies the frozen record against the live database and splits the batch into the nodes a
 * worker may submit and the nodes it must hold, each with a located reason.
 *
 * Rules from docs/architecture.md sections 10 and 11:
 * - the frozen quote row is the only source of truth for what was priced; nothing is taken from a
 *   client payload, and re-verification never mutates the quote.
 * - a blocked node keeps its reservation: the hold is not refunded by a blockage, and a successful
 *   sibling keeps its output (P2-07 owns progress and partial success).
 * - every outcome is a fixed code plus the object that moved, so the Web layer can show a remedy.
 */

export const DISPATCH_VERSION = '2026-12-28.p2-12';
/** Largest batch this gate will re-verify in one call. */
export const MAX_VERIFY_NODES = 500;

export const BLOCKING_CODES = [
  'SKILL_RELEASE_DISABLED',
  'SKILL_VERSION_CHANGED',
  'SKILL_NOT_GRANTED',
  'ASSET_REVISION_GONE',
  'ASSET_LICENSE_REVOKED',
  'ASSET_LICENSE_EXTERNAL_BLOCKED',
  'ROUTE_NOT_ALLOWED',
  'EGRESS_BLOCKED',
  'PERMISSION_REVOKED',
  'STEP_LIMIT_EXCEEDED',
  'DEPENDENCY_BLOCKED',
] as const;
export type BlockingCode = (typeof BLOCKING_CODES)[number];

export interface BlockedNode {
  nodeKey: string;
  ordinal: number;
  code: BlockingCode;
  /** Field that moved, so the client can name it without parsing a message. */
  field: string;
  /** Frozen value and the live value that replaced it, both already non-secret. */
  frozen: string | null;
  live: string | null;
  skillPackageId: string;
  shotId: string | null;
  remedy: string;
}

export interface DispatchNode {
  nodeKey: string;
  ordinal: number;
  skillPackageId: string;
  skillReleaseId: string;
  skillVersion: string;
  operation: string;
  route: string;
  channelId: string | null;
  region: string | null;
  modelId: string | null;
  modelVersion: string | null;
  shotId: string | null;
  outputSlot: string;
  outputIndex: number;
  contentHash: string;
  maxStepAmount: number;
  dependsOn: string[];
  /** Inputs the worker must have on hand before it may submit, with their licence state. */
  inputs: BatchPlanNode['inputs'];
}

export interface DispatchVerification {
  version: string;
  projectId: string;
  quoteId: string;
  reservationId: string | null;
  quoteDigest: string;
  skillPlanDigest: string | null;
  skillCompileVersion: string | null;
  policyVersion: number;
  permissionVersion: number | null;
  dispatchable: DispatchNode[];
  blocked: BlockedNode[];
  /** True when at least one node may be submitted right now. */
  hasWork: boolean;
  /** True when nothing may be submitted until the batch is re-quoted. */
  requiresRequote: boolean;
  checkedAt: string;
}

interface ReleaseRow { package_id: string; version: string; status: string; origin: string; granted: number | string | null; setting_enabled: number | string | null; }

function toNumber(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function liveRelease(db: DbExecutor, projectId: string, releaseId: string): Promise<ReleaseRow | null> {
  const rows = await db.query<ReleaseRow>(
    'SELECT r.package_id, r.version, r.status, r.origin, ' +
      "(SELECT COUNT(*) FROM skill_grant g WHERE g.release_id = r.id AND g.project_id = ? AND g.status = 'active') AS granted, " +
      '(SELECT s.enabled FROM skill_project_setting s WHERE s.project_id = ? AND s.package_id = r.package_id LIMIT 1) AS setting_enabled ' +
      'FROM skill_release r WHERE r.id = ?',
    [projectId, projectId, releaseId],
  );
  return rows.rows[0] ?? null;
}

/**
 * Re-verifies one frozen quote against the live database and returns what a worker may submit.
 * Read-only: it never changes the quote, the reservation, a release or a grant.
 */
export async function verifyDispatch(
  db: DbExecutor,
  actor: Actor,
  input: { projectId: string; quoteId: string; reservationId?: string | null; now?: Date },
): Promise<DispatchVerification> {
  if (typeof input.quoteId !== 'string' || input.quoteId.length === 0) {
    throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
  }
  await requireProjectPermission(db, actor, input.projectId, 'read');
  const quote = await readFrozenQuote(db, actor, input.quoteId);
  return verifyFrozenQuoteDispatch(db, quote, input);
}

/**
 * The verification itself, given an already-loaded frozen quote. Split out so internal server
 * paths (the outbox dispatcher that starts a confirmed batch) can verify the frozen record
 * without a caller actor; the quote id comes from the server's own outbox row, never a client.
 */
export async function verifyFrozenQuoteDispatch(
  db: DbExecutor,
  quote: FrozenQuote,
  input: { projectId: string; quoteId: string; reservationId?: string | null; now?: Date },
): Promise<DispatchVerification> {
  if (quote.projectId !== input.projectId) {
    throw new DomainError('NOT_FOUND', 'quote not found', { quoteId: quote.id });
  }
  if (quote.status !== 'confirmed') {
    throw new DomainError('CONFLICT', 'only a confirmed quote can be dispatched', {
      code: 'QUOTE_NOT_CONFIRMED', quoteId: quote.id, status: quote.status,
    });
  }
  const nodes = buildBatchNodes(quote);
  if (nodes.length > MAX_VERIFY_NODES) {
    throw new DomainError('VALIDATION_FAILED', 'the batch exceeds the verification limit', {
      code: 'PLAN_TOO_LARGE', nodeCount: nodes.length, maxNodes: MAX_VERIFY_NODES,
    });
  }
  const policy = await getProjectPolicy(db, input.projectId);
  const blocked: BlockedNode[] = [];
  const blockedBy = new Map<string, BlockedNode>();

  const block = (node: BatchPlanNode, entry: Omit<BlockedNode, 'nodeKey' | 'ordinal' | 'skillPackageId' | 'shotId'>): void => {
    if (blockedBy.has(node.nodeKey)) return;
    const full: BlockedNode = {
      nodeKey: node.nodeKey, ordinal: node.ordinal, skillPackageId: node.skillPackageId,
      shotId: node.shotId, ...entry,
    };
    blockedBy.set(node.nodeKey, full);
    blocked.push(full);
  };

  // 1. Version and grant: the exact release the node was priced with must still be usable here.
  for (const node of nodes) {
    const live = await liveRelease(db, input.projectId, node.skillReleaseId);
    if (live === null) {
      block(node, {
        code: 'SKILL_VERSION_CHANGED', field: 'skillReleaseId', frozen: node.skillReleaseId, live: null,
        remedy: 'release 已被移除，重新报价以选取可用版本',
      });
      continue;
    }
    if (live.status !== 'published') {
      block(node, {
        code: 'SKILL_RELEASE_DISABLED', field: 'status', frozen: 'published', live: live.status,
        remedy: '等待该版本恢复发布，或用其余版本重新报价',
      });
      continue;
    }
    if (live.version !== node.skillVersion) {
      block(node, {
        code: 'SKILL_VERSION_CHANGED', field: 'skillVersion', frozen: node.skillVersion, live: live.version,
        remedy: '版本已切换，重新报价后再提交',
      });
      continue;
    }
    if (live.origin !== 'builtin' && toNumber(live.granted) === 0) {
      block(node, {
        code: 'SKILL_NOT_GRANTED', field: 'grant', frozen: 'granted', live: 'revoked',
        remedy: '该项目已失去此 Skill 的授权，恢复授权或改用其他组合',
      });
      continue;
    }
    if (live.origin !== 'builtin' && live.setting_enabled !== null && live.setting_enabled !== undefined && toNumber(live.setting_enabled) !== 1) {
      block(node, {
        code: 'SKILL_NOT_GRANTED', field: 'projectEnabled', frozen: 'enabled', live: 'disabled_in_project',
        remedy: '该团队 Skill 已在当前项目停用，请重新启用或改用其他组合',
      });
      continue;
    }
    // 2. Per-step ceiling: a priced step is never submitted above what was quoted for it.
    // Cost is statistics-only: 0-cost (free/local) steps run normally; only malformed negative or
    // non-finite ceilings block dispatch.
    void LOCAL_OPERATIONS;
    if (!Number.isFinite(node.maxStepAmount) || node.maxStepAmount < 0) {
      block(node, {
        code: 'STEP_LIMIT_EXCEEDED', field: 'maxStepAmount', frozen: String(node.maxStepAmount), live: '0',
        remedy: '该节点没有可用的单步额度，重新报价',
      });
      continue;
    }
    // 3. Licence of each input: an asset edge frozen to a revision that is gone cannot be re-read.
    for (const edge of node.inputs) {
      if (edge.source !== 'asset' || edge.assetRevisionId === null) continue;
      const found = await db.query<{ id: string }>('SELECT id FROM asset_revision WHERE id = ? AND project_id = ?', [edge.assetRevisionId, input.projectId]);
      if (found.rows.length === 0) {
        block(node, {
          code: 'ASSET_REVISION_GONE', field: edge.slot, frozen: edge.assetRevisionId, live: null,
          remedy: '引用的素材修订已删除，绑定新的修订后重新报价',
        });
        break;
      }
    }
    if (blockedBy.has(node.nodeKey)) continue;
    if (blockedBy.has(node.nodeKey)) continue;
    // 3b. Asset licence: a revoked licence blocks any input; internal_only blocks an external route.
    {
      const assetEdges = node.inputs.filter((edge) => edge.source === 'asset' && edge.assetRevisionId !== null);
      if (assetEdges.length > 0) {
        let routeIsExternal = true;
        if (node.channelId !== null) {
          const channelRow = await db.query<{ zone: string }>('SELECT zone FROM provider_channel WHERE id = ?', [node.channelId]);
          routeIsExternal = channelRow.rows[0]?.zone !== 'internal';
        }
        let licenceBlocked = false;
        for (const edge of assetEdges) {
          const licence = await checkNodeAssetLicences(db, {
            projectId: input.projectId,
            assetRevisionIds: [edge.assetRevisionId as string],
            routeIsExternal,
          });
          if (licence !== null) {
            block(node, {
              code: licence.code, field: edge.slot, frozen: licence.frozen, live: licence.live, remedy: licence.remedy,
            });
            licenceBlocked = true;
            break;
          }
        }
        if (licenceBlocked) continue;
      }
    }
    // 4. Egress and model: the exact route must still be allowed and still enabled.
    if (policy.egressPolicy === 'internal_only' && quote.egressPolicy === 'external_allowed') {
      const zoned = await db.query<{ zone: string }>('SELECT zone FROM provider_channel WHERE id = ?', [node.channelId ?? '']);
      if (zoned.rows[0]?.zone === 'external') {
        block(node, {
          code: 'EGRESS_BLOCKED', field: 'egressPolicy', frozen: quote.egressPolicy, live: policy.egressPolicy,
          remedy: '项目外发策略已收紧，改用内部通道或恢复策略',
        });
        continue;
      }
    }
    if (node.channelId !== null && node.modelId !== null && node.region !== null) {
      try {
        await resolveRouteCapability(db, {
          channelId: node.channelId, modelId: node.modelId, modelVersion: node.modelVersion ?? '',
          operation: node.operation, region: node.region, projectId: input.projectId,
        });
      } catch (error) {
        const details: Record<string, unknown> = error instanceof DomainError && error.details !== undefined ? (error.details as Record<string, unknown>) : {};
        block(node, {
          code: 'ROUTE_NOT_ALLOWED', field: 'route', frozen: node.route,
          live: typeof details.code === 'string' ? details.code : 'unavailable',
          remedy: '该路由当前不可用，重新报价以选择可用路由',
        });
      }
    }
  }

  // 5. Dependencies: a node whose upstream is blocked cannot be submitted either.
  const blockedKeys = new Set(blockedBy.keys());
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (blockedKeys.has(node.nodeKey)) continue;
      const upstream = node.dependsOn.find((key) => blockedKeys.has(key));
      if (upstream === undefined) continue;
      block(node, {
        code: 'DEPENDENCY_BLOCKED', field: 'dependsOn', frozen: upstream, live: 'blocked',
        remedy: '前置节点被阻断，修好前置后再提交本节点',
      });
      blockedKeys.add(node.nodeKey);
      changed = true;
    }
  }

  blocked.sort((a, b) => a.ordinal - b.ordinal || a.nodeKey.localeCompare(b.nodeKey));
  const dispatchable: DispatchNode[] = nodes
    .filter((node) => !blockedKeys.has(node.nodeKey))
    .map((node) => ({
      nodeKey: node.nodeKey,
      ordinal: node.ordinal,
      skillPackageId: node.skillPackageId,
      skillReleaseId: node.skillReleaseId,
      skillVersion: node.skillVersion,
      operation: node.operation,
      route: node.route,
      channelId: node.channelId,
      region: node.region,
      modelId: node.modelId,
      modelVersion: node.modelVersion,
      shotId: node.shotId,
      outputSlot: node.outputSlot,
      outputIndex: node.outputIndex,
      contentHash: node.contentHash,
      maxStepAmount: node.maxStepAmount,
      dependsOn: node.dependsOn,
      inputs: node.inputs,
    }));
  return {
    version: DISPATCH_VERSION,
    projectId: input.projectId,
    quoteId: quote.id,
    reservationId: input.reservationId ?? null,
    quoteDigest: quote.digest,
    skillPlanDigest: quote.skillPlanDigest,
    skillCompileVersion: quote.skillCompileVersion,
    policyVersion: quote.policyVersion,
    permissionVersion: quote.permissionVersion,
    dispatchable,
    blocked,
    hasWork: dispatchable.length > 0,
    requiresRequote: dispatchable.length === 0 && blocked.length > 0,
    checkedAt: (input.now ?? new Date()).toISOString(),
  };
}