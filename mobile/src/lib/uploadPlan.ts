/**
 * Resumable upload planning for the phone (P4-03). Mirrors the server's chunk arithmetic
 * (server/src/domain/media.ts: MAX_PART_BYTES = 4 MiB, totalChunks = ceil(byteSize / chunkSize))
 * and the web uploadPlan so the phone and desktop compute identical part boundaries and resume
 * state. Pure functions, unit tested without a native runtime.
 */

export const MAX_PART_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

/** Server allowlist of upload content types (kept in sync with ALLOWED_UPLOAD_TYPES). */
export const ALLOWED_UPLOAD_TYPES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/mp4',
  'application/pdf', 'application/json', 'text/plain', 'text/markdown', 'text/csv', 'application/zip',
  'application/octet-stream',
] as const;

export interface UploadResumeState {
  missingParts: number[];
  uploadedParts: number[];
  receivedBytes: number;
  totalBytes: number;
  percent: number;
}

/** Byte length of one 1-based part; the last part may be shorter, 0 when out of range. */
export function partByteLength(byteSize: number, chunkSize: number, totalChunks: number, partNo: number): number {
  if (!Number.isInteger(partNo) || partNo < 1 || partNo > totalChunks) return 0;
  if (partNo < totalChunks) return chunkSize;
  return byteSize - chunkSize * (totalChunks - 1);
}

/** Starting byte offset (0-based) of a 1-based part within the file. */
export function partOffset(chunkSize: number, partNo: number): number {
  return (partNo - 1) * chunkSize;
}

/** Reconciles the server's uploaded part list with the plan: missing parts and byte progress. */
export function resumeState(byteSize: number, chunkSize: number, totalChunks: number, uploadedParts: number[]): UploadResumeState {
  const present = new Set<number>();
  for (const part of uploadedParts) {
    if (Number.isInteger(part) && part >= 1 && part <= totalChunks) present.add(part);
  }
  const missingParts: number[] = [];
  const sorted: number[] = [];
  let receivedBytes = 0;
  for (let part = 1; part <= totalChunks; part += 1) {
    if (present.has(part)) {
      sorted.push(part);
      receivedBytes += partByteLength(byteSize, chunkSize, totalChunks, part);
    } else {
      missingParts.push(part);
    }
  }
  const percent = byteSize > 0 ? Math.min(100, Math.round((receivedBytes / byteSize) * 100)) : 0;
  return { missingParts, uploadedParts: sorted, receivedBytes, totalBytes: byteSize, percent };
}

/**
 * Pre-flight check before creating an upload session: the same allowlist and size limits the
 * server enforces, so an unsupported pick is refused locally with a clear reason.
 */
export type UploadCheck = { ok: true; contentType: string } | { ok: false; reason: 'empty' | 'too_large' | 'unsupported_type'; detail: string };

export function checkUploadCandidate(input: { name: string; contentType: string | null; byteSize: number }): UploadCheck {
  const base = (input.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const contentType = base.length > 0 ? base : 'application/octet-stream';
  if (!Number.isFinite(input.byteSize) || input.byteSize <= 0) {
    return { ok: false, reason: 'empty', detail: '文件为空，无法上传' };
  }
  if (input.byteSize > MAX_UPLOAD_BYTES) {
    return { ok: false, reason: 'too_large', detail: '文件超过 ' + Math.round(MAX_UPLOAD_BYTES / (1024 * 1024)) + ' MB 上限' };
  }
  if (!(ALLOWED_UPLOAD_TYPES as readonly string[]).includes(contentType)) {
    return { ok: false, reason: 'unsupported_type', detail: '不支持的文件类型：' + contentType };
  }
  return { ok: true, contentType };
}

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', zip: 'application/zip',
};

/** Fills a missing MIME type from the file extension (Expo pickers sometimes omit mimeType). */
export function contentTypeForName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSION_TYPES[ext] ?? 'application/octet-stream';
}

/** Rounds a byte size for labels: 1.2 MB / 340 KB / 512 B. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return Math.round(n) + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
}
