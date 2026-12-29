import type { DbExecutor } from '../db/database.js';
import { listProjectSkills, type VisibleSkillRecord } from './skills.js';

export const MAX_RECOMMENDATIONS = 6;
export const MAX_DESCRIPTION_CHARS = 160;
export const MAX_SKILLS_IN_CONTEXT = 24;
export const SUBMITTING_PERMISSIONS = ['budget_confirm', 'content_write', 'job_reconcile'];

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

function clampText(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max - 1)) + '…';
}

function toCandidate(skill: VisibleSkillRecord): SkillCandidate {
  const effective = skill.effective;
  const permissions = Array.isArray(skill.permissions) ? skill.permissions.filter((p) => typeof p === 'string') : [];
  const tools = Array.isArray(effective.tools) ? effective.tools.filter((t) => typeof t === 'string') : [];
  // A package that names any tool produces billable artifacts, so running it must pass the
  // server-side quote and batch confirmation. Manifests cannot declare submitting permissions
  // themselves, so this is derived from the declared tools as well.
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

function isAvailable(input: { score: number; reasons: string[] }): boolean { return input.score > 0; }

function scoreCandidate(candidate: SkillCandidate, context: { intentTokens: string[]; shotCount: number; hasCharacterBinding: boolean; hasSceneBinding: boolean; hasScript: boolean }): { score: number; reasons: string[] } {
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
  const satisfied = candidate.requires.filter((slot) => ['script', 'shots', 'identity', 'look', 'location', 'time', 'styleReference', 'brief', 'camera', 'duration'].includes(slot));
  if (satisfied.length > 0) {
    score += satisfied.length;
    reasons.push('项目已具备输入：' + satisfied.join('、'));
  }
  if (candidate.requires.includes('look') && context.hasCharacterBinding) { score += 2; reasons.push('镜头已绑定角色，可直接生成造型'); }
  if (candidate.requires.includes('location') && context.hasSceneBinding) { score += 2; reasons.push('镜头已设置场景，可直接生成场景参考'); }
  if (candidate.scope === 'shot' && context.shotCount > 0) { score += 1; reasons.push('按镜头执行，本次范围有 ' + context.shotCount + ' 个镜头'); }
  if (candidate.scope === 'batch') { score += 1; reasons.push('批处理一次，多个镜头共享同一产物'); }
  if (candidate.requires.includes('script') && context.hasScript) { score += 1; reasons.push('已有剧本段落可拆解'); }
  if (candidate.requiresApproval) { reasons.push('执行需要审批与报价确认'); }
  return { score, reasons };
}

export async function discoverSkills(
  db: DbExecutor,
  actor: Parameters<typeof listProjectSkills>[1],
  input: { projectId: string; intent?: string; requestedPackageIds?: string[]; shotCount?: number; hasCharacterBinding?: boolean; hasSceneBinding?: boolean; hasScript?: boolean },
): Promise<SkillDiscovery> {
  const { skills } = await listProjectSkills(db, actor, input.projectId);
  const candidates = skills.map(toCandidate).sort((a, b) => a.packageId.localeCompare(b.packageId));
  const truncated = candidates.length > MAX_SKILLS_IN_CONTEXT;
  const visible = candidates.slice(0, MAX_SKILLS_IN_CONTEXT);
  const intentTokens = Array.from(new Set(String(input.intent || '').toLowerCase().split(/[^A-Za-z0-9\u4e00-\u9fff]+/).filter((token) => token.length >= 2).slice(0, 40)));
  const context = { intentTokens, shotCount: Math.max(0, input.shotCount || 0), hasCharacterBinding: input.hasCharacterBinding === true, hasSceneBinding: input.hasSceneBinding === true, hasScript: input.hasScript === true };
  const scored = visible.map((candidate) => { const scoredOne = scoreCandidate(candidate, context); return { candidate, score: scoredOne.score, reasons: scoredOne.reasons }; }).filter(isAvailable).sort((a, b) => b.score - a.score || a.candidate.packageId.localeCompare(b.candidate.packageId));
  const recommendations: SkillRecommendation[] = scored.slice(0, MAX_RECOMMENDATIONS).map((entry, index) => ({ packageId: entry.candidate.packageId, title: entry.candidate.title, reason: clampText(entry.reasons.join('；'), MAX_DESCRIPTION_CHARS * 2), notSelectedReason: null, rank: index + 1 }));
  for (const entry of scored.slice(MAX_RECOMMENDATIONS)) {
    recommendations.push({ packageId: entry.candidate.packageId, title: entry.candidate.title, reason: clampText(entry.reasons.join('；'), MAX_DESCRIPTION_CHARS * 2), notSelectedReason: '相关度低于前 ' + MAX_RECOMMENDATIONS + ' 个建议，暂不推荐', rank: entry.score });
  }
  const covered = new Set(recommendations.map((r) => r.packageId));
  for (const candidate of visible) {
    if (covered.has(candidate.packageId)) continue;
    recommendations.push({ packageId: candidate.packageId, title: candidate.title, reason: '', notSelectedReason: '本次目标与项目状态未匹配到它的输入或用途', rank: 0 });
  }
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
