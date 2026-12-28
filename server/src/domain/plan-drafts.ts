import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import {
  DRAFT_KINDS,
  DRAFT_OUTCOMES,
  LOCKED_SPAN_KINDS,
  MAX_RAW_DRAFT_LENGTH,
  PLAN_SCHEMA_VERSION,
  checkLockedFacts,
  checkLockedSpans,
  type DraftIssue,
  type DraftKind,
  type DraftOutcome,
  type LockedFactInput,
  type LockedSpanInput,
  type LockedSpanKind,
} from './plan-schema.js';

/**
 * P2-02 persistence for server-owned locked content and the append-only draft attempt log.
 *
 * - Locked spans and locked facts are derived from stored project data (paragraph ranges and
 *   confirmed copy). They are append-only: changing a lock adds a new record.
 * - Every draft attempt, accepted or rejected, is written to agent_draft_attempt. Rejected drafts
 *   keep their raw payload and repair hints; they never enter conversation_plan, so a broken
 *   draft can never supersede a valid earlier one.
 */

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function hashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface LockedSpanRecord {
  id: string;
  projectId: string;
  revisionId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
  kind: LockedSpanKind;
  excerpt: string;
  contentHash: string;
  note: string;
  createdBy: string | null;
  createdAt: string;
}

export interface LockedFactRecord {
  id: string;
  projectId: string;
  label: string;
  value: string;
  contentHash: string;
  source: string;
  createdBy: string | null;
  createdAt: string;
}

export interface DraftAttemptRecord {
  id: string;
  conversationId: string | null;
  turnId: string | null;
  projectId: string | null;
  actorUserId: string | null;
  toolName: string;
  kind: DraftKind;
  schemaVersion: string;
  outcome: DraftOutcome;
  rawDraft: string;
  issues: DraftIssue[];
  repairHints: string[];
  planId: string | null;
  createdAt: string;
}

interface SpanRow {
  id: string; project_id: string; revision_id: string; paragraph_id: string;
  start_offset: number | string; end_offset: number | string; kind: string; excerpt: string;
  content_hash: string; note: string; created_by: string | null; created_at: string | Date;
}
interface FactRow {
  id: string; project_id: string; label: string; value: string; content_hash: string;
  source: string; created_by: string | null; created_at: string | Date;
}
interface AttemptRow {
  id: string; conversation_id: string | null; turn_id: string | null; project_id: string | null;
  actor_user_id: string | null; tool_name: string; kind: string; schema_version: string;
  outcome: string; raw_draft: string; issues: unknown; repair_hints: unknown; plan_id: string | null;
  created_at: string | Date;
}

function iso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

