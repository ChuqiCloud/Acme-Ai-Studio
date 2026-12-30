/**
 * Model type profile: smart recognition + manual override.
 *
 * Why not hardcode model-name checks inline? Third-party relays expose wildly different
 * model aliases (e.g. "wan3-t", "omni-1.2-flash", "sd-2-c4", custom renamed slugs). This module:
 *   1. Infers a structured profile from the model name + operation + channel protocol.
 *   2. Lets an admin override it per model on the channel (dataPolicy.modelProfiles[modelId])
 *      or per capability (route_capability.limits.modelProfile).
 *   3. Lets a single job override via payload.modelProfile (or shorthand payload.modelKind).
 *
 * Profile fields:
 * - family: 'video' | 'image' | 'text' | 'audio' | 'unknown'
 * - nativeAudio: boolean (model natively generates audio track / dialogue / sound effects)
 * - voiceReferenceMode: 'none' | 'audio_file' | 'asset_id' | 'unknown'
 *     - none: cannot take reference voice (e.g. Grok Imagine video)
 *     - audio_file: accepts audio sample bytes/data URI (e.g. Seedance 2.x)
 *     - asset_id: accepts only a vendor-hosted voice asset id (e.g. H3)
 * - suggestedProtocol: 'xai_video' (OpenAI-like /v1/videos/* native video) | 'ark_video' (/api/v3) | 'openai_compatible' (/v1/images/*)
 * - source: 'manual_payload' | 'manual_capability' | 'manual_channel' | 'auto_detected'
 */

export type ModelFamily = 'video' | 'image' | 'text' | 'audio' | 'unknown';
export type VoiceReferenceMode = 'none' | 'audio_file' | 'asset_id' | 'unknown';

export interface ModelProfile {
  family: ModelFamily;
  nativeAudio: boolean;
  voiceReferenceMode: VoiceReferenceMode;
  suggestedProtocol: string;
  source: 'manual_payload' | 'manual_capability' | 'manual_channel' | 'auto_detected';
  label: string;
}

export const MODEL_PROFILE_KIND_OPTIONS: Array<{ value: string; label: string; profile: Omit<ModelProfile, 'source'> }> = [
  {
    value: 'video_audio_file_voice',
    label: '视频·原生配音·支持音频样本参考音色（如 Seedance 2.x）',
    profile: { family: 'video', nativeAudio: true, voiceReferenceMode: 'audio_file', suggestedProtocol: 'xai_video', label: '视频·原生配音·音频参考音色' },
  },
  {
    value: 'video_audio_asset_voice',
    label: '视频·原生配音·仅平台音色ID（如 H3 系列）',
    profile: { family: 'video', nativeAudio: true, voiceReferenceMode: 'asset_id', suggestedProtocol: 'xai_video', label: '视频·原生配音·音色ID参考' },
  },
  {
    value: 'video_no_voice_clone',
    label: '视频·原生配音·不支持参考音色（如 Grok 视频）',
    profile: { family: 'video', nativeAudio: true, voiceReferenceMode: 'none', suggestedProtocol: 'xai_video', label: '视频·原生配音·无音色克隆' },
  },
  {
    value: 'video_silent',
    label: '视频·无原生配音（纯画面）',
    profile: { family: 'video', nativeAudio: false, voiceReferenceMode: 'none', suggestedProtocol: 'xai_video', label: '视频·无原生配音' },
  },
  {
    value: 'video_ark_native',
    label: '视频·火山 Ark 原生协议（/api/v3）',
    profile: { family: 'video', nativeAudio: true, voiceReferenceMode: 'audio_file', suggestedProtocol: 'ark_video', label: '视频·Ark原生协议' },
  },
  {
    value: 'image_openai',
    label: '图像·文生图/图生图（OpenAI 兼容 /images/*）',
    profile: { family: 'image', nativeAudio: false, voiceReferenceMode: 'none', suggestedProtocol: 'openai_compatible', label: '图像生成（OpenAI兼容）' },
  },
  {
    value: 'image_xai',
    label: '图像·Grok Imagine 系列',
    profile: { family: 'image', nativeAudio: false, voiceReferenceMode: 'none', suggestedProtocol: 'openai_compatible', label: '图像·Grok Imagine' },
  },
  {
    value: 'text_llm',
    label: '文本大模型（LLM）',
    profile: { family: 'text', nativeAudio: false, voiceReferenceMode: 'none', suggestedProtocol: 'openai_compatible', label: '文本大模型' },
  },
  {
    value: 'audio_tts',
    label: '音频·语音合成/配音（TTS）',
    profile: { family: 'audio', nativeAudio: true, voiceReferenceMode: 'audio_file', suggestedProtocol: 'openai_compatible', label: '音频·语音合成' },
  },
];

