/**
 * Standalone on-phone studio engine (no PC required).
 *
 * Designed for ordinary users: pick a provider preset (火山方舟 / 阿里百炼 / 智谱 / MiniMax /
 * 硅基流动 / OpenAI / 自定义), paste an API key, and pull the model list with one tap — no Base URL,
 * model-name or protocol memorization required. Advanced users can still edit everything manually.
 *
 * - API keys live ONLY in expo-secure-store (injected via ByokSecretPorts).
 * - Projects, generation history and artwork bytes live on phone local storage; results are downloaded
 *   immediately so temporary vendor URLs never expire and remain usable offline with PC off.
 * - Billing safety: a network error during a generation POST is NEVER blind-retried
 *   (recorded as submit_unknown for user verification). Only GET polling retries on failure.
 */

export interface KeyValueStoreLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export interface LocalFileSystemPort {
  readText(relPath: string): Promise<string | null>;
  writeText(relPath: string, text: string): Promise<void>;
  writeBytes(relPath: string, bytes: Uint8Array): Promise<string>;
  readBytesAsDataUri(relPath: string, contentType?: string): Promise<string>;
  exists(relPath: string): Promise<boolean>;
  download(url: string, relPath: string, headers?: Record<string, string>): Promise<string>;
}

export type ProviderKind =
  | 'ark'
  | 'dashscope'
  | 'zhipu'
  | 'minimax'
  | 'siliconflow'
  | 'openai'
  | 'moonshot'
  | 'deepseek'
  | 'custom';

export type VideoProtocolKind = 'openai' | 'xai' | 'ark' | 'dashscope' | 'zhipu' | 'minimax_v2' | 'minimax_v1';
export type ImageProtocolKind = 'openai' | 'ark' | 'dashscope' | 'zhipu' | 'minimax';
export type ProtocolPreference = 'auto' | VideoProtocolKind;
export type ImageProtocolPreference = 'auto' | ImageProtocolKind;

export interface ProviderPreset {
  kind: ProviderKind;
  label: string;
  shortDesc: string;
  defaultBaseUrl: string;
  supportsModelsApi: boolean;
  supportsImage: boolean;
  supportsVideo: boolean;
  imageModels: string[];
  videoModels: string[];
  recommendedProtocol: ProtocolPreference;
  consoleUrl: string;
  tip: string;
}

export const BYOK_PROVIDERS: ProviderPreset[] = [
  {
    kind: 'ark',
    label: '火山方舟（豆包）',
    shortDesc: '即梦同源 Seedream 生图 + Seedance 视频',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: true,
    imageModels: ['doubao-seedream-4-5-251128', 'doubao-seedream-4-0-250828'],
    videoModels: ['doubao-seedance-1-5-pro-251215', 'doubao-seedance-1-0-pro-250528'],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://console.volcengine.com/ark',
    tip: '推荐新手首选：生图、视频都有，填入方舟 API Key 后点「拉取模型列表」，也可直接选预设模型。',
  },
  {
    kind: 'dashscope',
    label: '阿里云百炼（通义万相）',
    shortDesc: '万相 wan 系列生图与视频',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: true,
    imageModels: ['wan2.6-t2i', 'wan2.5-t2i-preview', 'wanx2.1-t2i-turbo'],
    videoModels: ['wan2.6-t2v', 'wan2.5-t2v-preview', 'wan2.2-t2v-plus'],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://bailian.console.aliyun.com/',
    tip: '自动识别万相原生异步接口与通义千问 OpenAI 兼容接口，无需手填 Header。',
  },
  {
    kind: 'zhipu',
    label: '智谱 AI（GLM）',
    shortDesc: 'GLM-Image 生图 + CogVideoX 视频',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: true,
    imageModels: ['glm-image', 'cogview-4-250304', 'cogview-4', 'cogview-3-flash'],
    videoModels: ['cogvideox-3', 'cogvideox-2', 'cogvideox-flash'],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    tip: '填智谱 API Key 即可；注意智谱文生图接口不支持图生图参考图。',
  },
  {
    kind: 'minimax',
    label: 'MiniMax（海螺 AI）',
    shortDesc: 'H3 图像与原生配音视频',
    defaultBaseUrl: 'https://api.minimaxi.com',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: true,
    imageModels: ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed'],
    videoModels: ['MiniMax-H3', 'MiniMax-H3-Highspeed', 'MiniMax-Hailuo-2.3'],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    tip: '支持最新 H3 系列自动走新版接口，老 Hailuo 2.x 自动走经典接口。',
  },
  {
    kind: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    shortDesc: 'FLUX / Kolors 等多种开源生图模型',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: false,
    imageModels: ['Kwai-Kolors/Kolors', 'black-forest-labs/FLUX.1-schnell'],
    videoModels: [],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
    tip: '适合只玩文生图的用户，模型多、价格透明；平台视频支持有限。',
  },
  {
    kind: 'openai',
    label: 'OpenAI 官方 / 兼容中转',
    shortDesc: 'gpt-image 生图、Sora 视频或第三方中转',
    defaultBaseUrl: 'https://api.openai.com',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: true,
    imageModels: ['gpt-image-1', 'gpt-image-1.5', 'dall-e-3'],
    videoModels: ['sora-2', 'sora-2-pro'],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://platform.openai.com/api-keys',
    tip: '使用第三方中转站时把 Base URL 改成中转站地址（填根域名或带 /v1 均可），再点「拉取模型列表」自动发现模型。',
  },
  {
    kind: 'moonshot',
    label: '月之暗面 Kimi',
    shortDesc: '自定义模型（Kimi 官方以文本模型为主）',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    supportsModelsApi: true,
    supportsImage: false,
    supportsVideo: false,
    imageModels: [],
    videoModels: [],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
    tip: 'Kimi 官方主要提供文本大模型，一般不用于生图/生视频；如果你使用兼容代理网关可在此拉取模型。',
  },
  {
    kind: 'deepseek',
    label: 'DeepSeek',
    shortDesc: '自定义模型（DeepSeek 官方以文本模型为主）',
    defaultBaseUrl: 'https://api.deepseek.com',
    supportsModelsApi: true,
    supportsImage: false,
    supportsVideo: false,
    imageModels: [],
    videoModels: [],
    recommendedProtocol: 'auto',
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    tip: 'DeepSeek 官方暂无文生图/文生视频模型，建议生图生视频选择上方火山方舟、百炼、智谱、MiniMax。',
  },
  {
    kind: 'custom',
    label: '自定义兼容接口',
    shortDesc: '自填任意 OpenAI / xAI / Ark 兼容地址',
    defaultBaseUrl: '',
    supportsModelsApi: true,
    supportsImage: true,
    supportsVideo: true,
    imageModels: [],
    videoModels: [],
    recommendedProtocol: 'auto',
    consoleUrl: '',
    tip: '高级模式：直接填写服务商给你的 Base URL、模型名和 API Key。',
  },
];

