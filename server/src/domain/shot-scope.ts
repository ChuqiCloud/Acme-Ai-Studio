import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { SHOT_STATUSES, type ShotStatus } from './content.js';
import { appendEvent, requireConversationAccess, type ConversationRecord } from './conversations.js';

/**
 * P2-03 authoritative shot scope for one conversation.
 *
 * Read-only Agent tools never derive authorization from model output. A tool argument such as
 * "shot 17" is a request, not a grant: the server re-reads the conversation's scope from the
 * database on every call and refuses any shot outside it with SHOT_OUT_OF_SCOPE. Both modes are
 * explicit - 'project' means every shot in the project, 'shots' means exactly the listed ids - so
 * an empty filtered result is never mistaken for unrestricted access.
 */

export const SHOT_SCOPE_MODES = ['project', 'shots'] as const;
export type ShotScopeMode = (typeof SHOT_SCOPE_MODES)[number];

export const MAX_SCOPED_SHOTS = 200;

export interface ShotScopeRecord {
  mode: ShotScopeMode;
  shotIds: string[];
  /** Conversation context version the scope belongs to; changes whenever the scope narrows. */
  version: number;
}

export interface ScopedShotSummary {
  shotId: string;
  shotNo: number;
  title: string;
  status: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  lockVersion: number;
  updatedAt: string;
  sourceSpans: Array<{ revisionId: string; paragraphId: string; startOffset: number; endOffset: number }>;
  bindings: Array<{ assetId: string; assetName: string; assetKind: string; role: string; assetRevisionId: string; revisionNo: number }>;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function parseIdList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function scopeFromConversation(conversation: ConversationRecord): ShotScopeRecord {
  const mode: ShotScopeMode = conversation.shotScopeMode === 'shots' ? 'shots' : 'project';
  const shotIds = mode === 'shots' ? conversation.shotScopeIds : [];
  return { mode, shotIds, version: conversation.contextVersion };
}

/** Reads the scope straight from the database; never from a tool argument or an earlier result. */
export async function readShotScope(db: DbExecutor, conversationId: string): Promise<ShotScopeRecord> {
  const rows = await db.query<{ shot_scope_mode: string; shot_scope_ids: unknown; context_version: number | string }>(
    'SELECT shot_scope_mode, shot_scope_ids, context_version FROM conversation WHERE id = ?',
    [conversationId],
  );
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'conversation not found', { conversationId });
  const mode: ShotScopeMode = row.shot_scope_mode === 'shots' ? 'shots' : 'project';
  return { mode, shotIds: mode === 'shots' ? parseIdList(row.shot_scope_ids) : [], version: toNumber(row.context_version) };
}

export function scopeAllows(scope: ShotScopeRecord, shotId: string): boolean {
  if (scope.mode === 'project') return true;
  return scope.shotIds.includes(shotId);
}

export function assertShotInScope(scope: ShotScopeRecord, shotId: string): void {
  if (!scopeAllows(scope, shotId)) {
    throw new DomainError('FORBIDDEN', 'shot is outside this conversation scope', {
      code: 'SHOT_OUT_OF_SCOPE', shotId, scopeMode: scope.mode, scopeVersion: scope.version,
    });
  }
}

/** SQL fragment limiting a shot query to the scope. 'project' adds no clause at all. */
export function scopeClause(scope: ShotScopeRecord): { clause: string; params: unknown[] } {
  if (scope.mode === 'project') return { clause: '', params: [] };
  if (scope.shotIds.length === 0) {
    // A 'shots' scope with no ids authorizes no shot: an explicit empty result, never "all".
    return { clause: ' AND 1 = 0', params: [] };
  }
  return { clause: ' AND id IN (' + scope.shotIds.map(() => '?').join(', ') + ')', params: [...scope.shotIds] };
}

/**
 * Narrows or resets the conversation scope. Requires content_write, verifies every id belongs to
 * the project, and bumps the context version so a stale scope in an old turn is visibly outdated.
 */
