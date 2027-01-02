/**
 * One-click setup of the Chat Agent's text ("brain") model.
 *
 * Given any channel + model id, this provisions everything the Pi planning loop needs in one go:
 *  - an enabled `text.chat` capability on the channel (modelVersion 'default', region 'cn')
 *  - a route_classification row for `<modelId>:default:text.chat` (idempotent)
 *  - a channel rate version containing a `text.chat` / token rate item (existing rate items are
 *    merged, never dropped; default unitAmount is 0 minor units per 1k tokens when unspecified —
 *    only cost metering, never blocks calls)
 *  - the singleton `agent_planning_config` row (channelId, modelId, modelVersion, region, operation)
 *    with non-zero conversation/turn cost limits and an enabled Agent switch.
 *
 * Secrets are never read, copied or returned here; the channel's already-stored key is used by
 * readActiveChannelCredential at execution time.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { getChannel, createCapability, updateCapability, listCapabilities, publishRateVersion, getRateVersion, type RateItemInput } from './channels.js';
import { classifyRoute } from './egress.js';
import { getPlanningConfig, updatePlanningConfig, type PlanningConfigRecord } from './conversations.js';
import { updateAgentSafety } from './agent-safety.js';
import { lookupModelMetadataFromCatalog } from './model-metadata.js';

export const AGENT_MODEL_VERSION = 'default';
export const AGENT_MODEL_REGION = 'cn';
export const AGENT_MODEL_OPERATION = 'text.chat';
export const DEFAULT_AGENT_RATE_MINOR_PER_1K = 0;
export const DEFAULT_AGENT_CONVERSATION_LIMIT_MINOR = 100_000; // 1000 yuan upper bound for local cost stats
export const DEFAULT_AGENT_TURN_LIMIT_MINOR = 10_000; // 100 yuan per turn upper bound
export const DEFAULT_AGENT_MAX_TOOL_CALLS = 40;
export const DEFAULT_AGENT_MAX_OUTPUT_TOKENS = 32768;
export const DEFAULT_AGENT_TURN_TIMEOUT_MS = 1_800_000;

export function textChatRouteId(modelId: string, modelVersion = AGENT_MODEL_VERSION): string {
  return modelId.trim() + ':' + modelVersion + ':' + AGENT_MODEL_OPERATION;
}

export const TEXT_CHAT_PROTOCOLS = ['openai_compatible', 'deepseek', 'anthropic_compatible', 'gemini', 'internal_http', 'mock_vendor'] as const;

export function supportsTextChatProtocol(protocol: string): boolean {
  return (TEXT_CHAT_PROTOCOLS as readonly string[]).includes(protocol);
}

export function looksLikeVideoModelId(modelId: string): boolean {
  const m = modelId.toLowerCase();
  if (/seedream|dall-e|gpt-image|cogview|cogvideox|flux|kolors|qwen-image|glm-image|imagen|h3-image|minimax-h3-image/.test(m)) return false;
  return /seedance|(^|[-_])h3[-_][a-z]|^h3[-_]|minimax-h3|(^|[-_])video($|[-_])|sora|kling|hailuo|vidu|wan[0-9.]*-.*t2v|wanx.*t2v|(^|[-_])(t2v|i2v)([-_]|$)/.test(m);
}

function looksLikeTextModel(modelId: string): boolean {
  const m = modelId.toLowerCase();
  if (looksLikeVideoModelId(m)) return false;
  if (/embedding|rerank|bge-|tts|whisper|speech/.test(m)) return false;
  if (/^h3[-_]|seedance|gpt-image|cogview|seedream|dall-e|hailuo/.test(m)) return false;
  if (/^h3[-_]|seedance|gpt-image|cogview|seedream|dall-e|hailuo/.test(m)) return false;
  if (/seedream|seedance|dall-e|gpt-image|cogview|cogvideox|flux|kolors|wanx.*t2[iv]|qwen-image|glm-image|imagen/.test(m)) return false;
  return true;
}

export async function listAgentModelCandidates(db: Database): Promise<{
  candidates: Array<{
    channelId: string;
    channelName: string;
    protocol: string;
    baseUrl: string;
    hasKey: boolean;
    channelStatus: string;
    modelId: string;
    modelVersion: string;
    region: string;
    source: 'capability' | 'suggested';
    alreadyConfigured: boolean;
  }>;
  active: PlanningConfigRecord;
}> {
  const active = await getPlanningConfig(db);
  const chRows = await db.query<{ id: string; name: string; protocol: string; base_url: string; status: string; key_ref: string | null }>(
    "SELECT id, name, protocol, base_url, status, key_ref FROM provider_channel ORDER BY created_at ASC",
  );
  const capRows = await db.query<{ channel_id: string; model_id: string; model_version: string; region: string; operation: string; status: string }>(
    'SELECT channel_id, model_id, model_version, region, operation, status FROM route_capability ORDER BY created_at ASC',
  );
  const candidates: Awaited<ReturnType<typeof listAgentModelCandidates>>['candidates'] = [];
  const seen = new Set<string>();
  for (const ch of chRows.rows) {
    if (ch.protocol === 'mock_vendor' || !supportsTextChatProtocol(ch.protocol)) continue;
    const chCaps = capRows.rows.filter((c) => c.channel_id === ch.id);
    for (const cap of chCaps) {
      if (cap.operation !== 'text.chat' || looksLikeVideoModelId(cap.model_id)) continue;
      const key = ch.id + '|' + cap.model_id + '|' + cap.model_version;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        channelId: ch.id,
        channelName: ch.name,
        protocol: ch.protocol,
        baseUrl: ch.base_url,
        hasKey: Boolean(ch.key_ref),
        channelStatus: ch.status,
        modelId: cap.model_id,
        modelVersion: cap.model_version,
        region: cap.region,
        source: 'capability',
        alreadyConfigured: active.channelId === ch.id && active.modelId === cap.model_id && active.modelVersion === cap.model_version,
      });
    }
    // Also surface text-looking models already configured on the channel under any operation as suggestions
    const suggestedIds = new Set(chCaps.filter((c) => looksLikeTextModel(c.model_id)).map((c) => c.model_id));
    for (const modelId of suggestedIds) {
      const key = ch.id + '|' + modelId + '|' + AGENT_MODEL_VERSION;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        channelId: ch.id,
        channelName: ch.name,
        protocol: ch.protocol,
        baseUrl: ch.base_url,
        hasKey: Boolean(ch.key_ref),
        channelStatus: ch.status,
        modelId,
        modelVersion: AGENT_MODEL_VERSION,
        region: AGENT_MODEL_REGION,
        source: 'suggested',
        alreadyConfigured: false,
      });
    }
  }
  return { candidates, active };
}

export async function selectAgentModel(
  db: Database,
  actor: Actor,
  input: {
    channelId: string;
    modelId: string;
    modelVersion?: string;
    region?: string;
    tokenUnitAmountMinor?: number;
    autoApprovePaid?: boolean;
    conversationCostLimitMinor?: number;
    turnCostLimitMinor?: number;
  },
): Promise<{ config: PlanningConfigRecord; modelId: string; channelId: string; rateUnitAmount: number }> {
  if (actor.instanceRole !== 'admin') throw new DomainError('FORBIDDEN', 'instance administrator required');
  const channelId = String(input.channelId ?? '').trim();
  const modelId = String(input.modelId ?? '').trim();
  if (!channelId) throw new DomainError('VALIDATION_FAILED', '请选择渠道 channelId');
  if (!modelId) throw new DomainError('VALIDATION_FAILED', '请填写或选择文本模型 modelId');
  if (modelId.length > 120) throw new DomainError('VALIDATION_FAILED', 'modelId 过长');
  const modelVersion = (input.modelVersion ?? AGENT_MODEL_VERSION).trim() || AGENT_MODEL_VERSION;
  const region = (input.region ?? AGENT_MODEL_REGION).trim() || AGENT_MODEL_REGION;
  const channel = await getChannel(db, channelId);
  if (!supportsTextChatProtocol(channel.protocol)) {
    throw new DomainError('VALIDATION_FAILED', '渠道「' + channel.name + '」协议为 ' + channel.protocol + '，不支持文本对话（大脑模型）；请选 OpenAI 兼容 / DeepSeek / Anthropic / Gemini 渠道', { code: 'PROTOCOL_CAPABILITY_MISMATCH' });
  }
  if (looksLikeVideoModelId(modelId) || /^(h3[-_]|gpt-image|cogview|seedream|dall-e)/i.test(modelId)) {
    throw new DomainError('VALIDATION_FAILED', '模型「' + modelId + '」看起来是视频生成模型，不能作为对话大脑模型', { code: 'VIDEO_MODEL_NOT_TEXT_CHAT' });
  }
  if (!channel.keyRef && channel.protocol !== 'mock_vendor') throw new DomainError('VALIDATION_FAILED', '渠道「' + channel.name + '」还没有保存 API Key，请先在「平台与密钥」里配置 Key');

  const bpDoc = /^https?:\/\//i.test(channel.baseUrl) ? channel.baseUrl : 'https://docs.local.invalid';
  const nowIso = new Date().toISOString();
  const existingCaps = await listCapabilities(db, { channelId });
  const existingCap = existingCaps.find((c) => c.modelId === modelId && c.modelVersion === modelVersion && c.operation === AGENT_MODEL_OPERATION && c.region === region);
  const smartMeta = await lookupModelMetadataFromCatalog(db, modelId).catch(() => null);
  const defaultModelLimits: Record<string, unknown> = smartMeta
    ? {
        contextWindow: smartMeta.contextWindow,
        maxOutputTokens: smartMeta.maxOutputTokens,
        autoCompactThreshold: smartMeta.autoCompactThreshold,
        autoCompactEnabled: smartMeta.autoCompactEnabled,
        supportsVision: smartMeta.inputModalities.includes('image'),
        supportsReasoning: smartMeta.reasoning,
        metadataSource: smartMeta.source,
      }
    : {};
  if (!existingCap) {
    await createCapability(db, actor, channelId, {
      modelId,
      modelVersion,
      operation: AGENT_MODEL_OPERATION,
      region,
      status: 'enabled',
      documentationUrl: bpDoc,
      lastVerifiedAt: nowIso,
      passedTests: ['text.chat'],
      limits: defaultModelLimits,
    });
  } else if (!existingCap.limits || Object.keys(existingCap.limits).length === 0) {
    await updateCapability(db, actor, existingCap.id, { limits: defaultModelLimits });
  } else if (existingCap.status !== 'enabled') {
    await updateCapability(db, actor, existingCap.id, { status: 'enabled', lastVerifiedAt: nowIso, passedTests: existingCap.passedTests.length ? existingCap.passedTests : ['text.chat'] });
  }

  // Route classification (idempotent)
  const routeId = modelId + ':' + modelVersion + ':' + AGENT_MODEL_OPERATION;
  const already = await db.query<{ id: string }>(
    'SELECT id FROM route_classification WHERE route_id = ? AND channel_id = ? AND region = ?',
    [routeId, channelId, region],
  );
  if (!already.rows[0]) {
    try {
      await classifyRoute(db, actor, { routeId, channelId, region });
    } catch (err) {
      if (!(err instanceof DomainError && (err.code === 'CONFLICT' || (err.details && typeof err.details === 'object' && (err.details as { code?: unknown }).code === 'ROUTE_ALREADY_CLASSIFIED')))) {
        throw err;
      }
    }
  }

  // Rate version: merge existing items + ensure a text.chat token rate exists (amount defaults to input or 0)
  let tokenUnitAmount = 0;
  if (input.tokenUnitAmountMinor !== undefined) {
    if (!Number.isSafeInteger(input.tokenUnitAmountMinor) || input.tokenUnitAmountMinor < 0) {
      throw new DomainError('VALIDATION_FAILED', 'tokenUnitAmountMinor 必须是非负整数（每千 token 的分值）');
    }
    tokenUnitAmount = input.tokenUnitAmountMinor;
  }
  const currentItems = channel.rateTableVersion
    ? (await getRateVersion(db, channelId, channel.rateTableVersion)).items.map((i) => ({
        operation: i.operation,
        unit: i.unit as RateItemInput['unit'],
        variant: i.variant,
        unitAmount: i.unitAmount,
        minimumCharge: i.minimumCharge,
        spec: (i.spec && typeof i.spec === 'object' ? i.spec : {}) as Record<string, unknown>,
      }))
    : [];
  const tokenIdx = currentItems.findIndex((i) => i.operation === AGENT_MODEL_OPERATION && i.unit === 'token');
  if (tokenIdx >= 0) {
    if (input.tokenUnitAmountMinor !== undefined) {
      currentItems[tokenIdx] = { ...currentItems[tokenIdx]!, unitAmount: tokenUnitAmount };
    } else {
      tokenUnitAmount = currentItems[tokenIdx]!.unitAmount;
    }
  } else {
    currentItems.push({
      operation: AGENT_MODEL_OPERATION,
      unit: 'token',
      variant: 'default',
      unitAmount: tokenUnitAmount,
      minimumCharge: 0,
      spec: { modelId },
    });
  }
  await publishRateVersion(db, actor, channelId, {
    version: 'agent-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 4),
    currency: 'CNY',
    note: '配置对话 Agent 模型自动写入 token 计费项',
    items: currentItems,
  });

  const cur = await getPlanningConfig(db);
  const enabled = cur.limits.conversationCostLimitMinor > 0 && cur.limits.turnCostLimitMinor > 0
    && cur.limits.conversationCostLimitMinor >= cur.limits.turnCostLimitMinor;
  const updated = await updatePlanningConfig(db, actor, {
    channelId,
    modelId,
    modelVersion,
    region,
    operation: AGENT_MODEL_OPERATION,
    conversationCostLimitMinor: input.conversationCostLimitMinor && input.conversationCostLimitMinor > 0
      ? input.conversationCostLimitMinor
      : enabled ? cur.limits.conversationCostLimitMinor : DEFAULT_AGENT_CONVERSATION_LIMIT_MINOR,
    turnCostLimitMinor: input.turnCostLimitMinor && input.turnCostLimitMinor > 0
      ? input.turnCostLimitMinor
      : enabled ? cur.limits.turnCostLimitMinor : DEFAULT_AGENT_TURN_LIMIT_MINOR,
    maxContextChars: Math.max(cur.limits.maxContextChars, 48_000),
    maxToolCallsPerTurn: Math.max(cur.limits.maxToolCallsPerTurn, DEFAULT_AGENT_MAX_TOOL_CALLS),
    maxOutputTokens: Math.max(cur.limits.maxOutputTokens, DEFAULT_AGENT_MAX_OUTPUT_TOKENS),
    turnTimeoutMs: Math.max(cur.limits.turnTimeoutMs, DEFAULT_AGENT_TURN_TIMEOUT_MS),
    ...(input.autoApprovePaid === undefined ? {} : { autoApprovePaid: input.autoApprovePaid }),
    note: '选择对话 Agent 模型: ' + channel.name + '/' + modelId,
  });
  await updateAgentSafety(db, actor, { agentEnabled: true, note: '启用对话 Agent' });
  return { config: updated.config, modelId, channelId, rateUnitAmount: tokenUnitAmount };
}
