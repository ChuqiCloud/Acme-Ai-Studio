import type { FetchLike } from './api';
import { ApiError } from './errors';

/**
 * Remote control operations executed against the PC's embedded server through the P2P tunnel
 * (or LAN/direct HTTP). Reuses the exact server routes the PC web studio uses, so capabilities,
 * verified parameters, egress policy and budgets all stay enforced by the PC.
 */

export interface VerifiedImageRouteInfo {
  routeId: string;
  operation: string;
  channelId: string;
  channelName: string;
  modelId: string;
  modelVersion: string;
  region: string;
  parameters: { usable: boolean; sizes: string[]; aspects: string[]; supported: string[] };
}

export interface AllowedRouteInfo {
  routeId: string;
  channelId: string;
  channelName: string;
  protocol: string;
  region: string;
  channelStatus?: string;
}

export interface JobInfo {
  id: string;
  projectId: string;
  channelId: string | null;
  kind: string;
  state: string;
  remoteId: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt?: string;
  resultRef?: string | null;
  mediaObjectId?: string | null;
  payload?: Record<string, unknown>;
}

export interface MediaObjectInfo {
  id: string;
  name?: string;
  kind: string;
  fileId?: string;
  contentType?: string;
}

export interface CreateRemoteImageInput {
  projectId: string;
  prompt: string;
  operation: 'image.generate' | 'image.reference';
  route: { channelId: string; modelId: string; modelVersion: string; region: string };
  size?: string;
  candidates?: number;
  references?: string[];
  shotId?: string;
}

export interface CreateRemoteVideoInput {
  projectId: string;
  prompt: string;
  model: string;
  channelId: string;
  durationSeconds?: number;
  aspect?: string;
  firstFrameRef?: string;
}

function makeRequest(baseUrl: string, token: () => string | null, fetchImpl: FetchLike) {
  const base = baseUrl.trim().replace(/\/+$/, '');
  return async function call<T>(path: string, init: { method?: string; body?: unknown; anonymous?: boolean } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const t = token();
    if (t && !init.anonymous) headers.authorization = 'Bearer ' + t;
    const res = await fetchImpl(base + path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string; code?: string } };
        if (parsed.error?.message) msg = parsed.error.message;
      } catch { /* keep status */ }
      throw new ApiError(res.status, 'REMOTE_ERROR', msg, '', null);
    }
    return (text.length > 0 ? JSON.parse(text) : {}) as T;
  };
}

export function createRemoteOps(opts: { baseUrl: string; token: () => string | null; fetchImpl?: FetchLike }) {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const call = makeRequest(opts.baseUrl, opts.token, fetchImpl);

  return {
    async createProject(name: string, template?: string): Promise<{ project: { id: string; name: string } }> {
      const res = await call<{ project?: { id: string; name: string } } | { id: string; name: string }>('/v1/projects', {
        method: 'POST',
        body: { name, ...(template ? { template } : {}) },
      });
      if ('project' in res && res.project) return { project: res.project };
      const p = res as { id: string; name: string };
      return { project: { id: p.id, name: p.name } };
    },

    imageCapabilities(projectId: string): Promise<{ routes: VerifiedImageRouteInfo[] }> {
      return call('/v1/projects/' + encodeURIComponent(projectId) + '/image-capabilities');
    },

    projectRoutes(projectId: string): Promise<{ routes: AllowedRouteInfo[] }> {
      return call('/v1/projects/' + encodeURIComponent(projectId) + '/routes');
    },

    shots(projectId: string): Promise<{ shots: Array<{ id: string; shotNo: number; title: string }> }> {
      return call('/v1/projects/' + encodeURIComponent(projectId) + '/shots');
    },

    createImageGeneration(input: CreateRemoteImageInput): Promise<Record<string, unknown>> {
      return call('/v1/projects/' + encodeURIComponent(input.projectId) + '/image-generations', {
        method: 'POST',
        body: {
          operation: input.operation,
          prompt: input.prompt,
          route: input.route,
          candidates: input.candidates ?? 1,
          ...(input.size ? { params: { size: input.size } } : {}),
          ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
          ...(input.shotId ? { shotId: input.shotId } : {}),
        },
      });
    },

    listImageGenerations(projectId: string): Promise<{ generations: Array<Record<string, unknown>> }> {
      return call('/v1/projects/' + encodeURIComponent(projectId) + '/image-generations');
    },

    /**
     * Remote video generation on the PC: enqueues a video.generate job bound to the chosen channel
     * with a fresh per-submission idempotency key. The PC's embedded Worker executes and collects
     * the MP4 into the project even if the phone disconnects.
     */
    createVideoJob(input: CreateRemoteVideoInput, idempotencyKey: string): Promise<{ job: JobInfo }> {
      const payload: Record<string, unknown> = {
        model: input.model,
        prompt: input.prompt,
        operation: 'video.generate',
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.aspect ? { aspect: input.aspect } : {}),
        ...(input.firstFrameRef ? { firstFrameRef: input.firstFrameRef } : {}),
      };
      return call('/v1/projects/' + encodeURIComponent(input.projectId) + '/jobs', {
        method: 'POST',
        body: {
          kind: 'video.generate',
          idempotencyKey,
          payload,
          channelId: input.channelId,
        },
      });
    },

    listJobs(projectId: string, limit = 30): Promise<{ jobs: JobInfo[] }> {
      return call('/v1/projects/' + encodeURIComponent(projectId) + '/jobs?limit=' + limit);
    },

    getJob(jobId: string): Promise<JobInfo> {
      return call('/v1/jobs/' + encodeURIComponent(jobId));
    },

    listMedia(projectId: string): Promise<{ mediaObjects: MediaObjectInfo[] }> {
      return call('/v1/projects/' + encodeURIComponent(projectId) + '/media-objects');
    },

    /** Downloads a file's content through the tunnel (supports multi-MB videos via chunking). */
    async fetchFileBytes(projectId: string, fileId: string): Promise<{ bytes: Uint8Array; contentType: string }> {
      const headers: Record<string, string> = {};
      const t = opts.token();
      if (t) headers.authorization = 'Bearer ' + t;
      const res = await fetchImpl(opts.baseUrl.replace(/\/+$/, '') + '/v1/projects/' + encodeURIComponent(projectId) + '/files/' + encodeURIComponent(fileId) + '/content', {
        method: 'GET', headers,
      });
      if (!res.ok) throw new Error('下载作品失败 HTTP ' + res.status);
      const buf = new Uint8Array(await res.arrayBuffer());
      return { bytes: buf, contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
    },
  };
}

export type RemoteOps = ReturnType<typeof createRemoteOps>;
