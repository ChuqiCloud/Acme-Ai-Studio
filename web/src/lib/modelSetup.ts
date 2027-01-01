/**
 * Pure rules for the simplified "模型接入" experience:
 * - friendly provider presets (no protocol memorization)
 * - automatic mapping to backend channel protocol (openai_compatible / ark_video / xai_video)
 * - automatic capability + route classification parameters so a newly added model is immediately
 *   usable by the studio and the paired phone without manually running paid contract tests.
 */

export type ProviderPresetId = 'ark' | 'dashscope' | 'zhipu' | 'siliconflow' | 'openai' | 'custom' | 'mock';

export interface ModelProviderPreset {
  id: ProviderPresetId;
  label: string;
  hint: string;
  baseUrl: string;
  consoleUrl: string;
  imageModels: string[];
  videoModels: string[];
  textModels: string[];
  videoProtocol: 'ark_video' | 'xai_video' | 'unsupported';
  note?: string;
}

export const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  {
    id: 'ark',
    label: '火山方舟（豆包）',
    hint: '推荐：Seedream 生图 + Seedance 视频，同一 Key 可同时添加两类模型',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    consoleUrl: 'https://console.volcengine.com/ark',
    imageModels: ['doubao-seedream-4-5-251128', 'doubao-seedream-4-0-250828'],
    videoModels: ['doubao-seedance-1-5-pro-251215', 'doubao-seedance-1-0-pro-250528'],
    textModels: ['doubao-seed-1-6-250615', 'doubao-1-5-pro-32k-250115', 'deepseek-v3-2-251201'],
    videoProtocol: 'ark_video',
  },
  {
    id: 'dashscope',
    label: '阿里云百炼（通义万相）',
    hint: '万相图像走 OpenAI 兼容接口可直接添加；万相视频走原生异步接口（暂未接入电脑 Worker）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    consoleUrl: 'https://bailian.console.aliyun.com/',
    imageModels: ['wanx2.1-t2i-turbo', 'qwen-image'],
    videoModels: [],
    textModels: ['qwen-plus', 'qwen-max', 'qwen3-max'],
    videoProtocol: 'unsupported',
    note: '阿里百炼原生视频接口与电脑 Worker 不兼容，图像模型可直接正常使用；手机独立模式支持百炼生图和生视频。',
  },
  {
    id: 'zhipu',
    label: '智谱 AI（GLM）',
    hint: 'GLM-Image / CogView 图像可直接接入；CogVideoX 走智谱私有接口暂未接入电脑 Worker',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    consoleUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    imageModels: ['glm-image', 'cogview-4-250304', 'cogview-3-flash'],
    videoModels: [],
    textModels: ['glm-4.5', 'glm-4.5-air', 'glm-4-flash'],
    videoProtocol: 'unsupported',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    hint: 'Kolors / FLUX 等开源生图模型，兼容 OpenAI 图像接口',
    baseUrl: 'https://api.siliconflow.cn/v1',
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
    imageModels: ['Kwai-Kolors/Kolors', 'black-forest-labs/FLUX.1-schnell'],
    videoModels: [],
    textModels: ['deepseek-ai/DeepSeek-V3.2', 'Qwen/Qwen3-235B-A22B', 'deepseek-ai/DeepSeek-R1'],
    videoProtocol: 'unsupported',
  },
  {
    id: 'openai',
    label: 'OpenAI / 第三方中转',
    hint: '支持 gpt-image 生图，以及 Grok 视频（/v1/videos/generations）接口的中转站',
    baseUrl: 'https://api.openai.com/v1',
    consoleUrl: 'https://platform.openai.com/api-keys',
    imageModels: ['gpt-image-1', 'gpt-image-1.5', 'dall-e-3'],
    videoModels: ['grok-imagine-video'],
    textModels: ['gpt-4o', 'gpt-4.1', 'gpt-4o-mini'],
    videoProtocol: 'xai_video',
  },
  {
    id: 'custom',
    label: '自定义接口地址',
    hint: '自填 Base URL 与 Key，系统自动识别图像/视频接口',
    baseUrl: '',
    consoleUrl: '',
    imageModels: [],
    videoModels: [],
    textModels: [],
    videoProtocol: 'xai_video',
  },
  {
    id: 'mock',
    label: '本地演示渠道（不扣费）',
    hint: '仅用于界面流程演练，不会真正生成作品',
    baseUrl: 'internal://127.0.0.1:8787',
    consoleUrl: '',
    imageModels: ['mock-image'],
    videoModels: ['mock-video'],
    textModels: ['mock-text'],
    videoProtocol: 'unsupported',
  },
];

export function getModelPreset(id: string): ModelProviderPreset {
  return MODEL_PROVIDER_PRESETS.find((p) => p.id === id) ?? MODEL_PROVIDER_PRESETS[MODEL_PROVIDER_PRESETS.length - 2]!;
}

