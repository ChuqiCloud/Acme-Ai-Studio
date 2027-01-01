import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { DomainError } from './errors.js';

/**
 * Bounded filesystem access for a project's user-chosen workspace directory.
 *
 * Security invariants:
 *  - Every operation resolves against the project's bound workspace root.
 *  - Lexical escapes ('..' beyond root, drive switches, UNC injection) are rejected.
 *  - Symlink/junction escapes are rejected by verifying the realpath stays under root.
 *  - Text reads are capped (default 64 KB, hard max 256 KB) so one call cannot exhaust memory.
 */

const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;

export interface WorkspaceEntry {
  name: string;
  relativePath: string;
  isDir: boolean;
  size: number;
  modifiedAt: string;
}

function insideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !resolve(rel).startsWith(sep) && /^[a-zA-Z]:/.test(rel) === false);
}

export function assertValidWorkspaceRoot(root: string): string {
  const trimmed = String(root ?? '').trim();
  if (!trimmed) throw new DomainError('VALIDATION_FAILED', '项目目录路径不能为空');
  if (!resolve(trimmed)) throw new DomainError('VALIDATION_FAILED', '项目目录路径无效');
  // Refuse binding entire drives / filesystem roots to keep blast radius small.
  const resolved = resolve(trimmed);
  if (resolved === dirname(resolved)) {
    throw new DomainError('VALIDATION_FAILED', '不能把磁盘根目录直接绑定为项目目录，请选择具体的项目文件夹');
  }
  return resolved;
}

export async function ensureWorkspaceRoot(root: string): Promise<string> {
  const valid = assertValidWorkspaceRoot(root);
  await mkdir(valid, { recursive: true });
  const real = await realpath(valid);
  return real;
}

export async function resolveWorkspacePath(root: string, relPath: string, opts: { mustExist?: boolean } = {}): Promise<{ fullPath: string; realRoot: string; rel: string }> {
  const realRoot = await realpath(assertValidWorkspaceRoot(root));
  const cleanRel = String(relPath ?? '').trim().replace(/^[/\\]+/, '');
  const candidate = cleanRel === '' || cleanRel === '.' ? realRoot : resolve(realRoot, cleanRel);
  if (!insideRoot(realRoot, candidate)) {
    throw new DomainError('FORBIDDEN', '路径超出项目授权目录范围，已拒绝访问', { code: 'WORKSPACE_PATH_ESCAPE' });
  }
  if (opts.mustExist !== false) {
    const st = await stat(candidate).catch(() => null);
    if (!st) throw new DomainError('NOT_FOUND', '目录或文件不存在：' + (cleanRel || '.'), { code: 'WORKSPACE_NOT_FOUND' });
    const realTarget = await realpath(candidate);
    if (!insideRoot(realRoot, realTarget)) {
      throw new DomainError('FORBIDDEN', '符号链接指向项目目录之外，已拒绝访问', { code: 'WORKSPACE_SYMLINK_ESCAPE' });
    }
    return { fullPath: realTarget, realRoot, rel: relative(realRoot, realTarget).split(sep).join('/') };
  }
  // For writes that create new files: verify nearest existing ancestor's realpath.
  let ancestor = dirname(candidate);
  for (let i = 0; i < 64; i += 1) {
    const st = await stat(ancestor).catch(() => null);
    if (st) break;
    const next = dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }
  const realAncestor = await realpath(ancestor).catch(() => realRoot);
  if (!insideRoot(realRoot, realAncestor)) {
    throw new DomainError('FORBIDDEN', '父目录符号链接指向项目目录之外，已拒绝访问', { code: 'WORKSPACE_SYMLINK_ESCAPE' });
  }
  return { fullPath: candidate, realRoot, rel: relative(realRoot, candidate).split(sep).join('/') };
}

