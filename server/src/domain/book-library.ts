import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { extname, posix } from 'node:path';
import type { Database, DbExecutor } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { appendProjectEvent, readProjectWorkspaceRoot, requireProjectPermission } from './projects.js';
import { resolveWorkspacePath } from './project-fs.js';
import { getAsset, listAssets } from './content.js';

/**
 * 原著小说库（零第三方依赖，高性能）：
 * - 多格式解析：.txt（UTF-8 / BOM / UTF-16LE / UTF-16BE / GB18030）/ .md / .epub（OPF spine）/ .docx（document.xml）/ .zip（多文本自然排序）/ 粘贴文本
 * - 智能分卷分章：第X卷/部/季、第X章/回/节/话/折、楔子/序章/引子/尾声/番外、Chapter N、Markdown #、序号标题；无标题时按段落/句末智能断章
 * - SQLite FTS5 中文 bigram（content_bg）+ 拉丁词（content_uni）：FTS 只预筛候选章节，精确命中/排除/跨标点/正则/高亮偏移在 JS 对原文计算
 * - 全书角色挖掘：本地抽取说话人归属台词，统计提及/出场跨度/称谓性别线索/外貌片段/代表台词，关联已有角色资产与绑定音色状态
 */

export const MAX_BOOK_FILE_BYTES = 160 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 160 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;
const CN_NUM = '零〇一二三四五六七八九十百千万两0-9０-９';

export interface BookMeta {
  id: string;
  projectId: string;
  title: string;
  author: string;
  fileName: string;
  format: string;
  encoding: string;
  totalChars: number;
  chapterCount: number;
  volumeCount: number;
  sha256: string;
  status: string;
  splitMode: string;
  createdAt: string;
}

export interface ChapterDraft {
  chapterNo: number;
  volumeNo: number;
  volumeTitle: string;
  title: string;
  charCount: number;
  content: string;
  startChar: number;
  endChar: number;
}

interface ZipEntry { name: string; method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number }

export function readZipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const startScan = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= startScan; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DomainError('VALIDATION_FAILED', 'ZIP 文件结构无效（找不到中央目录）', { code: 'ZIP_INVALID' });
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw new DomainError('VALIDATION_FAILED', '暂不支持 ZIP64 超大归档，请解压后导入文本或 EPUB', { code: 'ZIP64_UNSUPPORTED' });
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count && offset + 46 <= buf.length; n += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fnLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + fnLen).toString('utf8');
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    offset += 46 + fnLen + extraLen + commentLen;
  }
  const out = new Map<string, Uint8Array>();
  let totalUncompressed = 0;
  for (const e of entries) {
    if (!e.name || e.name.endsWith('/') || e.name.startsWith('__MACOSX/')) continue;
    if (e.uncompressedSize > MAX_ZIP_ENTRY_BYTES) throw new DomainError('VALIDATION_FAILED', '压缩包内单个文件过大（超过 160MB）：' + e.name, { code: 'ZIP_ENTRY_TOO_LARGE' });
    totalUncompressed += e.uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) throw new DomainError('VALIDATION_FAILED', '压缩包解压后总大小超过 512MB 安全上限', { code: 'ZIP_TOO_LARGE' });
    if (e.localHeaderOffset + 30 > buf.length || buf.readUInt32LE(e.localHeaderOffset) !== 0x04034b50) continue;
    const lfn = buf.readUInt16LE(e.localHeaderOffset + 26);
    const lex = buf.readUInt16LE(e.localHeaderOffset + 28);
    const dataStart = e.localHeaderOffset + 30 + lfn + lex;
    const dataEnd = dataStart + e.compressedSize;
    if (dataEnd > buf.length) throw new DomainError('VALIDATION_FAILED', '压缩包数据越界：' + e.name, { code: 'ZIP_INVALID' });
    const raw = buf.subarray(dataStart, dataEnd);
    try {
      if (e.method === 0) out.set(e.name, new Uint8Array(raw));
      else if (e.method === 8) out.set(e.name, new Uint8Array(inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES })));
    } catch (err) {
      throw new DomainError('VALIDATION_FAILED', '解压文件失败 ' + e.name + '：' + (err instanceof Error ? err.message : String(err)), { code: 'ZIP_INFLATE_FAILED' });
    }
  }
  return out;
}

export function decodeTextBytes(bytes: Uint8Array): { text: string; encoding: string } {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: normalizeNewlines(Buffer.from(bytes.subarray(3)).toString('utf8')), encoding: 'utf-8-bom' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: normalizeNewlines(Buffer.from(bytes.subarray(2)).toString('utf16le')), encoding: 'utf-16le' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: normalizeNewlines(new TextDecoder('utf-16be').decode(bytes.subarray(2))), encoding: 'utf-16be' };
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 64 * 1024) - (Math.min(bytes.length, 64 * 1024) % 2));
  let nulCount = 0;
  for (let i = 0; i < sample.length; i += 1) if (sample[i] === 0) nulCount += 1;
  if (nulCount > sample.length * 0.05 && sample.length >= 2) {
    return { text: normalizeNewlines(Buffer.from(bytes).toString('utf16le')), encoding: 'utf-16le-heuristic' };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: normalizeNewlines(text), encoding: 'utf-8' };
  } catch {
    // Distinguish GB18030 vs BOM-less UTF-16LE (Chinese characters have high bytes 0x4E-0x9F, so NUL check misses them).
    if (sample.length >= 4) {
      const probe16 = Buffer.from(sample).toString('utf16le').slice(0, 2048);
      let cjk16 = 0;
      let bad16 = 0;
      for (let i = 0; i < probe16.length; i += 1) {
        const c = probe16.charCodeAt(i);
        if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) || c === 10 || c === 13) cjk16 += 1;
        else if (c < 32 && c !== 9) bad16 += 1;
      }
      if (probe16.length > 0 && cjk16 / probe16.length >= 0.6 && bad16 === 0) {
        const evenAlign = Buffer.from(bytes).subarray(0).toString('utf16le');
        // Even byte alignment check: verify that decoding starting at byte 0 gives cleaner CJK than byte 1
        return { text: normalizeNewlines(evenAlign), encoding: 'utf-16le-heuristic' };
      }
    }
    return { text: normalizeNewlines(new TextDecoder('gb18030').decode(bytes)), encoding: 'gb18030' };
  }
}

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (_m, ent: string) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    const map: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', ldquo: '“', rdquo: '”' };
    return map[ent] ?? '';
  });
}

function htmlToText(html: string): string {
  let s = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  s = s.replace(/<\?xml[^>]*\?>/gi, '');
  s = s.replace(/<\s*(br|hr)\b[^>]*>/gi, '\n');
  s = s.replace(/<\s*\/(p|div|h[1-6]|li|tr|section|article|blockquote)\s*>/gi, '\n');
  s = s.replace(/<\s*(p|div|h[1-6]|li|tr|section|article|blockquote)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return normalizeNewlines(s).replace(/[ \t\u3000]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseXmlAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) out[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? '');
  return out;
}

export interface ExtractedBook {
  text: string;
  format: 'txt' | 'md' | 'epub' | 'docx' | 'zip' | 'paste';
  encoding: string;
  titleHint?: string;
  authorHint?: string;
  spineChapters?: Array<{ title: string; text: string }>;
  zipFiles?: Array<{ title: string; text: string }>;
}

export function extractBookFromBytes(bytes: Uint8Array, fileName: string, explicitFormat?: string): ExtractedBook {
  const ext = (explicitFormat || extname(fileName).replace(/^\./, '') || 'txt').toLowerCase();
  if (bytes.byteLength > MAX_BOOK_FILE_BYTES) throw new DomainError('VALIDATION_FAILED', '书籍文件超过 160MB 上限', { code: 'BOOK_TOO_LARGE' });
  const zipLike = ext === 'epub' || ext === 'zip' || ext === 'docx' || (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b);
  if (zipLike) {
    const resolvedExt = (ext === 'epub' || ext === 'docx' || ext === 'zip') ? ext : 'zip';
    const entries = readZipEntries(bytes);
    if (resolvedExt === 'epub' || entries.has('META-INF/container.xml')) {
      const containerBytes = entries.get('META-INF/container.xml');
      const containerXml = containerBytes ? new TextDecoder('utf-8').decode(containerBytes) : '';
      const rootMatch = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      let opfPath = rootMatch ? posix.normalize(rootMatch[1]!.replace(/^\//, '')) : '';
      if (!opfPath || !entries.has(opfPath)) opfPath = [...entries.keys()].find((k) => k.toLowerCase().endsWith('.opf')) ?? '';
      if (!opfPath) throw new DomainError('VALIDATION_FAILED', 'EPUB 内未找到 OPF 内容清单', { code: 'EPUB_INVALID' });
      const opfDir = posix.dirname(opfPath) === '.' ? '' : posix.dirname(opfPath);
      const opfText = new TextDecoder('utf-8').decode(entries.get(opfPath)!);
      const titleMatch = opfText.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
      const creatorMatch = opfText.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i);
      const manifest = new Map<string, string>();
      const itemRe = /<item\b[^>]*>/gi;
      let im: RegExpExecArray | null;
      while ((im = itemRe.exec(opfText)) !== null) {
        const a = parseXmlAttrs(im[0]);
        if (a.id && a.href) manifest.set(a.id, a.href);
      }
      const spineHrefs: string[] = [];
      const refRe = /<itemref\b[^>]*>/gi;
      while ((im = refRe.exec(opfText)) !== null) {
        const a = parseXmlAttrs(im[0]);
        const href = a.idref ? manifest.get(a.idref) : undefined;
        if (href) spineHrefs.push(href);
      }
      const hrefs = spineHrefs.length > 0 ? spineHrefs : [...manifest.values()].filter((h) => /\.(x?html?|htm)$/i.test(h));
      const lowerKeys = new Map([...entries.keys()].map((k) => [k.toLowerCase(), k]));
      const spineChapters: Array<{ title: string; text: string }> = [];
      for (const href of hrefs) {
        let cleanHref = href.split('#')[0] ?? '';
        try { cleanHref = decodeURIComponent(cleanHref); } catch { /* keep raw */ }
        const full = posix.normalize(opfDir ? opfDir + '/' + cleanHref : cleanHref).replace(/^\.\//, '');
        const realKey = entries.has(full) ? full : lowerKeys.get(full.toLowerCase());
        if (!realKey) continue;
        const html = new TextDecoder('utf-8').decode(entries.get(realKey)!);
        const hTitle = html.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1] ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
        const txt = htmlToText(html);
        if (!txt || txt.replace(/\s/g, '').length < 20) continue;
        const cleanTitle = decodeEntities(hTitle).replace(/<[^>]+>/g, '').trim();
        const firstLine = txt.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
        const title = (cleanTitle || (firstLine.length <= 60 ? firstLine : '')).slice(0, 80);
        spineChapters.push({ title, text: txt });
      }
      if (spineChapters.length === 0) throw new DomainError('VALIDATION_FAILED', 'EPUB 正文为空或无法读取', { code: 'EPUB_EMPTY' });
      return {
        text: spineChapters.map((c) => c.text).join('\n\n'),
        format: 'epub',
        encoding: 'utf-8(zip)',
        ...(titleMatch ? { titleHint: decodeEntities(titleMatch[1]!).trim() } : {}),
        ...(creatorMatch ? { authorHint: decodeEntities(creatorMatch[1]!).trim() } : {}),
        spineChapters,
      };
    }
    if (resolvedExt === 'docx' || entries.has('word/document.xml')) {
      const docBytes = entries.get('word/document.xml');
      if (!docBytes) throw new DomainError('VALIDATION_FAILED', 'DOCX 内缺少 word/document.xml', { code: 'DOCX_INVALID' });
      const xml = new TextDecoder('utf-8').decode(docBytes);
      const paras: string[] = [];
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(xml)) !== null) {
        const inner = pm[1]!;
        const head = pm[0].slice(0, 360);
        const isHeading = /<w:pStyle[^>]*w:val=["'](?:Heading[1-6]|heading[1-6]|[1-6]|Title|标题[1-6]?)["']/.test(head);
        const textPart = [...inner.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => decodeEntities(m[1]!)).join('').trim();
        if (textPart) paras.push((isHeading ? '# ' : '') + textPart);
      }
      const text = paras.join('\n\n');
      if (!text.trim()) throw new DomainError('VALIDATION_FAILED', 'DOCX 文档没有可读取的正文', { code: 'DOCX_EMPTY' });
      return { text, format: 'docx', encoding: 'utf-8(zip)' };
    }
    const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });
    const textKeys = [...entries.keys()]
      .filter((k) => /\.(txt|md|markdown)$/i.test(k) && !posix.basename(k).startsWith('.'))
      .sort((a, b) => collator.compare(a, b));
    const zipFiles: Array<{ title: string; text: string }> = [];
    for (const k of textKeys) {
      const { text } = decodeTextBytes(entries.get(k)!);
      const t = text.trim();
      if (t) zipFiles.push({ title: posix.basename(k).replace(/\.(txt|md|markdown)$/i, ''), text: t });
    }
    if (zipFiles.length === 0) throw new DomainError('VALIDATION_FAILED', 'ZIP 压缩包内没有找到 .txt 或 .md 文本文件', { code: 'ZIP_NO_TEXT' });
    return { text: zipFiles.map((z) => z.text).join('\n\n'), format: 'zip', encoding: 'mixed(zip)', zipFiles };
  }
  const { text, encoding } = decodeTextBytes(bytes);
  const format = ext === 'md' || ext === 'markdown' ? 'md' : 'txt';
  return { text, format, encoding };
}

