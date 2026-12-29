import { resumeState } from './uploadPlan';
import type { UploadCompleteResult, UploadPartResult, UploadSession } from './types';

/**
 * Resumable upload driver for the desktop bridge (task P4-02).
 *
 * The WebView never holds the whole file: a part is read from the granted file through Rust
 * (`read_granted_upload_part`) and sent to the server one at a time. Resume semantics follow the
 * server's contract: an interrupted `in_progress` session with the same name, size, chunk size
 * and checksum is reused; parts already accepted are skipped; cancelling only stops the local
 * loop and leaves the server session resumable; completing is replay-safe.
 */
export interface UploadApiPort {
  uploads(projectId: string): Promise<{ uploads: UploadSession[] }>;
  createUploadSession(projectId: string, input: { name: string; contentType: string; byteSize: number; chunkSize?: number; checksum?: string; mediaKind?: 'original' | 'proxy' }): Promise<UploadSession>;
  uploadSession(projectId: string, uploadId: string): Promise<{ upload: UploadSession; media?: unknown }>;
  putUploadPart(projectId: string, uploadId: string, partNo: number, input: { contentBase64: string; checksum?: string }): Promise<UploadPartResult>;
  completeUpload(projectId: string, uploadId: string): Promise<UploadCompleteResult>;
}

export interface UploadSourcePort {
  name: string;
  byteSize: number;
  chunkSize: number;
  totalChunks: number;
  checksum: string;
  contentType: string;
  readPart(partNo: number): Promise<{ content_base64: string; checksum: string }>;
}

export type UploadPhase = 'matching' | 'uploading' | 'completing' | 'done';

export interface UploadProgress {
  uploadId: string | null;
  phase: UploadPhase;
  uploadedParts: number[];
  missingParts: number[];
  totalChunks: number;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  resumed: boolean;
}

/** Cancellation keeps the server session in progress so a later attempt resumes it. */
export class UploadCancelledError extends Error {
  readonly uploadId: string | null;

  constructor(uploadId: string | null) {
    super('上传已取消，服务端会话保留，可稍后继续');
    this.name = 'UploadCancelledError';
    this.uploadId = uploadId;
  }
}

export interface RunUploadOptions {
  projectId: string;
  source: UploadSourcePort;
  api: UploadApiPort;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}

function sameUpload(session: UploadSession, source: UploadSourcePort): boolean {
  return session.status === 'in_progress'
    && session.name === source.name
    && session.byteSize === source.byteSize
    && session.chunkSize === source.chunkSize
    && session.totalChunks === source.totalChunks
    && (session.checksum ?? '') === source.checksum;
}

export async function runResumableUpload(options: RunUploadOptions): Promise<UploadCompleteResult> {
  const { projectId, source, api, signal, onProgress } = options;
  const emit = (progress: UploadProgress): void => {
    if (onProgress !== undefined) onProgress(progress);
  };
  // Read through a function: the signal can flip while an await is in flight and TypeScript would
  // otherwise keep the narrowed `false` type from an earlier check.
  const isAborted = (): boolean => signal?.aborted === true;

  emit({
    uploadId: null, phase: 'matching', uploadedParts: [], missingParts: [], totalChunks: source.totalChunks,
    receivedBytes: 0, totalBytes: source.byteSize, percent: 0, resumed: false,
  });

  if (isAborted()) throw new UploadCancelledError(null);
  const listed = await api.uploads(projectId);
  if (isAborted()) throw new UploadCancelledError(null);
  const match = listed.uploads.find((item) => sameUpload(item, source));
  let session: UploadSession;
  if (match !== undefined) {
    session = (await api.uploadSession(projectId, match.id)).upload;
  } else {
    session = await api.createUploadSession(projectId, {
      name: source.name,
      contentType: source.contentType,
      byteSize: source.byteSize,
      chunkSize: source.chunkSize,
      checksum: source.checksum,
    });
  }
  const resumed = match !== undefined;
  const active = session;
  const uploadId = active.id;
  const totalChunks = active.totalChunks;
  const totalBytes = active.byteSize;

  let state = resumeState(totalBytes, active.chunkSize, totalChunks, active.uploadedParts);
  emit({
    uploadId, phase: 'uploading', uploadedParts: state.uploadedParts, missingParts: state.missingParts,
    totalChunks, receivedBytes: state.receivedBytes, totalBytes, percent: state.percent, resumed,
  });

  for (const partNo of state.missingParts) {
    if (isAborted()) throw new UploadCancelledError(uploadId);
    const part = await source.readPart(partNo);
    if (isAborted()) throw new UploadCancelledError(uploadId);
    const result = await api.putUploadPart(projectId, uploadId, partNo, {
      contentBase64: part.content_base64,
      checksum: part.checksum,
    });
    state = resumeState(totalBytes, active.chunkSize, totalChunks, result.upload.uploadedParts);
    emit({
      uploadId, phase: 'uploading', uploadedParts: state.uploadedParts, missingParts: state.missingParts,
      totalChunks, receivedBytes: state.receivedBytes, totalBytes, percent: state.percent, resumed,
    });
  }

  if (isAborted()) throw new UploadCancelledError(uploadId);
  emit({
    uploadId, phase: 'completing', uploadedParts: state.uploadedParts, missingParts: [],
    totalChunks, receivedBytes: totalBytes, totalBytes, percent: 100, resumed,
  });
  const completed = await api.completeUpload(projectId, uploadId);
  emit({
    uploadId, phase: 'done', uploadedParts: state.uploadedParts, missingParts: [],
    totalChunks, receivedBytes: totalBytes, totalBytes, percent: 100, resumed,
  });
  return completed;
}