export async function listWorkspaceDirectory(root: string, relPath = '', limit = 200): Promise<{ root: string; path: string; entries: WorkspaceEntry[]; truncated: boolean }> {
  const { fullPath, realRoot, rel } = await resolveWorkspacePath(root, relPath);
  const st = await stat(fullPath);
  if (!st.isDirectory()) throw new DomainError('VALIDATION_FAILED', '目标不是目录：' + (rel || '.'));
  const dirents = await readdir(fullPath, { withFileTypes: true });
  const sorted = dirents.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  const cap = Math.min(500, Math.max(1, limit));
  const entries: WorkspaceEntry[] = [];
  for (const d of sorted.slice(0, cap)) {
    if (d.name === '.git' || d.name === 'node_modules') {
      // Still list them as entries (so AI knows they exist) but never auto-traverse.
    }
    const childRel = rel ? rel + '/' + d.name : d.name;
    try {
      const childStat = await stat(join(fullPath, d.name));
      entries.push({ name: d.name, relativePath: childRel, isDir: childStat.isDirectory(), size: childStat.size, modifiedAt: childStat.mtime.toISOString() });
    } catch {
      // Skip broken symlinks / unreadable entries.
    }
  }
  return { root: realRoot, path: rel, entries, truncated: sorted.length > cap };
}

function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(8192, bytes.byteLength));
  let nul = 0;
  for (const b of sample) if (b === 0) nul += 1;
  return nul > 0;
}

export async function readWorkspaceFile(
  root: string,
  relPath: string,
  opts: { offset?: number; maxBytes?: number } = {},
): Promise<{ path: string; size: number; encoding: 'utf-8'; text: string; truncated: boolean; offset: number; nextOffset: number | null; note?: string }> {
  const { fullPath, rel } = await resolveWorkspacePath(root, relPath);
  const st = await stat(fullPath);
  if (!st.isDirectory()) {
    // fall through
  } else {
    throw new DomainError('VALIDATION_FAILED', '这是一个目录，请使用 list_project_files 查看目录内容');
  }
  const maxBytes = Math.min(MAX_READ_BYTES, Math.max(1024, opts.maxBytes ?? 64 * 1024));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const handle = await (await import('node:fs/promises')).open(fullPath, 'r');
  try {
    const toRead = Math.min(maxBytes + 1, Math.max(0, st.size - offset));
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, offset);
    const slice = buf.subarray(0, bytesRead);
    if (looksBinary(slice) && offset === 0) {
      return {
        path: rel, size: st.size, encoding: 'utf-8', text: '',
        truncated: false, offset, nextOffset: null,
        note: '这是一个二进制文件（图片/音视频/压缩包等），无法用文本方式读取。若是图片可让用户在对话里粘贴该图片直接查看或作为参考图。',
      };
    }
    const truncated = bytesRead > maxBytes || offset + bytesRead < st.size;
    const text = slice.subarray(0, Math.min(bytesRead, maxBytes)).toString('utf8');
    return {
      path: rel, size: st.size, encoding: 'utf-8', text, truncated, offset,
      nextOffset: truncated ? offset + Math.min(bytesRead, maxBytes) : null,
    };
  } finally {
    await handle.close();
  }
}

export async function writeWorkspaceFile(
  root: string,
  relPath: string,
  content: string,
  mode: 'overwrite' | 'append' = 'overwrite',
): Promise<{ path: string; byteSize: number; mode: 'overwrite' | 'append' }> {
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) {
    throw new DomainError('VALIDATION_FAILED', '单次写入内容不能超过 512 KB，请分多次 append 写入');
  }
  if (!String(relPath ?? '').trim()) throw new DomainError('VALIDATION_FAILED', '文件相对路径不能为空');
  const { fullPath, realRoot } = await resolveWorkspacePath(root, relPath, { mustExist: false });
  // Re-check symlink for existing target file.
  const existingReal = await realpath(fullPath).catch(() => null);
  if (existingReal) {
    const relCheck = relative(realRoot, existingReal);
    if (relCheck.startsWith('..')) throw new DomainError('FORBIDDEN', '目标文件符号链接指向项目目录之外，已拒绝写入', { code: 'WORKSPACE_SYMLINK_ESCAPE' });
  }
  await mkdir(dirname(fullPath), { recursive: true });
  if (mode === 'append') {
    const prev = await readFile(fullPath).catch(() => null);
    const merged = (prev ? prev.toString('utf8') : '') + text;
    if (Buffer.byteLength(merged, 'utf8') > MAX_WRITE_BYTES * 4) throw new DomainError('VALIDATION_FAILED', '追加后文件超过 2 MB 上限');
    await writeFile(fullPath, merged, 'utf8');
  } else {
    await writeFile(fullPath, text, 'utf8');
  }
  const st = await stat(fullPath);
  const rel = relative(realRoot, fullPath).split(sep).join('/');
  return { path: rel, byteSize: st.size, mode };
}

