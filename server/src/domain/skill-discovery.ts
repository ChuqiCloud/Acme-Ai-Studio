import type { DbExecutor } from '../db/database.js';
import { isTeamSkillProjectEnabled, listProjectSkills, type VisibleSkillRecord } from './skills.js';

export const MAX_RECOMMENDATIONS = 6;
export const MAX_DESCRIPTION_CHARS = 160;
export const MAX_SKILLS_IN_CONTEXT = 24;
/** Permissions that would let a package submit billable work. Not declarable in a manifest today. */
export const SUBMITTING_PERMISSIONS = ['budget_confirm', 'content_write', 'job_reconcile'];
/** Upper bound on rows scanned for live project signals. */
export const SIGNAL_SCAN_LIMIT = 500;

export interface SkillCandidate {
  packageId: string;
  title: string;
  description: string;
  kind: string;
  scope: string;
  origin: string;
  effectiveReleaseId: string;
  effectiveVersion: string;
  pinned: boolean;
  provides: string[];
  requires: string[];
  requiresApproval: boolean;
  permissions: string[];
}

export interface SkillRecommendation {
  packageId: string;
  title: string;
  reason: string;
  notSelectedReason: string | null;
  rank: number;
}

export interface SkillDiscovery {
  unavailable: boolean;
  candidates: SkillCandidate[];
  recommendations: SkillRecommendation[];
  unavailablePackages: Array<{ packageId: string; reason: string }>;
  blockedPackages: Array<{ packageId: string; reason: string }>;
  truncated: boolean;
}

/** Live project state a recommendation may rely on. Never guessed from a declared slot. */
interface DiscoverySignals {
  shotCount: number;
  hasCharacterBinding: boolean;
  hasSceneBinding: boolean;
  hasScript: boolean;
  hasCamera: boolean;
  hasDuration: boolean;
  hasApprovedAsset: boolean;
}

function clampText(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max - 1)) + '…';
}

