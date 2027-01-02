import { ApiError, apiErrorFromResponse } from './errors';
import type { HealthLive } from './appUpdate';
import type {
  CreateReviewAnnotationResult, DecideReviewResult, Episode, MeEnvelope, MediaObjectItem, NotificationList, PairingClaimResult,
  Project, ProShotList, ProjectReviewState, Shot, SkillQuoteBatchResult, SkillQuoteConfirmResult, SyncOverview,
  UploadCompleteResult, UploadPartResult, UploadSession,
} from './types';

/**
 * Typed API client for the phone (P4-03). Transports are injected (global fetch in the app,
 * fakes in tests) so every call is unit-testable in Node without React Native. The bearer token
 * is supplied by a getter backed by expo-secure-store; the phone never uses cookies and never
 * sends a CSRF header (the server only requires CSRF for cookie-authenticated writes).
 */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  headers: { get(name: string): string | null };
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<FetchResponseLike>;

export interface ApiClientOptions {
  baseUrl: string;
  token: () => string | null;
  fetchImpl?: FetchLike;
  onUnauthorized?: () => void;
}

function trimBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function safeJson(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Builds a client bound to the current instance URL and token getter. */
export function createApiClient(options: ApiClientOptions) {
  const base = trimBase(options.baseUrl);
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));

  async function request<T>(path: string, init: { method?: string; body?: unknown; anonymous?: boolean; headers?: Record<string, string> } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', ...(init.headers ?? {}) };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.anonymous !== true) {
      const token = options.token();
      if (token !== null) headers.authorization = 'Bearer ' + token;
    }
    const response = await fetchImpl(base + path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      const error = apiErrorFromResponse(response.status, text);
      if (response.status === 401 && init.anonymous !== true && options.onUnauthorized !== undefined) options.onUnauthorized();
      throw error;
    }
    return safeJson(text) as T;
  }

  return {
    /** P4-05: public liveness probe carrying the server version and client update policy. */
    healthLive(): Promise<HealthLive> {
      return request<HealthLive>('/health/live', { anonymous: true });
    },

    /** Validates the instance and exchanges the one-time code for a session. No bearer is sent. */
    claimPairing(input: { code: string; deviceName?: string; platform?: 'ios' | 'android' | 'other' }): Promise<PairingClaimResult> {
      return request<PairingClaimResult>('/v1/auth/pairing/claim', { method: 'POST', body: input, anonymous: true });
    },

    me(): Promise<MeEnvelope> {
      return request<MeEnvelope>('/v1/auth/me');
    },

    async logout(): Promise<void> {
      try {
        await request<unknown>('/v1/auth/logout', { method: 'POST' });
      } catch {
        // A revoked or already-expired session still clears the local token.
      }
    },

    projects(): Promise<{ projects: Project[] }> {
      return request<{ projects: Project[] }>('/v1/projects');
    },

    reviewState(projectId: string): Promise<ProjectReviewState> {
      return request<ProjectReviewState>('/v1/projects/' + projectId + '/review');
    },

    proShots(projectId: string): Promise<ProShotList> {
      return request<ProShotList>('/v1/projects/' + projectId + '/pro-shots');
    },

    annotate(projectId: string, input: { scope: 'candidate' | 'cut'; shotId?: string; candidateId?: string; sourceFrame?: number; cutRevisionId?: string; sequenceFrame?: number; body: string; blocking?: boolean; expectedAdoptionId?: string | null; expectedCandidateVersion?: number; expectedLatestCandidateVersion?: number; clientAnnotationId?: string }): Promise<CreateReviewAnnotationResult> {
      return request<CreateReviewAnnotationResult>('/v1/projects/' + projectId + '/review/annotations', { method: 'POST', body: input });
    },

    decide(projectId: string, shotId: string, input: { candidateId: string; decision: 'approved' | 'rejected'; reason?: string; expectedAdoptionId?: string | null; expectedCandidateVersion?: number; expectedLatestCandidateVersion?: number; clientDecisionId?: string }): Promise<DecideReviewResult> {
      return request<DecideReviewResult>('/v1/projects/' + projectId + '/shots/' + shotId + '/review-decisions', { method: 'POST', body: input });
    },

    notifications(input?: { unreadOnly?: boolean; limit?: number }): Promise<NotificationList> {
      const params: string[] = [];
      if (input?.unreadOnly === true) params.push('unreadOnly=true');
      if (input?.limit !== undefined) params.push('limit=' + encodeURIComponent(String(input.limit)));
      return request<NotificationList>('/v1/notifications' + (params.length === 0 ? '' : '?' + params.join('&')));
    },

    markNotificationRead(notificationId: string): Promise<{ notification: unknown; alreadyRead: boolean }> {
      return request('/v1/notifications/' + encodeURIComponent(notificationId) + '/read', { method: 'POST' });
    },

    markAllNotificationsRead(): Promise<{ marked: number; unread: number }> {
      return request('/v1/notifications/read-all', { method: 'POST' });
    },

    /** Authenticated image bytes for one candidate preview (thumbnail preferred by the server). */
    async candidatePreview(projectId: string, candidateId: string): Promise<{ bytes: Uint8Array; contentType: string; previewKind: string | null }> {
      const headers: Record<string, string> = { accept: 'image/*' };
      const token = options.token();
      if (token !== null) headers.authorization = 'Bearer ' + token;
      const response = await fetchImpl(base + '/v1/projects/' + projectId + '/review/candidates/' + candidateId + '/preview', { method: 'GET', headers });
      if (!response.ok) {
        const text = await response.text();
        const error = apiErrorFromResponse(response.status, text);
        if (response.status === 401 && options.onUnauthorized !== undefined) options.onUnauthorized();
        throw error;
      }
      const buffer = await response.arrayBuffer();
      return {
        bytes: new Uint8Array(buffer),
        contentType: response.headers.get('content-type') ?? 'image/png',
        previewKind: response.headers.get('x-preview-kind'),
      };
    },

    /** Media objects of one project (kind/image/video/audio/document metadata). */
    mediaObjects(projectId: string): Promise<{ mediaObjects: MediaObjectItem[] }> {
      return request<{ mediaObjects: MediaObjectItem[] }>('/v1/projects/' + encodeURIComponent(projectId) + '/media-objects');
    },

    /** Authenticated file bytes for one project file (media thumbnails / previews). */
    async fileContent(projectId: string, fileId: string): Promise<{ bytes: Uint8Array; contentType: string }> {
      const headers: Record<string, string> = { accept: '*/*' };
      const token = options.token();
      if (token !== null) headers.authorization = 'Bearer ' + token;
      const response = await fetchImpl(
        base + '/v1/projects/' + encodeURIComponent(projectId) + '/files/' + encodeURIComponent(fileId) + '/content',
        { method: 'GET', headers },
      );
      if (!response.ok) {
        const text = await response.text();
        const error = apiErrorFromResponse(response.status, text);
        if (response.status === 401 && options.onUnauthorized !== undefined) options.onUnauthorized();
        throw error;
      }
      const buffer = await response.arrayBuffer();
      return {
        bytes: new Uint8Array(buffer),
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      };
    },

    /** Content shots of one project. */
    shots(projectId: string): Promise<{ shots: Shot[] }> {
      return request<{ shots: Shot[] }>('/v1/projects/' + encodeURIComponent(projectId) + '/shots');
    },

    /** Episodes of one project. */
    episodes(projectId: string): Promise<{ episodes: Episode[] }> {
      return request<{ episodes: Episode[] }>('/v1/projects/' + encodeURIComponent(projectId) + '/episodes');
    },

    /** Adopts one ready candidate as the shot's current version (appends an adoption pointer). */
    adoptCandidate(projectId: string, shotId: string, input: { candidateId: string; note?: string; expectedAdoptionId?: string | null }): Promise<unknown> {
      return request<unknown>(
        '/v1/projects/' + encodeURIComponent(projectId) + '/shots/' + encodeURIComponent(shotId) + '/adoption',
        { method: 'POST', body: input },
      );
    },

    /** P4-06: the cross-client sync overview shared with the PC workspace. */
    syncOverview(projectId: string): Promise<SyncOverview> {
      return request<SyncOverview>('/v1/projects/' + encodeURIComponent(projectId) + '/sync-overview');
    },

    /** P4-06: inline preview of a produced character sheet / scene reference (never the original file). */
    async settingArtifactPreview(projectId: string, artifactId: string): Promise<{ bytes: Uint8Array; contentType: string; previewKind: string | null }> {
      const headers: Record<string, string> = { accept: 'image/*' };
      const token = options.token();
      if (token !== null) headers.authorization = 'Bearer ' + token;
      const response = await fetchImpl(base + '/v1/projects/' + encodeURIComponent(projectId) + '/setting-artifacts/' + encodeURIComponent(artifactId) + '/preview', { method: 'GET', headers });
      if (!response.ok) {
        const text = await response.text();
        const error = apiErrorFromResponse(response.status, text);
        if (response.status === 401 && options.onUnauthorized !== undefined) options.onUnauthorized();
        throw error;
      }
      const buffer = await response.arrayBuffer();
      return {
        bytes: new Uint8Array(buffer),
        contentType: response.headers.get('content-type') ?? 'image/png',
        previewKind: response.headers.get('x-preview-kind'),
      };
    },

    /** Confirms one frozen skill quote into a budget reservation; the key replays the same confirmation. */
    confirmSkillQuote(projectId: string, quoteId: string, idempotencyKey: string): Promise<SkillQuoteConfirmResult> {
      return request<SkillQuoteConfirmResult>(
        '/v1/projects/' + encodeURIComponent(projectId) + '/skill-quotes/' + encodeURIComponent(quoteId) + '/confirm',
        { method: 'POST', body: {}, headers: { 'Idempotency-Key': idempotencyKey } },
      );
    },

    /** Turns a confirmed quote into a batch; the server is idempotent per quote. */
    dispatchQuoteBatch(projectId: string, quoteId: string): Promise<SkillQuoteBatchResult> {
      return request<SkillQuoteBatchResult>(
        '/v1/projects/' + encodeURIComponent(projectId) + '/skill-quotes/' + encodeURIComponent(quoteId) + '/batch',
        { method: 'POST', body: {} },
      );
    },

    uploads(projectId: string): Promise<{ uploads: UploadSession[] }> {
      return request<{ uploads: UploadSession[] }>('/v1/projects/' + projectId + '/uploads');
    },

    createUploadSession(projectId: string, input: { name: string; contentType: string; byteSize: number; chunkSize?: number; checksum?: string; mediaKind?: 'original' | 'proxy' }): Promise<UploadSession> {
      return request<UploadSession>('/v1/projects/' + projectId + '/uploads', { method: 'POST', body: input });
    },

    uploadSession(projectId: string, uploadId: string): Promise<{ upload: UploadSession; media?: unknown }> {
      return request<{ upload: UploadSession; media?: unknown }>('/v1/projects/' + projectId + '/uploads/' + uploadId);
    },

    putUploadPart(projectId: string, uploadId: string, partNo: number, input: { contentBase64: string; checksum?: string }): Promise<UploadPartResult> {
      return request<UploadPartResult>('/v1/projects/' + projectId + '/uploads/' + uploadId + '/parts/' + String(partNo), { method: 'PUT', body: input });
    },

    completeUpload(projectId: string, uploadId: string): Promise<UploadCompleteResult> {
      return request<UploadCompleteResult>('/v1/projects/' + projectId + '/uploads/' + uploadId + '/complete', { method: 'POST' });
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
export { ApiError };
