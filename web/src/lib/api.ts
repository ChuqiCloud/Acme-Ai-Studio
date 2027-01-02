import type {
  ModelProfileInfo,
  Asset, AssetGovernanceSummary, AssetGovernanceView, AssetKind, AssetLicenseChange, AssetLicenseScope, AssetLicenseStatus, AssetFinalization, AssetRevision,
  AuthSession, BatchConfirmation, BatchProgress, BudgetExceededDetails, BudgetSummary, CompiledPlan,
  Capability, CapabilityStatus, Channel, ContractDefinitions, ContractMatrix, ContractRun,
  AdoptCandidateRequest, AdoptCandidateResult, RetryTurnResult, VideoModelRouteOption, VideoTakeRecord, AssignReviewerRequest, AssignReviewerResult, Conversation, ConversationEvent, CreateImageGenerationRequest, CreateReviewAnnotationRequest, CreateReviewAnnotationResult, DecideReviewRequest, DecideReviewResult, Episode, EventPage, FreshnessReport, FrozenQuote, ImageCapabilityList, ImageGeneration, MarkAllNotificationsReadResult, MarkNotificationReadResult, MeEnvelope, Message, NotificationList, ProjectMemberRecord, ProjectReviewState, ProShotList, ShotAdoptionState,
  CreateCutRevisionRequest, CreateRenderRequest, CutRevision, CutState, DraftAttempt, DraftValidationResult, MediaManifest, Plan, PlanningEnvelope, Project, ProjectEventPage, Render, RenderList, RunContractRequest, RunContractResult, ScriptRevision, Shot, ShotRevision, SkillListResponse, SkillPreset, ShotOverrideInput, Turn,
  ArtifactVersionList, AssetLockList, AssetLockRecord, ContinuitySettingCard, ImpactPreview, RepairPlan, RepairPlanList,
  UploadCompleteResult, UploadPartResult, UploadSession,
  PairingCreateResult, PairingDetailResult, PairingListResult, SyncOverview, OperationsOverview, MediaObjectItem, RateItemInput, RateVersionView,
  AgentModelCandidate, AgentActionRequest, StudioToolDoc, SkillDocItem,
  BookMeta, BookChapterMeta, BookSearchResponse, BookCharacterMiningResponse,
  VoiceProfileInfo, VoiceAnalysisResult,
  ContinuityRun, ContinuityRunList, ContinuityFindingList, FindingActionInput, FindingActionResult, PreExportCheckReport,
  ReviewCollabState, AnnotationResolutionRecord, AnnotationReply, RepairRequestRecord, VideoReviewPayload, CutVersionCompare,
  ResolvedModelMetadata,
} from './types';
import type { HealthLive } from './appVersion';

/**
 * Typed API client for the studio web app.
 *
 * The server answers every failure with the shared envelope
 * `{ error: { code, message, requestId, details? } }`, and the useful diagnosis is often in
 * `details.code` (BUDGET_EXCEEDED, AGENT_DISABLED, COSTS_CHANGED...). Carrying both in ApiError
 * lets the quote card react to the specific reason instead of a generic failure toast.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detailCode: string | null;
  readonly requestId: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, requestId: string, details: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    this.detailCode = typeof details === 'object' && details !== null && typeof (details as { code?: unknown }).code === 'string'
      ? (details as { code: string }).code
      : null;
  }

  /** True when the failure is the over-budget refusal that offers narrowing instead of an error. */
  get budgetExceeded(): BudgetExceededDetails | null {
    if (this.code !== 'BUDGET_EXCEEDED') return null;
    const d = this.details;
    if (typeof d !== 'object' || d === null) return null;
    return d as BudgetExceededDetails;
  }
}

const TOKEN_KEY = 'acme.studio.token';

export function readStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storeToken(token: string | null): void {
  try {
    if (token === null) window.localStorage.removeItem(TOKEN_KEY);
    else window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Private-mode storage failures must not break the session held in memory.
  }
}

let token: string | null = readStoredToken();

export function setToken(next: string | null): void {
  token = next;
  storeToken(next);
}

export function currentToken(): string | null {
  return token;
}

/**
 * P4-05: any authenticated request that comes back 401 (revoked session, disabled user, expired
 * token) notifies this handler with the token that was actually sent, so the shell can clear the
 * session exactly once and ignore stale responses from a previous session.
 */
export type UnauthorizedHandler = (tokenUsed: string) => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