export async function searchWorkspaceFiles(
  root: string,
  query: string,
  opts: { subDir?: string; maxResults?: number } = {},
): Promise<{ root: string; query: string; matches: WorkspaceEntry[]; scanned: number; truncated: boolean }> {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) throw new DomainError('VALIDATION_FAILED', '搜索关键词不能为空');
  const { fullPath, realRoot } = await resolveWorkspacePath(root, opts.subDir ?? '');
  const cap = Math.min(200, Math.max(1, opts.maxResults ?? 60));
  const matches: WorkspaceEntry[] = [];
  let scanned = 0;
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__']);
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (matches.length >= cap || depth > 8 || scanned > 5000) return;
    const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      if (matches.length >= cap || scanned > 5000) break;
      if (item.isDirectory() && skip.has(item.name)) continue;
      if (item.isSymbolicLink()) continue;
      const abs = join(dir, item.name);
      const rel = relative(realRoot, abs).split(sep).join('/');
      if (item.isFile()) {
        scanned += 1;
        const lowerRel = rel.toLowerCase();
        const nameHit = lowerRel.includes(q);
        if (nameHit) {
          const st = await stat(abs).catch(() => null);
          matches.push({ name: basename(abs), relativePath: rel, isDir: false, size: st?.size ?? 0, modifiedAt: st?.mtime.toISOString() ?? '' });
        } else if (/\.(md|txt|json|js|ts|tsx|py|sql|html|css|csv|yaml|yml|xml|log)$/i.test(item.name)) {
          try {
            const head = (await readFile(abs)).subarray(0, 65536).toString('utf8');
            if (head.toLowerCase().includes(q)) {
              const st = await stat(abs);
              matches.push({ name: item.name, relativePath: rel, isDir: false, size: st.size, modifiedAt: st.mtime.toISOString() });
            }
          } catch { /* skip unreadable */ }
        }
      } else if (item.isDirectory()) {
        await walk(abs, depth + 1);
      }
    }
  };
  await walk(fullPath, 0);
  void realRoot;
  return { root, query, matches, scanned, truncated: matches.length >= cap };
}

export const MAX_BATCH_FILES = 32;
const MAX_BATCH_READ_TOTAL_BYTES = 512 * 1024;
const MAX_BATCH_WRITE_TOTAL_BYTES = 2 * 1024 * 1024;

export interface BatchReadItemInput {
  path: string;
  offset?: number;
  maxBytes?: number;
}

export interface BatchReadItemResult {
  path: string;
  ok: boolean;
  size?: number;
  text?: string;
  truncated?: boolean;
  offset?: number;
  nextOffset?: number | null;
  error?: string;
  code?: string;
  note?: string;
}