export async function setConversationShotScope(
  db: Database,
  actor: Actor,
  input: { conversationId: string; mode: ShotScopeMode; shotIds?: string[]; now?: Date },
): Promise<{ conversation: ConversationRecord; scope: ShotScopeRecord; changed: boolean }> {
  if (!SHOT_SCOPE_MODES.includes(input.mode)) throw new DomainError('VALIDATION_FAILED', 'mode must be project or shots');
  const { conversation } = await requireConversationAccess(db, actor, input.conversationId, 'content_write');
  const nowIso = (input.now ?? new Date()).toISOString();
  let shotIds: string[] = [];
  if (input.mode === 'shots') {
    const requested = Array.isArray(input.shotIds) ? input.shotIds : [];
    if (requested.length === 0) throw new DomainError('VALIDATION_FAILED', 'shotIds is required when mode is shots');
    if (requested.length > MAX_SCOPED_SHOTS) throw new DomainError('VALIDATION_FAILED', 'at most ' + MAX_SCOPED_SHOTS + ' shots may be scoped');
    const unique = [...new Set(requested)];
    const found = await db.query<{ id: string }>(
      'SELECT id FROM shot WHERE project_id = ? AND id IN (' + unique.map(() => '?').join(', ') + ')',
      [conversation.projectId, ...unique],
    );
    const known = new Set(found.rows.map((r) => r.id));
    const unknown = unique.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new DomainError('VALIDATION_FAILED', 'unknown shot ids for this project', { code: 'SHOT_NOT_FOUND', shotIds: unknown });
    shotIds = unique;
  }
  const current = scopeFromConversation(conversation);
  const same = current.mode === input.mode
    && (input.mode === 'project' || (current.shotIds.length === shotIds.length && current.shotIds.every((id) => shotIds.includes(id))));
  if (same) return { conversation, scope: current, changed: false };

  await db.transaction(async (tx) => {
    await tx.query(
      'UPDATE conversation SET shot_scope_mode = ?, shot_scope_ids = ?, context_version = context_version + 1, updated_at = ? WHERE id = ?',
      [input.mode, JSON.stringify(shotIds), nowIso, conversation.id],
    );
    await appendEvent(tx, {
      conversationId: conversation.id,
      type: 'shot_scope_updated',
      payload: { mode: input.mode, shotCount: shotIds.length, previousMode: current.mode, previousShotCount: current.shotIds.length },
      now: new Date(nowIso),
    });
  });
  const refreshed = await requireConversationAccess(db, actor, conversation.id, 'read');
  return { conversation: refreshed.conversation, scope: scopeFromConversation(refreshed.conversation), changed: true };
}

/**
 * Bounded, scoped shot list. The scope is applied in SQL before any LIMIT, so a shot that is
 * authorized but sits beyond the first page is still reachable.
 */
