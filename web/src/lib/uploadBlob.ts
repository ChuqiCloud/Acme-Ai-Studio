import { api } from './api';

const CHUNK_BYTES = 2 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/mp4',
  'application/pdf', 'application/json', 'text/plain', 'text/markdown', 'text/csv',
  'application/zip', 'application/epub+zip', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream',
]);

export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(binary);
}

export function guessMime(file: File): string {
  if (file.type && ALLOWED_MIME.has(file.type.toLowerCase())) return file.type.toLowerCase();
  const ext = (file.name.split('.').pop() ?? '').toLowerCase();
  const map: Record<string, string> = {
    txt: 'text/plain', md: 'text/markdown', epub: 'application/epub+zip', zip: 'application/zip',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  };
  return map[ext] ?? 'application/octet-stream';
}

/** Resumable chunked upload for any browser File/Blob; returns { uploadId, fileId, mediaObjectId }. */
export async function uploadFileChunked(
  projectId: string,
  file: File | Blob,
  fileName: string,
  onProgress?: (percent: number) => void,
): Promise<{ uploadId: string; fileId: string; mediaObjectId: string }> {
  const size = file.size;
  if (size <= 0) throw new Error('文件为空');
  const contentType = guessMime(file instanceof File ? file : new File([file], fileName, { type: '' }));
  const session = await api.createUploadSession(projectId, {
    name: fileName.slice(0, 180), contentType, byteSize: size, chunkSize: Math.min(CHUNK_BYTES, size),
  });
  const total = session.totalChunks;
  for (let partNo = 1; partNo <= total; partNo += 1) {
    const start = (partNo - 1) * session.chunkSize;
    const end = Math.min(size, start + session.chunkSize);
    const blob = file.slice(start, end);
    const b64 = arrayBufferToBase64(await blob.arrayBuffer());
    await api.putUploadPart(projectId, session.id, partNo, { contentBase64: b64 });
    onProgress?.(Math.round((partNo / total) * 90));
  }
  const done = await api.completeUpload(projectId, session.id);
  onProgress?.(100);
  return { uploadId: session.id, fileId: done.fileId, mediaObjectId: done.mediaObjectId };
}
