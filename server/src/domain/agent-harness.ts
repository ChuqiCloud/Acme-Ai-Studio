/**
 * Agent Harness capabilities ("内置工具 + 内置规范"):
 *
 * 1. Self-awareness: readAgentSelfConfig / describeSelfIdentityForPrompt tell the model exactly
 *    which brain model, channel, protocol, route and limits it is running with.
 * 2. Autonomous configuration (admin-gated, human-confirmed):
 *    - configure_provider_channel / enable_model_capability / set_agent_brain_model / update_agent_settings
 *    - API keys NEVER travel in tool args, model context, chat text, audit rows or result_json.
 *      Keys only enter via the dedicated password field on a confirmation card.
 *    - Changing a channel's base URL to a different origin never carries the old key along.
 * 3. Safe multi-model delegation: runDelegatedTextModel calls another configured text model
 *    inside a server-side Pi stream closure (no tools on the child model), enforces project
 *    egress policy and budgets, and returns only text + usage + cost.
 * 4. Generation & screenplay workflow helpers: readGenerationStatus, buildScreenplayFlowCard,
 *    createRoughCutFromShots, exportRoughCut.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission } from './projects.js';
import {
  CHANNEL_PROTOCOLS, createChannel, updateChannel, setChannelKey, rotateChannelKey,
  getChannel, getCapability, listChannels, listCapabilities, createCapability, updateCapability,
  type CapabilityRecord,
  publishRateVersion, getRateVersion, readActiveChannelCredential, resolveRouteCapability,
  routeKeyFor, type ChannelProtocol, type RateItemInput, type RateUnit,
} from './channels.js';
import { classifyRoute, getProjectPolicy } from './egress.js';
import { discoverChannelModels } from './model-discovery.js';
import {
  getPlanningConfig, updatePlanningConfig, resolveConfiguredPlanningSubscription,
  requireConversationAccess, computePlanningCost,
  type PlanningLimits,
} from './conversations.js';
import { getAgentSafety, updateAgentSafety } from './agent-safety.js';
import { selectAgentModel, looksLikeVideoModelId, supportsTextChatProtocol } from './agent-model-setup.js';
import { describeUpstreamStreamError, salvageTruncatedAssistantMessage } from './agent.js';
// Both are hoisted function declarations; static ESM import is cycle-safe and bundler-friendly.
import { getImageGeneration } from './image-generation.js';
import { getJobRecord, TERMINAL_JOB_STATES } from './jobs.js';
import { listEpisodes, listScenes, listScriptRevisions, listShots, listAssets } from './content.js';
import { getLatestCutRevision, createCutRevision } from './cut-timeline.js';
import { createRender, listRenders } from './render.js';
import { normalizeTextProviderBaseUrl } from '../adapters/base-url.js';
import { resolveModelMetadata, buildSmartLimitsPatch, type ResolvedModelMeta } from './model-metadata.js';

// ---------------------------------------------------------------------------
// Small utilities & secret hygiene
// ---------------------------------------------------------------------------

export function assertInstanceAdmin(actor: Actor): void {
  if (actor.instanceRole !== 'admin') {
    throw new DomainError('FORBIDDEN', '渠道、模型能力与 Agent 配置仅限实例管理员操作，请联系管理员处理', { code: 'ADMIN_REQUIRED' });
  }
}

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown, max = 200): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
}

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

export function safeOriginOf(baseUrl: string): string {
  try {
    const normalized = baseUrl.replace(/^internal:\/\//i, 'http://');
    const u = new URL(normalized);
    return u.origin.toLowerCase();
  } catch {
    return baseUrl.trim().toLowerCase();
  }
}

export function isSameOriginBaseUrl(a: string, b: string): boolean {
  return safeOriginOf(a) === safeOriginOf(b);
}

/** Recursively scrubs anything resembling an API key from tool results before logging/events. */
export function scrubSecretsInValue(value: unknown, knownSecrets: string[] = [], depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') {
    let out = value;
    for (const s of knownSecrets) {
      if (s && s.length >= 6) out = out.split(s).join('[redacted]');
    }
    return out
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
      .replace(/\b(sk|xai|ark|ghp)-[A-Za-z0-9_-]{16,}\b/g, '[redacted-key]');
  }
  if (Array.isArray(value)) return value.map((v) => scrubSecretsInValue(v, knownSecrets, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(apiKey|api_key|secret|credential|authorization|password|token)$/i.test(k) && typeof v === 'string') {
        out[k] = '[redacted]';
      } else {
        out[k] = scrubSecretsInValue(v, knownSecrets, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/** Removes sensitive fields before persisting action args into agent_action_request.args_json. */
export function stripSensitiveArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (/^(apiKey|apiKeySecret|api_key|secret|credential|authorization|password|token|newApiKey)$/i.test(k)) continue;
    if (v === undefined) continue;
    out[k] = innerStrip(v) as unknown;
  }
  return out;
}

function innerStrip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(innerStrip);
  if (v !== null && typeof v === 'object') return stripSensitiveArgs(v as Record<string, unknown>);
  return v;
}

export async function assertChannelAllowedForProject(db: DbExecutor, projectId: string, channelId: string): Promise<void> {
  const ch = await getChannel(db, channelId);
  const policy = await getProjectPolicy(db, projectId);
  if (policy.egressPolicy === 'internal_only' && ch.zone !== 'internal') {
    throw new DomainError('FORBIDDEN', '当前项目为仅内网（internal_only）出境策略，禁止使用外部渠道「' + ch.name + '」', {
      code: 'EGRESS_BLOCKED', channelId, zone: ch.zone,
    });
  }
}

export const HARNESS_CONFIG_TOOL_NAMES = [
  'configure_provider_channel',
  'enable_model_capability',
  'set_agent_brain_model',
  'configure_model_context',
  'update_agent_settings',
] as const;
export type HarnessConfigToolName = (typeof HARNESS_CONFIG_TOOL_NAMES)[number];

export function isHarnessConfigTool(toolName: string): toolName is HarnessConfigToolName {
  return (HARNESS_CONFIG_TOOL_NAMES as readonly string[]).includes(toolName);
}

export function isVendorGenerationTool(toolName: string): boolean {
  return toolName === 'generate_image' || toolName === 'generate_video';
}

export function requiresHumanConfirmation(toolName: string): boolean {
  return isVendorGenerationTool(toolName) || isHarnessConfigTool(toolName);
}

// ---------------------------------------------------------------------------
// Self-awareness
// ---------------------------------------------------------------------------

export async function readAgentSelfConfig(
  db: Database,
  actor: Actor,
  conversationId: string,
): Promise<Record<string, unknown>> {
  const { conversation } = await requireConversationAccess(db, actor, conversationId, 'read');
  const cfg = await getPlanningConfig(db);
  const safety = await getAgentSafety(db).catch(() => ({ agentEnabled: true }));
  const sub = await resolveConfiguredPlanningSubscription(db, conversation.projectId).catch(() => null);
  const route = sub?.route ?? null;
  let channelInfo: Record<string, unknown> | null = null;
  if (route) {
    const ch = await getChannel(db, route.channelId).catch(() => null);
    channelInfo = ch
      ? { channelId: ch.id, channelName: ch.name, protocol: ch.protocol, baseUrl: ch.baseUrl, region: ch.region, zone: ch.zone, status: ch.status, hasApiKey: Boolean(ch.keyRef), keyMaskedHint: ch.keyMaskedHint }
      : { channelId: route.channelId, channelName: route.channelName, protocol: route.protocol };
  }
  const caps = await listCapabilities(db, { status: 'enabled' }).catch(() => []);
  const enabledByOp: Record<string, Array<{ channelId: string; modelId: string; modelVersion: string }>> = {};
  for (const c of caps) {
    const list = enabledByOp[c.operation] ?? (enabledByOp[c.operation] = []);
    if (list.length < 40) list.push({ channelId: c.channelId, modelId: c.modelId, modelVersion: c.modelVersion });
  }
  return {
    brain: {
      configured: sub?.configured === true && route !== null,
      modelId: route?.modelId ?? cfg.modelId,
      modelVersion: route?.modelVersion ?? cfg.modelVersion,
      operation: route?.operation ?? cfg.operation,
      region: route?.region ?? cfg.region,
      routeId: route?.routeId ?? null,
      rateVersion: sub?.rate?.version ?? null,
      paidAllowed: sub?.paidAllowed ?? false,
      disabledReason: sub?.disabledReason ?? null,
      channel: channelInfo,
    },
    limits: {
      maxOutputTokens: cfg.limits.maxOutputTokens,
      maxToolCallsPerTurn: cfg.limits.maxToolCallsPerTurn,
      maxContextChars: cfg.limits.maxContextChars,
      turnTimeoutMs: cfg.limits.turnTimeoutMs,
      contextWindow: cfg.limits.contextWindow ?? 0,
      autoCompactThreshold: cfg.limits.autoCompactThreshold ?? 0.8,
      autoCompactEnabled: cfg.limits.autoCompactEnabled ?? true,
      conversationCostLimitMinor: cfg.limits.conversationCostLimitMinor,
      turnCostLimitMinor: cfg.limits.turnCostLimitMinor,
      currency: sub?.rate?.currency ?? 'CNY',
    },
    modelMetadata: route ? await resolveModelMetadata(db, route.modelId, {
      planningContextWindow: cfg.limits.contextWindow,
      planningMaxOutputTokens: cfg.limits.maxOutputTokens,
      planningAutoCompactThreshold: cfg.limits.autoCompactThreshold,
      planningAutoCompactEnabled: cfg.limits.autoCompactEnabled,
    }).catch(() => null) : null,

    policy: {
      autoApprovePaid: cfg.autoApprovePaid === true,
      agentEnabled: safety.agentEnabled !== false,
      isInstanceAdmin: actor.instanceRole === 'admin',
      callerRole: actor.instanceRole,
    },
    enabledCapabilities: enabledByOp,
    note: '若你在本轮调用 set_agent_brain_model 切换了大脑模型，新模型将在下一轮对话生效；本轮剩余推理仍由当前模型完成。',
  };
}

export function describeSelfIdentityForPrompt(self: Record<string, unknown>, limits: PlanningLimits, autoApprovePaid: boolean): string {
  const brain = rec(self.brain);
  const ch = rec(brain.channel);
  const policy = rec(self.policy);
  const lines = [
    '【当前大脑身份（自我认知，必须如实掌握）】',
    '- 你当前的大脑模型 ID：' + String(brain.modelId ?? '未配置') + '，模型版本：' + String(brain.modelVersion ?? 'default'),
    '- 所属渠道：' + String(ch.channelName ?? '未知') + '（channelId=' + String(ch.channelId ?? '-') + '，协议=' + String(ch.protocol ?? '-') + '，Base URL=' + String(ch.baseUrl ?? '-') + '，区域=' + String(brain.region ?? '-') + '，zone=' + String(ch.zone ?? '-') + '）',
    '- 路由 routeId：' + String(brain.routeId ?? '-') + '，API 协议族：文本对话走 ' + String(textApiLabel(ch.protocol)),
    '- 本轮运行限额：单次模型响应最大输出 ' + limits.maxOutputTokens + ' tokens，模型上下文窗口 ' + (limits.contextWindow && limits.contextWindow >= 1024 ? limits.contextWindow : '按模型元数据智能匹配') + ' tokens，单轮最多 ' + limits.maxToolCallsPerTurn + ' 次工具调用，无输出空闲超时 ' + limits.turnTimeoutMs + ' 毫秒（只要模型在持续输出、流式传输工具参数或执行本地工具就不会因超时中断；连续 ' + limits.turnTimeoutMs + ' 毫秒无任何响应才会判超时）。',
    '- 写本地长文件防截断：write_project_file 单次 content 控制在 8000 字符以内，超长文件先用 mode:"overwrite" 写首段、再用 mode:"append" 分多次追加，切勿一次输出超长 JSON。',
    '- 当前用户是否实例管理员：' + (policy.isInstanceAdmin === true ? '是（可请求配置渠道/模型能力，仍需确认卡批准）' : '否（不能修改渠道/密钥/大脑配置，只能使用已配置模型）') + '；付费生成确认模式：' + (autoApprovePaid ? '免确认自动执行' : '逐次确认卡') + '。',
    '- 自我扩展能力：你具备完整 Harness 内置工具——可通过 list_provider_channels / discover_provider_models 查看和发现模型，通过 configure_provider_channel / enable_model_capability / set_agent_brain_model 发起渠道与模型配置（带确认卡），通过 call_text_model 安全调用其他已配置的文本模型当子助手，通过 generate_image / generate_video 生图生视频并用 check_generation_status 跟进结果，通过 render_screenplay_flow 渲染专业剧本流程看板。',
    '- 当用户问「你是什么模型 / 你用的哪个渠道 / 你能配置自己吗」时，直接根据以上事实准确回答，不要回答「我无法知道自己是哪个模型」。需要最新配置时调用 get_agent_self_config。',
  ];
  return lines.join('\n');
}