export async function listScopedShots(
  db: DbExecutor,
  input: { projectId: string; scope: ShotScopeRecord; status?: string; shotIds?: string[]; limit?: number },
): Promise<ScopedShotSummary[]> {
  const limit = input.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  if (input.status !== undefined && !SHOT_STATUSES.includes(input.status as ShotStatus)) {
    throw new DomainError('VALIDATION_FAILED', 'unknown shot status', { status: input.status });
  }
  const params: unknown[] = [input.projectId];
  let where = 'WHERE project_id = ?';
  const scoped = scopeClause(input.scope);
  where += scoped.clause;
  params.push(...scoped.params);
  if (input.shotIds && input.shotIds.length > 0) {
    const wanted = [...new Set(input.shotIds)].slice(0, MAX_SCOPED_SHOTS);
    where += ' AND id IN (' + wanted.map(() => '?').join(', ') + ')';
    params.push(...wanted);
  }
  if (input.status !== undefined) { where += ' AND status = ?'; params.push(input.status); }
  else { where += " AND status <> 'archived'"; }
  const rows = await db.query<{
    id: string; shot_no: number | string; title: string; status: string; shot_size: string | null; camera_move: string | null;
    duration_frames: number | string; lock_version: number | string; updated_at: string | Date;
  }>(
    'SELECT id, shot_no, title, status, shot_size, camera_move, duration_frames, lock_version, updated_at FROM shot ' + where + ' ORDER BY shot_no ASC, id ASC LIMIT ?',
    [...params, limit],
  );
  const shots = rows.rows;
  if (shots.length === 0) return [];
  const ids = shots.map((s) => s.id);
  const placeholders = ids.map(() => '?').join(', ');
  const spans = await db.query<{ shot_id: string; revision_id: string; paragraph_id: string; start_offset: number | string; end_offset: number | string }>(
    'SELECT shot_id, revision_id, paragraph_id, start_offset, end_offset FROM shot_source_span WHERE shot_id IN (' + placeholders + ') ORDER BY shot_id ASC, start_offset ASC',
    ids,
  );
  const bindings = await db.query<{
    shot_id: string; asset_id: string; asset_name: string; asset_kind: string; role: string; asset_revision_id: string; revision_no: number | string;
  }>(
    'SELECT b.shot_id, a.id AS asset_id, a.name AS asset_name, a.kind AS asset_kind, b.role, b.asset_revision_id, r.revision_no ' +
      'FROM shot_binding b JOIN asset_revision r ON r.id = b.asset_revision_id JOIN asset a ON a.id = r.asset_id ' +
      'WHERE b.shot_id IN (' + placeholders + ') ORDER BY b.shot_id ASC, b.role ASC, b.sort_order ASC',
    ids,
  );
  const spansByShot = new Map<string, ScopedShotSummary['sourceSpans']>();
  for (const span of spans.rows) {
    const list = spansByShot.get(span.shot_id) ?? [];
    list.push({ revisionId: span.revision_id, paragraphId: span.paragraph_id, startOffset: toNumber(span.start_offset), endOffset: toNumber(span.end_offset) });
    spansByShot.set(span.shot_id, list);
  }
  const bindingsByShot = new Map<string, ScopedShotSummary['bindings']>();
  for (const binding of bindings.rows) {
    const list = bindingsByShot.get(binding.shot_id) ?? [];
    list.push({
      assetId: binding.asset_id, assetName: binding.asset_name, assetKind: binding.asset_kind, role: binding.role,
      assetRevisionId: binding.asset_revision_id, revisionNo: toNumber(binding.revision_no),
    });
    bindingsByShot.set(binding.shot_id, list);
  }
  return shots.map((s) => ({
    shotId: s.id, shotNo: toNumber(s.shot_no), title: s.title, status: s.status, shotSize: s.shot_size,
    cameraMove: s.camera_move, durationFrames: toNumber(s.duration_frames), lockVersion: toNumber(s.lock_version),
    updatedAt: typeof s.updated_at === 'string' ? s.updated_at : s.updated_at.toISOString(),
    sourceSpans: spansByShot.get(s.id) ?? [], bindings: bindingsByShot.get(s.id) ?? [],
  }));
}

/**
 * Pending review state: counts by shot status plus the shots awaiting review, all limited to the
 * conversation scope. Read-only; never approves, rejects or reassigns anything.
 */
export async function readPendingReview(
  db: DbExecutor,
  input: { projectId: string; scope: ShotScopeRecord; limit?: number },
): Promise<{ counts: Record<string, number>; pending: ScopedShotSummary[]; scopeMode: string }> {
  const counts: Record<string, number> = { planned: 0, review: 0, approved: 0, archived: 0 };
  void input.projectId;
  const scoped = scopeClause(input.scope);
  const grouped = await db.query<{ status: string; n: number | string }>(
    'SELECT status, COUNT(*) AS n FROM shot WHERE project_id = ?' + scoped.clause + ' GROUP BY status',
    [input.projectId, ...scoped.params],
  );
  for (const row of grouped.rows) counts[row.status] = toNumber(row.n);
  const pending = await listScopedShots(db, { projectId: input.projectId, scope: input.scope, status: 'review', limit: input.limit ?? 50 });
  return { counts, pending, scopeMode: input.scope.mode };
}

export function requireScopedShotIds(scope: ShotScopeRecord, shotIds: unknown): string[] {
  if (!Array.isArray(shotIds) || shotIds.length === 0) return [];
  const ids = [...new Set(shotIds.filter((v): v is string => nonEmpty(v)))];
  for (const id of ids) assertShotInScope(scope, id);
  return ids;
}

function qualifiedScopeClause(scope: ShotScopeRecord, alias: string): { clause: string; params: unknown[] } {
  if (scope.mode === 'project') return { clause: '', params: [] };
  if (scope.shotIds.length === 0) return { clause: ' AND 1 = 0', params: [] };
  return { clause: ' AND ' + alias + '.id IN (' + scope.shotIds.map(() => '?').join(', ') + ')', params: [...scope.shotIds] };
}

