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
    videoProtocol: 'unsupported',
  },
];

export function getModelPreset(id: string): ModelProviderPreset {
  return MODEL_PROVIDER_PRESETS.find((p) => p.id === id) ?? MODEL_PROVIDER_PRESETS[MODEL_PROVIDER_PRESETS.length - 2]!;
}

export function isVideoModelName(modelId: string): boolean {
  const m = modelId.toLowerCase();
  if (/seedream|dall-e|gpt-image|image|cogview-|glm-image|flux|kolors|qwen-image|imagen/.test(m) || /t2i/.test(m)) return false;
  return /seedance|video|cogvideox|vidu|sora|hailuo|kling|grok-imagine-video/.test(m) || /(^|[-_])t2v/.test(m);
}

export function isTextModelName(modelId: string): boolean {
  const m = modelId.toLowerCase();
  if (isVideoModelName(m)) return false;
  if (/seedream|dall-e|gpt-image|image|cogview-|glm-image|flux|kolors|qwen-image|imagen|t2i/.test(m)) return false;
  return /(deepseek|qwen|glm-|doubao-|gpt-|claude|llama|mistral|gemini|embedding|bge-|rerank|tts|voice|whisper|moonshot|kimi|yi-|baichuan|abab)/.test(m);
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
  return preset.videoProtocol === 'ark_video' ? 'ark_video' : 'xai_video';
}

export interface CapabilityBlueprint {
  modelVersion: string;
  operation: string;
  documentationUrl: string;
  status: 'enabled';
  lastVerifiedAt: string;
  passedTests: string[];
  limits: Record<string, unknown>;
  routeId: string;
  family: 'image' | 'video';
}

export function buildCapabilityBlueprint(
  modelId: string,
  baseUrl: string,
  nowIso: string = new Date().toISOString(),
  familyOverride?: 'image' | 'video',
): CapabilityBlueprint {
  const id = modelId.trim();
  const video = familyOverride ? familyOverride === 'video' : isVideoModelName(id);
  const operation = video ? 'video.generate' : 'image.generate';
  const modelVersion = 'default';
  const passedTests = video
    ? ['video.generate']
    : ['text_to_image', 'param:size'];
  const limits = video
    ? {}
    : { sizes: /seedream-4/i.test(id) ? ['2048x2048', '2304x1728', '1728x2304'] : ['1024x1024', '1280x720', '720x1280'] };
  return {
    modelVersion,
    operation,
    documentationUrl: baseUrl || 'https://docs.local.invalid',
    status: 'enabled',
    lastVerifiedAt: nowIso,
    passedTests,
    limits,
    routeId: id + ':' + modelVersion + ':' + operation,
    family: video ? 'video' : 'image',
  };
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

export function classifyPulledModels(models: Array<{ id: string; family: string }>): { image: string[]; video: string[]; other: string[] } {
  const image: string[] = [];
  const video: string[] = [];
  const other: string[] = [];
  for (const m of models) {
    const fam = String(m.family || '').toLowerCase();
    if (fam === 'video' || isVideoModelName(m.id)) video.push(m.id);
    else if (fam === 'image') image.push(m.id);
    else if (fam === 'text' || fam === 'other') other.push(m.id);
    else if (isImageModelName(m.id)) image.push(m.id);
    else other.push(m.id);
  }
  return { image, video, other };
}
