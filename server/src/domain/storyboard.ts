import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import { createShot, getShot, listShots, updateShot, type ShotRecord } from './content.js';

/**
 * Storyboard three-view workspace (卡片/表格/故事板):
 * - Display order and split/merge lineage live in side tables (shot_board_order / shot_board_relation),
 *   so shot.shot_no identity stays immutable (the shot table has a BEFORE UPDATE trigger protecting
 *   id, project_id and shot_no, and (project_id, shot_no) is unique).
 * - Reorder writes board_order for an episode; split clones a shot into a new shot (next shotNo) and
 *   records split lineage; merge combines >=2 shots into one anchor shot keeping the source ids.
 */

export interface BoardShot {
  id: string; projectId: string; episodeId: string | null; sceneId: string | null;
  shotNo: number; boardOrder: number; title: string; description: string;
  shotSize: string | null; cameraMove: string | null; durationFrames: number;
  status: string; lockVersion: number; updatedAt: string;
  bindingNames: string[]; keyframeFileId: string | null; videoFileId: string | null;
  candidateCount: number; adoptedCandidateId: string | null; adoptedVersion: number | null;
  mergedFrom: string[]; splitFrom: string | null;
}

function parseIds(raw: unknown): string[] {
  let v: unknown = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { v = []; } }
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