function textApiLabel(protocol: unknown): string {
  switch (protocol) {
    case 'openai_compatible': case 'deepseek': case 'mock_vendor': case 'internal_http': return 'openai-completions';
    case 'anthropic_compatible': return 'anthropic-messages';
    case 'gemini': return 'google-generative-ai';
    default: return '未知协议';
  }
}

export async function buildHarnessCapabilitySummary(db: Database): Promise<string> {
  const channels = await listChannels(db).catch(() => []);
  const caps = await listCapabilities(db, { status: 'enabled' }).catch(() => []);
  if (channels.length === 0) return '【实例渠道与已启用能力摘要】\n当前实例还没有配置任何模型渠道，可引导管理员通过 configure_provider_channel 添加。';
  const lines = channels.slice(0, 20).map((c) => {
    const cc = caps.filter((k) => k.channelId === c.id);
    const ops = [...new Set(cc.map((k) => k.operation))].join(', ') || '（尚未启用能力）';
    const models = [...new Set(cc.map((k) => k.modelId))].slice(0, 8).join(', ');
    return '- ' + c.name + ' [id=' + c.id + ', 协议=' + c.protocol + ', zone=' + c.zone + ', 状态=' + c.status + ', 已存Key=' + (c.keyRef ? '是' : '否') + '] 能力: ' + ops + (models ? '；模型: ' + models : '');
  });
  return '【实例渠道与已启用能力摘要（只读脱敏信息）】\n' + lines.join('\n');
}

// ---------------------------------------------------------------------------
// Channel & model listing / discovery (read-only)
// ---------------------------------------------------------------------------

export async function listProviderChannelsForAgent(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { includeCapabilities?: boolean } = {},
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const policy = await getProjectPolicy(db, projectId);
  const channels = await listChannels(db);
  const caps = input.includeCapabilities === false ? [] : await listCapabilities(db);
  return {
    egressPolicy: policy.egressPolicy,
    isInstanceAdmin: actor.instanceRole === 'admin',
    channels: channels.map((c) => {
      const blockedByEgress = policy.egressPolicy === 'internal_only' && c.zone !== 'internal';
      return {
        channelId: c.id,
        name: c.name,
        protocol: c.protocol,
        baseUrl: c.baseUrl,
        region: c.region,
        zone: c.zone,
        status: c.status,
        concurrencyLimit: c.concurrencyLimit,
        rateLimitPerMinute: c.rateLimitPerMinute,
        hasApiKey: Boolean(c.keyRef),
        keyMaskedHint: c.keyRef ? c.keyMaskedHint : null,
        rateTableVersion: c.rateTableVersion,
        dataPolicy: c.dataPolicy,
        blockedByProjectEgress: blockedByEgress,
        capabilities: caps
          .filter((cap) => cap.channelId === c.id)
          .map((cap) => ({
            id: cap.id, modelId: cap.modelId, modelVersion: cap.modelVersion, operation: cap.operation,
            region: cap.region, status: cap.status, limits: cap.limits,
          })),
      };
    }),
    supportedProtocols: CHANNEL_PROTOCOLS,
    textPlanningProtocols: ['openai_compatible', 'deepseek', 'anthropic_compatible', 'gemini', 'internal_http'],
    videoExecutionProtocols: ['ark_video', 'xai_video'],
    imageExecutionProtocols: ['openai_compatible', 'deepseek'],
  };
}

export async function discoverModelsForAgent(
  db: Database,
  box: SecretBox,
  actor: Actor,
  projectId: string,
  input: { channelId?: string; baseUrl?: string },
): Promise<Record<string, unknown>> {
  assertInstanceAdmin(actor);
  const channelId = input.channelId?.trim();
  let baseUrl = input.baseUrl?.trim();
  if (channelId) {
    await assertChannelAllowedForProject(db, projectId, channelId);
    const ch = await getChannel(db, channelId);
    if (!ch.keyRef) {
      return {
        channelId,
        needsKey: true,
        message: '该渠道尚未配置 API Key。请调用 configure_provider_channel（传 channelId 与 needApiKey: true）生成安全配置确认卡，让用户在卡片密码框里输入 Key。',
      };
    }
    if (!baseUrl) baseUrl = ch.baseUrl;
  } else if (baseUrl) {
    throw new DomainError('VALIDATION_FAILED', '为了密钥安全，请先创建渠道并通过安全配置卡保存 Key，再对已存渠道拉取模型（不支持把 Key 传给 discover_provider_models）', { code: 'KEY_INPUT_REQUIRES_CARD' });
  } else {
    throw new DomainError('VALIDATION_FAILED', '请提供 channelId');
  }
  const result = await discoverChannelModels(db, box, { channelId });
  return {
    channelId,
    baseUrl,
    endpoint: result.endpoint,
    imageCount: result.imageCount,
    videoCount: result.videoCount,
    textCount: result.models.filter((m) => m.family === 'text').length,
    models: result.models.slice(0, 200),
    hint: '确认要启用哪些模型后，调用 enable_model_capability 创建「启用模型能力」确认卡，用户批准后立即可用。',
  };
}

// ---------------------------------------------------------------------------
// Configuration actions (always require human confirmation card)
// ---------------------------------------------------------------------------

export interface PreparedHarnessAction {
  toolName: HarnessConfigToolName;
  args: Record<string, unknown>;
  needsApiKey: boolean;
  keyPurpose?: string;
}

interface NormalizedCapabilityModel {
  modelId: string;
  modelVersion: string;
  region: string;
  operation: string;
  unitAmount?: number;
  unit?: RateUnit;
  passedTests?: string[];
  limits?: Record<string, unknown>;
}

const ALLOWED_CAPABILITY_OPS = new Set(['text.chat', 'image.generate', 'image.reference', 'video.generate', 'video.firstFrame']);

function validateCapabilityAgainstProtocol(protocol: string, operation: string): void {
  if (operation === 'video.generate' || operation === 'video.firstFrame') {
    if (protocol && protocol !== 'ark_video' && protocol !== 'xai_video' && protocol !== 'mock_vendor') {
      throw new Error('协议「' + protocol + '」不支持直接启用视频生成能力：运行时视频适配器只接管 ark_video（火山方舟）与 xai_video（Grok）。如需该平台的视频模型，请将其渠道协议设为 ark_video 或 xai_video（需与服务商实际端点匹配）。');
    }
  }
  if (operation === 'image.generate' || operation === 'image.reference') {
    if (protocol && protocol !== 'openai_compatible' && protocol !== 'deepseek' && protocol !== 'mock_vendor') {
      throw new Error('协议「' + protocol + '」不支持直接启用图像生成能力：图像适配器支持 openai_compatible / deepseek（OpenAI /images 接口）。');
    }
  }
  if (operation === 'text.chat') {
    if (protocol && !textApiSupported(protocol)) {
      throw new Error('协议「' + protocol + '」不支持文本对话能力（text.chat）');
    }
  }
}

function textApiSupported(protocol: string): boolean {
  return ['openai_compatible', 'deepseek', 'anthropic_compatible', 'gemini', 'internal_http', 'mock_vendor'].includes(protocol);
}

function normalizeCapabilityModels(rawArgs: Record<string, unknown>): NormalizedCapabilityModel[] {
  const out: NormalizedCapabilityModel[] = [];
  const pushItem = (item: Record<string, unknown>, defaults?: Record<string, unknown>) => {
    const merged: Record<string, unknown> = { ...(defaults ?? {}), ...item };
    const modelId = str(merged.modelId, 120);
    const operation = str(merged.operation, 60);
    if (!modelId || !operation) return;
    if (!ALLOWED_CAPABILITY_OPS.has(operation)) {
      throw new DomainError('VALIDATION_FAILED', '不支持的模型能力操作: ' + operation + '（支持 text.chat / image.generate / image.reference / video.generate / video.firstFrame）');
    }
    const entry: NormalizedCapabilityModel = {
      modelId,
      modelVersion: str(merged.modelVersion, 120) ?? 'default',
      region: str(merged.region, 64) ?? 'cn',
      operation,
    };
    const amount = nonNegInt(merged.unitAmount);
    if (amount !== undefined) entry.unitAmount = amount;
    if (typeof merged.unit === 'string' && (['token', 'image', 'second', 'request', 'minute'] as string[]).includes(merged.unit)) {
      entry.unit = merged.unit as RateUnit;
    }
    if (Array.isArray(merged.passedTests)) {
      const tests = merged.passedTests.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim()).slice(0, 20);
      if (tests.length > 0) entry.passedTests = tests;
    }
    if (merged.limits && typeof merged.limits === 'object' && !Array.isArray(merged.limits)) {
      entry.limits = merged.limits as Record<string, unknown>;
    }
    out.push(entry);
  };
  if (Array.isArray(rawArgs.models)) {
    const defaults: Record<string, unknown> = {};
    if (typeof rawArgs.operation === 'string') defaults.operation = rawArgs.operation;
    if (rawArgs.unitAmount !== undefined) defaults.unitAmount = rawArgs.unitAmount;
    for (const item of rawArgs.models) {
      if (typeof item === 'string') pushItem({ modelId: item }, defaults);
      else if (item && typeof item === 'object') pushItem(item as Record<string, unknown>, defaults);
    }
  } else if (typeof rawArgs.modelId === 'string') {
    pushItem(rawArgs);
  }
  return out;
}