function notifyUnauthorized(status: number, tokenUsed: string | null): void {
  if (status === 401 && tokenUsed !== null && unauthorizedHandler !== null) unauthorizedHandler(tokenUsed);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * P4-02 desktop shell: the Tauri WebView loads the bundle from its own origin and talks to the
 * private instance API cross-origin. The configured instance URL is stored by the desktop bridge
 * and read here for every request; in a normal browser this stays '' (same origin).
 */
let apiBaseUrl = '';

export function setApiBaseUrl(base: string): void {
  const trimmed = base.trim().replace(/\/+$/, '');
  apiBaseUrl = trimmed;
}

export function getApiBaseUrl(): string {
  return apiBaseUrl;
}

export function resolveApiUrl(path: string): string {
  return path.startsWith('http://') || path.startsWith('https://') || apiBaseUrl.length === 0 ? path : apiBaseUrl + path;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const tokenUsed = token;
  const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (tokenUsed !== null) headers.authorization = 'Bearer ' + tokenUsed;
  const response = await fetch(resolveApiUrl(path), {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const text = await response.text();
  const parsed: unknown = text.length === 0 ? null : safeJson(text);
  if (!response.ok) {
    notifyUnauthorized(response.status, tokenUsed);
    const envelope = parsed as { error?: { code?: string; message?: string; requestId?: string; details?: unknown } } | null;
    const error = envelope?.error;
    throw new ApiError(
      response.status,
      typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR',
      typeof error?.message === 'string' ? error.message : '请求失败（' + response.status + '）',
      typeof error?.requestId === 'string' ? error.requestId : '',
      error?.details,
    );
  }
  return parsed as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function query(params: Record<string, string | number | undefined>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== '');
  if (entries.length === 0) return '';
  return '?' + entries.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&');
}

/** The studio's only login screen action: password login. Bootstrap is a separate first-run step. */
export interface ChatAttachmentPayload {
  fileId: string;
  name: string;
  contentType: string;
  byteSize: number;
  kind: 'image' | 'file';
}

export interface GenerationCandidateStatus {
  candidateId?: string;
  status: string;
  jobState?: string;
  fileId?: string | null;
  mediaObjectId?: string | null;
  jobId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attemptNo?: number | null;
}

export interface GenerationStatusView {
  kind: string;
  status: string;
  isTerminal?: boolean;
  canCancel?: boolean;
  generationId?: string;
  jobId?: string;
  jobState?: string;
  modelId?: string;
  channelId?: string | null;
  channelName?: string | null;
  protocol?: string | null;
  candidateCount?: number;
  readyCount?: number;
  failedCount?: number;
  attemptNo?: number | null;
  elapsedSeconds?: number;
  errorCode?: string | null;
  errorMessage?: string | null;
  detail?: string;
  hint?: string;
  candidates?: GenerationCandidateStatus[];
  readyFiles?: Array<{ fileId: string | null; mediaObjectId: string | null }>;
}

export const api = {
  async login(username: string, password: string): Promise<AuthSession> {
    const session = await request<AuthSession>('/v1/auth/login', { method: 'POST', body: { username, password } });
    setToken(session.token);
    return session;
  },

  async bootstrap(username: string, password: string, displayName: string): Promise<AuthSession> {
    const session = await request<AuthSession>('/v1/auth/bootstrap', { method: 'POST', body: { username, password, displayName } });
    setToken(session.token);
    return session;
  },

  async me(): Promise<MeEnvelope> {
    return request<MeEnvelope>('/v1/auth/me');
  },

  /** P4-05: public liveness probe carrying the server version and client update policy. */
  async healthLive(): Promise<HealthLive> {
    return request<HealthLive>('/health/live');
  },

  async logout(): Promise<void> {
    try {
      await request<unknown>('/v1/auth/logout', { method: 'POST' });
    } finally {
      setToken(null);
    }
  },

  /** P4-03 phone pairing: issue a one-time code shown once as a QR payload and six typed characters. */
  async createPairingCode(): Promise<PairingCreateResult> {
    return request<PairingCreateResult>('/v1/auth/pairing-codes', { method: 'POST', body: {} });
  },

  /** Pairing rows of the signed-in user (status and device name only; never the code). */
  async pairingCodes(): Promise<PairingListResult> {
    return request<PairingListResult>('/v1/auth/pairing-codes');
  },

  async pairingCode(pairingId: string): Promise<PairingDetailResult> {
    return request<PairingDetailResult>('/v1/auth/pairing-codes/' + pairingId);
  },

  async projects(): Promise<{ projects: Project[] }> {
    return request<{ projects: Project[] }>('/v1/projects');
  },

  async projectEvents(projectId: string, after?: string, limit = 50): Promise<ProjectEventPage> {
    return request<ProjectEventPage>('/v1/projects/' + projectId + '/events' + query({ after, limit }));
  },

  async episodes(projectId: string): Promise<{ episodes: Episode[] }> {
    return request<{ episodes: Episode[] }>('/v1/projects/' + projectId + '/episodes');
  },

  async createEpisode(projectId: string, input: { title: string; episodeNo?: number }): Promise<Episode> {
    return request<Episode>('/v1/projects/' + projectId + '/episodes', { method: 'POST', body: input });
  },

async updateShot(projectId: string, shotId: string, input: { expectedLockVersion: number; sourceSpans?: Array<{ revisionId: string; paragraphId: string; startOffset: number; endOffset: number }>; bindings?: Array<{ assetRevisionId: string; role?: string; sortOrder?: number }>; title?: string; description?: string; changeSummary?: string }): Promise<Shot> {
    return request<Shot>('/v1/projects/' + projectId + '/shots/' + shotId, { method: 'PATCH', body: input });
  },

  async shotRevisions(projectId: string, shotId: string): Promise<{ revisions: ShotRevision[] }> {
    return request<{ revisions: ShotRevision[] }>('/v1/projects/' + projectId + '/shots/' + shotId + '/revisions');
  },

  async paragraphUsages(projectId: string, revisionId: string, paragraphId: string): Promise<{ revisionId: string; paragraphId: string; text: string; shots: Array<{ shotId: string; shotNo: number; title: string; startOffset: number; endOffset: number }> }> {
    return request('/v1/projects/' + projectId + '/script-revisions/' + revisionId + '/paragraphs/' + paragraphId + '/usages');
  },

  async validateDraft(conversationId: string, input: { kind: string; draft?: unknown; raw?: string }): Promise<DraftValidationResult> {
    return request<DraftValidationResult>('/v1/conversations/' + conversationId + '/draft-validation', { method: 'POST', body: input });
  },

  async draftAttempts(conversationId: string, limit = 20): Promise<{ attempts: DraftAttempt[] }> {
    return request<{ attempts: DraftAttempt[] }>('/v1/conversations/' + conversationId + '/draft-attempts' + query({ limit }));
  },

  async scriptRevisions(projectId: string, episodeId?: string): Promise<{ revisions: ScriptRevision[] }> {
    return request<{ revisions: ScriptRevision[] }>('/v1/projects/' + projectId + '/script-revisions' + query({ episodeId }));
  },

  async createScriptRevision(projectId: string, input: { episodeId: string; paragraphs: Array<{ paragraphId?: string; text: string }>; parentRevisionId?: string; title?: string; summary?: string }): Promise<ScriptRevision> {
    return request<ScriptRevision>('/v1/projects/' + projectId + '/script-revisions', { method: 'POST', body: input });
  },

  /**
   * Uploads one project file. The server accepts JSON with base64 content (max 4 MB), so the
   * wizard reads the selected file in the browser and sends it here; no multipart is involved.
   */
  async uploadFile(projectId: string, input: { name: string; contentType: string; contentBase64: string; mediaKind?: 'original' | 'proxy' }): Promise<{ id: string; name: string; byteSize: number }> {
    return request('/v1/projects/' + projectId + '/files', { method: 'POST', body: input });
  },

  async projectFiles(projectId: string): Promise<{ files: Array<{ id: string; name: string }> }> {
    return request<{ files: Array<{ id: string; name: string }> }>('/v1/projects/' + projectId + '/files');
  },

  /** P4-02 resumable uploads: start, inspect resume state, send one part, complete, abort. */
  async createUploadSession(projectId: string, input: { name: string; contentType: string; byteSize: number; chunkSize?: number; checksum?: string; mediaKind?: 'original' | 'proxy' }): Promise<UploadSession> {
    return request<UploadSession>('/v1/projects/' + projectId + '/uploads', { method: 'POST', body: input });
  },

  async uploads(projectId: string): Promise<{ uploads: UploadSession[] }> {
    return request<{ uploads: UploadSession[] }>('/v1/projects/' + projectId + '/uploads');
  },

  /** Resume endpoint: the server returns the session with its uploaded and missing parts. */
  async uploadSession(projectId: string, uploadId: string): Promise<{ upload: UploadSession; media: unknown }> {
    return request<{ upload: UploadSession; media: unknown }>('/v1/projects/' + projectId + '/uploads/' + uploadId);
  },

  async putUploadPart(projectId: string, uploadId: string, partNo: number, input: { contentBase64: string; checksum?: string }): Promise<UploadPartResult> {
    return request<UploadPartResult>('/v1/projects/' + projectId + '/uploads/' + uploadId + '/parts/' + String(partNo), { method: 'PUT', body: input });
  },

  async completeUpload(projectId: string, uploadId: string): Promise<UploadCompleteResult> {
    return request<UploadCompleteResult>('/v1/projects/' + projectId + '/uploads/' + uploadId + '/complete', { method: 'POST' });
  },

  async abortUpload(projectId: string, uploadId: string): Promise<unknown> {
    return request('/v1/projects/' + projectId + '/uploads/' + uploadId + '/abort', { method: 'POST' });
  },

  async createProject(input: { name: string; template?: string; aspect?: string; budgetLimit?: number; workspaceRoot?: string }): Promise<Project> {
    return request<Project>('/v1/projects', { method: 'POST', body: input });
  },

  async getCreativeBrief(projectId: string): Promise<import('./types').CreativeBriefResponse> {
    return request('/v1/projects/' + projectId + '/creative-brief');
  },

  async updateCreativeBrief(projectId: string, patch: Record<string, unknown>): Promise<{ brief: import('./types').CreativeBrief; completeness: import('./types').BriefCompleteness }> {
    return request('/v1/projects/' + projectId + '/creative-brief', { method: 'PUT', body: patch });
  },

  async listQuestionCards(conversationId: string): Promise<{ questions: import('./types').QuestionCardData[] }> {
    return request('/v1/conversations/' + conversationId + '/questions');
  },

  async answerQuestionCard(conversationId: string, questionId: string, input: { action?: 'skip'; answers?: Record<string, string[]>; customInputs?: Record<string, string> }): Promise<{ card: import('./types').QuestionCardData; turnStarted: boolean; turnId?: string; turn?: import('./types').Turn; alreadyAnswered?: boolean }> {
    return request('/v1/conversations/' + conversationId + '/questions/' + questionId + '/answer', { method: 'POST', body: input });
  },

  async updateProjectWorkspace(projectId: string, workspaceRoot: string | null): Promise<{ id: string; workspaceRoot: string | null }> {
    return request('/v1/projects/' + projectId + '/workspace', { method: 'PUT', body: { workspaceRoot } });
  },

  async conversations(projectId: string): Promise<{ conversations: Conversation[] }> {
    return request<{ conversations: Conversation[] }>('/v1/projects/' + projectId + '/conversations');
  },

  async createConversation(projectId: string, input: { title?: string; episodeId?: string; shotScopeMode?: 'project' | 'shots'; shotScopeIds?: string[] }): Promise<Conversation> {
    return request<Conversation>('/v1/projects/' + projectId + '/conversations', { method: 'POST', body: input });
  },

  async conversation(conversationId: string): Promise<Conversation> {
    return request<Conversation>('/v1/conversations/' + conversationId);
  },

  async agentModelOptions(): Promise<{ candidates: AgentModelCandidate[] }> {
    return request('/v1/admin/agent/model-options');
  },

  async selectAgentModel(input: { channelId: string; modelId: string; modelVersion?: string; region?: string; autoApprovePaid?: boolean; tokenUnitAmountMinor?: number }): Promise<{ config: { modelId: string | null; autoApprovePaid?: boolean }; modelId: string; channelId: string }> {
    return request('/v1/admin/agent/planning-config/select-model', { method: 'POST', body: input });
  },

  async updateAgentAutoApprove(autoApprovePaid: boolean): Promise<{ config: { autoApprovePaid?: boolean } }> {
    return request('/v1/admin/agent/planning-config', { method: 'PUT', body: { autoApprovePaid } });
  },

  async conversationActions(conversationId: string, actionIds?: string[]): Promise<{ actions: AgentActionRequest[] }> {
    return request('/v1/conversations/' + conversationId + '/actions' + query({ limit: 120, ...(actionIds && actionIds.length > 0 ? { actionIds: actionIds.join(',') } : {}) }));
  },

  async decideConversationAction(conversationId: string, actionId: string, decision: 'approve' | 'cancel', credential?: string): Promise<{ action: AgentActionRequest }> {
    return request('/v1/conversations/' + conversationId + '/actions/' + actionId + '/decision', {
      method: 'POST',
      body: credential ? { decision, credential } : { decision },
    });
  },

  /** Polls one background job (video generate or image candidate) for preview rendering. */
  async listProjectJobs(projectId: string, limit = 60): Promise<{ jobs: Array<{ id: string; kind: string; state: string; errorCode?: string | null; errorMessage?: string | null; updatedAt?: string }> }> {
    return request('/v1/projects/' + projectId + '/jobs?limit=' + limit);
  },

  async job(jobId: string): Promise<{ id: string; kind: string; state: string; payload?: Record<string, unknown>; errorCode?: string | null; errorMessage?: string | null }> {
    return request('/v1/jobs/' + jobId);
  },

  /** Reads one image generation and its candidate media file ids. */
  async imageGeneration(projectId: string, generationId: string): Promise<ImageGeneration> {
    return request<ImageGeneration>('/v1/projects/' + projectId + '/image-generations/' + generationId);
  },

  /** Resolves an image generation or background job to ready fileId/mediaObjectId entries. */
  async generationStatus(projectId: string, input: { generationId?: string; jobId?: string }): Promise<GenerationStatusView> {
    return request('/v1/projects/' + projectId + '/generation-status' + query(input));
  },

  async cancelGeneration(projectId: string, input: { generationId?: string; jobId?: string; actionId?: string; reason?: string }): Promise<GenerationStatusView & { cancelled: boolean }> {
    return request('/v1/projects/' + projectId + '/generations/cancel', { method: 'POST', body: input });
  },

  async retryGeneration(projectId: string, input: { generationId?: string; jobId?: string; actionId?: string }): Promise<{ retried: boolean; kind: string; generationId?: string; jobId?: string; actionIds?: string[] }> {
    return request('/v1/projects/' + projectId + '/generations/retry', { method: 'POST', body: input });
  },

  async dismissGenerations(projectId: string, input: { actionIds?: string[]; generationIds?: string[]; jobIds?: string[] }): Promise<{ dismissed: boolean; counts: { action: number; image_generation: number; job: number }; cancelledJobIds: string[] }> {
    return request('/v1/projects/' + projectId + '/generations/dismiss', { method: 'POST', body: input });
  },

  async dismissedGenerations(projectId: string): Promise<{ actionIds: string[]; generationIds: string[]; jobIds: string[] }> {
    return request('/v1/projects/' + projectId + '/generations/dismissed');
  },

  async studioToolDocs(): Promise<{ tools: StudioToolDoc[]; labels: Record<string, string> }> {
    return request('/v1/agent/tool-docs');
  },

  async studioSkillDocs(packageId?: string, projectId?: string): Promise<{ skills: SkillDocItem[] }> {
    return request('/v1/agent/skill-docs' + query({ packageId, projectId, includeInstructions: 'true' }));
  },

  async planningConversationConfig(): Promise<{ config: { channelId: string | null; modelId: string | null; modelVersion: string | null; autoApprovePaid?: boolean; limits?: { contextWindow?: number; maxOutputTokens?: number; autoCompactThreshold?: number; autoCompactEnabled?: boolean; turnTimeoutMs?: number; maxContextChars?: number } } }> {
    return request('/v1/admin/agent/planning-config');
  },

  async updatePlanningConfig(input: Record<string, unknown>): Promise<{ config: { channelId: string | null; modelId: string | null; modelVersion: string | null; limits: Record<string, number | boolean> } }> {
    return request('/v1/admin/agent/planning-config', { method: 'PUT', body: input });
  },

  async lookupModelMetadata(modelId?: string, capabilityId?: string): Promise<import('./types').ModelMetadataLookupResponse> {
    return request('/v1/admin/model-metadata/lookup' + query({ ...(modelId ? { modelId } : {}), ...(capabilityId ? { capabilityId } : {}) }));
  },

  async syncModelMetadata(offlineOnly = false): Promise<{ source: string; syncedCount: number; totalCached: number; message: string }> {
    return request('/v1/admin/model-metadata/sync', { method: 'POST', body: { offlineOnly } });
  },

  async patchModelContext(capabilityId: string, input: { contextWindow?: number | null; maxOutputTokens?: number | null; autoCompactThreshold?: number | null; autoCompactEnabled?: boolean; supportsVision?: boolean; supportsReasoning?: boolean; applySmartDefaults?: boolean }): Promise<Capability & { resolvedMetadata?: { resolved: ResolvedModelMetadata } }> {
    return request('/v1/admin/capabilities/' + capabilityId + '/model-context', { method: 'PATCH', body: input });
  },

  async applyModelMetadata(capabilityId: string): Promise<Capability & { resolvedMetadata?: { resolved: ResolvedModelMetadata } }> {
    return request('/v1/admin/capabilities/' + capabilityId + '/apply-model-metadata', { method: 'POST', body: { applySmartDefaults: true } });
  },

  async conversationContext(conversationId: string): Promise<import('./types').ConversationContextState> {
    return request('/v1/conversations/' + conversationId + '/context');
  },

  async compactConversation(conversationId: string, keepRecentMessages = 8): Promise<{ compactedCount: number; beforeChars: number; afterChars: number }> {
    return request('/v1/conversations/' + conversationId + '/compact', { method: 'POST', body: { keepRecentMessages } });
  },

  async planning(conversationId: string): Promise<PlanningEnvelope> {
    return request<PlanningEnvelope>('/v1/conversations/' + conversationId + '/planning');
  },

  async shotScope(conversationId: string): Promise<{ scope: { mode: 'project' | 'shots'; shotIds: string[]; version: number } }> {
    return request<{ scope: { mode: 'project' | 'shots'; shotIds: string[]; version: number } }>('/v1/conversations/' + conversationId + '/shot-scope');
  },

  async setShotScope(conversationId: string, mode: 'project' | 'shots', shotIds: string[]): Promise<{ scope: { mode: 'project' | 'shots'; shotIds: string[]; version: number }; changed: boolean }> {
    return request('/v1/conversations/' + conversationId + '/shot-scope', {
      method: 'PUT',
      body: mode === 'shots' ? { mode, shotIds } : { mode },
    });
  },

    async messages(conversationId: string, limit = 200): Promise<{ messages: Message[] }> {
    return request<{ messages: Message[] }>('/v1/conversations/' + conversationId + '/messages' + query({ limit, window: 'latest' }));
  },

  async turns(conversationId: string): Promise<{ turns: Turn[] }> {
    return request<{ turns: Turn[] }>('/v1/conversations/' + conversationId + '/turns');
  },

  async sendMessage(conversationId: string, clientMessageId: string, text: string, attachments?: ChatAttachmentPayload[], workspaceFocus?: import('./types').WorkspaceFocusInfo | null): Promise<{ replayed: boolean; turn: Turn; conversation: Conversation }> {
    return request('/v1/conversations/' + conversationId + '/messages', { method: 'POST', body: { clientMessageId, text, ...(attachments && attachments.length > 0 ? { attachments } : {}), ...(workspaceFocus !== undefined ? { workspaceFocus } : {}) } });
  },

  async getWorkspaceFocus(conversationId: string): Promise<{ focus: import('./types').WorkspaceFocusInfo | null }> {
    return request('/v1/conversations/' + conversationId + '/workspace-focus');
  },
  async putWorkspaceFocus(conversationId: string, focus: import('./types').WorkspaceFocusInfo | null): Promise<{ focus: import('./types').WorkspaceFocusInfo | null }> {
    return request('/v1/conversations/' + conversationId + '/workspace-focus', { method: 'PUT', body: { focus } });
  },
  async listProjectMemory(projectId: string, category?: string): Promise<{ items: import('./types').ProjectMemoryItemInfo[] }> {
    return request('/v1/projects/' + projectId + '/memory' + (category ? '?category=' + encodeURIComponent(category) : ''));
  },
  async upsertProjectMemory(projectId: string, input: { category: string; key: string; content: string; status?: string; locked?: boolean }): Promise<{ item: import('./types').ProjectMemoryItemInfo; created: boolean }> {
    return request('/v1/projects/' + projectId + '/memory', { method: 'PUT', body: input });
  },
  async patchProjectMemory(projectId: string, memoryId: string, patch: { content?: string; status?: string; locked?: boolean; key?: string }): Promise<{ item: import('./types').ProjectMemoryItemInfo }> {
    return request('/v1/projects/' + projectId + '/memory/' + memoryId, { method: 'PATCH', body: patch });
  },
  async deleteProjectMemory(projectId: string, memoryId: string): Promise<{ deleted: boolean }> {
    return request('/v1/projects/' + projectId + '/memory/' + memoryId, { method: 'DELETE' });
  },

  async cancelTurn(conversationId: string, turnId: string): Promise<Turn> {
    return request<Turn>('/v1/conversations/' + conversationId + '/turns/' + turnId + '/cancel', { method: 'POST', body: {} });
  },

  async retryTurn(conversationId: string, turnId: string, input: { text?: string; clientMessageId?: string } = {}): Promise<RetryTurnResult> {
    return request<RetryTurnResult>('/v1/conversations/' + conversationId + '/turns/' + turnId + '/retry', { method: 'POST', body: input });
  },

  async editAndResendTurn(conversationId: string, turnId: string, input: { text: string; clientMessageId?: string }): Promise<RetryTurnResult> {
    return request<RetryTurnResult>('/v1/conversations/' + conversationId + '/turns/' + turnId + '/edit-resend', { method: 'POST', body: input });
  },

  async cancelJob(projectId: string, jobId: string, reason = 'user cancelled from video workspace'): Promise<{ id: string; state: string }> {
    // Use force-cancel endpoint so running / accepted / acceptance_unknown jobs stop immediately
    // (the legacy /jobs/:id/cancel only allows pre-dispatch queued jobs and returns 409 otherwise).
    const res = await request<{ id?: string; jobId?: string; jobState?: string; status?: string; state?: string } & Record<string, unknown>>('/v1/projects/' + projectId + '/generations/cancel', { method: 'POST', body: { jobId, reason } });
    return { id: String(res.jobId ?? jobId), state: String(res.jobState ?? res.state ?? res.status ?? 'cancelled') };
  },

  async videoCapabilities(projectId: string): Promise<{ routes: VideoModelRouteOption[] }> {
    return request<{ routes: VideoModelRouteOption[] }>('/v1/projects/' + projectId + '/video-capabilities');
  },

  async videoTakes(projectId: string, shotId?: string): Promise<{ takes: VideoTakeRecord[] }> {
    return request<{ takes: VideoTakeRecord[] }>('/v1/projects/' + projectId + '/video-takes' + query({ ...(shotId ? { shotId } : {}), limit: 150 }));
  },

  async submitVideoGeneration(projectId: string, input: {
    prompt: string; channelId?: string; modelId?: string; modelVersion?: string; region?: string;
    durationSeconds?: number; ratio?: string; shotId?: string; firstFrameMediaId?: string; clientRequestId?: string;
  }): Promise<{ job: { id: string; state: string }; replayed: boolean }> {
    return request<{ job: { id: string; state: string }; replayed: boolean }>('/v1/projects/' + projectId + '/video-generations', { method: 'POST', body: input });
  },

  async events(conversationId: string, afterSeq: number): Promise<EventPage> {
    return request<EventPage>('/v1/conversations/' + conversationId + '/events' + query({ afterSeq, limit: 200 }));
  },

  async plans(conversationId: string): Promise<{ plans: Plan[] }> {
    return request<{ plans: Plan[] }>('/v1/conversations/' + conversationId + '/plans');
  },

  async acceptPlan(conversationId: string, planId: string): Promise<Plan> {
    return request<Plan>('/v1/conversations/' + conversationId + '/plans/' + planId + '/accept', { method: 'POST', body: {} });
  },

  async shots(projectId: string): Promise<{ shots: Shot[] }> {
    return request<{ shots: Shot[] }>('/v1/projects/' + projectId + '/shots');
  },

  async assets(projectId: string, kind?: AssetKind): Promise<{ assets: Asset[] }> {
    return request<{ assets: Asset[] }>('/v1/projects/' + projectId + '/assets' + query({ kind }));
  },

  async assetGovernance(projectId: string): Promise<{ assets: AssetGovernanceSummary[] }> {
    return request<{ assets: AssetGovernanceSummary[] }>('/v1/projects/' + projectId + '/asset-governance');
  },

  async assetGovernanceOne(projectId: string, assetId: string): Promise<AssetGovernanceView> {
    return request<AssetGovernanceView>('/v1/projects/' + projectId + '/assets/' + assetId + '/governance');
  },

  async setAssetLicense(projectId: string, assetId: string, revisionId: string, input: { scope: AssetLicenseScope; status?: AssetLicenseStatus; reason?: string }): Promise<AssetLicenseChange> {
    return request<AssetLicenseChange>('/v1/projects/' + projectId + '/assets/' + assetId + '/revisions/' + revisionId + '/license', { method: 'POST', body: input });
  },

  async finalizeAssetRevision(projectId: string, assetId: string, revisionId: string, input: { note?: string }): Promise<AssetFinalization> {
    return request<AssetFinalization>('/v1/projects/' + projectId + '/assets/' + assetId + '/revisions/' + revisionId + '/finalize', { method: 'POST', body: input });
  },

  async createAsset(projectId: string, input: { kind: AssetKind; name: string; description?: string; revision?: { label?: string; description?: string } }): Promise<Asset> {
    return request<Asset>('/v1/projects/' + projectId + '/assets', { method: 'POST', body: input });
  },

  async createAssetRevision(projectId: string, assetId: string, input: { label: string; description?: string }): Promise<AssetRevision> {
    return request<AssetRevision>('/v1/projects/' + projectId + '/assets/' + assetId + '/revisions', { method: 'POST', body: input });
  },

  async skills(projectId: string): Promise<SkillListResponse> {
    return request<SkillListResponse>('/v1/projects/' + projectId + '/skills');
  },

  /** Saves a named preset as a new immutable revision; a stale baseVersion returns the current one with merged=true. */
  async saveSkillPreset(projectId: string, input: { name?: string; basePreset?: string; baseVersion?: number; packageIds?: string[]; overrides?: Record<string, unknown>; params?: Record<string, unknown>; scope?: Record<string, unknown> }): Promise<{ preset: SkillPreset; merged: boolean }> {
    return request<{ preset: SkillPreset; merged: boolean }>('/v1/projects/' + projectId + '/skill-presets', { method: 'POST', body: input });
  },

  async budget(projectId: string): Promise<BudgetSummary> {
    return request<BudgetSummary>('/v1/projects/' + projectId + '/budget');
  },

  async compilePlan(projectId: string, input: { packageIds: string[]; shotIds?: string[]; versions?: Record<string, string>; externalInputs?: Record<string, string>; shotOverrides?: Record<string, ShotOverrideInput> }): Promise<CompiledPlan> {
    return request<CompiledPlan>('/v1/projects/' + projectId + '/skill-plans', { method: 'POST', body: input });
  },

  /** Freezes a real quote. An over-budget selection is a 422 BUDGET_EXCEEDED, not a quote. */
  async quote(projectId: string, input: { packageIds: string[]; shotIds?: string[]; versions?: Record<string, string>; ttlMinutes?: number; externalInputs?: Record<string, string>; shotOverrides?: Record<string, ShotOverrideInput> }): Promise<FrozenQuote> {
    return request<FrozenQuote>('/v1/projects/' + projectId + '/skill-quotes', { method: 'POST', body: { ttlMinutes: 30, ...input } });
  },

  async quoteById(projectId: string, quoteId: string): Promise<FrozenQuote> {
    return request<FrozenQuote>('/v1/projects/' + projectId + '/skill-quotes/' + quoteId);
  },

  async freshness(projectId: string, quoteId: string): Promise<FreshnessReport> {
    return request<FreshnessReport>('/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/freshness');
  },

  async requote(projectId: string, quoteId: string): Promise<FrozenQuote> {
    return request<FrozenQuote>('/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/requote', { method: 'POST', body: {} });
  },

  /** The single user confirmation: one atomic reservation for the whole batch. */
  async confirm(projectId: string, quoteId: string, idempotencyKey: string): Promise<BatchConfirmation> {
    return request<BatchConfirmation>('/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/confirm', {
      method: 'POST', body: {}, headers: { 'idempotency-key': idempotencyKey },
    });
  },

  async dispatchBatch(projectId: string, quoteId: string): Promise<BatchProgress> {
    return request<BatchProgress>('/v1/projects/' + projectId + '/skill-quotes/' + quoteId + '/batch', { method: 'POST', body: {} });
  },

  async batch(projectId: string, batchId: string): Promise<BatchProgress> {
    return request<BatchProgress>('/v1/projects/' + projectId + '/batches/' + batchId);
  },

  async batches(projectId: string): Promise<{ batches: BatchProgress[] }> {
    return request<{ batches: BatchProgress[] }>('/v1/projects/' + projectId + '/batches');
  },

  async cancelBatch(projectId: string, batchId: string, excludeNodeKeys: string[]): Promise<BatchProgress> {
    return request<BatchProgress>('/v1/projects/' + projectId + '/batches/' + batchId + '/cancel', {
      method: 'POST', body: { excludeNodeKeys },
    });
  },

  async toolAudit(conversationId: string): Promise<{ audit: Array<{ id: string; toolName: string; resultCode: string; createdAt: string }> }> {
    return request('/v1/conversations/' + conversationId + '/tool-audit' + query({ limit: 50 }));
  },

  async agentMetrics(conversationId: string): Promise<{ metrics: { toolCalls: number; blockedCalls: number; turns: { started: number; completed: number; failed: number; cancelled: number } } }> {
    return request('/v1/conversations/' + conversationId + '/agent-metrics');
  },


  async operationsOverview(): Promise<OperationsOverview> {
    return request<OperationsOverview>('/v1/admin/operations/overview');
  },

  async channels(): Promise<{ channels: Channel[] }> {
    return request<{ channels: Channel[] }>('/v1/admin/channels');
  },

  async createChannel(input: { name: string; protocol: string; baseUrl: string; region: string; concurrencyLimit: number; rateLimitPerMinute: number; apiKey?: string; keyLabel?: string }): Promise<Channel> {
    return request<Channel>('/v1/admin/channels', { method: 'POST', body: input });
  },

  async patchChannel(channelId: string, input: { name?: string; baseUrl?: string; protocol?: string; region?: string; zone?: 'internal' | 'external'; status?: 'active' | 'disabled'; concurrencyLimit?: number; rateLimitPerMinute?: number; dataPolicy?: Record<string, unknown>; availableAccounts?: string[]; apiKey?: string }): Promise<Channel> {
    return request<Channel>('/v1/admin/channels/' + channelId, { method: 'PATCH', body: input });
  },

  async setChannelKey(channelId: string, input: { secret: string; label?: string }): Promise<{ key: { id: string; maskedHint: string; status: string }; channel: Channel }> {
    return request('/v1/admin/channels/' + channelId + '/keys', { method: 'POST', body: input });
  },

  async rotateChannelKey(channelId: string, input: { secret: string; label?: string; note?: string }): Promise<{ key: { id: string; maskedHint: string; status: string }; channel: Channel }> {
    return request('/v1/admin/channels/' + channelId + '/keys/rotate', { method: 'POST', body: input });
  },

  async copyChannelKey(channelId: string, sourceChannelId: string): Promise<{ key: { id: string; maskedHint: string; status: string }; channel: Channel }> {
    return request('/v1/admin/channels/' + channelId + '/keys/copy', { method: 'POST', body: { sourceChannelId } });
  },

  async discoverChannelModels(input: { channelId?: string; baseUrl?: string; apiKey?: string }): Promise<{ models: Array<{ id: string; family: 'image' | 'video' | 'text' | 'other'; label: string }>; imageCount: number; videoCount: number; endpoint: string }> {
    return request('/v1/admin/channel-models/discover', { method: 'POST', body: input });
  },

  async createRouteClassification(input: { routeId: string; channelId: string; region: string }): Promise<{ id: string; routeId: string }> {
    return request('/v1/admin/route-classifications', { method: 'POST', body: input });
  },

  async listRouteClassifications(channelId?: string): Promise<{ classifications: Array<{ id: string; routeId: string; channelId: string; region: string }> }> {
    return request('/v1/admin/route-classifications' + query({ channelId }));
  },

  async capabilities(channelId?: string, status?: CapabilityStatus): Promise<{ capabilities: Capability[] }> {
    return request<{ capabilities: Capability[] }>('/v1/admin/capabilities' + query({ channelId, status }));
  },

  async createCapability(channelId: string, input: { modelId: string; modelVersion: string; operation: string; region: string; documentationUrl: string; status?: CapabilityStatus; passedTests?: string[]; lastVerifiedAt?: string | null; limits?: Record<string, unknown>; trialProjectIds?: string[] }): Promise<Capability> {
    return request<Capability>('/v1/admin/channels/' + channelId + '/capabilities', { method: 'POST', body: input });
  },

  async patchCapability(capabilityId: string, input: { status?: CapabilityStatus; documentationUrl?: string; lastVerifiedAt?: string | null; passedTests?: string[]; limits?: Record<string, unknown>; trialProjectIds?: string[] }): Promise<Capability> {
    return request<Capability>('/v1/admin/capabilities/' + capabilityId, { method: 'PATCH', body: input });
  },

  async contractDefinitions(): Promise<ContractDefinitions> {
    return request<ContractDefinitions>('/v1/admin/contracts/definitions');
  },

  async contractMatrix(channelId?: string): Promise<ContractMatrix> {
    return request<ContractMatrix>('/v1/admin/contracts/matrix' + query({ channelId }));
  },

  async contractRuns(filter?: { channelId?: string; capabilityId?: string; operation?: string; limit?: number }): Promise<{ runs: ContractRun[] }> {
    return request<{ runs: ContractRun[] }>('/v1/admin/contracts/runs' + query({ channelId: filter?.channelId, capabilityId: filter?.capabilityId, operation: filter?.operation, limit: filter?.limit }));
  },

  async runContract(channelId: string, input: RunContractRequest): Promise<RunContractResult> {
    return request<RunContractResult>('/v1/admin/channels/' + channelId + '/contracts/run', { method: 'POST', body: input });
  },


  /** P3-07: professional mode shot table with candidates and adoption pointers. */
  async proShots(projectId: string): Promise<ProShotList> {
    return request<ProShotList>('/v1/projects/' + projectId + '/pro-shots');
  },

  async shotAdoption(projectId: string, shotId: string): Promise<ShotAdoptionState> {
    return request<ShotAdoptionState>('/v1/projects/' + projectId + '/shots/' + shotId + '/adoption');
  },

  async adoptCandidate(projectId: string, shotId: string, input: AdoptCandidateRequest): Promise<AdoptCandidateResult> {
    return request<AdoptCandidateResult>('/v1/projects/' + projectId + '/shots/' + shotId + '/adoption', { method: 'POST', body: input });
  },

  async mediaObjects(projectId: string): Promise<{ mediaObjects: MediaObjectItem[] }> {
    return request<{ mediaObjects: MediaObjectItem[] }>('/v1/projects/' + projectId + '/media-objects');
  },

  async createMediaObject(projectId: string, input: { fileId: string; kind: 'image' | 'video' | 'audio' | 'document'; mediaKind?: 'original' | 'proxy'; width?: number | null; height?: number | null }): Promise<MediaObjectItem> {
    return request<MediaObjectItem>('/v1/projects/' + projectId + '/media-objects', { method: 'POST', body: input });
  },

  async analyzeAudioTrack(projectId: string, input: {
    mediaObjectId?: string; renderId?: string; fileId?: string; sourceWorkspaceRelPath?: string; filePath?: string;
    maxAnalyzeSeconds?: number; topCandidates?: number;
  }): Promise<VoiceAnalysisResult> {
    return request('/v1/projects/' + projectId + '/audio/extract/analyze', { method: 'POST', body: input });
  },

  async extractAudioTrack(projectId: string, input: {
    mediaObjectId?: string; renderId?: string; renderOutputId?: string; fileId?: string;
    sourceWorkspaceRelPath?: string; filePath?: string;
    startMs?: number; durationMs?: number; useRecommended?: boolean;
    cleanup?: 'voice' | 'clean' | 'raw'; format?: 'wav' | 'mp3'; name?: string; fullTrack?: boolean;
  }): Promise<{
    mediaObject: MediaObjectItem;
    analysis: { hasAudio: boolean; durationMs: number; codec: string | null; sampleRate: number | null; channels: number | null; suggestedStartMs: number; suggestedDurationMs: number; peaks: number[] };
    segment: { startMs: number; durationMs: number };
    downloadName: string;
    profile?: VoiceProfileInfo | null;
    voiceLabel?: string;
  }> {
    return request('/v1/projects/' + projectId + '/audio/extract', { method: 'POST', body: input });
  },

  async bindCharacterVoice(projectId: string, assetId: string, input: {
    voiceMediaObjectId?: string | null; upstreamVoiceAssetId?: string | null; label?: string; baseRevisionId?: string;
    updateLinkedShots?: boolean; preserveOtherVoice?: boolean;
  }): Promise<{ revisionId: string; revisionNo: number; asset: Asset; updatedShots?: Array<{ shotId: string; shotNo: number; title: string }>; modelCompatibilityNote?: string }> {
    return request('/v1/projects/' + projectId + '/assets/' + assetId + '/voice', { method: 'POST', body: input });
  },

  async listBooks(projectId: string): Promise<{ books: BookMeta[] }> {
    return request('/v1/projects/' + projectId + '/books');
  },

  async importBook(projectId: string, input: {
    title?: string; author?: string; fileName?: string; format?: string;
    contentText?: string; contentBase64?: string; uploadId?: string; fileId?: string;
    sourceWorkspaceRelPath?: string; filePath?: string;
    splitMode?: 'auto' | 'heading' | 'chars'; targetChapterChars?: number; force?: boolean;
  }): Promise<{ book: BookMeta; deduplicated: boolean; totalDurationMs: number; indexDurationMs: number }> {
    return request('/v1/projects/' + projectId + '/books/import', { method: 'POST', body: input });
  },

  async deleteBook(projectId: string, bookId: string): Promise<{ deleted: boolean }> {
    return request('/v1/projects/' + projectId + '/books/' + encodeURIComponent(bookId), { method: 'DELETE' });
  },

  async listBookChapters(projectId: string, bookId: string, query: { from?: number; to?: number; offset?: number; limit?: number; titleContains?: string } = {}): Promise<{
    book: BookMeta; total: number; offset: number; limit: number;
    items: Array<BookChapterMeta & { preview?: string }>;
  }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
    const s = qs.toString();
    return request('/v1/projects/' + projectId + '/books/' + encodeURIComponent(bookId) + '/chapters' + (s ? '?' + s : ''));
  },

  async readBookChapter(projectId: string, bookId: string, chapterNo: number): Promise<{
    bookTitle: string; chapterCount: number;
    chapter: { chapterNo: number; title: string; volumeNo: number; volumeTitle: string; charCount: number; content: string };
  }> {
    return request('/v1/projects/' + projectId + '/books/' + encodeURIComponent(bookId) + '/chapters/' + chapterNo);
  },

  async searchBook(projectId: string, input: {
    bookId?: string; query?: string; mode?: 'keyword' | 'boolean' | 'regex' | 'dialogue'; operator?: 'and' | 'or';
    excludeTerms?: string[]; mustTerms?: string[]; ignorePunctuation?: boolean; speaker?: string;
    chapterFrom?: number; chapterTo?: number; sort?: 'relevance' | 'chapter';
    maxResults?: number; maxSnippetsPerChapter?: number; contextChars?: number; offset?: number;
  }): Promise<BookSearchResponse> {
    return request('/v1/projects/' + projectId + '/books/search', { method: 'POST', body: input });
  },

  async analyzeBookCharacters(projectId: string, input: { bookId?: string; chapterFrom?: number; chapterTo?: number; limit?: number } = {}): Promise<BookCharacterMiningResponse> {
    return request('/v1/projects/' + projectId + '/books/characters', { method: 'POST', body: input });
  },

  async ensureBookCharacterAssets(projectId: string, names: string[]): Promise<{ items: Array<{ name: string; assetId: string; created: boolean }> }> {
    return request('/v1/projects/' + projectId + '/books/characters/ensure-assets', { method: 'POST', body: { names } });
  },

  async audioContentBlob(projectId: string, mediaObjectId: string): Promise<Blob> {
    const tokenUsed = token;
    const response = await fetch(resolveApiUrl('/v1/projects/' + projectId + '/audio/' + mediaObjectId + '/content'), {
      headers: tokenUsed === null ? {} : { authorization: 'Bearer ' + tokenUsed },
    });
    if (!response.ok) {
      notifyUnauthorized(response.status, tokenUsed);
      throw new ApiError(response.status, 'AUDIO_FETCH_FAILED', '无法读取音频（' + response.status + '）', '', null);
    }
    return response.blob();
  },

  async modelProfileOptions(): Promise<{ options: Array<{ value: string; label: string }> }> {
    return request('/v1/admin/model-profiles/options');
  },

  async detectModelProfile(input: { modelId: string; channelId?: string; operation?: string; override?: string | Record<string, unknown> | null }): Promise<{ modelId: string; channelProtocol: string | null; profile: ModelProfileInfo }> {
    return request('/v1/admin/model-profiles/detect', { method: 'POST', body: input });
  },

  async channelModelProfiles(channelId: string): Promise<{ modelProfiles: Array<{ modelId: string; operation: string; profile: ModelProfileInfo }>; overrides: Record<string, unknown> }> {
    return request('/v1/admin/channels/' + channelId + '/model-profiles');
  },

  async setChannelModelProfile(channelId: string, modelId: string, input: { modelKind: string | null; reset?: boolean }): Promise<{ modelId: string; profile: ModelProfileInfo; override: unknown }> {
    return request('/v1/admin/channels/' + channelId + '/model-profiles/' + encodeURIComponent(modelId), { method: 'PUT', body: input });
  },

  async patchChannelProfileHint(channelId: string, protocol: string): Promise<Channel> {
    return request<Channel>('/v1/admin/channels/' + channelId, { method: 'PATCH', body: { protocol } });
  },

  async channelRates(channelId: string): Promise<{ versions: RateVersionView[] }> {
    return request<{ versions: RateVersionView[] }>('/v1/admin/channels/' + channelId + '/rates');
  },

  async publishChannelRates(channelId: string, input: { version: string; currency?: string; note?: string; items: RateItemInput[] }): Promise<{ rateVersion: RateVersionView }> {
    return request<{ rateVersion: RateVersionView }>('/v1/admin/channels/' + channelId + '/rates', { method: 'POST', body: input });
  },

  async imageCapabilities(projectId: string): Promise<ImageCapabilityList> {
    return request<ImageCapabilityList>('/v1/projects/' + projectId + '/image-capabilities');
  },

  async createImageGeneration(projectId: string, input: CreateImageGenerationRequest): Promise<ImageGeneration> {
    return request<ImageGeneration>('/v1/projects/' + projectId + '/image-generations', { method: 'POST', body: input });
  },

  /** P3-08 rough cut: latest revision plus past snapshot summaries. */
  async cutState(projectId: string): Promise<CutState> {
    return request<CutState>('/v1/projects/' + projectId + '/cut');
  },

  async cutRevision(projectId: string, revisionId: string): Promise<CutRevision> {
    return request<CutRevision>('/v1/projects/' + projectId + '/cut/revisions/' + revisionId);
  },

  async createCutRevision(projectId: string, input: CreateCutRevisionRequest): Promise<CutRevision> {
    return request<CutRevision>('/v1/projects/' + projectId + '/cut/revisions', { method: 'POST', body: input });
  },

  /** Text attachment (SRT) with the bearer token; milliseconds are computed on the server. */
  async cutSrt(projectId: string, revisionId: string): Promise<string> {
    const tokenUsed = token;
    const response = await fetch(resolveApiUrl('/v1/projects/' + projectId + '/cut/revisions/' + revisionId + '/srt'), {
      headers: tokenUsed === null ? {} : { authorization: 'Bearer ' + tokenUsed },
    });
    if (!response.ok) {
      notifyUnauthorized(response.status, tokenUsed);
      throw new ApiError(response.status, 'SRT_EXPORT_FAILED', '无法导出字幕（' + response.status + '）', '', null);
    }
    return response.text();
  },

  /** P3-09 render exports. */
  async renders(projectId: string): Promise<RenderList> {
    return request<RenderList>('/v1/projects/' + projectId + '/renders');
  },

  async render(projectId: string, renderId: string): Promise<Render> {
    return request<Render>('/v1/projects/' + projectId + '/renders/' + renderId);
  },

  async createRender(projectId: string, input: CreateRenderRequest): Promise<Render> {
    return request<Render>('/v1/projects/' + projectId + '/renders', { method: 'POST', body: input });
  },

  /** Downloads a render output with the bearer token; used for blob URLs and save-as. */
  async renderOutputBlob(projectId: string, renderId: string, outputId: string): Promise<Blob> {
    const tokenUsed = token;
    const response = await fetch(resolveApiUrl('/v1/projects/' + projectId + '/renders/' + renderId + '/outputs/' + outputId + '/content'), {
      headers: tokenUsed === null ? {} : { authorization: 'Bearer ' + tokenUsed },
    });
    if (!response.ok) {
      notifyUnauthorized(response.status, tokenUsed);
      throw new ApiError(response.status, 'RENDER_OUTPUT_FETCH_FAILED', '无法读取渲染产物（' + response.status + '）', '', null);
    }
    return response.blob();
  },

  async cutManifest(projectId: string, revisionId: string): Promise<MediaManifest> {
    return request<MediaManifest>('/v1/projects/' + projectId + '/cut/revisions/' + revisionId + '/manifest');
  },

  /** P3-10 review, decisions and notifications. */
  async reviewState(projectId: string): Promise<ProjectReviewState> {
    return request<ProjectReviewState>('/v1/projects/' + projectId + '/review');
  },

  async assignReviewer(projectId: string, shotId: string, input: AssignReviewerRequest): Promise<AssignReviewerResult> {
    return request<AssignReviewerResult>('/v1/projects/' + projectId + '/shots/' + shotId + '/review-assignments', { method: 'POST', body: input });
  },

  async createReviewAnnotation(projectId: string, input: CreateReviewAnnotationRequest): Promise<CreateReviewAnnotationResult> {
    return request<CreateReviewAnnotationResult>('/v1/projects/' + projectId + '/review/annotations', { method: 'POST', body: input });
  },

  async decideReview(projectId: string, shotId: string, input: DecideReviewRequest): Promise<DecideReviewResult> {
    return request<DecideReviewResult>('/v1/projects/' + projectId + '/shots/' + shotId + '/review-decisions', { method: 'POST', body: input });
  },

  async notifications(input?: { unreadOnly?: boolean; limit?: number }): Promise<NotificationList> {
    return request<NotificationList>('/v1/notifications' + query({ unreadOnly: input?.unreadOnly === true ? 'true' : undefined, limit: input?.limit }));
  },

  async markNotificationRead(notificationId: string): Promise<MarkNotificationReadResult> {
    return request<MarkNotificationReadResult>('/v1/notifications/' + notificationId + '/read', { method: 'POST' });
  },

  async markAllNotificationsRead(): Promise<MarkAllNotificationsReadResult> {
    return request<MarkAllNotificationsReadResult>('/v1/notifications/read-all', { method: 'POST' });
  },

  // ---------- Continuity QC (穿帮检查) ----------
  async runContinuityCheck(projectId: string, input: Record<string, unknown>): Promise<ContinuityRun> {
    return request<ContinuityRun>('/v1/projects/' + projectId + '/continuity/checks', { method: 'POST', body: input });
  },

  async continuityRuns(projectId: string, limit = 10): Promise<ContinuityRunList> {
    return request<ContinuityRunList>('/v1/projects/' + projectId + '/continuity/checks' + query({ limit }));
  },

  async continuityFindings(projectId: string, filters?: { status?: string; shotId?: string; limit?: number }): Promise<ContinuityFindingList> {
    return request<ContinuityFindingList>('/v1/projects/' + projectId + '/continuity/findings' + query({ status: filters?.status, shotId: filters?.shotId, limit: filters?.limit }));
  },

  async actOnFinding(projectId: string, findingId: string, input: FindingActionInput): Promise<FindingActionResult> {
    return request<FindingActionResult>('/v1/projects/' + projectId + '/continuity/findings/' + findingId + '/actions', { method: 'POST', body: input });
  },

  async preExportCheck(projectId: string, revisionId?: string): Promise<PreExportCheckReport> {
    return request<PreExportCheckReport>('/v1/projects/' + projectId + '/pre-export-check' + query({ revisionId }));
  },

  // ---------- Review collaboration ----------
  async reviewCollabState(projectId: string): Promise<ReviewCollabState> {
    return request<ReviewCollabState>('/v1/projects/' + projectId + '/review/collab');
  },

  async setAnnotationResolution(projectId: string, annotationId: string, input: { status: string; note?: string }): Promise<{ annotationId: string; resolution: AnnotationResolutionRecord }> {
    return request<{ annotationId: string; resolution: AnnotationResolutionRecord }>('/v1/projects/' + projectId + '/review/annotations/' + annotationId + '/resolution', { method: 'POST', body: input });
  },

  async listAnnotationReplies(projectId: string, annotationId: string): Promise<{ replies: AnnotationReply[] }> {
    return request<{ replies: AnnotationReply[] }>('/v1/projects/' + projectId + '/review/annotations/' + annotationId + '/replies');
  },

  async addAnnotationReply(projectId: string, annotationId: string, input: { body: string; clientReplyId?: string }): Promise<{ reply: AnnotationReply }> {
    return request<{ reply: AnnotationReply }>('/v1/projects/' + projectId + '/review/annotations/' + annotationId + '/replies', { method: 'POST', body: input });
  },

  async listRepairRequests(projectId: string, shotId?: string): Promise<{ repairRequests: RepairRequestRecord[] }> {
    return request<{ repairRequests: RepairRequestRecord[] }>('/v1/projects/' + projectId + '/review/repair-requests' + query({ shotId }));
  },

  async createRepairRequest(projectId: string, input: Record<string, unknown>): Promise<{ repairRequest: RepairRequestRecord }> {
    return request<{ repairRequest: RepairRequestRecord }>('/v1/projects/' + projectId + '/review/repair-requests', { method: 'POST', body: input });
  },

  async updateRepairRequest(projectId: string, repairId: string, input: Record<string, unknown>): Promise<{ repairRequest: RepairRequestRecord }> {
    return request<{ repairRequest: RepairRequestRecord }>('/v1/projects/' + projectId + '/review/repair-requests/' + repairId, { method: 'PATCH', body: input });
  },

  async videoReviewView(projectId: string, revisionId?: string): Promise<VideoReviewPayload> {
    return request<VideoReviewPayload>('/v1/projects/' + projectId + '/review/video-view' + query({ revisionId }));
  },

  async compareCutVersions(projectId: string, baseRevisionId: string, targetRevisionId: string): Promise<CutVersionCompare> {
    return request<CutVersionCompare>('/v1/projects/' + projectId + '/review/compare' + query({ baseRevisionId, targetRevisionId }));
  },


  async settingCard(projectId: string, assetId: string): Promise<ContinuitySettingCard> {
    return request<ContinuitySettingCard>('/v1/projects/' + projectId + '/assets/' + assetId + '/setting-card');
  },

  /** P4-06: the cross-client sync overview shared with the phone app. */
  async syncOverview(projectId: string): Promise<SyncOverview> {
    return request<SyncOverview>('/v1/projects/' + projectId + '/sync-overview');
  },

  /** P4-06: inline preview of a produced character sheet / scene reference (never the original file). */
  async settingArtifactPreview(projectId: string, artifactId: string): Promise<Blob> {
    const tokenUsed = token;
    const response = await fetch(resolveApiUrl('/v1/projects/' + projectId + '/setting-artifacts/' + artifactId + '/preview'), {
      headers: tokenUsed === null ? {} : { authorization: 'Bearer ' + tokenUsed },
    });
    if (!response.ok) {
      notifyUnauthorized(response.status, tokenUsed);
      throw new ApiError(response.status, 'PREVIEW_FETCH_FAILED', '无法读取设定预览（' + response.status + '）', '', null);
    }
    return response.blob();
  },

  async assetImpact(projectId: string, assetId: string, revisionId?: string): Promise<ImpactPreview> {
    return request<ImpactPreview>('/v1/projects/' + projectId + '/assets/' + assetId + '/impact' + query({ revisionId }));
  },

  async assetLocks(projectId: string, assetId?: string): Promise<AssetLockList> {
    return request<AssetLockList>('/v1/projects/' + projectId + '/asset-locks' + query({ assetId }));
  },

  async lockAsset(projectId: string, assetId: string, input: { revisionId: string; reason?: string }): Promise<AssetLockRecord> {
    return request<AssetLockRecord>('/v1/projects/' + projectId + '/assets/' + assetId + '/lock', { method: 'POST', body: input });
  },

  async unlockAsset(projectId: string, assetId: string, input: { reason?: string } = {}): Promise<AssetLockRecord> {
    return request<AssetLockRecord>('/v1/projects/' + projectId + '/assets/' + assetId + '/unlock', { method: 'POST', body: input });
  },

  async repairPlans(projectId: string): Promise<RepairPlanList> {
    return request<RepairPlanList>('/v1/projects/' + projectId + '/repair-plans');
  },

  async repairPlan(projectId: string, planId: string): Promise<RepairPlan> {
    return request<RepairPlan>('/v1/projects/' + projectId + '/repair-plans/' + planId);
  },

  async createRepairPlan(projectId: string, input: { sourceKind: 'asset_revision' | 'artifact'; sourceId: string; selectedNodeKeys: string[]; baseQuoteId?: string; reason?: string; ttlMinutes?: number }): Promise<RepairPlan> {
    return request<RepairPlan>('/v1/projects/' + projectId + '/repair-plans', { method: 'POST', body: input });
  },

  async artifactVersions(projectId: string, filter: { nodeKey?: string; shotId?: string } = {}): Promise<ArtifactVersionList> {
    return request<ArtifactVersionList>('/v1/projects/' + projectId + '/artifact-versions' + query(filter));
  },

  async projectMembers(projectId: string): Promise<{ members: ProjectMemberRecord[] }> {
    return request<{ members: ProjectMemberRecord[] }>('/v1/projects/' + projectId + '/members');
  },

  /** Fetches a project file with the bearer token so images never need a public URL. */
  async fileBlob(projectId: string, fileId: string, signal?: AbortSignal): Promise<Blob> {
    const tokenUsed = token;
    const response = await fetch(resolveApiUrl('/v1/projects/' + projectId + '/files/' + fileId + '/content'), {
      headers: tokenUsed === null ? {} : { authorization: 'Bearer ' + tokenUsed },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) {
      notifyUnauthorized(response.status, tokenUsed);
      throw new ApiError(response.status, 'FILE_FETCH_FAILED', '无法读取图片（' + response.status + '）', '', null);
    }
    return response.blob();
  },

  /** P4-03 single-shot review preview: image candidate bytes for a reviewer (read permission). */
  async reviewCandidatePreview(projectId: string, candidateId: string, signal?: AbortSignal): Promise<Blob> {
    const tokenUsed = token;
    const response = await fetch(resolveApiUrl('/v1/projects/' + projectId + '/review/candidates/' + candidateId + '/preview'), {
      headers: tokenUsed === null ? {} : { authorization: 'Bearer ' + tokenUsed },
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) {
      notifyUnauthorized(response.status, tokenUsed);
      throw new ApiError(response.status, 'CANDIDATE_PREVIEW_FAILED', '无法读取候选预览（' + response.status + '）', '', null);
    }
    return response.blob();
  },

  /** The event log is the streaming channel; this helper collects every event after a cursor. */
  async allEvents(conversationId: string, afterSeq: number): Promise<ConversationEvent[]> {
    const page = await api.events(conversationId, afterSeq);
    return page.events;
  },
};
