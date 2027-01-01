import { createHash } from 'node:crypto';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import { readActiveChannelCredential } from '../domain/channels.js';
import { joinVersionedUrl, normalizeChannelBaseUrl } from './base-url.js';
import { resolveVideoRatio, withArkRatioPrompt } from '../domain/video-ratio.js';
import type { AdapterJobContext, CancelOutcome, CollectOutcome, PollOutcome, SubmitOutcome, VendorAdapter } from '../domain/worker.js';

/**
 * P3-05 video adapters: Grok Imagine Video (protocol xai_video) and Seedance / Volcengine Ark
 * (protocol ark_video).
 *
 * Both adapters resolve their channel (fixed base URL + decrypted active key) per job, so one
 * adapter instance can serve many channels and a credential rotation takes effect on the next
 * call. Result URLs are temporary vendor links: they are cached in memory only for the
 * poll -> collect handoff, never persisted, and the bytes are streamed into private storage
 * with a verified sha256 before the job can succeed.
 */

export interface VideoAdapterOptions {
  database: Database;
  secretBox: SecretBox;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxMediaBytes?: number;
  store?: (input: { jobId: string; remoteId: string; bytes: Uint8Array; checksum: string }) => Promise<{ ref: string }>;
  mediaStore?: unknown;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = (await response.json()) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function nestedError(body: Record<string, unknown>, status?: number): { code: string; message: string } {
  const err = body.error;
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; code_name?: unknown; type?: unknown };
    const code = typeof e.code === 'string' && e.code ? e.code : typeof e.code_name === 'string' && e.code_name ? e.code_name : 'VENDOR_ERROR';
    const msg = typeof e.message === 'string' && e.message ? e.message : 'vendor returned an error';
    return { code: String(code).slice(0, 80), message: msg.slice(0, 400) };
  }
  if (typeof err === 'string' && err.length > 0) return { code: 'VENDOR_ERROR', message: err.slice(0, 400) };
  if (typeof body.message === 'string' && body.message.trim()) {
    return { code: status ? 'HTTP_' + String(status) : 'VENDOR_ERROR', message: body.message.trim().slice(0, 400) };
  }
  return { code: status ? 'HTTP_' + String(status) : 'VENDOR_ERROR', message: '上游返回 HTTP ' + String(status ?? '错误') };
}

export function classifyVideoSubmitError(
  status: number,
  parsed: Record<string, unknown>,
  protocol: 'xai_video' | 'ark_video',
  retryAfterHintMs?: number,
): SubmitOutcome {
  const err = nestedError(parsed, status);
  const hint = protocol === 'ark_video'
    ? '（提示：火山方舟原生协议请求的是 /api/v3/contents/generations/tasks；如果这是 TokenFree / OpenAI 兼容中转站，请在「模型配置」把该渠道类型改为「视频生成 · Grok/xAI 兼容（/v1/videos）」后重试）'
    : '';
  if (status === 401 || status === 403) {
    return { kind: 'rejected', code: 'UPSTREAM_AUTH_' + String(status), message: ('上游拒绝访问（HTTP ' + String(status) + '）：' + err.message + '。请检查 API Key 是否有该模型权限，或渠道类型是否选错' + hint).slice(0, 450) };
  }
  if (status === 400 || status === 404 || status === 422) {
    return { kind: 'rejected', code: err.code, message: (err.message + (status === 404 || err.code === 'VENDOR_ERROR' ? hint : '')).slice(0, 450) };
  }
  if (status === 429) {
    return { kind: 'retryable', code: err.code === 'VENDOR_ERROR' ? 'RATE_LIMITED' : err.code, message: err.message, retryAfterMs: retryAfterHintMs ?? 8000 };
  }
  if (status === 408 || status === 504) {
    return { kind: 'unknown', code: err.code, message: err.message };
  }
  if (status >= 500) {
    return { kind: 'retryable', code: err.code, message: err.message };
  }
  return { kind: 'rejected', code: err.code, message: (err.message + hint).slice(0, 450) };
}