export function modelKindPreset(kind: string): Omit<ModelProfile, 'source'> | undefined {
  return MODEL_PROFILE_KIND_OPTIONS.find((item) => item.value === kind)?.profile;
}

export function detectModelProfile(modelId: string, options: { operation?: string; channelProtocol?: string | null } = {}): Omit<ModelProfile, 'source'> {
  const m = String(modelId ?? '').toLowerCase().trim();
  const op = String(options.operation ?? '').toLowerCase();
  const proto = String(options.channelProtocol ?? '').toLowerCase();

  // Explicit channel protocol hints for video / image families
  if (proto === 'ark_video') {
    return { family: 'video', nativeAudio: true, voiceReferenceMode: m.includes('seedance-1') || m.includes('1-0') ? 'none' : 'audio_file', suggestedProtocol: 'ark_video', label: '视频（Ark原生协议）' };
  }

  // Image families: gpt-image, grok-imagine-image, seedream, dall-e, flux, sdxl, sd-image, -t suffix on wan (unconfirmed so conservative)
  if (
    /gpt-image|dall-e|seedream|flux|sdxl|stable-diffusion|nano-banana|imagen/.test(m)
    || /image|绘图|生图/.test(m) && !/video/.test(m)
    || op.startsWith('image.')
  ) {
    return {
      family: 'image', nativeAudio: false, voiceReferenceMode: 'none', suggestedProtocol: 'openai_compatible',
      label: m.includes('grok') ? '图像·Grok Imagine' : '图像生成',
    };
  }

  // H3 family (MiniMax Hailuo 3 via TokenFree): native audio, voice ref ONLY via platform voice asset ID
  if (/(?:^|[^a-z0-9])h3[-_]/.test(m) || m.includes('hailuo') && m.includes('3') || m.includes('h3-movie') || m.includes('h3-native') || m.includes('h3-base')) {
    return { family: 'video', nativeAudio: true, voiceReferenceMode: 'asset_id', suggestedProtocol: proto === 'ark_video' ? 'ark_video' : 'xai_video', label: '视频·原生配音·平台音色ID参考（H3）' };
  }

  // Seedance 2.x: native dialogue + audio-file voice reference (Seedance 1.x has no native dialogue)
  if (m.includes('seedance') || m.includes('doubao-seed')) {
    const isV2 = /seedance[-_ ]?(2|2\.5|2-0)/.test(m) || m.includes('2.5');
    return {
      family: 'video',
      nativeAudio: isV2,
      voiceReferenceMode: isV2 ? 'audio_file' : 'none',
      suggestedProtocol: proto === 'ark_video' ? 'ark_video' : 'xai_video',
      label: isV2 ? '视频·Seedance 2.x 原生配音·音频参考音色' : '视频·Seedance（无原生对白）',
    };
  }

  // Grok Imagine video: native audio present (ambient/sound) but no reference voice cloning
  if (m.includes('grok') && (m.includes('video') || m.includes('imagine'))) {
    return { family: 'video', nativeAudio: true, voiceReferenceMode: 'none', suggestedProtocol: 'xai_video', label: '视频·Grok Imagine（不支持参考音色）' };
  }

  // Other known native-video models on /v1/videos/* gateways
  if (/muse-video|muse-|omni-1|magi-|wan[0-9]|sora|veo|kling|runway|gen-3|gen-4|luma|happywan/.test(m) || m.includes('video') || op.startsWith('video.')) {
    // wan / magi / omni / muse may or may not support reference voice clone: keep conservative 'unknown'
    const conservativeVoice: VoiceReferenceMode = /seedance|hailuo/.test(m) ? 'audio_file' : 'unknown';
    return { family: 'video', nativeAudio: true, voiceReferenceMode: conservativeVoice, suggestedProtocol: proto === 'ark_video' ? 'ark_video' : 'xai_video', label: '视频模型（智能识别）' };
  }

  // Audio TTS models
  if (/tts|speech|voice|audio/.test(m)) {
    return { family: 'audio', nativeAudio: true, voiceReferenceMode: 'audio_file', suggestedProtocol: 'openai_compatible', label: '音频·语音模型' };
  }

  // Text LLM fallback (common chat model patterns)
  if (/gpt-|claude|deepseek|glm-|kimi|qwen|gemini|llama/.test(m)) {
    return { family: 'text', nativeAudio: false, voiceReferenceMode: 'none', suggestedProtocol: 'openai_compatible', label: '文本大模型' };
  }

  return { family: 'unknown', nativeAudio: false, voiceReferenceMode: 'unknown', suggestedProtocol: proto === 'xai_video' || proto === 'ark_video' ? proto : 'openai_compatible', label: '未识别（可手动设置类型）' };
}

