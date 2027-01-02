import { obj, opt, str, int, bool } from '@earendil-works/pi-schema';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import {
  CONTINUITY_CATEGORIES, CONTINUITY_CATEGORY_LABELS, listFindings, preExportCheck, runContinuityCheck, updateFindingAction,
} from './continuity-qc.js';

export type QcToolName = 'inspect_shot_continuity' | 'inspect_timeline_continuity' | 'list_continuity_findings' | 'resolve_continuity_finding' | 'pre_export_check';
export const QC_TOOL_NAMES: readonly QcToolName[] = ['inspect_shot_continuity', 'inspect_timeline_continuity', 'list_continuity_findings', 'resolve_continuity_finding', 'pre_export_check'];

/**
 * Agent continuity QC tools. They are FREE local orchestration tools (no direct paid media),
 * except that the vision comparison call inside inspect_* consumes the brain's text.chat token
 * budget on the configured vision route — that cost is charged to continuity_check_run.cost_minor
 * and surfaced back to the Agent so it can mention the token cost.
 */
export const QC_TOOL_SPECS: Array<{ name: QcToolName; label: string; description: string; parameters: object }> = [
  {
    name: 'inspect_shot_continuity',
    label: '穿帮检查：相邻镜头对比',
    description: '对指定镜头及其前后相邻镜头做一次穿帮检查（AI 视觉对比 + 本地规则），返回连续性发现列表：人物服装、发型、场景时间、光线方向、道具位置、画幅与剧情连续性。用户可对每条发现选择：修复问题镜头、查看两镜、标记为剧情需要、忽略。',
    parameters: obj({
      shotId: opt(str({ minLength: 1, maxLength: 120, description: '要检查的镜头 ID（会与它前后各 1 个相邻镜头对比；不传则默认当前选中镜头）' })),
      mode: opt(str({ maxLength: 20, description: 'auto（默认，有视觉模型就用，没有就自动退化为免费本地规则）或 rule_only' })),
    }),
  },
  {
    name: 'inspect_timeline_continuity',
    label: '穿帮检查：整条时间线',
    description: '对当前项目最新的粗剪时间线（或指定 revisionId）按剪辑顺序逐对镜头做穿帮检查，返回发现列表。',
    parameters: obj({
      cutRevisionId: opt(str({ maxLength: 120 })),
      mode: opt(str({ maxLength: 20 })),
    }),
  },
  {
    name: 'list_continuity_findings',
    label: '查看穿帮检查问题清单',
    description: '列出当前项目的穿帮检查发现（可按状态 open/story_intent/ignored/repairing/resolved 筛选）。',
    parameters: obj({
      status: opt(str({ maxLength: 30 })),
      shotId: opt(str({ maxLength: 120 })),
    }),
  },
  {
    name: 'resolve_continuity_finding',
    label: '处理一条穿帮发现',
    description: '处理一条穿帮发现：ignore 忽略本次提醒，story_intent 标记为剧情需要（会写入项目剧情记忆），resolve 标记已处理，reopen 重新打开，repair 直接为该问题生成一条图片修复确认卡（需用户在对话中确认费用后才执行，不会自动扣费）。',
    parameters: obj({
      findingId: str({ minLength: 1, maxLength: 120 }),
      action: str({ minLength: 1, maxLength: 30, description: 'ignore | story_intent | resolve | reopen | repair' }),
      note: opt(str({ maxLength: 400 })),
      instruction: opt(str({ maxLength: 1000 })),
    }),
  },
  {
    name: 'pre_export_check',
    label: '导出前本地预检',
    description: '对最新或指定粗剪版本做导出前本地预检：片段与媒体完整性、画幅一致、字幕轨、音轨、未完成任务、未解决阻断批注、高分穿帮问题、本机 ffmpeg。返回 pass/warn/fail 清单，不消耗任何额度。',
    parameters: obj({ revisionId: opt(str({ maxLength: 120 })) }),
  },
];

export interface QcToolContext { db: Database; actor: Actor; projectId: string; secretBox?: SecretBox | undefined; mediaStore?: MediaStore | undefined; focusShotId?: string | null; visionStreamFn?: ((model: unknown, context: unknown, options?: unknown) => unknown) | undefined; }

