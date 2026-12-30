import { createHash } from 'node:crypto';
import type { CollectOutcome, PollOutcome, SubmitOutcome, VendorAdapter } from '../domain/worker.js';

/**
 * VendorAdapter for the deterministic mock vendor HTTP protocol (src/mock-vendor):
 *   POST /v1/videos/generations -> 202 { request_id } | 429/5xx | 422/400
 *   GET  /v1/videos/{id}        -> queued/running | done (+ media_url, checksum) | failed | cancelled | 410
 *   GET  media_url              -> private media bytes
 *
 * Classification mirrors docs/architecture.md: only a definitive rejection is terminal; any
 * timeout, gateway error or lost response is classified as unknown so the job is never retried
 * blindly. Download URLs are cached in memory only and never persisted to the database.
 */

export interface HttpVendorAdapterOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  /** Max accepted media bytes during collection. */
  maxMediaBytes?: number;
  timeoutMs?: number;
  /** Storage sink for collected bytes; defaults to hashing bytes into a private:// reference. */
  store?: (input: { jobId: string; remoteId: string; bytes: Uint8Array; checksum: string }) => Promise<{ ref: string }>;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = (await response.json()) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function errorText(body: Record<string, unknown>): { code: string; message: string } {
  const err = body.error;
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    return {
      code: typeof e.code === 'string' ? e.code : 'VENDOR_ERROR',
      message: typeof e.message === 'string' ? e.message : 'vendor returned an error',
    };
  }
  return { code: 'VENDOR_ERROR', message: 'vendor returned an error' };
}

