import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { requireInstanceAdmin } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent } from './projects.js';

/**
 * P1-06 project egress policy and route classification.
 *
 * - Every project has an egress policy: external_allowed (default) or internal_only, plus a
 *   monotonically increasing policy_version. Every actual change appends an immutable
 *   project_policy_revision row and a project-scoped event.
 * - Routes are classified explicitly per concrete supplier route (route_id, channel_id, region).
 *   The classification is derived only from the registered provider_channel.zone (internal or
 *   external) and is immutable; there is no route without a classification in execution paths.
 * - Internal-only projects may use only classified internal routes. External routes and
 *   unclassified (unknown) routes are blocked server-side when quoting, confirming, resolving a
 *   capability and listing usable routes.
 */

export const EGRESS_POLICIES = ['external_allowed', 'internal_only'] as const;
export type EgressPolicy = (typeof EGRESS_POLICIES)[number];

export const ROUTE_ZONES = ['internal', 'external'] as const;
export type RouteZone = (typeof ROUTE_ZONES)[number];

export interface ProjectPolicyRecord {
  projectId: string;
  egressPolicy: EgressPolicy;
  policyVersion: number;
  updatedAt: string;
}

export interface PolicyRevisionRecord {
  id: string;
  projectId: string;
  policyVersion: number;
  egressPolicy: EgressPolicy;
  actorUserId: string | null;
  note: string;
  createdAt: string;
}

export interface ProjectPolicyDetail extends ProjectPolicyRecord {
  revisions: PolicyRevisionRecord[];
}

export interface RouteClassificationRecord {
  id: string;
  routeId: string;
  channelId: string;
  region: string;
  zone: RouteZone;
  source: 'channel_zone';
  classifiedBy: string | null;
  createdAt: string;
}

export interface AllowedRouteRecord extends RouteClassificationRecord {
  channelName: string;
  protocol: string;
  channelStatus: string;
}

interface ProjectPolicyRow {
  id: string;
  egress_policy: string;
  policy_version: number | string;
  updated_at: string | Date;
}

interface RevisionRow {
  id: string | number | bigint;
  project_id: string;
  policy_version: number | string;
  egress_policy: string;
  actor_user_id: string | null;
  note: string;
  created_at: string | Date;
}

interface ClassificationRow {
  id: string;
  route_id: string;
  channel_id: string;
  region: string;
  zone: string;
  source: string;
  classified_by: string | null;
  created_at: string | Date;
}