/** Validates & normalizes model-facing config arguments BEFORE creating an action request. */
export async function prepareHarnessConfigAction(
  db: Database,
  actor: Actor,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<PreparedHarnessAction> {
  assertInstanceAdmin(actor);
  if (isHarnessConfigTool(toolName)) {
    const forbiddenKey = Object.keys(rawArgs).find((k) => /^(apiKey|api_key|secret|credential|password|token)$/i.test(k) && typeof rawArgs[k] === 'string' && (rawArgs[k] as string).length >= 8);
    if (forbiddenKey) {
      throw new DomainError('VALIDATION_FAILED', '禁止在工具参数中传递 API Key（字段 ' + forbiddenKey + '）。请去掉该字段并设置 needApiKey: true，由用户在确认卡的密码框中安全输入。', { code: 'KEY_IN_TOOL_ARGS_FORBIDDEN' });
    }
  }

  if (toolName === 'configure_provider_channel') {
    const channelId = str(rawArgs.channelId, 120);
    const name = str(rawArgs.name, 120);
    const protocol = str(rawArgs.protocol, 40);
    const baseUrl = str(rawArgs.baseUrl, 2048);
    const needApiKeyRequested = rawArgs.needApiKey === true || rawArgs.updateKey === true;
    if (channelId) {
      const existing = await getChannel(db, channelId);
      const clean = stripSensitiveArgs(rawArgs);
      const nextBase = baseUrl ?? existing.baseUrl;
      const originChanged = baseUrl !== undefined && !isSameOriginBaseUrl(existing.baseUrl, nextBase);
      const needApiKey = needApiKeyRequested || originChanged;
      clean.needApiKey = needApiKey;
      if (originChanged) clean.originChanged = true;
      if (needApiKey) {
        clean.keyPurpose = originChanged
          ? '新 Base URL 与原有域名不同，为防止旧密钥泄露给新主机，必须输入新 API Key'
          : existing.keyRef ? '为渠道「' + existing.name + '」轮换/更新 API Key' : '为渠道「' + existing.name + '」首次设置 API Key';
      }
      return {
        toolName: 'configure_provider_channel', args: clean, needsApiKey: needApiKey,
        ...(typeof clean.keyPurpose === 'string' ? { keyPurpose: clean.keyPurpose } : {}),
      };
    }
    if (!name || !protocol || !baseUrl) {
      throw new DomainError('VALIDATION_FAILED', '新建渠道必须提供 name、protocol 和 baseUrl（修改已有渠道请传 channelId）');
    }
    if (!(CHANNEL_PROTOCOLS as readonly string[]).includes(protocol)) {
      throw new DomainError('VALIDATION_FAILED', '不支持的渠道协议: ' + protocol + '（可选：' + CHANNEL_PROTOCOLS.join(', ') + '）');
    }
    const clean = stripSensitiveArgs(rawArgs);
    clean.needApiKey = needApiKeyRequested;
    if (needApiKeyRequested) clean.keyPurpose = '为新渠道「' + name + '」设置 API Key';
    return {
      toolName: 'configure_provider_channel', args: clean, needsApiKey: needApiKeyRequested,
      ...(needApiKeyRequested ? { keyPurpose: '为新渠道「' + name + '」设置 API Key' } : {}),
    };
  }

  if (toolName === 'enable_model_capability') {
    const channelId = str(rawArgs.channelId, 120);
    if (!channelId) throw new DomainError('VALIDATION_FAILED', 'enable_model_capability 需要 channelId');
    const ch = await getChannel(db, channelId);
    const models = normalizeCapabilityModels(rawArgs);
    if (models.length === 0) throw new DomainError('VALIDATION_FAILED', '请通过 models 数组（或 modelId + operation）指定至少一个要启用的模型');
    if (models.length > 30) throw new DomainError('VALIDATION_FAILED', '单次最多启用 30 个模型能力');
    for (const m of models) {
      try {
        validateCapabilityAgainstProtocol(ch.protocol, m.operation);
      } catch (err) {
        throw new DomainError('VALIDATION_FAILED', err instanceof Error ? err.message : String(err), { code: 'PROTOCOL_CAPABILITY_MISMATCH', operation: m.operation });
      }
    }
    return { toolName: 'enable_model_capability', args: stripSensitiveArgs({ ...rawArgs, models }), needsApiKey: false };
  }

  if (toolName === 'set_agent_brain_model') {
    const channelId = str(rawArgs.channelId, 120);
    const modelId = str(rawArgs.modelId, 120);
    if (!channelId || !modelId) throw new DomainError('VALIDATION_FAILED', 'set_agent_brain_model 需要 channelId 和 modelId');
    const ch = await getChannel(db, channelId);
    if (!supportsTextChatProtocol(ch.protocol)) {
      throw new DomainError('VALIDATION_FAILED', '渠道「' + ch.name + '」协议为 ' + ch.protocol + '，不支持文本对话，不能设为大脑模型');
    }
    if (!ch.keyRef && ch.protocol !== 'mock_vendor') {
      return {
        toolName: 'configure_provider_channel',
        args: {
          channelId,
          needApiKey: true,
          keyPurpose: '渠道「' + ch.name + '」还没有 API Key，请先录入 Key 后再切换大脑模型',
          pendingBrainSwitch: { channelId, modelId, modelVersion: str(rawArgs.modelVersion, 120) ?? 'default', region: str(rawArgs.region, 64) ?? 'cn' },
        },
        needsApiKey: true,
        keyPurpose: '渠道「' + ch.name + '」还没有 API Key，请输入密钥以继续',
      };
    }
    return { toolName: 'set_agent_brain_model', args: stripSensitiveArgs(rawArgs), needsApiKey: false };
  }

  if (toolName === 'update_agent_settings') {
    const clean = stripSensitiveArgs(rawArgs);
    if (Object.keys(clean).length === 0) throw new DomainError('VALIDATION_FAILED', '请至少指定一项要修改的设置（autoApprovePaid、maxOutputTokens、maxToolCallsPerTurn、turnTimeoutMs、contextWindow、autoCompactThreshold 等）');
    return { toolName: 'update_agent_settings', args: clean, needsApiKey: false };
  }

  if (toolName === 'configure_model_context') {
    const clean = stripSensitiveArgs(rawArgs);
    const capId = str(clean.capabilityId, 120);
    const modelId = str(clean.modelId, 120);
    const channelId = str(clean.channelId, 120);
    if (!capId && !modelId) throw new DomainError('VALIDATION_FAILED', 'configure_model_context 需要 capabilityId，或 modelId（可搭配 channelId）');
    const cw = clean.contextWindow;
    if (cw !== undefined && (typeof cw !== 'number' || !Number.isInteger(cw) || (cw !== 0 && cw < 1024) || cw > 10000000)) {
      throw new DomainError('VALIDATION_FAILED', 'contextWindow 必须为 0（跟随元数据自动匹配）或 1024~10000000 之间的整数');
    }
    const mo = clean.maxOutputTokens;
    if (mo !== undefined && (typeof mo !== 'number' || !Number.isInteger(mo) || (mo !== 0 && mo < 256) || mo > 2000000)) {
      throw new DomainError('VALIDATION_FAILED', 'maxOutputTokens 必须为 0（按元数据）或 256~2000000 之间的整数');
    }
    const th = clean.autoCompactThreshold;
    if (th !== undefined && (typeof th !== 'number' || th < 0.1 || th > 0.95)) {
      throw new DomainError('VALIDATION_FAILED', 'autoCompactThreshold 必须在 0.1 到 0.95 之间');
    }
    return { toolName: 'configure_model_context', args: { ...clean, ...(channelId ? { channelId } : {}) }, needsApiKey: false };
  }

  throw new DomainError('VALIDATION_FAILED', '未知的配置工具: ' + toolName);
}

export function describeHarnessConfigAction(toolName: string, args: Record<string, unknown>): { title: string; summary: string } {
  if (toolName === 'configure_provider_channel') {
    const isNew = !args.channelId;
    const title = isNew ? '新增模型渠道 · ' + String(args.name ?? '') : '更新模型渠道配置';
    const parts = [
      isNew ? ('渠道名称：' + String(args.name ?? '')) : ('渠道 ID：' + String(args.channelId)),
      args.protocol ? ('协议：' + String(args.protocol)) : null,
      args.baseUrl ? ('Base URL：' + String(args.baseUrl)) : null,
      args.needApiKey === true
        ? ('需要输入 API Key：' + (typeof args.keyPurpose === 'string' ? String(args.keyPurpose) : '请在确认卡密码框粘贴 API Key，密钥会加密保存，不会写入聊天记录'))
        : '本次不修改 API Key',
    ].filter(Boolean);
    return { title, summary: parts.join('\n') };
  }
  if (toolName === 'enable_model_capability') {
    const models = Array.isArray(args.models) ? (args.models as Array<Record<string, unknown>>) : [];
    const list = models.slice(0, 8).map((m) => '- ' + String(m.modelId) + ' → ' + String(m.operation)).join('\n');
    return {
      title: '启用模型能力 · ' + models.length + ' 项',
      summary: '渠道：' + String(args.channelId) + '\n' + list + (models.length > 8 ? '\n…等 ' + models.length + ' 项' : '') + '\n批准后立即可用于对话生成与大脑切换。',
    };
  }
  if (toolName === 'set_agent_brain_model') {
    return {
      title: '切换 Agent 大脑模型',
      summary: '模型：' + String(args.modelId ?? '') + '（版本 ' + String(args.modelVersion ?? 'default') + '）\n渠道：' + String(args.channelId) + '\n确认后生效：下一轮对话由新模型接管。',
    };
  }
  if (toolName === 'configure_model_context') {
    const parts = [
      args.capabilityId ? '能力 ID：' + String(args.capabilityId) : null,
      args.modelId ? '模型：' + String(args.modelId) + (args.channelId ? '（渠道 ' + String(args.channelId) + '）' : '') : null,
      args.applySmartDefaults === true ? '应用 models.dev 智能默认填充（同时填入 contextWindow/maxOutputTokens/视觉/推理标记）' : null,
      args.contextWindow !== undefined ? '上下文窗口 contextWindow → ' + (Number(args.contextWindow) === 0 ? '自动跟随元数据' : String(args.contextWindow) + ' tokens') : null,
      args.maxOutputTokens !== undefined ? '最大输出 maxOutputTokens → ' + (Number(args.maxOutputTokens) === 0 ? '按元数据上限' : String(args.maxOutputTokens) + ' tokens') : null,
      args.autoCompactThreshold !== undefined ? '自动压缩阈值 → ' + Math.round(Number(args.autoCompactThreshold) * 100) + '%' : null,
      args.autoCompactEnabled !== undefined ? '启用自动上下文压缩 → ' + (args.autoCompactEnabled ? '是' : '否') : null,
      args.supportsVision !== undefined ? '支持视觉输入 → ' + (args.supportsVision ? '是' : '否') : null,
    ].filter(Boolean);
    return { title: '配置模型上下文与压缩参数', summary: parts.join('\n') || '更新模型上下文参数' };
  }
  if (toolName === 'update_agent_settings') {
    const labels: Record<string, string> = {
      autoApprovePaid: '付费生成免确认', maxOutputTokens: '最大输出 tokens', maxToolCallsPerTurn: '单轮工具调用上限',
      turnTimeoutMs: '无输出空闲超时(ms)', conversationCostLimitMinor: '对话预算上限(分)', turnCostLimitMinor: '单轮预算上限(分)',
      maxContextChars: '上下文快照字符上限', contextWindow: '上下文窗口 tokens(0=自动)', autoCompactThreshold: '自动压缩阈值(0.1~0.95)',
      autoCompactEnabled: '启用自动上下文压缩', agentEnabled: '启用 Agent 总开关',
    };
    const lines = Object.entries(args).map(([k, v]) => (labels[k] ?? k) + ' → ' + String(v));
    return { title: '调整 Agent 运行参数', summary: lines.join('\n') || '更新 Agent 配置' };
  }
  return { title: toolName, summary: JSON.stringify(stripSensitiveArgs(args)).slice(0, 300) };
}

function defaultRateUnit(operation: string): RateUnit {
  if (operation === 'text.chat') return 'token';
  if (operation.startsWith('image.')) return 'image';
  return 'second';
}

function capabilityVerificationFields(m: NormalizedCapabilityModel): { passedTests: string[]; limits: Record<string, unknown> } {
  const limits: Record<string, unknown> = { ...(m.limits ?? {}) };
  let baseTokens: string[];
  if (m.operation === 'text.chat') baseTokens = ['text.chat'];
  else if (m.operation === 'image.generate') baseTokens = ['text_to_image'];
  else if (m.operation === 'image.reference') baseTokens = ['image_to_image', 'param:references'];
  else baseTokens = [m.operation];
  if (m.operation === 'image.reference' && limits.maxReferences === undefined) limits.maxReferences = 4;
  // Optional image parameters (size / negativePrompt / variants / seed) are only declared when
  // explicitly listed by the caller — never fabricated silently.
  const passedTests = [...new Set([...baseTokens, ...(m.passedTests ?? [])])];
  return { passedTests, limits };
}

async function ensureRouteClassified(db: Database, actor: Actor, modelId: string, modelVersion: string, operation: string, channelId: string, region: string): Promise<void> {
  const routeId = routeKeyFor(modelId, modelVersion, operation);
  const already = await db.query<{ id: string }>(
    'SELECT id FROM route_classification WHERE route_id = ? AND channel_id = ? AND region = ?',
    [routeId, channelId, region],
  );
  if (already.rows[0]) return;
  try {
    await classifyRoute(db, actor, { routeId, channelId, region });
  } catch (err) {
    if (err instanceof DomainError && (err.code === 'CONFLICT' || rec(err.details).code === 'ROUTE_ALREADY_CLASSIFIED')) return;
    throw err;
  }
}

export interface HarnessActionResult {
  result: Record<string, unknown>;
  message: string;
}

/**
 * Executes a human-approved configuration action. `credential` comes exclusively from the
 * confirmation card's password field (never from args_json); it is encrypted via SecretBox inside
 * channels.ts and never written to result_json, events or messages.
 */
export async function executeHarnessConfigAction(
  db: Database,
  box: SecretBox,
  actor: Actor,
  projectId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  credential?: string,
): Promise<HarnessActionResult> {
  assertInstanceAdmin(actor);
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const args = stripSensitiveArgs(rawArgs);
  const secretInput = typeof credential === 'string' && credential.trim().length > 0 ? credential.trim() : undefined;

  if (toolName === 'configure_provider_channel') {
    let channelId = str(args.channelId, 120);
    let keyStoredInCreate = false;
    if (channelId) {
      const existing = await getChannel(db, channelId);
      const nextBaseUrl = str(args.baseUrl, 2048);
      const nextName = str(args.name, 120);
      const nextProtocol = str(args.protocol, 40);
      const nextStatus = args.status === 'active' || args.status === 'disabled' ? args.status : undefined;
      const originChanged = nextBaseUrl !== undefined && !isSameOriginBaseUrl(existing.baseUrl, nextBaseUrl);
      if (originChanged && !secretInput) {
        throw new DomainError('VALIDATION_FAILED', '渠道 Base URL 的域名/端口发生变化，为防止把原 API Key 发给新主机，请在确认卡密码框中同时输入新 API Key', { code: 'NEW_KEY_REQUIRED_FOR_NEW_ORIGIN' });
      }
      const patch: { name?: string; protocol?: string; baseUrl?: string; region?: string; concurrencyLimit?: number; rateLimitPerMinute?: number; dataPolicy?: Record<string, unknown>; status?: string } = {};
      if (nextName) patch.name = nextName;
      if (nextProtocol) patch.protocol = nextProtocol;
      if (nextBaseUrl) patch.baseUrl = nextBaseUrl;
      const nextRegion = str(args.region, 64);
      if (nextRegion && nextRegion !== existing.region) patch.region = nextRegion;
      if (typeof args.concurrencyLimit === 'number' && args.concurrencyLimit >= 1) patch.concurrencyLimit = Math.round(args.concurrencyLimit);
      if (typeof args.rateLimitPerMinute === 'number' && args.rateLimitPerMinute >= 1) patch.rateLimitPerMinute = Math.round(args.rateLimitPerMinute);
      if (args.dataPolicy && typeof args.dataPolicy === 'object' && !Array.isArray(args.dataPolicy)) patch.dataPolicy = { ...existing.dataPolicy, ...(args.dataPolicy as Record<string, unknown>) };
      if (nextStatus) patch.status = nextStatus;
      if (Object.keys(patch).length > 0) await updateChannel(db, actor, channelId, patch);
    } else {
      const name = str(args.name, 120);
      const protocol = str(args.protocol, 40);
      const baseUrl = str(args.baseUrl, 2048);
      if (!name || !protocol || !baseUrl) throw new DomainError('VALIDATION_FAILED', '新建渠道需要 name、protocol、baseUrl');
      const created = await createChannel(db, actor, box, {
        name, protocol, baseUrl,
        region: str(args.region, 64) ?? 'cn',
        concurrencyLimit: typeof args.concurrencyLimit === 'number' && args.concurrencyLimit >= 1 ? Math.round(args.concurrencyLimit) : 2,
        rateLimitPerMinute: typeof args.rateLimitPerMinute === 'number' && args.rateLimitPerMinute >= 1 ? Math.round(args.rateLimitPerMinute) : 60,
        ...(secretInput ? { apiKey: secretInput, keyLabel: 'agent-setup' } : {}),
      });
      channelId = created.id;
      keyStoredInCreate = Boolean(secretInput);
    }
    if (!channelId) throw new DomainError('VALIDATION_FAILED', '未获得 channelId');
    const cid: string = channelId;
    let keyChanged = false;
    if (secretInput && !keyStoredInCreate) {
      const after = await getChannel(db, cid);
      if (after.keyRef) {
        await rotateChannelKey(db, actor, box, { channelId: cid, secret: secretInput, label: 'agent-card', note: 'Agent 配置卡安全录入' });
      } else {
        await setChannelKey(db, actor, box, { channelId: cid, secret: secretInput, label: 'agent-card' });
      }
      keyChanged = true;
    } else if (keyStoredInCreate) {
      keyChanged = true;
    }

    const finalChannel = await getChannel(db, cid);
    let brainSwitch: Record<string, unknown> | null = null;
    if (args.pendingBrainSwitch && typeof args.pendingBrainSwitch === 'object') {
      const sw = args.pendingBrainSwitch as Record<string, unknown>;
      if (finalChannel.keyRef || finalChannel.protocol === 'mock_vendor') {
        const res = await selectAgentModel(db, actor, {
          channelId: cid,
          modelId: String(sw.modelId),
          ...(typeof sw.modelVersion === 'string' ? { modelVersion: sw.modelVersion } : {}),
          ...(typeof sw.region === 'string' ? { region: sw.region } : {}),
        });
        brainSwitch = { modelId: res.modelId, channelId: res.channelId };
      }
    }

    const result: Record<string, unknown> = {
      kind: 'channel_config',
      configured: true,
      channel: {
        channelId: finalChannel.id, name: finalChannel.name, protocol: finalChannel.protocol,
        baseUrl: finalChannel.baseUrl, region: finalChannel.region, zone: finalChannel.zone,
        status: finalChannel.status, hasApiKey: Boolean(finalChannel.keyRef), keyMaskedHint: finalChannel.keyMaskedHint,
      },
      keyUpdated: keyChanged,
      ...(brainSwitch ? { brainSwitch } : {}),
    };
    const message = '渠道「' + finalChannel.name + '」配置已保存' + (keyChanged ? '，API Key 已用 AES-256-GCM 加密保存' : '（API Key 保持不变）') + '。' + (brainSwitch ? '大脑模型已同步切换为 ' + String(brainSwitch.modelId) + '（下一轮生效）。' : '可继续调用 discover_provider_models 拉取模型，或 enable_model_capability 启用能力。');
    return { result, message };
  }

  if (toolName === 'enable_model_capability') {
    const channelId = str(args.channelId, 120);
    if (!channelId) throw new DomainError('VALIDATION_FAILED', '缺少 channelId');
    const channel = await getChannel(db, channelId);
    if (channel.status !== 'active') throw new DomainError('CONFLICT', '渠道「' + channel.name + '」当前处于停用状态，请先启用渠道');
    if (!channel.keyRef && channel.protocol !== 'mock_vendor') {
      throw new DomainError('VALIDATION_FAILED', '渠道「' + channel.name + '」尚未保存 API Key，请先通过 configure_provider_channel 配置卡录入 Key', { code: 'NO_ACTIVE_KEY' });
    }
    const models = normalizeCapabilityModels(args);
    if (models.length === 0) throw new DomainError('VALIDATION_FAILED', 'models 为空');
    const existingCaps = await listCapabilities(db, { channelId });
    const nowIso = new Date().toISOString();
    const enabledList: Array<{ modelId: string; modelVersion: string; operation: string; region: string; routeId: string }> = [];

    for (const m of models) {
      try {
        validateCapabilityAgainstProtocol(channel.protocol, m.operation);
        if (m.operation === 'text.chat' && args.allowKindOverride !== true) {
          const low = m.modelId.toLowerCase();
          if (/(^|[-_])h3[-_][a-z]|seedance|gpt-image|cogview|seedream|dall-e/.test(low)) {
            throw new Error('模型「' + m.modelId + '」是图像/视频生成模型，不能作为 text.chat 对话大脑。请改传 operation: "image.generate" 或 "video.generate"（如确需强制开启请传 allowKindOverride:true）。');
          }
        }
      } catch (err) {
        throw new DomainError('VALIDATION_FAILED', err instanceof Error ? err.message : String(err), { code: 'PROTOCOL_CAPABILITY_MISMATCH' });
      }
      const { passedTests, limits } = capabilityVerificationFields(m);
      const docUrl = /^https?:\/\//i.test(channel.baseUrl) ? channel.baseUrl : 'https://docs.local.invalid';
      const found = existingCaps.find((c) => c.modelId === m.modelId && c.modelVersion === m.modelVersion && c.operation === m.operation && c.region === m.region);
      if (found) {
        await updateCapability(db, actor, found.id, {
          status: 'enabled',
          lastVerifiedAt: nowIso,
          passedTests: [...new Set([...found.passedTests, ...passedTests])],
          limits: { ...found.limits, ...limits },
        });
      } else {
        const created = await createCapability(db, actor, channelId, {
          modelId: m.modelId, modelVersion: m.modelVersion, operation: m.operation, region: m.region,
          status: 'enabled', documentationUrl: docUrl, lastVerifiedAt: nowIso, passedTests, limits,
        });
        existingCaps.push(created);
      }
      await ensureRouteClassified(db, actor, m.modelId, m.modelVersion, m.operation, channelId, m.region);
      enabledList.push({ modelId: m.modelId, modelVersion: m.modelVersion, operation: m.operation, region: m.region, routeId: routeKeyFor(m.modelId, m.modelVersion, m.operation) });
    }

    const existingItems: RateItemInput[] = channel.rateTableVersion
      ? (await getRateVersion(db, channelId, channel.rateTableVersion)).items.map((i) => ({
          operation: i.operation, unit: i.unit, variant: i.variant, unitAmount: i.unitAmount, minimumCharge: i.minimumCharge, spec: i.spec,
        }))
      : [];
    const changedOps = new Map<string, NormalizedCapabilityModel>();
    for (const m of models) changedOps.set(m.operation, m);
    for (const [op, m] of changedOps) {
      const unit = m.unit ?? defaultRateUnit(op);
      const amount = m.unitAmount ?? 0;
      const idx = existingItems.findIndex((i) => i.operation === op && i.unit === unit && (i.variant ?? 'default') === 'default');
      if (idx >= 0) {
        if (m.unitAmount !== undefined) existingItems[idx] = { ...existingItems[idx]!, unitAmount: m.unitAmount };
      } else {
        existingItems.push({ operation: op, unit, variant: 'default', unitAmount: amount, minimumCharge: 0, spec: {} });
      }
    }
    if (existingItems.length > 0) {
      await publishRateVersion(db, actor, channelId, {
        version: 'harness-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4),
        currency: 'CNY',
        note: 'Agent 启用模型能力自动合并费率项',
        items: existingItems,
      });
    }

    return {
      result: { kind: 'capability_enabled', enabled: true, channelId, channelName: channel.name, models: enabledList },
      message: '已在渠道「' + channel.name + '」启用 ' + enabledList.length + ' 项模型能力（含路由分类与费率卡），现在即可在对话中调用。',
    };
  }

  if (toolName === 'set_agent_brain_model') {
    const res = await selectAgentModel(db, actor, {
      channelId: str(args.channelId, 120) ?? '',
      modelId: str(args.modelId, 120) ?? '',
      ...(str(args.modelVersion, 120) ? { modelVersion: str(args.modelVersion, 120)! } : {}),
      ...(str(args.region, 64) ? { region: str(args.region, 64)! } : {}),
      ...(nonNegInt(args.tokenUnitAmountMinor) !== undefined ? { tokenUnitAmountMinor: nonNegInt(args.tokenUnitAmountMinor)! } : {}),
      ...(typeof args.autoApprovePaid === 'boolean' ? { autoApprovePaid: args.autoApprovePaid } : {}),
    });
    return {
      result: { kind: 'brain_switched', brainChanged: true, modelId: res.modelId, channelId: res.channelId, autoApprovePaid: res.config.autoApprovePaid },
      message: 'Agent 大脑模型已切换为「' + res.modelId + '」（下一轮对话生效）。',
    };
  }

  if (toolName === 'configure_model_context') {
    let target: CapabilityRecord | null = null;
    const capId = str(args.capabilityId, 120);
    const modelId = str(args.modelId, 120);
    const channelId = str(args.channelId, 120);
    if (capId) target = await getCapability(db, capId);
    else if (modelId) {
      const all = await listCapabilities(db, channelId ? { channelId } : {});
      const matches = all.filter((c) => c.modelId === modelId);
      if (matches.length === 0) throw new DomainError('NOT_FOUND', '未找到模型「' + modelId + '」对应的能力记录，请先通过 enable_model_capability 启用该模型');
      target = matches.find((c) => c.operation === 'text.chat') ?? matches[0]!;
    }
    if (!target) throw new DomainError('NOT_FOUND', '模型能力不存在');
    let limits: Record<string, unknown> = { ...target.limits };
    let metaInfo: ResolvedModelMeta | null = null;
    if (args.applySmartDefaults === true) {
      const smart = await buildSmartLimitsPatch(db, target.modelId, limits);
      limits = smart.limits;
      metaInfo = smart.meta;
    } else {
      metaInfo = await resolveModelMetadata(db, target.modelId, { limits });
    }
    const cw = args.contextWindow;
    const mo = args.maxOutputTokens;
    if (typeof cw === 'number' && Number.isInteger(cw)) {
      if (cw === 0) delete limits.contextWindow;
      else limits.contextWindow = Math.max(1024, cw);
    }
    if (typeof mo === 'number' && Number.isInteger(mo)) {
      if (mo === 0) delete limits.maxOutputTokens;
      else limits.maxOutputTokens = Math.max(256, mo);
    }
    if (typeof args.autoCompactThreshold === 'number') limits.autoCompactThreshold = Math.min(0.95, Math.max(0.1, args.autoCompactThreshold));
    if (typeof args.autoCompactEnabled === 'boolean') limits.autoCompactEnabled = args.autoCompactEnabled;
    if (typeof args.supportsVision === 'boolean') limits.supportsVision = args.supportsVision;
    if (typeof args.supportsReasoning === 'boolean') limits.supportsReasoning = args.supportsReasoning;
    limits.metadataUpdatedAt = new Date().toISOString();
    // Keep maxOutputTokens below half of contextWindow when contextWindow is explicitly set, so input budget never collapses to 0.
    const finalCw = typeof limits.contextWindow === 'number' ? limits.contextWindow : metaInfo.contextWindow;
    const finalMo = typeof limits.maxOutputTokens === 'number' ? limits.maxOutputTokens : metaInfo.maxOutputTokens;
    if (finalMo >= finalCw) limits.maxOutputTokens = Math.max(256, Math.floor(finalCw * 0.5));
    const updated = await updateCapability(db, actor, target.id, { limits });
    return {
      result: {
        kind: 'model_context_configured', capabilityId: updated.id, modelId: updated.modelId, channelId: updated.channelId,
        limits: updated.limits, resolved: await resolveModelMetadata(db, updated.modelId, { limits: updated.limits }),
      },
      message: '模型「' + updated.modelId + '」的上下文与压缩参数已更新（contextWindow=' + (limits.contextWindow ?? '自动') + '，maxOutputTokens=' + (limits.maxOutputTokens ?? '按元数据') + '，自动压缩阈值=' + Math.round(Number(limits.autoCompactThreshold ?? 0.8) * 100) + '%）。',
    };
  }

  if (toolName === 'update_agent_settings') {
    const patch: { autoApprovePaid?: boolean; autoCompactEnabled?: boolean; maxOutputTokens?: number; maxToolCallsPerTurn?: number; turnTimeoutMs?: number; maxContextChars?: number; contextWindow?: number; autoCompactThreshold?: number; conversationCostLimitMinor?: number; turnCostLimitMinor?: number } = {};
    if (typeof args.autoApprovePaid === 'boolean') patch.autoApprovePaid = args.autoApprovePaid;
    if (typeof args.autoCompactEnabled === 'boolean') patch.autoCompactEnabled = args.autoCompactEnabled;
    if (typeof args.autoCompactThreshold === 'number' && args.autoCompactThreshold >= 0.1 && args.autoCompactThreshold <= 0.95) patch.autoCompactThreshold = args.autoCompactThreshold;
    if (typeof args.contextWindow === 'number' && Number.isSafeInteger(args.contextWindow) && (args.contextWindow === 0 || args.contextWindow >= 1024)) patch.contextWindow = args.contextWindow;
    for (const k of ['maxOutputTokens', 'maxToolCallsPerTurn', 'turnTimeoutMs', 'maxContextChars', 'conversationCostLimitMinor', 'turnCostLimitMinor'] as const) {
      const v = args[k];
      if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) patch[k] = v;
    }
    const updated: { autoApprovePaid?: boolean; limits: unknown } = Object.keys(patch).length > 0
      ? (await updatePlanningConfig(db, actor, patch)).config
      : await getPlanningConfig(db);
    if (typeof args.agentEnabled === 'boolean') {
      await updateAgentSafety(db, actor, { agentEnabled: args.agentEnabled });
    }
    return {
      result: {
        kind: 'settings_updated', updated: true,
        autoApprovePaid: updated.autoApprovePaid === true, limits: updated.limits,
        ...(typeof args.agentEnabled === 'boolean' ? { agentEnabled: args.agentEnabled } : {}),
      },
      message: 'Agent 运行参数已更新' + (args.autoApprovePaid !== undefined ? '（付费免确认：' + (args.autoApprovePaid ? '开启' : '关闭') + '）' : '') + '。',
    };
  }

  throw new DomainError('VALIDATION_FAILED', '未知的配置动作: ' + toolName);
}

