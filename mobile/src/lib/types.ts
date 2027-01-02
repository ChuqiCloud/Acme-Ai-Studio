/**
 * API shapes the phone app consumes. They mirror server/src/domain records so a renamed field
 * fails typecheck here before it renders an empty screen. Only the subset P4-03 needs is kept.
 */

export interface User {
  id: string;
  username: string;
  displayName: string;
  instanceRole: 'admin' | 'member';
  status: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

/** Shape returned by POST /v1/auth/pairing/claim. Same session as a password login. */
export interface PairingClaimResult {
  token: string;
  csrfToken: string;
  expiresAt: string;
  user: User;
  session: SessionRecord;
  pairing: { id: string; deviceName: string; devicePlatform: 'ios' | 'android' | 'other' | null; claimedAt: string };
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
  /** Client-generated idempotency key of an offline draft; null for web/API calls without one. */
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
  /** Client-generated idempotency key of an offline draft; null for web/API calls without one. */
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

export interface DecideReviewResult {
  decision: ReviewDecision;
  decisions: ReviewDecision[];
  state: ShotReviewSummary;
  notificationIds: string[];
  /** True when the same clientDecisionId was replayed and no new row/notification was written. */
  replayed: boolean;
}

export interface CreateReviewAnnotationResult {
  annotation: ReviewAnnotation;
  notificationIds: string[];
  /** True when the same clientAnnotationId was replayed and no new row/notification was written. */
  replayed: boolean;
}

export interface ReviewCandidateRecord {
  id: string;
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
  version: number;
  variantCount: number;
  prompt: string;
  reviewState: 'adopted' | 'pending' | 'replaced' | 'failed';
}

export interface ProShotState {
  shotId: string;
  projectId: string;
  shotNo: number;
  title: string;
  shotStatus: string;
  durationFrames: number;
  current: { id: string; candidateId: string; sequence: number; previousAdoptionId: string | null } | null;
  candidates: ReviewCandidateRecord[];
  counts: { total: number; ready: number; pending: number; failed: number; adopted: number; unsaved: number };
}

export interface ProShotList {
  shots: ProShotState[];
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

/** Server error envelope: { error: { code, message, requestId, details? } }. */
export interface ApiErrorEnvelope {
  error: { code: string; message: string; requestId?: string; details?: unknown };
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
  role: Project['role'];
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

export interface SyncFreshnessDifference {
  code: string;
  field: string;
  expected: string | number | null;
  actual: string | number | null;
  message: string;
  nodeKey?: string;
  slot?: string;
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
  differences: SyncFreshnessDifference[];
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

export interface SyncSettingArtifact {
  artifactId: string;
  outputSlot: string;
  unitIndex: number;
  checksum: string;
  adoptedRevisionId: string | null;
  fileId: string | null;
  contentType: string;
  mediaObjectId: string | null;
}

export interface SyncSettingCardShot {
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

export interface SyncSettingCard {
  assetId: string;
  name: string;
  kind: string;
  lockedRevisionId: string | null;
  lockedRevisionNo: number | null;
  finalizedRevisionId: string | null;
  revisions: Array<{ revisionId: string; revisionNo: number; label: string; description: string; isLocked: boolean; isFinalized: boolean }>;
  shots: SyncSettingCardShot[];
  producedArtifacts: SyncSettingArtifact[];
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

/** Result of POST /v1/projects/:projectId/skill-quotes/:quoteId/confirm. */
export interface SkillQuoteConfirmResult {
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
  budget: SyncBudgetSummary;
}

/** Result of POST /v1/projects/:projectId/skill-quotes/:quoteId/batch (the created flag is stripped). */
export interface SkillQuoteBatchResult {
  batchId: string;
  projectId: string;
  quoteId: string;
  reservationId: string | null;
  status: string;
  total: number;
  produced: number;
  failed: number;
  cancelled: number;
  blocked: number;
  pending: number;
}


/** One uploaded media object in a project (GET /v1/projects/:projectId/media-objects). */
export interface MediaObjectItem {
  id: string;
  projectId: string;
  fileId: string;
  kind: 'image' | 'video' | 'audio' | 'document';
  contentType: string;
  name?: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
}

/** One shot from the content API (GET /v1/projects/:projectId/shots). */
export interface Shot {
  id: string;
  projectId: string;
  episodeId: string | null;
  shotNo: number;
  title: string;
  description: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  status: string;
  lockVersion: number;
}

/** One episode from the content API (GET /v1/projects/:projectId/episodes). */
export interface Episode {
  id: string;
  projectId: string;
  episodeNo: number;
  title: string;
}