function toCount(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toCandidate(skill: VisibleSkillRecord): SkillCandidate {
  const effective = skill.effective;
  const permissions = Array.isArray(skill.permissions) ? skill.permissions.filter((p) => typeof p === 'string') : [];
  const tools = Array.isArray(effective.tools) ? effective.tools.filter((t) => typeof t === 'string') : [];
  // A package that names a tool produces billable artifacts, so running it must pass the server-side
  // quote and batch confirmation. Manifests cannot declare submitting permissions themselves, so
  // this is derived from the declared tools as well.
  const submittingWork = tools.length > 0 || permissions.some((p) => SUBMITTING_PERMISSIONS.includes(p));
  return {
    packageId: skill.packageId,
    title: clampText(skill.title, MAX_DESCRIPTION_CHARS),
    description: clampText(skill.description, MAX_DESCRIPTION_CHARS),
    kind: String(skill.kind),
    scope: String(skill.scope),
    origin: String(skill.origin),
    effectiveReleaseId: effective.id,
    effectiveVersion: effective.version,
    pinned: skill.pinnedReleaseId !== null,
    provides: [...(effective.provides || [])].sort(),
    requires: [...(effective.requires || [])].sort(),
    requiresApproval: submittingWork,
    permissions: [...permissions].sort(),
  };
}

/**
 * Reads the signals from the project itself, bounded by the conversation scope. A recommendation
 * may only claim an input the project really holds; nothing here is inferred from a manifest.
 */
async function readSignals(db: DbExecutor, projectId: string, shotIds: string[] | undefined): Promise<DiscoverySignals> {
  const empty = shotIds !== undefined && shotIds.length === 0;
  const limit = Math.max(1, Math.min(SIGNAL_SCAN_LIMIT, shotIds === undefined ? SIGNAL_SCAN_LIMIT : shotIds.length));
  const placeholders = shotIds === undefined ? '' : shotIds.map(() => '?').join(', ');
  const shotClause = shotIds === undefined ? ' WHERE project_id = ?' : (empty ? ' WHERE 1 = 0' : ' WHERE project_id = ? AND id IN (' + placeholders + ')');
  const shotParams: unknown[] = shotIds === undefined ? [projectId] : (empty ? [] : [projectId, ...shotIds]);
  const shots = await db.query<{ id: string; camera_move: string | null; duration_frames: number | string | null }>(
    'SELECT id, camera_move, duration_frames FROM shot' + shotClause + ' ORDER BY id ASC LIMIT ' + limit,
    shotParams,
  );
  const ids = shots.rows.map((row) => row.id);
  let hasCharacterBinding = false;
  let hasSceneBinding = false;
  if (ids.length > 0) {
    const bindings = await db.query<{ role: string }>(
      'SELECT role FROM shot_binding WHERE shot_id IN (' + ids.map(() => '?').join(', ') + ')',
      ids,
    );
    hasCharacterBinding = bindings.rows.some((row) => row.role === 'character');
    hasSceneBinding = bindings.rows.some((row) => row.role === 'scene');
  }
  const script = await db.query<{ present: number | string }>(
    'SELECT COUNT(*) AS present FROM script_paragraph p JOIN script_revision r ON r.id = p.revision_id WHERE r.project_id = ?',
    [projectId],
  );
  const assets = await db.query<{ present: number | string }>(
    'SELECT COUNT(*) AS present FROM asset_revision ar JOIN asset a ON a.id = ar.asset_id WHERE a.project_id = ?',
    [projectId],
  );
  return {
    shotCount: ids.length,
    hasCharacterBinding,
    hasSceneBinding,
    hasScript: toCount(script.rows[0]?.present) > 0,
    hasCamera: shots.rows.some((row) => typeof row.camera_move === 'string' && row.camera_move.trim().length > 0),
    hasDuration: shots.rows.some((row) => toCount(row.duration_frames) > 0),
    hasApprovedAsset: toCount(assets.rows[0]?.present) > 0,
  };
}

/** Slots the server can vouch for. A slot not listed here is never reported as satisfied. */
function satisfiedSlots(candidate: SkillCandidate, signals: DiscoverySignals): string[] {
  const held = new Set<string>();
  if (signals.shotCount > 0) held.add('shots');
  if (signals.hasScript) { held.add('script'); held.add('brief'); }
  if (signals.hasCharacterBinding) { held.add('identity'); held.add('look'); }
  if (signals.hasSceneBinding) { held.add('location'); held.add('time'); }
  if (signals.hasCamera) held.add('camera');
  if (signals.hasDuration) held.add('duration');
  if (signals.hasApprovedAsset) held.add('styleReference');
  return candidate.requires.filter((slot) => held.has(slot));
}

function isAvailable(input: { score: number; reasons: string[] }): boolean { return input.score > 0; }

function scoreCandidate(candidate: SkillCandidate, context: { intentTokens: string[]; signals: DiscoverySignals }): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const haystack = (candidate.title + ' ' + candidate.description + ' ' + candidate.kind + ' ' + candidate.packageId).toLowerCase();
  for (const token of context.intentTokens) {
    if (token.length >= 2 && haystack.includes(token)) {
      score += 3;
      reasons.push('与本次目标「' + token + '」相关');
      break;
    }
  }
  const satisfied = satisfiedSlots(candidate, context.signals);
  if (satisfied.length > 0) {
    score += satisfied.length;
    reasons.push('当前项目已具备输入：' + satisfied.join('、'));
  }
  if (candidate.requires.includes('look') && context.signals.hasCharacterBinding) { score += 2; reasons.push('镜头已绑定角色，可直接生成造型'); }
  if (candidate.requires.includes('location') && context.signals.hasSceneBinding) { score += 2; reasons.push('镜头已设置场景，可直接生成场景参考'); }
  if (candidate.scope === 'shot' && context.signals.shotCount > 0) { score += 1; reasons.push('按镜头执行，本次范围有 ' + context.signals.shotCount + ' 个镜头'); }
  if (candidate.scope === 'batch' && context.signals.shotCount > 0) { score += 1; reasons.push('批处理一次，多个镜头共享同一产物'); }
  if (candidate.requires.includes('script') && context.signals.hasScript) { score += 1; reasons.push('已有剧本段落可拆解'); }
  if (candidate.requiresApproval) { reasons.push('执行需要报价与批次确认'); }
  // A package whose required slots are all held is explicitly runnable; say so, do not imply it.
  const missing = candidate.requires.filter((slot) => !satisfied.includes(slot));
  if (missing.length > 0 && score > 0) {
    reasons.push('仍缺输入：' + missing.join('、'));
  }
  return { score, reasons };
}

