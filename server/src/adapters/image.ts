import { createHash } from 'node:crypto';
import type { Database } from '../db/database.js';
import type { SecretBox } from '../secrets.js';
import type { MediaStore } from '../media/store.js';
import { readActiveChannelCredential } from '../domain/channels.js';
import type { CollectOutcome, PollOutcome, SubmitOutcome, VendorAdapter } from '../domain/worker.js';

/**
 * OpenAI-compatible image adapter (protocol openai_compatible / deepseek when used for image.*).
 *
 * Why this exists: P3-04 image_generation and P3-11 skill.node image jobs used to fall back to
 * createHttpVendorAdapter (the mock-vendor protocol), which sends NO Authorization header and only
 * understands asynchronous `request_id` handles. Real OpenAI-compatible image endpoints answer
 * synchronously with `{ data: [{ url } | { b64_json }] }` and require `Bearer <channel key>`.
 *
 * Text-to-image calls `POST {baseUrl}/images/generations` (JSON); reference-guided edits call
 * `POST {baseUrl}/images/edits` (multipart/form-data with `image` file parts resolved from
 * `media_object.id` or `private://<key>`), because OpenAI-compatible gateways ignore JSON `image`
 * on `/images/generations`. It uses the channel's decrypted Bearer credential, never logs or
 * persists the secret, and bridges the synchronous response into the worker's
 * accepted -> poll(done) -> collect state machine without ever auto-retrying an ambiguous request.
 */

export interface OpenAIImageAdapterOptions {
  database: Database;
  secretBox: SecretBox;
  mediaStore?: MediaStore;
  fetchImpl?: typeof fetch;
  /** HTTP timeout for image generation (defaults to 150s; real image models take ~50s). */
  timeoutMs?: number;
  maxMediaBytes?: number;
  store?: (input: { jobId: string; remoteId: string; bytes: Uint8Array; checksum: string }) => Promise<{ ref: string }>;
}

interface ResolvedRef { bytes: Uint8Array; mimeType: string; filename: string; }

interface SyncImageResult {
  url: string | null;
  b64: string | null;
  mimeType: string;
  usage?: Record<string, unknown>;
  revisedPrompt?: string;
}

const SYNC_PREFIX = 'syncimg:';

function defaultStore(mediaStore?: MediaStore) {
  return async (input: { jobId: string; remoteId: string; bytes: Uint8Array; checksum: string }): Promise<{ ref: string }> => {
    const key = 'jobs/' + input.jobId + '/' + input.checksum + '.bin';
    if (mediaStore !== undefined) {
      const existing = await mediaStore.get(key);
      if (existing === null) await mediaStore.put(key, input.bytes);
    }
    return { ref: 'private://' + key };
  };
}