export interface ScopedAssetSummary {
  assetId: string;
  kind: string;
  name: string;
  latestRevision: { revisionId: string; revisionNo: number; label: string } | null;
  usedByShots: Array<{ shotId: string; shotNo: number; role: string }>;
}

/**
 * Assets with their latest revision and the scoped shots that reference them. A shot outside the
 * scope never shows up as a usage, and asset ids requested by the model are validated against the
 * project before being read.
 */
export async function listScopedAssets(
  db: DbExecutor,
  input: { projectId: string; scope: ShotScopeRecord; kind?: string; assetIds?: string[]; shotIds?: string[]; limit?: number },
): Promise<ScopedAssetSummary[]> {
  const limit = input.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  if (input.kind !== undefined && !['character', 'costume', 'scene', 'prop'].includes(input.kind)) {
    throw new DomainError('VALIDATION_FAILED', 'unknown asset kind', { kind: input.kind });
  }
  const params: unknown[] = [input.projectId];
  let where = 'WHERE a.project_id = ?';
  if (input.kind !== undefined) { where += ' AND a.kind = ?'; params.push(input.kind); }
  if (input.assetIds && input.assetIds.length > 0) {
    const ids = [...new Set(input.assetIds)].slice(0, MAX_SCOPED_SHOTS);
    where += ' AND a.id IN (' + ids.map(() => '?').join(', ') + ')';
    params.push(...ids);
  }
  const rows = await db.query<{ id: string; kind: string; name: string }>(
    'SELECT a.id, a.kind, a.name FROM asset a ' + where + ' ORDER BY a.created_at ASC, a.id ASC LIMIT ?',
    [...params, limit],
  );
  if (rows.rows.length === 0) return [];
  const assetIds = rows.rows.map((r) => r.id);
  const placeholders = assetIds.map(() => '?').join(', ');
  const revisions = await db.query<{ id: string; asset_id: string; revision_no: number | string; label: string }>(
    'SELECT id, asset_id, revision_no, label FROM asset_revision WHERE asset_id IN (' + placeholders + ') ORDER BY asset_id ASC, revision_no ASC',
    assetIds,
  );
  const latest = new Map<string, ScopedAssetSummary['latestRevision']>();
  for (const rev of revisions.rows) {
    const existing = latest.get(rev.asset_id);
    const no = toNumber(rev.revision_no);
    if (!existing || no >= existing.revisionNo) {
      latest.set(rev.asset_id, { revisionId: rev.id, revisionNo: no, label: rev.label });
    }
  }
  const scoped = qualifiedScopeClause(input.scope, 's');
  const usageParams: unknown[] = [input.projectId, ...assetIds];
  let usageSql =
    'SELECT b.shot_id, b.role, s.shot_no, r.asset_id ' +
    'FROM shot_binding b JOIN shot s ON s.id = b.shot_id JOIN asset_revision r ON r.id = b.asset_revision_id ' +
    'WHERE b.project_id = ? AND r.asset_id IN (' + assetIds.map(() => '?').join(', ') + ')' + scoped.clause;
  usageParams.push(...scoped.params);
  if (input.shotIds && input.shotIds.length > 0) {
    const wanted = [...new Set(input.shotIds)].slice(0, MAX_SCOPED_SHOTS);
    usageSql += ' AND s.id IN (' + wanted.map(() => '?').join(', ') + ')';
    usageParams.push(...wanted);
  }
  usageSql += ' ORDER BY s.shot_no ASC, b.role ASC';
  const usage = await db.query<{ shot_id: string; shot_no: number | string; role: string; asset_id: string }>(usageSql, usageParams);
  const usedBy = new Map<string, ScopedAssetSummary['usedByShots']>();
  for (const u of usage.rows) {
    const list = usedBy.get(u.asset_id) ?? [];
    if (!list.some((x) => x.shotId === u.shot_id && x.role === u.role)) {
      list.push({ shotId: u.shot_id, shotNo: toNumber(u.shot_no), role: u.role });
    }
    usedBy.set(u.asset_id, list);
  }
  return rows.rows.map((r) => ({
    assetId: r.id, kind: r.kind, name: r.name,
    latestRevision: latest.get(r.id) ?? null,
    usedByShots: usedBy.get(r.id) ?? [],
  }));
}

