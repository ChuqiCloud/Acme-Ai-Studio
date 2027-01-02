/**
 * Shapes returned by the server API. They are transcribed from the domain records the API
 * serialises (server/src/domain, server/src/routes) so a wrong field name fails typecheck here
 * instead of rendering an empty panel at runtime.
 */

export interface User {
  id: string;
  username: string;
  displayName: string;
  instanceRole: 'admin' | 'member';
  status: string;
}

export interface AuthSession {
  token: string;
  csrfToken: string;
  expiresAt: string;
  user: User;
  session: { id: string; expiresAt?: string };
}

export interface MeEnvelope {
  user: User;
  session: { id: string; expiresAt: string };
}

export interface Project {
  id: string;
  name: string;
  template: string;
  aspect: string;
  status: string;
  budgetLimit: number;
  egressPolicy: string;
  policyVersion: number;
  role: 'owner' | 'editor' | 'reviewer';
  createdAt: string;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  projectId: string;
  episodeId: string | null;
  title: string;
  createdBy: string | null;
  status: string;
  contextVersion: number;
  shotScopeMode: 'project' | 'shots';
  shotScopeIds: string[];
  lastPlanId: string | null;
  nextEventSeq: number;
  planningCostMinor: number;
  planningTokensIn: number;
  planningTokensOut: number;
  createdAt: string;
  updatedAt: string;
}

export interface Turn {
  id: string;
  conversationId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  text: string;
  errorCode: string | null;
  errorMessage: string | null;
  supersededAt?: string | null;
  retryOfTurnId?: string | null;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  modelId?: string | null;
}

export interface RetryTurnResult {
  replayed: boolean;
  turn: Turn;
  conversation: Conversation;
  supersededTurnIds: string[];
  supersededMessageCount: number;
}

export interface VideoModelRouteOption {
  routeId: string;
  channelId: string;
  channelName: string;
  modelId: string;
  modelVersion: string;
  region: string;
  zone: 'internal' | 'external';
  operations: string[];
  supportsFirstFrame: boolean;
  unitAmount: number | null;
  unit: string;
  currency: string;
}

