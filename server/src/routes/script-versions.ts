import type { FastifyInstance } from 'fastify';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from '../domain/identity.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import { createScriptRevision, getScriptRevision, listScriptRevisions, type ScriptRevisionRecord } from '../domain/content.js';

interface DiffRow {
  kind: 'same' | 'changed' | 'added' | 'removed';
  paragraphId: string; beforeOrdinal: number | null; afterOrdinal: number | null;
  beforeText: string; afterText: string;
}

function diffParagraphs(
  base: ScriptRevisionRecord['paragraphs'],
  target: ScriptRevisionRecord['paragraphs'],
): DiffRow[] {
  const rows: DiffRow[] = [];
  const baseById = new Map(base.map((p) => [p.paragraphId, p]));
  const usedBase = new Set<string>();
  const usedTarget = new Set<string>();
  for (const t of target) {
    const b = baseById.get(t.paragraphId);
    if (!b) continue;
    usedBase.add(b.paragraphId); usedTarget.add(t.paragraphId);
    rows.push({ kind: b.text === t.text ? 'same' : 'changed', paragraphId: t.paragraphId, beforeOrdinal: b.ordinal, afterOrdinal: t.ordinal, beforeText: b.text, afterText: t.text });
  }
  const restBase = base.filter((b) => !usedBase.has(b.paragraphId)).sort((a, b) => a.ordinal - b.ordinal);
  const restTarget = target.filter((t) => !usedTarget.has(t.paragraphId)).sort((a, b) => a.ordinal - b.ordinal);
  const pairCount = Math.min(restBase.length, restTarget.length);
  for (let i = 0; i < pairCount; i += 1) {
    const b = restBase[i]!; const t = restTarget[i]!;
    rows.push({ kind: b.text === t.text ? 'same' : 'changed', paragraphId: t.paragraphId, beforeOrdinal: b.ordinal, afterOrdinal: t.ordinal, beforeText: b.text, afterText: t.text });
  }
  for (let i = pairCount; i < restBase.length; i += 1) {
    const b = restBase[i]!;
    rows.push({ kind: 'removed', paragraphId: b.paragraphId, beforeOrdinal: b.ordinal, afterOrdinal: null, beforeText: b.text, afterText: '' });
  }
  for (let i = pairCount; i < restTarget.length; i += 1) {
    const t = restTarget[i]!;
    rows.push({ kind: 'added', paragraphId: t.paragraphId, beforeOrdinal: null, afterOrdinal: t.ordinal, beforeText: '', afterText: t.text });
  }
  const orderKey = new Map<string, number>();
  target.forEach((t, i) => orderKey.set(t.paragraphId, i));
  base.forEach((b, i) => { if (!orderKey.has(b.paragraphId)) orderKey.set(b.paragraphId, target.length + i); });
  rows.sort((a, b) => (orderKey.get(a.paragraphId) ?? 0) - (orderKey.get(b.paragraphId) ?? 0));
  return rows;
}

function diffSummary(rows: DiffRow[]): { added: number; removed: number; changed: number; same: number } {
  const out = { added: 0, removed: 0, changed: 0, same: 0 };
  for (const r of rows) out[r.kind] += 1;
  return out;
}

async function compareScriptRevisions(
  db: DbExecutor, actor: Actor, projectId: string, revisionId: string, againstRevisionId: string,
): Promise<{ base: ScriptRevisionRecord; target: ScriptRevisionRecord; rows: DiffRow[]; summary: { added: number; removed: number; changed: number; same: number } }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const target = await getScriptRevision(db, projectId, revisionId);
  const base = await getScriptRevision(db, projectId, againstRevisionId);
  if (base.episodeId !== target.episodeId) {
    throw new DomainError('VALIDATION_FAILED', '只能比较同一剧集内的剧本版本', { code: 'SCRIPT_EPISODE_MISMATCH', baseEpisodeId: base.episodeId, targetEpisodeId: target.episodeId });
  }
  const rows = diffParagraphs(base.paragraphs, target.paragraphs);
  return { base, target, rows, summary: diffSummary(rows) };
}

/** Restoring an old script revision appends a NEW revision (append-only history is never rewritten). */
async function restoreScriptRevision(db: Database, actor: Actor, projectId: string, revisionId: string): Promise<ScriptRevisionRecord> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const source = await getScriptRevision(db, projectId, revisionId);
  const existing = await listScriptRevisions(db, projectId, source.episodeId);
  const latest = existing[existing.length - 1];
  return createScriptRevision(db, actor, {
    projectId, episodeId: source.episodeId,
    ...(latest ? { parentRevisionId: latest.id } : {}),
    title: (source.title || '编剧稿') + '（恢复自 R' + source.revisionNo + '）',
    summary: '恢复自 R' + source.revisionNo + '：' + (source.summary || source.title || ''),
    paragraphs: source.paragraphs.map((p) => ({ paragraphId: p.paragraphId, text: p.text })),
  });
}

/**
 * Script version compare & restore routes:
 * - GET  /v1/projects/:projectId/script-revisions/:revisionId/compare?againstRevisionId=   paragraph diff
 * - POST /v1/projects/:projectId/script-revisions/:revisionId/restore                       append a restored revision
 */
export function registerScriptVersionRoutes(app: FastifyInstance, database: Database): void {
  app.get('/v1/projects/:projectId/script-revisions/:revisionId/compare', async (request) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    const query = request.query as Record<string, unknown>;
    const against = typeof query.againstRevisionId === 'string' && query.againstRevisionId.trim() ? query.againstRevisionId.trim() : null;
    if (!against) throw new DomainError('VALIDATION_FAILED', 'againstRevisionId is required');
    return compareScriptRevisions(database, actor, projectId, revisionId, against);
  });

  app.post('/v1/projects/:projectId/script-revisions/:revisionId/restore', async (request, reply) => {
    const actor = requireActor(request);
    const { projectId, revisionId } = request.params as { projectId: string; revisionId: string };
    const created = await restoreScriptRevision(database, actor, projectId, revisionId);
    reply.code(201);
    return created;
  });
}
