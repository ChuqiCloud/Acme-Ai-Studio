import { arr, bool, int, nullable, obj, opt, str } from '@earendil-works/pi-schema';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import {
  analyzeBookCharacters, bookStatsSummary, deleteBook, importBook, listBookChapters, listBooks, readBookChapters, searchBook,
} from './book-library.js';
import { analyzeProjectVoiceTrack, bindCharacterVoiceSmart, extractCharacterVoiceTrack, listProjectVoiceLibrary } from './voice-intelligence.js';

export type BooksVoiceToolName =
  | 'import_book' | 'list_books' | 'list_book_chapters' | 'read_book_chapters' | 'search_book' | 'analyze_book_characters' | 'delete_book'
  | 'analyze_voice_track' | 'extract_reference_voice' | 'bind_character_voice' | 'list_project_voices';

export const BOOKS_VOICE_TOOL_NAMES: readonly BooksVoiceToolName[] = [
  'import_book', 'list_books', 'list_book_chapters', 'read_book_chapters', 'search_book', 'analyze_book_characters', 'delete_book',
  'analyze_voice_track', 'extract_reference_voice', 'bind_character_voice', 'list_project_voices',
];

export interface ExtraToolContext {
  db: Database;
  actor: Actor;
  projectId: string;
  mediaStore?: MediaStore | undefined;
}

export interface ExtraToolOutcome {
  result: Record<string, unknown>;
  objectId?: string | null;
}

export interface ExtraToolSpec {
  name: BooksVoiceToolName;
  label: string;
  description: string;
  parameters: object;
}

const audioSourceFields = {
  mediaObjectId: opt(str({ maxLength: 120, description: '项目内视频或音频媒体对象 media_object ID（先 list_media_objects 获取）' })),
  fileId: opt(str({ maxLength: 120, description: '项目文件 project_file ID（也可用 capture_video_frame / list_generations / 分块上传返回的 fileId）' })),
  renderId: opt(str({ maxLength: 120, description: '渲染成片 render_id' })),
  renderOutputId: opt(str({ maxLength: 120 })),
  sourceWorkspaceRelPath: opt(str({ maxLength: 500, description: '项目授权工作目录内的音视频相对路径，如 素材/角色试音/林动.wav' })),
  filePath: opt(str({ maxLength: 600, description: '本机可读的音视频文件路径（例如 D:/素材/试音.mp3）。优先传相对项目目录的 sourceWorkspaceRelPath。' })),
};