/** Reads up to 32 files inside the project workspace in one call. Per-file failures are isolated. */
export async function readWorkspaceFilesBatch(
  root: string,
  items: BatchReadItemInput[],
): Promise<{ count: number; okCount: number; failCount: number; totalChars: number; items: BatchReadItemResult[] }> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new DomainError('VALIDATION_FAILED', '批量读取 files 列表不能为空');
  }
  if (items.length > MAX_BATCH_FILES) {
    throw new DomainError('VALIDATION_FAILED', '单次批量读取最多 ' + MAX_BATCH_FILES + ' 个文件（本次传入 ' + items.length + ' 个）');
  }
  const results: BatchReadItemResult[] = [];
  let totalChars = 0;
  let budgetExhausted = false;
  for (const raw of items) {
    const p = String(raw?.path ?? '').trim();
    if (!p) { results.push({ path: String(raw?.path ?? ''), ok: false, error: 'path 不能为空', code: 'EMPTY_PATH' }); continue; }
    if (budgetExhausted) {
      results.push({ path: p, ok: false, error: '本次批量读取总内容已达 512KB 上限，请分批读取剩余文件', code: 'BATCH_READ_BUDGET_EXCEEDED' });
      continue;
    }
    try {
      const perMax = Math.min(256 * 1024, Math.max(1024, Math.min(raw.maxBytes ?? 64 * 1024, MAX_BATCH_READ_TOTAL_BYTES - totalChars)));
      const r = await readWorkspaceFile(root, p, { ...(raw.offset !== undefined ? { offset: raw.offset } : {}), maxBytes: perMax });
      if (r.text.length + totalChars > MAX_BATCH_READ_TOTAL_BYTES) {
        budgetExhausted = true;
        const remaining = Math.max(0, MAX_BATCH_READ_TOTAL_BYTES - totalChars);
        const slice = r.text.slice(0, remaining);
        totalChars += slice.length;
        results.push({ path: r.path, ok: true, size: r.size, text: slice, truncated: true, offset: r.offset, nextOffset: (r.offset ?? 0) + slice.length, ...(r.note ? { note: r.note } : {}), code: 'BATCH_READ_BUDGET_TRUNCATED' });
      } else {
        totalChars += r.text.length;
        results.push({
          path: r.path, ok: true, size: r.size, text: r.text, truncated: r.truncated, offset: r.offset, nextOffset: r.nextOffset,
          ...(r.note ? { note: r.note } : {}),
        });
      }
    } catch (err) {
      results.push({
        path: p, ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof DomainError ? err.code : 'READ_FAILED',
      });
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  return { count: results.length, okCount, failCount: results.length - okCount, totalChars, items: results };
}

export interface BatchWriteItemInput {
  path: string;
  content: string;
  mode?: 'overwrite' | 'append';
}

/** Writes up to 32 files inside the project workspace in one call. Per-file failures are isolated. */
export async function writeWorkspaceFilesBatch(
  root: string,
  items: BatchWriteItemInput[],
): Promise<{ count: number; okCount: number; failCount: number; totalBytes: number; items: Array<{ path: string; ok: boolean; byteSize?: number; mode?: string; error?: string; code?: string }> }> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new DomainError('VALIDATION_FAILED', '批量写入 files 列表不能为空');
  }
  if (items.length > MAX_BATCH_FILES) {
    throw new DomainError('VALIDATION_FAILED', '单次批量写入最多 ' + MAX_BATCH_FILES + ' 个文件（本次传入 ' + items.length + ' 个）');
  }
  let totalBytes = 0;
  const results: Array<{ path: string; ok: boolean; byteSize?: number; mode?: string; error?: string; code?: string }> = [];
  for (const raw of items) {
    const p = String(raw?.path ?? '').trim();
    if (!p) { results.push({ path: String(raw?.path ?? ''), ok: false, error: 'path 不能为空', code: 'EMPTY_PATH' }); continue; }
    const content = String(raw.content ?? '');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (totalBytes + bytes > MAX_BATCH_WRITE_TOTAL_BYTES) {
      results.push({ path: p, ok: false, error: '本次批量写入总字节数超过 2MB 上限，请分批写入', code: 'BATCH_WRITE_BUDGET_EXCEEDED' });
      continue;
    }
    try {
      const mode = raw.mode === 'append' ? 'append' : 'overwrite';
      const r = await writeWorkspaceFile(root, p, content, mode);
      totalBytes += bytes;
      results.push({ path: r.path, ok: true, byteSize: r.byteSize, mode: r.mode });
    } catch (err) {
      results.push({
        path: p, ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof DomainError ? err.code : 'WRITE_FAILED',
      });
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  return { count: results.length, okCount, failCount: results.length - okCount, totalBytes, items: results };
}
