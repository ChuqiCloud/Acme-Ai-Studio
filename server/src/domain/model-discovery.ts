/**
 * Admin-only remote model discovery for channel setup.
 *
 * Plaintext channel credentials are decrypted in memory via readActiveChannelCredential (or taken
 * from a one-off unsaved form input) and sent ONLY to the channel's own base URL. The API response
 * contains model IDs and classification hints ONLY — never any part of the API key.
 */
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import { DomainError } from './errors.js';
import { getChannel, readActiveChannelCredential } from './channels.js';
import { normalizeChannelBaseUrl } from '../adapters/base-url.js';

export interface DiscoveredModel {
  id: string;
  family: 'image' | 'video' | 'text' | 'other';
  label: string;
}

function classifyModelId(id: string): { family: DiscoveredModel['family']; label: string } {
  const m = id.toLowerCase();
  const isImage = /seedream|dall-e|gpt-image|image|cogview-|glm-image|flux|kolors|qwen-image|imagen/.test(m) || /t2i|i2i/.test(m);
  const isVideo = (/seedance|video|cogvideox|vidu|sora|hailuo|wan[0-9.]*-.*t2[iv]|wanx.*t2[iv]|(^|[-_])(t2v|i2v)([-_]|$)|kling|minimax-h3/.test(m) || /minimax-h3/.test(m)) && !isImage;
  if (isImage) return { family: 'image', label: '图像' };
  if (isVideo) return { family: 'video', label: '视频' };
  return { family: 'text', label: '文本/其他' };
}

/** Picks the vendor-correct GET /models URL from a channel base URL. */
export function modelsEndpointForBaseUrl(baseUrl: string): string {
  let base = normalizeChannelBaseUrl(baseUrl).replace(/\/+$/, '');
  base = base.replace(/\/(?:models|images\/generations|images\/edits|videos|videos\/generations|video_generation|contents\/generations\/tasks)$/i, '');
  // Ark native root or version root: append /models directly to its own version segment
  if (/(?:\/api\/v3|\/api\/paas\/v4|\/compatible-mode\/v1|\/v1)$/i.test(base)) {
    return base + '/models';
  }
  return base + '/v1/models';
}

export async function discoverChannelModels(
  db: Database,
  box: SecretBox,
  input: {
    channelId?: string;
    baseUrl?: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{ models: DiscoveredModel[]; imageCount: number; videoCount: number; endpoint: string }> {
  let secret = (input.apiKey ?? '').trim();
  let baseUrl = (input.baseUrl ?? '').trim();

  if (input.channelId) {
    const ch = await getChannel(db, input.channelId);
    if (!baseUrl) baseUrl = ch.baseUrl;
    if (!secret) {
      if (!ch.keyRef) throw new DomainError('VALIDATION_FAILED', '该渠道还没有配置 API Key，请先填写并保存密钥');
      const cred = await readActiveChannelCredential(db, input.channelId, box);
      secret = cred.secret;
    }
  }
  if (!baseUrl) throw new DomainError('VALIDATION_FAILED', '请填写 Base URL 或选择已有渠道');
  if (!secret) throw new DomainError('VALIDATION_FAILED', '请填写 API Key 后再拉取模型');

  const endpoint = modelsEndpointForBaseUrl(baseUrl);
  const doFetch = input.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(endpoint, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + secret, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'manual',
    });
  } catch (error) {
    throw new DomainError('UPSTREAM_UNAVAILABLE', '连接平台失败：' + (error instanceof Error ? error.message : String(error)) + '（请检查 Base URL 或网络）');
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      msg = (typeof j.error === 'string' ? j.error : j.error?.message) || j.message || msg;
    } catch { /* keep text */ }
    // Scrub any accidental reflection of the secret in upstream error strings
    if (secret.length >= 6) msg = msg.split(secret).join('***');
    throw new DomainError('VALIDATION_FAILED', '平台返回 HTTP ' + res.status + '：' + msg);
  }
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(text) as { data?: Array<{ id?: unknown; model?: unknown }> } | Array<{ id?: unknown; model?: unknown }>;
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.data) ? parsed.data : []);
    ids = [...new Set(arr.map((m) => String((m && (m.id ?? m.model)) ?? '').trim()).filter(Boolean))];
  } catch {
    throw new DomainError('VALIDATION_FAILED', '模型列表返回格式无法解析（非 JSON 列表）');
  }
  const items: DiscoveredModel[] = ids.map((id) => ({ id, ...classifyModelId(id) }));
  items.sort((a, b) => {
    const order = (f: string) => (f === 'image' || f === 'video' ? 0 : 1);
    const d = order(a.family) - order(b.family);
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });
  return {
    models: items,
    imageCount: items.filter((x) => x.family === 'image').length,
    videoCount: items.filter((x) => x.family === 'video').length,
    endpoint,
  };
}