// ---------------------------------------------------------------------------
// Delegated text model call (server-side sandbox, no child tools)
// ---------------------------------------------------------------------------

export interface DelegatedTextResult {
  text: string;
  modelId: string;
  modelVersion: string;
  channelId: string;
  channelName: string;
  tokensIn: number;
  tokensOut: number;
  costMinor: number;
  currency: string;
  truncated: boolean;
  durationMs: number;
}

function providerForProtocol(protocol: string): 'openai' | 'anthropic' | 'google' {
  if (protocol === 'anthropic_compatible') return 'anthropic';
  if (protocol === 'gemini') return 'google';
  return 'openai';
}

function providerApiForProtocol(protocol: string): 'openai-completions' | 'anthropic-messages' | 'google-generative-ai' | null {
  switch (protocol) {
    case 'openai_compatible': case 'deepseek': case 'mock_vendor': case 'internal_http': return 'openai-completions';
    case 'anthropic_compatible': return 'anthropic-messages';
    case 'gemini': return 'google-generative-ai';
    default: return null;
  }
}

function providerBaseUrl(channelBaseUrl: string, protocol = 'openai_compatible'): string {
  return normalizeTextProviderBaseUrl(channelBaseUrl, protocol);
}

/**
 * Calls another configured text model as a bounded, tool-less sub-assistant. The credential is
 * decrypted in memory and injected only into the Pi stream closure; only text, token usage and
 * computed cost are returned. Project egress policy and conversation/turn budgets are enforced.
 */