function retryAfterMs(response: Response, body: Record<string, unknown>): number | undefined {
  const raw = body.retry_after_ms;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  }
  return undefined;
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Billing evidence carried by a vendor terminal response. Never invents usage. */
function usageFrom(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = body.usage;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const u = raw as Record<string, unknown>;
    const billed = numeric(u.billed_seconds) ?? numeric(u.billedSeconds) ?? numeric(u.billed_seconds_total);
    const requested = numeric(u.requested_seconds) ?? numeric(u.requestedSeconds);
    const out: Record<string, unknown> = { ...u };
    if (billed !== null) out.billed_seconds = billed;
    if (requested !== null) out.requested_seconds = requested;
    return out;
  }
  return undefined;
}

function baseStore(options: VideoAdapterOptions) {
  return options.store ?? (async ({ jobId, checksum }) => ({ ref: 'private://jobs/' + jobId + '/' + checksum }));
}

async function channelContext(options: VideoAdapterOptions, context: AdapterJobContext | undefined) {
  if (!context || !context.channelId) throw new Error('video adapter requires a job channel');
  const credential = await readActiveChannelCredential(options.database, context.channelId, options.secretBox);
  return { baseUrl: normalizeChannelBaseUrl(credential.channel.baseUrl), secret: credential.secret, protocol: credential.channel.protocol };
}