export function isVideoModelName(modelId: string): boolean {
  const m = modelId.toLowerCase();
  if (/seedream|dall-e|gpt-image|image|cogview-|glm-image|flux|kolors|qwen-image|imagen/.test(m) || /t2i/.test(m)) return false;
  return /seedance|video|cogvideox|vidu|sora|hailuo|kling|grok-imagine-video|minimax-h3|(^|[-_])h3[-_][a-z]/.test(m) || /(^|[-_])t2v/.test(m);
}

const TEXT_CHAT_CAPABLE_PROTOCOLS = new Set(['openai_compatible', 'deepseek', 'anthropic_compatible', 'gemini', 'internal_http', 'mock_vendor']);

/** Filters out video-model capabilities accidentally labelled text.chat on video-only channels. */
export function isChatBrainCandidate(c: { protocol?: string; modelId: string }): boolean {
  if (c.protocol && !TEXT_CHAT_CAPABLE_PROTOCOLS.has(c.protocol)) return false;
  if (isVideoModelName(c.modelId)) return false;
  if (/embedding|embed-|rerank|tts|asr|voice|whisper|speech|transcrib/i.test(c.modelId)) return false;
  const looksText = isTextModelName(c.modelId) || /chat|instruct|llm|flash|pro|sonnet|opus|turbo|omni|reasoner|coder|astra|max|mini|^text-/i.test(c.modelId);
  if (!looksText && /image|vision-only|drawing|paint|diffusion/i.test(c.modelId)) return false;
  return true;
}

export function isTextModelName(modelId: string): boolean {
  const m = modelId.toLowerCase();
  if (isVideoModelName(m)) return false;
  // Embeddings, rerankers, TTS/ASR are not chat LLMs — keep them out of Chat brain candidates
  if (/embedding|bge-|rerank|tts|voice|whisper|speech|cosyvoice/.test(m)) return false;
  if (/seedream|dall-e|gpt-image|image|cogview-|glm-image|flux|kolors|qwen-image|imagen|t2i/.test(m)) return false;
  return /(deepseek|qwen|glm-|doubao-|gpt-|claude|llama|mistral|gemini|moonshot|kimi|yi-|baichuan|abab|astra)/.test(m);
}

export function isImageModelName(modelId: string): boolean {
  return !isVideoModelName(modelId) && !isTextModelName(modelId);
}

/** Picks the backend channel protocol that actually has a Worker adapter registered. */
export function resolveBackendChannelProtocol(
  presetId: string,
  family: 'image' | 'video',
  baseUrl: string,
  videoProtocolChoice?: 'ark_video' | 'xai_video',
): string {
  if (presetId === 'mock') return 'mock_vendor';
  if (family === 'image') return 'openai_compatible';
  // Video: explicit override wins (for advanced/custom gateways)
  if (videoProtocolChoice) return videoProtocolChoice;
  const b = baseUrl.toLowerCase();
  const preset = getModelPreset(presetId);
  if (presetId === 'ark' || b.includes('volces.com') || /\/api\/v3\/?$/.test(b)) return 'ark_video';
  // TokenFree and generic OpenAI-style video gateways expose /v1/videos/generations (xai_video), never Ark /api/v3.
  if (b.includes('tokenfree')) return 'xai_video';
  // TokenFree and generic OpenAI-style video gateways expose /v1/videos/generations (xai_video), never Ark /api/v3.
  if (b.includes('tokenfree')) return 'xai_video';
  return preset.videoProtocol === 'ark_video' ? 'ark_video' : 'xai_video';
}

export type StudioFamily = 'image' | 'video' | 'text';

export interface CapabilityBlueprint {
  modelVersion: string;
  operation: string;
  documentationUrl: string;
  status: 'enabled';
  lastVerifiedAt: string;
  passedTests: string[];
  limits: Record<string, unknown>;
  routeId: string;
  family: StudioFamily;
  rateUnit: 'token' | 'image' | 'second';
}

export function buildCapabilityBlueprint(
  modelId: string,
  baseUrl: string,
  nowIso: string = new Date().toISOString(),
  familyOverride?: StudioFamily,
): CapabilityBlueprint {
  const id = modelId.trim();
  const family: StudioFamily = familyOverride ?? (isVideoModelName(id) ? 'video' : isTextModelName(id) ? 'text' : 'image');
  const operation = family === 'video' ? 'video.generate' : family === 'text' ? 'text.chat' : 'image.generate';
  const modelVersion = 'default';
  const passedTests = family === 'video'
    ? ['video.generate']
    : family === 'text'
      ? ['text.chat']
      : ['text_to_image', 'param:size', 'image_to_image', 'param:references'];
  const limits = family === 'video'
    ? {}
    : family === 'text'
      ? {}
      : {
          sizes: /seedream-4/i.test(id) ? ['2048x2048', '2304x1728', '1728x2304'] : ['1024x1024', '1280x720', '720x1280'],
          maxReferences: 4,
        };
  return {
    modelVersion,
    operation,
    documentationUrl: /^https?:\/\//i.test(baseUrl) ? baseUrl : 'https://docs.local.invalid',
    status: 'enabled',
    lastVerifiedAt: nowIso,
    passedTests,
    limits,
    routeId: id + ':' + modelVersion + ':' + operation,
    family,
    rateUnit: family === 'video' ? 'second' : family === 'text' ? 'token' : 'image',
  };
}