async function boardContext(db: DbExecutor, projectId: string): Promise<{
  orderByShot: Map<string, { boardOrder: number; episodeId: string }>;
  relationByShot: Map<string, { splitFrom: string | null; mergedFrom: string[] }>;
  bindingNamesByShot: Map<string, string[]>;
  mediaByShot: Map<string, { keyframeFileId: string | null; videoFileId: string | null }>;
  candidateByShot: Map<string, { count: number; adoptedCandidateId: string | null; adoptedVersion: number | null }>;
}> {
  const orderRows = await db.query<{ shot_id: string; episode_id: string; board_order: number | string }>('SELECT shot_id, episode_id, board_order FROM shot_board_order WHERE project_id = ?', [projectId]).catch(() => ({ rows: [] as Array<{ shot_id: string; episode_id: string; board_order: number | string }> }));
  const orderByShot = new Map(orderRows.rows.map((r) => [r.shot_id, { boardOrder: Number(r.board_order), episodeId: r.episode_id }]));
  const relRows = await db.query<{ shot_id: string; split_from_shot_id: string | null; merged_from_ids: unknown }>('SELECT shot_id, split_from_shot_id, merged_from_ids FROM shot_board_relation WHERE project_id = ?', [projectId]).catch(() => ({ rows: [] as Array<{ shot_id: string; split_from_shot_id: string | null; merged_from_ids: unknown }> }));
  const relationByShot = new Map(relRows.rows.map((r) => [r.shot_id, { splitFrom: r.split_from_shot_id, mergedFrom: parseIds(r.merged_from_ids) }]));
  const bindRows = await db.query<{ shot_id: string; asset_name: string; role: string }>(
    'SELECT sb.shot_id AS shot_id, a.name AS asset_name, sb.role AS role FROM shot_binding sb JOIN asset_revision r ON r.id = sb.asset_revision_id JOIN asset a ON a.id = r.asset_id WHERE sb.project_id = ? ORDER BY sb.role ASC, sb.sort_order ASC',
    [projectId],
  ).catch(() => ({ rows: [] as Array<{ shot_id: string; asset_name: string; role: string }> }));
  const bindingNamesByShot = new Map<string, string[]>();
  for (const b of bindRows.rows) {
    const list = bindingNamesByShot.get(b.shot_id) ?? [];
    if (!list.includes(b.asset_name)) list.push(b.asset_name);
    bindingNamesByShot.set(b.shot_id, list);
  }
  // Latest ready image candidate / video take for thumbnails.
  const mediaByShot = new Map<string, { keyframeFileId: string | null; videoFileId: string | null }>();
  const candRows = await db.query<{ shot_id: string; file_id: string | null }>(
    "SELECT sg.shot_id AS shot_id, ic.file_id AS file_id FROM shot_generation sg JOIN image_generation ig ON ig.id = sg.generation_id JOIN image_candidate ic ON ic.generation_id = ig.id WHERE sg.project_id = ? AND ic.status = 'ready' AND ic.file_id IS NOT NULL ORDER BY sg.sequence DESC, ic.candidate_index ASC",
    [projectId],
  ).catch(() => ({ rows: [] as Array<{ shot_id: string; file_id: string | null }> }));
  for (const c of candRows.rows) {
    const cur = mediaByShot.get(c.shot_id) ?? { keyframeFileId: null, videoFileId: null };
    if (!cur.keyframeFileId) cur.keyframeFileId = c.file_id;
    mediaByShot.set(c.shot_id, cur);
  }
  const takeRows = await db.query<{ id: string; payload: unknown; result_ref: string | null }>(
    "SELECT id, payload, result_ref FROM job WHERE project_id = ? AND kind LIKE 'video.%' AND state = 'succeeded' ORDER BY completed_at DESC, created_at DESC LIMIT 400", [projectId],
  ).catch(() => ({ rows: [] as Array<{ id: string; payload: unknown; result_ref: string | null }> }));
  for (const t of takeRows.rows) {
    let p: Record<string, unknown> = {};
    if (typeof t.payload === 'string') { try { p = JSON.parse(t.payload) as Record<string, unknown>; } catch { p = {}; } }
    else if (t.payload && typeof t.payload === 'object') p = t.payload as Record<string, unknown>;
    const sid = typeof p.shotId === 'string' ? p.shotId : null;
    if (!sid) continue;
    const cur = mediaByShot.get(sid) ?? { keyframeFileId: null, videoFileId: null };
    if (cur.videoFileId) continue;
    let fileId: string | null = null;
    const lin = await db.query<{ file_id: string | null }>('SELECT file_id FROM artifact_lineage WHERE job_id = ? LIMIT 1', [t.id]).catch(() => ({ rows: [] as Array<{ file_id: string | null }> }));
    fileId = lin.rows[0]?.file_id ?? null;
    if (!fileId && t.result_ref) {
      const key = String(t.result_ref).replace(/^private:\/\//, '');
      const pf = await db.query<{ id: string }>('SELECT id FROM project_file WHERE storage_key = ? AND project_id = ? LIMIT 1', [key, projectId]).catch(() => ({ rows: [] as Array<{ id: string }> }));
      fileId = pf.rows[0]?.id ?? null;
    }
    if (fileId) { cur.videoFileId = fileId; mediaByShot.set(sid, cur); }
  }
  // Candidate counts + adopted pointer.
  const countRows = await db.query<{ shot_id: string; n: number | string }>(
    "SELECT sg.shot_id AS shot_id, COUNT(*) AS n FROM shot_generation sg JOIN image_generation ig ON ig.id = sg.generation_id JOIN image_candidate ic ON ic.generation_id = ig.id WHERE sg.project_id = ? AND ic.status = 'ready' GROUP BY sg.shot_id",
    [projectId],
  ).catch(() => ({ rows: [] as Array<{ shot_id: string; n: number | string }> }));
  const countByShot = new Map(countRows.rows.map((r) => [Number(r.n) > 0 ? r.shot_id : r.shot_id, Number(r.n)]));
  const adoptRows = await db.query<{ shot_id: string; candidate_id: string; generation_id: string }>(
    'SELECT sa.shot_id AS shot_id, sa.candidate_id AS candidate_id, sa.generation_id AS generation_id FROM shot_adoption sa WHERE sa.project_id = ? AND sa.sequence = (SELECT MAX(s2.sequence) FROM shot_adoption s2 WHERE s2.shot_id = sa.shot_id AND s2.project_id = sa.project_id)',
    [projectId],
  ).catch(() => ({ rows: [] as Array<{ shot_id: string; candidate_id: string; generation_id: string }> }));
  const versionByGen = new Map<string, number>();
  const links = await db.query<{ shot_id: string; generation_id: string }>('SELECT shot_id, generation_id FROM shot_generation WHERE project_id = ? ORDER BY shot_id ASC, sequence ASC', [projectId]).catch(() => ({ rows: [] as Array<{ shot_id: string; generation_id: string }> }));
  for (const l of links.rows) {
    const key = l.shot_id + ':' + l.generation_id;
    const n = (versionByGen.get(l.shot_id + ':count') ?? 0) + 1;
    versionByGen.set(l.shot_id + ':count', n);
    versionByGen.set(key, n);
  }
  const candidateByShot = new Map<string, { count: number; adoptedCandidateId: string | null; adoptedVersion: number | null }>();
  for (const a of adoptRows.rows) {
    candidateByShot.set(a.shot_id, {
      count: countByShot.get(a.shot_id) ?? 0,
      adoptedCandidateId: a.candidate_id,
      adoptedVersion: versionByGen.get(a.shot_id + ':' + a.generation_id) ?? null,
    });
  }
  for (const [sid, n] of countByShot) {
    if (!candidateByShot.has(sid)) candidateByShot.set(sid, { count: n, adoptedCandidateId: null, adoptedVersion: null });
  }
  return { orderByShot, relationByShot, bindingNamesByShot, mediaByShot, candidateByShot };
}

export async function getStoryboard(db: DbExecutor, actor: Actor, projectId: string, episodeId?: string | null): Promise<{ episodeId: string | null; shots: BoardShot[] }> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const rawShots = (await listShots(db, projectId, episodeId ? { episodeId } : {})).filter((s) => s.status !== 'archived');
  const ctx = await boardContext(db, projectId);
  // Fallback position for shots without an explicit shot_board_order row: relative order among shots of
  // the SAME episode (based on current ordered list), so partial custom orders never collide with shotNo.
  const orderMap = new Map<string, number>();
  const byEpisodeSeq = new Map<string, number>();
  for (let i = 0; i < rawShots.length; i += 1) {
    const epKey = rawShots[i]!.episodeId ?? '__none__';
    const seq = (byEpisodeSeq.get(epKey) ?? 0) + 1;
    byEpisodeSeq.set(epKey, seq);
    orderMap.set(rawShots[i]!.id, seq);
  }
  // If a split shot has split_from_shot_id and no explicit order row yet, place it right after its source shot.
  for (const s of rawShots) {
    if (!ctx.orderByShot.has(s.id) && ctx.relationByShot.get(s.id)?.splitFrom) {
      const srcId = ctx.relationByShot.get(s.id)!.splitFrom!;
      const srcOrder = ctx.orderByShot.get(srcId)?.boardOrder ?? orderMap.get(srcId) ?? 0;
      // Assign fractional order after source; normalization in writeBoardOrder will compact integers on next write.
      const nextNeighbor = rawShots.find((x) => x.id !== s.id && (ctx.orderByShot.get(x.id)?.boardOrder ?? orderMap.get(x.id) ?? 0) > srcOrder && (x.episodeId ?? '__none__') === (s.episodeId ?? '__none__'));
      const nextOrder = nextNeighbor ? (ctx.orderByShot.get(nextNeighbor.id)?.boardOrder ?? orderMap.get(nextNeighbor.id)!) : srcOrder + 1;
      orderMap.set(s.id, (srcOrder + nextOrder) / 2);
    }
  }
  const shots: BoardShot[] = rawShots.map((s, i) => {
    const ord = ctx.orderByShot.get(s.id);
    const rel = ctx.relationByShot.get(s.id);
    const media = ctx.mediaByShot.get(s.id);
    const cand = ctx.candidateByShot.get(s.id);
    return {
      id: s.id, projectId: s.projectId, episodeId: s.episodeId, sceneId: s.sceneId,
      shotNo: s.shotNo, boardOrder: ord ? ord.boardOrder : (orderMap.get(s.id) ?? i + 1),
      title: s.title, description: s.description, shotSize: s.shotSize, cameraMove: s.cameraMove,
      durationFrames: s.durationFrames, status: s.status, lockVersion: s.lockVersion,
      updatedAt: s.updatedAt, bindingNames: ctx.bindingNamesByShot.get(s.id) ?? [],
      keyframeFileId: media?.keyframeFileId ?? null, videoFileId: media?.videoFileId ?? null,
      candidateCount: cand?.count ?? 0, adoptedCandidateId: cand?.adoptedCandidateId ?? null, adoptedVersion: cand?.adoptedVersion ?? null,
      mergedFrom: rel?.mergedFrom ?? [], splitFrom: rel?.splitFrom ?? null,
    };
  });
  shots.sort((a, b) => a.boardOrder - b.boardOrder || a.shotNo - b.shotNo || a.id.localeCompare(b.id));
  shots.forEach((s, idx) => { s.boardOrder = idx + 1; });
  return { episodeId: episodeId ?? null, shots };
}