export function buildBooksVoiceTools(): ExtraToolSpec[] {
  return [
    {
      name: 'list_books',
      label: '列出已导入原著书籍',
      description: 'List all novels / original books imported into the current project (id, title, author, format, encoding, totalChars, chapterCount, volumeCount). Always call this first when the user refers to “这本书/原著/小说第X章/书里某个角色” and you do not yet have a bookId. Free and local.',
      parameters: obj({}),
    },
    {
      name: 'import_book',
      label: '导入原著小说并自动分章',
      description: 'Import a whole novel / source book for short-drama or comic-drama adaptation. Supports .txt (UTF-8/GB18030/UTF-16 auto-detected), .md, .epub (OPF spine order), .docx, .zip (natural filename order) and pasted text. Auto-splits volumes and chapters (第X卷/章/回、楔子/番外/Chapter N、Markdown # etc.), falls back to paragraph/sentence boundaries when untitled, builds a local FTS5 Chinese bigram full-text index. Sources: sourceWorkspaceRelPath (path inside project workspace), filePath (local disk path on this machine), fileId (uploaded project file), uploadId (completed resumable upload session), or contentText (pasted text). Duplicate SHA-256 imports are deduplicated unless force=true. Free and local.',
      parameters: obj({
        title: opt(str({ maxLength: 120 })),
        author: opt(str({ maxLength: 80 })),
        fileName: opt(str({ maxLength: 200 })),
        sourceWorkspaceRelPath: opt(str({ maxLength: 500, description: 'Relative path of .txt/.md/.epub/.docx/.zip inside the project workspace directory.' })),
        filePath: opt(str({ maxLength: 600, description: 'Local filesystem path on the server/desktop machine to a book file (.txt/.md/.epub/.docx/.zip).' })),
        fileId: opt(str({ maxLength: 120 })),
        uploadId: opt(str({ maxLength: 120 })),
        contentText: opt(str({ maxLength: 800000, description: 'Pasted text content for smaller books or excerpts. For full novels prefer file paths or uploadId.' })),
        splitMode: opt(str({ maxLength: 20, description: "'auto' (default heading regex + smart fallback), 'heading', or 'chars' (pure char-count split)." })),
        targetChapterChars: opt(int({ minimum: 800, maximum: 30000 })),
        force: opt(bool({ description: 'Re-import even if identical SHA-256 already exists in this project.' })),
      }),
    },
    {
      name: 'list_book_chapters',
      label: '查看书籍章节目录',
      description: 'Browse the chapter table of contents of an imported book. Returns chapterNo (1..N sequential index), volumeNo/volumeTitle, title, charCount and preview. Supports from/to chapterNo pagination and titleContains filtering. Free and local.',
      parameters: obj({
        bookId: str({ maxLength: 120 }),
        from: opt(int({ minimum: 1 })),
        to: opt(int({ minimum: 1 })),
        volumeNo: opt(int({ minimum: 0 })),
        titleContains: opt(str({ maxLength: 80 })),
        offset: opt(int({ minimum: 0 })),
        limit: opt(int({ minimum: 1, maximum: 1000 })),
      }),
    },
    {
      name: 'read_book_chapters',
      label: '阅读原著指定章节',
      description: 'Read exact chapter text from an imported book. Select chapters flexibly via chapterNos ([3,4,12]), startChapter/endChapter range (e.g. 10..15 or startChapter=10 alone to read forward until char budget), or chapterSelectors (fuzzy title keywords or original chapter labels like ["第三章", "风雪夜"]). When total text exceeds maxChars (default 20000, max 100000), each chapter keeps its opening plus a 400-char ending excerpt and a hint to re-read a specific chapterNo alone for full text; nextChapterNo is returned for sequential continuation. Free and local.',
      parameters: obj({
        bookId: str({ maxLength: 120 }),
        chapterNos: opt(arr(int({ minimum: 1 }), { maxItems: 100 })),
        startChapter: opt(int({ minimum: 1 })),
        endChapter: opt(int({ minimum: 1 })),
        chapterSelectors: opt(arr(str({ maxLength: 80 }), { maxItems: 30 })),
        maxChars: opt(int({ minimum: 1500, maximum: 100000 })),
      }),
    },
    {
      name: 'search_book',
      label: '原著高级全文搜索',
      description: 'High-performance full-text search across one book (bookId) or ALL books in the project (omit bookId), powered by SQLite FTS5 Chinese bigram prefilter + exact verification (millisecond speed, returns tookMs). Modes: mode="keyword" (split by spaces/commas, operator="and" default or "or"), mode="boolean" (e.g. "+林动 -绫清竹 死局 OR 生死符"), mode="regex" (regular expression ≤200 chars), mode="dialogue" (only match spoken dialogue lines). Advanced filters: mustTerms, excludeTerms (exclude chapters containing these words), ignorePunctuation=true (matches across punctuation/newlines like “人外有人 天外有天” matching “人外有人，天外有天！”), speaker (character name: find lines SPOKEN BY that character, e.g. speaker="林动", query="跪下"), chapterFrom/chapterTo range, volumeNo, titleContains. Returns context snippets with exact [start,end] highlight offsets into snippet text. Free and local.',
      parameters: obj({
        bookId: opt(str({ maxLength: 120 })),
        query: opt(str({ maxLength: 400 })),
        mode: opt(str({ maxLength: 20, description: 'keyword | boolean | regex | dialogue' })),
        operator: opt(str({ maxLength: 10, description: 'and | or (keyword mode)' })),
        mustTerms: opt(arr(str({ maxLength: 60 }), { maxItems: 20 })),
        excludeTerms: opt(arr(str({ maxLength: 60 }), { maxItems: 30 })),
        ignorePunctuation: opt(bool()),
        caseSensitive: opt(bool()),
        speaker: opt(str({ maxLength: 30, description: 'Restrict matches to spoken lines attributed to this character.' })),
        chapterFrom: opt(int({ minimum: 1 })),
        chapterTo: opt(int({ minimum: 1 })),
        volumeNo: opt(int({ minimum: 0 })),
        titleContains: opt(str({ maxLength: 80 })),
        sort: opt(str({ maxLength: 15, description: 'relevance (default) | chapter' })),
        maxResults: opt(int({ minimum: 1, maximum: 100 })),
        maxSnippetsPerChapter: opt(int({ minimum: 1, maximum: 10 })),
        contextChars: opt(int({ minimum: 15, maximum: 240 })),
        offset: opt(int({ minimum: 0 })),
      }),
    },
    {
      name: 'analyze_book_characters',
      label: '挖掘原著角色并推荐声线',
      description: 'Analyze the whole book (default most recently imported book unless bookId given) to mine its characters: local dialogue-speaker attribution counts, total mentions, appearance chapter span, male/female honorific & pronoun clues, appearance/look snippets, representative spoken lines, suggested voice direction, and whether a matching project character asset exists / already has a reference voice bound. Use this to cast voices from novel roles or batch-create character assets before matching reference audio. Free and local.',
      parameters: obj({
        bookId: opt(str({ maxLength: 120 })),
        chapterFrom: opt(int({ minimum: 1 })),
        chapterTo: opt(int({ minimum: 1 })),
        limit: opt(int({ minimum: 1, maximum: 80 })),
        minDialogueCount: opt(int({ minimum: 1, maximum: 50 })),
      }),
    },
    {
      name: 'delete_book',
      label: '删除原著书籍',
      description: 'Delete an imported book and its chapter index from this project (does not delete the original file on disk). Only call when user asks to remove a book.',
      parameters: obj({ bookId: str({ maxLength: 120 }) }),
    },
    {
      name: 'analyze_voice_track',
      label: '智能分析音轨与声线画像',
      description: 'Smart local voice-track analysis for character voice binding. Works with VIDEO media (mp4/mov/mkv/webm), rendered MP4 (renderId), AUDIO files (mp3/wav/m4a/aac/flac/ogg), project mediaObjectId/fileId, workspace relative path, or local filePath. Runs local ffmpeg + acoustic DSP (NO model quota): returns container audio info, 64-bar waveform peaks, a VoiceProfile (medianF0Hz, pitch range/variation, brightness, syllablesPerSec speaking rate, genderGuess acoustic reference, timbreTags such as 清亮女声/低沉磁性男声, noiseOrBgmRisk) and top ranked clean voice candidateSegments (startMs/durationMs/score/reason) that avoid BGM/silence/other-speaker overlap, plus recommendedSegment. Use extract_reference_voice next to cut & clean the chosen segment into a WAV.',
      parameters: obj({
        ...audioSourceFields,
        maxAnalyzeSeconds: opt(int({ minimum: 5, maximum: 240 })),
        topCandidates: opt(int({ minimum: 1, maximum: 10 })),
      }),
    },
    {
      name: 'extract_reference_voice',
      label: '提取人声参考音轨（降噪优化）',
      description: 'Extract and clean a reference voice WAV/MP3 from a video, render, audio file or local path into project audio media (media_object kind="audio") and profile it. Accepts mediaObjectId / fileId / renderId / sourceWorkspaceRelPath / filePath. By default (useRecommended=true) it cuts the best acoustically scored candidate segment from analyze_voice_track; you can override with explicit startMs + durationMs (0.2s..60s, recommended 5-15s clean speech) or fullTrack=true. cleanup defaults to "voice" (high-pass + FFT denoise + -16 LUFS loudness normalization). Returns mediaObjectId (usable directly as voiceMediaObjectId in bind_character_voice and payload.voiceMediaObjectIds) and profile. Free local ffmpeg, no model quota.',
      parameters: obj({
        ...audioSourceFields,
        startMs: opt(int({ minimum: 0 })),
        durationMs: opt(int({ minimum: 200, maximum: 60000 })),
        cleanup: opt(str({ maxLength: 15, description: 'voice (default: denoise + loudnorm) | clean (light) | raw (no filter)' })),
        format: opt(str({ maxLength: 10, description: 'wav (default) | mp3' })),
        fullTrack: opt(bool()),
        useRecommended: opt(bool()),
        name: opt(str({ maxLength: 160 })),
      }),
    },
    {
      name: 'bind_character_voice',
      label: '绑定角色参考音色并同步镜头',
      description: 'Bind a character asset to a reference voice so video generation with this character uses that voice. Identify the character by assetId OR characterName (auto-creates the character asset by default via createIfMissing=true). Two voice modes depending on target model: (1) voiceMediaObjectId = local extracted audio media ID (for Seedance 2.x / models with voiceReferenceMode=audio_file), (2) upstreamVoiceAssetId = vendor voice-library asset ID (REQUIRED for H3 models with voiceReferenceMode=asset_id — H3 rejects local audio files). Creates an immutable new asset_revision carrying referenceVoiceMediaObjectId / upstreamVoiceAssetId and inherits the character image look. By default updateLinkedShots=true automatically updates all shots currently binding older revisions of this character to the new revision (preserving other bindings and sourceSpans). Pass voiceMediaObjectId:null (with no upstreamVoiceAssetId) to unbind voice. Free local operation (no generation cost).',
      parameters: obj({
        assetId: opt(str({ maxLength: 120 })),
        characterName: opt(str({ maxLength: 100, description: 'Exact or known character name in the asset library (e.g. 林动). Auto-creates if missing unless createIfMissing=false.' })),
        createIfMissing: opt(bool()),
        characterDescription: opt(str({ maxLength: 1000 })),
        voiceMediaObjectId: opt(nullable(str({ maxLength: 120 }))),
        upstreamVoiceAssetId: opt(str({ maxLength: 200 })),
        label: opt(str({ maxLength: 120 })),
        updateLinkedShots: opt(bool({ description: 'Default true: also update shots bound to this character\'s previous asset revision to the new voice revision.' })),
        copyMedia: opt(bool()),
      }),
    },
    {
      name: 'list_project_voices',
      label: '查看项目参考音色与角色音色绑定',
      description: 'List existing audio reference media objects in this project (mediaObjectId, name, durationMs) plus each character asset and whether it already has a local voiceMediaObjectId or platform upstreamVoiceAssetId bound. Free and local.',
      parameters: obj({ limit: opt(int({ minimum: 1, maximum: 200 })) }),
    },
  ];
}

