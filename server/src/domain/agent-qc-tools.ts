import { obj, opt, str, int, bool } from '@earendil-works/pi-schema';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import {
  CONTINUITY_CATEGORIES, CONTINUITY_CATEGORY_LABELS, listFindings, preExportCheck, runContinuityCheck, updateFindingAction,
} from './continuity-qc.js';
import { addTrackItem, naturalLanguageEditCut, updateTrackItem } from './nle-multitrack.js';
import { listCompareRoutes, prepareCompareBatch } from './model-compare.js';
import { createActionRequest } from './agent-actions.js';
import { ensureProjectQcConversation } from './continuity-qc.js';

export type QcToolName = 'inspect_shot_continuity' | 'inspect_timeline_continuity' | 'list_continuity_findings' | 'resolve_continuity_finding' | 'pre_export_check' | 'nle_natural_edit' | 'nle_add_track_item' | 'nle_update_track_item' | 'list_compare_models' | 'compare_models_batch';
export const QC_TOOL_NAMES: readonly QcToolName[] = ['inspect_shot_continuity', 'inspect_timeline_continuity', 'list_continuity_findings', 'resolve_continuity_finding', 'pre_export_check', 'nle_natural_edit', 'nle_add_track_item', 'nle_update_track_item', 'list_compare_models', 'compare_models_batch'];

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
  {
    name: 'nle_natural_edit',
    label: '自然语言多轨剪辑（预演/保存新修订）',
    description: '用自然语言剪辑当前粗剪时间线：删除前面两秒、删除第 N 段、把第 N 镜延长 1 秒、加快/放慢节奏、按照剧本重排镜头、统一对白音量、调整音乐音量、加转场。默认只返回预演（apply=false）保留原始剪辑版本；用户确认后传 apply=true 保存为新粗剪修订（绝不覆盖旧修订）。全程本地规则执行，不花模型额度。',
    parameters: obj({
      instruction: str({ minLength: 2, maxLength: 500, description: '自然语言剪辑指令，如「删除前面两秒并把第 2 镜延长 1 秒」' }),
      apply: opt(str({ maxLength: 10, description: "传 'true' 保存为新粗剪版本，省略或 'false' 仅预演" })),
      revisionId: opt(str({ maxLength: 120 })),
    }),
  },
  {
    name: 'nle_add_track_item',
    label: '添加画中画/配音/音乐/音效轨片段',
    description: '向多轨时间线添加叠加视频轨（画中画）、配音轨、音乐轨或音效轨片段，绑定 mediaObjectId（音频/视频），可指定时间线帧区间 startFrame/endFrame、音量、缩放位置与淡入淡出。免费本地操作，导出时由 ffmpeg 合成。',
    parameters: obj({
      trackKind: str({ minLength: 3, maxLength: 30, description: 'video_overlay | voiceover | music | sfx' }),
      mediaObjectId: str({ minLength: 1, maxLength: 120 }),
      startFrame: opt({ type: 'integer', minimum: 0 } as never),
      endFrame: opt({ type: 'integer', minimum: 1 } as never),
      volume: opt({ type: 'number', minimum: 0, maximum: 4 } as never),
      label: opt(str({ maxLength: 120 })),
      revisionId: opt(str({ maxLength: 120 })),
    }),
  },
  {
    name: 'nle_update_track_item',
    label: '调整多轨片段参数',
    description: '更新多轨时间线上某个轨道片段的音量（0-4）、静音 muted（1/0）、起止帧（startFrame/endFrame）、位置（posX/posY -1..1）与画中画宽度 widthPct（0.05..1）。免费本地操作。',
    parameters: obj({
      itemId: str({ minLength: 1, maxLength: 120 }),
      volume: opt({ type: 'number', minimum: 0, maximum: 4 } as never),
      muted: opt({ type: 'integer', minimum: 0, maximum: 1 } as never),
      startFrame: opt({ type: 'integer', minimum: 0 } as never),
      endFrame: opt({ type: 'integer', minimum: 1 } as never),
      widthPct: opt({ type: 'number', minimum: 0.03, maximum: 1 } as never),
      posX: opt({ type: 'number', minimum: -1, maximum: 1 } as never),
      posY: opt({ type: 'number', minimum: -1, maximum: 1 } as never),
    }),
  },
  {
    name: 'list_compare_models',
    label: '列出可用于多模型对比的模型',
    description: '列出当前项目已启用、可用于多模型并排对比的图像或视频模型路由、单价与能力（自动遵循项目出境策略）。',
    parameters: obj({ kind: str({ minLength: 3, maxLength: 10, description: 'image 或 video' }) }),
  },
  {
    name: 'compare_models_batch',
    label: '发起多模型并排对比生成（2–4 模型）',
    description: '选 2–4 个已启用图像或视频模型，用同一段提示词并行对比生成。调用后生成一张整批确认卡（含每个模型预估价格与总价），绝不立即扣费；用户在卡片或对比面板点击一次确认后整批同时执行。结果可在「多模型对比」面板并排查看与一键采纳。',
    parameters: obj({
      kind: str({ minLength: 3, maxLength: 10, description: 'image 或 video' }),
      prompt: str({ minLength: 1, maxLength: 3000 }),
      models: opt({ type: 'array', items: { type: 'object' }, minItems: 2, maxItems: 4 } as never),
      shotId: opt(str({ maxLength: 120 })),
      durationSeconds: opt({ type: 'integer', minimum: 1, maximum: 15 } as never),
      ratio: opt(str({ maxLength: 20 })),
    }),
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
  if (name === 'nle_natural_edit') {
    const res = await naturalLanguageEditCut(db, actor, projectId, {
      instruction: String(args.instruction ?? ''),
      revisionId: typeof args.revisionId === 'string' ? args.revisionId : null,
      apply: args.apply === true || args.apply === 'true',
    });
    return { result: res as unknown as Record<string, unknown>, objectId: res.newRevisionId ?? res.baseRevisionId };
  }
  if (name === 'nle_add_track_item') {
    const res = await addTrackItem(db, actor, projectId, {
      trackKind: args.trackKind, mediaObjectId: args.mediaObjectId,
      ...(args.startFrame !== undefined ? { startFrame: Number(args.startFrame) } : {}),
      ...(args.endFrame !== undefined ? { endFrame: Number(args.endFrame) } : {}),
      ...(args.volume !== undefined ? { volume: Number(args.volume) } : {}),
      ...(args.label !== undefined ? { label: String(args.label) } : {}),
      revisionId: typeof args.revisionId === 'string' ? args.revisionId : null,
    });
    return { result: { item: res.item, hint: '已加入多轨时间线，在「视频编辑 → 渲染与导出」导出 MP4 时会自动叠加合成。' }, objectId: res.item.id };
  }
  if (name === 'nle_update_track_item') {
    const patch: Record<string, unknown> = {};
    for (const k of ['volume', 'muted', 'startFrame', 'endFrame', 'widthPct', 'posX', 'posY']) {
      if (args[k] !== undefined) patch[k] = Number(args[k]);
    }
    const res = await updateTrackItem(db, actor, projectId, String(args.itemId ?? ''), patch);
    return { result: { item: res.item }, objectId: res.item.id };
  }
  if (name === 'list_compare_models') {
    const res = await listCompareRoutes(db, actor, projectId, args.kind === 'video' ? 'video' : 'image');
    return { result: { routes: res.routes, count: res.routes.length, hint: '从中挑 2–4 个不同模型（channelId + modelId），用 compare_models_batch 发起对比。' }, objectId: projectId };
  }
  if (name === 'compare_models_batch') {
    const models = Array.isArray(args.models) ? args.models.map((m) => {
      const r = m as Record<string, unknown>;
      return { channelId: String(r.channelId ?? ''), modelId: String(r.modelId ?? '') };
    }) : [];
    const res = await prepareCompareBatch(db, actor, projectId, {
      kind: args.kind === 'video' ? 'video' : 'image', prompt: String(args.prompt ?? ''),
      models, shotId: typeof args.shotId === 'string' ? args.shotId : null,
      ...(args.durationSeconds !== undefined ? { durationSeconds: Number(args.durationSeconds) } : {}),
      ...(typeof args.ratio === 'string' && args.ratio ? { ratio: args.ratio } : {}),
    }, {
      createActionRequest,
      ensureConversationId: async () => {
        const convs = await db.query<{ id: string }>('SELECT id FROM conversation WHERE project_id = ? AND title != ? ORDER BY created_at DESC LIMIT 1', [projectId, 'AI 质检与返修']);
        return convs.rows[0]?.id ?? ensureProjectQcConversation(db, actor, projectId);
      },
    });
    const { attachActionCardToTranscript } = await import('./agent-actions.js');
    const fullAction = (await db.query('SELECT * FROM agent_action_request WHERE id = ?', [res.actionRequest.id])).rows[0] as Record<string, unknown>;
    await attachActionCardToTranscript(db, { conversationId: res.session.conversationId!, turnId: null, projectId, action: { id: res.actionRequest.id, conversationId: res.session.conversationId!, projectId, turnId: null, requestedBy: actor.userId, toolName: 'model_compare_batch', title: res.actionRequest.title, summary: res.actionRequest.summary, args: models, status: 'pending', result: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...(fullAction ? {} : {}) } as never });
    return { result: { needsConfirmation: true, sessionId: res.session.id, actionRequestId: res.actionRequest.id, summary: res.actionRequest.summary, message: '已生成一张整批多模型对比确认卡（' + res.actionRequest.title + '），包含各模型预估价与总价，请用户点击一次「确认生成」后整批执行，不要逐个确认。' }, objectId: res.session.id };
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