export async function runDelegatedTextModel(
  db: Database,
  box: SecretBox,
  actor: Actor,
  conversationId: string,
  input: { channelId?: string; modelId?: string; prompt: string; systemPrompt?: string; maxTokens?: number; turnSpentMinor?: number },
  signal?: AbortSignal,
): Promise<DelegatedTextResult> {
  const startedAt = Date.now();
  const { conversation } = await requireConversationAccess(db, actor, conversationId, 'content_write');
  const cfg = await getPlanningConfig(db);
  const limits = cfg.limits;
  if (conversation.planningCostMinor >= limits.conversationCostLimitMinor) {
    throw new DomainError('FORBIDDEN', '本对话 token 费用额度已用尽，无法调用子模型', { code: 'PLANNING_CONVERSATION_LIMIT_REACHED' });
  }
  if ((input.turnSpentMinor ?? 0) >= limits.turnCostLimitMinor) {
    throw new DomainError('FORBIDDEN', '本轮对话 token 费用已达单轮上限，请缩小子任务或直接由主模型处理', { code: 'PLANNING_TURN_LIMIT_REACHED' });
  }
  const prompt = str(input.prompt, 24000);
  if (!prompt) throw new DomainError('VALIDATION_FAILED', 'call_text_model 需要非空 prompt（子模型看不到主对话历史，请把必要上下文写进 prompt）');
  const systemPrompt = str(input.systemPrompt, 4000);
  const maxTokens = Math.min(32768, Math.max(64, typeof input.maxTokens === 'number' && Number.isSafeInteger(input.maxTokens) ? input.maxTokens : 8192));

  const capRows = await db.query<{ channel_id: string; model_id: string; model_version: string; region: string; protocol: string; channel_name: string; channel_status: string }>(
    "SELECT rc.channel_id, rc.model_id, rc.model_version, rc.region, c.protocol, c.name AS channel_name, c.status AS channel_status FROM route_capability rc JOIN provider_channel c ON c.id = rc.channel_id WHERE rc.status = 'enabled' AND rc.operation = 'text.chat' ORDER BY rc.created_at ASC",
  );
  const requestedModel = str(input.modelId, 120);
  const requestedChannel = str(input.channelId, 120);
  const candidates = capRows.rows.filter((r) => {
    if (requestedChannel && r.channel_id !== requestedChannel) return false;
    if (requestedModel && r.model_id !== requestedModel) return false;
    if (r.channel_status !== 'active') return false;
    if (!supportsTextChatProtocol(r.protocol) || looksLikeVideoModelId(r.model_id)) return false;
    return providerApiForProtocol(r.protocol) !== null;
  });

  let chosen: { channel_id: string; model_id: string; model_version: string; region: string } | null = null;
  let lastBlockReason: unknown = null;
  for (const cand of candidates.slice(0, 12)) {
    try {
      await assertChannelAllowedForProject(db, conversation.projectId, cand.channel_id);
      chosen = cand;
      break;
    } catch (err) {
      lastBlockReason = err;
    }
  }
  if (!chosen) {
    if (lastBlockReason) throw lastBlockReason;
    throw new DomainError('VALIDATION_FAILED', requestedModel || requestedChannel
      ? '没有找到符合条件的已启用文本对话模型（请先用 list_provider_channels 查看已启用能力，必要时用 enable_model_capability 启用）'
      : '当前没有已启用的文本对话模型可用于子任务委派', { code: 'TEXT_ROUTE_NOT_CONFIGURED' });
  }
  const picked = chosen;
  const resolved = await resolveRouteCapability(db, {
    channelId: picked.channel_id, modelId: picked.model_id, modelVersion: picked.model_version,
    operation: 'text.chat', region: picked.region, projectId: conversation.projectId,
  });
  if (!resolved.rateVersion) throw new DomainError('CONFLICT', '目标文本模型渠道缺少费率版本', { code: 'PLANNING_RATE_NOT_FOUND' });
  const rateItem = resolved.rateVersion.items.find((i) => i.operation === 'text.chat' && i.unit === 'token' && i.variant === 'default')
    ?? resolved.rateVersion.items.find((i) => i.operation === 'text.chat' && i.unit === 'token');
  const { secret } = await readActiveChannelCredential(db, picked.channel_id, box);
  const api = providerApiForProtocol(resolved.channel.protocol);
  if (!api) throw new DomainError('VALIDATION_FAILED', '该渠道协议不支持文本对话', { code: 'PROTOCOL_UNSUPPORTED' });
  const modelObj = {
    id: picked.model_id, name: picked.model_id, api, provider: providerForProtocol(resolved.channel.protocol),
    baseUrl: providerBaseUrl(resolved.channel.baseUrl, resolved.channel.protocol), reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens,
  };
  const subController = new AbortController();
  const idleLimitMs = Math.min(15 * 60_000, Math.max(30_000, limits.turnTimeoutMs));
  let lastSubActivityAt = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - lastSubActivityAt >= idleLimitMs) subController.abort();
  }, Math.max(500, Math.min(10_000, Math.floor(idleLimitMs / 5))));
  timer.unref?.();
  const onOuterAbort = () => subController.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  let text = '';
  let tokensIn = 0;
  let tokensOut = 0;
  let stopReason = 'stop';
  let errorMsg: string | null = null;
  try {
    const { normalizeContext } = await import('@earendil-works/pi-ai');
    const transcript = normalizeContext({
      systemPrompt: (systemPrompt ? systemPrompt + '\n\n' : '') + '你是被主导演 Agent 调用的专业子模型助手。只完成指定子任务并直接输出结果文本；你没有工具权限，不要编造工具调用，不要输出与任务无关的寒暄。',
      messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
    });
    const streamOptions = { apiKey: secret, maxTokens, signal: subController.signal, onProviderStreamEvent: () => { lastSubActivityAt = Date.now(); } };
    let stream: AsyncIterable<{ type: string; delta?: string; message?: { content?: Array<{ type?: string; text?: string }>; usage?: { input?: number; output?: number }; stopReason?: string; errorMessage?: string }; error?: { errorMessage?: string; usage?: { input?: number; output?: number } } }>;
    if (api === 'anthropic-messages') {
      const mod = await import('@earendil-works/pi-ai/api/anthropic-messages');
      stream = mod.streamSimple(modelObj as never, transcript, streamOptions as never) as never;
    } else if (api === 'google-generative-ai') {
      const mod = await import('@earendil-works/pi-ai/api/google-generative-ai');
      stream = mod.streamSimple(modelObj as never, transcript, streamOptions as never) as never;
    } else {
      const mod = await import('@earendil-works/pi-ai/api/openai-completions');
      stream = mod.streamSimple(modelObj as never, transcript, streamOptions as never) as never;
    }
    for await (const ev of stream) {
      lastSubActivityAt = Date.now();
      if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
        text += ev.delta;
      } else if (ev.type === 'done' && ev.message) {
        if (ev.message.usage) { tokensIn = ev.message.usage.input ?? 0; tokensOut = ev.message.usage.output ?? 0; }
        if (ev.message.stopReason) stopReason = ev.message.stopReason;
        if (ev.message.errorMessage) errorMsg = ev.message.errorMessage;
      } else if (ev.type === 'error') {
        if (ev.error?.errorMessage) errorMsg = ev.error.errorMessage;
        if (ev.error?.usage) { tokensIn = Math.max(tokensIn, ev.error.usage.input ?? 0); tokensOut = Math.max(tokensOut, ev.error.usage.output ?? 0); }
        stopReason = 'error';
      }
    }
  } catch (err) {
    throw new DomainError('UPSTREAM_UNAVAILABLE', '子模型调用失败：' + String(scrubSecretsInValue(err instanceof Error ? err.message : String(err), [secret])).slice(0, 300));
  } finally {
    clearInterval(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }

  if (errorMsg || stopReason === 'error') {
    const salvaged = salvageTruncatedAssistantMessage({
      role: 'assistant', content: text.trim() ? [{ type: 'text', text }] : [], stopReason: 'error', errorMessage: errorMsg ?? '',
    } as never);
    if (salvaged && text.trim()) {
      stopReason = 'stop';
      errorMsg = null;
    } else {
      const friendly = describeUpstreamStreamError(String(scrubSecretsInValue(errorMsg ?? 'unknown upstream error', [secret])).slice(0, 300));
      throw new DomainError('UPSTREAM_UNAVAILABLE', '子模型「' + picked.model_id + '」返回错误：' + friendly);
    }
  }
  const costMinor = computePlanningCost(rateItem?.unitAmount ?? 0, tokensIn + tokensOut, rateItem?.minimumCharge ?? 0);
  return {
    text: text.slice(0, 32000),
    modelId: picked.model_id,
    modelVersion: picked.model_version,
    channelId: picked.channel_id,
    channelName: resolved.channel.name,
    tokensIn,
    tokensOut,
    costMinor,
    currency: resolved.rateVersion.currency,
    truncated: text.length > 32000 || stopReason === 'length',
    durationMs: Date.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------
// Generation status & media resolution
// ---------------------------------------------------------------------------

export async function resolveVideoJobMedia(db: DbExecutor, projectId: string, job: { id: string; resultRef: string | null; resultChecksum?: string | null }): Promise<{ mediaObjectId: string; fileId: string } | null> {
  const ref = job.resultRef;
  if (!ref || !ref.startsWith('private://')) return null;
  const storageKey = ref.slice('private://'.length);
  const rows = await db.query<{ mediaObjectId: string; fileId: string }>(
    'SELECT mo.id AS mediaObjectId, mo.file_id AS fileId FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id WHERE mo.project_id = ? AND pf.storage_key = ? LIMIT 1',
    [projectId, storageKey],
  );
  return rows.rows[0] ?? null;
}

export async function readGenerationStatus(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { generationId?: string; jobId?: string },
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'read');
  if (input.generationId) {
    const genExists = await db.query<{ id: string }>('SELECT id FROM image_generation WHERE id = ? AND project_id = ? LIMIT 1', [input.generationId, projectId]);
    if (!genExists.rows[0]) {
      return {
        kind: 'image', generationId: input.generationId, status: 'not_found', isTerminal: true, canCancel: false,
        errorCode: 'NOT_FOUND', errorMessage: '该生图任务记录已不存在（可能已被系统定期清理），可直接删除此卡片或重新提交。',
        detail: '该生图任务记录已不存在（可能已被系统定期清理），可直接删除此卡片或重新提交。',
        readyCount: 0, failedCount: 0, candidateCount: 0, candidates: [], readyFiles: [],
      };
    }
    const gen = await getImageGeneration(db, actor, projectId, input.generationId);
    const candidateIds = gen.candidates.map((c) => c.jobId).filter((x): x is string => typeof x === 'string' && x.length > 0);
    const jobDetails = new Map<string, { state: string; errorCode: string | null; errorMessage: string | null; updatedAt: string; attemptNo: number }>();
    if (candidateIds.length > 0) {
      const jr = await db.query<{ id: string; state: string; error_code: string | null; error_message: string | null; updated_at: string | Date; attempt_no: number | string }>(
        'SELECT id, state, error_code, error_message, updated_at, attempt_no FROM job WHERE id IN (' + candidateIds.map(() => '?').join(', ') + ')',
        candidateIds,
      );
      for (const r of jr.rows) {
        jobDetails.set(r.id, { state: r.state, errorCode: r.error_code, errorMessage: r.error_message, updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at), attemptNo: Number(r.attempt_no) });
      }
    }
    const candidates = gen.candidates.map((c) => {
      const jd = c.jobId ? jobDetails.get(c.jobId) : undefined;
      const isFailed = c.status === 'failed' || jd?.state === 'failed' || jd?.state === 'rejected' || jd?.state === 'cancelled' || jd?.state === 'expired' || jd?.state === 'acceptance_unknown';
      const errMsg = c.status === 'failed' ? null : (jd && (jd.errorCode || jd.errorMessage) ? (jd.errorMessage ?? jd.errorCode) : null);
      const candidateState = isFailed ? 'failed' : (jd?.state ?? 'queued');
      return {
        candidateId: c.id, status: isFailed ? 'failed' : c.status, jobState: candidateState,
        fileId: c.fileId, mediaObjectId: c.mediaObjectId,
        contentType: c.contentType, width: c.width, height: c.height, jobId: c.jobId,
        errorCode: c.status === 'failed' ? (c.errorCode ?? jd?.errorCode ?? null) : (errMsg || isFailed ? (jd?.errorCode ?? 'JOB_FAILED') : null),
        errorMessage: c.status === 'failed' ? (c.errorMessage ?? jd?.errorMessage ?? null) : errMsg,
        attemptNo: jd?.attemptNo ?? null, updatedAt: jd?.updatedAt ?? null,
      };
    });
    const failedCount = candidates.filter((c) => c.status === 'failed').length;
    const readyCount = candidates.filter((c) => c.status === 'ready').length;
    const wasCancelled = gen.errorCode === 'CANCELLED' || candidates.length > 0 && candidates.every((c) => c.status === 'failed' && (c.errorCode === 'CANCELLED' || c.jobState === 'cancelled'));
    const hasAttentionError = !wasCancelled && candidates.some((c) => c.status !== 'ready' && (c.errorCode !== 'CANCELLED') && Boolean(c.errorMessage || c.errorCode));
    const effectiveStatus = wasCancelled && readyCount === 0 ? 'cancelled'
      : gen.status === 'succeeded' || gen.status === 'partial' ? gen.status
      : failedCount === candidates.length && candidates.length > 0 ? 'failed'
      : readyCount > 0 && failedCount > 0 && readyCount + failedCount === candidates.length ? 'partial'
      : gen.status;
    return {
      kind: 'image',
      generationId: gen.id,
      status: effectiveStatus,
      modelId: gen.route.modelId,
      channelId: gen.route.channelId,
      candidateCount: gen.candidateCount,
      readyCount, failedCount,
      errorCode: wasCancelled ? 'CANCELLED' : (gen.errorCode ?? (hasAttentionError ? (candidates.find((c) => c.errorCode)?.errorCode ?? null) : null)),
      errorMessage: wasCancelled ? '已取消本次生成' : (gen.errorMessage ?? (hasAttentionError ? (candidates.find((c) => c.errorMessage)?.errorMessage ?? null) : null)),
      isTerminal: effectiveStatus !== 'pending' && effectiveStatus !== 'running',
      candidates,
      readyFiles: candidates.filter((c) => c.status === 'ready' && c.fileId).map((c) => ({ fileId: c.fileId, mediaObjectId: c.mediaObjectId })),
      hint: effectiveStatus === 'succeeded'
        ? '图片已全部生成完成并保存到项目媒体库。'
        : wasCancelled
          ? '本次生成已被用户取消，可在卡片上点击重新生成。'
          : (effectiveStatus === 'failed' || effectiveStatus === 'partial' || failedCount > 0)
            ? '存在失败候选：请阅读 errorCode / errorMessage 判断是 Key 权限(403/401)、渠道协议不匹配、参数被拒还是拥挤限流；用户可在卡片上重试或取消。'
            : '任务仍在后台执行，完成后卡片会自动显示图片；可用 list_generations 一次查看项目全部近期生图/生视频任务状态。',
    };
  }
  if (input.jobId) {
    const jobExists = await db.query<{ id: string }>('SELECT id FROM job WHERE id = ? AND project_id = ? LIMIT 1', [input.jobId, projectId]);
    if (!jobExists.rows[0]) {
      return {
        kind: 'video', jobId: input.jobId, jobState: 'not_found', status: 'not_found', isTerminal: true, canCancel: false,
        errorCode: 'NOT_FOUND', errorMessage: '该后台任务记录已不存在（可能已被清理），可直接删除此卡片或点击重新生成。',
        detail: '该后台任务记录已不存在（可能已被清理），可直接删除此卡片或点击重新生成。',
        fileId: null, mediaObjectId: null, readyFiles: [],
      };
    }
    const job = await getJobRecord(db, input.jobId);
    if (job.projectId !== projectId) throw new DomainError('NOT_FOUND', 'job not found in this project', { jobId: input.jobId });
    const protoRow = job.channelId ? await db.query<{ protocol: string; name: string }>('SELECT protocol, name FROM provider_channel WHERE id = ?', [job.channelId]) : { rows: [] };
    const protocol = protoRow.rows[0]?.protocol ?? null;
    const channelName = protoRow.rows[0]?.name ?? null;
    let media: { mediaObjectId: string; fileId: string } | null = null;
    let candidateFailed = false;
    let candidateErr: string | null = null;
    let candidateCode: string | null = null;
    if (job.kind === 'video.generate' || job.kind.startsWith('video.') || job.kind.startsWith('local.video')) {
      if (job.state === 'succeeded') {
        media = await resolveVideoJobMedia(db, projectId, job);
        if (!media) {
          const { resolveJobOutputMediaByStorageKey } = await import('./video-edit.js');
          media = await resolveJobOutputMediaByStorageKey(db, projectId, job.resultRef);
        }
      }
    } else if (job.kind === 'image.candidate') {
      const rows = await db.query<{ status: string; file_id: string | null; media_object_id: string | null; generation_id: string; error_code: string | null; error_message: string | null }>(
        'SELECT status, file_id, media_object_id, generation_id, error_code, error_message FROM image_candidate WHERE job_id = ? AND project_id = ? LIMIT 1',
        [job.id, projectId],
      );
      const c = rows.rows[0];
      if (c) {
        if (c.file_id) media = { fileId: c.file_id, mediaObjectId: c.media_object_id ?? '' };
        candidateFailed = c.status === 'failed';
        candidateErr = c.error_message;
        candidateCode = c.error_code;
      }
    }
    // Map DB job state truthfully: acceptance_unknown is NEVER reported as plain 'running'!
    let status: string;
    if (job.state === 'succeeded') status = 'succeeded';
    else if (job.state === 'cancelled') status = 'cancelled';
    else if (candidateFailed || job.state === 'failed' || job.state === 'rejected' || job.state === 'expired') status = 'failed';
    else if (job.state === 'acceptance_unknown') status = 'error';
    else status = 'running';
    const elapsedSeconds = Math.max(0, Math.round((Date.now() - Date.parse(job.createdAt)) / 1000));
    const hasTransientIssue = !status.startsWith('succeeded') && status !== 'failed' && status !== 'cancelled' && Boolean(job.errorCode || job.errorMessage);
    const isLocalMedia = job.kind.startsWith('local.');
    let localLabel = '';
    if (isLocalMedia) {
      try { localLabel = String(job.payload.label ?? ''); } catch { localLabel = ''; }
    }
    return {
      kind: (job.kind.startsWith('video') || job.kind.startsWith('local.video')) ? 'video' : job.kind.startsWith('image') ? 'image' : 'other',
      jobId: job.id, jobState: job.state, status,
      ...(isLocalMedia ? { localJob: true, label: localLabel || '本地视频处理' } : {}),
      isTerminal: status !== 'running' && status !== 'error',
      canCancel: status === 'running' || status === 'error',
      attemptNo: job.attemptNo, nextRunAt: job.nextRunAt, elapsedSeconds,
      channelId: job.channelId, channelName, protocol,
      modelId: typeof job.payload.model === 'string' ? job.payload.model : undefined,
      errorCode: candidateCode ?? job.errorCode ?? null,
      errorMessage: candidateErr ?? job.errorMessage ?? null,
      detail: status === 'error'
        ? '任务提交结果异常（acceptance_unknown），已停止自动重试。原因：' + String(job.errorMessage ?? job.errorCode ?? '上游未确认接单') + '。可点击取消后换渠道类型或模型重试。'
        : status === 'failed' || status === 'cancelled'
          ? String(candidateErr ?? job.errorMessage ?? '任务已结束（' + status + '）')
          : hasTransientIssue
            ? '最近一次尝试遇到可恢复错误（' + String(job.errorCode ?? '') + '），Worker 会自动重试：' + String(job.errorMessage ?? '')
            : isLocalMedia
              ? '本地视频处理正在后台运行（' + (localLabel || job.kind) + '，已运行 ' + String(elapsedSeconds) + ' 秒，不消耗模型额度），完成后会自动显示成片。'
              : '任务正在后台排队/生成中（已运行 ' + String(elapsedSeconds) + ' 秒），完成后会自动显示。',
      fileId: media?.fileId ?? null, mediaObjectId: media?.mediaObjectId ?? null,
      readyFiles: media ? [media] : [],
    };
  }
  throw new DomainError('VALIDATION_FAILED', '请提供 generationId 或 jobId');
}