function mapSpan(row: SpanRow): LockedSpanRecord {
  return {
    id: row.id, projectId: row.project_id, revisionId: row.revision_id, paragraphId: row.paragraph_id,
    startOffset: toNumber(row.start_offset), endOffset: toNumber(row.end_offset),
    kind: row.kind as LockedSpanKind, excerpt: row.excerpt, contentHash: row.content_hash,
    note: row.note, createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

function mapFact(row: FactRow): LockedFactRecord {
  return {
    id: row.id, projectId: row.project_id, label: row.label, value: row.value,
    contentHash: row.content_hash, source: row.source, createdBy: row.created_by, createdAt: iso(row.created_at),
  };
}

function mapAttempt(row: AttemptRow): DraftAttemptRecord {
  return {
    id: row.id, conversationId: row.conversation_id, turnId: row.turn_id, projectId: row.project_id,
    actorUserId: row.actor_user_id, toolName: row.tool_name, kind: row.kind as DraftKind,
    schemaVersion: row.schema_version, outcome: row.outcome as DraftOutcome, rawDraft: row.raw_draft,
    issues: parseJsonArray(row.issues) as DraftIssue[],
    repairHints: parseJsonArray(row.repair_hints).filter((h): h is string => typeof h === 'string'),
    planId: row.plan_id, createdAt: iso(row.created_at),
  };
}

// ---------- locked spans ----------

export interface CreateLockedSpanInput {
  projectId: string;
  revisionId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
  kind: LockedSpanKind;
  /** Optional assertion: when given it must equal the stored paragraph slice at the range. */
  excerpt?: string;
  note?: string;
  now?: Date;
}

/**
 * Locks a range of a stored script paragraph. The excerpt and its hash always come from the
 * stored paragraph, so a caller (or a model) cannot lock invented text.
 */
export async function createLockedSpan(db: Database, actor: Actor, input: CreateLockedSpanInput): Promise<LockedSpanRecord> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  if (!nonEmpty(input.revisionId)) throw new DomainError('VALIDATION_FAILED', 'revisionId is required');
  if (!nonEmpty(input.paragraphId)) throw new DomainError('VALIDATION_FAILED', 'paragraphId is required');
  if (!LOCKED_SPAN_KINDS.includes(input.kind)) throw new DomainError('VALIDATION_FAILED', 'kind must be dialogue, ad_copy or fact');
  if (!Number.isSafeInteger(input.startOffset) || input.startOffset < 0) throw new DomainError('VALIDATION_FAILED', 'startOffset must be a non-negative integer');
  if (!Number.isSafeInteger(input.endOffset) || input.endOffset <= input.startOffset) throw new DomainError('VALIDATION_FAILED', 'endOffset must be greater than startOffset');
  const note = input.note ?? '';
  if (note.length > 2000) throw new DomainError('VALIDATION_FAILED', 'note must be at most 2000 characters');
  await requireProjectPermission(db, actor, input.projectId, 'content_write');

  const paragraph = await db.query<{ text: string; project_id: string }>(
    'SELECT p.text, r.project_id FROM script_paragraph p JOIN script_revision r ON r.id = p.revision_id WHERE p.revision_id = ? AND p.paragraph_id = ?',
    [input.revisionId, input.paragraphId],
  );
  const row = paragraph.rows[0];
  if (!row || row.project_id !== input.projectId) {
    throw new DomainError('NOT_FOUND', 'script paragraph not found in this project', { code: 'PARAGRAPH_NOT_FOUND', revisionId: input.revisionId, paragraphId: input.paragraphId });
  }
  if (input.endOffset > row.text.length) {
    throw new DomainError('VALIDATION_FAILED', 'locked range exceeds the paragraph length', { code: 'LOCK_RANGE_OUT_OF_BOUNDS', length: row.text.length });
  }
  const excerpt = row.text.slice(input.startOffset, input.endOffset);
  if (excerpt.trim().length === 0) throw new DomainError('VALIDATION_FAILED', 'locked range selects blank text', { code: 'LOCK_RANGE_BLANK' });
  if (typeof input.excerpt === 'string' && input.excerpt !== excerpt) {
    throw new DomainError('VALIDATION_FAILED', 'excerpt must match the stored paragraph slice', { code: 'LOCK_EXCERPT_MISMATCH', expected: excerpt });
  }
  const id = 'lks_' + randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.query(
    'INSERT INTO plan_locked_span (id, project_id, revision_id, paragraph_id, start_offset, end_offset, kind, excerpt, content_hash, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, input.projectId, input.revisionId, input.paragraphId, input.startOffset, input.endOffset, input.kind, excerpt, hashOf(excerpt), note, actor.userId, nowIso],
  );
  const inserted = await db.query<SpanRow>('SELECT * FROM plan_locked_span WHERE id = ?', [id]);
  return mapSpan(inserted.rows[0]!);
}

export async function listLockedSpans(db: DbExecutor, actor: Actor, projectId: string, revisionId?: string): Promise<LockedSpanRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rows = revisionId
    ? await db.query<SpanRow>('SELECT * FROM plan_locked_span WHERE project_id = ? AND revision_id = ? ORDER BY created_at ASC, id ASC', [projectId, revisionId])
    : await db.query<SpanRow>('SELECT * FROM plan_locked_span WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  return rows.rows.map(mapSpan);
}

export async function listLockedSpansInternal(db: DbExecutor, projectId: string, revisionId?: string): Promise<LockedSpanRecord[]> {
  const rows = revisionId
    ? await db.query<SpanRow>('SELECT * FROM plan_locked_span WHERE project_id = ? AND revision_id = ? ORDER BY created_at ASC, id ASC', [projectId, revisionId])
    : await db.query<SpanRow>('SELECT * FROM plan_locked_span WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  return rows.rows.map(mapSpan);
}

// ---------- locked facts ----------

export interface CreateLockedFactInput {
  projectId: string;
  label: string;
  value: string;
  source?: string;
  now?: Date;
}

/** Locks a confirmed fact (ad copy, brand claim or canon statement). Value is stored verbatim. */
export async function createLockedFact(db: Database, actor: Actor, input: CreateLockedFactInput): Promise<LockedFactRecord> {
  if (!nonEmpty(input.projectId)) throw new DomainError('VALIDATION_FAILED', 'projectId is required');
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  const value = typeof input.value === 'string' ? input.value : '';
  if (label.length === 0 || label.length > 200) throw new DomainError('VALIDATION_FAILED', 'label must be 1-200 characters');
  if (value.trim().length === 0) throw new DomainError('VALIDATION_FAILED', 'value is required');
  if (typeof input.label !== 'string' || input.label !== label) throw new DomainError('VALIDATION_FAILED', 'label is stored trimmed');
  const source = input.source ?? '';
  if (source.length > 2000) throw new DomainError('VALIDATION_FAILED', 'source must be at most 2000 characters');
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const contentHash = hashOf(value);
  const existing = await db.query<FactRow>('SELECT * FROM plan_locked_fact WHERE project_id = ? AND label = ? AND content_hash = ?', [input.projectId, label, contentHash]);
  if (existing.rows[0]) return mapFact(existing.rows[0]);
  const id = 'lkf_' + randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.query(
    'INSERT INTO plan_locked_fact (id, project_id, label, value, content_hash, source, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, input.projectId, label, value, contentHash, source, actor.userId, nowIso],
  );
  const inserted = await db.query<FactRow>('SELECT * FROM plan_locked_fact WHERE id = ?', [id]);
  return mapFact(inserted.rows[0]!);
}

export async function listLockedFacts(db: DbExecutor, actor: Actor, projectId: string): Promise<LockedFactRecord[]> {
  await requireProjectPermission(db, actor, projectId, 'read');
  return listLockedFactsInternal(db, projectId);
}

export async function listLockedFactsInternal(db: DbExecutor, projectId: string): Promise<LockedFactRecord[]> {
  const rows = await db.query<FactRow>('SELECT * FROM plan_locked_fact WHERE project_id = ? ORDER BY created_at ASC, id ASC', [projectId]);
  return rows.rows.map(mapFact);
}

// ---------- draft attempts (append-only) ----------

export interface RecordDraftAttemptInput {
  conversationId?: string | null;
  turnId?: string | null;
  projectId?: string | null;
  actorUserId?: string | null;
  toolName: string;
  kind: DraftKind;
  schemaVersion?: string;
  outcome: DraftOutcome;
  rawDraft?: string;
  issues?: DraftIssue[];
  repairHints?: string[];
  planId?: string | null;
  now?: Date;
}

/** Appends one draft attempt. Never updates an earlier row. */
export async function recordDraftAttempt(db: Database | DbExecutor, input: RecordDraftAttemptInput): Promise<DraftAttemptRecord> {
  if (!nonEmpty(input.toolName)) throw new DomainError('VALIDATION_FAILED', 'toolName is required');
  if (!DRAFT_KINDS.includes(input.kind)) throw new DomainError('VALIDATION_FAILED', 'unknown draft kind');
  if (!DRAFT_OUTCOMES.includes(input.outcome)) throw new DomainError('VALIDATION_FAILED', 'unknown draft outcome');
  const raw = typeof input.rawDraft === 'string' ? input.rawDraft : '';
  const id = 'dra_' + randomUUID();
  const nowIso = (input.now ?? new Date()).toISOString();
  await db.query(
    'INSERT INTO agent_draft_attempt (id, conversation_id, turn_id, project_id, actor_user_id, tool_name, kind, schema_version, outcome, raw_draft, issues, repair_hints, plan_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      id, input.conversationId ?? null, input.turnId ?? null, input.projectId ?? null, input.actorUserId ?? null,
      input.toolName, input.kind, input.schemaVersion ?? PLAN_SCHEMA_VERSION, input.outcome,
      raw.slice(0, MAX_RAW_DRAFT_LENGTH), JSON.stringify(input.issues ?? []), JSON.stringify(input.repairHints ?? []),
      input.planId ?? null, nowIso,
    ],
  );
  const row = await db.query<AttemptRow>('SELECT * FROM agent_draft_attempt WHERE id = ?', [id]);
  return mapAttempt(row.rows[0]!);
}

export async function listDraftAttempts(
  db: DbExecutor,
  filter: { conversationId?: string; projectId?: string; outcome?: DraftOutcome; limit?: number },
): Promise<DraftAttemptRecord[]> {
  const limit = filter.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new DomainError('VALIDATION_FAILED', 'limit must be an integer between 1 and 500');
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.conversationId) { clauses.push('conversation_id = ?'); params.push(filter.conversationId); }
  if (filter.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId); }
  if (filter.outcome) { clauses.push('outcome = ?'); params.push(filter.outcome); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = await db.query<AttemptRow>('SELECT * FROM agent_draft_attempt' + where + ' ORDER BY created_at ASC, id ASC LIMIT ?', [...params, limit]);
  return rows.rows.map(mapAttempt);
}

// ---------- lock checks shared by tools and the validation endpoint ----------

export function locksAsInput(spans: LockedSpanRecord[], facts: LockedFactRecord[]): { spans: LockedSpanInput[]; facts: LockedFactInput[] } {
  return {
    spans: spans.map((s) => ({
      id: s.id, revisionId: s.revisionId, paragraphId: s.paragraphId, startOffset: s.startOffset,
      endOffset: s.endOffset, kind: s.kind, excerpt: s.excerpt, contentHash: s.contentHash,
    })),
    facts: facts.map((f) => ({ id: f.id, label: f.label, value: f.value, contentHash: f.contentHash })),
  };
}

export { checkLockedFacts, checkLockedSpans };
