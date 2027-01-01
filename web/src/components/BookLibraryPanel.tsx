import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import type { BookCharacterCandidate, BookSearchHit, BookSearchResponse } from '../lib/types';
import { uploadFileChunked } from '../lib/uploadBlob';
import { useStudio } from '../state/store';

function fmtWan(n: number): string {
  if (n >= 10000) return (n / 10000).toFixed(n >= 1000000 ? 0 : 1) + ' 万字';
  return n.toLocaleString() + ' 字';
}

function HighlightedSnippet({ text, ranges }: { text: string; ranges: Array<[number, number]> }): JSX.Element {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  const sorted = [...ranges].filter((r) => r[1] > r[0] && r[0] >= 0 && r[1] <= text.length).sort((a, b) => a[0] - b[0]);
  sorted.forEach(([a, b], i) => {
    if (a < cursor) return;
    if (a > cursor) nodes.push(text.slice(cursor, a));
    nodes.push(<mark key={i}>{text.slice(a, b)}</mark>);
    cursor = b;
  });
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return <>{nodes}</>;
}

export function BookLibraryPanel({ projectId, conversationId }: { projectId: string; conversationId?: string | undefined }): JSX.Element {
  const queryClient = useQueryClient();
  const setPanel = useStudio((s) => s.setPanel);
  const requestChatPrompt = useStudio((s) => s.requestChatPrompt);

  const booksQuery = useQuery({
    queryKey: ['books', projectId],
    queryFn: () => api.listBooks(projectId),
  });
  const books = booksQuery.data?.books ?? [];
  const [selectedBookId, setSelectedBookId] = useState(() => { try { return JSON.parse(localStorage.getItem('acme.workspace.sel.v1') || '{}')[projectId]?.bookId || ''; } catch { return ''; } });
  const effectiveBookId = selectedBookId || books[0]?.id || '';
  const selectedBook = books.find((b) => b.id === effectiveBookId) ?? null;

  // Center view: toc | search | characters
  const [viewMode, setViewMode] = useState<'toc' | 'search' | 'characters'>('toc');
  const [chapterQuery, setChapterQuery] = useState('');
  const [chapterOffset, setChapterOffset] = useState(0);
  const CH_PAGE = 120;

  const tocQuery = useQuery({
    queryKey: ['book-chapters', projectId, effectiveBookId, chapterOffset, chapterQuery],
    enabled: effectiveBookId !== '',
    queryFn: () => api.listBookChapters(projectId, effectiveBookId, { offset: chapterOffset, limit: CH_PAGE, ...(chapterQuery.trim() ? { titleContains: chapterQuery.trim() } : {}) }),
  });

  const [chapterNo, setChapterNo] = useState(1);
  useEffect(() => {
    const bk = books.find((b) => b.id === selectedBookId);
    if (!selectedBookId || !bk) return;
    useStudio.getState().setFocus({ bookId: selectedBookId, bookTitle: bk.title, chapterNos: [chapterNo] });
    try {
      const all = JSON.parse(localStorage.getItem('acme.workspace.sel.v1') || '{}');
      all[projectId] = { ...(all[projectId] || {}), bookId: selectedBookId, chapterNo };
      localStorage.setItem('acme.workspace.sel.v1', JSON.stringify(all));
    } catch { /* ignore */ }
  }, [selectedBookId, chapterNo, booksQuery.data, projectId]);

  useEffect(() => { setChapterNo(1); setChapterOffset(0); setChapterQuery(''); }, [effectiveBookId]);

  const chapterDetail = useQuery({
    queryKey: ['book-chapter-content', projectId, effectiveBookId, chapterNo],
    enabled: effectiveBookId !== '' && chapterNo > 0,
    queryFn: () => api.readBookChapter(projectId, effectiveBookId, chapterNo),
  });

  // Import modal state
  const [importOpen, setImportOpen] = useState(false);
  const [impTab, setImpTab] = useState<'file' | 'path' | 'paste'>('file');
  const [impTitle, setImpTitle] = useState('');
  const [impAuthor, setImpAuthor] = useState('');
  const [impPath, setImpPath] = useState('');
  const [impPaste, setImpPaste] = useState('');
  const [impSplit, setImpSplit] = useState<'auto' | 'heading' | 'chars'>('auto');
  const [impTargetChars, setImpTargetChars] = useState('4000');
  const [impBusy, setImpBusy] = useState(false);
  const [impProgress, setImpProgress] = useState(0);
  const [impMsg, setImpMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Search state
  const [sQuery, setSQuery] = useState('');
  const [sMode, setSMode] = useState<'keyword' | 'boolean' | 'regex' | 'dialogue'>('keyword');
  const [sOp, setSOp] = useState<'and' | 'or'>('and');
  const [sSpeaker, setSSpeaker] = useState('');
  const [sExclude, setSExclude] = useState('');
  const [sIgnorePunct, setSIgnorePunct] = useState(false);
  const [sChapterFrom, setSChapterFrom] = useState('');
  const [sChapterTo, setSChapterTo] = useState('');
  const [sScopeAll, setSScopeAll] = useState(false);
  const [sSort, setSSort] = useState<'relevance' | 'chapter'>('relevance');
  const [searchRes, setSearchRes] = useState<BookSearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState<string | null>(null);

  // Characters mining state
  const [charsRes, setCharsRes] = useState<{ tookMs: number; characters: BookCharacterCandidate[]; scannedChapters: number; scannedChars: number } | null>(null);
  const [charsLoading, setCharsLoading] = useState(false);
  const [creatingChar, setCreatingChar] = useState<string | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(t);
  }, [toast]);

  const groupedToc = useMemo(() => {
    const items = tocQuery.data?.items ?? [];
    const groups: Array<{ volumeNo: number; volumeTitle: string; items: typeof items }> = [];
    for (const it of items) {
      const last = groups[groups.length - 1];
      if (last && last.volumeNo === it.volumeNo) last.items.push(it);
      else groups.push({ volumeNo: it.volumeNo, volumeTitle: it.volumeTitle, items: [it] });
    }
    return groups;
  }, [tocQuery.data]);

  async function runImport(): Promise<void> {
    setImpBusy(true);
    setImpProgress(0);
    setImpMsg(null);
    try {
      const targetChars = Number(impTargetChars) || 4000;
      if (impTab === 'file') {
        const f = fileInputRef.current?.files?.[0];
        if (!f) throw new Error('请选择要导入的小说文件（.txt / .epub / .docx / .md / .zip）');
        setImpMsg('正在上传文件到项目空间…');
        const up = await uploadFileChunked(projectId, f, f.name, (p) => setImpProgress(Math.round(p * 0.6)));
        setImpProgress(65);
        setImpMsg('上传完成，正在智能分章并建立全文索引…');
        const res = await api.importBook(projectId, {
          uploadId: up.uploadId, fileName: f.name, format: (f.name.split('.').pop() ?? 'txt').toLowerCase(),
          splitMode: impSplit, targetChapterChars: targetChars,
          ...(impTitle.trim() ? { title: impTitle.trim() } : {}), ...(impAuthor.trim() ? { author: impAuthor.trim() } : {}),
        });
        finishImport(res.book.id, res.book.title, res.book.chapterCount, res.book.totalChars, res.book.encoding, res.deduplicated, res.totalDurationMs);
      } else if (impTab === 'path') {
        if (!impPath.trim()) throw new Error('请填写文件路径');
        const isRel = !/^[a-zA-Z]:[\\/]/.test(impPath.trim()) && !impPath.trim().startsWith('/');
        const res = await api.importBook(projectId, {
          ...(isRel ? { sourceWorkspaceRelPath: impPath.trim() } : { filePath: impPath.trim() }),
          splitMode: impSplit, targetChapterChars: targetChars,
          ...(impTitle.trim() ? { title: impTitle.trim() } : {}), ...(impAuthor.trim() ? { author: impAuthor.trim() } : {}),
        });
        finishImport(res.book.id, res.book.title, res.book.chapterCount, res.book.totalChars, res.book.encoding, res.deduplicated, res.totalDurationMs);
      } else {
        if (!impPaste.trim()) throw new Error('请粘贴小说正文');
        const res = await api.importBook(projectId, {
          contentText: impPaste, title: impTitle.trim() || undefined, author: impAuthor.trim() || undefined,
          splitMode: impSplit, targetChapterChars: targetChars,
        });
        finishImport(res.book.id, res.book.title, res.book.chapterCount, res.book.totalChars, res.book.encoding, res.deduplicated, res.totalDurationMs);
      }
    } catch (e) {
      setImpMsg('导入失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setImpBusy(false);
    }
  }

  function finishImport(bookId: string, title: string, chapters: number, chars: number, encoding: string, dedup: boolean, ms: number): void {
    void queryClient.invalidateQueries({ queryKey: ['books', projectId] });
    setSelectedBookId(bookId);
    setViewMode('toc');
    setImportOpen(false);
    setImpProgress(100);
    setImpMsg(null);
    setImpPaste('');
    setToast((dedup ? '该书内容已导入过，已为你打开：' : '导入成功：') + '《' + title + '》共 ' + chapters + ' 章（' + fmtWan(chars) + '，编码 ' + encoding + '，耗时 ' + ms + 'ms）');
  }

  async function runSearch(): Promise<void> {
    if (!sQuery.trim() && !sSpeaker.trim()) { setSearchErr('请输入搜索关键词，或填写角色名检索其台词'); return; }
    setSearching(true);
    setSearchErr(null);
    setViewMode('search');
    try {
      const res = await api.searchBook(projectId, {
        ...(sScopeAll || !effectiveBookId ? {} : { bookId: effectiveBookId }),
        query: sQuery, mode: sMode, operator: sOp,
        ...(sSpeaker.trim() ? { speaker: sSpeaker.trim() } : {}),
        ...(sExclude.trim() ? { excludeTerms: sExclude.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean) } : {}),
        ignorePunctuation: sIgnorePunct,
        ...(sChapterFrom.trim() ? { chapterFrom: Number(sChapterFrom) } : {}),
        ...(sChapterTo.trim() ? { chapterTo: Number(sChapterTo) } : {}),
        sort: sSort, maxResults: 50, maxSnippetsPerChapter: 3, contextChars: 55,
      });
      setSearchRes(res);
    } catch (e) {
      setSearchErr(e instanceof ApiError ? e.message : '搜索失败');
    } finally {
      setSearching(false);
    }
  }

  async function runCharacters(): Promise<void> {
    setCharsLoading(true);
    setViewMode('characters');
    try {
      const r = await api.analyzeBookCharacters(projectId, { ...(effectiveBookId ? { bookId: effectiveBookId } : {}), limit: 40 });
      setCharsRes(r);
    } catch (e) {
      setToast('角色挖掘失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setCharsLoading(false);
    }
  }

  async function createCharAsset(name: string): Promise<void> {
    setCreatingChar(name);
    try {
      const r = await api.ensureBookCharacterAssets(projectId, [name]);
      const item = r.items[0];
      setToast(item?.created ? '已创建角色资产「' + name + '」，可在「资产」页为其生成形象并绑定音色' : '角色资产「' + name + '」已存在');
      void queryClient.invalidateQueries({ queryKey: ['assets', projectId] });
      if (charsRes) void runCharacters();
    } catch (e) {
      setToast('创建角色失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setCreatingChar(null);
    }
  }

  function askAgentToCastVoice(c: BookCharacterCandidate): void {
    const lines = c.sampleLines.slice(0, 3).map((l) => '  · 第' + l.chapterNo + '章：“' + l.text + '”').join('\n');
    const prompt = [
      '请为原著角色「' + c.name + '」在项目中完成参考音色匹配和绑定。',
      '原著角色挖掘线索：性别倾向 ' + (c.genderHint === 'female' ? '偏女声' : c.genderHint === 'male' ? '偏男声' : '需结合原文判断') + '；声线建议：' + c.voiceDirectionHints.join('、') + '。',
      lines ? '代表台词：\n' + lines : '',
      '请先用 list_project_voices 和 analyze_voice_track 查看项目里现有的音视频/音频素材的声线画像，挑选声线标签与上述人设最贴合的干净片段，用 extract_reference_voice 提取，再用 bind_character_voice（characterName="' + c.name + '"）绑定（若已有平台音色库 ID 也可传 upstreamVoiceAssetId 兼容 H3）。如果现有素材都不合适，请告诉我缺少什么声线的参考素材。',
    ].filter(Boolean).join('\n');
    requestChatPrompt(prompt, false);
    setPanel('chat');
  }

  function askAgentToAdapt(): void {
    const b = selectedBook ?? books[0];
    if (!b) { setToast('请先导入一本原著小说'); return; }
    const ch = chapterDetail.data?.chapter;
    const scope = ch ? '重点先读第 ' + ch.chapterNo + ' 章「' + ch.title + '」（bookId="' + b.id + '"）' : '先用 list_book_chapters 看目录再读第 1-3 章（bookId="' + b.id + '"）';
    const prompt = '请把已导入的原著《' + b.title + '》改编成短剧/漫剧剧本。' + scope + '，用 read_book_chapters 读原文、必要时用 search_book 核对前后伏笔与人物关系，先给我这一段的短剧节奏改编方案（开场钩子、冲突、台词保留与集数切分建议），再按我们的创作定位写第 1 集剧本。';
    requestChatPrompt(prompt, false);
    setPanel('chat');
  }

  const currentCh = chapterDetail.data?.chapter;
  const totalChapters = selectedBook?.chapterCount ?? chapterDetail.data?.chapterCount ?? 0;

  return (
    <div className="bk-wrap" data-testid="book-library-panel">
      <header className="bk-topbar">
        <div className="bk-title-block">
          <h2>原著小说库 <small>多格式导入 · 自动分章 · 全文毫秒检索 · 角色声线选角</small></h2>
          <p>支持 TXT（自动识别 GBK/UTF-8）· EPUB · Word(DOCX) · ZIP 多章包 · Markdown。导入后 Agent 可随时读指定章节、高级全文检索、挖角色配声音。</p>
        </div>
        <div className="bk-top-actions">
          <button type="button" className="flat" disabled={!selectedBook} onClick={askAgentToAdapt} data-testid="book-ask-adapt-btn">✦ 让 Agent 改编当前内容</button>
          <button type="button" className="solid" onClick={() => setImportOpen(true)} data-testid="book-import-open-btn">＋ 导入原著小说</button>
        </div>
      </header>

      {books.length === 0 ? (
        <div className="bk-empty" data-testid="book-empty-state">
          <div className="bk-empty-icon" aria-hidden="true">📚</div>
          <h3>还没有导入原著</h3>
          <p>导入一本网络小说或剧本书，系统会自动识别编码、智能分卷分章并建立中文全文索引（百万字毫秒级检索）。<br />之后你可以直接对 Agent 说：「读一下第 12 到 15 章」「搜一下原著里提到‘异火’的所有伏笔」「把第三章改编成漫剧分镜」。 </p>
          <div className="bk-empty-actions">
            <button type="button" className="solid" onClick={() => setImportOpen(true)}>选择小说文件导入</button>
            <button type="button" className="flat" onClick={() => { setImpTab('paste'); setImportOpen(true); }}>直接粘贴文本导入</button>
          </div>
          <div className="bk-feature-grid">
            <div><b>智能分章</b><span>第X卷/章/回、楔子/番外/Chapter N、Markdown #，无标题按段落句末断章</span></div>
            <div><b>高级全文搜索</b><span>多词 AND/OR、+必须 -排除、正则、跨标点、按角色找台词、排除词</span></div>
            <div><b>角色挖掘配音色</b><span>统计说话人台词归属、提及次数与称谓线索，推荐声线方向一键匹配音色</span></div>
          </div>
        </div>
      ) : (
        <div className="bk-body">
          {/* Left column: bookshelf & search */}
          <aside className="bk-left">
            <div className="bk-left-sec">
              <div className="bk-sec-label"><span>书架（{books.length}）</span></div>
              <ul className="bk-booklist" data-testid="book-list">
                {books.map((b) => (
                  <li key={b.id}>
                    <button type="button" className={'bk-bookitem' + (b.id === effectiveBookId ? ' is-on' : '')} onClick={() => setSelectedBookId(b.id)}>
                      <b>{b.title}</b>
                      <small>{b.chapterCount} 章 · {fmtWan(b.totalChars)} · {b.format.toUpperCase()}</small>
                    </button>
                    <button type="button" className="bk-del" title="从项目移除这本书（不删原文件）" onClick={async () => {
                      if (!window.confirm('确定将《' + b.title + '》从项目原著库移除吗？（不会删除你电脑上的原文件）')) return;
                      await api.deleteBook(projectId, b.id);
                      if (selectedBookId === b.id) setSelectedBookId('');
                      void queryClient.invalidateQueries({ queryKey: ['books', projectId] });
                    }}>×</button>
                  </li>
                ))}
              </ul>
            </div>

            <div className="bk-left-sec bk-search-box" data-testid="book-search-panel">
              <div className="bk-sec-label"><span>高级全文搜索</span><span className="bk-fts-badge">FTS5 索引</span></div>
              <textarea rows={2} placeholder={sMode === 'regex' ? '正则表达式，如：林.{1,3}剑' : sMode === 'boolean' ? '如：+林动 -绫清竹 "生死符" OR 异火' : '输入关键词，多个词用空格分隔'} value={sQuery} onChange={(e) => setSQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void runSearch(); }} data-testid="book-search-query" />

              <div className="bk-search-grid">
                <label>模式
                  <select value={sMode} onChange={(e) => setSMode(e.target.value as typeof sMode)} data-testid="book-search-mode">
                    <option value="keyword">关键词</option>
                    <option value="boolean">布尔表达式</option>
                    <option value="regex">正则表达式</option>
                    <option value="dialogue">仅搜台词对话</option>
                  </select>
                </label>
                <label>多词关系
                  <select value={sOp} disabled={sMode !== 'keyword'} onChange={(e) => setSOp(e.target.value as 'and' | 'or')}>
                    <option value="and">同时包含</option>
                    <option value="or">任一包含</option>
                  </select>
                </label>
                <label>说话人（台词归属）
                  <input type="text" placeholder="如：林动（找他说的话）" value={sSpeaker} onChange={(e) => setSSpeaker(e.target.value)} data-testid="book-search-speaker" />
                </label>
                <label>排除词（逗号分隔）
                  <input type="text" placeholder="不想出现的词" value={sExclude} onChange={(e) => setSExclude(e.target.value)} />
                </label>
                <label>起始章号
                  <input type="number" min={1} placeholder="不限" value={sChapterFrom} onChange={(e) => setSChapterFrom(e.target.value)} />
                </label>
                <label>结束章号
                  <input type="number" min={1} placeholder="不限" value={sChapterTo} onChange={(e) => setSChapterTo(e.target.value)} />
                </label>
              </div>

              <div className="bk-check-row">
                <label><input type="checkbox" checked={sIgnorePunct} onChange={(e) => setSIgnorePunct(e.target.checked)} data-testid="book-search-ignore-punct" />忽略标点换行</label>
                <label><input type="checkbox" checked={sScopeAll} onChange={(e) => setSScopeAll(e.target.checked)} />搜全部书籍</label>
                <label>排序
                  <select value={sSort} onChange={(e) => setSSort(e.target.value as 'relevance' | 'chapter')}>
                    <option value="relevance">相关度</option>
                    <option value="chapter">章节顺序</option>
                  </select>
                </label>
              </div>

              <button type="button" className="solid bk-search-btn" disabled={searching} onClick={() => void runSearch()} data-testid="book-search-btn">
                {searching ? '搜索中…' : '搜索全书'}
              </button>
              {searchErr ? <p className="error-inline" role="alert">{searchErr}</p> : null}
            </div>

            <div className="bk-left-sec">
              <button type="button" className={'flat bk-char-btn' + (viewMode === 'characters' ? ' is-on' : '')} onClick={() => void runCharacters()} data-testid="book-mine-chars-btn">
                ◈ 挖掘原著角色 & 声线匹配
              </button>
            </div>
          </aside>

          {/* Center column: TOC / Search hits / Characters */}
          <section className="bk-mid">
            <div className="bk-mid-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={viewMode === 'toc'} className={viewMode === 'toc' ? 'on' : ''} onClick={() => setViewMode('toc')} data-testid="book-tab-toc">目录 {selectedBook ? '(' + selectedBook.chapterCount + ')' : ''}</button>
              <button type="button" role="tab" aria-selected={viewMode === 'search'} className={viewMode === 'search' ? 'on' : ''} onClick={() => setViewMode('search')} data-testid="book-tab-search">搜索结果{searchRes ? ' (' + searchRes.matchedChapters + ')' : ''}</button>
              <button type="button" role="tab" aria-selected={viewMode === 'characters'} className={viewMode === 'characters' ? 'on' : ''} onClick={() => setViewMode('characters')} data-testid="book-tab-chars">角色选角{charsRes ? ' (' + charsRes.characters.length + ')' : ''}</button>
            </div>

            {viewMode === 'toc' ? (
              <div className="bk-mid-content">
                <div className="bk-toc-filter">
                  <input type="text" placeholder="按章节标题过滤，回车跳转…" value={chapterQuery} onChange={(e) => { setChapterOffset(0); setChapterQuery(e.target.value); }} data-testid="book-toc-filter" />
                </div>
                <div className="bk-toc-scroll" data-testid="book-toc-list">
                  {tocQuery.isLoading ? <p className="muted small" style={{ padding: 12 }}>加载目录中…</p> : null}
                  {groupedToc.map((g) => (
                    <div key={g.volumeNo} className="bk-volgroup">
                      {g.volumeTitle ? <div className="bk-volhead">{g.volumeTitle}</div> : null}
                      {g.items.map((c) => (
                        <button key={c.id} type="button" className={'bk-chitem' + (c.chapterNo === chapterNo ? ' is-on' : '')} data-chapter-no={c.chapterNo} onClick={() => setChapterNo(c.chapterNo)}>
                          <span className="bk-ch-no">{c.chapterNo}</span>
                          <span className="bk-ch-main">
                            <b>{c.title}</b>
                            {c.preview ? <small>{c.preview}</small> : null}
                          </span>
                          <span className="bk-ch-size">{c.charCount}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
                <div className="bk-toc-pager">
                  <button type="button" className="flat" disabled={chapterOffset === 0} onClick={() => setChapterOffset(Math.max(0, chapterOffset - CH_PAGE))}>上一页</button>
                  <small>{tocQuery.data ? (chapterOffset + 1) + '–' + Math.min(tocQuery.data.total, chapterOffset + CH_PAGE) + ' / ' + tocQuery.data.total : ''}</small>
                  <button type="button" className="flat" disabled={!tocQuery.data || chapterOffset + CH_PAGE >= tocQuery.data.total} onClick={() => setChapterOffset(chapterOffset + CH_PAGE)}>下一页</button>
                </div>
              </div>
            ) : null}

            {viewMode === 'search' ? (
              <div className="bk-mid-content">
                {searchRes ? (
                  <div className="bk-search-stats" data-testid="book-search-stats">
                    命中 <b>{searchRes.matchedChapters}</b> 章 / <b>{searchRes.totalMatches}</b> 处 · 耗时 <b>{searchRes.tookMs}ms</b>
                    {searchRes.usedFtsPrefilter ? <span className="chip ok">FTS 加速</span> : null}
                    <span className="muted small">（点击章节或片段可直接跳转阅读）</span>
                  </div>
                ) : <div className="bk-search-stats">输入搜索条件后点击「搜索全书」，或 Ctrl+Enter 快速搜索</div>}
                <div className="bk-toc-scroll" data-testid="book-search-results">
                  {(searchRes?.results ?? []).map((hit: BookSearchHit) => (
                    <div key={hit.chapterId} className="bk-hit-card">
                      <button type="button" className="bk-hit-head" onClick={() => { if (hit.bookId !== effectiveBookId) setSelectedBookId(hit.bookId); setChapterNo(hit.chapterNo); }}>
                        <b>第 {hit.chapterNo} 章 · {hit.title}</b>
                        <span>{hit.matchCount} 处命中</span>
                      </button>
                      <small className="muted">{hit.bookTitle}{hit.volumeTitle ? ' / ' + hit.volumeTitle : ''}</small>
                      {hit.snippets.map((sn, idx) => (
                        <button type="button" key={idx} className="bk-snippet" onClick={() => { if (hit.bookId !== effectiveBookId) setSelectedBookId(hit.bookId); setChapterNo(hit.chapterNo); }}>
                          <HighlightedSnippet text={sn.text} ranges={sn.highlights} />
                        </button>
                      ))}
                    </div>
                  ))}
                  {searchRes && searchRes.results.length === 0 ? <p className="muted small" style={{ padding: 16 }}>未找到匹配内容。可尝试减少同时包含词、改 OR 关系，或开启「忽略标点换行」。</p> : null}
                </div>
              </div>
            ) : null}

            {viewMode === 'characters' ? (
              <div className="bk-mid-content bk-chars-scroll" data-testid="book-characters-results">
                {charsLoading ? <p className="muted small" style={{ padding: 16 }}>正在全书统计说话人台词与角色称谓线索…</p> : null}
                {!charsLoading && charsRes ? <div className="bk-search-stats">扫描 {charsRes.scannedChapters} 章 / {(charsRes.scannedChars / 10000).toFixed(1)} 万字 · 耗时 {charsRes.tookMs}ms · 发现 {charsRes.characters.length} 个活跃角色</div> : null}
                {!charsLoading && (charsRes?.characters ?? []).map((c) => (
                  <article key={c.name} className="bk-char-card" data-char-name={c.name}>
                    <div className="bk-char-head">
                      <div>
                        <b className="bk-char-name">{c.name}</b>
                        <span className={'chip ' + (c.genderHint === 'female' ? 'ok' : c.genderHint === 'male' ? 'info' : 'neutral')}>
                          {c.genderHint === 'female' ? '偏女声线索' : c.genderHint === 'male' ? '偏男声线索' : '性别待核'}
                        </span>
                        {c.existingAsset?.hasVoice ? <span className="chip ok">已绑音色</span> : c.existingAsset ? <span className="chip neutral">已有角色资产</span> : <span className="chip neutral">未建资产</span>}
                      </div>
                    </div>
                    <div className="bk-char-metrics">
                      台词归属 <b>{c.dialogueCount}</b> 次 · 全文提及 <b>{c.mentionCount}</b> 次 · 出场 {c.chapterCount} 章（第 {c.firstChapterNo ?? '-'} – {c.lastChapterNo ?? '-'} 章）
                    </div>
                    <div className="bk-char-tags">{c.voiceDirectionHints.map((h) => <span key={h} className="bk-tag">{h}</span>)}</div>
                    {c.appearanceHints.length > 0 ? <p className="bk-char-app">外貌/描写：{c.appearanceHints[0]!.snippet}（第 {c.appearanceHints[0]!.chapterNo} 章）</p> : null}
                    {c.sampleLines.slice(0, 2).map((l, i) => (
                      <p key={i} className="bk-char-line">“{l.text}” <button type="button" className="link" onClick={() => { setChapterNo(l.chapterNo); setViewMode('toc'); }}>P{l.chapterNo}</button></p>
                    ))}
                    <div className="bk-char-actions">
                      <button type="button" className="flat" disabled={creatingChar === c.name} onClick={() => { if (c.existingAsset) setPanel('assets'); else void createCharAsset(c.name); }}>
                        {c.existingAsset ? '查看角色资产 →' : (creatingChar === c.name ? '创建中…' : '＋ 创建角色资产')}
                      </button>
                      <button type="button" className="solid" onClick={() => askAgentToCastVoice(c)}>✦ 让 Agent 匹配并绑定音色</button>
                    </div>
                  </article>
                ))}
              </div>
            ) : null}
          </section>

          {/* Right column: chapter reader */}
          <section className="bk-reader" data-testid="book-reader">
            <div className="bk-reader-bar">
              <div className="bk-reader-nav">
                <button type="button" className="flat" disabled={!effectiveBookId || chapterNo <= 1} onClick={() => setChapterNo(Math.max(1, chapterNo - 1))} data-testid="book-prev-ch">← 上一章</button>
                <div className="bk-ch-jump">
                  <span>第</span>
                  <input type="number" min={1} max={Math.max(1, totalChapters)} value={chapterNo} onChange={(e) => {
                    const n = Math.max(1, Math.min(Math.max(1, totalChapters), Number(e.target.value) || 1));
                    setChapterNo(n);
                    setChapterOffset(Math.floor((n - 1) / CH_PAGE) * CH_PAGE);
                  }} data-testid="book-ch-no-input" />
                  <span>/ {totalChapters} 章</span>
                </div>
                <button type="button" className="flat" disabled={!effectiveBookId || chapterNo >= totalChapters} onClick={() => setChapterNo(Math.min(totalChapters, chapterNo + 1))} data-testid="book-next-ch">下一章 →</button>
              </div>
              {currentCh ? <small className="muted">{currentCh.volumeTitle ? currentCh.volumeTitle + ' · ' : ''}{currentCh.charCount.toLocaleString()} 字</small> : null}
              {currentCh ? (
                <button type="button" className="flat bk-adapt-ch-btn" data-testid="book-adapt-current-ch" onClick={() => {
                  const bk = books.find((b) => b.id === effectiveBookId);
                  useStudio.getState().setAssistantOpen(true);
                  useStudio.getState().requestChatPrompt('请用 read_book_chapters 精读当前原著《' + (bk?.title || '') + '》第 ' + chapterNo + ' 章（bookId=' + effectiveBookId + '，章节标题「' + currentCh.title + '」），把它改编成短剧/漫剧的剧本场次与对白（保留名场面台词和人物性格），先用 save_script 保存为新场次/剧本草稿并告诉我改编思路；如果需要先结合前后章请自行读取第 ' + Math.max(1, chapterNo - 1) + ' 到 ' + (chapterNo + 1) + ' 章。', true, conversationId || useStudio.getState().activeConversationId, 'global-assistant');
                }}>✦ 改编本章</button>
              ) : null}
            </div>
            <div className="bk-reader-scroll" onMouseUp={() => {
              const t = window.getSelection()?.toString().trim() || '';
              if (t.length >= 2 && t.length <= 1500) useStudio.getState().setFocus({ scriptQuote: t.slice(0, 1000) });
            }}>
              {!effectiveBookId ? <p className="muted">请选择或导入一本书</p> : null}
              {chapterDetail.isLoading ? <p className="muted">正在加载章节正文…</p> : null}
              {currentCh ? (
                <article className="bk-prose" data-testid="book-chapter-content">
                  <h3>{currentCh.title}</h3>
                  {currentCh.content.split(/\n+/).map((para, i) => <p key={i}>{para}</p>)}
                </article>
              ) : null}
            </div>
            {conversationId ? <div className="bk-reader-foot muted small">提示：在对话中也可以直接让 Agent 读这本书的任意章节。</div> : null}
          </section>
        </div>
      )}

      {/* Import Modal */}
      {importOpen ? (
        <div className="bk-modal-backdrop" role="dialog" aria-modal="true" aria-label="导入原著小说" data-testid="book-import-modal">
          <div className="bk-modal">
            <div className="bk-modal-head">
              <h3>导入原著小说</h3>
              <button type="button" className="flat" onClick={() => setImportOpen(false)} aria-label="关闭">×</button>
            </div>
            <div className="bk-imp-tabs" role="tablist">
              <button type="button" className={impTab === 'file' ? 'on' : ''} onClick={() => setImpTab('file')} data-testid="book-imp-tab-file">上传本地文件</button>
              <button type="button" className={impTab === 'path' ? 'on' : ''} onClick={() => setImpTab('path')} data-testid="book-imp-tab-path">本机/目录路径导入（大文件免上传）</button>
              <button type="button" className={impTab === 'paste' ? 'on' : ''} onClick={() => setImpTab('paste')} data-testid="book-imp-tab-paste">粘贴文本</button>
            </div>
            <div className="bk-modal-body">
              {impTab === 'file' ? (
                <label className="bk-field">选择小说文件（支持 .txt / .epub / .docx / .md / .zip 打包多章文本）
                  <input ref={fileInputRef} type="file" accept=".txt,.md,.markdown,.epub,.docx,.zip,text/plain,text/markdown,application/epub+zip,application/zip" data-testid="book-file-input" />
                </label>
              ) : null}
              {impTab === 'path' ? (
                <label className="bk-field">文件路径
                  <input type="text" placeholder="本机绝对路径（如 D:/小说/原著.txt）或项目授权目录内相对路径（如 原著/小说.txt）" value={impPath} onChange={(e) => setImpPath(e.target.value)} data-testid="book-path-input" />
                </label>
              ) : null}
              {impTab === 'paste' ? (
                <label className="bk-field">粘贴小说正文
                  <textarea rows={8} placeholder="粘贴带‘第一章 …’章节标题的小说正文，系统会自动识别章节…" value={impPaste} onChange={(e) => setImpPaste(e.target.value)} />
                </label>
              ) : null}
              <div className="bk-imp-grid">
                <label className="bk-field">书名（留空取文件名或书籍元数据）
                  <input type="text" value={impTitle} onChange={(e) => setImpTitle(e.target.value)} placeholder="如：剑来" data-testid="book-title-input" />
                </label>
                <label className="bk-field">作者（选填）
                  <input type="text" value={impAuthor} onChange={(e) => setImpAuthor(e.target.value)} />
                </label>
                <label className="bk-field">分章方式
                  <select value={impSplit} onChange={(e) => setImpSplit(e.target.value as 'auto' | 'heading' | 'chars')}>
                    <option value="auto">智能自动（推荐：识别回目，无标题自动断章）</option>
                    <option value="heading">严格按章节标题分章</option>
                    <option value="chars">纯按目标字数断章</option>
                  </select>
                </label>
                <label className="bk-field">目标单章字数（无标题断章/超长章细分参考）
                  <input type="number" min={800} max={30000} step={500} value={impTargetChars} onChange={(e) => setImpTargetChars(e.target.value)} />
                </label>
              </div>
              {impBusy ? <p className="bk-progress-line" role="status">{impMsg}{impProgress > 0 ? '（' + impProgress + '%）' : ''}</p> : null}
              {!impBusy && impMsg ? <p className="error-inline" role="alert">{impMsg}</p> : null}
            </div>
            <div className="bk-modal-foot">
              <button type="button" className="flat" onClick={() => setImportOpen(false)}>取消</button>
              <button type="button" className="solid" disabled={impBusy} onClick={() => void runImport()} data-testid="book-import-submit-btn">
                {impBusy ? '导入并建立索引中…' : '开始导入并自动分章'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? <div className="bk-toast" role="status" data-testid="book-toast">{toast}</div> : null}
    </div>
  );
}