function coerceProfileOverride(raw: unknown): Partial<Omit<ModelProfile, 'source'>> | null {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const preset = modelKindPreset(raw.trim());
    return preset ? { ...preset } : null;
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const out: Partial<Omit<ModelProfile, 'source'>> = {};
    if (typeof obj.modelKind === 'string') {
      const preset = modelKindPreset(obj.modelKind);
      if (preset) Object.assign(out, preset);
    }
    if (obj.family === 'video' || obj.family === 'image' || obj.family === 'text' || obj.family === 'audio' || obj.family === 'unknown') out.family = obj.family;
    if (typeof obj.nativeAudio === 'boolean') out.nativeAudio = obj.nativeAudio;
    if (obj.voiceReferenceMode === 'none' || obj.voiceReferenceMode === 'audio_file' || obj.voiceReferenceMode === 'asset_id' || obj.voiceReferenceMode === 'unknown') out.voiceReferenceMode = obj.voiceReferenceMode;
    if (typeof obj.suggestedProtocol === 'string' && obj.suggestedProtocol.length > 0) out.suggestedProtocol = obj.suggestedProtocol;
    if (typeof obj.label === 'string' && obj.label.length > 0) out.label = obj.label;
    return Object.keys(out).length > 0 ? out : null;
  }
  return null;
}

export function resolveModelProfile(input: {
  modelId: string;
  operation?: string;
  channelProtocol?: string | null;
  payloadProfile?: unknown;
  capabilityLimits?: Record<string, unknown> | null;
  channelDataPolicy?: Record<string, unknown> | null;
}): ModelProfile {
  const auto = detectModelProfile(input.modelId, { ...(input.operation !== undefined ? { operation: input.operation } : {}), ...(input.channelProtocol !== undefined ? { channelProtocol: input.channelProtocol } : {}) });
  const base: ModelProfile = { ...auto, source: 'auto_detected' };

  // Channel-level override: dataPolicy.modelProfiles[modelId] or dataPolicy.modelProfiles['*']
  const mp = input.channelDataPolicy && typeof input.channelDataPolicy === 'object' ? (input.channelDataPolicy as Record<string, unknown>).modelProfiles : undefined;
  if (mp !== null && typeof mp === 'object' && !Array.isArray(mp)) {
    const entry = (mp as Record<string, unknown>)[input.modelId] ?? (mp as Record<string, unknown>)['*'];
    const ov = coerceProfileOverride(entry);
    if (ov) Object.assign(base, ov, { source: 'manual_channel' });
  }

  // Capability-level override: limits.modelProfile
  if (input.capabilityLimits !== null && input.capabilityLimits !== undefined) {
    const ov = coerceProfileOverride(input.capabilityLimits.modelProfile);
    if (ov) Object.assign(base, ov, { source: 'manual_capability' });
  }

  // Per-job payload override: payload.modelProfile or payload.modelKind
  const ovPayload = coerceProfileOverride(input.payloadProfile);
  if (ovPayload) Object.assign(base, ovPayload, { source: 'manual_payload' });

  return base;
}
