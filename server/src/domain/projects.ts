import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import { DomainError } from './errors.js';
import type { Actor, InstanceRole } from './identity.js';

/**
 * P1-02 project roles, permission checks, project-scoped events and private files.
 *
 * Project roles: owner (manage members, budget ledger corrections, reconcile), editor (write
 * content, confirm quotes within budget, download project files), reviewer (read events and
 * metadata only; no content writes, no generation, no original downloads).
 * Instance administrators never get implicit project access; only an explicit membership grants
 * it. The single documented exception is member management, which an instance administrator may
 * also perform (product.md: 实例管理员 manages 成员).
 */

export const PROJECT_ROLES = ['owner', 'editor', 'reviewer'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export type ProjectPermission =
  | 'read'
  | 'content_write'
  | 'review_write'
  | 'budget_view'
  | 'budget_confirm'
  | 'budget_manage'
  | 'member_manage'
  | 'job_reconcile'
  | 'file_download'
  | 'file_download_original';

// Reviewer may read project metadata and preview proxy samples, never write, generate or download originals.
const ROLE_PERMISSIONS: Record<ProjectRole, readonly ProjectPermission[]> = {
  owner: ['read', 'content_write', 'review_write', 'budget_view', 'budget_confirm', 'budget_manage', 'member_manage', 'job_reconcile', 'file_download', 'file_download_original'],
  editor: ['read', 'content_write', 'review_write', 'budget_view', 'budget_confirm', 'file_download', 'file_download_original'],
  reviewer: ['read', 'review_write', 'file_download'],
};

export const MAX_FILE_BYTES = 4 * 1024 * 1024;

export interface ProjectMemberRecord {
  projectId: string;
  userId: string;
  username: string;
  displayName: string;
  role: ProjectRole;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectEventRecord {
  id: string;
  projectId: string;
  type: string;
  actorUserId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ProjectFileRecord {
  id: string;
  projectId: string;
  name: string;
  mediaKind: 'original' | 'proxy';
  contentType: string;
  byteSize: number;
  checksum: string;
  createdBy: string | null;
  createdAt: string;
}

export interface ProjectFileContent extends ProjectFileRecord {
  content: Uint8Array;
}

interface MemberRow {
  project_id: string;
  user_id: string;
  role: string;
  created_at: string | Date;
  updated_at: string | Date;
  username?: string;
  display_name?: string;
}

interface EventRow {
  id: string | number | bigint;
  project_id: string;
  type: string;
  actor_user_id: string | null;
  payload: unknown;
  created_at: string | Date;
}

interface FileRow {
  id: string;
  project_id: string;
  name: string;
  media_kind: string;
  content_type: string;
  content: Uint8Array | string | null;
  storage_key: string | null;
  byte_size: number | string;
  checksum: string;
  created_by: string | null;
  created_at: string | Date;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function iso(value: string | Date): string;
function iso(value: string | Date | null | undefined): string | null;
function iso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function parsePayload(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function mapMember(row: MemberRow): ProjectMemberRecord {
  return {
    projectId: row.project_id,
    userId: row.user_id,
    username: row.username ?? '',
    displayName: row.display_name ?? '',
    role: row.role as ProjectRole,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapEvent(row: EventRow): ProjectEventRecord {
  return {
    id: String(row.id),
    projectId: row.project_id,
    type: row.type,
    actorUserId: row.actor_user_id,
    payload: parsePayload(row.payload),
    createdAt: iso(row.created_at),
  };
}

function mapFile(row: Omit<FileRow, 'content'>): ProjectFileRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    mediaKind: row.media_kind as ProjectFileRecord['mediaKind'],
    contentType: row.content_type,
    byteSize: toNumber(row.byte_size),
    checksum: row.checksum,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
  };
}

export function roleAllows(role: ProjectRole, permission: ProjectPermission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function permissionsForRole(role: ProjectRole): readonly ProjectPermission[] {
  return ROLE_PERMISSIONS[role];
}

export async function requireProjectExists(db: DbExecutor, projectId: string): Promise<void> {
  if (!nonEmpty(projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const found = await db.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [projectId]);
  if (found.rows.length === 0) throw new DomainError('NOT_FOUND', 'project not found', { projectId });
}

export async function getProjectRole(db: DbExecutor, projectId: string, userId: string): Promise<ProjectRole | null> {
  const found = await db.query<{ role: string }>('SELECT role FROM project_member WHERE project_id = ? AND user_id = ?', [projectId, userId]);
  const role = found.rows[0]?.role;
  return role === 'owner' || role === 'editor' || role === 'reviewer' ? role : null;
}

/**
 * Checks project membership and permission. Ordering matters for isolation: an unknown project
 * is 404; a non-member of an existing project is 403 (the project's existence is not hidden
 * from an authenticated actor beyond the standard envelope, but no data is returned); a member
 * without the permission is 403. Member management also accepts an instance administrator.
 */
export async function requireProjectPermission(
  db: DbExecutor,
  actor: Actor,
  projectId: string,
  permission: ProjectPermission,
  options: { allowInstanceAdmin?: boolean } = {},
): Promise<ProjectRole | null> {
  await requireProjectExists(db, projectId);
  if (options.allowInstanceAdmin === true && actor.instanceRole === 'admin') return null;
  const role = await getProjectRole(db, projectId, actor.userId);
  if (!role) throw new DomainError('FORBIDDEN', 'not a member of this project', { projectId });
  if (!roleAllows(role, permission)) {
    throw new DomainError('FORBIDDEN', 'project role ' + role + ' cannot ' + permission, { projectId, role });
  }
  return role;
}

/** Lists only the projects the actor is a member of (default private per project). */
export async function listAccessibleProjects(
  db: DbExecutor,
  actor: Actor,
): Promise<Array<{ id: string; name: string; template: string; aspect: string; status: string; budgetLimit: number; egressPolicy: string; policyVersion: number; role: ProjectRole; workspaceRoot: string | null; createdAt: string; updatedAt: string }>> {
  const rows = await db.query<{
    id: string; name: string; template: string; aspect: string; status: string; budget_limit: number | string;
    egress_policy: string; policy_version: number | string; workspace_root?: string | null;
    role: string; created_at: string | Date; updated_at: string | Date;
  }>(
    'SELECT p.id, p.name, p.template, p.aspect, p.status, p.budget_limit, p.egress_policy, p.policy_version, p.workspace_root, m.role, p.created_at, p.updated_at ' +
      'FROM project p JOIN project_member m ON m.project_id = p.id WHERE m.user_id = ? ORDER BY p.created_at DESC, p.id DESC',
    [actor.userId],
  );
  return rows.rows.map((row) => ({
    id: row.id,
    name: row.name,
    template: row.template,
    aspect: row.aspect,
    status: row.status,
    budgetLimit: toNumber(row.budget_limit),
    egressPolicy: row.egress_policy,
    policyVersion: toNumber(row.policy_version),
    role: row.role as ProjectRole,
    workspaceRoot: row.workspace_root ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }));
}

export async function updateProjectWorkspaceRoot(
  db: Database,
  actor: Actor,
  projectId: string,
  workspaceRoot: string | null,
): Promise<{ id: string; workspaceRoot: string | null }> {
  await requireProjectPermission(db, actor, projectId, 'member_manage', { allowInstanceAdmin: true });
  let stored: string | null = null;
  if (workspaceRoot !== null && String(workspaceRoot).trim() !== '') {
    const { ensureWorkspaceRoot } = await import('./project-fs.js');
    stored = await ensureWorkspaceRoot(workspaceRoot);
  }
  await db.query('UPDATE project SET workspace_root = ?, updated_at = ? WHERE id = ?', [stored, new Date().toISOString(), projectId]);
  return { id: projectId, workspaceRoot: stored };
}

export async function readProjectWorkspaceRoot(db: DbExecutor, projectId: string): Promise<string | null> {
  const r = await db.query<{ workspace_root: string | null }>('SELECT workspace_root FROM project WHERE id = ?', [projectId]);
  return r.rows[0]?.workspace_root ?? null;
}

/** Creates a private project and makes the creator its owner in the same transaction. */
export async function createProject(
  db: Database,
  actor: Actor,
  input: { id?: string; name: string; template?: string; aspect?: string; budgetLimit?: number; egressPolicy?: string; workspaceRoot?: string | null; now?: Date },
): Promise<{ id: string; name: string; template: string; aspect: string; status: string; budgetLimit: number; egressPolicy: string; policyVersion: number; role: ProjectRole; workspaceRoot: string | null; createdAt: string; updatedAt: string }> {
  if (!nonEmpty(input.name)) throw new DomainError('VALIDATION_FAILED', 'name is required');
  const template = input.template ?? 'brand_film';
  if (template !== 'comic_drama' && template !== 'live_drama' && template !== 'brand_film') {
    throw new DomainError('VALIDATION_FAILED', 'template must be comic_drama, live_drama or brand_film');
  }
  const aspect = input.aspect ?? '16:9';
  const budgetLimit = input.budgetLimit ?? 0;
  if (!Number.isSafeInteger(budgetLimit) || budgetLimit < 0) {
    throw new DomainError('VALIDATION_FAILED', 'budgetLimit must be a non-negative integer');
  }
  const egressPolicy = input.egressPolicy ?? 'external_allowed';
  if (egressPolicy !== 'external_allowed' && egressPolicy !== 'internal_only') {
    throw new DomainError('VALIDATION_FAILED', 'egressPolicy must be external_allowed or internal_only');
  }
  const policyVersion = 1;
  const nowIso = (input.now ?? new Date()).toISOString();
  const projectId = input.id ?? randomUUID();
  let workspaceRoot: string | null = null;
  if (input.workspaceRoot !== undefined && input.workspaceRoot !== null && String(input.workspaceRoot).trim() !== '') {
    const { ensureWorkspaceRoot } = await import('./project-fs.js');
    workspaceRoot = await ensureWorkspaceRoot(String(input.workspaceRoot));
  }
  return db.transaction(async (tx) => {
    const exists = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?', [projectId]);
    if (exists.rows[0]) throw new DomainError('CONFLICT', 'project id already exists', { projectId });
    await tx.query(
      'INSERT INTO project (id, name, template, aspect, budget_limit, egress_policy, policy_version, workspace_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [projectId, input.name.trim(), template, aspect, budgetLimit, egressPolicy, policyVersion, workspaceRoot, nowIso, nowIso],
    );
    await tx.query("INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?)", [
      projectId,
      actor.userId,
      nowIso,
      nowIso,
    ]);
    await tx.query(
      'INSERT INTO project_policy_revision (project_id, policy_version, egress_policy, actor_user_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [projectId, policyVersion, egressPolicy, actor.userId, 'initial', nowIso],
    );
    await appendProjectEvent(tx, { projectId, type: 'project.created', actorUserId: actor.userId, payload: { name: input.name.trim(), template, egressPolicy }, now: new Date(nowIso) });
    return { id: projectId, name: input.name.trim(), template, aspect, status: 'active', budgetLimit, egressPolicy, policyVersion, role: 'owner' as const, workspaceRoot, createdAt: nowIso, updatedAt: nowIso };
  });
}

/** Optional helper used by tests and future features: direct project creation without actor. */
export async function createProjectRecord(
  db: DbExecutor,
  input: { id: string; name: string; template?: string; aspect?: string; budgetLimit?: number; ownerUserId?: string; now?: Date },
): Promise<void> {
  const template = input.template ?? 'brand_film';
  await db.query('INSERT INTO project (id, name, template, aspect, budget_limit) VALUES (?, ?, ?, ?, ?)', [
    input.id,
    input.name,
    template,
    input.aspect ?? '16:9',
    input.budgetLimit ?? 0,
  ]);
  if (input.ownerUserId) {
    await db.query("INSERT INTO project_member (project_id, user_id, role) VALUES (?, ?, 'owner')", [input.id, input.ownerUserId]);
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.query(
    'INSERT INTO project_policy_revision (project_id, policy_version, egress_policy, actor_user_id, note, created_at) VALUES (?, 1, ?, ?, ?, ?)',
    [input.id, 'external_allowed', input.ownerUserId ?? null, 'initial', nowIso],
  );
}

export async function listProjectMembers(db: DbExecutor, projectId: string): Promise<ProjectMemberRecord[]> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<MemberRow>(
    'SELECT m.*, u.username AS username, u.display_name AS display_name FROM project_member m JOIN app_user u ON u.id = m.user_id ' +
      'WHERE m.project_id = ? ORDER BY m.created_at ASC, m.user_id ASC',
    [projectId],
  );
  return rows.rows.map(mapMember);
}

async function ownerCount(tx: DbExecutor, projectId: string): Promise<number> {
  const row = await tx.query<{ n: number | string }>("SELECT COUNT(*) AS n FROM project_member WHERE project_id = ? AND role = 'owner'", [projectId]);
  return toNumber(row.rows[0]?.n ?? 0);
}

async function readMember(tx: DbExecutor, projectId: string, userId: string): Promise<MemberRow | null> {
  const rows = await tx.query<MemberRow>(
    'SELECT m.*, u.username AS username, u.display_name AS display_name FROM project_member m JOIN app_user u ON u.id = m.user_id ' +
      'WHERE m.project_id = ? AND m.user_id = ?',
    [projectId, userId],
  );
  return rows.rows[0] ?? null;
}

function parseProjectRole(value: unknown): ProjectRole {
  if (value === 'owner' || value === 'editor' || value === 'reviewer') return value;
  throw new DomainError('VALIDATION_FAILED', 'role must be owner, editor or reviewer');
}

/**
 * Adds a member or changes an existing member's role. The check and write share one
 * transaction, and PostgreSQL locks the project row first so two concurrent owner demotions
 * cannot both pass the "at least one owner" check. Removing or demoting the last owner is 409.
 */
export async function putProjectMember(
  db: Database,
  input: { projectId: string; userId: string; role: ProjectRole; actorUserId?: string; now?: Date },
): Promise<{ member: ProjectMemberRecord; created: boolean }> {
  if (!nonEmpty(input.projectId) || !nonEmpty(input.userId)) throw new DomainError('VALIDATION_FAILED', 'projectId and userId are required');
  const role = parseProjectRole(input.role);
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?' + lock, [input.projectId]);
    if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    const user = await tx.query<{ id: string }>('SELECT id FROM app_user WHERE id = ?', [input.userId]);
    if (!user.rows[0]) throw new DomainError('NOT_FOUND', 'user not found', { userId: input.userId });
    const existing = await readMember(tx, input.projectId, input.userId);
    if (existing && existing.role === 'owner' && role !== 'owner' && (await ownerCount(tx, input.projectId)) <= 1) {
      throw new DomainError('CONFLICT', 'project must keep at least one owner', { code: 'LAST_OWNER' });
    }
    if (existing) {
      if (existing.role !== role) {
        await tx.query('UPDATE project_member SET role = ?, updated_at = ? WHERE project_id = ? AND user_id = ?', [role, nowIso, input.projectId, input.userId]);
        await appendProjectEvent(tx, {
          projectId: input.projectId,
          type: 'member.role_changed',
          actorUserId: input.actorUserId ?? null,
          payload: { userId: input.userId, from: existing.role, to: role },
          now: new Date(nowIso),
        });
      }
      return { member: mapMember((await readMember(tx, input.projectId, input.userId)) as MemberRow), created: false };
    }
    await tx.query('INSERT INTO project_member (project_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [
      input.projectId,
      input.userId,
      role,
      nowIso,
      nowIso,
    ]);
    await appendProjectEvent(tx, {
      projectId: input.projectId,
      type: 'member.added',
      actorUserId: input.actorUserId ?? null,
      payload: { userId: input.userId, role },
      now: new Date(nowIso),
    });
    return { member: mapMember((await readMember(tx, input.projectId, input.userId)) as MemberRow), created: true };
  });
}

/** Removes a member. Removing the last owner is 409; removing a non-member is 404. */
export async function removeProjectMember(
  db: Database,
  input: { projectId: string; userId: string; actorUserId?: string; now?: Date },
): Promise<void> {
  if (!nonEmpty(input.projectId) || !nonEmpty(input.userId)) throw new DomainError('VALIDATION_FAILED', 'projectId and userId are required');
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.transaction(async (tx) => {
    const lock = db.kind === 'postgres' ? ' FOR UPDATE' : '';
    const project = await tx.query<{ id: string }>('SELECT id FROM project WHERE id = ?' + lock, [input.projectId]);
    if (!project.rows[0]) throw new DomainError('NOT_FOUND', 'project not found', { projectId: input.projectId });
    const existing = await readMember(tx, input.projectId, input.userId);
    if (!existing) throw new DomainError('NOT_FOUND', 'project member not found', { projectId: input.projectId, userId: input.userId });
    if (existing.role === 'owner' && (await ownerCount(tx, input.projectId)) <= 1) {
      throw new DomainError('CONFLICT', 'project must keep at least one owner', { code: 'LAST_OWNER' });
    }
    await tx.query('DELETE FROM project_member WHERE project_id = ? AND user_id = ?', [input.projectId, input.userId]);
    await appendProjectEvent(tx, {
      projectId: input.projectId,
      type: 'member.removed',
      actorUserId: input.actorUserId ?? null,
      payload: { userId: input.userId, role: existing.role },
      now: new Date(nowIso),
    });
  });
}

/** Appends one project-scoped event in the caller's transaction. */
export async function appendProjectEvent(
  tx: DbExecutor,
  input: { projectId: string; type: string; actorUserId?: string | null; payload?: Record<string, unknown>; now?: Date },
): Promise<string> {
  if (!nonEmpty(input.type)) throw new DomainError('VALIDATION_FAILED', 'event type is required');
  const created = await tx.query<{ id: string | number | bigint }>(
    'INSERT INTO project_event (project_id, type, actor_user_id, payload, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
    [input.projectId, input.type, input.actorUserId ?? null, JSON.stringify(input.payload ?? {}), (input.now ?? new Date()).toISOString()],
  );
  return String(created.rows[0]?.id ?? '');
}

/** Project-scoped cursor-paginated event feed; only members with read permission may subscribe. */
export async function listProjectEvents(
  db: DbExecutor,
  input: { projectId: string; after?: string; limit?: number },
): Promise<{ events: ProjectEventRecord[]; nextCursor: string | null }> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 200');
  }
  await requireProjectExists(db, input.projectId);
  let afterId = 0;
  if (input.after !== undefined) {
    if (!/^[0-9]{1,18}$/.test(input.after)) throw new DomainError('VALIDATION_FAILED', 'after must be an event cursor');
    afterId = Number.parseInt(input.after, 10);
  }
  const rows = await db.query<EventRow>(
    'SELECT * FROM project_event WHERE project_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
    [input.projectId, afterId, limit + 1],
  );
  const page = rows.rows.slice(0, limit);
  const nextCursor = rows.rows.length > limit ? String(page[page.length - 1]?.id ?? 0) : null;
  return { events: page.map(mapEvent), nextCursor };
}

function parseMediaKind(value: unknown): ProjectFileRecord['mediaKind'] {
  if (value === 'original' || value === 'proxy') return value;
  throw new DomainError('VALIDATION_FAILED', 'mediaKind must be original or proxy');
}

/** Finds the storage key and metadata of a project file (no bytes read). */
export async function getProjectFileStorage(db: DbExecutor, projectId: string, fileId: string): Promise<{ file: ProjectFileRecord; storageKey: string | null }> {
  const rows = await db.query<FileRow>('SELECT * FROM project_file WHERE id = ? AND project_id = ?', [fileId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'file not found', { fileId });
  return { file: mapFile(row), storageKey: row.storage_key ?? null };
}

/** Stores private project file bytes (immutable; there is no overwrite route). Inline files are capped at 4 MiB; larger uploads go through the media store. */
export async function createProjectFile(
  db: Database,
  actor: Actor,
  input: { projectId: string; name: string; mediaKind: 'original' | 'proxy'; contentType: string; content: Uint8Array; now?: Date },
): Promise<ProjectFileRecord> {
  if (!nonEmpty(input.name) || input.name.trim().length > 200) throw new DomainError('VALIDATION_FAILED', 'name is required (max 200 chars)');
  if (!nonEmpty(input.contentType)) throw new DomainError('VALIDATION_FAILED', 'contentType is required');
  const mediaKind = parseMediaKind(input.mediaKind);
  if (!(input.content instanceof Uint8Array)) throw new DomainError('VALIDATION_FAILED', 'content must be bytes (base64 in JSON)');
  if (input.content.byteLength > MAX_FILE_BYTES) {
    throw new DomainError('VALIDATION_FAILED', 'file exceeds the maximum size', { maxBytes: MAX_FILE_BYTES, actualBytes: input.content.byteLength });
  }
  const checksum = createHash('sha256').update(input.content).digest('hex');
  const nowIso = (input.now ?? new Date()).toISOString();
  return db.transaction(async (tx) => {
    await requireProjectExists(tx, input.projectId);
    const id = randomUUID();
    await tx.query(
      'INSERT INTO project_file (id, project_id, name, media_kind, content_type, content, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, input.projectId, input.name.trim(), mediaKind, input.contentType, Buffer.from(input.content), input.content.byteLength, checksum, actor.userId, nowIso],
    );
    await appendProjectEvent(tx, {
      projectId: input.projectId,
      type: 'file.created',
      actorUserId: actor.userId,
      payload: { fileId: id, name: input.name.trim(), mediaKind, byteSize: input.content.byteLength, checksum },
      now: new Date(nowIso),
    });
    const created = await tx.query<FileRow>('SELECT id, project_id, name, media_kind, content_type, byte_size, checksum, created_by, created_at FROM project_file WHERE id = ?', [id]);
    return mapFile(created.rows[0] as Omit<FileRow, 'content'>);
  });
}

export async function listProjectFiles(db: DbExecutor, projectId: string): Promise<ProjectFileRecord[]> {
  await requireProjectExists(db, projectId);
  const rows = await db.query<FileRow>(
    'SELECT id, project_id, name, media_kind, content_type, byte_size, checksum, created_by, created_at FROM project_file WHERE project_id = ? ORDER BY created_at ASC, id ASC',
    [projectId],
  );
  return rows.rows.map(mapFile);
}

/** Returns a file record plus bytes. Callers must already have checked file_download. */
export async function getProjectFileContent(db: DbExecutor, projectId: string, fileId: string): Promise<ProjectFileContent> {
  const rows = await db.query<FileRow>('SELECT * FROM project_file WHERE id = ? AND project_id = ?', [fileId, projectId]);
  const row = rows.rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 'file not found', { fileId });
  if (row.content === null || row.content === undefined) {
    throw new DomainError('NOT_FOUND', 'file content is not stored inline; read it through the media library', { fileId });
  }
  const raw = row.content;
  const content = raw instanceof Uint8Array ? raw : Buffer.from(raw, 'utf8');
  return { ...mapFile(row), content: new Uint8Array(content) };
}