async function readJsonSafe(response: Response): Promise<Record<string, unknown>> {
  try {
    const v = (await response.json()) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractError(body: Record<string, unknown>, status: number): { code: string; message: string } {
  const err = body.error;
  if (err !== null && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; type?: unknown };
    const code = typeof e.code === 'string' && e.code.length > 0
      ? e.code
      : typeof e.type === 'string' && e.type.length > 0 ? e.type : 'UPSTREAM_' + String(status);
    return { code: code.slice(0, 80), message: (typeof e.message === 'string' ? e.message : 'image vendor error').slice(0, 300) };
  }
  return { code: 'UPSTREAM_' + String(status), message: ('image vendor HTTP ' + String(status)).slice(0, 300) };
}

function mimeFromBytes(bytes: Uint8Array): string {
  if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp';
  return 'image/png';
}

function mimeFromContentType(ct: string | null | undefined): string {
  if (typeof ct === 'string' && ct.startsWith('image/')) return ct;
  return 'image/png';
}

export function createOpenAIImageAdapter(options: OpenAIImageAdapterOptions): VendorAdapter {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 150_000;
  const maxMediaBytes = options.maxMediaBytes ?? 32 * 1024 * 1024;
  const store = options.store ?? defaultStore(options.mediaStore);
  const results = new Map<string, SyncImageResult>();

  /** Resolves one frozen reference (private:// key, media_object id, or http URL) to image bytes. */
  async function resolveReference(ref: string, projectId: string | null, index: number): Promise<ResolvedRef | null> {
    if (/^https?:\/\//i.test(ref)) {
      try {
        const r = await doFetch(ref, { method: 'GET', signal: AbortSignal.timeout(30_000) });
        if (!r.ok) return null;
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (bytes.byteLength === 0 || bytes.byteLength > 20 * 1024 * 1024) return null;
        return { bytes, mimeType: mimeFromContentType(r.headers.get('content-type')), filename: 'ref-' + String(index) + '.png' };
      } catch {
        return null;
      }
    }
    if (options.mediaStore === undefined) return null;
    if (ref.startsWith('private://')) {
      const key = ref.slice('private://'.length);
      const bytes = await options.mediaStore.get(key).catch(() => null);
      if (bytes === null || bytes.byteLength === 0 || bytes.byteLength > 20 * 1024 * 1024) return null;
      return { bytes, mimeType: mimeFromBytes(bytes), filename: 'ref-' + String(index) + '.' + (mimeFromBytes(bytes) === 'image/jpeg' ? 'jpg' : 'png') };
    }
    const rows = await options.database.query<{ storage_key: string | null; content_type: string | null }>(
      'SELECT pf.storage_key AS storage_key, pf.content_type AS content_type ' +
        'FROM media_object mo JOIN project_file pf ON pf.id = mo.file_id ' +
        'WHERE mo.id = ?' + (projectId !== null ? ' AND mo.project_id = ?' : '') + ' LIMIT 1',
      projectId !== null ? [ref, projectId] : [ref],
    );
    const key = rows.rows[0]?.storage_key;
    if (typeof key !== 'string' || key.length === 0) return null;
    const bytes = await options.mediaStore.get(key).catch(() => null);
    if (bytes === null || bytes.byteLength === 0 || bytes.byteLength > 20 * 1024 * 1024) return null;
    const mimeType = mimeFromContentType(rows.rows[0]?.content_type);
    return { bytes, mimeType, filename: 'ref-' + String(index) + '.' + (mimeType === 'image/jpeg' ? 'jpg' : 'png') };
  }

  return {
    async submit(job): Promise<SubmitOutcome> {
      if (!job.channelId) {
        return { kind: 'rejected', code: 'CHANNEL_REQUIRED', message: 'openai image adapter requires a bound channelId' };
      }
      let credential: { channel: { baseUrl: string; protocol: string }; secret: string };
      try {
        credential = await readActiveChannelCredential(options.database, job.channelId, options.secretBox);
      } catch (error) {
        return { kind: 'rejected', code: 'CHANNEL_CREDENTIAL_UNAVAILABLE', message: (error instanceof Error ? error.message : 'credential error').slice(0, 200) };
      }
      const rawBase = credential.channel.baseUrl.replace(/\/+$/, '');
      // internal:// is the zone declaration used by private/local gateways; transport is http.
      const baseUrl = rawBase.replace(/^internal:\/\//i, 'http://');
      if (!/^https?:\/\//i.test(baseUrl)) {
        return { kind: 'rejected', code: 'CHANNEL_BASE_URL_INVALID', message: 'channel baseUrl must resolve to http(s)' };
      }
      const payload = job.payload;
      const projectId = typeof payload.projectId === 'string' ? payload.projectId : null;
      let prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      if (prompt.length === 0) return { kind: 'rejected', code: 'PROMPT_EMPTY', message: 'image prompt is required' };
      const negative = typeof payload.negativePrompt === 'string' ? payload.negativePrompt.trim() : '';
      if (negative.length > 0) prompt = prompt + '\nAvoid: ' + negative;

      const modelId = String(payload.model ?? 'gpt-image-1');
      const params = payload.params !== null && typeof payload.params === 'object' ? payload.params as Record<string, unknown> : {};
      const size = typeof params.size === 'string' && params.size.length > 0 ? params.size : null;

      // Image-to-image / reference-guided edits use multipart /images/edits:
      // sending JSON 'image' to /images/generations is ignored by OpenAI-compatible gateways
      // (verified in P0-04 real integration: prompt-only regeneration ignored the reference).
      const rawRefs = Array.isArray(payload.references) ? payload.references.filter((r): r is string => typeof r === 'string') : [];
      let requestUrl = baseUrl + '/images/generations';
      const headers: Record<string, string> = { authorization: 'Bearer ' + credential.secret };
      let requestBody: BodyInit;

      if (rawRefs.length > 0) {
        requestUrl = baseUrl + '/images/edits';
        const form = new FormData();
        form.append('model', modelId);
        form.append('prompt', prompt);
        form.append('n', '1');
        if (size !== null) form.append('size', size);
        for (let i = 0; i < Math.min(8, rawRefs.length); i += 1) {
          const refBytes = await resolveReference(rawRefs[i] as string, projectId, i);
          if (refBytes === null) {
            return { kind: 'rejected', code: 'REFERENCE_UNRESOLVABLE', message: 'a frozen reference image could not be read from private storage' };
          }
          form.append('image', new Blob([new Uint8Array(refBytes.bytes)], { type: refBytes.mimeType }), refBytes.filename);
        }
        requestBody = form;
      } else {
        const jsonBody: Record<string, unknown> = { model: modelId, prompt, n: 1 };
        if (size !== null) jsonBody.size = size;
        headers['content-type'] = 'application/json';
        requestBody = JSON.stringify(jsonBody);
      }

      let response: Response;
      try {
        response = await doFetch(requestUrl, {
          method: 'POST',
          headers,
          body: requestBody,
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'manual',
        });
      } catch (error) {
        // Ambiguous: the provider may already have accepted and billed this request. Never blind-retry.
        return { kind: 'unknown', code: 'SUBMIT_UNKNOWN', message: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
      }

      if (response.status === 429) {
        const bodyJson = await readJsonSafe(response);
        const e = extractError(bodyJson, 429);
        const retryAfter = Number(response.headers.get('retry-after') ?? '0');
        return { kind: 'retryable', code: 'RATE_LIMITED', message: e.message, ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: Math.round(retryAfter * 1000) } : {}) };
      }
      if (response.status === 408 || response.status === 504) {
        await response.arrayBuffer().catch(() => undefined);
        return { kind: 'unknown', code: 'UPSTREAM_TIMEOUT_' + String(response.status), message: 'gateway timeout: upstream acceptance unknown' };
      }
      if (response.status >= 500) {
        await response.arrayBuffer().catch(() => undefined);
        return { kind: 'unknown', code: 'UPSTREAM_5XX_' + String(response.status), message: 'upstream server error after submit: acceptance unknown' };
      }
      if (response.status < 200 || response.status >= 300) {
        const bodyJson = await readJsonSafe(response);
        const e = extractError(bodyJson, response.status);
        return { kind: 'rejected', code: e.code, message: e.message };
      }

      const parsed = await readJsonSafe(response);
      const data = Array.isArray(parsed.data) ? parsed.data : [];
      const first = data[0] as Record<string, unknown> | undefined;
      if (first === undefined || typeof first !== 'object') {
        // 200 without image payload after a real POST is ambiguous, not a clean rejection.
        return { kind: 'unknown', code: 'IMAGE_PAYLOAD_MISSING', message: 'upstream returned 200 without data[0] image payload' };
      }
      const url = typeof first.url === 'string' && /^https?:\/\//i.test(first.url) ? first.url : null;
      const b64 = typeof first.b64_json === 'string' && first.b64_json.length > 0 ? first.b64_json : null;
      if (url === null && b64 === null) {
        return { kind: 'unknown', code: 'IMAGE_URL_MISSING', message: 'upstream returned data[0] without url or b64_json' };
      }
      const usage = parsed.usage !== null && typeof parsed.usage === 'object' && !Array.isArray(parsed.usage)
        ? { ...(parsed.usage as Record<string, unknown>), image_count: data.length }
        : { image_count: data.length };
      const remoteId = SYNC_PREFIX + job.id;
      results.set(remoteId, {
        url,
        b64,
        mimeType: typeof first.mime_type === 'string' ? first.mime_type : 'image/png',
        usage,
        ...(typeof first.revised_prompt === 'string' ? { revisedPrompt: first.revised_prompt } : {}),
      });
      return { kind: 'accepted', remoteId };
    },

    async poll(remoteId: string): Promise<PollOutcome> {
      const cached = results.get(remoteId);
      if (!cached) {
        // After a process restart the in-memory receipt is gone; do NOT re-submit. Surface a
        // non-terminal failed outcome only via reconciliation; keep polling finite via timeout.
        return { kind: 'running' };
      }
      return {
        kind: 'done',
        downloadUrl: cached.url ?? 'data:image/png;base64,' + String(cached.b64),
        ...(cached.usage !== undefined ? { usage: cached.usage } : {}),
      };
    },

    async collect(input, context): Promise<CollectOutcome> {
      const cached = results.get(input.remoteId);
      if (!cached) {
        return { kind: 'retryable', code: 'RESULT_RECEIPT_LOST', message: 'synchronous image receipt not in worker memory (possible restart between submit and collect)' };
      }
      let buffer: Uint8Array;
      if (cached.b64 !== null) {
        buffer = new Uint8Array(Buffer.from(cached.b64, 'base64'));
      } else {
        try {
          const response = await doFetch(cached.url as string, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
          if (!response.ok) {
            return { kind: 'retryable', code: 'DOWNLOAD_HTTP_' + String(response.status), message: 'temporary image URL could not be downloaded' };
          }
          buffer = new Uint8Array(await response.arrayBuffer());
        } catch (error) {
          return { kind: 'retryable', code: 'DOWNLOAD_FAILED', message: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
        }
      }
      if (buffer.byteLength === 0 || buffer.byteLength > maxMediaBytes) {
        return { kind: 'retryable', code: 'MEDIA_SIZE_INVALID', message: 'collected image bytes outside allowed size bounds' };
      }
      const checksum = createHash('sha256').update(buffer).digest('hex');
      const stored = await store({ jobId: input.jobId, remoteId: input.remoteId, bytes: buffer, checksum });
      void context;
      results.delete(input.remoteId);
      return { kind: 'collected', artifact: { ref: stored.ref, checksum } };
    },
  };
}