interface ClassificationJoinRow extends ClassificationRow {
  channel_name: string;
  protocol: string;
  channel_status: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function parseEgressPolicy(raw: unknown): EgressPolicy {
  if (raw === 'external_allowed' || raw === 'internal_only') return raw;
  throw new DomainError('VALIDATION_FAILED', 'egressPolicy must be external_allowed or internal_only');
}

function mapPolicy(row: ProjectPolicyRow): ProjectPolicyRecord {
  return {
    projectId: row.id,
    egressPolicy: row.egress_policy as EgressPolicy,
    policyVersion: toNumber(row.policy_version),
    updatedAt: iso(row.updated_at),
  };
}

function mapRevision(row: RevisionRow): PolicyRevisionRecord {
  return {
    id: String(row.id),
    projectId: row.project_id,
    policyVersion: toNumber(row.policy_version),
    egressPolicy: row.egress_policy as EgressPolicy,
    actorUserId: row.actor_user_id,
    note: row.note,
    createdAt: iso(row.created_at),
  };
}

function mapClassification(row: ClassificationRow): RouteClassificationRecord {
  return {
    id: row.id,
    routeId: row.route_id,
    channelId: row.channel_id,
    region: row.region,
    zone: row.zone as RouteZone,
    source: 'channel_zone',
    classifiedBy: row.classified_by,
    createdAt: iso(row.created_at),
  };
}

async function readProjectPolicyRow(db: DbExecutor, projectId: string, lock = ''): Promise<ProjectPolicyRow> {
  if (!nonEmpty(projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const found = await db.query<ProjectPolicyRow>(
    'SELECT id, egress_policy, policy_version, updated_at FROM project WHERE id = ?' + lock,
    [projectId],
  );
  const row = found.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
  return row;
}

export async function getProjectPolicy(db: DbExecutor, projectId: string): Promise<ProjectPolicyRecord> {
  return mapPolicy(await readProjectPolicyRow(db, projectId));
}

export async function listPolicyRevisions(db: DbExecutor, projectId: string): Promise<PolicyRevisionRecord[]> {
  await readProjectPolicyRow(db, projectId);
  const rows = await db.query<RevisionRow>(
    'SELECT * FROM project_policy_revision WHERE project_id = ? ORDER BY policy_version ASC, id ASC',
    [projectId],
  );
  return rows.rows.map(mapRevision);
}

export async function getProjectPolicyDetail(db: DbExecutor, projectId: string): Promise<ProjectPolicyDetail> {
  const policy = await getProjectPolicy(db, projectId);
  const revisions = await listPolicyRevisions(db, projectId);
  return { ...policy, revisions };
}

/**
 * Changes the project egress policy. An owner may tighten external_allowed -> internal_only;
 * loosening internal_only -> external_allowed (or switching) requires an instance administrator.
 * Repeating the current policy is a no-op (no version bump). Every change appends an immutable
 * revision and a project event in the same transaction.
 */
export async function setProjectPolicy(
  db: Database,
  actor: Actor,
  input: { projectId: string; egressPolicy: string; note?: string },
  now: Date = new Date(),
): Promise<{ changed: boolean; policy: ProjectPolicyRecord; revision: PolicyRevisionRecord | null }> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const nextPolicy = parseEgressPolicy(input.egressPolicy);
  if (input.note !== undefined && typeof input.note !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'note must be a string');
  }
  const note = (input.note ?? '').slice(0, 500);
  const nowIso = now.toISOString();
  const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
  return db.transaction(async (tx) => {
    const current = await readProjectPolicyRow(tx, input.projectId, lock);
    const currentPolicy = current.egress_policy as EgressPolicy;
    const currentVersion = toNumber(current.policy_version);
    const isAdmin = actor.instanceRole === 'admin';
    const membership = await tx.query<{ role: string }>(
      'SELECT role FROM project_member WHERE project_id = ? AND user_id = ?',
      [input.projectId, actor.userId],
    );
    const role = membership.rows[0]?.role;
    if (!isAdmin && role !== 'owner') {
      throw new DomainError('FORBIDDEN', 'only an instance administrator or project owner may change the egress policy', { projectId: input.projectId });
    }
    if (nextPolicy === currentPolicy) {
      const latest = await tx.query<RevisionRow>(
        'SELECT * FROM project_policy_revision WHERE project_id = ? ORDER BY policy_version DESC, id DESC LIMIT 1',
        [input.projectId],
      );
      return { changed: false, policy: mapPolicy(current), revision: latest.rows[0] ? mapRevision(latest.rows[0]) : null };
    }
    if (!isAdmin && currentPolicy === 'internal_only' && nextPolicy === 'external_allowed') {
      throw new DomainError('FORBIDDEN', 'loosening internal_only requires an instance administrator', {
        code: 'EGRESS_POLICY_ESCALATION_REQUIRES_ADMIN',
        projectId: input.projectId,
      });
    }
    const nextVersion = currentVersion + 1;
    await tx.query('UPDATE project SET egress_policy = ?, policy_version = ?, updated_at = ? WHERE id = ?', [nextPolicy, nextVersion, nowIso, input.projectId]);
    const inserted = await tx.query<{ id: string | number | bigint }>(
      'INSERT INTO project_policy_revision (project_id, policy_version, egress_policy, actor_user_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      [input.projectId, nextVersion, nextPolicy, actor.userId, note, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId,
      type: 'policy.egress_changed',
      actorUserId: actor.userId,
      payload: { from: currentPolicy, to: nextPolicy, policyVersion: nextVersion },
      now: new Date(nowIso),
    });
    const revisionId = String(inserted.rows[0]?.id ?? '');
    const revisionRow = await tx.query<RevisionRow>('SELECT * FROM project_policy_revision WHERE id = ?', [revisionId]);
    const updated = await readProjectPolicyRow(tx, input.projectId);
    return { changed: true, policy: mapPolicy(updated), revision: revisionRow.rows[0] ? mapRevision(revisionRow.rows[0]) : null };
  });
}

/** Classifies a concrete route from its registered channel's egress zone. Admin only; immutable. */
export async function classifyRoute(
  db: Database,
  actor: Actor,
  input: { routeId: string; channelId: string; region: string },
  now: Date = new Date(),
): Promise<RouteClassificationRecord> {
  requireInstanceAdmin(actor);
  if (!nonEmpty(input.routeId) || input.routeId.trim().length > 300) throw new DomainError('VALIDATION_FAILED', 'routeId is required (max 300 chars)');
  if (!nonEmpty(input.channelId)) throw new DomainError('VALIDATION_FAILED', 'channelId is required');
  if (!nonEmpty(input.region) || input.region.trim().length > 64) throw new DomainError('VALIDATION_FAILED', 'region is required (max 64 chars)');
  const routeId = input.routeId.trim();
  const region = input.region.trim();
  const nowIso = now.toISOString();
  return db.transaction(async (tx) => {
    const channel = await tx.query<{ id: string; zone: string }>('SELECT id, zone FROM provider_channel WHERE id = ?', [input.channelId]);
    const row = channel.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'channel not found', { channelId: input.channelId });
    if (row.zone !== 'internal' && row.zone !== 'external') {
      throw new DomainError('VALIDATION_FAILED', 'channel has no valid egress zone', { channelId: input.channelId });
    }
    const existing = await tx.query<ClassificationRow>(
      'SELECT * FROM route_classification WHERE route_id = ? AND channel_id = ? AND region = ?',
      [routeId, input.channelId, region],
    );
    if (existing.rows[0]) {
      throw new DomainError('CONFLICT', 'route is already classified', { code: 'ROUTE_ALREADY_CLASSIFIED', classificationId: existing.rows[0].id });
    }
    const id = randomUUID();
    await tx.query(
      'INSERT INTO route_classification (id, route_id, channel_id, region, zone, source, classified_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, routeId, input.channelId, region, row.zone, 'channel_zone', actor.userId, nowIso],
    );
    const created = await tx.query<ClassificationRow>('SELECT * FROM route_classification WHERE id = ?', [id]);
    return mapClassification(created.rows[0] as ClassificationRow);
  });
}