async function download(options: VideoAdapterOptions, input: { jobId: string; remoteId: string; url: string; checksum: string | null }): Promise<CollectOutcome> {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxMediaBytes = options.maxMediaBytes ?? 64 * 1024 * 1024;
  let response: Response;
  try {
    response = await doFetch(input.url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  } catch (error) {
    return { kind: 'retryable', code: 'DOWNLOAD_FAILED', message: error instanceof Error ? error.message : String(error) };
  }
  if (response.status === 410) return { kind: 'expired' };
  if (!response.ok) {
    return { kind: 'retryable', code: 'DOWNLOAD_HTTP_' + String(response.status), message: 'temporary result URL could not be fetched' };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxMediaBytes) {
    return { kind: 'retryable', code: 'MEDIA_TOO_LARGE', message: 'downloaded video exceeds the size limit' };
  }
  const checksum = createHash('sha256').update(bytes).digest('hex');
  if (input.checksum !== null && input.checksum !== checksum) {
    return { kind: 'retryable', code: 'CHECKSUM_MISMATCH', message: 'downloaded checksum does not match the vendor receipt' };
  }
  const stored = await baseStore(options)({ jobId: input.jobId, remoteId: input.remoteId, bytes, checksum });
  return { kind: 'collected', artifact: { ref: stored.ref, checksum } };
}

interface CachedResult {
  url: string;
  checksum: string | null;
}

/**
 * Grok Imagine Video adapter (xai_video protocol):
 *   POST {baseUrl}/v1/videos/generations -> { request_id }
 *   GET  {baseUrl}/v1/videos/{request_id} -> pending | done (video.url) | failed
 */
export function createGrokVideoAdapter(options: VideoAdapterOptions): VendorAdapter {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const results = new Map<string, CachedResult>();
  const keyOf = (channelId: string | null | undefined, remoteId: string) => String(channelId ?? '') + ':' + remoteId;

  const pollWith = async (channelId: string | null | undefined, remoteId: string): Promise<PollOutcome> => {
    const { baseUrl, secret } = await channelContext(options, channelId ? { jobId: '', channelId, payload: {} } : undefined);
    let response: Response;
    try {
      response = await doFetch(joinVersionedUrl(baseUrl, '/v1', '/videos/' + encodeURIComponent(remoteId)), {
        method: 'GET', headers: { authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
      });
    } catch {
      // A failed poll is not a failed job: keep polling with backoff.
      return { kind: 'running' };
    }
    if (response.status === 410) return { kind: 'expired' };
    if (response.status === 404) return { kind: 'failed', code: 'REMOTE_NOT_FOUND', message: 'vendor no longer knows this request id' };
    const body = await readJson(response);
    const status = typeof body.status === 'string' ? body.status : '';
    if (status === 'failed') {
      const err = nestedError(body);
      const usage = usageFrom(body);
      return { kind: 'failed', code: err.code, message: err.message, ...(usage === undefined ? {} : { usage }) };
    }
    if (status === 'cancelled') {
      const cancelledUsage = usageFrom(body);
      return { kind: 'cancelled', ...(cancelledUsage === undefined ? {} : { usage: cancelledUsage }) };
    }
    if (status === 'expired') return { kind: 'expired' };
    if (!response.ok) {
      // Only client-error statuses (4xx, other than 408/429) with a non-transient body are fatal; 5xx keeps polling.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        const err = nestedError(body);
        return { kind: 'failed', code: err.code, message: err.message };
      }
      // 429 / 5xx congestion on polling: back off honouring Retry-After (TokenFree returns 429 '当前服务拥挤' under load).
      const hinted = retryAfterMs(response, body) ?? (response.status === 429 ? 5000 : 3000);
      return { kind: 'running', retryAfterMs: hinted };
    }
    if (status === 'pending' || status === 'queued' || status === 'running' || status === 'processing' || status === '') return { kind: 'running' };
    if (status === 'done' || status === 'succeeded' || status === 'completed') {
      const video = body.video;
      const result = body.result;
      const url = video && typeof video === 'object' && typeof (video as { url?: unknown }).url === 'string'
        ? (video as { url: string }).url
        : typeof body.video_url === 'string'
          ? body.video_url
          : typeof body.url === 'string'
            ? body.url
            : result && typeof result === 'object' && typeof (result as { media_url?: unknown }).media_url === 'string'
              ? (result as { media_url: string }).media_url
              : '';
      if (url.length === 0) return { kind: 'failed', code: 'RESULT_MISSING', message: 'vendor reported done without a video URL' };
      const checksum = result && typeof result === 'object' && typeof (result as { checksum?: unknown }).checksum === 'string'
        ? (result as { checksum: string }).checksum
        : null;
      results.set(keyOf(channelId, remoteId), { url, checksum });
      const usage = usageFrom(body);
      return { kind: 'done', downloadUrl: url, ...(usage === undefined ? {} : { usage }) };
    }
    return { kind: 'running' };
  };

  return {
    async submit(job): Promise<SubmitOutcome> {
      const { baseUrl, secret } = await channelContext(options, { jobId: job.id, channelId: job.channelId ?? null, payload: job.payload });
      const payload = job.payload;
      // Upstream H3 / Grok-compatible gateways read structured `ratio` only (never prompt text).
      // Never send `aspect_ratio` alongside `ratio`: TokenFree rejects mismatched pairs.
      const body: Record<string, unknown> = {
        model: String(payload.model ?? 'grok-imagine-video'),
        prompt: String(payload.prompt ?? ''),
        ratio: resolveVideoRatio(
          payload.ratio ?? payload.aspectRatio ?? payload.aspect_ratio,
          payload.projectAspect,
        ),
        ...(typeof payload.resolution === 'string' && payload.resolution.trim() ? { resolution: payload.resolution.trim() } : {}),
        ...(payload.durationSeconds === undefined ? {} : { duration: payload.durationSeconds }),
        ...(function () {
          const ff = (typeof payload.resolvedFirstFrameUrl === 'string' && payload.resolvedFirstFrameUrl.length > 0 ? payload.resolvedFirstFrameUrl : null)
            ?? (typeof payload.firstFrameUrl === 'string' && payload.firstFrameUrl.length > 0 ? payload.firstFrameUrl : null)
            ?? (typeof payload.firstFrameRef === 'string' && payload.firstFrameRef.length > 0 ? payload.firstFrameRef : null);
          return ff !== null ? { image: ff } : {};
        })(),
        // Native audio & character voice-cloning fields (Seedance 2.x via /v1/videos/generations etc.)
        ...(typeof payload.generateAudio === 'boolean' ? { generate_audio: payload.generateAudio }
          : typeof payload.generate_audio === 'boolean' ? { generate_audio: payload.generate_audio } : {}),
        ...(Array.isArray(payload.referenceAudioUrls) && payload.referenceAudioUrls.length > 0
          ? { reference_audio: payload.referenceAudioUrls[0], reference_audio_urls: payload.referenceAudioUrls }
          : typeof payload.referenceAudioUrl === 'string' && payload.referenceAudioUrl.length > 0
            ? { reference_audio: payload.referenceAudioUrl }
            : {}),
        ...(Array.isArray(payload.referenceImageUrls) && payload.referenceImageUrls.length > 0
          ? { reference_images: payload.referenceImageUrls } : {}),
        ...(Array.isArray(payload.referenceVideoUrls) && payload.referenceVideoUrls.length > 0
          ? { reference_videos: payload.referenceVideoUrls } : {}),
      };
      let response: Response;
      try {
        response = await doFetch(joinVersionedUrl(baseUrl, '/v1', '/videos/generations'), {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
          body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
        });
      } catch (error) {
        return { kind: 'unknown', code: 'SUBMIT_UNKNOWN', message: error instanceof Error ? error.message : String(error) };
      }
      const parsed = await readJson(response);
      const acceptedId = typeof parsed.request_id === 'string' && parsed.request_id.length > 0 ? parsed.request_id : (typeof parsed.id === 'string' ? parsed.id : '');
      if ((response.status === 200 || response.status === 202) && acceptedId.length > 0) {
        return { kind: 'accepted', remoteId: acceptedId };
      }
      if (response.status === 400) {
        const st = typeof parsed.status === 'string' ? parsed.status : '';
        if (st !== 'pending' && st !== 'queued' && st !== 'running') {
          return classifyVideoSubmitError(response.status, parsed, 'xai_video', retryAfterMs(response, parsed));
        }
        return { kind: 'unknown', code: 'SUBMIT_AMBIGUOUS', message: nestedError(parsed, response.status).message };
      }
      return classifyVideoSubmitError(response.status, parsed, 'xai_video', retryAfterMs(response, parsed));
    },

    async poll(remoteId, context): Promise<PollOutcome> {
      return pollWith(context?.channelId ?? null, remoteId);
    },

    async collect(input, context): Promise<CollectOutcome> {
      const key = keyOf(context?.channelId ?? null, input.remoteId);
      let cached = results.get(key);
      if (!cached) {
        const refreshed = await pollWith(context?.channelId ?? null, input.remoteId);
        if (refreshed.kind === 'expired') return { kind: 'expired' };
        if (refreshed.kind !== 'done') return { kind: 'retryable', code: 'RESULT_NOT_READY', message: 'result URL is not available yet' };
        cached = results.get(key);
      }
      if (!cached) return { kind: 'retryable', code: 'RESULT_NOT_READY', message: 'result URL is not available yet' };
      const outcome = await download(options, { jobId: input.jobId, remoteId: input.remoteId, url: cached.url, checksum: cached.checksum });
      if (outcome.kind === 'collected' || outcome.kind === 'expired') results.delete(key);
      return outcome;
    },

    async cancel(): Promise<CancelOutcome> {
      return { kind: 'not_cancellable', message: 'Grok video jobs cannot be cancelled once accepted' };
    },
  };
}

/**
 * Seedance / Volcengine Ark adapter (ark_video protocol):
 *   POST   {baseUrl}/api/v3/contents/generations/tasks      -> { id }
 *   GET    {baseUrl}/api/v3/contents/generations/tasks/{id} -> queued | running | succeeded | failed | cancelled | expired
 *   DELETE {baseUrl}/api/v3/contents/generations/tasks/{id} -> only queued tasks can be cancelled
 * The result is content.video_url, valid for 24 hours; it is downloaded immediately on success.
 */
export function createArkVideoAdapter(options: VideoAdapterOptions): VendorAdapter {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const results = new Map<string, CachedResult>();
  const keyOf = (channelId: string | null | undefined, remoteId: string) => String(channelId ?? '') + ':' + remoteId;

  const pollWith = async (channelId: string | null | undefined, remoteId: string): Promise<PollOutcome> => {
    const { baseUrl, secret } = await channelContext(options, channelId ? { jobId: '', channelId, payload: {} } : undefined);
    let response: Response;
    try {
      response = await doFetch(joinVersionedUrl(baseUrl, '/api/v3', '/contents/generations/tasks/' + encodeURIComponent(remoteId)), {
        method: 'GET', headers: { authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
      });
    } catch {
      return { kind: 'running' };
    }
    if (response.status === 410) return { kind: 'expired' };
    if (response.status === 404) return { kind: 'failed', code: 'REMOTE_NOT_FOUND', message: '上游找不到该视频任务 ID（REMOTE_NOT_FOUND）' };
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        const body401 = await readJson(response);
        const err = nestedError(body401, response.status);
        return { kind: 'failed', code: err.code, message: ('查询视频进度被拒（HTTP ' + String(response.status) + '）：' + err.message).slice(0, 400) };
      }
      const body5 = await readJson(response);
      const hinted = retryAfterMs(response, body5) ?? (response.status === 429 ? 5000 : 3000);
      return { kind: 'running', retryAfterMs: hinted };
    }
    const body = await readJson(response);
    const status = typeof body.status === 'string' ? body.status : '';
    const usage = usageFrom(body);
    if (status === 'queued' || status === 'running' || status === 'pending' || status === 'processing') return { kind: 'running' };
    if (status === 'succeeded' || status === 'done' || status === 'completed') {
      const content = body.content;
      const url = content && typeof content === 'object' && typeof (content as { video_url?: unknown }).video_url === 'string'
        ? (content as { video_url: string }).video_url : '';
      if (url.length === 0) return { kind: 'failed', code: 'RESULT_MISSING', message: 'vendor reported succeeded without content.video_url' };
      results.set(keyOf(channelId, remoteId), { url, checksum: null });
      return { kind: 'done', downloadUrl: url, ...(usage === undefined ? {} : { usage }) };
    }
    if (status === 'failed') {
      const err = nestedError(body);
      return { kind: 'failed', code: err.code, message: err.message, ...(usage === undefined ? {} : { usage }) };
    }
    if (status === 'cancelled' || status === 'canceled') return { kind: 'cancelled', ...(usage === undefined ? {} : { usage }) };
    if (status === 'expired') return { kind: 'expired' };
    return { kind: 'running' };
  };

  return {
    async submit(job): Promise<SubmitOutcome> {
      const { baseUrl, secret } = await channelContext(options, { jobId: job.id, channelId: job.channelId ?? null, payload: job.payload });
      const payload = job.payload;
      const content: Array<Record<string, unknown>> = [];
      // Ark Seedance reads --ratio in the prompt text (native parameter syntax, distinct from the
      // upstream text-to-image style description). Only append when ratio is provided on the job;
      // preparePayloadForChannelAdapter fills payload.ratio on every real channel-bound job.
      const explicitRatio = payload.ratio ?? payload.aspectRatio ?? payload.aspect_ratio;
      const arkRatio = explicitRatio !== undefined && explicitRatio !== null && String(explicitRatio).trim() !== ''
        ? resolveVideoRatio(explicitRatio, payload.projectAspect)
        : null;
      if (typeof payload.prompt === 'string' && payload.prompt.length > 0) {
        content.push({ type: 'text', text: arkRatio ? withArkRatioPrompt(payload.prompt, arkRatio) : payload.prompt });
      }
      const ffUrl = (typeof payload.resolvedFirstFrameUrl === 'string' && payload.resolvedFirstFrameUrl.length > 0 ? payload.resolvedFirstFrameUrl : null)
        ?? (typeof payload.firstFrameUrl === 'string' && payload.firstFrameUrl.length > 0 ? payload.firstFrameUrl : null)
        ?? (typeof payload.firstFrameRef === 'string' && payload.firstFrameRef.length > 0 ? payload.firstFrameRef : null);
      if (ffUrl !== null) {
        content.push({ type: 'image_url', image_url: { url: ffUrl }, role: 'first_frame' });
      }
      const lfUrl = (typeof payload.resolvedLastFrameUrl === 'string' && payload.resolvedLastFrameUrl.length > 0 ? payload.resolvedLastFrameUrl : null)
        ?? (typeof payload.lastFrameRef === 'string' && payload.lastFrameRef.length > 0 ? payload.lastFrameRef : null);
      if (lfUrl !== null) {
        content.push({ type: 'image_url', image_url: { url: lfUrl }, role: 'last_frame' });
      }
      if (Array.isArray(payload.referenceImageUrls)) {
        for (const ref of payload.referenceImageUrls) {
          if (typeof ref === 'string' && ref.length > 0) content.push({ type: 'image_url', image_url: { url: ref }, role: 'reference_image' });
        }
      }
      if (Array.isArray(payload.referenceRefs)) {
        for (const ref of payload.referenceRefs) {
          if (typeof ref === 'string' && ref.length > 0) content.push({ type: 'image_url', image_url: { url: ref }, role: 'reference_image' });
        }
      }
      if (Array.isArray(payload.referenceAudioUrls)) {
        for (const ref of payload.referenceAudioUrls) {
          if (typeof ref === 'string' && ref.length > 0) content.push({ type: 'audio_url', audio_url: { url: ref }, role: 'reference_audio' });
        }
      }
      const body: Record<string, unknown> = {
        model: String(payload.model ?? 'doubao-seedance-1-0-pro'),
        content,
        ...(payload.durationSeconds === undefined ? {} : { duration: payload.durationSeconds }),
        ...(typeof payload.generateAudio === 'boolean' ? { generate_audio: payload.generateAudio } : {}),
        ...(typeof payload.callbackUrl === 'string' && payload.callbackUrl.length > 0 ? { callback_url: payload.callbackUrl } : {}),
      };
      let response: Response;
      try {
        response = await doFetch(joinVersionedUrl(baseUrl, '/api/v3', '/contents/generations/tasks'), {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
          body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
        });
      } catch (error) {
        return { kind: 'unknown', code: 'SUBMIT_UNKNOWN', message: error instanceof Error ? error.message : String(error) };
      }
      const parsed = await readJson(response);
      if ((response.status === 200 || response.status === 201 || response.status === 202) && typeof parsed.id === 'string' && parsed.id.length > 0) {
        return { kind: 'accepted', remoteId: parsed.id };
      }
      return classifyVideoSubmitError(response.status, parsed, 'ark_video', retryAfterMs(response, parsed));
    },

    async poll(remoteId, context): Promise<PollOutcome> {
      return pollWith(context?.channelId ?? null, remoteId);
    },

    async collect(input, context): Promise<CollectOutcome> {
      const key = keyOf(context?.channelId ?? null, input.remoteId);
      let cached = results.get(key);
      if (!cached) {
        const refreshed = await pollWith(context?.channelId ?? null, input.remoteId);
        if (refreshed.kind === 'expired') return { kind: 'expired' };
        if (refreshed.kind !== 'done') return { kind: 'retryable', code: 'RESULT_NOT_READY', message: 'result URL is not available yet' };
        cached = results.get(key);
      }
      if (!cached) return { kind: 'retryable', code: 'RESULT_NOT_READY', message: 'result URL is not available yet' };
      const outcome = await download(options, { jobId: input.jobId, remoteId: input.remoteId, url: cached.url, checksum: cached.checksum });
      if (outcome.kind === 'collected' || outcome.kind === 'expired') results.delete(key);
      return outcome;
    },

    async cancel(remoteId, context): Promise<CancelOutcome> {
      let channel;
      try {
        channel = await channelContext(options, context);
      } catch (error) {
        return { kind: 'failed', code: 'CHANNEL_UNAVAILABLE', message: error instanceof Error ? error.message : String(error) };
      }
      let response: Response;
      try {
        response = await doFetch(joinVersionedUrl(channel.baseUrl, '/api/v3', '/contents/generations/tasks/' + encodeURIComponent(remoteId)), {
          method: 'DELETE', headers: { authorization: 'Bearer ' + channel.secret }, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
        });
      } catch (error) {
        return { kind: 'failed', code: 'CANCEL_UNKNOWN', message: error instanceof Error ? error.message : String(error) };
      }
      if (response.status === 200 || response.status === 204) return { kind: 'cancelled' };
      if (response.status === 409) return { kind: 'not_cancellable', message: 'only queued tasks can be cancelled' };
      if (response.status === 404) return { kind: 'failed', code: 'REMOTE_NOT_FOUND', message: 'vendor no longer knows this task id' };
      const parsed = await readJson(response);
      const err = nestedError(parsed);
      return { kind: 'failed', code: err.code, message: err.message };
    },
  };
}