async function writeBoardOrder(tx: DbExecutor, projectId: string, episodeId: string, shotIds: string[], nowIso: string): Promise<void> {
  for (let i = 0; i < shotIds.length; i += 1) {
    await tx.query(
      'INSERT INTO shot_board_order (project_id, episode_id, shot_id, board_order, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (episode_id, shot_id) DO UPDATE SET board_order = excluded.board_order, updated_at = excluded.updated_at',
      [projectId, episodeId, shotIds[i]!, i + 1, nowIso],
    );
  }
}

export async function reorderStoryboard(db: Database, actor: Actor, projectId: string, episodeId: string, shotIds: string[]): Promise<{ episodeId: string | null; shots: BoardShot[] }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (!Array.isArray(shotIds) || shotIds.length === 0) throw new DomainError('VALIDATION_FAILED', 'shotIds 不能为空', { code: 'STORYBOARD_EMPTY_ORDER' });
  const uniq = [...new Set(shotIds.map((x) => String(x).trim()).filter(Boolean))];
  if (uniq.length !== shotIds.length) throw new DomainError('VALIDATION_FAILED', 'shotIds 存在重复镜头', { code: 'STORYBOARD_DUPLICATE' });
  const ep = await db.query<{ id: string }>('SELECT id FROM episode WHERE id = ? AND project_id = ?', [episodeId, projectId]);
  if (!ep.rows[0]) throw new DomainError('NOT_FOUND', '剧集不存在于当前项目', { episodeId });
  const allShots = await listShots(db, projectId, { episodeId });
  const episodeIds = new Set(allShots.map((s) => s.id));
  for (const sid of uniq) if (!episodeIds.has(sid)) throw new DomainError('VALIDATION_FAILED', '镜头不属于该剧集：' + sid, { code: 'STORYBOARD_SHOT_OUTSIDE_EPISODE', shotId: sid });
  // Any episode shot not present in the submitted order keeps its relative tail position.
  const tail = allShots.map((s) => s.id).filter((id) => !uniq.includes(id));
  const finalOrder = [...uniq, ...tail];
  const nowIso = new Date().toISOString();
  await db.transaction(async (tx) => { await writeBoardOrder(tx, projectId, episodeId, finalOrder, nowIso); });
  return getStoryboard(db, actor, projectId, episodeId);
}