export async function discoverSkills(
  db: DbExecutor,
  actor: Parameters<typeof listProjectSkills>[1],
  input: { projectId: string; intent?: string; requestedPackageIds?: string[]; shotIds?: string[] },
): Promise<SkillDiscovery> {
  const { skills: rawSkills } = await listProjectSkills(db, actor, input.projectId);
  const teamEnabledSet = await isTeamSkillProjectEnabled(db, input.projectId, rawSkills.filter((s) => s.origin !== 'builtin').map((s) => s.packageId));
  const skills = rawSkills.filter((s) => s.origin === 'builtin' || teamEnabledSet.has(s.packageId));
  const candidates = skills.map(toCandidate).sort((a, b) => a.packageId.localeCompare(b.packageId));
  const truncated = candidates.length > MAX_SKILLS_IN_CONTEXT;
  const visible = candidates.slice(0, MAX_SKILLS_IN_CONTEXT);
  const signals = await readSignals(db, input.projectId, input.shotIds);
  const intentTokens = Array.from(new Set(String(input.intent || '').toLowerCase().split(/[^A-Za-z0-9\u4e00-\u9fff]+/).filter((token) => token.length >= 2).slice(0, 40)));
  const context = { intentTokens, signals };
  const scored = visible
    .map((candidate) => { const one = scoreCandidate(candidate, context); return { candidate, score: one.score, reasons: one.reasons }; })
    .filter(isAvailable)
    .sort((a, b) => b.score - a.score || a.candidate.packageId.localeCompare(b.candidate.packageId));
  const recommendations: SkillRecommendation[] = scored.slice(0, MAX_RECOMMENDATIONS).map((entry, index) => ({
    packageId: entry.candidate.packageId,
    title: entry.candidate.title,
    reason: clampText(entry.reasons.join('；'), MAX_DESCRIPTION_CHARS * 2),
    notSelectedReason: null,
    rank: index + 1,
  }));
  for (const entry of scored.slice(MAX_RECOMMENDATIONS)) {
    recommendations.push({
      packageId: entry.candidate.packageId,
      title: entry.candidate.title,
      reason: clampText(entry.reasons.join('；'), MAX_DESCRIPTION_CHARS * 2),
      notSelectedReason: '相关度低于前 ' + MAX_RECOMMENDATIONS + ' 个建议，暂不推荐',
      rank: entry.score,
    });
  }
  const covered = new Set(recommendations.map((r) => r.packageId));
  for (const candidate of visible) {
    if (covered.has(candidate.packageId)) continue;
    recommendations.push({
      packageId: candidate.packageId,
      title: candidate.title,
      reason: '',
      notSelectedReason: '本次目标与项目状态未匹配到它的输入或用途',
      rank: 0,
    });
  }
  // Keep the top recommendations first; skipped entries may be trimmed by the same context bound.
  const trimmed = recommendations.slice(0, MAX_SKILLS_IN_CONTEXT);
  const unavailablePackages: Array<{ packageId: string; reason: string }> = [];
  const blockedPackages: Array<{ packageId: string; reason: string }> = [];
  const known = new Set(candidates.map((c) => c.packageId));
  for (const packageId of input.requestedPackageIds || []) {
    if (typeof packageId !== 'string' || packageId.length === 0 || packageId.length > 200) continue;
    if (known.has(packageId)) continue;
    const rows = await db.query<{ status: string }>('SELECT status FROM skill_release WHERE package_id = ?', [packageId]);
    if (rows.rows.length === 0) { unavailablePackages.push({ packageId, reason: 'SKILL_UNKNOWN' }); continue; }
    const usable = rows.rows.some((row) => row.status === 'published');
    if (!usable) { blockedPackages.push({ packageId, reason: 'SKILL_RELEASE_DISABLED' }); continue; }
    unavailablePackages.push({ packageId, reason: 'SKILL_NOT_GRANTED' });
  }
  return { unavailable: visible.length === 0, candidates: visible, recommendations: trimmed, unavailablePackages, blockedPackages, truncated };
}