// ---------------------------------------------------------------------------
// Professional screenplay flow card
// ---------------------------------------------------------------------------

export type ScreenplayParagraphKind = 'scene_heading' | 'dialogue' | 'action' | 'parenthetical' | 'transition' | 'paragraph';

export interface ScreenplayParagraph {
  ordinal: number;
  kind: ScreenplayParagraphKind;
  speaker?: string;
  text: string;
}

const SCENE_HEADING_RE = /^\s*(第?\s*[0-9一二三四五六七八九十百零]+\s*场|场\s*[0-9一二三四五六七八九十]+|(?:内景|外景|内[\/]外景|INT\.?|EXT\.?)|\d+\s*[.、]\s*(?:内景|外景|场))/i;
const TRANSITION_RE = /^\s*(切至|淡入|淡出|黑场|转场|CUT TO|FADE (?:IN|OUT)|DISSOLVE TO)\s*[:：]?\s*$/i;
const PARENTHETICAL_RE = /^\s*[（(][^）)]{1,40}[）)]\s*$/;
const DIALOGUE_RE = /^\s*([\u4e00-\u9fa5A-Za-z0-9_·]{1,8})(?:\s*[（(][^）)]{1,20}[）)])?\s*[：:]\s*(\S.+)$/;
const NON_SPEAKER_PREFIXES = /^(他|她|它|我|你|您|他们|她们|众人|大家|有人|路人|旁白|画外音|远处|忽然|这时|随后|片刻|此时|只见|只听|背景|环境|字幕|镜头|画面|内心|心想)(说|道|讲|问|答|喊|叫|想|看|听|们)?$/;

