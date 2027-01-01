import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import { requireActor } from '../auth.js';
import { DomainError } from '../domain/errors.js';
import { requireProjectPermission } from '../domain/projects.js';
import {
  analyzeBookCharacters, deleteBook, getBook, importBook, listBookChapters, listBooks, readBookChapters, searchBook,
  type ImportBookInput, type SearchBookInput,
} from '../domain/book-library.js';

const BOOK_BODY_LIMIT = 240 * 1024 * 1024;

function compactObj<T>(obj: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DomainError('VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function numOrUndef(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function registerBookLibraryRoutes(app: FastifyInstance, database: Database, store: MediaStore | undefined): void {
  app.get('/v1/projects/:projectId/books', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { books: await listBooks(database, projectId) };
  });

  app.post('/v1/projects/:projectId/books/import', { bodyLimit: BOOK_BODY_LIMIT }, async (request, reply) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    const body = bodyObject(request.body);
    let bytes: Uint8Array | undefined;
    if (typeof body.contentBase64 === 'string' && body.contentBase64.length > 0) {
      if (!/^[A-Za-z0-9+/\r\n]*={0,2}$/.test(body.contentBase64)) throw new DomainError('VALIDATION_FAILED', 'contentBase64 不是合法的 base64 编码');
      bytes = new Uint8Array(Buffer.from(body.contentBase64, 'base64'));
    }
    const input = compactObj<Parameters<typeof importBook>[3]>({
      projectId,
      bytes,
      text: body.contentText !== undefined ? String(body.contentText ?? '') : undefined,
      fileName: strOrUndef(body.fileName),
      format: strOrUndef(body.format),
      title: strOrUndef(body.title),
      author: strOrUndef(body.author),
      splitMode: body.splitMode === 'auto' || body.splitMode === 'heading' || body.splitMode === 'chars' ? body.splitMode : undefined,
      targetChapterChars: numOrUndef(body.targetChapterChars),
      maxChapterChars: numOrUndef(body.maxChapterChars),
      force: body.force === true,
      fileId: strOrUndef(body.fileId),
      uploadId: strOrUndef(body.uploadId),
      mediaObjectId: strOrUndef(body.mediaObjectId),
      sourceWorkspaceRelPath: strOrUndef(body.sourceWorkspaceRelPath),
      filePath: strOrUndef(body.filePath),
    });
    const result = await importBook(database, store, actor, input);
    reply.code(result.deduplicated ? 200 : 201);
    return result;
  });

  app.get('/v1/projects/:projectId/books/:bookId', async (request) => {
    const actor = requireActor(request);
    const { projectId, bookId } = request.params as { projectId: string; bookId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    return { book: await getBook(database, projectId, bookId) };
  });

  app.delete('/v1/projects/:projectId/books/:bookId', async (request) => {
    const actor = requireActor(request);
    const { projectId, bookId } = request.params as { projectId: string; bookId: string };
    await deleteBook(database, actor, projectId, bookId);
    return { deleted: true, bookId };
  });

  app.get('/v1/projects/:projectId/books/:bookId/chapters', async (request) => {
    const actor = requireActor(request);
    const { projectId, bookId } = request.params as { projectId: string; bookId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const q = request.query as Record<string, unknown>;
    return listBookChapters(database, projectId, compactObj({
      bookId,
      from: numOrUndef(q.from),
      to: numOrUndef(q.to),
      volumeNo: numOrUndef(q.volumeNo),
      titleContains: strOrUndef(q.titleContains),
      offset: numOrUndef(q.offset),
      limit: numOrUndef(q.limit),
      includePreview: q.includePreview !== 'false',
    }));
  });

  app.get('/v1/projects/:projectId/books/:bookId/chapters/:chapterNo', async (request) => {
    const actor = requireActor(request);
    const { projectId, bookId, chapterNo } = request.params as { projectId: string; bookId: string; chapterNo: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const n = Number(chapterNo);
    if (!Number.isInteger(n) || n <= 0) throw new DomainError('VALIDATION_FAILED', 'chapterNo 必须是正整数');
    const res = await readBookChapters(database, projectId, { bookId, chapterNos: [n], maxChars: 200000 });
    const chapters = (res.chapters as Array<{ chapterNo: number; title: string; volumeNo: number; volumeTitle: string; charCount: number; content: string; truncated: boolean }>) ?? [];
    const ch = chapters.find((c) => c.chapterNo === n);
    if (!ch) throw new DomainError('NOT_FOUND', '未找到第 ' + n + ' 章', { chapterNo: n });
    return { book: res.bookId, bookTitle: res.bookTitle, chapterCount: res.chapterCount, chapter: { ...ch, truncated: false } };
  });

  app.post('/v1/projects/:projectId/books/read', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const body = bodyObject(request.body);
    const bookId = strOrUndef(body.bookId);
    if (!bookId) throw new DomainError('VALIDATION_FAILED', 'bookId is required');
    const chapterNos = Array.isArray(body.chapterNos) ? body.chapterNos.map(Number).filter((n) => Number.isFinite(n)) : undefined;
    const chapterSelectors = Array.isArray(body.chapterSelectors) ? body.chapterSelectors.filter((x): x is string => typeof x === 'string') : undefined;
    return readBookChapters(database, projectId, compactObj({
      bookId, chapterNos, chapterSelectors,
      startChapter: numOrUndef(body.startChapter),
      endChapter: numOrUndef(body.endChapter),
      maxChars: numOrUndef(body.maxChars),
    }));
  });

  app.post('/v1/projects/:projectId/books/search', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const body = bodyObject(request.body);
    const input = compactObj<SearchBookInput>({
      projectId,
      bookId: strOrUndef(body.bookId),
      query: body.query !== undefined ? String(body.query) : undefined,
      mode: body.mode === 'keyword' || body.mode === 'boolean' || body.mode === 'regex' || body.mode === 'dialogue' ? body.mode : undefined,
      operator: body.operator === 'and' || body.operator === 'or' ? body.operator : undefined,
      mustTerms: Array.isArray(body.mustTerms) ? body.mustTerms.filter((x): x is string => typeof x === 'string') : undefined,
      excludeTerms: Array.isArray(body.excludeTerms) ? body.excludeTerms.filter((x): x is string => typeof x === 'string') : undefined,
      ignorePunctuation: body.ignorePunctuation !== undefined ? Boolean(body.ignorePunctuation) : undefined,
      caseSensitive: body.caseSensitive !== undefined ? Boolean(body.caseSensitive) : undefined,
      speaker: strOrUndef(body.speaker),
      chapterFrom: numOrUndef(body.chapterFrom),
      chapterTo: numOrUndef(body.chapterTo),
      volumeNo: numOrUndef(body.volumeNo),
      titleContains: strOrUndef(body.titleContains),
      sort: body.sort === 'relevance' || body.sort === 'chapter' ? body.sort : undefined,
      maxResults: numOrUndef(body.maxResults),
      maxSnippetsPerChapter: numOrUndef(body.maxSnippetsPerChapter),
      contextChars: numOrUndef(body.contextChars),
      offset: numOrUndef(body.offset),
    });
    return searchBook(database, input);
  });

  app.post('/v1/projects/:projectId/books/characters', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'read');
    const body = bodyObject(request.body ?? {});
    return analyzeBookCharacters(database, projectId, compactObj({
      bookId: strOrUndef(body.bookId),
      chapterFrom: numOrUndef(body.chapterFrom),
      chapterTo: numOrUndef(body.chapterTo),
      limit: numOrUndef(body.limit),
      minDialogueCount: numOrUndef(body.minDialogueCount),
    }));
  });

  // Character asset creation helper for book character mining panel
  app.post('/v1/projects/:projectId/books/characters/ensure-assets', async (request) => {
    const actor = requireActor(request);
    const { projectId } = request.params as { projectId: string };
    await requireProjectPermission(database, actor, projectId, 'content_write');
    const body = bodyObject(request.body);
    const names = Array.isArray(body.names) ? body.names.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim()).slice(0, 80) : [];
    if (names.length === 0) throw new DomainError('VALIDATION_FAILED', 'names 数组不能为空');
    const { createAsset, listAssets } = await import('../domain/content.js');
    const existing = await listAssets(database, projectId, { kind: 'character' });
    const created: Array<{ name: string; assetId: string; created: boolean }> = [];
    for (const name of names) {
      const found = existing.find((c) => c.name === name);
      if (found) created.push({ name, assetId: found.id, created: false });
      else {
        const a = await createAsset(database, actor, { projectId, kind: 'character', name });
        existing.push(a);
        created.push({ name, assetId: a.id, created: true });
      }
    }
    return { items: created };
  });
}
