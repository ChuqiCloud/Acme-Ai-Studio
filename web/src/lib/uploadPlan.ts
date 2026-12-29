/**
 * Pure upload planning helpers for the desktop resumable upload flow (task P4-02).
 *
 * These mirror the server's expectedPartSize (`domain/media.ts`) and the Rust resume_plan
 * (`desktop/core/src/upload.rs`) so the WebView can show which parts remain and how much has
 * already been accepted without re-deriving the arithmetic in three places.
 */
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

/** Joins a directory path returned by the native picker with a single file name. */
export function joinGrantPath(directory: string, name: string): string {
  const separator = directory.includes('\\') ? '\\' : '/';
  return directory.endsWith('/') || directory.endsWith('\\') ? directory + name : directory + separator + name;
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length === 0 ? path : parts[parts.length - 1]!;
}

const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg',
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  zip: 'application/zip',
};

/** Picks one of the server's allowed upload content types from the file extension. */
export function contentTypeForName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = name.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}
