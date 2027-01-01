/**
 * Pure helpers for composer attachments (paste / pick images & files).
 * Kept DOM-free so they can be unit-tested directly with Node.
 */

export const MAX_CHAT_ATTACHMENTS = 10;
export const MAX_CHAT_FILE_BYTES = 4 * 1024 * 1024;

export interface DraftAttachment {
  localId: string;
  name: string;
  contentType: string;
  byteSize: number;
  kind: 'image' | 'file';
  file?: File;
  previewUrl?: string;
  fileId?: string;
  uploading: boolean;
  error?: string;
}

export interface AttachmentLike {
  fileId: string;
  name: string;
  contentType: string;
  byteSize: number;
  kind: 'image' | 'file';
}

export function classifyAttachmentKind(name: string, contentType: string): 'image' | 'file' {
  if (contentType && contentType.toLowerCase().startsWith('image/') && contentType.toLowerCase() !== 'image/svg+xml') return 'image';
  if (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(name)) return 'image';
  return 'file';
}

export function normalizeContentType(file: { name: string; type?: string }): string {
  if (file.type && file.type.trim()) return file.type.trim();
  const n = file.name.toLowerCase();
  if (/\.png$/.test(n)) return 'image/png';
  if (/\.jpe?g$/.test(n)) return 'image/jpeg';
  if (/\.webp$/.test(n)) return 'image/webp';
  if (/\.gif$/.test(n)) return 'image/gif';
  if (/\.md$/.test(n)) return 'text/markdown';
  if (/\.json$/.test(n)) return 'application/json';
  if (/\.csv$/.test(n)) return 'text/csv';
  if (/\.txt$/.test(n)) return 'text/plain';
  return 'application/octet-stream';
}

export function formatByteSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return String(Math.round(n)) + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
  return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
}

interface DataTransferItemLike {
  kind: string;
  type?: string;
  getAsFile?: () => File | null;
}

interface ClipboardLike {
  items?: ArrayLike<DataTransferItemLike> | null;
  files?: ArrayLike<File> | null;
  getData?: (format: string) => string;
}

/**
 * Extracts pasted files from a ClipboardEvent-like object.
 * Plain-text paste (no file items) returns [] so the browser inserts the text normally.
 * Screenshot paste (image/png item with empty filename) gets a friendly timestamped filename.
 */
export function extractClipboardFiles(data: ClipboardLike | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  const items = data.items;
  if (items && typeof items.length === 'number') {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === 'file' && typeof item.getAsFile === 'function') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (files.length === 0 && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i += 1) {
      const f = data.files[i];
      if (f) files.push(f);
    }
  }
  return files.map((f, idx) => {
    if (f.name && f.name.trim().length > 0 && f.name !== 'image.png') return f;
    const ct = normalizeContentType(f);
    const ext = ct.split('/')[1]?.replace('jpeg', 'jpg') || 'bin';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const named = new File([f], '粘贴图片-' + stamp + (files.length > 1 ? '-' + String(idx + 1) : '') + '.' + ext, { type: ct });
    return named;
  });
}

export function validateNewAttachments(
  incoming: Array<{ name: string; contentType: string; byteSize: number }>,
  existingCount: number,
): { ok: boolean; error?: string } {
  if (existingCount + incoming.length > MAX_CHAT_ATTACHMENTS) {
    return { ok: false, error: '单条消息最多附带 ' + String(MAX_CHAT_ATTACHMENTS) + ' 个附件' };
  }
  for (const f of incoming) {
    if (f.byteSize > MAX_CHAT_FILE_BYTES) {
      return { ok: false, error: '文件「' + f.name + '」（' + formatByteSize(f.byteSize) + '）超过 4 MB 上限，请压缩或截取后再粘贴' };
    }
    if (f.byteSize === 0) {
      return { ok: false, error: '文件「' + f.name + '」是空文件' };
    }
  }
  return { ok: true };
}

export function toAttachmentPayload(items: DraftAttachment[]): AttachmentLike[] {
  return items
    .filter((x) => typeof x.fileId === 'string' && x.fileId.length > 0)
    .map((x) => ({ fileId: x.fileId!, name: x.name, contentType: x.contentType, byteSize: x.byteSize, kind: x.kind }));
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const res = String(reader.result ?? '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.readAsDataURL(file);
  });
}