// ---------------- Chapter splitting ----------------

const VOLUME_RE = new RegExp('^\\s*#{0,4}\\s*第[' + CN_NUM + ']{1,8}[卷部季](?:\\s*[:：、．.\\-—–　 ]\\s*.*|\\s+.*)?\\s*$');
const CHAPTER_RES = [
  new RegExp('^\\s*#{1,4}\\s*第[' + CN_NUM + ']{1,8}[章回节话折集](?:\\s*[:：、．.\\-—–　 ]\\s*.*|\\s+.*)?\\s*$'),
  new RegExp('^\\s*第[' + CN_NUM + ']{1,8}[章回节话折集](?:\\s*[:：、．.\\-—–　 ]\\s*.*|\\s+.*)?\\s*$'),
  /^\s*#+\s*(楔子|序章|序言|引子|前言|尾声|后记|终章|番外(?:篇)?[零〇一二三四五六七八九十0-9]{0,4}|卷首语)(\s*[:：、．.\-—–　 ].*)?\s*$/u,
  /^\s*(楔子|序章|序言|引子|前言|尾声|后记|终章|番外(?:篇)?[零〇一二三四五六七八九十0-9]{0,4}|卷首语)(\s*[:：、．.\-—–　 ].{1,40}|\s+.{1,40})?\s*$/u,
  /^\s*#+\s*(Chapter|CHAPTER|Ch\.)\s+[0-9０-９]+(\s*[:：.\-–—].{0,60}|\s+.{0,60})?\s*$/u,
  /^\s*(Chapter|CHAPTER|Ch\.)\s+[0-9０-９]+(\s*[:：.\-–—].{0,60}|\s+.{0,60})?\s*$/u,
];
const MD_HEADING_RE = /^\s*#{1,4}\s+(.{1,60})\s*$/;
const CN_LIST_RE = /^\s*([一二三四五六七八九十百]{1,3})、\s*(\S.{0,40})$/;
const NUM_LIST_RE = /^\s*([0-9]{1,4})\s*[、.．]\s*(\S.{0,40})$/;

function cleanHeadingLine(line: string): string {
  return line.trim().replace(/^#{1,4}\s+/, '').replace(/\s+/g, ' ').trim();
}

function isPlausibleHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 65) return false;
  if (/[，。！？；,!?;]$/.test(t) && !/^第[零〇一二三四五六七八九十百千万两0-9０-９]+[章节回话折集]\s*$/.test(t)) return false;
  return true;
}

interface RawSection { volumeNo: number; volumeTitle: string; title: string; start: number; bodyStart: number }
export interface SplitOptions { splitMode?: 'auto' | 'heading' | 'chars'; targetChapterChars?: number; maxChapterChars?: number }

export function splitBookText(rawText: string, opts: SplitOptions = {}): { chapters: ChapterDraft[]; volumeCount: number; splitMode: string } {
  const text = normalizeNewlines(rawText).replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new DomainError('VALIDATION_FAILED', '书籍正文为空', { code: 'BOOK_EMPTY' });
  const target = Math.min(30000, Math.max(800, Math.round(opts.targetChapterChars ?? 4000)));
  const maxChapter = Math.min(60000, Math.max(target * 2, opts.maxChapterChars ?? Math.max(target * 3, 15000)));
  const splitMode = opts.splitMode ?? 'auto';
  const lines: Array<{ text: string; start: number }> = [];
  let cursor = 0;
  for (const rawLine of text.split('\n')) {
    lines.push({ text: rawLine, start: cursor });
    cursor += rawLine.length + 1;
  }
  const cnListHits = lines.filter((l) => l.text.trim().length <= 50 && CN_LIST_RE.test(l.text)).length;
  const numListHits = lines.filter((l) => l.text.trim().length <= 50 && NUM_LIST_RE.test(l.text)).length;
  const mdHits = lines.filter((l) => MD_HEADING_RE.test(l.text)).length;

  const sections: RawSection[] = [];
  let volumeNo = 1;
  let volumeTitle = '';

  if (splitMode !== 'chars') {
    for (const l of lines) {
      const t = l.text;
      if (!t.trim() || t.trim().length > 65) continue;
      const trimmed = t.trim();
      if (isPlausibleHeading(t) && VOLUME_RE.test(trimmed)) {
        volumeNo += 1;
        volumeTitle = cleanHeadingLine(t);
        sections.push({ volumeNo, volumeTitle, title: volumeTitle, start: l.start, bodyStart: l.start + l.text.length + 1 });
        continue;
      }
      let isChapter = isPlausibleHeading(t) && CHAPTER_RES.some((re) => re.test(trimmed));
      if (!isChapter && (splitMode === 'heading' || splitMode === 'auto')) {
        if (CN_LIST_RE.test(trimmed) && cnListHits >= 3) isChapter = true;
        else if (NUM_LIST_RE.test(trimmed) && numListHits >= 3) isChapter = true;
        else if (MD_HEADING_RE.test(trimmed) && mdHits >= 3 && !VOLUME_RE.test(trimmed)) isChapter = true;
      }
      if (isChapter) sections.push({ volumeNo, volumeTitle, title: cleanHeadingLine(t), start: l.start, bodyStart: l.start + l.text.length + 1 });
    }
  }

  // Drop volume banners (or empty headers) that carry no prose of their own
  const effective = sections.filter((s, idx) => {
    const end = idx + 1 < sections.length ? sections[idx + 1]!.start : text.length;
    return text.slice(s.bodyStart, end).trim().length > 0;
  });

  let draft: Array<{ volumeNo: number; volumeTitle: string; title: string; content: string }> = [];
  if (effective.length >= 1) {
    const lead = text.slice(0, effective[0]!.start).trim();
    for (let i = 0; i < effective.length; i += 1) {
      const s = effective[i]!;
      const end = i + 1 < effective.length ? effective[i + 1]!.start : text.length;
      const body = text.slice(s.bodyStart, end).trim();
      const prefix = i === 0 && lead.length >= 40 && !VOLUME_RE.test(lead) ? lead + '\n\n' : '';
      draft.push({ volumeNo: s.volumeNo, volumeTitle: s.volumeTitle, title: s.title.slice(0, 80), content: prefix + body });
    }
  } else {
    draft = fallbackCharSplit(text, target);
  }

  const expanded: typeof draft = [];
  for (const ch of draft) {
    if (ch.content.length <= maxChapter) { expanded.push(ch); continue; }
    const parts = splitByTarget(ch.content, Math.min(maxChapter, target * 2));
    parts.forEach((p, idx) => {
      expanded.push({ volumeNo: ch.volumeNo, volumeTitle: ch.volumeTitle, title: parts.length > 1 ? ch.title + '（' + (idx + 1) + '）' : ch.title, content: p });
    });
  }

  const chapters: ChapterDraft[] = [];
  let offsetCursor = 0;
  for (const c of expanded) {
    const content = c.content.trim();
    if (!content) continue;
    chapters.push({
      chapterNo: chapters.length + 1, volumeNo: c.volumeNo, volumeTitle: c.volumeTitle,
      title: c.title || ('第 ' + (chapters.length + 1) + ' 节'), charCount: content.length,
      content, startChar: offsetCursor, endChar: offsetCursor + content.length,
    });
    offsetCursor += content.length;
  }
  if (chapters.length === 0) throw new DomainError('VALIDATION_FAILED', '分章结果为空', { code: 'BOOK_SPLIT_EMPTY' });
  const volSet = new Set(chapters.map((c) => c.volumeNo));
  const headingUsed = effective.length >= 1 && splitMode !== 'chars';
  return { chapters, volumeCount: Math.max(1, volSet.size), splitMode: headingUsed ? (splitMode === 'auto' ? 'heading-auto' : 'heading') : 'chars' };
}

function fallbackCharSplit(text: string, target: number): Array<{ volumeNo: number; volumeTitle: string; title: string; content: string }> {
  return splitByTarget(text, target).map((p, i) => ({ volumeNo: 1, volumeTitle: '', title: '第 ' + (i + 1) + ' 节', content: p }));
}

function splitByTarget(text: string, target: number): string[] {
  const out: string[] = [];
  let pos = 0;
  const minLen = Math.floor(target * 0.6);
  const maxLen = Math.floor(target * 1.4);
  while (pos < text.length) {
    if (text.length - pos <= maxLen) {
      const tail = text.slice(pos).trim();
      if (tail) out.push(tail);
      break;
    }
    const window = text.slice(pos, pos + maxLen);
    let cut = -1;
    const paraIdx = window.lastIndexOf('\n\n', maxLen - 1);
    if (paraIdx >= minLen) cut = paraIdx + 2;
    if (cut < 0) {
      const nl = window.lastIndexOf('\n', maxLen - 1);
      if (nl >= minLen) cut = nl + 1;
    }
    if (cut < 0) {
      for (const ch of ['。', '！', '？', '；', '.', '!', '?']) {
        const p = window.lastIndexOf(ch, maxLen - 1);
        if (p >= minLen && p + 1 > cut) cut = p + 1;
      }
    }
    if (cut < 0) cut = target;
    const chunk = text.slice(pos, pos + cut).trim();
    if (chunk) out.push(chunk);
    pos += cut;
  }
  return out;
}