export interface VideoTakeRecord {
  jobId: string;
  shotId: string | null;
  state: string;
  phase: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  statusLabel: string;
  model: string;
  channelId: string | null;
  channelName: string;
  prompt: string;
  durationSeconds: number;
  firstFrameMediaId: string | null;
  firstFrameFileId: string | null;
  fileId: string | null;
  mediaObjectId: string | null;
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  source: 'page' | 'agent' | 'batch';
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface Message {
  id: string;
  conversationId: string;
  turnId: string | null;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  /** Persisted rich content: { text, modelId, routeId, cards?: [...], delegatedCostMinor? }. */
  contentJson?: Record<string, unknown>;
  stopReason: string | null;
  createdAt: string;
}

export type ConversationEventType =
  | 'turn_started'
  | 'text_delta'
  | 'reasoning_delta'
  | 'message_completed'
  | 'tool_call'
  | 'tool_result'
  | 'plan_updated'
  | 'plan_rejected'
  | 'turn_completed'
  | 'turn_failed'
  | 'turn_cancelled'
  | 'turn_replayed'
  | 'planning_blocked'
  | 'shot_scope_updated'
  | 'action_requested'
  | 'action_decided'
  | 'question_requested'
  | 'question_answered'
  | 'agent_notice';

export interface ConversationEvent {
  id: string;
  conversationId: string;
  turnId: string | null;
  seq: number;
  type: ConversationEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface EventPage {
  events: ConversationEvent[];
  nextCursor: string | null;
  latestSeq: number;
  hasMore: boolean;
}

export interface Plan {
  id: string;
  conversationId: string;
  projectId: string;
  turnId: string | null;
  version: number;
  status: 'draft' | 'superseded' | 'accepted';
  scope: Record<string, unknown>;
  content: Record<string, unknown>;
  digest: string;
  createdBy: string | null;
  createdAt: string;
}

export interface Shot {
  id: string;
  projectId: string;
  episodeId: string | null;
  sceneId: string | null;
  shotNo: number;
  title: string;
  description: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  status: string;
  lockVersion: number;
  updatedAt: string;
  sourceSpans?: ShotSourceSpan[];
  bindings?: ShotBinding[];
}
export interface ShotSourceSpan {
  revisionId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
  excerpt: string;
}

export interface ShotBinding {
  assetRevisionId: string;
  role: string;
  sortOrder: number;
  assetId?: string;
  assetKind?: string;
  assetName?: string;
  revisionNo?: number;
  label?: string;
}

export interface ShotRevision {
  id: string;
  shotId: string;
  projectId: string;
  revisionNo: number;
  snapshot: Record<string, unknown>;
  changedFields: string[];
  changeSummary: string;
  createdBy: string | null;
  createdAt: string;
}

export interface DraftIssue {
  path: string;
  keyword: string;
  message: string;
  field?: string;
  hint: string;
}

export interface DraftAttempt {
  id: string;
  conversationId: string;
  projectId: string;
  toolName: string;
  kind: string;
  outcome: string;
  rawDraft: string;
  issues: DraftIssue[];
  repairHints: string[];
  createdAt: string;
}

export interface DraftValidationResult {
  valid: boolean;
  outcome: 'accepted' | 'invalid_json' | 'schema_invalid' | 'locked_content_modified' | 'rejected';
  schemaVersion?: string;
  value?: unknown;
  attempt?: DraftAttempt;
  issues: DraftIssue[];
  repairHints: string[];
  differences?: Array<{ path: string; hint: string }>;
}

export interface SkillVersionRef {
  id: string;
  version: string;
  status: string;
  pinned: boolean;
  granted: boolean;
  disabledReason: string | null;
}

export interface Skill {
  packageId: string;
  title: string;
  description: string;
  kind: string;
  scope: string;
  origin: string;
  effective: {
    id: string;
    version: string;
    title: string;
    kind: string;
    status: string;
    contentHash?: string;
  };
  versions: SkillVersionRef[];
  pinnedReleaseId: string | null;
  permissions: string[];
}

/** Per-shot override as sent by the client: a reason is mandatory. */
export interface ShotOverrideInput {
  reason?: string;
  skipPackageIds?: string[];
  durationSeconds?: number | null;
}

/** Normalized per-shot override the server echoes back with the compiled plan and quote. */
export interface ShotOverride {
  reason: string;
  skipPackageIds: string[];
  durationSeconds: number | null;
}

export type ShotOverrides = Record<string, ShotOverride>;

export interface SkillPreset {
  id: string;
  projectId: string;
  name: string;
  basePreset: string | null;
  version: number;
  packageIds: string[];
  overrides: Record<string, unknown>;
  params: Record<string, unknown>;
  scope: Record<string, unknown>;
  lockedAssets: string[];
  stopPoint: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface BuiltinSkillPreset {
  name: string;
  title: string;
  packageIds: string[];
}

export interface SkillPresetList {
  presets: SkillPreset[];
  builtin: BuiltinSkillPreset[];
}

export interface SkillListResponse {
  skills: Skill[];
  pins: unknown[];
  presets?: SkillPreset[];
  builtinPresets?: BuiltinSkillPreset[];
}

export interface BudgetSummary {
  projectId: string;
  budgetLimit: number;
  committed: number;
  held: number;
  spent: number;
  disputed: number;
  available: number;
}

export interface CompiledNode {
  nodeKey: string;
  ordinal: number;
  skillPackageId: string;
  skillId: string;
  title: string;
  kind: string;
  scope: string;
  units: number;
  shotId: string | null;
  shotNo: number | null;
  reuseKey: string;
  outputSlot: string;
  outputIndex: number;
  dependsOn: string[];
  missingInputs: string[];
  reusedAsset: boolean;
  overridden?: boolean;
  overrideReason?: string | null;
}

export interface CompileProvider {
  packageId: string;
  title: string;
}

export interface CompileIssue {
  code: string;
  message: string;
  hint: string;
  nodeKey: string | null;
  skillPackageId: string | null;
  slot: string | null;
  cycle?: string[];
  remedies?: string[];
  shotId?: string | null;
  providers?: CompileProvider[];
}

export interface CompiledPlan {
  version: string;
  projectId: string;
  shotIds: string[];
  digest: string;
  confirmable: boolean;
  nodeCount: number;
  selection: Array<{ packageId: string; version: string; title: string; pinned: boolean }>;
  nodes: CompiledNode[];
  issues: CompileIssue[];
  shared: Array<{ nodeKey: string; skillPackageId: string; outputSlot: string; usedByShotCount: number; shotIds: string[] }>;
  shotOverrides?: ShotOverrides;
}

export interface FrozenQuoteNode {
  nodeKey: string;
  ordinal: number;
  skillPackageId: string;
  skillId: string;
  skillVersion: string;
  outputSlot: string;
  outputIndex: number;
  shotId: string | null;
  reuseKey: string;
  scope: string;
  units: number;
  dependsOn: string[];
  maxStepAmount: number;
}

export interface FrozenQuoteItem {
  id: string;
  nodeKey: string | null;
  shotId: string | null;
  skillId: string;
  skillVersion: string | null;
  operation: string;
  route: string;
  zone: 'internal' | 'external';
  channelId: string | null;
  region: string | null;
  modelId: string | null;
  modelVersion: string | null;
  outputSlot: string | null;
  outputIndex: number | null;
  rateUnit: string | null;
  quantity: number;
  unitAmount: number;
  minimumCharge: number;
  amount: number;
}

export interface FrozenQuoteSelection {
  packageIds: string[];
  versions: Record<string, string>;
  shotIds: string[] | null;
  scopeMode: 'project' | 'shots';
  scopeShotIds: string[];
  scopeVersion: number;
  externalInputs: Record<string, string>;
  shotOverrides?: ShotOverrides;
  scriptRevisionId: string | null;
  reserveBufferBps: number;
  maxNodes: number;
}

export interface FrozenQuote {
  id: string;
  projectId: string;
  status: string;
  currency: string;
  totalAmount: number;
  reserveCeiling: number;
  reservedAmount: number;
  digest: string;
  rateVersion: string;
  policyVersion: number;
  egressPolicy: string | null;
  budgetLimitAtQuote: number | null;
  availableAtQuote: number | null;
  quotedAt: string | null;
  expiresAt: string;
  needsReservation: boolean;
  shotIds: string[];
  selection: Array<{ packageId: string; version: string; title: string; scope: string; pinned: boolean }>;
  nodes: FrozenQuoteNode[];
  items: FrozenQuoteItem[];
  budget: BudgetSummary;
  selectionInputs: FrozenQuoteSelection | null;
  supersededByQuoteId: string | null;
}

export interface FreshnessDifference {
  code: string;
  field: string;
  expected: string | number | null;
  actual: string | number | null;
  message: string;
  nodeKey?: string;
  slot?: string;
}

export interface FreshnessReport {
  quoteId: string;
  projectId: string;
  fresh: boolean;
  checkedAt: string;
  differences: FreshnessDifference[];
}

export interface BatchConfirmation {
  reservationId: string;
  quoteId: string;
  idempotencyKey: string;
  status: string;
  amount: number;
  currency: string;
  replayed: boolean;
  nodeCount: number;
  shotIds: string[];
  outboxIds: string[];
  budget: BudgetSummary;
}

export type BatchNodeState = 'pending' | 'ready' | 'submitting' | 'succeeded' | 'failed' | 'cancelled' | 'blocked';

export interface BatchNode {
  nodeKey: string;
  ordinal: number;
  shotId: string | null;
  skillPackageId: string;
  outputSlot: string;
  outputIndex: number;
  state: BatchNodeState;
  jobId: string | null;
  attemptCount: number;
  resultRef: string | null;
  errorCode: string | null;
  blockedReason: string | null;
  dependsOn: string[];
  isBlockedUpstream: boolean;
}

export interface BatchProgress {
  batchId: string;
  projectId: string;
  quoteId: string;
  reservationId: string | null;
  status: string;
  total: number;
  counts: Record<BatchNodeState, number>;
  settled: number;
  progress: number;
  produced: number;
  failed: number;
  cancelled: number;
  blocked: number;
  pending: number;
  nodes: BatchNode[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface PlanningEnvelope {
  subscription: {
    configured: boolean;
    paidAllowed: boolean;
    disabledReason: string | null;
    modelId?: string | null;
    route?: { modelId: string; modelVersion: string; channelName: string; channelId: string } | null;
    limits: { conversationCostLimitMinor: number; turnCostLimitMinor: number; maxToolCallsPerTurn: number; maxOutputTokens?: number; turnTimeoutMs?: number; maxContextChars?: number; contextWindow?: number; autoCompactThreshold?: number; autoCompactEnabled?: boolean };
  };
  autoApprovePaid?: boolean;
  conversationBudget: { allowed: boolean; reason: string | null };
  conversationPlanningCostMinor: number;
  agentEnabled: boolean;
  disabledReason?: string;
}

export interface ResolvedModelMetadata {
  contextWindow: number;
  maxOutputTokens: number;
  inputModalities: string[];
  reasoning: boolean;
  toolCall: boolean;
  autoCompactThreshold: number;
  autoCompactEnabled: boolean;
  source: 'user' | 'models.dev-cache' | 'models.dev-snapshot' | 'default' | string;
  sourceModelId: string | null;
  provider: string | null;
  fetchedAt: string | null;
}

export interface ModelMetadataLookupResponse {
  modelId: string;
  meta: ResolvedModelMetadata;
  effective: ResolvedModelMetadata;
  catalogStats: { modelCount: number; cachedCount: number; snapshotCapturedAt: string; snapshotModelCount: number };
}

export interface ConversationContextState {
  contextSummary: string;
  contextSummaryUptoSeq: number;
  contextCompactionCount: number;
  totalMessages: number;
  autoCompactEnabled: boolean;
  autoCompactThreshold: number;
  resolvedModel: ResolvedModelMetadata | null;
}

export interface BudgetExceededDetails {
  code: 'BUDGET_EXCEEDED';
  totalAmount: number;
  reserveCeiling: number;
  budgetLimit: number;
  committed: number;
  available: number;
  items: Array<{ nodeKey: string; skillPackageId: string; operation: string; route: string; amount: number }>;
}

export interface ProjectEvent {
  id: string;
  projectId: string;
  type: string;
  actorUserId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ProjectEventPage {
  events: ProjectEvent[];
  nextCursor: string | null;
}

export interface Episode {
  id: string;
  projectId: string;
  episodeNo: number;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScriptParagraph {
  paragraphId: string;
  ordinal: number;
  text: string;
  textHash: string;
}

export interface ScriptRevision {
  id: string;
  projectId: string;
  episodeId: string;
  revisionNo: number;
  parentRevisionId: string | null;
  title: string;
  summary: string;
  createdBy: string | null;
  createdAt: string;
  paragraphs: ScriptParagraph[];
}

// ---- P3-03 asset library governance ----

export type AssetKind = 'character' | 'costume' | 'scene' | 'prop';
export type AssetLicenseScope = 'internal_only' | 'external_allowed';
export type AssetLicenseStatus = 'active' | 'revoked';

export interface EffectiveAssetLicense {
  scope: AssetLicenseScope;
  status: AssetLicenseStatus;
  implicit: boolean;
  sequence: number;
  reason: string;
  actorUserId: string | null;
  createdAt: string | null;
}

export interface AssetLicenseChange extends EffectiveAssetLicense {
  id: string;
  assetId: string;
  assetRevisionId: string;
}

export interface AssetLicenseChangeRecord extends AssetLicenseChange {
  effective: boolean;
}

export interface AssetFinalization {
  id: string;
  assetId: string;
  assetRevisionId: string;
  generation: number;
  note: string;
  actorUserId: string | null;
  createdAt: string;
}

export interface AssetGovernanceRevision {
  revisionId: string;
  revisionNo: number;
  label: string;
  effectiveLicense: EffectiveAssetLicense;
  isFinal: boolean;
}

export interface AssetGovernanceView {
  projectId: string;
  assetId: string;
  finalRevisionId: string | null;
  finalGeneration: number | null;
  finalizations: AssetFinalization[];
  licenses: AssetLicenseChangeRecord[];
  revisions: AssetGovernanceRevision[];
}

export interface AssetGovernanceSummary {
  assetId: string;
  finalRevisionId: string | null;
  finalGeneration: number | null;
  revisions: AssetGovernanceRevision[];
}

export interface AssetRevision {
  id: string;
  assetId: string;
  projectId: string;
  revisionNo: number;
  label: string;
  description: string;
  attributes: Record<string, unknown>;
  createdBy: string | null;
  createdAt: string;
  media: Array<{ mediaObjectId: string; role: string; sortOrder: number; media: unknown }>;
}

export interface Asset {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  description: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  revisions: AssetRevision[];
}

export type ChannelProtocol =
  | 'openai_compatible' | 'anthropic_compatible' | 'xai_video' | 'runway' | 'luma'
  | 'gemini' | 'deepseek' | 'internal_http' | 'mock_vendor' | 'ark_video';

export type CapabilityStatus = 'pending_verification' | 'trial' | 'enabled' | 'paused' | 'retired';

export interface ModelProfileInfo {
  family: 'video' | 'image' | 'text' | 'audio' | 'unknown';
  nativeAudio: boolean;
  voiceReferenceMode: 'none' | 'audio_file' | 'asset_id' | 'unknown';
  suggestedProtocol: string;
  source: 'manual_payload' | 'manual_capability' | 'manual_channel' | 'auto_detected';
  label: string;
}

export interface Channel {
  id: string;
  name: string;
  protocol: ChannelProtocol;
  baseUrl: string;
  region: string;
  zone: 'internal' | 'external';
  concurrencyLimit: number;
  rateLimitPerMinute: number;
  availableAccounts: string[];
  keyRef: string | null;
  keyStatus: string | null;
  keyMaskedHint: string | null;
  rateTableVersion: string | null;
  dataPolicy: Record<string, unknown>;
  status: 'active' | 'disabled';
  createdAt: string;
  updatedAt: string;
}

export interface Capability {
  id: string;
  channelId: string;
  modelId: string;
  modelVersion: string;
  operation: string;
  region: string;
  status: CapabilityStatus;
  documentationUrl: string;
  lastVerifiedAt: string | null;
  passedTests: string[];
  limits: Record<string, unknown>;
  trialProjectIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ContractCase {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
}

export interface ContractRun {
  id: string;
  channelId: string;
  capabilityId: string | null;
  modelId: string;
  modelVersion: string;
  operation: string;
  inputCombination: string;
  adapterVersion: string;
  suiteVersion: string;
  status: 'passed' | 'failed';
  cases: ContractCase[];
  durationMs: number;
  createdBy: string | null;
  createdAt: string;
}

export interface ContractComboStatus {
  combo: string;
  description: string;
  tokens: string[];
  supported: boolean;
  status: 'passed' | 'failed' | 'never';
  lastRunId: string | null;
  lastRunAt: string | null;
  adapterVersion: string | null;
  suiteVersion: string | null;
  verified: boolean;
  cases: ContractCase[];
}

export interface ContractMatrixRow {
  channelId: string;
  channelName: string;
  protocol: ChannelProtocol;
  channelStatus: string;
  capabilityId: string;
  modelId: string;
  modelVersion: string;
  operation: string;
  region: string;
  capabilityStatus: CapabilityStatus;
  lastVerifiedAt: string | null;
  passedTests: string[];
  combos: ContractComboStatus[];
}

export interface ContractMatrix {
  suiteVersion: string;
  adapterVersions: Record<string, string>;
  rows: ContractMatrixRow[];
}

export interface ContractComboDefinition {
  combo: string;
  description: string;
  tokens: string[];
  protocols: string[];
}

export interface ContractOperationDefinition {
  operation: string;
  family: 'image' | 'video' | 'other';
  combos: ContractComboDefinition[];
}

export interface ContractDefinitions {
  suiteVersion: string;
  adapterVersions: Record<string, string>;
  operations: ContractOperationDefinition[];
}

export interface RunContractRequest {
  operation: string;
  inputCombination: string;
  capabilityId?: string;
  modelId?: string;
  modelVersion?: string;
  region?: string;
  maxPolls?: number;
  pollIntervalMs?: number;
  noPause?: boolean;
}

export interface RunContractResult {
  run: ContractRun;
  capability: Capability;
  capabilityPaused: boolean;
}

// ---- P3-07 professional mode ----

export type ImageOperation = 'image.generate' | 'image.reference';

export interface ImageCandidate {
  id: string;
  generationId: string;
  projectId: string;
  candidateIndex: number;
  status: 'pending' | 'ready' | 'failed';
  mediaObjectId: string | null;
  fileId: string | null;
  checksum: string | null;
  contentType: string | null;
  byteSize: number | null;
  width: number | null;
  height: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  jobId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ImageGenerationRoute {
  routeId: string;
  channelId: string;
  modelId: string;
  modelVersion: string;
  region: string;
  zone: 'internal' | 'external';
}

export interface ImageGeneration {
  id: string;
  projectId: string;
  operation: ImageOperation;
  prompt: string;
  negativePrompt: string;
  params: { size?: string; aspect?: string; seed?: number };
  referenceIds: string[];
  baseMediaObjectId: string | null;
  candidateCount: number;
  route: ImageGenerationRoute;
  requestHash: string;
  status: 'pending' | 'running' | 'succeeded' | 'partial' | 'failed';
  errorCode: string | null;
  errorMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  candidates: ImageCandidate[];
}

export interface ImageRouteParameters {
  operation: ImageOperation;
  usable: boolean;
  reason: string | null;
  supported: string[];
  maxReferences: number;
  maxVariants: number;
  sizes: string[];
  aspects: string[];
  verifiedAt: string | null;
}

export interface VerifiedImageRoute {
  routeId: string;
  operation: ImageOperation;
  channelId: string;
  channelName: string;
  protocol: string;
  region: string;
  zone: 'internal' | 'external';
  modelId: string;
  modelVersion: string;
  verifiedAt: string | null;
  parameters: ImageRouteParameters;
}

export interface ImageCapabilityList {
  routes: VerifiedImageRoute[];
}

export interface CreateImageGenerationRequest {
  operation: ImageOperation;
  prompt: string;
  negativePrompt?: string;
  references?: string[];
  params?: { size?: string; aspect?: string; seed?: number };
  candidates?: number;
  shotId?: string;
  route: { channelId: string; modelId: string; modelVersion: string; region: string };
}

export interface ShotAdoption {
  id: string;
  projectId: string;
  shotId: string;
  generationId: string;
  candidateId: string;
  sequence: number;
  previousAdoptionId: string | null;
  note: string;
  adoptedBy: string | null;
  createdAt: string;
}

export type ShotCandidateReviewState = 'adopted' | 'pending' | 'replaced' | 'failed';

export interface ShotCandidate extends ImageCandidate {
  version: number;
  variantCount: number;
  operation: ImageOperation;
  prompt: string;
  route: ImageGenerationRoute;
  generationStatus: ImageGeneration['status'];
  generationCreatedAt: string;
  reviewState: ShotCandidateReviewState;
}

export interface ShotAdoptionGeneration {
  linkId: string;
  generationId: string;
  sequence: number;
  version: number;
  generation: ImageGeneration;
}

export interface ShotAdoptionCounts {
  total: number;
  ready: number;
  pending: number;
  failed: number;
  adopted: number;
  unsaved: number;
}

export interface ShotAdoptionState {
  shotId: string;
  projectId: string;
  current: ShotAdoption | null;
  history: ShotAdoption[];
  generations: ShotAdoptionGeneration[];
  candidates: ShotCandidate[];
  counts: ShotAdoptionCounts;
}

export interface ProShotState extends ShotAdoptionState {
  shotNo: number;
  title: string;
  shotStatus: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  lockVersion: number;
  updatedAt: string;
}

export interface ProShotList {
  shots: ProShotState[];
}

export interface AdoptCandidateRequest {
  candidateId: string;
  note?: string;
  expectedAdoptionId?: string | null;
}

export interface AdoptCandidateResult {
  adoption: ShotAdoption;
  previous: ShotAdoption | null;
  state: ShotAdoptionState;
}

// ---- P3-08 rough cut timeline ----

export interface CutClip {
  id: string;
  revisionId: string;
  shotId: string;
  candidateId: string | null;
  mediaObjectId?: string | null;
  sourceKind?: 'image' | 'video' | null;
  shotNo: number;
  title: string;
  clipOrder: number;
  inFrame: number;
  outFrame: number;
  holdFrames: number;
  durationFrames: number;
  targetInFrame: number;
  targetOutFrame: number;
  shortageFrames: number;
}

export interface CutCue {
  id: string;
  revisionId: string;
  clipId: string | null;
  scope: 'clip' | 'sequence';
  startFrame: number;
  endFrame: number;
  text: string;
  language: string;
}

export interface CutRevision {
  id: string;
  projectId: string;
  revisionNo: number;
  parentRevisionId: string | null;
  note: string;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  createdBy: string | null;
  createdAt: string;
  clips: CutClip[];
  cues: CutCue[];
}

export interface CutRevisionSummary {
  id: string;
  revisionNo: number;
  parentRevisionId: string | null;
  note: string;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  clipCount: number;
  cueCount: number;
  createdAt: string;
}

export interface CutState {
  revision: CutRevision | null;
  revisions: CutRevisionSummary[];
}

export interface CutClipInput {
  key?: string;
  shotId: string;
  candidateId?: string | null;
  mediaObjectId?: string | null;
  inFrame?: number;
  outFrame?: number;
  durationFrames?: number;
  shortageAction?: 'hold' | 'shorten';
}

export interface CutCueInput {
  scope: 'clip' | 'sequence';
  clipKey?: string;
  startFrame: number;
  endFrame: number;
  text: string;
  language?: string;
}

export interface CreateCutRevisionRequest {
  parentRevisionId?: string | null;
  note?: string;
  fpsNum?: number;
  fpsDen?: number;
  clips: CutClipInput[];
  cues?: CutCueInput[];
}

export interface MediaManifestClip {
  clipOrder: number;
  shotId: string;
  shotNo: number;
  title: string;
  candidateId: string | null;
  fileId: string | null;
  mediaObjectId: string | null;
  checksum: string | null;
  contentType: string | null;
  byteSize: number | null;
  sourceInFrame: number;
  sourceOutFrame: number;
  holdFrames: number;
  durationFrames: number;
  targetInFrame: number;
  targetOutFrame: number;
  shortageFrames: number;
}

export interface MediaManifestCue {
  startMs: number;
  endMs: number;
  sequenceStartFrame: number;
  sequenceEndFrame: number;
  text: string;
  language: string;
  scope: 'clip' | 'sequence';
  clipOrder: number | null;
}

export interface RenderOutput {
  id: string;
  renderId: string;
  kind: 'mp4' | 'srt' | 'manifest_json' | 'project_json' | 'package';
  name: string;
  contentType: string;
  byteSize: number;
  checksum: string;
  createdAt: string;
}

export interface RenderReport {
  id: string;
  renderId: string;
  status: 'passed' | 'warning' | 'failed';
  probedFrames: number;
  probedDurationMs: number;
  expectedFrames: number;
  expectedDurationMs: number;
  hasAudio: boolean;
  width: number;
  height: number;
  fpsNum: number;
  fpsDen: number;
  checksum: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface Render {
  id: string;
  projectId: string;
  cutRevisionId: string | null;
  cutRevisionNo: number;
  kind: 'review' | 'delivery';
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  format: 'mp4' | 'package';
  fpsNum: number;
  fpsDen: number;
  width: number;
  height: number;
  totalFrames: number;
  durationMs: number;
  burnSubtitles: boolean;
  snapshot: Record<string, unknown>;
  errorCode: string | null;
  errorMessage: string | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  outputs: RenderOutput[];
  report: RenderReport | null;
}

export interface RenderSummary {
  id: string;
  cutRevisionId: string | null;
  cutRevisionNo: number;
  kind: 'review' | 'delivery';
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  format: 'mp4' | 'package';
  width: number;
  height: number;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  durationMs: number;
  burnSubtitles: boolean;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
  outputCount: number;
  reportStatus: 'passed' | 'warning' | 'failed' | null;
}

export interface RenderList {
  renders: RenderSummary[];
}

export interface CreateRenderRequest {
  revisionId?: string | null;
  kind?: 'review' | 'delivery';
  format?: 'mp4' | 'package';
  width?: number;
  height?: number;
  burnSubtitles?: boolean;
}

// ---- P3-10 review, decisions and notifications ----

export interface ReviewAssignment {
  id: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  assigneeUserId: string;
  assigneeUsername: string;
  assigneeDisplayName: string;
  assignedBy: string | null;
  note: string;
  sequence: number;
  createdAt: string;
}

export interface ReviewAnnotation {
  id: string;
  projectId: string;
  ord: number;
  scope: 'candidate' | 'cut';
  shotId: string | null;
  candidateId: string | null;
  candidateVersion: number | null;
  sourceFrame: number | null;
  cutRevisionId: string | null;
  cutRevisionNo: number | null;
  sequenceFrame: number | null;
  body: string;
  blocking: boolean;
  authorUserId: string | null;
  authorUsername: string;
  authorDisplayName: string;
  createdAt: string;
  /** P4-04: client idempotency key of an offline draft; null for calls without one. */
  clientAnnotationId: string | null;
  stale: boolean;
  currentCandidateVersion: number | null;
  candidateAdopted: boolean;
}

export interface ReviewDecision {
  id: string;
  projectId: string;
  shotId: string;
  candidateId: string;
  candidateVersion: number;
  decision: 'approved' | 'rejected';
  reason: string;
  adoptionId: string | null;
  sequence: number;
  decidedBy: string | null;
  decidedByUsername: string;
  decidedByDisplayName: string;
  createdAt: string;
  /** P4-04: client idempotency key of an offline draft; null for calls without one. */
  clientDecisionId: string | null;
  stale: boolean;
}

export interface ShotReviewSummary {
  shotId: string;
  shotNo: number;
  title: string;
  assignment: ReviewAssignment | null;
  assignments: ReviewAssignment[];
  latestDecision: ReviewDecision | null;
  decisions: ReviewDecision[];
  annotationCount: number;
  blockingAnnotationCount: number;
  adoptionId: string | null;
  adoptedCandidateId: string | null;
  adoptedCandidateVersion: number | null;
  needsRecheck: boolean;
}

export interface CandidateReviewSummary {
  candidateId: string;
  shotId: string;
  version: number;
  adoptionId: string | null;
  adopted: boolean;
  assignment: ReviewAssignment | null;
  latestDecision: ReviewDecision | null;
  annotationCount: number;
  blockingAnnotationCount: number;
  needsRecheck: boolean;
}

export interface ProjectReviewState {
  projectId: string;
  shots: ShotReviewSummary[];
  candidates: CandidateReviewSummary[];
  annotations: ReviewAnnotation[];
  decisions: ReviewDecision[];
  counts: { assignments: number; annotations: number; blockingAnnotations: number; decisions: number; needsRecheck: number };
}

export interface AssignReviewerRequest {
  candidateId: string;
  assigneeUserId: string;
  note?: string;
}

export interface AssignReviewerResult {
  assignment: ReviewAssignment;
  assignments: ReviewAssignment[];
  notified: boolean;
}

export interface CreateReviewAnnotationRequest {
  scope: 'candidate' | 'cut';
  shotId?: string;
  candidateId?: string;
  sourceFrame?: number;
  cutRevisionId?: string;
  sequenceFrame?: number;
  body: string;
  blocking?: boolean;
  expectedAdoptionId?: string | null;
  /** P4-04 offline drafts: version guards and an idempotency key (1..200 chars). */
  expectedCandidateVersion?: number;
  expectedLatestCandidateVersion?: number;
  clientAnnotationId?: string;
}

export interface CreateReviewAnnotationResult {
  annotation: ReviewAnnotation;
  notificationIds: string[];
  /** P4-04: true when the same clientAnnotationId replayed; no new row or notification was written. */
  replayed: boolean;
}

export interface DecideReviewRequest {
  candidateId: string;
  decision: 'approved' | 'rejected';
  reason?: string;
  expectedAdoptionId?: string | null;
  /** P4-04 offline drafts: version guards and an idempotency key (1..200 chars). */
  expectedCandidateVersion?: number;
  expectedLatestCandidateVersion?: number;
  clientDecisionId?: string;
}

export interface DecideReviewResult {
  decision: ReviewDecision;
  decisions: ReviewDecision[];
  state: ShotReviewSummary;
  notificationIds: string[];
  /** P4-04: true when the same clientDecisionId replayed; no new row or notification was written. */
  replayed: boolean;
}

export type NotificationKind = 'review.assigned' | 'review.annotated' | 'review.decided' | 'review.version_changed';

export interface NotificationRecord {
  id: string;
  projectId: string | null;
  recipientUserId: string;
  kind: NotificationKind;
  payload: Record<string, unknown>;
  actorUserId: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationList {
  notifications: NotificationRecord[];
  unread: number;
}

export interface MarkNotificationReadResult {
  notification: NotificationRecord;
  alreadyRead: boolean;
}

export interface MarkAllNotificationsReadResult {
  marked: number;
  unread: number;
}

export interface ProjectMemberRecord {
  projectId: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'owner' | 'editor' | 'reviewer';
  createdAt: string;
  updatedAt: string;
}

export interface MediaManifest {
  revisionId: string;
  revisionNo: number;
  projectId: string;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  durationMs: number;
  clips: MediaManifestClip[];
  cues: MediaManifestCue[];
}

export interface AssetLockRecord {
  id: string;
  projectId: string;
  assetId: string;
  assetRevisionId: string;
  sequence: number;
  action: 'lock' | 'unlock';
  reason: string;
  actorUserId: string | null;
  createdAt: string;
}

export interface AssetLockList {
  locks: AssetLockRecord[];
}

export interface ContinuityShot {
  shotId: string;
  shotNo: number;
  title: string;
  role: string;
  assetRevisionId: string;
  revisionNo: number;
  isEmptyShot: boolean;
  boardArtifactIds: string[];
  videoArtifactIds: string[];
  inCut: boolean;
}

export interface ContinuitySettingCard {
  assetId: string;
  name: string;
  kind: AssetKind;
  lockedRevisionId: string | null;
  lockedRevisionNo: number | null;
  finalizedRevisionId: string | null;
  revisions: Array<{
    revisionId: string;
    revisionNo: number;
    label: string;
    description: string;
    isLocked: boolean;
    isFinalized: boolean;
  }>;
  shots: ContinuityShot[];
  producedArtifacts: Array<{
    artifactId: string;
    outputSlot: string;
    unitIndex: number;
    checksum: string;
    adoptedRevisionId: string | null;
    /** P4-06: immutable file behind the artifact, so another client can show the same sheet inline. */
    fileId: string | null;
    contentType: string;
    mediaObjectId: string | null;
  }>;
}

export interface ImpactPreviewShot {
  shotId: string;
  shotNo: number;
  title: string;
  role: string;
  assetRevisionId: string;
  isEmptyShot: boolean;
  inCut: boolean;
  boardArtifactIds: string[];
  videoArtifactIds: string[];
  affectedNodeKeys: string[];
}

export interface ImpactPreview {
  projectId: string;
  sourceKind: 'asset_revision' | 'asset';
  assetId: string;
  assetRevisionId: string | null;
  label: string;
  affectedShots: ImpactPreviewShot[];
  unaffectedEmptyShotIds: string[];
  cutRevisionIds: string[];
  hasAdoptedCut: boolean;
}

export interface RepairPlanNode {
  planId: string;
  nodeKey: string;
  ordinal: number;
  action: 'redo' | 'reuse';
  skillPackageId: string;
  outputSlot: string;
  outputIndex: number;
  shotId: string | null;
  operation: string | null;
  modelId: string | null;
  prompt: string | null;
  promptHash: string | null;
  maxStepAmount: number;
  sourceArtifactId: string | null;
  sourceChecksum: string | null;
}

export interface RepairPlan {
  id: string;
  projectId: string;
  sourceKind: 'asset_revision' | 'artifact';
  sourceId: string;
  assetId: string | null;
  assetRevisionId: string | null;
  artifactId: string | null;
  baseQuoteId: string | null;
  baseBatchId: string | null;
  reason: string;
  selectedNodeKeys: string[];
  reusedArtifacts: string[];
  totalAmount: number;
  currency: string;
  createdBy: string | null;
  createdAt: string;
  repairQuoteId: string | null;
  nodes: RepairPlanNode[];
}

export interface RepairPlanList {
  plans: RepairPlan[];
}

export interface ArtifactVersion {
  nodeKey: string;
  shotId: string | null;
  outputSlot: string;
  batchId: string;
  quoteId: string;
  artifactId: string;
  fileId: string | null;
  unitIndex: number;
  checksum: string;
  contentType: string;
  createdAt: string;
  adoptedRevisionId: string | null;
}

export interface ArtifactVersionList {
  versions: ArtifactVersion[];
}

/** P4-02 resumable upload session (mirrors server UploadSessionRecord). */
export interface UploadSession {
  id: string;
  projectId: string;
  name: string;
  mediaKind: 'original' | 'proxy';
  contentType: string;
  byteSize: number;
  chunkSize: number;
  totalChunks: number;
  checksum: string | null;
  status: 'in_progress' | 'completed' | 'aborted';
  fileId: string | null;
  mediaObjectId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  uploadedParts: number[];
  missingParts: number[];
  receivedBytes: number;
}

export interface UploadPartResult {
  upload: UploadSession;
  part: { uploadId: string; partNo: number; byteSize: number; checksum: string; createdAt: string };
  replayed: boolean;
}

export interface UploadCompleteResult {
  upload: UploadSession;
  fileId: string;
  mediaObjectId: string;
  checksum: string;
  byteSize: number;
  replayed: boolean;
}

/** P4-03 phone pairing: the one-time code is returned once (QR payload + typed short code). */
export interface PairingCodeCreated {
  id: string;
  code: string;
  displayCode: string;
  createdAt: string;
  expiresAt: string;
}

export interface PairingCreateResult {
  pairing: PairingCodeCreated;
}

export interface PairingSummary {
  id: string;
  status: 'pending' | 'claimed' | 'cancelled';
  deviceName: string;
  devicePlatform: 'ios' | 'android' | 'other' | null;
  sessionId: string | null;
  createdAt: string;
  expiresAt: string;
  claimedAt: string | null;
}

export interface PairingListResult {
  pairings: PairingSummary[];
}

export interface PairingDetailResult {
  pairing: PairingSummary;
}

/** P4-06 cross-client sync overview: one project's combination, approval scope, settings and repair shots. */
export interface SyncBudgetSummary {
  projectId: string;
  budgetLimit: number;
  committed: number;
  held: number;
  spent: number;
  disputed: number;
  available: number;
}

export interface SyncProjectSummary {
  id: string;
  name: string;
  template: string;
  aspect: string;
  status: string;
  budgetLimit: number;
  egressPolicy: string;
  policyVersion: number;
  role: 'owner' | 'editor' | 'reviewer';
}

export interface SyncCombinationSkill {
  packageId: string;
  title: string;
  description: string;
  kind: string;
  scope: string;
  origin: string;
  releaseId: string;
  version: string;
  status: string;
  pinned: boolean;
  permissions: string[];
  versions: Array<{ id: string; version: string; status: string; pinned: boolean; granted: boolean; disabledReason: string | null }>;
}

export interface SyncCombination {
  skills: SyncCombinationSkill[];
  pins: Array<{ projectId: string; packageId: string; releaseId: string; note: string; createdAt: string }>;
  presets: Array<{ id: string; name: string; basePreset: string | null; version: number; packageIds: string[]; stopPoint: string | null; createdAt: string }>;
  builtinPresets: Array<{ name: string; title: string; packageIds: string[] }>;
}

export interface SyncApprovalScope {
  quoteId: string;
  status: string;
  currency: string;
  totalAmount: number;
  reserveCeiling: number;
  digest: string;
  skillPlanDigest: string | null;
  scopeMode: 'project' | 'shots';
  scopeShotIds: string[];
  shotIds: string[];
  shots: Array<{ shotId: string; shotNo: number; title: string }>;
  nodeCount: number;
  selection: Array<{ packageId: string; releaseId: string; version: string; contentHash: string; title: string; kind: string; scope: string; pinned: boolean }>;
  expiresAt: string;
  quotedAt: string | null;
  actorUserId: string | null;
  supersededByQuoteId: string | null;
  fresh: boolean;
  checkedAt: string;
  differences: FreshnessDifference[];
  canConfirm: boolean;
  canRequote: boolean;
  blockingReasons: string[];
  batchId: string | null;
  budget: SyncBudgetSummary;
}

export interface SyncSettingPreview {
  artifactId: string;
  fileId: string;
  contentType: string;
  outputSlot: string;
  unitIndex: number;
  checksum: string;
}

export interface SyncSettingCard extends ContinuitySettingCard {
  /** Best image artifact to show inline (adopted first, characterSheet before sceneRefs). */
  preview: SyncSettingPreview | null;
}

export interface SyncEgressRoute {
  id: string;
  routeId: string;
  channelId: string;
  channelName: string;
  protocol: string;
  channelStatus: string;
  region: string;
  zone: string;
  classifiedAt: string;
}

export interface SyncEgress {
  egressPolicy: string;
  policyVersion: number;
  updatedAt: string;
  routes: SyncEgressRoute[];
}

export interface SyncRepairPlanSummary {
  planId: string;
  sourceKind: 'asset_revision' | 'artifact';
  sourceId: string;
  reason: string;
  totalAmount: number;
  currency: string;
  repairQuoteId: string | null;
  quoteStatus: string | null;
  batchId: string | null;
  redoNodeKeys: string[];
  createdAt: string;
}

export type SyncRepairReason = 'rejected' | 'needs_recheck' | 'blocking_annotation' | 'repair_plan';

export interface SyncRepairShot {
  shotId: string;
  shotNo: number;
  title: string;
  reasons: SyncRepairReason[];
  latestDecision: 'approved' | 'rejected' | null;
  latestDecisionAt: string | null;
  adoptedCandidateId: string | null;
  adoptedCandidateVersion: number | null;
  blockingAnnotationCount: number;
  needsRecheck: boolean;
  repairPlans: SyncRepairPlanSummary[];
}

export interface SyncOverview {
  version: string;
  generatedAt: string;
  project: SyncProjectSummary;
  combination: SyncCombination;
  approvalScope: SyncApprovalScope | null;
  settingCards: SyncSettingCard[];
  egress: SyncEgress;
  repairShots: SyncRepairShot[];
  counts: { skills: number; settingCards: number; routes: number; repairShots: number };
}

export type OpsSeverity = 'info' | 'warning' | 'critical';
export type OpsCategory = 'queue' | 'cost' | 'collection' | 'storage' | 'backup' | 'recovery';

export interface OperationsAlert {
  code: string;
  severity: OpsSeverity;
  category: OpsCategory;
  message: string;
  remedy: string;
  details: Record<string, unknown>;
}

export interface OperationsThresholds {
  queueLagP95Ms: number;
  queueBacklogMax: number;
  acceptanceUnknownMax: number;
  pendingReviewCountMax: number;
  collectionFailures24hMax: number;
  expiredLinks24hMax: number;
  freeDiskWarnRatio: number;
  freeDiskCriticalRatio: number;
  backupWarnHours: number;
  backupCriticalHours: number;
  recoveryStallMinutes: number;
}

export interface OperationsOverview {
  version: string;
  generatedAt: string;
  databaseKind: 'postgres' | 'sqlite';
  status: 'ok' | 'warning' | 'critical';
  thresholds: OperationsThresholds;
  queue: {
    byState: Record<string, number>;
    totalJobs: number;
    dueQueued: number;
    scheduledQueued: number;
    leasedJobs: number;
    oldestQueuedAgeMs: number | null;
    waitP50Ms: number | null;
    waitP95Ms: number | null;
    waitMaxMs: number | null;
    acceptanceUnknown: number;
    activeLeasesExpired: number;
    outboxPending: number;
    outboxOldestAgeMs: number | null;
    byChannel: Array<{ channelId: string; name: string; queued: number; inFlight: number; concurrencyLimit: number; rateLimitPerMinute: number; throttled: boolean }>;
    sampleStuckJobs: Array<{ id: string; projectId: string; kind: string; state: string; errorCode: string | null; ageMs: number; nextRunAt: string }>;
  };
  costs: {
    byBasis: Record<string, { count: number; amount: number }>;
    totalCharges: number;
    bookedCharges?: number;
    totalBilledAmount: number;
    currency: string;
    pendingReview: { count: number; estimatedUnits: number; estimatedRiskAmount: number; maxRisk: number };
    unreservedChannelJobs: { count: number };
    budgets: { totalProjects: number; overBudgetProjects: number; tightProjects: number; samples: Array<{ projectId: string; name: string; budgetLimit: number; committed: number; available: number }> };
  };
  collection: {
    collectingNow: number;
    oldestCollectingAgeMs: number | null;
    failures24h: number;
    collectionRetryJobsNow?: number;
    failuresByCode: Record<string, number>;
    expiredLinksTotal: number;
    expiredLinks24h: number;
    expiredLinkSamples: Array<{ id: string; projectId: string; kind: string; errorCode: string | null; completedAt: string | null }>;
    failedTransferSamples: Array<{ jobId: string; attemptNo: number; errorCode: string | null; errorMessage: string | null; updatedAt: string }>;
  };
  storage: {
    mediaDir: string | null;
    mediaObjectFiles: number;
    mediaBytes: number;
    mediaBytesHuman: string;
    sqliteDbBytes: number | null;
    disk: { path: string; totalBytes: number; freeBytes: number; usedBytes: number; freeRatio: number; freeHuman: string; totalHuman: string } | null;
    status: 'ok' | 'warning' | 'critical' | 'unknown';
  };
  backups: {
    backupDir: string | null;
    found: boolean;
    lastBackupPath: string | null;
    lastBackupAt: string | null;
    ageMs: number | null;
    ageHours: number | null;
    manifestVerified: boolean;
    verificationSource?: 'manifest-rehashed-on-disk' | 'reported-by-backup-script' | null;
    status: 'fresh' | 'stale' | 'critical' | 'missing';
  };
  recovery: {
    rpoTargetHours: number;
    rtoReady: boolean;
    blockingJobs: number;
    remoteInFlight: number;
    unclosedUnknownAcceptance: number;
  };
  alerts: OperationsAlert[];
}
export interface MediaObjectItem {
  id: string;
  projectId: string;
  fileId: string;
  mediaKind: string;
  kind: 'image' | 'video' | 'audio' | 'document';
  contentType: string;
  byteSize: number;
  checksum: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  frameRate: { num: number; den: number } | null;
  createdAt: string;
  name?: string;
}

export interface RateItemInput {
  operation: string;
  unit: 'token' | 'image' | 'second' | 'request' | 'minute';
  variant?: string;
  unitAmount: number;
  minimumCharge?: number;
  spec?: Record<string, unknown>;
}

export interface RateVersionItemView {
  id: string;
  operation: string;
  unit: string;
  variant: string;
  unitAmount: number;
  minimumCharge: number;
  spec: Record<string, unknown>;
}

export interface RateVersionView {
  id: string;
  channelId: string;
  version: string;
  currency: string;
  note: string;
  items: RateVersionItemView[];
}


export interface AgentModelCandidate {
  channelId: string;
  channelName: string;
  protocol: string;
  baseUrl: string;
  hasKey: boolean;
  channelStatus: string;
  modelId: string;
  modelVersion: string;
  region: string;
  source: 'capability' | 'suggested';
  alreadyConfigured: boolean;
}

export interface AgentActionRequest {
  id: string;
  conversationId: string;
  projectId: string;
  turnId: string | null;
  toolName: string;
  title: string;
  summary: string;
  args: Record<string, unknown>;
  status: 'pending' | 'executing' | 'executed' | 'failed' | 'cancelled';
  result: Record<string, unknown>;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreativeBrief {
  category: string; subGenre: string; purpose: string; targetAudience: string; platform: string;
  visualStyle: string; tone: string; aspect: string; durationTarget: string; pacing: string;
  coreContent: string; keyElements: string; constraints: string; referencesNote: string; startStage: string;
}

export interface BriefCompleteness {
  score: number; filledCount: number; totalCount: number;
  missingFields: string[]; missingLabels: string[];
  summaryLabel: string; recommendedSkillDocs: string[];
}

export interface BriefCategoryOption {
  id: string; label: string; shortLabel: string; template: string; defaultAspect: string; suggestedSkillDoc: string;
}

export interface CreativeBriefResponse {
  brief: CreativeBrief; completeness: BriefCompleteness; explicit: boolean; updatedAt: string | null;
  categories: BriefCategoryOption[]; aspectChoices: string[];
}

export interface QuestionOptionItem {
  id: string; label: string; description?: string; recommended?: boolean;
}

export interface QuestionItem {
  id: string; question: string; field?: string;
  multi?: boolean; allowCustom?: boolean; options: QuestionOptionItem[];
}

export interface QuestionCardData {
  id: string; projectId: string; conversationId: string; turnId: string | null;
  title: string; contextText: string; questions: QuestionItem[];
  briefPatch: Record<string, unknown>;
  status: 'pending' | 'answered' | 'skipped' | 'cancelled';
  answers: Record<string, string[]>; customInputs: Record<string, string>;
  answeredBy: string | null; answeredAt: string | null; createdAt: string; updatedAt: string;
}

export interface StudioToolDoc {
  name: string;
  title: string;
  group: 'project_read' | 'plan_draft' | 'content_write' | 'media_generate' | 'knowledge' | 'harness_config';
  billing: 'none' | 'token' | 'vendor_paid';
  description: string;
  usage: string;
  example: string;
}

export interface SkillDocItem {
  packageId: string;
  version: string;
  title: string;
  description: string;
  kind: string;
  scope: string;
  tools: string[];
  requires: string[];
  provides: string[];
  manifest: Record<string, unknown>;
  instructions?: string;
}

// ---------------- Book library & voice intelligence types ----------------

export interface BookMeta {
  id: string; projectId: string; title: string; author: string; fileName: string; format: string; encoding: string;
  totalChars: number; chapterCount: number; volumeCount: number; sha256: string; status: string; splitMode: string; createdAt: string;
}

export interface BookChapterMeta {
  id: string; bookId: string; chapterNo: number; volumeNo: number; volumeTitle: string; title: string; charCount: number;
}

export interface BookSearchSnippet { text: string; offsetInChapter: number; highlights: Array<[number, number]> }

export interface BookSearchHit {
  bookId: string; bookTitle: string; chapterId: string; chapterNo: number; volumeNo: number; volumeTitle: string;
  title: string; charCount: number; matchCount: number; score: number; snippets: BookSearchSnippet[];
}

export interface BookSearchResponse {
  tookMs: number; searchedChapters: number; scannedChars: number; booksSearched: number;
  matchedChapters: number; totalMatches: number; returnedCount: number; offset: number;
  mode: string; operator: string; usedFtsPrefilter: boolean; results: BookSearchHit[];
}

export interface BookCharacterCandidate {
  name: string; mentionCount: number; dialogueCount: number; chapterCount: number;
  firstChapterNo: number | null; lastChapterNo: number | null; sampleChapterNos: number[];
  genderHint: 'male' | 'female' | 'unknown'; genderEvidence: { male: number; female: number };
  sampleLines: Array<{ chapterNo: number; text: string }>;
  appearanceHints: Array<{ chapterNo: number; snippet: string }>;
  voiceDirectionHints: string[];
  existingAsset: { assetId: string; name: string; currentRevisionId: string | null; voiceMediaObjectId: string | null; upstreamVoiceAssetId: string | null; hasVoice: boolean } | null;
}

export interface BookCharacterMiningResponse {
  tookMs: number; scannedChapters: number; scannedChars: number;
  books: Array<{ id: string; title: string; chapterCount: number }>;
  characterCount: number; characters: BookCharacterCandidate[]; note: string;
}

export interface VoiceProfileInfo {
  medianF0Hz: number; meanF0Hz: number; p10F0Hz: number; p90F0Hz: number; pitchStdDevHz: number; pitchVariationRatio: number;
  voicedRatio: number; syllablesPerSec: number; loudnessDbfs: number; dynamicRangeDb: number; zeroCrossingRateMean: number;
  brightness: 'mellow' | 'balanced' | 'bright';
  genderGuess: 'male' | 'female' | 'child_or_high' | 'unknown'; genderConfidence: 'low' | 'medium' | 'high';
  voiceLabel: string; timbreTags: string[]; speakingRateHint: string;
  noiseOrBgmRisk: 'low' | 'medium' | 'high'; analyzedWindowMs: number; disclaimer: string;
}

export interface VoiceCandidateSegmentInfo {
  startMs: number; durationMs: number; score: number; reason: string; medianF0Hz: number; voicedRatio: number;
  syllablesPerSec: number; timbreTags: string[]; noiseOrBgmRisk: 'low' | 'medium' | 'high';
}



export interface WorkspaceFocusInfo {
  panel?: string;
  mode?: 'normal' | 'pro';
  episodeId?: string | null;
  episodeLabel?: string | null;
  shotIds?: string[];
  shotLabels?: string[];
  assetIds?: string[];
  assetLabels?: string[];
  scriptQuote?: string;
  bookId?: string | null;
  bookTitle?: string | null;
  chapterNos?: number[];
  timecodeSeconds?: number | null;
  note?: string;
  updatedAt?: string;
}

export type ProjectMemoryCategory = 'worldview' | 'character' | 'plot' | 'visual' | 'production' | 'preference';
export type ProjectMemoryStatus = 'draft' | 'inferred' | 'confirmed';

export interface ProjectMemoryItemInfo {
  id: string;
  projectId: string;
  category: ProjectMemoryCategory;
  key: string;
  content: string;
  status: ProjectMemoryStatus;
  locked: boolean;
  source: 'user' | 'agent' | 'import';
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceAnalysisResult {
  hasAudio: boolean; durationMs: number; codec: string | null; sampleRate: number | null; channels: number | null;
  suggestedStartMs: number; suggestedDurationMs: number; peaks: number[];
  sourceLabel?: string; profile?: VoiceProfileInfo | null; candidateSegments?: VoiceCandidateSegmentInfo[];
  recommendedSegment?: { startMs: number; durationMs: number }; warnings?: string[];
}

// ---------- Continuity QC (穿帮检查) ----------
export type ContinuityCategory = 'wardrobe' | 'hairstyle' | 'scene_time' | 'lighting' | 'prop' | 'voice' | 'aspect' | 'plot' | 'character' | 'other';
export type ContinuitySeverity = 'high' | 'medium' | 'low';
export type ContinuityFindingStatus = 'open' | 'story_intent' | 'ignored' | 'repairing' | 'resolved';

export interface ContinuityFinding {
  id: string;
  projectId: string;
  runId: string;
  category: ContinuityCategory;
  severity: ContinuitySeverity;
  status: ContinuityFindingStatus;
  scope: 'shot_pair' | 'timeline';
  episodeId: string | null;
  shotAId: string | null;
  shotANo: number | null;
  shotBId: string | null;
  shotBNo: number | null;
  cutRevisionId: string | null;
  sequenceFrame: number | null;
  timecodeSeconds: number | null;
  title: string;
  detail: string;
  suggestion: string;
  scriptJustification: string | null;
  source: 'ai' | 'rule';
  evidence: Record<string, unknown>;
  actionNote: string;
  actionBy: string | null;
  actionAt: string | null;
  annotationId: string | null;
  actionRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ContinuityRun {
  id: string;
  projectId: string;
  episodeId: string | null;
  scope: 'shot_pair' | 'episode' | 'timeline';
  mode: 'auto' | 'rule_only';
  status: 'queued' | 'running' | 'completed' | 'failed';
  anchorShotId: string | null;
  cutRevisionId: string | null;
  cutRevisionNo: number | null;
  modelId: string | null;
  channelId: string | null;
  visionUsed: boolean;
  checkedPairs: number;
  findingCount: number;
  highCount: number;
  mediumCount: number;
  tokensIn: number;
  tokensOut: number;
  costMinor: number;
  errorCode: string | null;
  errorMessage: string | null;
  summary: Record<string, unknown>;
  requestedBy: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  findings: ContinuityFinding[];
}

export interface ContinuityRunList {
  runs: ContinuityRun[];
  categories: string[];
  categoryLabels: Record<string, string>;
  statuses: string[];
}

export interface ContinuityFindingList {
  findings: ContinuityFinding[];
  categoryLabels: Record<string, string>;
}

export interface FindingActionInput {
  action: 'repair' | 'story_intent' | 'ignore' | 'resolve' | 'reopen';
  note?: string;
  instruction?: string;
  targetShotId?: string;
  conversationId?: string;
}

export interface FindingActionResult {
  finding: ContinuityFinding;
  actionRequestId: string | null;
  conversationId: string | null;
  memoryKey: string | null;
}

export interface PreExportCheckItem {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface PreExportCheckReport {
  revisionId: string;
  revisionNo: number;
  ready: boolean;
  items: PreExportCheckItem[];
  generatedAt: string;
}

// ---------- Review collaboration (审片协作增强) ----------
export interface ReviewAnnotationWithResolution extends ReviewAnnotation {
  resolution: 'open' | 'in_progress' | 'resolved' | 'wont_fix';
  resolutionNote: string;
  replyCount: number;
}

export interface AnnotationResolutionRecord {
  annotationId: string;
  status: 'open' | 'in_progress' | 'resolved' | 'wont_fix';
  note: string;
  updatedBy: string | null;
  updatedAt: string;
}

export interface AnnotationReply {
  id: string;
  projectId: string;
  annotationId: string;
  body: string;
  authorUserId: string | null;
  authorUsername: string;
  authorDisplayName: string;
  createdAt: string;
}

export interface RepairRequestRecord {
  id: string;
  projectId: string;
  shotId: string;
  shotNo: number | null;
  shotTitle: string;
  annotationId: string | null;
  findingId: string | null;
  cutRevisionId: string | null;
  sequenceFrame: number | null;
  body: string;
  status: 'draft' | 'quoted' | 'dispatched' | 'done' | 'cancelled';
  actionRequestId: string | null;
  conversationId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewCollabState {
  shots: ShotReviewSummary[];
  candidates: CandidateReviewSummary[];
  annotations: ReviewAnnotationWithResolution[];
  decisions: ReviewDecision[];
  counts: { assignments: number; annotations: number; blockingAnnotations: number; decisions: number; needsRecheck: number; openBlocking: number; resolved: number };
  resolutions: Record<string, 'open' | 'in_progress' | 'resolved' | 'wont_fix'>;
  repairRequests: RepairRequestRecord[];
}

export interface ReviewViewerClip {
  clipOrder: number;
  shotId: string;
  shotNo: number;
  title: string;
  clipId: string;
  targetInFrame: number;
  targetOutFrame: number;
  durationFrames: number;
  sourceInFrame: number;
  sourceOutFrame: number;
  holdFrames: number;
  mediaObjectId: string | null;
  fileId: string | null;
  sourceKind: string | null;
  status: 'ready' | 'missing' | 'placeholder';
  versions: Array<{ candidateId: string; version: number; fileId: string; mediaObjectId: string; adopted: boolean; width: number | null; height: number | null }>;
  adoptedCandidateId: string | null;
  adoptedVersion: number | null;
  reviewStatus: 'unreviewed' | 'approved' | 'rejected' | 'needs_recheck';
  assignee: { userId: string; displayName: string } | null;
  annotations: Array<{ id: string; body: string; blocking: boolean; sequenceFrame: number | null; sourceFrame: number | null; candidateId: string | null; candidateVersion: number | null; authorDisplayName: string; resolution: string; replyCount: number; stale: boolean; createdAt: string }>;
  findings: Array<{ id: string; title: string; severity: string; status: string; category: string }>;
}

export interface VideoReviewPayload {
  projectId: string;
  revisionId: string;
  revisionNo: number;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  durationMs: number;
  clips: ReviewViewerClip[];
  counts: { clips: number; missing: number; annotations: number; openBlocking: number; approved: number; rejected: number; needsRecheck: number; findings: number };
  markers: Array<{ id: string; kind: 'annotation' | 'finding' | 'decision'; timecodeFrame: number; timecodeSeconds: number; clipOrder: number | null; clipTitle: string; label: string; severity: 'high' | 'medium' | 'low' | 'info'; blocking: boolean; resolution: string | null }>;
}

export interface CutVersionCompare {
  baseRevisionNo: number;
  targetRevisionNo: number;
  baseRevisionId: string;
  targetRevisionId: string;
  sameTotalFrames: boolean;
  baseTotalFrames: number;
  targetTotalFrames: number;
  changedClips: Array<{ shotId: string; shotNo: number; title: string; baseClip: { order: number; mediaObjectId: string | null; durationFrames: number; candidateId: string | null } | null; targetClip: { order: number; mediaObjectId: string | null; durationFrames: number; candidateId: string | null } | null; change: 'added' | 'removed' | 'replaced_media' | 'timing_changed' | 'moved' | 'unchanged' }>;
  cueDelta: { base: number; target: number; changed: number };
}