function strArg(args: Record<string, unknown>, k: string): string | undefined {
  const v = args[k];
  return typeof v === 'string' && v.trim().length ? v.trim() : undefined;
}
function numArg(args: Record<string, unknown>, k: string): number | undefined {
  const v = args[k];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function strArrArg(args: Record<string, unknown>, k: string): string[] | undefined {
  const v = args[k];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}
function numArrArg(args: Record<string, unknown>, k: string): number[] | undefined {
  const v = args[k];
  return Array.isArray(v) ? v.map(Number).filter((n) => Number.isFinite(n)) : undefined;
}
function compact<T>(obj: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}

export function hasBooksVoiceTool(name: string): name is BooksVoiceToolName {
  return (BOOKS_VOICE_TOOL_NAMES as readonly string[]).includes(name);
}

export async function runBooksVoiceTool(name: BooksVoiceToolName, ctx: ExtraToolContext, args: Record<string, unknown>): Promise<ExtraToolOutcome> {
  const { db, actor, projectId, mediaStore } = ctx;
  switch (name) {
    case 'list_books': {
      const books = await listBooks(db, projectId);
      return {
        result: { count: books.length, books: books.map(bookStatsSummary), hint: books.length === 0 ? '当前项目还没有导入原著。可用 import_book 导入 .txt/.epub/.docx/.md/.zip 文件（filePath / sourceWorkspaceRelPath / contentText）。' : '用 list_book_chapters 看目录，read_book_chapters 读指定章节，search_book 全文搜索。' },
        objectId: projectId,
      };
    }
    case 'import_book': {
      const splitModeRaw = strArg(args, 'splitMode');
      const splitMode = splitModeRaw === 'heading' || splitModeRaw === 'chars' || splitModeRaw === 'auto' ? splitModeRaw : undefined;
      const out = await importBook(db, mediaStore, actor, compact({
        projectId,
        title: strArg(args, 'title'),
        author: strArg(args, 'author'),
        fileName: strArg(args, 'fileName'),
        sourceWorkspaceRelPath: strArg(args, 'sourceWorkspaceRelPath'),
        filePath: strArg(args, 'filePath'),
        fileId: strArg(args, 'fileId'),
        uploadId: strArg(args, 'uploadId'),
        contentText: typeof args.contentText === 'string' ? args.contentText : undefined,
        splitMode,
        targetChapterChars: numArg(args, 'targetChapterChars'),
        force: args.force === true,
      }));
      return {
        result: {
          book: bookStatsSummary(out.book),
          bookId: out.book.id,
          deduplicated: out.deduplicated,
          totalDurationMs: out.totalDurationMs,
          indexDurationMs: out.indexDurationMs,
          message: out.deduplicated
            ? '同一内容的原著已导入过（SHA-256 去重），直接复用现有 bookId=' + out.book.id + '。'
            : '已导入《' + out.book.title + '》，自动分为 ' + out.book.chapterCount + ' 章（' + out.book.volumeCount + ' 卷，共 ' + out.book.totalChars + ' 字），编码 ' + out.book.encoding + '，已建立全文索引（耗时 ' + out.totalDurationMs + 'ms）。可用 read_book_chapters 按章阅读、search_book 高级搜索、analyze_book_characters 挖掘角色与声线方向。',
        },
        objectId: out.book.id,
      };
    }
    case 'list_book_chapters': {
      const bookId = strArg(args, 'bookId');
      if (!bookId) throw new DomainError('VALIDATION_FAILED', 'bookId 必填');
      const res = await listBookChapters(db, projectId, compact({
        bookId, from: numArg(args, 'from'), to: numArg(args, 'to'), volumeNo: numArg(args, 'volumeNo'),
        titleContains: strArg(args, 'titleContains'), offset: numArg(args, 'offset'), limit: numArg(args, 'limit'),
      }));
      return { result: { book: bookStatsSummary(res.book), total: res.total, offset: res.offset, limit: res.limit, items: res.items } as unknown as Record<string, unknown>, objectId: bookId };
    }
    case 'read_book_chapters': {
      const bookId = strArg(args, 'bookId');
      if (!bookId) throw new DomainError('VALIDATION_FAILED', 'bookId 必填');
      const res = await readBookChapters(db, projectId, compact({
        bookId, chapterNos: numArrArg(args, 'chapterNos'),
        startChapter: numArg(args, 'startChapter'), endChapter: numArg(args, 'endChapter'),
        chapterSelectors: strArrArg(args, 'chapterSelectors'), maxChars: numArg(args, 'maxChars'),
      }));
      return { result: res, objectId: bookId };
    }
    case 'search_book': {
      const modeRaw = strArg(args, 'mode');
      const mode = modeRaw === 'boolean' || modeRaw === 'regex' || modeRaw === 'dialogue' || modeRaw === 'keyword' ? modeRaw : undefined;
      const opRaw = strArg(args, 'operator');
      const res = await searchBook(db, compact({
        projectId, bookId: strArg(args, 'bookId'), query: typeof args.query === 'string' ? args.query : '',
        mode, operator: opRaw === 'or' || opRaw === 'and' ? opRaw : undefined,
        mustTerms: strArrArg(args, 'mustTerms'), excludeTerms: strArrArg(args, 'excludeTerms'),
        ignorePunctuation: args.ignorePunctuation === true,
        caseSensitive: args.caseSensitive === true,
        speaker: strArg(args, 'speaker'),
        chapterFrom: numArg(args, 'chapterFrom'), chapterTo: numArg(args, 'chapterTo'), volumeNo: numArg(args, 'volumeNo'),
        titleContains: strArg(args, 'titleContains'),
        sort: strArg(args, 'sort') === 'chapter' ? 'chapter' : 'relevance',
        maxResults: numArg(args, 'maxResults'), maxSnippetsPerChapter: numArg(args, 'maxSnippetsPerChapter'),
        contextChars: numArg(args, 'contextChars'), offset: numArg(args, 'offset'),
      }));
      return { result: res, objectId: strArg(args, 'bookId') ?? projectId };
    }
    case 'analyze_book_characters': {
      const res = await analyzeBookCharacters(db, projectId, compact({
        bookId: strArg(args, 'bookId'), chapterFrom: numArg(args, 'chapterFrom'), chapterTo: numArg(args, 'chapterTo'),
        limit: numArg(args, 'limit'), minDialogueCount: numArg(args, 'minDialogueCount'),
      }));
      return { result: res, objectId: projectId };
    }
    case 'delete_book': {
      const bookId = strArg(args, 'bookId');
      if (!bookId) throw new DomainError('VALIDATION_FAILED', 'bookId 必填');
      await deleteBook(db, actor, projectId, bookId);
      return { result: { deleted: true, bookId, message: '原著书籍及其章节索引已删除。' }, objectId: bookId };
    }
    case 'analyze_voice_track': {
      if (!mediaStore) throw new DomainError('INTERNAL_ERROR', '媒体存储服务未就绪');
      const res = await analyzeProjectVoiceTrack(db, mediaStore, actor, compact({
        projectId,
        mediaObjectId: strArg(args, 'mediaObjectId'), fileId: strArg(args, 'fileId'),
        renderId: strArg(args, 'renderId'), renderOutputId: strArg(args, 'renderOutputId'),
        sourceWorkspaceRelPath: strArg(args, 'sourceWorkspaceRelPath'), filePath: strArg(args, 'filePath'),
        maxAnalyzeSeconds: numArg(args, 'maxAnalyzeSeconds'), topCandidates: numArg(args, 'topCandidates'),
      }));
      return { result: res as unknown as Record<string, unknown>, objectId: strArg(args, 'mediaObjectId') ?? projectId };
    }
    case 'extract_reference_voice': {
      if (!mediaStore) throw new DomainError('INTERNAL_ERROR', '媒体存储服务未就绪');
      const cleanupRaw = strArg(args, 'cleanup');
      const cleanup = cleanupRaw === 'clean' || cleanupRaw === 'raw' || cleanupRaw === 'voice' ? cleanupRaw : undefined;
      const formatRaw = strArg(args, 'format');
      const format = formatRaw === 'mp3' || formatRaw === 'wav' ? formatRaw : undefined;
      const res = await extractCharacterVoiceTrack(db, mediaStore, actor, compact({
        projectId,
        mediaObjectId: strArg(args, 'mediaObjectId'), fileId: strArg(args, 'fileId'),
        renderId: strArg(args, 'renderId'), renderOutputId: strArg(args, 'renderOutputId'),
        sourceWorkspaceRelPath: strArg(args, 'sourceWorkspaceRelPath'), filePath: strArg(args, 'filePath'),
        startMs: numArg(args, 'startMs'), durationMs: numArg(args, 'durationMs'),
        cleanup, format,
        fullTrack: args.fullTrack === true,
        useRecommended: typeof args.useRecommended === 'boolean' ? args.useRecommended : true,
        name: strArg(args, 'name'),
      }));
      return {
        result: {
          mediaObjectId: res.mediaObjectId, fileId: res.mediaObject.fileId, name: res.downloadName,
          segment: res.segment, durationMs: res.segment.durationMs,
          profile: res.profile, voiceLabel: res.voiceLabel,
          message: '已提取并优化人声片段（' + (res.segment.startMs / 1000).toFixed(2) + 's – ' + ((res.segment.startMs + res.segment.durationMs) / 1000).toFixed(2) + 's）为 ' + res.downloadName + '，mediaObjectId=' + res.mediaObjectId + '。现在可调用 bind_character_voice 绑定给角色（若目标模型是 H3 需要 upstreamVoiceAssetId 平台音色 ID，本地音频适合 Seedance 2.x）。',
        },
        objectId: res.mediaObjectId,
      };
    }
    case 'bind_character_voice': {
      if (!mediaStore) throw new DomainError('INTERNAL_ERROR', '媒体存储服务未就绪');
      const res = await bindCharacterVoiceSmart(db, mediaStore, actor, compact({
        projectId,
        assetId: strArg(args, 'assetId'),
        characterName: strArg(args, 'characterName'),
        createIfMissing: typeof args.createIfMissing === 'boolean' ? args.createIfMissing : true,
        characterDescription: strArg(args, 'characterDescription'),
        voiceMediaObjectId: args.voiceMediaObjectId !== undefined ? (args.voiceMediaObjectId === null ? null : String(args.voiceMediaObjectId)) : undefined,
        upstreamVoiceAssetId: strArg(args, 'upstreamVoiceAssetId'),
        label: strArg(args, 'label'),
        updateLinkedShots: typeof args.updateLinkedShots === 'boolean' ? args.updateLinkedShots : true,
        copyMedia: typeof args.copyMedia === 'boolean' ? args.copyMedia : undefined,
      }));
      return { result: res, objectId: String(res.assetId ?? projectId) };
    }
    case 'list_project_voices': {
      const res = await listProjectVoiceLibrary(db, projectId, numArg(args, 'limit') ?? 60);
      return { result: res, objectId: projectId };
    }
  }
}