/**
 * Routes each job to the adapter of its channel protocol: xai_video -> Grok Imagine Video,
 * ark_video -> Seedance / Volcengine Ark. Jobs without a channel use the fallback adapter
 * (the deterministic mock vendor in local runs and tests).
 */
export function createVideoAdapter(options: VideoAdapterOptions & { fallback?: VendorAdapter }): VendorAdapter {
  const grok = createGrokVideoAdapter(options);
  const ark = createArkVideoAdapter(options);
  const fallback = options.fallback;
  const protocols = new Map<string, string>();

  const protocolOf = async (channelId: string | null | undefined): Promise<string | null> => {
    if (!channelId) return null;
    const cached = protocols.get(channelId);
    if (cached !== undefined) return cached;
    const rows = await options.database.query<{ protocol: string }>('SELECT protocol FROM provider_channel WHERE id = ?', [channelId]);
    const protocol = rows.rows[0]?.protocol ?? null;
    if (protocol !== null) protocols.set(channelId, protocol);
    return protocol;
  };
  const pick = async (channelId: string | null | undefined): Promise<VendorAdapter | null> => {
    const protocol = await protocolOf(channelId);
    if (protocol === 'xai_video') return grok;
    if (protocol === 'ark_video') return ark;
    return fallback ?? null;
  };

  return {
    async submit(job) {
      const target = await pick(job.channelId);
      if (target !== null) return target.submit(job);
      return { kind: 'rejected', code: 'UNSUPPORTED_PROTOCOL', message: 'no video adapter is registered for this channel protocol' };
    },
    async poll(remoteId, context) {
      const target = await pick(context?.channelId);
      if (target === null) throw new Error('no video adapter for channel');
      return target.poll(remoteId, context);
    },
    async collect(input, context) {
      const target = await pick(context?.channelId);
      if (target === null) return { kind: 'retryable', code: 'NO_ADAPTER', message: 'no video adapter for channel' };
      return target.collect(input, context);
    },
    async cancel(remoteId, context) {
      const target = await pick(context.channelId);
      if (target === null || target.cancel === undefined) {
        return { kind: 'not_cancellable', message: 'this channel cannot cancel accepted jobs' };
      }
      return target.cancel(remoteId, context);
    },
  };
}