export function createHttpVendorAdapter(options: HttpVendorAdapterOptions): VendorAdapter {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxMediaBytes = options.maxMediaBytes ?? 32 * 1024 * 1024;
  const store = options.store ?? (async ({ jobId, checksum }) => ({ ref: 'private://jobs/' + jobId + '/' + checksum }));
  const doneUrls = new Map<string, { url: string; checksum: string | null }>();
  const remoteKinds = new Map<string, 'image' | 'video'>();

  const timeout = () => AbortSignal.timeout(timeoutMs);

  return {
    async submit(job): Promise<SubmitOutcome> {
      const isImage = job.kind === 'image.candidate' || job.payload.kind === 'image';
      const refs = Array.isArray(job.payload.references) ? job.payload.references.filter((item): item is string => typeof item === 'string') : [];
      const body: Record<string, unknown> = isImage
        ? {
            model: String(job.payload.model ?? 'mock-image'),
            prompt: String(job.payload.prompt ?? ''),
            ...(job.payload.operation === undefined ? {} : { operation: job.payload.operation }),
            ...(job.payload.negativePrompt === undefined || job.payload.negativePrompt === '' ? {} : { negative_prompt: job.payload.negativePrompt }),
            ...(job.payload.params === undefined ? {} : { params: job.payload.params }),
            ...(refs.length === 0 ? {} : { references: refs }),
            ...(job.payload.candidateIndex === undefined ? {} : { candidate_index: job.payload.candidateIndex }),
          }
        : {
            model: String(job.payload.model ?? 'mock-video'),
            prompt: String(job.payload.prompt ?? ''),
            ...(job.payload.durationSeconds === undefined ? {} : { durationSeconds: job.payload.durationSeconds }),
            ...(typeof job.payload.firstFrameRef === 'string' && job.payload.firstFrameRef.length > 0 ? { image: job.payload.firstFrameRef } : {}),
            ...(job.payload.output === undefined ? {} : { output: job.payload.output }),
          };
      let response: Response;
      try {
        response = await doFetch(baseUrl + (isImage ? '/v1/images/generations' : '/v1/videos/generations'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: timeout(),
          redirect: 'manual',
        });
      } catch (error) {
        // Timeout or connection failure: the vendor may or may not have accepted the request.
        return {
          kind: 'unknown',
          code: 'SUBMIT_UNKNOWN',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      const parsed = await readJson(response);
      if (response.status === 202 && typeof parsed.request_id === 'string' && parsed.request_id.length > 0) {
        if (isImage) remoteKinds.set(parsed.request_id, 'image');
        return { kind: 'accepted', remoteId: parsed.request_id };
      }
      if (response.status === 429) {
        const retryAfter = typeof parsed.retry_after_ms === 'number' ? parsed.retry_after_ms : undefined;
        const text = errorText(parsed);
        return { kind: 'retryable', code: 'RATE_LIMITED', message: text.message, ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }) };
      }
      if (response.status === 400 || response.status === 422) {
        const text = errorText(parsed);
        return { kind: 'rejected', code: text.code, message: text.message };
      }
      if (response.status === 504 || response.status >= 500) {
        const text = errorText(parsed);
        // Gateway timeout is ambiguous: the vendor (mock or real) may already have accepted.
        return { kind: response.status === 504 ? 'unknown' : 'retryable', code: text.code, message: text.message };
      }
      return { kind: 'unknown', code: 'UNEXPECTED_STATUS_' + String(response.status), message: 'unexpected vendor status' };
    },

    async poll(remoteId): Promise<PollOutcome> {
      let response: Response;
      try {
        response = await doFetch(baseUrl + (remoteKinds.get(remoteId) === 'image' ? '/v1/images/' : '/v1/videos/') + encodeURIComponent(remoteId), {
          method: 'GET',
          signal: timeout(),
          redirect: 'manual',
        });
      } catch (error) {
        // A failed poll is not a failed job; treat as still running so it backs off and retries.
        return { kind: 'running' };
      }
      if (response.status === 410) return { kind: 'expired' };
      if (response.status === 404) {
        return { kind: 'failed', code: 'REMOTE_NOT_FOUND', message: 'vendor no longer knows this request id' };
      }
      if (!response.ok) return { kind: 'running' };
      const parsed = await readJson(response);
      const status = parsed.status;
      if (status === 'done') {
        const result = parsed.result;
        const mediaUrl = result && typeof result === 'object' ? (result as { media_url?: unknown }).media_url : undefined;
        const checksum = result && typeof result === 'object' ? (result as { checksum?: unknown }).checksum : undefined;
        if (typeof mediaUrl !== 'string' || mediaUrl.length === 0) {
          return { kind: 'failed', code: 'RESULT_MISSING', message: 'vendor reported done without a media URL' };
        }
        doneUrls.set(remoteId, { url: mediaUrl, checksum: typeof checksum === 'string' ? checksum : null });
        const usage = parsed.usage;
        return {
          kind: 'done',
          downloadUrl: mediaUrl,
          ...(usage && typeof usage === 'object' && !Array.isArray(usage) ? { usage: usage as Record<string, unknown> } : {}),
        };
      }
      if (status === 'failed') {
        const text = errorText(parsed);
        const usage = parsed.usage;
        return {
          kind: 'failed', code: text.code, message: text.message,
          ...(usage && typeof usage === 'object' && !Array.isArray(usage) ? { usage: usage as Record<string, unknown> } : {}),
        };
      }
      if (status === 'cancelled') return { kind: 'cancelled' };
      if (status === 'expired') return { kind: 'expired' };
      // queued / running (including a stale running read after done): keep polling.
      return { kind: 'running' };
    },

    async collect({ jobId, remoteId }): Promise<CollectOutcome> {
      let cached = doneUrls.get(remoteId);
      if (!cached) {
        // The worker may have restarted between poll(done) and collect; re-poll once to refresh.
        const refreshed = await this.poll(remoteId);
        if (refreshed.kind === 'expired') return { kind: 'expired' };
        if (refreshed.kind !== 'done') {
          return { kind: 'retryable', code: 'RESULT_NOT_READY', message: 'result URL is not available yet' };
        }
        cached = doneUrls.get(remoteId);
      }
      if (!cached) return { kind: 'retryable', code: 'RESULT_NOT_READY', message: 'result URL is not available yet' };
      let response: Response;
      try {
        response = await doFetch(cached.url, { method: 'GET', signal: timeout(), redirect: 'manual' });
      } catch (error) {
        return { kind: 'retryable', code: 'DOWNLOAD_FAILED', message: error instanceof Error ? error.message : String(error) };
      }
      if (response.status === 410) {
        doneUrls.delete(remoteId);
        return { kind: 'expired' };
      }
      if (!response.ok) {
        return { kind: 'retryable', code: 'DOWNLOAD_HTTP_' + String(response.status), message: 'media download failed' };
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength > maxMediaBytes) {
        return { kind: 'retryable', code: 'MEDIA_TOO_LARGE', message: 'downloaded media exceeds the size limit' };
      }
      const checksum = createHash('sha256').update(buffer).digest('hex');
      if (cached.checksum && cached.checksum !== checksum) {
        return { kind: 'retryable', code: 'CHECKSUM_MISMATCH', message: 'downloaded checksum does not match the vendor receipt' };
      }
      const stored = await store({ jobId, remoteId, bytes: buffer, checksum });
      doneUrls.delete(remoteId);
      return { kind: 'collected', artifact: { ref: stored.ref, checksum } };
    },
  };
}