export function getProviderPreset(kind: string): ProviderPreset {
  return BYOK_PROVIDERS.find((p) => p.kind === kind) ?? BYOK_PROVIDERS[BYOK_PROVIDERS.length - 1]!;
}

export interface ByokModelProfile {
  baseUrl: string;
  model: string;
  protocolPreference: ProtocolPreference;
  imageProtocolPreference?: ImageProtocolPreference;
  provider?: ProviderKind;
  label?: string;
}

export interface LocalProject {
  id: string;
  name: string;
  aspect: '9:16' | '16:9' | '1:1';
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export type LocalGenKind = 'image' | 'video' | 'image_to_image';
export type LocalGenStatus = 'queued' | 'submitting' | 'polling' | 'succeeded' | 'failed' | 'submit_unknown';

export interface LocalGeneration {
  id: string;
  projectId: string;
  kind: LocalGenKind;
  prompt: string;
  negativePrompt?: string;
  model: string;
  protocol?: VideoProtocolKind | 'openai' | 'ark' | 'dashscope' | 'zhipu' | 'minimax';
  size?: string;
  durationSeconds?: number;
  status: LocalGenStatus;
  remoteTaskId?: string;
  localFiles: string[];
  referenceDataUri?: string;
  previewDataUri?: string;
  videoLocalUri?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ByokSecretPorts {
  getApiKey(scope: 'image' | 'video'): Promise<string | null>;
  setApiKey(scope: 'image' | 'video', value: string): Promise<void>;
  clearApiKey(scope: 'image' | 'video'): Promise<void>;
}

export function createSecureByokKeyStore(secureKv: KeyValueStoreLike): ByokSecretPorts & { kv: KeyValueStoreLike } {
  const keyName = (scope: 'image' | 'video') => 'acme.byok.apikey.' + scope + '.v1';
  const originKeyName = (scope: 'image' | 'video') => 'acme.byok.apikey.origin.' + scope + '.v1';
  return {
    kv: secureKv,
    async getApiKey(scope) { return secureKv.getItem(keyName(scope)); },
    async setApiKey(scope, value) { await secureKv.setItem(keyName(scope), value.trim()); },
    async clearApiKey(scope) {
      await secureKv.deleteItem(keyName(scope));
      await secureKv.deleteItem(originKeyName(scope));
    },
  };
}

function normalizeOrigin(url: string): string {
  try { return new URL(url).origin.toLowerCase(); } catch { return url.trim().toLowerCase().replace(/\/+$/, ''); }
}

function scopedOriginKeyName(scope: 'image' | 'video'): string {
  return 'acme.byok.apikey.origin.' + scope + '.v1';
}

/** Infers provider from a Base URL when only baseUrl is present (backward-compatible with older profiles). */
export function inferProviderKind(baseUrl: string, explicit?: string): ProviderKind {
  if (explicit) {
    const found = BYOK_PROVIDERS.find((p) => p.kind === explicit);
    if (found) return found.kind;
  }
  const b = baseUrl.toLowerCase();
  if (b.includes('volces.com') || b.includes('volcengine')) return 'ark';
  if (b.includes('aliyuncs.com') || b.includes('dashscope')) return 'dashscope';
  if (b.includes('bigmodel.cn') || b.includes('z.ai')) return 'zhipu';
  if (b.includes('minimaxi.com') || b.includes('minimax.cn')) return 'minimax';
  if (b.includes('siliconflow')) return 'siliconflow';
  if (b.includes('moonshot.cn')) return 'moonshot';
  if (b.includes('deepseek.com')) return 'deepseek';
  return baseUrl ? 'openai' : 'custom';
}

export function resolveVideoProtocol(
  model: string,
  pref: ProtocolPreference,
  provider?: ProviderKind,
): VideoProtocolKind {
  if (pref !== 'auto') return pref;
  const p = provider ?? 'custom';
  const m = model.toLowerCase();
  if (p === 'dashscope' || m.includes('wan2.') || m.startsWith('wanx')) return 'dashscope';
  if (p === 'zhipu' || m.includes('cogvideox') || m.includes('vidu')) return 'zhipu';
  if (p === 'minimax' || m.includes('minimax-h') || m.includes('hailuo')) {
    return /h3/.test(m) ? 'minimax_v2' : 'minimax_v1';
  }
  if (p === 'ark' || m.includes('seedance') || m.includes('doubao') || m.startsWith('ep-')) {
    return 'ark';
  }
  if (m.includes('grok') || m.includes('xai')) return 'xai';
  return 'openai';
}

export function resolveImageProtocol(
  model: string,
  provider: ProviderKind,
  baseUrl: string,
  pref: ImageProtocolPreference = 'auto',
): ImageProtocolKind {
  if (pref !== 'auto') return pref;
  const m = model.toLowerCase();
  if (provider === 'dashscope') {
    if (m.includes('qwen-image') || m.includes('flux')) return 'openai';
    if (m.includes('wan')) return 'dashscope';
    return 'openai';
  }
  if (provider === 'zhipu') return 'zhipu';
  if (provider === 'minimax') return 'minimax';
  if (provider === 'ark') return 'ark';
  if (/\/api\/v3$/i.test(baseUrl.trim()) && /doubao|seedream|ep-/i.test(m)) return 'ark';
  return 'openai';
}

/**
 * Joins a Base URL with a version prefix and a resource path safely:
 * - never duplicates a version segment already at the end of baseUrl (.../api/v3 + /api/v3/... -> .../api/v3/...)
 * - keeps vendor-specific version roots (/api/v3, /api/paas/v4, /compatible-mode/v1) when caller passes generic /v1
 * - tolerates users pasting full endpoint URLs or trailing paths
 */
export function joinApiUrl(baseUrl: string, versionPrefix: string, suffix: string): string {
  let base = baseUrl.trim().replace(/\/+$/, '');
  base = base.replace(/\/(?:models|images\/generations|images\/edits|videos|videos\/generations|video_generation|contents\/generations\/tasks)$/i, '');
  const vp = '/' + versionPrefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const cleanSuffix = '/' + suffix.replace(/^\/+/, '');
  const vpEsc = vp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(vpEsc + '$', 'i').test(base)) return base + cleanSuffix;
  if (vp === '/v1' && /(?:\/api\/v3|\/api\/paas\/v4|\/compatible-mode\/v1)$/i.test(base)) {
    return base + cleanSuffix;
  }
  if (/(?:\/api\/v3|\/api\/paas\/v4|\/compatible-mode\/v1|\/v1|\/v2)$/i.test(base)) {
    return base.replace(/(?:\/api\/v3|\/api\/paas\/v4|\/compatible-mode\/v1|\/v1|\/v2)$/i, vp) + cleanSuffix;
  }
  return base + vp + cleanSuffix;
}

function dashScopeNativeBase(baseUrl: string): string {
  let b = baseUrl.trim().replace(/\/+$/, '');
  b = b.replace(/\/compatible-mode\/v1$/i, '');
  b = b.replace(/\/api\/v1$/i, '');
  return b + '/api/v1';
}

function decodeBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const g = globalThis as unknown as { atob?: (s: string) => string };
  if (typeof g.atob === 'function') {
    const bin = g.atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: number[] = [];
  let buffer = 0, bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    if (c === '=') break;
    const v = alphabet.indexOf(c);
    if (v < 0) continue;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out.push((buffer >> bits) & 0xff); }
  }
  return new Uint8Array(out);
}