export function classifyScreenplayParagraph(raw: string, ordinal: number): ScreenplayParagraph {
  const text = raw.trim();
  if (SCENE_HEADING_RE.test(text)) return { ordinal, kind: 'scene_heading', text };
  if (TRANSITION_RE.test(text)) return { ordinal, kind: 'transition', text };
  if (PARENTHETICAL_RE.test(text)) return { ordinal, kind: 'parenthetical', text };
  const m = DIALOGUE_RE.exec(text);
  if (m && m[1] && m[2]) {
    const speaker = m[1].trim();
    const hasSentencePunct = /[，。！？,.!?]/.test(speaker);
    const looksLikeNarration = NON_SPEAKER_PREFIXES.test(speaker) || /(说|道|问|答)$/.test(speaker) && speaker.length >= 2 && /^[他她它我你您]/.test(speaker);
    if (!hasSentencePunct && !looksLikeNarration) return { ordinal, kind: 'dialogue', speaker, text: m[2].trim() };
  }
  if (text.startsWith('△') || text.startsWith('▲')) return { ordinal, kind: 'action', text: text.replace(/^[△▲]\s*/, '') };
  return { ordinal, kind: 'paragraph', text };
}

interface PreviewMedia {
  imageFileId: string | null;
  imageMediaObjectId: string | null;
  videoFileId: string | null;
  videoMediaObjectId: string | null;
}

async function latestShotPreviews(db: DbExecutor, projectId: string, shotIds: string[]): Promise<Map<string, PreviewMedia>> {
  const map = new Map<string, PreviewMedia>();
  for (const shotId of shotIds) map.set(shotId, { imageFileId: null, imageMediaObjectId: null, videoFileId: null, videoMediaObjectId: null });
  if (shotIds.length === 0) return map;
  // Latest ready image candidates per shot
  const imgRows = await db.query<{ shot_id: string; file_id: string | null; media_object_id: string | null }>(
    'SELECT sg.shot_id AS shot_id, ic.file_id AS file_id, ic.media_object_id AS media_object_id FROM image_candidate ic JOIN shot_generation sg ON sg.generation_id = ic.generation_id WHERE sg.project_id = ? AND ic.status = \'ready\' AND ic.file_id IS NOT NULL ORDER BY ic.created_at DESC LIMIT 400',
    [projectId],
  );
  for (const row of imgRows.rows) {
    const entry = map.get(row.shot_id);
    if (entry && !entry.imageFileId) { entry.imageFileId = row.file_id; entry.imageMediaObjectId = row.media_object_id; }
  }
  // Latest succeeded direct video job per shot (payload.shotId)
  const jobRows = await db.query<{ id: string; payload: unknown; result_ref: string | null }>(
    "SELECT id, payload, result_ref FROM job WHERE project_id = ? AND state = 'succeeded' AND kind LIKE 'video.%' AND result_ref LIKE 'private://%' ORDER BY completed_at DESC LIMIT 300",
    [projectId],
  );
  const videoJobsByShot = new Map<string, { id: string; result_ref: string | null }>();
  for (const j of jobRows.rows) {
    let payload: Record<string, unknown> = {};
    if (typeof j.payload === 'string') { try { payload = JSON.parse(j.payload) as Record<string, unknown>; } catch { payload = {}; } }
    else if (j.payload && typeof j.payload === 'object') payload = j.payload as Record<string, unknown>;
    const sid = typeof payload.shotId === 'string' ? payload.shotId : null;
    if (sid && shotIds.includes(sid) && !videoJobsByShot.has(sid)) videoJobsByShot.set(sid, { id: j.id, result_ref: j.result_ref });
  }
  for (const [shotId, job] of videoJobsByShot) {
    const entry = map.get(shotId);
    if (!entry) continue;
    const media = await resolveVideoJobMedia(db, projectId, { id: job.id, resultRef: job.result_ref });
    if (media) { entry.videoFileId = media.fileId; entry.videoMediaObjectId = media.mediaObjectId; }
  }
  return map;
}