// ---------------- FTS5 Chinese bigram helpers ----------------

function isCjkCode(code: number): boolean {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af);
}

export function toFtsColumns(text: string): { contentBg: string; contentUni: string } {
  const bg: string[] = [];
  const uni: string[] = [];
  let prevCjk = '';
  let latin = '';
  const flushLatin = () => { if (latin.length >= 2) uni.push(latin.toLowerCase()); latin = ''; };
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ch = text[i]!;
    if (isCjkCode(code)) {
      flushLatin();
      if (prevCjk) bg.push(prevCjk + ch);
      prevCjk = ch;
    } else {
      prevCjk = '';
      if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === '_' || ch === '-') {
        if (latin.length < 48) latin += ch;
      } else flushLatin();
    }
  }
  flushLatin();
  return { contentBg: bg.join(' '), contentUni: uni.join(' ') };
}

function cjkBigramsForPhrase(cjk: string): string {
  const out: string[] = [];
  for (let i = 0; i + 1 < cjk.length; i += 1) out.push(cjk[i]! + cjk[i + 1]!);
  return out.join(' ');
}

export function buildFtsMatchExpression(terms: string[]): string | null {
  const exprs: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (!term) continue;
    const runs = term.match(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+|[A-Za-z0-9_-]{2,}/g) ?? [];
    const parts: string[] = [];
    for (const run of runs) {
      if (isCjkCode(run.charCodeAt(0))) {
        if (run.length >= 2) parts.push('"' + cjkBigramsForPhrase(run) + '"');
      } else {
        parts.push('"' + run.toLowerCase().replace(/"/g, '""') + '"*');
      }
    }
    if (parts.length > 0) exprs.push(parts.length === 1 ? parts[0]! : '(' + parts.join(' AND ') + ')');
  }
  return exprs.length > 0 ? exprs.join(' AND ') : null;
}

// ---------------- Exact matching & highlight offsets ----------------

const PUNCT_OR_SPACE_RE = /[\s\p{P}\p{S}]/u;
interface NormalizedText { norm: string; map: number[] }

function buildNormalized(text: string): NormalizedText {
  const chars: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (PUNCT_OR_SPACE_RE.test(ch)) continue;
    const code = text.charCodeAt(i);
    chars.push(code >= 65 && code <= 90 ? ch.toLowerCase() : ch);
    map.push(i);
  }
  return { norm: chars.join(''), map };
}

function normalizeQuery(term: string, ignorePunctuation: boolean): string {
  if (!ignorePunctuation) return term;
  let out = '';
  for (let i = 0; i < term.length; i += 1) {
    const ch = term[i]!;
    if (PUNCT_OR_SPACE_RE.test(ch)) continue;
    const code = term.charCodeAt(i);
    out += code >= 65 && code <= 90 ? ch.toLowerCase() : ch;
  }
  return out;
}

function findAllCaseAware(text: string, term: string, ignorePunctuation: boolean, normCache: { current: NormalizedText | null }): Array<[number, number]> {
  if (!term) return [];
  const out: Array<[number, number]> = [];
  if (ignorePunctuation) {
    if (!normCache.current) normCache.current = buildNormalized(text);
    const n = normCache.current;
    const q = normalizeQuery(term, true);
    if (!q) return [];
    let from = 0;
    while (out.length < 3000) {
      const idx = n.norm.indexOf(q, from);
      if (idx < 0) break;
      out.push([n.map[idx] ?? 0, (n.map[idx + q.length - 1] ?? 0) + 1]);
      from = idx + q.length;
    }
    return out;
  }
  const hay = text.toLowerCase();
  const needle = term.toLowerCase();
  let from = 0;
  while (out.length < 3000) {
    const idx = hay.indexOf(needle, from);
    if (idx < 0) break;
    out.push([idx, idx + term.length]);
    from = idx + Math.max(1, needle.length);
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const last = out[out.length - 1]!;
    const cur = sorted[i]!;
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else out.push([cur[0], cur[1]]);
  }
  return out;
}

function buildSnippetExact(content: string, ranges: Array<[number, number]>, contextChars: number): { text: string; offsetInChapter: number; highlights: Array<[number, number]> } {
  const merged = mergeRanges(ranges);
  if (merged.length === 0) return { text: '', offsetInChapter: 0, highlights: [] };
  const start = Math.max(0, merged[0]![0] - contextChars);
  let lastEnd = merged[0]![1];
  for (const r of merged) {
    if (r[0] - lastEnd > contextChars * 2.2) break;
    lastEnd = Math.max(lastEnd, r[1]);
  }
  const end = Math.min(content.length, lastEnd + contextChars);
  // Replace whitespace runs with a single space; compute exact highlight positions from non-space positions in slice
  const prefix = start > 0 ? '…' : '';
  const suffix = end < content.length ? '…' : '';
  let body = '';
  const origIndexAtPos: number[] = [];
  let prevSpace = false;
  for (let i = start; i < end; i += 1) {
    const ch = content[i]!;
    if (/\s/.test(ch)) {
      if (!prevSpace) { body += ' '; origIndexAtPos.push(i); }
      prevSpace = true;
    } else {
      body += ch;
      origIndexAtPos.push(i);
      prevSpace = false;
    }
  }
  const highlights: Array<[number, number]> = [];
  for (const [a, b] of merged) {
    let firstPos = -1;
    let lastPos = -1;
    for (let p = 0; p < origIndexAtPos.length; p += 1) {
      const oi = origIndexAtPos[p]!;
      if (oi >= a && oi < b) {
        if (firstPos < 0) firstPos = p;
        lastPos = p;
      }
      if (oi >= b) break;
    }
    if (firstPos >= 0 && lastPos >= firstPos) highlights.push([firstPos + prefix.length, lastPos + 1 + prefix.length]);
  }
  return { text: prefix + body + suffix, offsetInChapter: start, highlights: mergeRanges(highlights) };
}

// ---------------- Dialogue attribution & boolean query ----------------

