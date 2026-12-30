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