export async function runQcTool(name: QcToolName, ctx: QcToolContext, args: Record<string, unknown>): Promise<{ result: Record<string, unknown>; objectId?: string | null }> {
  const { db, actor, projectId } = ctx;
  if (name === 'inspect_shot_continuity') {
    if (!ctx.secretBox) throw new DomainError('CONFLICT', '服务端密钥盒未就绪，无法调用视觉模型做穿帮检查', { code: 'SECRET_BOX_UNAVAILABLE' });
    const shotId = typeof args.shotId === 'string' && args.shotId.trim() ? args.shotId.trim() : (ctx.focusShotId || undefined);
    const mode = args.mode === 'rule_only' ? 'rule_only' : 'auto';
    const run = await runContinuityCheck(db, ctx.secretBox, actor, {
      projectId, scope: 'anchor', ...(shotId ? { shotId } : {}), mode,
      ...(ctx.mediaStore ? { mediaStore: ctx.mediaStore } : {}),
      ...(ctx.visionStreamFn ? { visionStreamFn: ctx.visionStreamFn as never } : {}),
    });
    return { result: summarizeRun(run), objectId: run.id };
  }
  if (name === 'inspect_timeline_continuity') {
    if (!ctx.secretBox) throw new DomainError('CONFLICT', '服务端密钥盒未就绪，无法调用视觉模型做穿帮检查', { code: 'SECRET_BOX_UNAVAILABLE' });
    const run = await runContinuityCheck(db, ctx.secretBox, actor, {
      projectId, scope: 'timeline',
      ...(ctx.mediaStore ? { mediaStore: ctx.mediaStore } : {}),
      ...(typeof args.cutRevisionId === 'string' && args.cutRevisionId ? { cutRevisionId: args.cutRevisionId } : {}),
      mode: args.mode === 'rule_only' ? 'rule_only' : 'auto',
      ...(ctx.visionStreamFn ? { visionStreamFn: ctx.visionStreamFn as never } : {}),
    });
    return { result: summarizeRun(run), objectId: run.id };
  }
  if (name === 'list_continuity_findings') {
    const res = await listFindings(db, actor, projectId, {
      ...(typeof args.status === 'string' ? { status: args.status } : {}),
      ...(typeof args.shotId === 'string' ? { shotId: args.shotId } : {}),
      limit: 50,
    });
    return { result: { count: res.findings.length, findings: res.findings, categories: CONTINUITY_CATEGORY_LABELS }, objectId: projectId };
  }
  if (name === 'resolve_continuity_finding') {
    const findingId = String(args.findingId ?? '');
    const action = String(args.action ?? '');
    if (!['ignore', 'story_intent', 'resolve', 'reopen', 'repair'].includes(action)) throw new DomainError('VALIDATION_FAILED', 'action 不合法', { field: 'action' });
    const res = await updateFindingAction(db, actor, projectId, findingId, {
      action: action as never,
      ...(typeof args.note === 'string' ? { note: args.note } : {}),
      ...(typeof args.instruction === 'string' ? { instruction: args.instruction } : {}),
    });
    return { result: { finding: res.finding, actionRequestId: res.actionRequestId, memoryKey: res.memoryKey, note: action === 'repair' ? '已生成图片修复确认卡，需要用户在对话卡片上点「确认生成」才会执行' : '已更新问题状态' }, objectId: findingId };
  }
  const report = await preExportCheck(db, actor, projectId, typeof args.revisionId === 'string' && args.revisionId ? args.revisionId : undefined);
  return { result: report as unknown as Record<string, unknown>, objectId: projectId };
}

function summarizeRun(run: import('./continuity-qc.js').ContinuityRunRecord): Record<string, unknown> {
  return {
    runId: run.id, scope: run.scope, status: run.status, mode: run.mode,
    checkedPairs: run.checkedPairs, findingCount: run.findingCount, highCount: run.highCount, mediumCount: run.mediumCount,
    visionUsed: run.visionUsed, modelId: run.modelId, tokensIn: run.tokensIn, tokensOut: run.tokensOut, costMinor: run.costMinor,
    errorCode: run.errorCode, errorMessage: run.errorMessage,
    findings: run.findings.map((f) => ({
      findingId: f.id, category: f.category, categoryLabel: CONTINUITY_CATEGORY_LABELS[f.category], severity: f.severity, status: f.status,
      shotAId: f.shotAId, shotANo: f.shotANo, shotBId: f.shotBId, shotBNo: f.shotBNo,
      title: f.title, detail: f.detail, suggestion: f.suggestion, scriptJustification: f.scriptJustification, source: f.source,
    })),
  };
}