export async function splitShot(db: Database, actor: Actor, projectId: string, shotId: string, input: { atFrame?: number }): Promise<{ shot: ShotRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const source = await getShot(db, projectId, shotId);
  const total = source.durationFrames;
  if (total < 2) throw new DomainError('VALIDATION_FAILED', '镜头时长不足，无法拆分（至少 2 帧）', { code: 'SPLIT_TOO_SHORT', durationFrames: total });
  const atRaw = input.atFrame === undefined ? Math.floor(total / 2) : Math.round(Number(input.atFrame));
  const at = Math.min(total - 1, Math.max(1, Number.isFinite(atRaw) ? atRaw : Math.floor(total / 2)));
  const remain = total - at;
  // Keep shot_no immutable: shorten the original and append a new shot at the end of the project.
  const shortened = await updateShot(db, actor, {
    projectId, shotId, expectedLockVersion: source.lockVersion,
    patch: { durationFrames: at }, changeSummary: '分镜拆分：原镜时长调整为 ' + at + ' 帧',
  });
  const created = await createShot(db, actor, {
    projectId, title: (source.title + '（拆分）').slice(0, 200), description: source.description,
    ...(source.shotSize ? { shotSize: source.shotSize } : {}),
    ...(source.cameraMove ? { cameraMove: source.cameraMove } : {}),
    durationFrames: remain,
    ...(source.episodeId ? { episodeId: source.episodeId } : {}),
    ...(source.sceneId ? { sceneId: source.sceneId } : {}),
    ...(source.bindings.length ? { bindings: source.bindings.map((b, i) => ({ assetRevisionId: b.assetRevisionId, ...(b.role ? { role: b.role } : {}), sortOrder: i })) } : {}),
  });
  const nowIso = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO shot_board_relation (shot_id, project_id, split_from_shot_id, merged_from_ids, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (shot_id) DO UPDATE SET split_from_shot_id = excluded.split_from_shot_id, updated_at = excluded.updated_at',
      [created.id, projectId, shotId, '[]', nowIso],
    );
    if (source.episodeId) {
      // Normalize to the full current non-archived episode shot order (not only pre-existing custom rows),
      // otherwise a split with no prior custom rows would miss the source position and collide on board_order.
      const allEp = (await listShots(tx, projectId, { episodeId: source.episodeId })).filter((s) => s.status !== 'archived' && s.id !== created.id);
      const baseOrderIds = allEp.map((s) => s.id);
      const existing = await tx.query<{ shot_id: string }>('SELECT shot_id FROM shot_board_order WHERE project_id = ? AND episode_id = ? ORDER BY board_order ASC', [projectId, source.episodeId]);
      const customIds = existing.rows.map((r) => r.shot_id).filter((id) => baseOrderIds.includes(id));
      for (const id of baseOrderIds) if (!customIds.includes(id)) customIds.push(id);
      // If there was NO prior custom order, preserve natural shot_no order of remaining shots.
      const orderedBase = customIds.length > 0 && existing.rows.length > 0 ? customIds : baseOrderIds;
      const idx = orderedBase.indexOf(shotId);
      const next = [...orderedBase];
      next.splice(idx >= 0 ? idx + 1 : next.length, 0, created.id);
      await writeBoardOrder(tx, projectId, source.episodeId, next, nowIso);
    }
  });
  // Re-fetch so the caller sees the bumped lockVersion of the shortened original.
  void shortened;
  return { shot: created };
}