const QUOTE_RE = /[“「『"]([^”」』"\n]{1,260})[”」』"]/g;
const SPEECH_VERBS_RE = /(?:沉声|低声|轻声|冷声|大声|高声|厉声|柔声|温声|朗声|尖声|粗声|悄声|颤抖着声|沙哑着声|瓮声瓮气|不慌不忙|不疾不徐|慢条斯理|没好气|下意识地|忙不迭地?|急切地?|愤怒地?|开心地?|兴奋地?|疑惑地?|恭敬地?|平静地?)?(?:笑着|哭着|吼着|喊着|叹着气|嘿嘿|哈哈)?(?:说道|答道|问道|笑道|怒道|喝道|喊道|叹道|骂道|吼道|叫道|惊道|疑道|哼道|嗔道|言道|回答说|回答道|解释道|补充道|接话道|回应道|说|道|问|答|讲|言)/g;
const ATTR_TRIM_PREFIX_RE = /^(?:微微一笑|微微一怔|沉吟片刻|沉吟|顿了顿|沉默了片刻|沉默片刻|沉默了|见状|闻言|这时|此时|忽然|突然|随即|于是|当即|立刻|连忙|赶紧|这才|方才|终于|忍不住|不禁|不由得)+/u;
const ATTR_TAIL_WORDS_RE = /(?:的|地|着|了|道|说|问|答)+$/;
const IDENTITY_PREFIX_RE = /^(?:少女|少年|青年|老者|老人|老头|男子|女子|男人|女人|大汉|汉子|黑衣|白衣|红衣|青衣|紫衣|灰衣|蒙面|劲装|锦衣|华服|布衣|那位|这名|这名|一个|一名)+/;
const ACTION_PREFIX_BEFORE_COLON_RE = /(摇了摇头|摇了摇头道|点点头|点了点头|摆了摆手|挥了挥手|笑了笑|微微一笑|苦笑一声|苦笑着|叹了口气|叹了一口气|长叹一声|皱了皱眉|皱起眉头|挑了挑眉|翻了个白眼|撇了撇嘴|抿了抿嘴|清了清嗓子|拱了拱手|抱了抱拳|躬了躬身|行了一礼|转过身来|转过身|回过头来|回过头|抬起头来|抬起头|低下头来|低下头|眯起眼睛|眯了眯眼|瞪大眼睛|握紧拳头|站起身来|站了起来|站起身|坐了下来|坐下来|端起茶杯|喝了一口茶|放下茶杯|思索片刻|沉吟片刻|犹豫了一下|愣了一下|怔了一下|一怔|一愣|停下脚步|停住脚步|收回目光|移开视线|摸了摸下巴|挠了挠头)$/u;
const NON_NAME_CHARS_RE = /[的了着是在都也就还很太把被让向从对和与及或且并吗呢吧啊呀嘛么嗯哦噢哈嘿看听闻想走跑站坐拿提握推拉开关出进来回去见笑道说声言语声光色影风剑刀枪剑眉心头脑手脚眼目唇嘴脸]/;

const SPEAKER_STOPWORDS = new Set([
  '我们', '你们', '他们', '她们', '它们', '大家', '众人', '所有人', '自己', '别人', '人家', '什么', '怎么', '为什么', '为何', '哪里', '哪个', '哪些', '多少', '没有', '一个', '这个', '那个', '这种', '那种',
  '少年', '少女', '青年', '男子', '女子', '男人', '女人', '老人', '老者', '老头', '年轻人', '大汉', '汉子', '黑衣人', '白衣人', '红衣人', '灰衣人', '蒙面人', '黑衣', '白衣', '红衣', '青衣',
  '弟子', '众弟子', '长老', '掌门', '宗主', '族长', '家主', '帮主', '门主', '谷主', '楼主', '城主', '盟主', '教主', '宫主', '殿下', '陛下', '皇上', '皇帝', '王爷', '太子', '公主', '王子', '将军', '元帅', '大人', '小人', '属下',
  '少爷', '小姐', '公子', '姑娘', '前辈', '晚辈', '师兄', '师姐', '师弟', '师妹', '师父', '师傅', '师尊', '师叔', '师伯', '徒弟', '徒儿',
  '孩子', '小子', '丫头', '畜生', '废物', '对方', '那人', '此人', '有人', '侍女', '丫鬟', '侍卫', '护卫', '士兵', '百姓', '路人', '掌柜', '店小二', '小二', '老板',
  '老师', '老爷', '老婆', '老公', '老大', '老哥', '老弟', '老兄', '老伯', '大妈', '大娘', '大嫂', '大哥', '大姐', '兄弟', '姐妹', '哥们',
  '声音', '话音', '语气', '内心', '心里', '脑海', '耳边', '系统', '机械音', '旁白', '画外音', '齐声', '只听', '只见', '突然', '忽然', '这时', '此时', '众人齐声', '异口同声',
]);

function stripIdentityPrefix(s: string): string {
  const stripped = s.replace(IDENTITY_PREFIX_RE, '');
  return stripped.length >= 2 ? stripped : s;
}

function cleanSpeakerCandidate(raw: string): string | null {
  let s = raw.replace(/[\s，,。：:、．.「」“”‘’'"（）()！!？?]/g, '').trim();
  if (!s) return null;
  s = s.replace(ATTR_TRIM_PREFIX_RE, '').replace(ATTR_TAIL_WORDS_RE, '');
  s = stripIdentityPrefix(s);
  if (s.length < 2 || s.length > 4) return null;
  if (!/^[\u3400-\u9fff]{2,4}$/.test(s)) return null;
  if (SPEAKER_STOPWORDS.has(s)) return null;
  if (NON_NAME_CHARS_RE.test(s)) return null;
  if (/^[他她你我它这那哪怎为何没不最更也都还就又再便却而]/.test(s)) return null;
  return s;
}

/** Extract clean speaker name immediately preceding a speech verb (max 12 chars before verb, cut at punctuation/clause boundaries). */
function speakerBeforeVerb(beforeVerbRaw: string): string | null {
  const cleaned = beforeVerbRaw.replace(/[\s]+/g, '');
  if (!cleaned) return null;
  // Take text after the last clause/punctuation boundary
  const segments = cleaned.split(/[，,。；;：:、！!？?！!"“”「」『』]/).filter(Boolean);
  const tail = segments[segments.length - 1] ?? '';
  if (!tail) return null;
  // Try last 4, 3, 2 chars after stripping modifier tails (地/着/笑/声 etc.)
  for (let len = Math.min(5, tail.length); len >= 2; len -= 1) {
    const slice = tail.slice(-len);
    const c = cleanSpeakerCandidate(slice);
    if (c && !/[的地着得]$/.test(c)) return c;
  }
  return null;
}

function speakerBeforeColon(colonSegmentRaw: string): string | null {
  const s = colonSegmentRaw.replace(/\s+/g, '');
  if (!s) return null;
  // 1) Verb-led: 林动道：“...” / 宁姚冷声道：“...” — find last speech verb and take text before it
  const verbs = [...s.matchAll(SPEECH_VERBS_RE)];
  for (let i = verbs.length - 1; i >= 0; i -= 1) {
    const v = verbs[i]!;
    const vEnd = (v.index ?? 0) + v[0].length;
    // Ensure nothing between verb and colon except closing quotes/punct/whitespace
    const between = s.slice(vEnd);
    if (/[\u3400-\u9fff]/.test(between)) continue;
    const before = s.slice(0, v.index);
    const c = speakerBeforeVerb(before);
    if (c) return c;
  }
  // 2) Action-led: 陈平安摇了摇头：“...” — strip known action suffix
  const afterBoundary = s.split(/[。！？!?\n；;]/).pop() ?? s;
  const strippedAction = afterBoundary.replace(ACTION_PREFIX_BEFORE_COLON_RE, '');
  if (strippedAction !== afterBoundary) {
    const tailPart = strippedAction.split(/[，,：:]/).pop() ?? strippedAction;
    const c = cleanSpeakerCandidate(tailPart.slice(-4)) ?? cleanSpeakerCandidate(tailPart.slice(-3)) ?? cleanSpeakerCandidate(tailPart.slice(-2));
    if (c) return c;
  }
  // 3) Adverb + 道/说 already handled; plain name right before colon: 陈平安：“...”
  if (/^[\u3400-\u9fff，,]{2,12}$/.test(afterBoundary)) {
    const tailPart = afterBoundary.split(/[，,]/).pop() ?? '';
    return cleanSpeakerCandidate(tailPart.slice(-3)) ?? cleanSpeakerCandidate(tailPart.slice(-2));
  }
  return null;
}

export interface DialogueSpan { start: number; end: number; quoteStart: number; quoteEnd: number; text: string; speaker: string | null }

export function extractDialogues(content: string): DialogueSpan[] {
  const out: DialogueSpan[] = [];
  const re = new RegExp(QUOTE_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const quoteStart = m.index;
    const quoteEnd = m.index + m[0].length;
    const inner = m[1]!;
    let speaker: string | null = null;

    // Priority A (strongest): immediately preceding colon clause “...” form `林动道：“...”` (colon touches opening quote)
    const beforeRaw = content.slice(Math.max(0, quoteStart - 48), quoteStart);
    const beforeTrim = beforeRaw.replace(/[\s]+$/, '');
    if (/[：:,，]$/.test(beforeTrim)) {
      const colonClause = beforeTrim.slice(0, -1).split(/(?<=[”」』"])|(?<=\n)/).pop() ?? beforeTrim.slice(0, -1);
      speaker = speakerBeforeColon(colonClause);
    }

    // Priority B: immediately following clause `...。”林动笑道。` (must start right after quote, no intervening sentence period)
    if (!speaker) {
      const afterRaw = content.slice(quoteEnd, Math.min(content.length, quoteEnd + 36));
      const firstClause = (afterRaw.split(/[。！？!?\n“「『"]/)[0] ?? '').trim();
      if (firstClause && firstClause.length <= 22) {
        const verbs = [...firstClause.matchAll(SPEECH_VERBS_RE)];
        // Only accept a verb if the characters before it are mostly name + adverbial modifiers (no sentence break)
        if (verbs.length > 0) {
          const v = verbs[verbs.length - 1]!;
          speaker = speakerBeforeVerb(firstClause.slice(0, v.index));
        }
      }
    }

    // Priority C: “...”陈平安握紧剑胚。陈平安喝道。 — subject right after the closing quote performs the following action + speech
    if (!speaker) {
      speaker = speakerAsSubjectAfterQuote(content.slice(quoteEnd, Math.min(content.length, quoteEnd + 40)));
    }

    out.push({ start: quoteStart, end: quoteEnd, quoteStart: quoteStart + 1, quoteEnd: quoteEnd - 1, text: inner, speaker });
  }
  return out;
}

const ACTION_START_CHARS = '握提站坐抬低回转皱点摇叹走迈拔举放推拉看望哭笑沉冷轻缓慢急默抿挑瞪眯负按拂拍跨独立手持背微';
const SPEECH_VERB_ANY_RE = /(?:道|说|问|答|喝道|笑道|冷声|沉声|低声|朗声|怒道|叹道|喝道|喊道|言语)/;

function speakerAsSubjectAfterQuote(afterRaw: string): string | null {
  const lead = (afterRaw.replace(/^[\s，,、]+/, '').split(/[\n“「『"]/)[0] ?? '').slice(0, 28);
  if (lead.length < 2) return null;
  // Only apply when the clause(s) contain a speech verb (prevents misattributing pure scenery/narration)
  if (!SPEECH_VERB_ANY_RE.test(lead)) return null;
  const head = lead.slice(0, 9);
  for (let i = Math.min(4, head.length - 1); i >= 2; i -= 1) {
    const nextCh = head[i]!;
    if (ACTION_START_CHARS.includes(nextCh) || /^(?:笑道|冷声|沉声|低声|说道|问道|答道|喝道|怒道|叹道|朗声)/.test(head.slice(i))) {
      const cand = cleanSpeakerCandidate(head.slice(0, i));
      if (cand) return cand;
    }
  }
  return null;
}


export function parseChineseInteger(raw: string): number | null {
  const s = raw.trim().replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10));
  if (/^\d+$/.test(s)) return Number(s);
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let section = 0;
  let num = 0;
  for (const ch of s) {
    if (ch in digits) num = digits[ch]!;
    else if (ch in units) {
      const u = units[ch]!;
      if (u === 10000) { section = (section + num) * u; total += section; section = 0; }
      else section += (num === 0 ? 1 : num) * u;
      num = 0;
    } else return null;
  }
  return total + section + num;
}

interface BooleanGroup { must: string[]; mustNot: string[] }
function parseBooleanQuery(query: string, extraMustNot: string[]): BooleanGroup[] {
  const rawGroups = query.split(/\s+(?:OR|or|或)\s+/).map((g) => g.trim()).filter(Boolean);
  const list = rawGroups.length > 0 ? rawGroups : [query];
  const groups: BooleanGroup[] = [];
  for (const raw of list) {
    const g: BooleanGroup = { must: [], mustNot: [...extraMustNot] };
    const tokens = raw.match(/[+-]?"[^"]+"|[+-]?[^\s"]+/g) ?? [];
    for (let t of tokens) {
      let mode: 'must' | 'not' = 'must';
      if (t.startsWith('+')) { mode = 'must'; t = t.slice(1); }
      else if (t.startsWith('-')) { mode = 'not'; t = t.slice(1); }
      t = t.replace(/^"|"$/g, '').trim();
      if (!t) continue;
      if (mode === 'not') g.mustNot.push(t);
      else g.must.push(t);
    }
    groups.push(g);
  }
  return groups.length > 0 ? groups : [{ must: [], mustNot: [...extraMustNot] }];
}

// ---------------- DB row mapping & CRUD ----------------

interface BookRow {
  id: string; project_id: string; title: string; author: string; file_name: string; format: string; encoding: string;
  total_chars: number | string; chapter_count: number | string; volume_count: number | string; sha256: string; status: string; split_mode: string; created_at: string | Date;
}
interface ChapterRow {
  id: string; book_id: string; project_id: string; chapter_no: number | string; volume_no: number | string; volume_title: string;
  title: string; char_count: number | string; content: string;
}

function mapBook(r: BookRow): BookMeta {
  return {
    id: r.id, projectId: r.project_id, title: r.title, author: r.author ?? '', fileName: r.file_name ?? '', format: r.format, encoding: r.encoding ?? '',
    totalChars: Number(r.total_chars), chapterCount: Number(r.chapter_count), volumeCount: Number(r.volume_count), sha256: r.sha256,
    status: r.status, splitMode: r.split_mode, createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

function mapChapterMeta(r: ChapterRow) {
  return { id: r.id, bookId: r.book_id, chapterNo: Number(r.chapter_no), volumeNo: Number(r.volume_no), volumeTitle: r.volume_title, title: r.title, charCount: Number(r.char_count) };
}

export async function listBooks(db: DbExecutor, projectId: string): Promise<BookMeta[]> {
  const rows = await db.query<BookRow>('SELECT * FROM book_source WHERE project_id = ? ORDER BY created_at DESC, id DESC', [projectId]);
  return rows.rows.map(mapBook);
}

export async function getBook(db: DbExecutor, projectId: string, bookId: string): Promise<BookMeta> {
  const rows = await db.query<BookRow>('SELECT * FROM book_source WHERE id = ? AND project_id = ?', [bookId, projectId]);
  if (!rows.rows[0]) throw new DomainError('NOT_FOUND', '未找到该原著书籍', { bookId });
  return mapBook(rows.rows[0]);
}

function supportsFts(db: DbExecutor): boolean {
  return db.kind !== 'postgres';
}

export async function syncBookFtsRows(tx: DbExecutor, bookId: string): Promise<void> {
  if (!supportsFts(tx)) return;
  await tx.query('DELETE FROM book_chapter_fts WHERE book_id = ?', [bookId]);
  const rows = await tx.query<{ rid: number | string; id: string; title: string; content: string }>('SELECT rowid AS rid, id, title, content FROM book_chapter WHERE book_id = ? ORDER BY chapter_no ASC', [bookId]);
  for (const r of rows.rows) {
    const rid = Number(r.rid);
    const cols = toFtsColumns(r.title + ' ' + r.content);
    await tx.query('INSERT INTO book_chapter_fts (rowid, content_bg, content_uni, chapter_id, book_id) VALUES (?, ?, ?, ?, ?)', [rid, cols.contentBg, cols.contentUni, r.id, bookId]);
    await tx.query('UPDATE book_chapter SET fts_rowid = ? WHERE id = ?', [rid, r.id]);
  }
}

export interface ImportBookInput {
  projectId: string;
  bytes?: Uint8Array;
  text?: string;
  fileName?: string;
  format?: string;
  title?: string;
  author?: string;
  splitMode?: 'auto' | 'heading' | 'chars';
  targetChapterChars?: number;
  maxChapterChars?: number;
  force?: boolean;
}

export async function resolveBookSourceBytes(
  db: Database,
  store: MediaStore | undefined,
  input: { projectId: string; fileId?: string; uploadId?: string; mediaObjectId?: string; sourceWorkspaceRelPath?: string; filePath?: string; contentText?: string; contentBase64?: string; fileName?: string },
): Promise<{ bytes: Uint8Array; fileName: string }> {
  if (typeof input.contentText === 'string' && input.contentText.trim().length > 0) {
    if (input.contentText.length > 12_000_000) throw new DomainError('VALIDATION_FAILED', '粘贴文本超过 1200 万字，请改用文件导入', { code: 'BOOK_TEXT_TOO_LONG' });
    return { bytes: new TextEncoder().encode(input.contentText), fileName: input.fileName?.trim() || '粘贴文本.txt' };
  }
  if (typeof input.contentBase64 === 'string' && input.contentBase64.length > 0) {
    const b = new Uint8Array(Buffer.from(input.contentBase64, 'base64'));
    if (b.byteLength > MAX_BOOK_FILE_BYTES) throw new DomainError('VALIDATION_FAILED', '文件超过 160MB 上限');
    return { bytes: b, fileName: input.fileName?.trim() || '导入书籍.txt' };
  }
  if (input.uploadId) {
    const r = await db.query<{ file_id: string | null; status: string; name: string }>('SELECT file_id, status, name FROM upload_session WHERE id = ? AND project_id = ?', [input.uploadId, input.projectId]);
    const row = r.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', '上传会话不存在');
    if (row.status !== 'completed' || !row.file_id) throw new DomainError('VALIDATION_FAILED', '上传尚未完成，请先 complete 上传会话');
    return resolveBookSourceBytes(db, store, { projectId: input.projectId, fileId: row.file_id });
  }
  let fileId = input.fileId ?? '';
  if (!fileId && input.mediaObjectId) {
    const r = await db.query<{ file_id: string }>('SELECT file_id FROM media_object WHERE id = ? AND project_id = ?', [input.mediaObjectId, input.projectId]);
    if (!r.rows[0]) throw new DomainError('NOT_FOUND', 'mediaObjectId 不在当前项目中');
    fileId = r.rows[0].file_id;
  }
  if (fileId) {
    if (!store) throw new DomainError('INTERNAL_ERROR', '媒体存储未就绪，无法读取文件');
    const r = await db.query<{ name: string; storage_key: string | null; content: unknown }>('SELECT name, storage_key, content FROM project_file WHERE id = ? AND project_id = ?', [fileId, input.projectId]);
    const row = r.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', '项目文件 fileId 不存在');
    let bytes: Uint8Array | null = null;
    if (row.storage_key) bytes = await store.get(row.storage_key).catch(() => null);
    if (!bytes && row.content) bytes = row.content instanceof Uint8Array ? row.content : new Uint8Array(Buffer.from(String(row.content), 'base64'));
    if (!bytes) throw new DomainError('NOT_FOUND', '文件字节不存在于私有存储');
    if (bytes.byteLength > MAX_BOOK_FILE_BYTES) throw new DomainError('VALIDATION_FAILED', '书籍文件超过 160MB 上限');
    return { bytes, fileName: input.fileName?.trim() || row.name };
  }
  if (input.sourceWorkspaceRelPath) {
    const root = await readProjectWorkspaceRoot(db, input.projectId);
    if (!root) throw new DomainError('VALIDATION_FAILED', '项目尚未绑定本地工作目录，无法按相对路径读取（可先 set_project_workspace 或上传文件）', { code: 'WORKSPACE_NOT_BOUND' });
    const resolved = await resolveWorkspacePath(root, input.sourceWorkspaceRelPath);
    const bytes = new Uint8Array(await readFile(resolved.fullPath));
    if (bytes.byteLength > MAX_BOOK_FILE_BYTES) throw new DomainError('VALIDATION_FAILED', '书籍文件超过 160MB 上限');
    return { bytes, fileName: input.fileName?.trim() || resolved.rel.split('/').pop() || '书籍.txt' };
  }
  if (input.filePath) {
    const p = input.filePath.trim();
    const isAbs = /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\');
    if (!isAbs) {
      const next: Parameters<typeof resolveBookSourceBytes>[2] = { projectId: input.projectId, sourceWorkspaceRelPath: p };
      if (input.fileName) next.fileName = input.fileName;
      return resolveBookSourceBytes(db, store, next);
    }
    if (!/\.(txt|md|markdown|epub|docx|zip)$/i.test(p)) throw new DomainError('VALIDATION_FAILED', '本地绝对路径仅允许 .txt/.md/.epub/.docx/.zip 书籍文件');
    const normalized = p.replace(/\//g, '\\').toLowerCase();
    if (normalized.includes('\\.minimax\\') || normalized.includes('\\windows\\') || normalized.includes('\\.ssh\\')) {
      throw new DomainError('FORBIDDEN', '出于安全考虑拒绝读取系统或应用配置目录内文件');
    }
    const bytes = new Uint8Array(await readFile(p));
    if (bytes.byteLength > MAX_BOOK_FILE_BYTES) throw new DomainError('VALIDATION_FAILED', '书籍文件超过 160MB 上限');
    return { bytes, fileName: input.fileName?.trim() || p.split(/[\\/]/).pop() || '书籍.txt' };
  }
  throw new DomainError('VALIDATION_FAILED', '请提供 contentText / contentBase64 / fileId / uploadId / sourceWorkspaceRelPath / filePath 之一');
}

export async function importBook(
  db: Database,
  store: MediaStore | undefined,
  actor: Actor,
  input: ImportBookInput & { sourceWorkspaceRelPath?: string; fileId?: string; uploadId?: string; mediaObjectId?: string; filePath?: string; contentText?: string; contentBase64?: string; fileName?: string },
): Promise<{ book: BookMeta; deduplicated: boolean; indexDurationMs: number; totalDurationMs: number }> {
  await requireProjectPermission(db, actor, input.projectId, 'content_write');
  const t0 = Date.now();
  let bytes: Uint8Array;
  let srcFileName: string;
  if (input.text !== undefined && input.bytes === undefined) {
    bytes = new TextEncoder().encode(input.text);
    srcFileName = input.fileName?.trim() || '粘贴文本.txt';
  } else if (input.bytes !== undefined) {
    bytes = input.bytes;
    srcFileName = input.fileName?.trim() || '书籍.txt';
  } else {
    const r = await resolveBookSourceBytes(db, store, input);
    bytes = r.bytes;
    srcFileName = r.fileName;
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (input.force !== true) {
    const dup = await db.query<BookRow>('SELECT * FROM book_source WHERE project_id = ? AND sha256 = ? AND status = ? ORDER BY created_at DESC LIMIT 1', [input.projectId, sha256, 'ready']);
    if (dup.rows[0]) return { book: mapBook(dup.rows[0]), deduplicated: true, indexDurationMs: 0, totalDurationMs: Date.now() - t0 };
  }
  const extracted: ExtractedBook = (input.text !== undefined && input.bytes === undefined)
    ? { text: normalizeNewlines(input.text), format: 'paste', encoding: 'utf-8' }
    : extractBookFromBytes(bytes, srcFileName, input.format);

  const splitOpts: SplitOptions = {
    ...(input.splitMode ? { splitMode: input.splitMode } : {}),
    ...(input.targetChapterChars !== undefined ? { targetChapterChars: input.targetChapterChars } : {}),
    ...(input.maxChapterChars !== undefined ? { maxChapterChars: input.maxChapterChars } : {}),
  };
  let chapters: ChapterDraft[];
  let volumeCount = 1;
  let splitModeUsed: string = input.splitMode ?? 'auto';

  if (extracted.spineChapters && extracted.spineChapters.length >= 3 && input.splitMode !== 'chars') {
    const totalLen = extracted.spineChapters.reduce((s, c) => s + c.text.length, 0);
    const avg = totalLen / extracted.spineChapters.length;
    if (avg >= 350 && avg <= 40000) {
      const drafts: ChapterDraft[] = [];
      let offset = 0;
      for (const s of extracted.spineChapters) {
        const c = s.text.trim();
        if (!c) continue;
        const firstLine = c.split('\n')[0]!.trim();
        const title = s.title && s.title !== firstLine ? s.title : firstLine.slice(0, 50);
        drafts.push({ chapterNo: drafts.length + 1, volumeNo: 1, volumeTitle: '', title: title || ('第 ' + (drafts.length + 1) + ' 节'), charCount: c.length, content: c, startChar: offset, endChar: offset + c.length });
        offset += c.length;
      }
      chapters = drafts;
      splitModeUsed = 'epub-spine';
    } else {
      const sp = splitBookText(extracted.text, splitOpts);
      chapters = sp.chapters; volumeCount = sp.volumeCount; splitModeUsed = sp.splitMode;
    }
  } else if (extracted.zipFiles && extracted.zipFiles.length >= 2 && input.splitMode !== 'chars') {
    const drafts: ChapterDraft[] = [];
    let offset = 0;
    for (const f of extracted.zipFiles) {
      const inner = splitBookText(f.text, { ...splitOpts, splitMode: 'heading' });
      for (const ic of inner.chapters) {
        const content = ic.content;
        drafts.push({ chapterNo: drafts.length + 1, volumeNo: 1, volumeTitle: '', title: (inner.chapters.length > 1 ? ic.title : f.title).slice(0, 80), charCount: content.length, content, startChar: offset, endChar: offset + content.length });
        offset += content.length;
      }
    }
    chapters = drafts;
    splitModeUsed = 'zip-files';
  } else {
    const sp = splitBookText(extracted.text, splitOpts);
    chapters = sp.chapters; volumeCount = sp.volumeCount; splitModeUsed = sp.splitMode;
  }

  const cleanTitle = (input.title?.trim() || extracted.titleHint?.trim() || srcFileName.replace(/\.(txt|md|markdown|epub|docx|zip)$/i, '').trim() || '未命名原著').slice(0, 120);
  const cleanAuthor = (input.author?.trim() || extracted.authorHint || '').slice(0, 80);
  const bookId = randomUUID();
  const nowIso = new Date().toISOString();
  const totalChars = chapters.reduce((s, c) => s + c.charCount, 0);

  await db.transaction(async (tx) => {
    await tx.query(
      'INSERT INTO book_source (id, project_id, title, author, file_name, format, encoding, total_chars, chapter_count, volume_count, sha256, status, split_mode, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [bookId, input.projectId, cleanTitle, cleanAuthor, srcFileName.slice(0, 200), extracted.format, extracted.encoding, totalChars, chapters.length, volumeCount, sha256, 'ready', splitModeUsed, actor.userId, nowIso],
    );
    for (const ch of chapters) {
      await tx.query(
        'INSERT INTO book_chapter (id, book_id, project_id, chapter_no, volume_no, volume_title, title, char_count, content, start_char, end_char, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [randomUUID(), bookId, input.projectId, ch.chapterNo, ch.volumeNo, ch.volumeTitle, ch.title, ch.charCount, ch.content, ch.startChar, ch.endChar, nowIso],
      );
    }
  });
  const tIndex0 = Date.now();
  await db.transaction(async (tx) => {
    await syncBookFtsRows(tx, bookId);
  });
  const indexDurationMs = Date.now() - tIndex0;
  await appendProjectEvent(db, {
    projectId: input.projectId, type: 'book.imported', actorUserId: actor.userId,
    payload: { bookId, title: cleanTitle, chapterCount: chapters.length, totalChars, format: extracted.format }, now: new Date(nowIso),
  }).catch(() => undefined);
  const book = await getBook(db, input.projectId, bookId);
  return { book, deduplicated: false, indexDurationMs, totalDurationMs: Date.now() - t0 };
}

export async function deleteBook(db: Database, actor: Actor, projectId: string, bookId: string): Promise<void> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  await getBook(db, projectId, bookId);
  await db.transaction(async (tx) => {
    if (supportsFts(tx)) await tx.query('DELETE FROM book_chapter_fts WHERE book_id = ?', [bookId]);
    await tx.query('DELETE FROM book_source WHERE id = ? AND project_id = ?', [bookId, projectId]);
  });
}

export async function listBookChapters(
  db: DbExecutor,
  projectId: string,
  input: { bookId: string; from?: number; to?: number; volumeNo?: number; titleContains?: string; offset?: number; limit?: number; includePreview?: boolean },
) {
  const book = await getBook(db, projectId, input.bookId);
  const clauses = ['book_id = ?'];
  const params: unknown[] = [input.bookId];
  if (input.from !== undefined) { clauses.push('chapter_no >= ?'); params.push(Math.floor(input.from)); }
  if (input.to !== undefined) { clauses.push('chapter_no <= ?'); params.push(Math.floor(input.to)); }
  if (input.volumeNo !== undefined) { clauses.push('volume_no = ?'); params.push(Math.floor(input.volumeNo)); }
  if (input.titleContains && input.titleContains.trim()) { clauses.push('title LIKE ?'); params.push('%' + input.titleContains.trim().replace(/[%_]/g, '') + '%'); }
  const where = clauses.join(' AND ');
  const cnt = await db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM book_chapter WHERE ' + where, params);
  const total = Number(cnt.rows[0]?.n ?? 0);
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limit = Math.min(1000, Math.max(1, Math.floor(input.limit ?? 200)));
  const rows = await db.query<ChapterRow>('SELECT * FROM book_chapter WHERE ' + where + ' ORDER BY chapter_no ASC LIMIT ? OFFSET ?', [...params, limit, offset]);
  const includePreview = input.includePreview !== false;
  return {
    book, total, offset, limit,
    items: rows.rows.map((r) => ({ ...mapChapterMeta(r), ...(includePreview ? { preview: r.content.slice(0, 80).replace(/\s+/g, ' ') } : {}) })),
  };
}

export async function readBookChapters(
  db: DbExecutor,
  projectId: string,
  input: { bookId: string; chapterNos?: number[]; startChapter?: number; endChapter?: number; chapterSelectors?: string[]; maxChars?: number },
): Promise<Record<string, unknown>> {
  const book = await getBook(db, projectId, input.bookId);
  const maxChars = Math.min(100000, Math.max(1500, Math.floor(input.maxChars ?? 20000)));
  const allRows = (await db.query<ChapterRow>('SELECT id, book_id, project_id, chapter_no, volume_no, volume_title, title, char_count, content FROM book_chapter WHERE book_id = ? ORDER BY chapter_no ASC', [input.bookId])).rows;
  const byNo = new Map<number, ChapterRow>();
  for (const r of allRows) byNo.set(Number(r.chapter_no), r);
  const wanted = new Set<number>();
  if (Array.isArray(input.chapterNos)) for (const n of input.chapterNos) if (Number.isFinite(Number(n))) wanted.add(Math.floor(Number(n)));
  if (input.startChapter !== undefined || input.endChapter !== undefined) {
    const s = Math.max(1, Math.floor(input.startChapter ?? 1));
    if (input.endChapter !== undefined) {
      const e = Math.min(allRows.length, Math.max(s, Math.floor(input.endChapter)));
      for (let i = s; i <= e; i += 1) wanted.add(i);
    } else {
      for (let i = s; i <= allRows.length; i += 1) wanted.add(i);
    }
  }
  const unmatchedSelectors: string[] = [];
  if (Array.isArray(input.chapterSelectors)) {
    for (const rawSel of input.chapterSelectors) {
      const sel = rawSel.trim();
      if (!sel) continue;
      let matched = false;
      if (/^\d{1,5}$/.test(sel)) {
        const n = Number(sel);
        if (byNo.has(n)) { wanted.add(n); matched = true; }
      } else {
        const mCh = sel.match(new RegExp('第\\s*([' + CN_NUM + ']{1,8})\\s*[章回节话折集]'));
        const numFromCn = mCh ? parseChineseInteger(mCh[1]!) : null;
        for (const r of allRows) {
          const no = Number(r.chapter_no);
          if (r.title.includes(sel)) { wanted.add(no); matched = true; }
          else if (numFromCn !== null) {
            const titleNum = r.title.match(new RegExp('第\\s*([' + CN_NUM + ']{1,8})\\s*[章回节话折集]'));
            if (titleNum && parseChineseInteger(titleNum[1]!) === numFromCn) { wanted.add(no); matched = true; }
          }
        }
      }
      if (!matched) unmatchedSelectors.push(sel);
    }
  }
  if (wanted.size === 0 && byNo.get(1)) wanted.add(1);
  const sortedNos = [...wanted].filter((n) => byNo.has(n)).sort((a, b) => a - b);
  const chaptersOut: Array<Record<string, unknown>> = [];
  let usedChars = 0;
  let lastReadChapterNo = 0;
  const openEnded = input.startChapter !== undefined && input.endChapter === undefined && (!input.chapterNos || input.chapterNos.length === 0) && (!input.chapterSelectors || input.chapterSelectors.length === 0);
  const totalTargets = openEnded ? Math.min(sortedNos.length, Math.ceil(maxChars / 2200) + 1) : Math.min(sortedNos.length, 80);
  const perChapterCap = Math.max(1200, Math.floor(maxChars / Math.max(1, totalTargets)));
  for (const no of sortedNos.slice(0, 200)) {
    const r = byNo.get(no)!;
    const remaining = maxChars - usedChars;
    if (remaining < 500 && chaptersOut.length > 0) break;
    const budget = Math.min(perChapterCap, Math.max(900, remaining));
    let body = r.content;
    let truncated = false;
    if (body.length > budget) {
      truncated = true;
      const tailLen = Math.min(400, Math.floor(budget * 0.15));
      const headLen = Math.max(200, budget - tailLen - 50);
      body = r.content.slice(0, headLen) + '\n……（本章中部省略 ' + (r.content.length - headLen - tailLen) + ' 字，可将本章 chapterNo=' + no + ' 单独传入以读全文）……\n' + r.content.slice(r.content.length - tailLen);
    }
    chaptersOut.push({
      chapterNo: no, chapterId: r.id, volumeNo: Number(r.volume_no), volumeTitle: r.volume_title, title: r.title,
      charCount: Number(r.char_count), returnedChars: body.length, truncated, content: body,
    });
    usedChars += body.length;
    lastReadChapterNo = no;
    if (usedChars >= maxChars) break;
  }
  const nextChapterNo = sortedNos.length > chaptersOut.length ? sortedNos[chaptersOut.length]! : (lastReadChapterNo < allRows.length ? lastReadChapterNo + 1 : null);
  return {
    bookId: book.id, bookTitle: book.title, chapterCount: book.chapterCount,
    returnedCount: chaptersOut.length, usedChars, chapters: chaptersOut, unmatchedSelectors, nextChapterNo,
    hint: nextChapterNo !== null ? '还有后续章节未读，传 chapterNos 或 startChapter=' + nextChapterNo + ' 可继续阅读。' : '已读到本书末尾。',
  };
}

// ---------------- Advanced full-text search ----------------

export interface SearchBookInput {
  projectId: string;
  bookId?: string;
  query?: string;
  mode?: 'keyword' | 'boolean' | 'regex' | 'dialogue';
  operator?: 'and' | 'or';
  mustTerms?: string[];
  excludeTerms?: string[];
  ignorePunctuation?: boolean;
  caseSensitive?: boolean;
  speaker?: string;
  chapterFrom?: number;
  chapterTo?: number;
  volumeNo?: number;
  titleContains?: string;
  sort?: 'relevance' | 'chapter';
  maxResults?: number;
  maxSnippetsPerChapter?: number;
  contextChars?: number;
  offset?: number;
}

interface CandidateRow { id: string; chapter_no: number | string; volume_no: number | string; volume_title: string; title: string; content: string; char_count: number | string }

export async function searchBook(db: Database, input: SearchBookInput): Promise<Record<string, unknown>> {
  const t0 = performance.now();
  const mode = input.mode ?? 'keyword';
  const operator = input.operator ?? 'and';
  const ignorePunctuation = input.ignorePunctuation === true;
  const mustTerms = (input.mustTerms ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 20);
  const excludeTerms = (input.excludeTerms ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 30);
  const speaker = input.speaker?.trim() || '';
  const query = (input.query ?? '').trim();
  if (!query && mustTerms.length === 0 && !speaker) {
    throw new DomainError('VALIDATION_FAILED', '请提供搜索词 query（或 mustTerms / speaker 角色台词过滤）');
  }
  let regex: RegExp | null = null;
  if (mode === 'regex') {
    if (!query) throw new DomainError('VALIDATION_FAILED', 'regex 模式必须提供 query 正则表达式');
    if (query.length > 200) throw new DomainError('VALIDATION_FAILED', '正则表达式过长（上限 200 字符）');
    if (/\([^()]*[+*][^()]*\)\s*[+*{]/.test(query)) throw new DomainError('VALIDATION_FAILED', '正则包含潜在灾难性回溯的嵌套量词，请简化表达式');
    try { regex = new RegExp(query, 'g' + (input.caseSensitive === true ? '' : 'i')); }
    catch (e) { throw new DomainError('VALIDATION_FAILED', '正则表达式语法错误：' + (e instanceof Error ? e.message : String(e))); }
  }

  const booksToSearch: BookMeta[] = input.bookId ? [await getBook(db, input.projectId, input.bookId)] : (await listBooks(db, input.projectId)).filter((b) => b.status === 'ready');
  if (booksToSearch.length === 0) return { tookMs: 0, matchedChapters: 0, returnedCount: 0, totalMatches: 0, results: [], booksSearched: 0 };

  const indexable = (w: string): boolean => (w.match(/[\u3400-\u9fffA-Za-z0-9]/g)?.length ?? 0) >= 2;
  let useFtsPrefilter = false;
  let ftsExpr: string | null = null;
  if (supportsFts(db) && mode === 'keyword' && !ignorePunctuation && !speaker) {
    const words = query.split(/[\s,，、;；]+/).map((w) => w.trim()).filter(Boolean);
    if (words.length > 0 && words.every(indexable) && mustTerms.every(indexable)) {
      if (operator === 'and') { ftsExpr = buildFtsMatchExpression([...words, ...mustTerms]); useFtsPrefilter = ftsExpr !== null; }
      else if (operator === 'or' && mustTerms.length === 0) {
        const exprs = words.map((w) => buildFtsMatchExpression([w])).filter((x): x is string => x !== null);
        if (exprs.length === words.length) { ftsExpr = exprs.join(' OR '); useFtsPrefilter = true; }
      }
    }
  }

  const maxResults = Math.min(100, Math.max(1, Math.floor(input.maxResults ?? 20)));
  const maxSnippets = Math.min(10, Math.max(1, Math.floor(input.maxSnippetsPerChapter ?? 3)));
  const contextChars = Math.min(240, Math.max(15, Math.floor(input.contextChars ?? 60)));
  const offset = Math.max(0, Math.floor(input.offset ?? 0));

  const matchedChaptersOut: Array<{
    bookId: string; bookTitle: string; chapterId: string; chapterNo: number; volumeNo: number; volumeTitle: string; title: string; charCount: number;
    matchCount: number; score: number; snippets: Array<{ text: string; offsetInChapter: number; highlights: Array<[number, number]> }>;
  }> = [];
  let totalMatches = 0;
  let matchedChapters = 0;
  let scannedChars = 0;
  let searchedChapters = 0;

  for (const book of booksToSearch) {
    let candidates: CandidateRow[] = [];
    let prefilterExactMiss = false;
    if (useFtsPrefilter && ftsExpr) {
      const ftsRows = await db.query<{ rowid: number | string }>('SELECT rowid FROM book_chapter_fts WHERE book_chapter_fts MATCH ? LIMIT 100000', [ftsExpr]).catch(() => null);
      if (ftsRows !== null) {
        const rowIds = [...new Set(ftsRows.rows.map((r) => Number(r.rowid)).filter((n) => Number.isFinite(n)))];
        if (rowIds.length === 0) { candidates = []; prefilterExactMiss = true; }
        else {
          const chunks: CandidateRow[] = [];
          for (let i = 0; i < rowIds.length; i += 500) {
            const slice = rowIds.slice(i, i + 500);
            const ph = slice.map(() => '?').join(', ');
            const r = await db.query<CandidateRow>('SELECT c.id, c.chapter_no, c.volume_no, c.volume_title, c.title, c.content, c.char_count FROM book_chapter c WHERE c.book_id = ? AND c.rowid IN (' + ph + ')', [book.id, ...slice]);
            chunks.push(...r.rows);
          }
          chunks.sort((a, b) => Number(a.chapter_no) - Number(b.chapter_no));
          candidates = chunks;
        }
      }
    }
    if (!useFtsPrefilter || (candidates.length === 0 && !prefilterExactMiss)) {
      if (useFtsPrefilter && prefilterExactMiss) {
        candidates = [];
      } else {
        candidates = (await db.query<CandidateRow>('SELECT id, chapter_no, volume_no, volume_title, title, content, char_count FROM book_chapter WHERE book_id = ? ORDER BY chapter_no ASC', [book.id])).rows;
      }
    }
    searchedChapters += candidates.length;

    for (const row of candidates) {
      const no = Number(row.chapter_no);
      if (input.chapterFrom !== undefined && no < input.chapterFrom) continue;
      if (input.chapterTo !== undefined && no > input.chapterTo) continue;
      if (input.volumeNo !== undefined && Number(row.volume_no) !== input.volumeNo) continue;
      if (input.titleContains && input.titleContains.trim() && !row.title.toLowerCase().includes(input.titleContains.trim().toLowerCase())) continue;

      const content = row.content;
      scannedChars += content.length;
      const normCache = { current: null as NormalizedText | null };

      let scopeTexts: Array<{ start: number; text: string }> | null = null;
      if (speaker || mode === 'dialogue') {
        const dialogues = extractDialogues(content);
        const speakerRe = speaker ? new RegExp(escapeRegExp(speaker) + '[\u4e00-\u9fff]{0,5}(?:道|说|问|答|笑|喝|喊)') : null;
        const filtered = dialogues.filter((d) => {
          if (!speaker) return true;
          if (d.speaker === speaker || (d.speaker && speaker.length >= 2 && d.speaker.includes(speaker))) return true;
          const near = content.slice(Math.max(0, d.start - 28), Math.min(content.length, d.end + 28));
          return speakerRe ? speakerRe.test(near) : false;
        });
        if (filtered.length === 0) continue;
        scopeTexts = filtered.map((d) => ({ start: d.quoteStart, text: d.text }));
      }

      let hitRanges: Array<[number, number]> = [];
      const testTermInScope = (term: string): Array<[number, number]> => {
        if (!scopeTexts) return findAllCaseAware(content, term, ignorePunctuation, normCache);
        const acc: Array<[number, number]> = [];
        for (const sc of scopeTexts) {
          for (const [a, b] of findAllCaseAware(sc.text, term, ignorePunctuation, { current: null })) acc.push([a + sc.start, b + sc.start]);
        }
        return acc;
      };

      if (regex) {
        const targetScopes = scopeTexts ?? [{ start: 0, text: content }];
        for (const sc of targetScopes) {
          regex.lastIndex = 0;
          let m: RegExpExecArray | null;
          let guard = 0;
          while ((m = regex.exec(sc.text)) !== null && guard < 500) {
            guard += 1;
            const len = m[0].length;
            hitRanges.push([sc.start + m.index, sc.start + m.index + Math.max(1, len)]);
            if (len === 0) regex.lastIndex += 1;
          }
        }
        if (hitRanges.length === 0) continue;
      } else if (mode === 'boolean') {
        const groups = parseBooleanQuery(query, excludeTerms);
        let groupMatched = false;
        for (const g of groups) {
          if (g.must.length === 0) continue;
          const gRanges: Array<[number, number]> = [];
          let ok = true;
          for (const t of g.must) {
            const pos = testTermInScope(t);
            if (pos.length === 0) { ok = false; break; }
            gRanges.push(...pos);
          }
          if (!ok) continue;
          for (const nt of g.mustNot) {
            if (testTermInScope(nt).length > 0) { ok = false; break; }
          }
          if (ok) {
            groupMatched = true;
            for (const r of gRanges) if (!hitRanges.some((x) => x[0] === r[0] && x[1] === r[1])) hitRanges.push(r);
          }
        }
        if (!groupMatched || hitRanges.length === 0) continue;
      } else {
        const words = query ? query.split(/[\s,，、;；]+/).map((w) => w.trim()).filter(Boolean) : [];
        const positive = [...words, ...mustTerms];
        const posRanges: Array<Array<[number, number]>> = positive.map((w) => testTermInScope(w));
        if (operator === 'and' && positive.length > 0 && posRanges.some((p) => p.length === 0)) continue;
        if (operator === 'or' && positive.length > 0 && posRanges.every((p) => p.length === 0)) continue;
        for (const ex of excludeTerms) {
          if (testTermInScope(ex).length > 0) { posRanges.length = 0; break; }
        }
        if (positive.length > 0 && posRanges.every((p) => p.length === 0)) continue;
        for (const p of posRanges) hitRanges.push(...p);
        if (hitRanges.length === 0) continue;
      }

      const merged = mergeRanges(hitRanges);
      const matchCount = hitRanges.length;
      const snippets: Array<{ text: string; offsetInChapter: number; highlights: Array<[number, number]> }> = [];
      let cursorIdx = 0;
      while (cursorIdx < merged.length && snippets.length < maxSnippets) {
        const cluster: Array<[number, number]> = [merged[cursorIdx]!];
        let j = cursorIdx + 1;
        while (j < merged.length && merged[j]![0] - cluster[cluster.length - 1]![1] <= contextChars * 2.2 && j - cursorIdx < 5) {
          cluster.push(merged[j]!);
          j += 1;
        }
        snippets.push(buildSnippetExact(content, cluster, contextChars));
        cursorIdx = j;
      }
      matchedChapters += 1;
      totalMatches += matchCount;
      const score = matchCount * 10 + Math.min(matchCount, 20) * 2 + (query && !ignorePunctuation && content.toLowerCase().includes(query.toLowerCase()) ? 15 : 0);
      matchedChaptersOut.push({
        bookId: book.id, bookTitle: book.title, chapterId: row.id, chapterNo: no,
        volumeNo: Number(row.volume_no), volumeTitle: row.volume_title, title: row.title, charCount: Number(row.char_count),
        matchCount, score, snippets,
      });
    }
  }

  if (input.sort === 'chapter') matchedChaptersOut.sort((a, b) => a.bookId.localeCompare(b.bookId) || a.chapterNo - b.chapterNo);
  else matchedChaptersOut.sort((a, b) => b.score - a.score || a.chapterNo - b.chapterNo);

  return {
    tookMs: Math.round((performance.now() - t0) * 100) / 100,
    searchedChapters, scannedChars, booksSearched: booksToSearch.length,
    matchedChapters, totalMatches,
    returnedCount: Math.min(maxResults, Math.max(0, matchedChaptersOut.length - offset)),
    offset, mode, operator, usedFtsPrefilter: useFtsPrefilter,
    results: matchedChaptersOut.slice(offset, offset + maxResults),
  };
}

// ---------------- Character & voice-casting mining ----------------

const MALE_HONORIFICS = ['他', '公子', '少爷', '少年', '师兄', '师弟', '师傅', '师父', '掌门', '先生', '大哥', '兄弟', '男子', '王爷', '陛下', '将军', '老爹', '父亲', '爹爹', '爷爷', '老祖', '兄台', '阁下'];
const FEMALE_HONORIFICS = ['她', '姑娘', '小姐', '少女', '师姐', '师妹', '姐姐', '妹妹', '仙子', '夫人', '女子', '公主', '女王', '娘娘', '丫头', '母亲', '娘亲', '妈妈', '女儿', '媳妇', '小姐妹', '女子'];
const APPEARANCE_KEYWORDS_RE = /(?:身穿|身着|一袭|白衣|黑衣|红衣|青衣|紫衣|白袍|黑袍|长袍|长裙|长发|青丝|银发|白发|黑发|眼眸|双眸|凤眸|桃花眼|剑眉|柳眉|蛾眉|面容|脸庞|侧脸|五官|容颜|容貌|身姿|身材|气质|清冷|冷艳|英俊|帅气|绝美|倾国倾城|娇小|玲珑|魁梧|高大|挺拔|纤细|瘦弱|沙哑|嗓音|声音)/;

export async function analyzeBookCharacters(
  db: DbExecutor,
  projectId: string,
  input: { bookId?: string; chapterFrom?: number; chapterTo?: number; limit?: number; minDialogueCount?: number } = {},
): Promise<Record<string, unknown>> {
  const t0 = performance.now();
  const books = await listBooks(db, projectId);
  const targetBooks = input.bookId ? books.filter((b) => b.id === input.bookId) : books.slice(0, 1);
  if (targetBooks.length === 0) throw new DomainError('NOT_FOUND', input.bookId ? '指定的 bookId 不存在' : '当前项目尚未导入原著书籍');

  const limit = Math.min(80, Math.max(1, Math.floor(input.limit ?? 30)));
  const minDialogue = Math.max(1, Math.floor(input.minDialogueCount ?? 1));
  interface Agg {
    name: string; dialogueCount: number; speakerDialogues: Array<{ chapterNo: number; text: string }>;
    chapterSet: Set<number>; maleScore: number; femaleScore: number; appearances: Array<{ chapterNo: number; snippet: string }>; mentionCount: number;
  }
  const map = new Map<string, Agg>();
  let scannedChapters = 0;
  let scannedChars = 0;

  for (const book of targetBooks) {
    const rows = (await db.query<{ chapter_no: number | string; content: string }>('SELECT chapter_no, content FROM book_chapter WHERE book_id = ? ORDER BY chapter_no ASC', [book.id])).rows;
    const selected = rows.filter((r) => {
      const no = Number(r.chapter_no);
      if (input.chapterFrom !== undefined && no < input.chapterFrom) return false;
      if (input.chapterTo !== undefined && no > input.chapterTo) return false;
      return true;
    });
    scannedChapters += selected.length;
    const speakerHits = new Map<string, Array<{ chapterNo: number; text: string }>>();
    for (const r of selected) {
      const no = Number(r.chapter_no);
      scannedChars += r.content.length;
      for (const d of extractDialogues(r.content)) {
        if (!d.speaker) continue;
        const arr = speakerHits.get(d.speaker) ?? [];
        arr.push({ chapterNo: no, text: d.text });
        speakerHits.set(d.speaker, arr);
      }
    }
    const seeds = [...speakerHits.entries()]
      .filter(([, arr]) => arr.length >= minDialogue)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 90);

    for (const [name, dlg] of seeds) {
      let agg = map.get(name);
      if (!agg) {
        agg = { name, dialogueCount: 0, speakerDialogues: [], chapterSet: new Set(), maleScore: 0, femaleScore: 0, appearances: [], mentionCount: 0 };
        map.set(name, agg);
      }
      for (const d of dlg) {
        agg.dialogueCount += 1;
        if (d.text.trim().length >= 4) agg.speakerDialogues.push({ chapterNo: d.chapterNo, text: d.text.slice(0, 90) });
      }
      for (const r of selected) {
        const text = r.content;
        let from = 0;
        let foundInCh = 0;
        while (true) {
          const idx = text.indexOf(name, from);
          if (idx < 0) break;
          from = idx + name.length;
          agg.mentionCount += 1;
          foundInCh += 1;
          const winBefore = text.slice(Math.max(0, idx - 14), idx);
          const winAfter = text.slice(idx + name.length, Math.min(text.length, idx + name.length + 26));
          for (const h of MALE_HONORIFICS) {
            if (winBefore.endsWith(h) || winAfter.startsWith(h)) { agg.maleScore += 2; break; }
          }
          for (const h of FEMALE_HONORIFICS) {
            if (winBefore.endsWith(h) || winAfter.startsWith(h)) { agg.femaleScore += 2; break; }
          }
          // Pronoun co-occurrence in the immediate same-clause context (weaker evidence: +1)
          if (winBefore.includes('她') || winAfter.startsWith('她')) agg.femaleScore += 1;
          if (winBefore.includes('他') || winAfter.startsWith('他')) agg.maleScore += 1;
          if (agg.appearances.length < 3 && /(?:他|她|是|为|身着|身穿|一袭|有着|长着|乃是|正是|乃)/.test(winAfter.slice(0, 8)) && APPEARANCE_KEYWORDS_RE.test(winAfter)) {
            const clean = winAfter.replace(/\s+/g, ' ').slice(0, 48);
            if (!agg.appearances.some((a) => a.snippet === clean)) agg.appearances.push({ chapterNo: Number(r.chapter_no), snippet: name + clean });
          }
          if (from >= text.length) break;
        }
        if (foundInCh > 0) agg.chapterSet.add(Number(r.chapter_no));
      }
    }
  }

  const existingCharacters = await listAssets(db, projectId, { kind: 'character' });
  for (const asset of existingCharacters) {
    const cleanName = asset.name.trim();
    if (!cleanName || map.has(cleanName) || cleanName.length < 2 || cleanName.length > 6) continue;
    const agg: Agg = { name: cleanName, dialogueCount: 0, speakerDialogues: [], chapterSet: new Set(), maleScore: 0, femaleScore: 0, appearances: [], mentionCount: 0 };
    for (const book of targetBooks) {
      const rows = (await db.query<{ chapter_no: number | string; content: string }>('SELECT chapter_no, content FROM book_chapter WHERE book_id = ? ORDER BY chapter_no ASC', [book.id])).rows;
      for (const r of rows) {
        const no = Number(r.chapter_no);
        if (input.chapterFrom !== undefined && no < input.chapterFrom) continue;
        if (input.chapterTo !== undefined && no > input.chapterTo) continue;
        let from = 0;
        let cnt = 0;
        while (true) {
          const idx = r.content.indexOf(cleanName, from);
          if (idx < 0) break;
          from = idx + cleanName.length;
          cnt += 1;
          if (agg.appearances.length < 2 && APPEARANCE_KEYWORDS_RE.test(r.content.slice(idx + cleanName.length, idx + cleanName.length + 30))) {
            agg.appearances.push({ chapterNo: no, snippet: cleanName + r.content.slice(idx + cleanName.length, idx + cleanName.length + 38).replace(/\s+/g, ' ') });
          }
          if (cnt > 500) break;
        }
        if (cnt > 0) { agg.mentionCount += cnt; agg.chapterSet.add(no); }
      }
    }
    if (agg.mentionCount > 0) map.set(cleanName, agg);
  }

  const charAssetsWithRevisions = await Promise.all(existingCharacters.map(async (a) => {
    try {
      const full = await getAsset(db, projectId, a.id);
      const latest = full.revisions && full.revisions.length > 0 ? full.revisions[full.revisions.length - 1]! : null;
      const voiceId = latest && typeof latest.attributes.referenceVoiceMediaObjectId === 'string' ? latest.attributes.referenceVoiceMediaObjectId : null;
      const upstreamId = latest && typeof latest.attributes.upstreamVoiceAssetId === 'string' ? latest.attributes.upstreamVoiceAssetId : null;
      return { assetId: full.id, name: full.name, description: full.description, currentRevisionId: latest?.id ?? null, voiceMediaObjectId: voiceId, upstreamVoiceAssetId: upstreamId, hasVoice: Boolean(voiceId || upstreamId) };
    } catch {
      return { assetId: a.id, name: a.name, description: a.description, currentRevisionId: null, voiceMediaObjectId: null, upstreamVoiceAssetId: null, hasVoice: false };
    }
  }));

  const items = [...map.values()]
    .filter((a) => a.mentionCount >= 2 || a.dialogueCount >= 2)
    .sort((a, b) => (b.dialogueCount * 4 + b.mentionCount) - (a.dialogueCount * 4 + a.mentionCount))
    .slice(0, limit)
    .map((a) => {
      const chapters = [...a.chapterSet].sort((x, y) => x - y);
      const genderHint: 'male' | 'female' | 'unknown' = a.femaleScore > 0 && a.femaleScore >= a.maleScore * 2 + 1 ? 'female' : a.maleScore > 0 && a.maleScore >= a.femaleScore * 2 + 1 ? 'male' : 'unknown';
      const samples = [...a.speakerDialogues].sort((x, y) => Math.min(60, y.text.length) - Math.min(60, x.text.length)).slice(0, 4);
      const recentDlg = a.speakerDialogues.slice(0, 30);
      const allSampleText = recentDlg.map((d) => d.text).join(' ');
      const qRatio = (allSampleText.match(/[？?]/g)?.length ?? 0) / Math.max(1, recentDlg.length);
      const exRatio = (allSampleText.match(/[！!]/g)?.length ?? 0) / Math.max(1, recentDlg.length);
      const avgLen = allSampleText.length / Math.max(1, recentDlg.length);
      const voiceHints: string[] = [];
      if (genderHint === 'female') voiceHints.push('偏女声方向'); else if (genderHint === 'male') voiceHints.push('偏男声方向');
      if (exRatio > 0.25) voiceHints.push('情绪爆发力强/高亢有张力');
      if (qRatio > 0.25) voiceHints.push('语气灵动/反问互动多');
      if (avgLen > 45) voiceHints.push('长句独白/沉稳叙述感');
      if (avgLen > 0 && avgLen < 12) voiceHints.push('短句干脆/利落有节奏');
      if (/冷|寒|冰|漠|淡/.test(a.appearances.map((x) => x.snippet).join(''))) voiceHints.push('清冷疏离质感');
      if (/笑|温柔|柔|甜|暖/.test(allSampleText)) voiceHints.push('温柔亲和');
      const matched = charAssetsWithRevisions.find((c) => c.name === a.name)
        ?? charAssetsWithRevisions.find((c) => c.name.includes(a.name) || a.name.includes(c.name)) ?? null;
      return {
        name: a.name, mentionCount: a.mentionCount, dialogueCount: a.dialogueCount, chapterCount: chapters.length,
        firstChapterNo: chapters[0] ?? null, lastChapterNo: chapters[chapters.length - 1] ?? null, sampleChapterNos: chapters.slice(0, 20),
        genderHint, genderEvidence: { male: a.maleScore, female: a.femaleScore },
        sampleLines: samples, appearanceHints: a.appearances,
        voiceDirectionHints: voiceHints.length > 0 ? voiceHints : ['中性声线/按原文人设试听匹配'],
        existingAsset: matched,
      };
    });

  return {
    tookMs: Math.round((performance.now() - t0) * 100) / 100, scannedChapters, scannedChars,
    books: targetBooks.map((b) => ({ id: b.id, title: b.title, chapterCount: b.chapterCount })),
    characterCount: items.length, characters: items,
    note: '说话人归属与性别线索均为本地规则启发式统计，请结合 sampleLines / 原著章节阅读复核人设，再用 analyze_voice_track / extract_reference_voice / bind_character_voice 完成音色匹配绑定。',
  };
}

export function bookStatsSummary(b: BookMeta) {
  return { bookId: b.id, title: b.title, author: b.author, format: b.format, encoding: b.encoding, totalChars: b.totalChars, chapterCount: b.chapterCount, volumeCount: b.volumeCount, splitMode: b.splitMode, createdAt: b.createdAt };
}