export async function listRouteClassifications(
  db: DbExecutor,
  filter: { zone?: string; channelId?: string } = {},
): Promise<RouteClassificationRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.zone !== undefined) {
    if (filter.zone !== 'internal' && filter.zone !== 'external') throw new DomainError('VALIDATION_FAILED', 'zone must be internal or external');
    clauses.push('zone = ?');
    params.push(filter.zone);
  }
  if (filter.channelId !== undefined) {
    clauses.push('channel_id = ?');
    params.push(filter.channelId);
  }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<ClassificationRow>('SELECT * FROM route_classification' + where + ' ORDER BY route_id ASC, channel_id ASC, region ASC', params);
  return rows.rows.map(mapClassification);
}

/**
 * Resolves a concrete route to its classification and checks it against the project's egress
 * policy. Missing/unknown routes and (for internal-only projects) external routes are blocked.
 */
export async function resolveRouteClassification(
  db: DbExecutor,
  lookup: { projectId: string; routeId: string; channelId?: string; region?: string },
): Promise<{ classification: RouteClassificationRecord; policy: ProjectPolicyRecord }> {
  if (!nonEmpty(lookup.routeId)) throw new DomainError('VALIDATION_FAILED', 'routeId is required');
  const policy = await getProjectPolicy(db, lookup.projectId);
  const clauses = ['route_id = ?'];
  const params: unknown[] = [lookup.routeId.trim()];
  if (lookup.channelId !== undefined) { clauses.push('channel_id = ?'); params.push(lookup.channelId); }
  if (lookup.region !== undefined) { clauses.push('region = ?'); params.push(lookup.region); }
  const rows = await db.query<ClassificationRow>('SELECT * FROM route_classification WHERE ' + clauses.join(' AND '), params);
  if (rows.rows.length === 0) {
    throw new DomainError('FORBIDDEN', 'route is not classified', { code: 'ROUTE_UNCLASSIFIED', routeId: lookup.routeId, projectId: lookup.projectId });
  }
  if (rows.rows.length > 1) {
    throw new DomainError('VALIDATION_FAILED', 'route id is ambiguous across channels or regions; specify channelId and region', {
      code: 'ROUTE_AMBIGUOUS', routeId: lookup.routeId,
    });
  }
  const classification = mapClassification(rows.rows[0] as ClassificationRow);
  assertEgressAllowed(policy, classification);
  return { classification, policy };
}

/** Throws 403 EGRESS_BLOCKED when an internal-only project targets a non-internal route. */
export function assertEgressAllowed(policy: ProjectPolicyRecord, classification: RouteClassificationRecord): void {
  if (policy.egressPolicy === 'internal_only' && classification.zone !== 'internal') {
    throw new DomainError('FORBIDDEN', 'project is internal_only; external routes are blocked', {
      code: 'EGRESS_BLOCKED',
      projectId: policy.projectId,
      egressPolicy: policy.egressPolicy,
      policyVersion: policy.policyVersion,
      routeId: classification.routeId,
      channelId: classification.channelId,
      zone: classification.zone,
    });
  }
}

/**
 * Routes a project may currently use: classified routes on active channels whose channel zone
 * still agrees with the classification, filtered by the project's egress policy.
 */
export async function listAllowedRoutes(db: DbExecutor, projectId: string): Promise<{ policy: ProjectPolicyRecord; routes: AllowedRouteRecord[] }> {
  const policy = await getProjectPolicy(db, projectId);
  const clauses = ["c.status = 'active'", 'rc.zone = c.zone'];
  const params: unknown[] = [];
  if (policy.egressPolicy === 'internal_only') {
    clauses.push("rc.zone = 'internal'");
  }
  const rows = await db.query<ClassificationJoinRow>(
    'SELECT rc.*, c.name AS channel_name, c.protocol AS protocol, c.status AS channel_status ' +
      'FROM route_classification rc JOIN provider_channel c ON c.id = rc.channel_id WHERE ' + clauses.join(' AND ') +
      ' ORDER BY rc.route_id ASC, rc.channel_id ASC, rc.region ASC',
    params,
  );
  const routes = rows.rows.map((row) => ({
    ...mapClassification(row),
    channelName: row.channel_name,
    protocol: row.protocol,
    channelStatus: row.channel_status,
  }));
  return { policy, routes };
}