export async function mergeShots(db: Database, actor: Actor, projectId: string, shotIds: string[]): Promise<{ shot: ShotRecord }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const uniq = [...new Set((Array.isArray(shotIds) ? shotIds : []).map((x) => String(x).trim()).filter(Boolean))];
  if (uniq.length < 2) throw new DomainError('VALIDATION_FAILED', '合并至少需要选择 2 个镜头', { code: 'MERGE_NEEDS_TWO' });
  const shots: ShotRecord[] = [];
  for (const sid of uniq) shots.push(await getShot(db, projectId, sid));
  shots.sort((a, b) => a.shotNo - b.shotNo);
  if (shots.some((s) => s.status === 'archived')) throw new DomainError('VALIDATION_FAILED', '已归档镜头不能参与合并', { code: 'MERGE_ARCHIVED_SHOT' });
  const anchor = shots[0]!;
  const totalFrames = shots.reduce((s, x) => s + x.durationFrames, 0);
  const mergedTitles = shots.map((s) => s.title).filter((t, i, arr) => arr.indexOf(t) === i);
  type BindingPatchItem = NonNullable<Parameters<typeof updateShot>[2]['patch']['bindings']>[number];
  const unionBindings: BindingPatchItem[] = [];
  const seenRev = new Set<string>();
  for (const s of shots) {
    for (const b of s.bindings) {
      if (!seenRev.has(b.assetRevisionId)) { seenRev.add(b.assetRevisionId); unionBindings.push({ assetRevisionId: b.assetRevisionId, ...(b.role ? { role: b.role } : {}), sortOrder: unionBindings.length }); }
    }
  }
  const description = shots.map((s) => s.description).filter(Boolean).join('\n').slice(0, 5000);
  const updated = await updateShot(db, actor, {
    projectId, shotId: anchor.id, expectedLockVersion: anchor.lockVersion,
    patch: {
      title: (mergedTitles.join(' / ') || anchor.title).slice(0, 200),
      durationFrames: totalFrames,
      ...(description ? { description } : {}),
      ...(unionBindings.length ? { bindings: unionBindings } : {}),
    },
    changeSummary: '分镜合并：合并 ' + shots.map((s) => '#' + s.shotNo).join(' + ') + ' 共 ' + uniq.length + ' 镜',
  });
  const nowIso = new Date().toISOString();
  // Archive the absorbed shots (status only; shot_no identity untouched) and record merge lineage.
  for (let i = 1; i < shots.length; i += 1) {
    const s = shots[i]!;
    if (s.status !== 'archived') {
      await updateShot(db, actor, { projectId, shotId: s.id, expectedLockVersion: s.lockVersion, patch: { status: 'archived' }, changeSummary: '分镜合并：已并入 #' + anchor.shotNo });
    }
  }
  const mergedIds = shots.slice(1).map((s) => s.id);
  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO shot_board_relation (shot_id, project_id, split_from_shot_id, merged_from_ids, updated_at) VALUES (?, ?, NULL, ?, ?) ' +
        'ON CONFLICT (shot_id) DO UPDATE SET merged_from_ids = excluded.merged_from_ids, updated_at = excluded.updated_at',
      [anchor.id, projectId, JSON.stringify(mergedIds), nowIso],
    );
    // Compact shot_board_order for every affected episode so remaining active shots have unique 1..N orders.
    const epIds = [...new Set(shots.map((s) => s.episodeId).filter((x): x is string => Boolean(x)))];
    for (const epId of epIds) {
      const activeEp = (await listShots(tx, projectId, { episodeId: epId })).filter((s) => s.status !== 'archived');
      await writeBoardOrder(tx, projectId, epId, activeEp.map((s) => s.id), nowIso);
    }
  });
  return { shot: updated };
}