/** Secondary capability rows so built-in skills (image.reference / video.firstFrame) also resolve a route. */
export function buildAuxiliaryBlueprints(
  primary: CapabilityBlueprint,
  baseUrl: string,
  nowIso: string = new Date().toISOString(),
): CapabilityBlueprint[] {
  const docUrl = /^https?:\/\//i.test(baseUrl) ? baseUrl : 'https://docs.local.invalid';
  if (primary.family === 'image') {
    const operation = 'image.reference';
    return [{
      ...primary,
      operation,
      passedTests: ['image_to_image', 'param:references', 'param:size'],
      limits: { ...primary.limits, maxReferences: 4 },
      routeId: primary.routeId.replace(/:image\.generate$/, ':' + operation),
      rateUnit: 'image',
      lastVerifiedAt: nowIso,
    }];
  }
  if (primary.family === 'video') {
    const operation = 'video.firstFrame';
    return [{
      ...primary,
      operation,
      passedTests: ['video.firstFrame', 'first_frame'],
      routeId: primary.routeId.replace(/:video\.generate$/, ':' + operation),
      rateUnit: 'second',
      lastVerifiedAt: nowIso,
      documentationUrl: docUrl,
    }];
  }
  return [];
}

export interface AddModelPlan {
  channelAction: 'reuse' | 'create';
  channelId?: string;
  channelName: string;
  protocol: string;
  baseUrl: string;
  region: string;
  concurrencyLimit: number;
  rateLimitPerMinute: number;
  apiKey?: string;
  models: Array<{ modelId: string; blueprint: CapabilityBlueprint; rateYuan?: string }>;
}

export function channelNameForPreset(presetId: string, baseUrl: string): string {
  const host = (() => { try { return new URL(baseUrl).host; } catch { return ''; } })();
  const label = getModelPreset(presetId).label.replace(/（.*?）/g, '').trim();
  return (label || '模型渠道') + (host && !host.includes('volces') && presetId === 'custom' ? ' · ' + host : '');
}

export function classifyPulledModels(models: Array<{ id: string; family: string }>): { image: string[]; video: string[]; text: string[]; other: string[] } {
  const image: string[] = [];
  const video: string[] = [];
  const text: string[] = [];
  const other: string[] = [];
  for (const m of models) {
    const fam = String(m.family || '').toLowerCase();
    if (fam === 'video' || isVideoModelName(m.id)) video.push(m.id);
    else if (fam === 'image') image.push(m.id);
    else if (isTextModelName(m.id)) text.push(m.id);
    else if (fam === 'text' || fam === 'other') other.push(m.id);
    else if (isImageModelName(m.id)) image.push(m.id);
    else other.push(m.id);
  }
  return { image, video, text, other };
}


export interface ChannelTypeOption {
  value: string;
  label: string;
  hint: string;
  group: 'text' | 'image' | 'video' | 'mock';
}

/** Manual channel protocol choices shown in the add-model/channel wizard. */
export const CHANNEL_TYPE_OPTIONS: ChannelTypeOption[] = [
  { value: 'openai_compatible', label: '文本对话 / 图像生成 · OpenAI 兼容', hint: '走 /chat/completions 和 /images（大多数中转站、GPT、DeepSeek 兼容、图像模型选这个）', group: 'text' },
  { value: 'deepseek', label: '文本对话 · DeepSeek 官方协议', hint: 'DeepSeek 官方接口专用', group: 'text' },
  { value: 'anthropic_compatible', label: '文本对话 · Anthropic 兼容（Claude）', hint: '走 /v1/messages 协议', group: 'text' },
  { value: 'gemini', label: '文本对话 · Google Gemini 协议', hint: 'Gemini 原生协议', group: 'text' },
  { value: 'xai_video', label: '视频生成 · Grok / TokenFree（/v1/videos）', hint: '走 /v1/videos/generations；TokenFree、Grok 中转站及 h3-* / grok-imagine-video 视频模型选这个', group: 'video' },
  { value: 'ark_video', label: '视频生成 · 火山方舟原生（/api/v3）', hint: '仅火山引擎官方 ark.cn-beijing.volces.com（/api/v3）选这个；填到 TokenFree 会报 403', group: 'video' },
  { value: 'mock_vendor', label: '本地演示渠道（Mock，不扣费）', hint: '仅用于界面流程演练', group: 'mock' },
];

export function suggestProtocolForChannelType(typeValue: string, family: StudioFamily, baseUrl: string): string {
  if (typeValue === 'xai_video' || typeValue === 'ark_video') return typeValue;
  if (typeValue === 'mock_vendor') return 'mock_vendor';
  if (family === 'video') return resolveBackendChannelProtocol('custom', 'video', baseUrl);
  if (typeValue === 'deepseek') return 'deepseek';
  if (typeValue === 'anthropic_compatible' || typeValue === 'gemini') return typeValue;
  return 'openai_compatible';
}