function dataUriBytes(dataUri: string): Uint8Array {
  const comma = dataUri.indexOf(',');
  return decodeBase64(comma >= 0 ? dataUri.slice(comma + 1) : dataUri);
}

const META_PROJECTS = 'local-projects.json';
const META_GENS = 'local-generations.json';

function defaultProfile(kind: 'image' | 'video'): ByokModelProfile {
  const preset = BYOK_PROVIDERS[0]!; // 火山方舟默认
  const models = kind === 'image' ? preset.imageModels : preset.videoModels;
  return {
    baseUrl: preset.defaultBaseUrl,
    model: models[0] ?? '',
    protocolPreference: 'auto',
    provider: preset.kind,
  };
}

export function createLocalStudioEngine(deps: {
  fs: LocalFileSystemPort;
  keys: ByokSecretPorts;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  idGen?: () => string;
}) {
  const fetchImpl = deps.fetchImpl ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const idGen = deps.idGen ?? (() => {
    const out = new Uint8Array(8);
    const c = (globalThis as unknown as { crypto?: { getRandomValues?(a: Uint8Array): Uint8Array } }).crypto;
    if (c && c.getRandomValues) c.getRandomValues(out);
    else for (let i = 0; i < out.length; i++) out[i] = ((Date.now() >> (i * 3)) + i * 37) & 0xff;
    let hex = '';
    for (let i = 0; i < out.length; i++) hex += out[i]!.toString(16).padStart(2, '0');
    return 'loc-' + Date.now().toString(36) + '-' + hex;
  });

  let projectsCache: LocalProject[] | null = null;
  let gensCache: LocalGeneration[] | null = null;

  async function loadProjects(): Promise<LocalProject[]> {
    if (projectsCache) return projectsCache;
    const raw = await deps.fs.readText(META_PROJECTS);
    try { projectsCache = raw ? (JSON.parse(raw) as LocalProject[]) : []; } catch { projectsCache = []; }
    return projectsCache!;
  }

  async function saveProjects(list: LocalProject[]): Promise<void> {
    projectsCache = list;
    await deps.fs.writeText(META_PROJECTS, JSON.stringify(list, null, 2));
  }

  async function loadGens(): Promise<LocalGeneration[]> {
    if (gensCache) return gensCache;
    const raw = await deps.fs.readText(META_GENS);
    try { gensCache = raw ? (JSON.parse(raw) as LocalGeneration[]) : []; } catch { gensCache = []; }
    return gensCache!;
  }

  async function saveGens(list: LocalGeneration[]): Promise<void> {
    gensCache = list;
    await deps.fs.writeText(META_GENS, JSON.stringify(list, null, 2));
  }

  async function upsertGen(entry: LocalGeneration): Promise<LocalGeneration> {
    const list = await loadGens();
    const idx = list.findIndex((g) => g.id === entry.id);
    const next = { ...entry, updatedAt: new Date().toISOString() };
    if (idx >= 0) list[idx] = next;
    else list.unshift(next);
    await saveGens([...list]);
    return next;
  }

  async function readKeyOrigin(scope: 'image' | 'video'): Promise<string> {
    const kv = (deps.keys as unknown as { kv?: KeyValueStoreLike }).kv;
    if (!kv) return '';
    return (await kv.getItem(scopedOriginKeyName(scope))) || '';
  }

  async function readProfile(kind: 'image' | 'video'): Promise<ByokModelProfile> {
    const raw = await deps.fs.readText('acme.byok.profile.' + kind + '.v1');
    const def = defaultProfile(kind);
    let p = def;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<ByokModelProfile>;
        p = { ...def, ...parsed };
        if (!parsed.provider) p.provider = inferProviderKind(p.baseUrl, undefined);
      } catch { /* keep default */ }
    }
    p.provider = inferProviderKind(p.baseUrl, p.provider);
    return p;
  }

  async function getKeyForBaseUrl(kind: 'image' | 'video', targetBaseUrl: string): Promise<string | null> {
    const saved = await deps.keys.getApiKey(kind);
    if (!saved || !saved.trim()) return null;
    const boundOrigin = await readKeyOrigin(kind);
    // Legacy keys saved before origin binding: only attach them to the profile's current origin.
    if (!boundOrigin) {
      const prof = await readProfile(kind);
      return normalizeOrigin(prof.baseUrl) === normalizeOrigin(targetBaseUrl) ? saved.trim() : null;
    }
    return boundOrigin === normalizeOrigin(targetBaseUrl) ? saved.trim() : null;
  }

  async function bindKeyToOrigin(kind: 'image' | 'video', origin: string): Promise<void> {
    const kv = (deps.keys as unknown as { kv?: KeyValueStoreLike }).kv;
    if (kv) await kv.setItem(scopedOriginKeyName(kind), origin);
  }

  async function getConfig(kind: 'image' | 'video'): Promise<{ profile: ByokModelProfile; apiKey: string; provider: ProviderKind }> {
    const profile = await readProfile(kind);
    const key = await getKeyForBaseUrl(kind, profile.baseUrl);
    if (!key || key.trim().length === 0) {
      throw new Error('当前平台地址尚未配置专属 API Key（切换平台或修改域名后需重新粘贴该平台的 Key），请到「模型设置」填写');
    }
    if (!profile.model.trim()) {
      throw new Error('请先在「模型接口设置」里选择一个模型（可点「拉取模型列表」自动获取）');
    }
    return { profile, apiKey: key.trim(), provider: inferProviderKind(profile.baseUrl, profile.provider) };
  }

  /** Polls DashScope native async tasks: GET {root}/api/v1/tasks/{task_id}. */
  async function pollDashScopeTask(
    baseUrl: string,
    apiKey: string,
    taskId: string,
    kind: 'image' | 'video',
    opts: { maxPollAttempts: number; pollIntervalMs: number; onTick?: () => void },
  ): Promise<{ status: 'succeeded' | 'failed'; urls: string[]; error?: string }> {
    const taskUrl = dashScopeNativeBase(baseUrl) + '/tasks/' + encodeURIComponent(taskId);
    for (let attempt = 0; attempt < opts.maxPollAttempts; attempt++) {
      await sleep(opts.pollIntervalMs);
      let res: Response;
      try {
        res = await fetchImpl(taskUrl, { method: 'GET', headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' } });
      } catch { continue; }
      if (!res.ok) continue;
      let body: Record<string, unknown> = {};
      try { body = (await res.json()) as Record<string, unknown>; } catch { continue; }
      const output = (body.output ?? {}) as Record<string, unknown>;
      const st = String(output.task_status ?? '').toUpperCase();
      opts.onTick?.();
      if (st === 'FAILED' || st === 'CANCELED' || st === 'CANCELLED' || st === 'UNKNOWN') {
        return { status: 'failed', urls: [], error: String(output.message ?? body.message ?? ('任务状态 ' + st)) };
      }
      if (st === 'SUCCEEDED') {
        const urls: string[] = [];
        if (kind === 'image') {
          const results = output.results as Array<{ url?: string }> | undefined;
          if (Array.isArray(results)) for (const r of results) if (r && typeof r.url === 'string') urls.push(r.url);
          const choices = output.choices as Array<{ message?: { content?: Array<{ image?: string }> } }> | undefined;
          if (Array.isArray(choices)) {
            for (const c of choices) for (const part of (c.message?.content ?? [])) if (part && typeof part.image === 'string') urls.push(part.image);
          }
        } else {
          if (typeof output.video_url === 'string') urls.push(output.video_url);
          const results = output.results as Array<{ url?: string }> | undefined;
          if (Array.isArray(results)) for (const r of results) if (r && typeof r.url === 'string') urls.push(r.url);
        }
        if (urls.length === 0) return { status: 'failed', urls: [], error: '任务成功但未找到作品下载地址' };
        return { status: 'succeeded', urls };
      }
    }
    return { status: 'failed', urls: [], error: '生成超时（上游任务 ID: ' + taskId + '）' };
  }

  async function saveImageArtifact(entry: LocalGeneration, first: { url?: string; b64_json?: string; error?: unknown }): Promise<void> {
    const rel = 'artworks/' + entry.id + '.png';
    let savedUri = '';
    if (first.b64_json && first.b64_json.length > 0) {
      savedUri = await deps.fs.writeBytes(rel, decodeBase64(first.b64_json));
    } else if (first.url) {
      savedUri = await deps.fs.download(first.url, rel);
    } else {
      throw new Error('图像返回既没有 b64_json 也没有 url');
    }
    entry.status = 'succeeded';
    entry.localFiles = [savedUri];
    entry.previewDataUri = await deps.fs.readBytesAsDataUri(rel, 'image/png').catch(() => '');
    if (!entry.previewDataUri) delete entry.previewDataUri;
  }

  return {
    resolveVideoProtocol,
    BYOK_PROVIDERS,

    async loadProfiles(): Promise<{ image: ByokModelProfile; video: ByokModelProfile }> {
      return { image: await readProfile('image'), video: await readProfile('video') };
    },

    async saveProfile(kind: 'image' | 'video', profile: ByokModelProfile, apiKey?: string): Promise<void> {
      const clean: ByokModelProfile = {
        ...profile,
        baseUrl: profile.baseUrl.trim(),
        model: profile.model.trim(),
        provider: inferProviderKind(profile.baseUrl, profile.provider),
      };
      await deps.fs.writeText('acme.byok.profile.' + kind + '.v1', JSON.stringify(clean, null, 2));
      if (apiKey !== undefined && apiKey.trim().length > 0) {
        await deps.keys.setApiKey(kind, apiKey.trim());
        await bindKeyToOrigin(kind, normalizeOrigin(clean.baseUrl));
      }
    },

    async clearApiKey(kind: 'image' | 'video'): Promise<void> {
      await deps.keys.clearApiKey(kind);
    },

    async hasApiKey(kind: 'image' | 'video'): Promise<boolean> {
      const prof = await readProfile(kind);
      return Boolean(await getKeyForBaseUrl(kind, prof.baseUrl));
    },

    /**
     * Pulls available model IDs directly from the provider using the user's key.
     * Recommended image/video models are sorted first; unknown IDs (like Volcengine ep-... endpoints)
     * are still included so nothing is silently hidden.
     */
    async fetchRemoteModels(input: {
      scope: 'image' | 'video';
      baseUrl?: string;
      provider?: ProviderKind;
      apiKey?: string;
    }): Promise<{ models: string[]; recommended: string[]; rawCount: number }> {
      const profile = await readProfile(input.scope);
      const baseUrl = (input.baseUrl && input.baseUrl.trim()) || profile.baseUrl;
      const typedKey = (input.apiKey && input.apiKey.trim()) || '';
      const storedKey = await getKeyForBaseUrl(input.scope, baseUrl);
      const apiKey = typedKey || storedKey || '';
      if (!apiKey.trim()) throw new Error('请先粘贴该平台的 API Key，再拉取模型列表（为避免泄露 Key，不会把其他平台的已存 Key 发往新域名）');
      const listUrl = joinApiUrl(baseUrl, '/v1', '/models');

      const res = await fetchImpl(listUrl, { method: 'GET', headers: { authorization: 'Bearer ' + apiKey.trim(), accept: 'application/json' } });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 200);
        try {
          const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
          msg = (typeof j.error === 'string' ? j.error : j.error?.message) || j.message || msg;
        } catch { /* keep raw */ }
        throw new Error('拉取模型失败（HTTP ' + res.status + '）：' + msg);
      }
      let ids: string[] = [];
      try {
        const parsed = JSON.parse(text) as { data?: Array<{ id?: unknown; model?: unknown }> } | Array<{ id?: unknown; model?: unknown }>;
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.data) ? parsed.data : []);
        ids = arr.map((m) => String((m && (m.id ?? m.model)) ?? '').trim()).filter((s) => s.length > 0);
      } catch {
        throw new Error('模型列表返回格式无法解析');
      }
      const scope = input.scope;
      const isRelevant = (id: string): boolean => {
        const m = id.toLowerCase();
        const isImg = /seedream|dall-e|gpt-image|image|cogview-|glm-image|flux|kolors|qwen-image|imagen/.test(m) || /t2i|i2i/.test(m);
      const isVid = /seedance|video|cogvideox|vidu|sora|hailuo|wan[0-9.]*-.*t2[iv]|wanx.*t2[iv]|(^|[-_])(t2v|i2v)([-_]|$)|kling|minimax-h3(?!-image)/.test(m) && !isImg;
        if (scope === 'image') return isImg;
        return isVid;
      };
      const rec = ids.filter(isRelevant);
      return { models: [...rec, ...ids.filter((id) => !rec.includes(id))], recommended: rec, rawCount: ids.length };
    },

    async listProjects(): Promise<LocalProject[]> {
      const list = await loadProjects();
      return [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async createProject(input: { name: string; aspect?: '9:16' | '16:9' | '1:1'; notes?: string }): Promise<LocalProject> {
      const now = new Date().toISOString();
      const p: LocalProject = {
        id: idGen(),
        name: input.name.trim() || '未命名创作',
        aspect: input.aspect ?? '9:16',
        notes: input.notes ?? '',
        createdAt: now,
        updatedAt: now,
      };
      await saveProjects([p, ...(await loadProjects())]);
      return p;
    },

    async updateProjectNotes(projectId: string, notes: string): Promise<void> {
      const list = await loadProjects();
      const p = list.find((x) => x.id === projectId);
      if (p) { p.notes = notes; p.updatedAt = new Date().toISOString(); await saveProjects(list); }
    },

    async listGenerations(projectId?: string): Promise<LocalGeneration[]> {
      const list = await loadGens();
      const filtered = projectId ? list.filter((g) => g.projectId === projectId) : list;
      return [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    /** Local text-to-image and image-to-image with provider-specific official protocols. */
    async generateImage(input: {
      projectId: string;
      prompt: string;
      negativePrompt?: string;
      size?: string;
      aspect?: string;
      referenceDataUri?: string;
      onProgress?: (gen: LocalGeneration) => void;
      maxPollAttempts?: number;
      pollIntervalMs?: number;
    }): Promise<LocalGeneration> {
      const { profile, apiKey, provider } = await getConfig('image');
      const proto = resolveImageProtocol(profile.model, provider, profile.baseUrl, profile.imageProtocolPreference ?? 'auto');
      if (proto === 'zhipu' && input.referenceDataUri) {
        throw new Error('智谱文生图接口不支持参考图（图生图）。请切换到「火山方舟」或「OpenAI 兼容」渠道使用图生图。');
      }
      const now = new Date().toISOString();
      const entry: LocalGeneration = {
        id: idGen(),
        projectId: input.projectId,
        kind: input.referenceDataUri ? 'image_to_image' : 'image',
        prompt: input.prompt,
        ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
        model: profile.model,
        protocol: proto,
        ...(input.size ? { size: input.size } : {}),
        status: 'submitting',
        localFiles: [],
        ...(input.referenceDataUri ? { referenceDataUri: input.referenceDataUri } : {}),
        createdAt: now,
        updatedAt: now,
      };
      await upsertGen(entry);
      const fullPrompt = input.negativePrompt && input.negativePrompt.trim().length > 0
        ? input.prompt + '\n避免：' + input.negativePrompt
        : input.prompt;
      const authJson: Record<string, string> = { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey, accept: 'application/json' };

      let response: Response;
      let pendingDashScopeTaskId = '';
      try {
        if (proto === 'dashscope') {
          const sizeStar = input.size ? input.size.replace('x', '*') : '1280*1280';
          const is26 = /wan2\.6/i.test(profile.model);
          const endpoint = dashScopeNativeBase(profile.baseUrl) + '/services/aigc/image-generation/generation';
          const inputObj = is26
            ? { messages: [{ role: 'user', content: [{ text: fullPrompt }] }] }
            : { prompt: fullPrompt, ...(input.negativePrompt ? { negative_prompt: input.negativePrompt } : {}) };
          response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: { ...authJson, 'X-DashScope-Async': 'enable' },
            body: JSON.stringify({ model: profile.model, input: inputObj, parameters: { size: sizeStar, n: 1, watermark: false } }),
          });
        } else if (proto === 'minimax') {
          const isEdit = Boolean(input.referenceDataUri);
          const endpoint = joinApiUrl(profile.baseUrl, '/v1', isEdit ? '/images/edits' : '/images/generations');
          const body: Record<string, unknown> = {
            model: profile.model,
            prompt: fullPrompt,
            n: 1,
            response_format: 'url',
            ...(input.aspect ? { aspect_ratio: input.aspect } : {}),
            ...(input.referenceDataUri ? { images: [{ image_url: input.referenceDataUri }] } : {}),
          };
          response = await fetchImpl(endpoint, { method: 'POST', headers: authJson, body: JSON.stringify(body) });
        } else if (proto === 'ark') {
          response = await fetchImpl(joinApiUrl(profile.baseUrl, '/api/v3', '/images/generations'), {
            method: 'POST',
            headers: authJson,
            body: JSON.stringify({
              model: profile.model,
              prompt: fullPrompt,
              response_format: 'url',
              watermark: false,
              ...(input.size ? { size: input.size } : {}),
              ...(input.referenceDataUri ? { image: input.referenceDataUri } : {}),
            }),
          });
        } else {
          const isSilicon = provider === 'siliconflow';
          if (input.referenceDataUri) {
            const form = new FormData();
            form.append('model', profile.model);
            form.append('prompt', fullPrompt);
            form.append('n', '1');
            if (input.size) form.append('size', input.size);
            form.append('image', new Blob([dataUriBytes(input.referenceDataUri) as BlobPart], { type: 'image/png' }), 'reference.png');
            response = await fetchImpl(joinApiUrl(profile.baseUrl, '/v1', '/images/edits'), {
              method: 'POST',
              headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
              body: form,
            });
          } else {
            const body: Record<string, unknown> = { model: profile.model, prompt: fullPrompt, n: 1 };
            if (input.size) {
              if (isSilicon) body.image_size = input.size;
              else body.size = input.size;
            }
            response = await fetchImpl(joinApiUrl(profile.baseUrl, '/v1', '/images/generations'), {
              method: 'POST',
              headers: authJson,
              body: JSON.stringify(body),
            });
          }
        }
      } catch (err) {
        entry.status = 'submit_unknown';
        entry.error = '提交时网络异常（结果未知，未自动重试以防重复扣费）：' + (err instanceof Error ? err.message : String(err));
        await upsertGen(entry);
        return entry;
      }

      const text = await response.text();
      if (!response.ok) {
        entry.status = 'failed';
        entry.error = 'HTTP ' + response.status + ': ' + text.slice(0, 400);
        await upsertGen(entry);
        return entry;
      }

      entry.status = 'polling';
      await upsertGen(entry);
      input.onProgress?.(entry);

      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (proto === 'minimax') {
          const br = parsed.base_resp as { status_code?: number; status_msg?: string } | undefined;
          if (br && typeof br.status_code === 'number' && br.status_code !== 0) {
            throw new Error('MiniMax 接口错误 ' + br.status_code + ': ' + (br.status_msg ?? ''));
          }
          const first = (parsed.data as Array<{ url?: string; b64_json?: string; error?: { message?: string } }> | undefined)?.[0];
          if (!first) throw new Error('图像接口未返回图片');
          if (first.error) throw new Error(first.error.message ?? '上游返回图片生成失败');
          await saveImageArtifact(entry, first);
        } else if (proto === 'dashscope') {
          const output = (parsed.output ?? {}) as Record<string, unknown>;
          const taskId = typeof output.task_id === 'string' ? output.task_id : '';
          if (!taskId) throw new Error('百炼接口未返回任务 ID：' + text.slice(0, 200));
          pendingDashScopeTaskId = taskId;
          entry.remoteTaskId = taskId;
          await upsertGen(entry);
          const polled = await pollDashScopeTask(profile.baseUrl, apiKey, taskId, 'image', {
            maxPollAttempts: input.maxPollAttempts ?? 120,
            pollIntervalMs: input.pollIntervalMs ?? 5000,
            onTick: () => input.onProgress?.(entry),
          });
          if (polled.status !== 'succeeded' || polled.urls.length === 0) {
            throw new Error(polled.error ?? '任务失败');
          }
          await saveImageArtifact(entry, { url: polled.urls[0]! });
        } else {
          const first = (parsed.data as Array<{ url?: string; b64_json?: string; error?: unknown }> | undefined)?.[0];
          if (!first) throw new Error('图像接口返回为空 data');
          if (first.error) throw new Error('上游图片生成失败：' + JSON.stringify(first.error).slice(0, 200));
          await saveImageArtifact(entry, first);
        }
        await upsertGen(entry);
      } catch (err) {
        entry.status = 'failed';
        entry.error = (pendingDashScopeTaskId ? '图像已提交但获取结果失败' : '图片下载/保存失败') + '：' + (err instanceof Error ? err.message : String(err));
        await upsertGen(entry);
      }
      return entry;
    },

    /** Local video generation via BYOK with official provider protocols. */
    async generateVideo(input: {
      projectId: string;
      prompt: string;
      durationSeconds?: number;
      aspect?: string;
      firstFrameDataUri?: string;
      onProgress?: (gen: LocalGeneration) => void;
      maxPollAttempts?: number;
      pollIntervalMs?: number;
    }): Promise<LocalGeneration> {
      const { profile, apiKey, provider } = await getConfig('video');
      const proto = resolveVideoProtocol(profile.model, profile.protocolPreference, provider);
      const now = new Date().toISOString();
      const entry: LocalGeneration = {
        id: idGen(),
        projectId: input.projectId,
        kind: 'video',
        prompt: input.prompt,
        model: profile.model,
        protocol: proto,
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        status: 'submitting',
        localFiles: [],
        ...(input.firstFrameDataUri ? { referenceDataUri: input.firstFrameDataUri } : {}),
        createdAt: now,
        updatedAt: now,
      };
      await upsertGen(entry);

      const dur = input.durationSeconds ?? 5;
      const ratio = input.aspect && ['16:9', '9:16', '1:1', '4:3', '3:4'].includes(input.aspect) ? input.aspect : '16:9';
      const ff = input.firstFrameDataUri;
      const authJson: Record<string, string> = { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey, accept: 'application/json' };

      let submitUrl = '';
      let submitInit: RequestInit = {};
      let downloadHeaders: Record<string, string> | undefined;
      if (proto === 'dashscope') {
        submitUrl = dashScopeNativeBase(profile.baseUrl) + '/services/aigc/video-generation/video-synthesis';
        submitInit = {
          method: 'POST',
          headers: { ...authJson, 'X-DashScope-Async': 'enable' },
          body: JSON.stringify({
            model: profile.model,
            input: { prompt: input.prompt, ...(ff ? { img_url: ff } : {}) },
            parameters: { duration: Math.min(15, Math.max(2, dur)), resolution: '720P', ratio },
          }),
        };
      } else if (proto === 'zhipu') {
        submitUrl = joinApiUrl(profile.baseUrl, '/api/paas/v4', '/videos/generations');
        submitInit = {
          method: 'POST',
          headers: authJson,
          body: JSON.stringify({
            model: profile.model,
            prompt: input.prompt,
            ...(ff ? { image_url: ff } : {}),
            duration: dur >= 10 ? 10 : 5,
            size: ratio === '9:16' ? '720x1280' : '1280x720',
          }),
        };
      } else if (proto === 'minimax_v2') {
        submitUrl = joinApiUrl(profile.baseUrl, '/v2', '/video_generation');
        submitInit = {
          method: 'POST',
          headers: authJson,
          body: JSON.stringify({
            model: profile.model,
            content: [
              { type: 'text', text: input.prompt },
              ...(ff ? [{ type: 'image_url', image_url: { url: ff }, role: 'first_frame' }] : []),
            ],
            duration: Math.min(15, Math.max(4, dur)),
            resolution: '768P',
            ratio: ff ? 'adaptive' : ratio,
          }),
        };
      } else if (proto === 'minimax_v1') {
        submitUrl = joinApiUrl(profile.baseUrl, '/v1', '/video_generation');
        submitInit = {
          method: 'POST',
          headers: authJson,
          body: JSON.stringify({
            model: profile.model,
            prompt: input.prompt,
            duration: dur,
            ...(ff ? { first_frame_image: ff } : {}),
          }),
        };
      } else if (proto === 'ark') {
        const content: Array<Record<string, unknown>> = [{ type: 'text', text: input.prompt }];
        if (ff) content.push({ type: 'image_url', image_url: { url: ff }, role: 'first_frame' });
        submitUrl = joinApiUrl(profile.baseUrl, '/api/v3', '/contents/generations/tasks');
        submitInit = {
          method: 'POST',
          headers: authJson,
          body: JSON.stringify({
            model: profile.model,
            content,
            ...(input.durationSeconds !== undefined ? { duration: dur } : {}),
            ...(input.aspect ? { ratio } : {}),
          }),
        };
      } else if (proto === 'xai') {
        submitUrl = joinApiUrl(profile.baseUrl, '/v1', '/videos/generations');
        submitInit = {
          method: 'POST',
          headers: authJson,
          body: JSON.stringify({
            model: profile.model,
            prompt: input.prompt,
            ...(ff ? { image: ff } : {}),
            ...(input.durationSeconds !== undefined ? { duration: dur } : {}),
            ...(input.aspect ? { aspect_ratio: ratio } : {}),
          }),
        };
      } else {
        submitUrl = joinApiUrl(profile.baseUrl, '/v1', '/videos');
        const form = new FormData();
        form.append('model', profile.model);
        form.append('prompt', input.prompt);
        form.append('seconds', String(dur));
        if (input.aspect) form.append('size', ratio === '9:16' ? '720x1280' : ratio === '1:1' ? '1024x1024' : '1280x720');
        if (ff) {
          form.append('input_reference', new Blob([dataUriBytes(ff) as BlobPart], { type: 'image/png' }), 'first-frame.png');
        }
        submitInit = {
          method: 'POST',
          headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
          body: form,
        };
        downloadHeaders = { authorization: 'Bearer ' + apiKey };
      }

      let submitRes: Response;
      try {
        submitRes = await fetchImpl(submitUrl, submitInit);
      } catch (err) {
        entry.status = 'submit_unknown';
        entry.error = '视频提交时网络中断（结果未知，未自动重试以防重复扣费；如上游已接单可在供应商后台核对）：' + (err instanceof Error ? err.message : String(err));
        await upsertGen(entry);
        return entry;
      }

      const submitText = await submitRes.text();
      if (!submitRes.ok) {
        entry.status = 'failed';
        entry.error = 'HTTP ' + submitRes.status + ': ' + submitText.slice(0, 400);
        await upsertGen(entry);
        return entry;
      }

      let submitObj: Record<string, unknown> = {};
      try { submitObj = JSON.parse(submitText) as Record<string, unknown>; } catch { /* ignore */ }
      let remoteId = '';
      if (proto === 'ark' || proto === 'xai') {
        remoteId = String(submitObj.id ?? submitObj.request_id ?? '');
      } else if (proto === 'dashscope') {
        remoteId = String(((submitObj.output as Record<string, unknown> | undefined)?.task_id) ?? submitObj.task_id ?? '');
      } else if (proto === 'minimax_v2' || proto === 'minimax_v1') {
        const br = submitObj.base_resp as { status_code?: number; status_msg?: string } | undefined;
        if (br && typeof br.status_code === 'number' && br.status_code !== 0) {
          entry.status = 'failed';
          entry.error = 'MiniMax 接口错误 ' + br.status_code + ': ' + (br.status_msg ?? '');
          await upsertGen(entry);
          return entry;
        }
        remoteId = String(submitObj.task_id ?? submitObj.id ?? '');
      } else {
        remoteId = String(submitObj.id ?? submitObj.request_id ?? '');
      }
      if (!remoteId) {
        entry.status = 'failed';
        entry.error = '接口未返回任务 ID：' + submitText.slice(0, 300);
        await upsertGen(entry);
        return entry;
      }
      entry.remoteTaskId = remoteId;
      entry.status = 'polling';
      await upsertGen(entry);
      input.onProgress?.(entry);

      if (proto === 'dashscope') {
        const polled = await pollDashScopeTask(profile.baseUrl, apiKey, remoteId, 'video', {
          maxPollAttempts: input.maxPollAttempts ?? 180,
          pollIntervalMs: input.pollIntervalMs ?? 8000,
          onTick: () => input.onProgress?.(entry),
        });
        if (polled.status !== 'succeeded' || !polled.urls[0]) {
          entry.status = 'failed';
          entry.error = polled.error ?? '视频生成失败';
        } else {
          try {
            const rel = 'artworks/' + entry.id + '.mp4';
            const localUri = await deps.fs.download(polled.urls[0], rel);
            entry.status = 'succeeded';
            entry.localFiles = [localUri];
            entry.videoLocalUri = localUri;
          } catch (err) {
            entry.status = 'failed';
            entry.error = '视频已生成但下载到本地失败：' + (err instanceof Error ? err.message : String(err));
          }
        }
        await upsertGen(entry);
        return entry;
      }

      const maxAttempts = input.maxPollAttempts ?? 180;
      const intervalMs = input.pollIntervalMs ?? 5000;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await sleep(intervalMs);
        let pollUrl = '';
        if (proto === 'ark') pollUrl = joinApiUrl(profile.baseUrl, '/api/v3', '/contents/generations/tasks/' + encodeURIComponent(remoteId));
        else if (proto === 'zhipu') pollUrl = joinApiUrl(profile.baseUrl, '/api/paas/v4', '/async-result/' + encodeURIComponent(remoteId));
        else if (proto === 'minimax_v2') pollUrl = joinApiUrl(profile.baseUrl, '/v2', '/query/video_generation/' + encodeURIComponent(remoteId));
        else if (proto === 'minimax_v1') pollUrl = joinApiUrl(profile.baseUrl, '/v1', '/query/video_generation') + '?task_id=' + encodeURIComponent(remoteId);
        else pollUrl = joinApiUrl(profile.baseUrl, '/v1', '/videos/' + encodeURIComponent(remoteId));

        let pollRes: Response;
        try {
          pollRes = await fetchImpl(pollUrl, { method: 'GET', headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' } });
        } catch { continue; }
        if (!pollRes.ok) continue;
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(await pollRes.text()) as Record<string, unknown>; } catch { continue; }

        let status = '';
        if (proto === 'zhipu') {
          const ts = String(body.task_status ?? '').toUpperCase();
          if (ts === 'SUCCESS') status = 'completed';
          else if (ts === 'FAIL' || ts === 'FAILED') status = 'failed';
          else status = 'running';
        } else if (proto === 'minimax_v2') {
          const task = ((body.task ?? body) as Record<string, unknown>);
          const st = String(task.status ?? '').toLowerCase();
          status = st === 'succeeded' ? 'completed' : st === 'failed' || st === 'cancelled' ? 'failed' : 'running';
          const contentObj = task.content as { url?: string } | undefined;
          if (status === 'completed' && contentObj?.url) body.__localUrl = contentObj.url;
        } else if (proto === 'minimax_v1') {
          const st = String(body.status ?? '').toLowerCase();
          if (st === 'success') {
            status = 'completed';
            const fid = body.file_id;
            if (fid) {
              try {
                const fr = await fetchImpl(joinApiUrl(profile.baseUrl, '/v1', '/files/retrieve') + '?file_id=' + encodeURIComponent(String(fid)), {
                  method: 'GET', headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
                });
                if (fr.ok) {
                  const fj = (await fr.json()) as { file?: { download_url?: string } };
                  if (fj.file?.download_url) body.__localUrl = fj.file.download_url;
                }
              } catch { /* retry on next tick */ }
              if (!body.__localUrl) continue;
            }
          } else if (st === 'fail' || st === 'failed') status = 'failed';
          else status = 'running';
        } else {
          status = String(body.status ?? body.state ?? '').toLowerCase();
        }

        if (status === 'failed' || status === 'cancelled' || status === 'expired') {
          entry.status = 'failed';
          entry.error = '上游任务失败：' + JSON.stringify(body.error ?? body).slice(0, 300);
          await upsertGen(entry);
          return entry;
        }
        const isDone = proto === 'xai'
          ? (status === 'done' || status === 'succeeded' || status === 'completed')
          : status === 'succeeded' || status === 'completed';
        if (!isDone) {
          if (attempt % 3 === 0) input.onProgress?.(entry);
          continue;
        }

        const content = body.content as { video_url?: string; url?: string } | undefined;
        const video = body.video as { url?: string } | undefined;
        const videoResult = body.video_result as Array<{ url?: string }> | undefined;
        let videoUrl: string | undefined =
          (body.__localUrl as string | undefined)
          ?? content?.video_url
          ?? content?.url
          ?? video?.url
          ?? videoResult?.[0]?.url
          ?? (typeof body.url === 'string' ? body.url : undefined)
          ?? (typeof body.video_url === 'string' ? body.video_url : undefined);

        const needsAuthDownload = !videoUrl && proto === 'openai';
        if (needsAuthDownload) {
          videoUrl = joinApiUrl(profile.baseUrl, '/v1', '/videos/' + encodeURIComponent(remoteId) + '/content');
        }
        if (!videoUrl) {
          entry.status = 'failed';
          entry.error = '任务已完成但未返回视频下载地址';
          await upsertGen(entry);
          return entry;
        }
        try {
          const rel = 'artworks/' + entry.id + '.mp4';
          const localUri = await deps.fs.download(videoUrl, rel, needsAuthDownload ? downloadHeaders : undefined);
          entry.status = 'succeeded';
          entry.localFiles = [localUri];
          entry.videoLocalUri = localUri;
          await upsertGen(entry);
          return entry;
        } catch (err) {
          entry.status = 'failed';
          entry.error = '视频已生成但下载到本地失败：' + (err instanceof Error ? err.message : String(err));
          await upsertGen(entry);
          return entry;
        }
      }
      entry.status = 'failed';
      entry.error = '视频生成超时（上游任务 ID: ' + remoteId + '，可稍后重新查询）';
      await upsertGen(entry);
      return entry;
    },
  };
}

export type LocalStudioEngine = ReturnType<typeof createLocalStudioEngine>;