export async function buildScreenplayFlowCard(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { episodeId?: string; revisionId?: string; includeShots?: boolean; limit?: number } = {},
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'read');
  const limit = Math.min(60, Math.max(1, input.limit ?? 24));
  const episodes = await listEpisodes(db, projectId);
  const episode = input.episodeId ? episodes.find((e) => e.id === input.episodeId) ?? null : (episodes[0] ?? null);
  const scenes = await listScenes(db, projectId, episode?.id);
  const allRevisions = await listScriptRevisions(db, projectId);
  const revisions = input.revisionId
    ? allRevisions.filter((r) => r.id === input.revisionId)
    : episode
      ? allRevisions.filter((r) => r.episodeId === episode.id)
      : allRevisions;
  const targetRevision = revisions.length > 0 ? revisions[revisions.length - 1]! : null;
  const shots = episode
    ? (await listShots(db, projectId, {})).filter((s) => s.episodeId === episode.id || s.episodeId === null)
    : await listShots(db, projectId, {});
  const assets = await listAssets(db, projectId);
  const latestCut = await getLatestCutRevision(db, projectId);
  const renders = (await listRenders(db, actor, projectId)).renders;

  const previewLimit = shots.slice(0, limit).map((s) => s.id);
  const previews = await latestShotPreviews(db, projectId, previewLimit);

  const paragraphsRaw = targetRevision?.paragraphs ?? [];
  const paragraphs: ScreenplayParagraph[] = paragraphsRaw.slice(0, 120).map((p, i) => classifyScreenplayParagraph(p.text, Number(p.ordinal ?? i + 1)));

  const shotItems = (input.includeShots === false ? [] : shots.slice(0, limit)).map((s) => {
    const pv = previews.get(s.id);
    return {
      shotId: s.id,
      shotNo: s.shotNo,
      title: s.title,
      description: s.description.slice(0, 400),
      shotSize: s.shotSize,
      cameraMove: s.cameraMove,
      durationFrames: s.durationFrames,
      durationSeconds: Math.round((s.durationFrames / 24) * 10) / 10,
      status: s.status,
      assetNames: s.bindings.slice(0, 4).map((b) => b.assetName),
      keyframeFileId: pv?.imageFileId ?? null,
      keyframeMediaObjectId: pv?.imageMediaObjectId ?? null,
      videoFileId: pv?.videoFileId ?? null,
      videoMediaObjectId: pv?.videoMediaObjectId ?? null,
    };
  });

  const assetItems = assets.slice(0, 40).map((a) => {
    const revs = a.revisions ?? [];
    const latest = revs.length > 0 ? [...revs].sort((x, y) => y.revisionNo - x.revisionNo)[0] : undefined;
    const firstImg = latest?.media.find((m) => (m.media?.contentType ?? '').startsWith('image/') && m.media?.fileId);
    return {
      assetId: a.id, kind: a.kind, name: a.name, description: a.description.slice(0, 240),
      revisionCount: revs.length, coverFileId: firstImg?.media?.fileId ?? null,
    };
  });

  const hasKeyframe = shotItems.some((s) => s.keyframeFileId !== null);
  const hasVideo = shotItems.some((s) => s.videoFileId !== null);
  const succeededRender = renders.find((r) => r.status === 'succeeded') ?? null;
  const stages = [
    { key: 'script', label: '剧本', done: targetRevision !== null, current: targetRevision === null, detail: targetRevision ? '第 ' + targetRevision.revisionNo + ' 版 · ' + paragraphsRaw.length + ' 段' : '待写剧本' },
    { key: 'breakdown', label: '拆镜', done: shots.length > 0, current: targetRevision !== null && shots.length === 0, detail: shots.length > 0 ? shots.length + ' 个分镜' : '待拆分镜' },
    { key: 'assets', label: '角色与场景', done: assets.length > 0, current: shots.length > 0 && assets.length === 0, detail: assets.length > 0 ? assets.length + ' 个设定资产' : '待建设定' },
    { key: 'keyframes', label: '首帧', done: hasKeyframe, current: assets.length > 0 && !hasKeyframe, detail: hasKeyframe ? '已有首帧图' : '待生成首帧' },
    { key: 'video', label: '视频镜头', done: hasVideo, current: hasKeyframe && !hasVideo, detail: hasVideo ? '已有视频镜头' : '待生成视频' },
    { key: 'cut', label: '粗剪', done: latestCut !== null, current: shots.length > 0 && latestCut === null, detail: latestCut ? '第 ' + latestCut.revisionNo + ' 版 · ' + latestCut.clips.length + ' 段' : '尚未粗剪' },
    { key: 'export', label: '导出', done: succeededRender !== null, current: latestCut !== null && succeededRender === null, detail: succeededRender ? '已导出 ' + succeededRender.kind : '待导出' },
  ];

  return {
    type: 'screenplay_flow',
    version: 1,
    projectId,
    generatedAt: new Date().toISOString(),
    episode: episode ? { episodeId: episode.id, episodeNo: episode.episodeNo, title: episode.title } : null,
    scenes: scenes.slice(0, 20).map((sc) => ({ sceneId: sc.id, sceneNo: sc.sceneNo, title: sc.title, location: sc.location, timeOfDay: sc.timeOfDay })),
    stages,
    script: {
      revisionId: targetRevision?.id ?? null,
      revisionNo: targetRevision?.revisionNo ?? null,
      title: targetRevision?.title ?? null,
      summary: targetRevision?.summary ?? null,
      paragraphCount: paragraphsRaw.length,
      paragraphs,
    },
    shots: shotItems,
    totalShotCount: shots.length,
    assets: assetItems,
    cut: latestCut ? { revisionId: latestCut.id, revisionNo: latestCut.revisionNo, fpsNum: latestCut.fpsNum, fpsDen: latestCut.fpsDen, totalFrames: latestCut.totalFrames, clipCount: latestCut.clips.length, durationSeconds: Math.round((latestCut.totalFrames * latestCut.fpsDen / latestCut.fpsNum) * 10) / 10 } : null,
    renders: renders.slice(0, 5).map((r) => ({ renderId: r.id, kind: r.kind, status: r.status, format: r.format, outputCount: r.outputCount, reportStatus: r.reportStatus, width: r.width, height: r.height, totalFrames: r.totalFrames, createdAt: r.createdAt })),
  };
}

// ---------------------------------------------------------------------------
// Rough cut and export helpers
// ---------------------------------------------------------------------------

export async function createRoughCutFromShots(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { shotIds?: string[]; note?: string; fpsNum?: number; fpsDen?: number; useExistingCutAsBase?: boolean } = {},
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const allShots = await listShots(db, projectId, {});
  if (allShots.length === 0) throw new DomainError('VALIDATION_FAILED', '项目还没有分镜，请先创建分镜（create_shots）再做粗剪', { code: 'NO_SHOTS_FOR_CUT' });
  const wanted = input.shotIds && input.shotIds.length > 0 ? input.shotIds : null;
  const shots = wanted
    ? wanted.map((id) => allShots.find((s) => s.id === id)).filter((s): s is (typeof allShots)[number] => s !== undefined)
    : allShots;
  if (shots.length === 0) throw new DomainError('VALIDATION_FAILED', '指定的 shotIds 不在当前项目中');
  if (shots.length > 200) throw new DomainError('VALIDATION_FAILED', '单次粗剪最多 200 个分镜');
  const previews = await latestShotPreviews(db, projectId, shots.map((s) => s.id));
  const clips = shots.map((s) => {
    const pv = previews.get(s.id);
    const mediaObjectId = pv?.videoMediaObjectId ?? pv?.imageMediaObjectId ?? undefined;
    return {
      shotId: s.id,
      durationFrames: Math.max(1, s.durationFrames),
      ...(mediaObjectId ? { mediaObjectId } : {}),
    };
  });
  const fpsNum = typeof input.fpsNum === 'number' && input.fpsNum > 0 ? Math.round(input.fpsNum) : 24;
  const fpsDen = typeof input.fpsDen === 'number' && input.fpsDen > 0 ? Math.round(input.fpsDen) : 1;
  const rev = await createCutRevision(db, actor, projectId, {
    note: input.note ?? 'Agent 自动粗剪',
    fpsNum, fpsDen,
    clips,
  });
  const durationSeconds = Math.round((rev.totalFrames * rev.fpsDen / rev.fpsNum) * 10) / 10;
  return {
    created: true, revisionId: rev.id, revisionNo: rev.revisionNo, clipCount: rev.clips.length,
    totalFrames: rev.totalFrames, durationSeconds, fpsNum: rev.fpsNum, fpsDen: rev.fpsDen,
    boundMediaCount: clips.filter((c) => c.mediaObjectId).length,
    message: '已生成粗剪第 ' + rev.revisionNo + ' 版：' + rev.clips.length + ' 段，共 ' + durationSeconds + ' 秒。可在「粗剪」页微调，或用 start_render_export 导出。',
  };
}

export async function exportRoughCut(
  db: Database,
  actor: Actor,
  projectId: string,
  input: { revisionId?: string; kind?: string; format?: string; width?: number; height?: number; burnSubtitles?: boolean; mediaStore?: MediaStore; ffmpegPath?: string; ffprobePath?: string },
): Promise<Record<string, unknown>> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const kind = input.kind === 'delivery' ? 'delivery' : 'review';
  const format = input.format === 'package' ? 'package' : 'mp4';
  const ffmpegPath = input.ffmpegPath ?? process.env.ACME_FFMPEG_PATH ?? undefined;
  const ffprobePath = input.ffprobePath ?? process.env.ACME_FFPROBE_PATH ?? undefined;
  const render = await createRender({
    db, actor, projectId,
    input: {
      ...(input.revisionId ? { revisionId: input.revisionId } : {}),
      kind, format,
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
      ...(input.burnSubtitles !== undefined ? { burnSubtitles: input.burnSubtitles } : {}),
    },
    ...(input.mediaStore ? { mediaStore: input.mediaStore } : {}),
    options: {
      ...(ffmpegPath ? { ffmpegPath } : {}),
      ...(ffprobePath ? { ffprobePath } : {}),
    },
  });
  // Also expose the MP4 render output through normal project_file so chat cards can play it via MediaView.
  let playableFileId: string | null = null;
  if (render.status === 'succeeded' && format === 'mp4' && input.mediaStore) {
    try {
      const outRows = await db.query<{ storage_key: string; content_type: string; name: string }>(
        "SELECT storage_key, content_type, name FROM render_output WHERE render_id = ? AND kind = 'mp4' ORDER BY created_at DESC LIMIT 1",
        [render.id],
      );
      const out = outRows.rows[0];
      if (out?.storage_key) {
        const bytes = await input.mediaStore.get(out.storage_key).catch(() => null);
        if (bytes) {
          const pfRows = await db.query<{ id: string }>('SELECT id FROM project_file WHERE project_id = ? AND storage_key = ? LIMIT 1', [projectId, out.storage_key]);
          if (pfRows.rows[0]) playableFileId = pfRows.rows[0].id;
          else {
            const fileId = randomUUID();
            const checksum = createHash('sha256').update(bytes).digest('hex');
            await db.query(
              'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              [fileId, projectId, '粗剪导出-r' + render.cutRevisionNo + '.mp4', 'original', 'video/mp4', out.storage_key, bytes.byteLength, checksum, actor.userId, new Date().toISOString()],
            ).catch(() => undefined);
            playableFileId = fileId;
          }
        }
      }
    } catch { /* chat file mirror is best-effort */ }
  }
  return {
    exported: render.status === 'succeeded',
    kind: 'video',
    ...(playableFileId ? { fileId: playableFileId } : {}),
    renderId: render.id, status: render.status, renderStatus: render.status, kindLabel: render.kind, format: render.format,
    cutRevisionNo: render.cutRevisionNo, durationMs: render.durationMs, totalFrames: render.totalFrames,
    errorCode: render.errorCode, errorMessage: render.errorMessage,
    reportStatus: render.report?.status ?? null,
    outputs: render.outputs.map((o) => ({ id: o.id, kind: o.kind, name: o.name, contentType: o.contentType, byteSize: o.byteSize })),
    message: render.status === 'succeeded'
      ? '导出完成（' + format + '）：' + render.outputs.length + ' 个输出，可在「粗剪/导出」页查看下载。'
      : '导出失败：' + (render.errorCode ?? 'RENDER_FAILED') + ' ' + (render.errorMessage ?? ''),
  };
}
