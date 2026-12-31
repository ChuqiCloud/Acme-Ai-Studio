import { Directory, File, Paths } from 'expo-file-system';
import type { LocalFileSystemPort } from '../lib/localStudio';

/**
 * LocalFileSystemPort backed by expo-file-system under Paths.document/acme-local.
 * All metadata and generated artworks stay inside the app's private documents directory.
 */
export function createDeviceLocalFs(): LocalFileSystemPort {
  const rootDir = () => {
    const dir = new Directory(Paths.document, 'acme-local');
    if (!dir.exists) dir.create({ idempotent: true, intermediates: true });
    return dir;
  };

  function ensureParent(relPath: string): void {
    const parts = relPath.split('/').filter(Boolean);
    parts.pop();
    if (parts.length === 0) { rootDir(); return; }
    const dir = new Directory(Paths.document, 'acme-local', ...parts);
    if (!dir.exists) dir.create({ idempotent: true, intermediates: true });
  }

  function fileOf(relPath: string): File {
    return new File(Paths.document, 'acme-local', ...relPath.split('/'));
  }

  return {
    async readText(relPath: string): Promise<string | null> {
      const f = fileOf(relPath);
      if (!f.exists) return null;
      return await f.text();
    },
    async writeText(relPath: string, text: string): Promise<void> {
      rootDir();
      ensureParent(relPath);
      const f = fileOf(relPath);
      await f.write(text);
    },
    async writeBytes(relPath: string, bytes: Uint8Array): Promise<string> {
      rootDir();
      ensureParent(relPath);
      const f = fileOf(relPath);
      await f.write(bytes);
      return f.uri;
    },
    async readBytesAsDataUri(relPath: string, contentType = 'image/png'): Promise<string> {
      const f = fileOf(relPath);
      const b64 = await f.base64();
      return 'data:' + contentType + ';base64,' + b64;
    },
    async exists(relPath: string): Promise<boolean> {
      return fileOf(relPath).exists;
    },
    async download(url: string, relPath: string, headers?: Record<string, string>): Promise<string> {
      rootDir();
      ensureParent(relPath);
      const f = fileOf(relPath);
      await File.downloadFileAsync(url, f, { idempotent: true, ...(headers ? { headers } : {}) });
      return f.uri;
    },
  };
}
