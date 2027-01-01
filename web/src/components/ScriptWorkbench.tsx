import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import {
  alignDraft, assembleRevision, breakdownShots, countChanges, diffParagraphs, impactedShots, rebaseShotSpans,
  shotsDraftPayload, type DraftShot, type ScriptDelta,
} from '../lib/scriptDiff';
import { useStudio } from '../state/store';
import { clearScriptDraft, readScriptDraft, writeScriptDraft } from '../lib/draftStorage';
import type { DraftValidationResult, ScriptRevision, Shot } from '../lib/types';

/**
 * Screenplay workbench (task P3-02): script versions, paragraph references and structured shot
 * breakdown.
 *
 * The editor forks a draft from a chosen saved revision. Saving creates a new revision whose
 * parent is that base and whose paragraphs keep the paragraph ids of the text they replace, so
 * every shot source span that pointed at a kept paragraph still resolves. Next to the editor the
 * diff against the base lists each changed paragraph; the author adopts changes one by one
 * before saving (or saves the whole draft), sees which shots cite a changed paragraph, and can
 * then point those shots at the new revision. The breakdown produces a deterministic shot list
 * whose source spans are validated by the server's `shots` draft schema.
 */
const KIND_LABEL: Record<ScriptDelta['kind'], string> = { same: '未改动', modified: '修改', added: '新增', removed: '删除' };

interface BreakdownState {
  baseRevisionId: string;
  drafts: DraftShot[];
  validation: DraftValidationResult | null;
}

function splitDraft(text: string): string[] {
  return text.split(/\r?\n[ \t]*\r?\n/).map((block) => block.trim()).filter((block) => block.length > 0);
}

export function ScriptWorkbench({ projectId, conversationId }: { projectId: string; conversationId: string | undefined }): JSX.Element {
  const queryClient = useQueryClient();
  const setNotice = useStudio((state) => state.setNotice);
  const notice = useStudio((state) => state.notice);
  const episodes = useQuery({ queryKey: ['episodes', projectId], queryFn: async () => api.episodes(projectId) });
  const [episodeId, setEpisodeId] = useState<string | null>(null);

  useEffect(() => {
    const list = episodes.data?.episodes ?? [];
    if (list.length === 0) return;
    if (episodeId === null || !list.some((entry) => entry.id === episodeId)) setEpisodeId(list[0].id);
  }, [episodes.data, episodeId]);

  const revisions = useQuery({
    queryKey: ['script-revisions', projectId, episodeId],
    queryFn: async () => api.scriptRevisions(projectId, episodeId ?? undefined),
    enabled: episodeId !== null,
  });
  const shots = useQuery({ queryKey: ['shots', projectId], queryFn: async () => api.shots(projectId) });

  const list = revisions.data?.revisions ?? [];
  const latest: ScriptRevision | undefined = list[list.length - 1];
  const [baseId, setBaseId] = useState<string | null>(null);
  const base: ScriptRevision | undefined = useMemo(() => {
    if (baseId !== null) return list.find((entry) => entry.id === baseId) ?? latest;
    return latest;
  }, [list, baseId, latest]);

  const [text, setText] = useState('');
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [adopted, setAdopted] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [breakdown, setBreakdown] = useState<BreakdownState | null>(null);
  const [breakdownError, setBreakdownError] = useState<string | null>(null);
  const [repointing, setRepointing] = useState(false);
  const [repointNote, setRepointNote] = useState<string | null>(null);
  const setFocus = useStudio((s) => s.setFocus);
  const [draftInfo, setDraftInfo] = useState<{ restored: boolean; savedAt: string | null; staleBase: boolean }>({ restored: false, savedAt: null, staleBase: false });
  // Tracks exact text last loaded from base / local draft or typed by user; StrictMode-replay safe.
  const lastSyncedTextRef = useRef<string | null>(null);

  useEffect(() => {
    if (base === undefined || episodeId === null) return;
    const key = projectId + ':' + episodeId + ':' + base.id;
    if (loadedFor === key) return;
    const currentBaseText = base.paragraphs.map((p) => p.text).join('\n\n');
    const stored = readScriptDraft(projectId, episodeId, base.id);
    let nextText = currentBaseText;
    let restored = false;
    let savedAt: string | null = null;
    let staleBase = false;
    if (stored && stored.text.trim() && stored.text !== currentBaseText) {
      nextText = stored.text;
      restored = true;
      savedAt = stored.updatedAt;
      staleBase = new Date(base.createdAt).getTime() > new Date(stored.updatedAt).getTime() + 1000;
    } else if (stored && stored.text === currentBaseText) {
      clearScriptDraft(projectId, episodeId, base.id);
    }
    lastSyncedTextRef.current = nextText;
    setLoadedFor(key);
    setText(nextText);
    setDraftInfo({ restored, savedAt, staleBase });
    setAdopted(new Set());
    setError(null);
    setRepointNote(null);
    setBreakdown(null);
    setBreakdownError(null);
  }, [base, loadedFor, projectId, episodeId]);

  // Auto-persist unsaved draft locally (debounced 400ms).
  // Only writes when editor text belongs to the currently loaded (episode, baseRevision) key, and NEVER
  // clears localStorage implicitly when text === baseText (that would erase restored drafts during base
  // transitions). Local drafts are cleared ONLY on explicit Save success or explicit user discard.
  useEffect(() => {
    if (base === undefined || episodeId === null) return undefined;
    const currentKey = projectId + ':' + episodeId + ':' + base.id;
    if (loadedFor !== currentKey) return undefined;
    const curBaseText = base.paragraphs.map((p) => p.text).join('\n\n');
    if (text === curBaseText) return undefined;
    if (lastSyncedTextRef.current !== text) return undefined;
    const t = window.setTimeout(() => {
      const nowIso = new Date().toISOString();
      const ok = writeScriptDraft({ projectId, episodeId, baseRevisionId: base.id, text, updatedAt: nowIso });
      if (ok) setDraftInfo((prev) => ({ ...prev, savedAt: nowIso, restored: true }));
    }, 350);
    return () => window.clearTimeout(t);
  }, [text, base, loadedFor, projectId, episodeId]);

  // Share current episode with director assistant context
  useEffect(() => {
    const ep = (episodes.data?.episodes ?? []).find((e) => e.id === episodeId);
    setFocus({ episodeId, ...(ep ? { episodeLabel: '第 ' + ep.episodeNo + ' 集' + (ep.title ? '·' + ep.title : '') } : {}) });
  }, [episodeId, episodes.data, setFocus]);

  // Sync selected text in script editor to global focus so Agent understands「把这里改成…」
  const handleEditorSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>): void => {
    const el = e.currentTarget;
    const s = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? s;
    const snippet = end > s ? el.value.slice(s, end).trim().slice(0, 1000) : '';
    setFocus({ scriptQuote: snippet || undefined });
  };

  const baseParas = base?.paragraphs ?? [];
  const baseText = useMemo(() => baseParas.map((p) => p.text).join('\n\n'), [baseParas]);
  const draftDirty = text !== baseText;
  const diff = useMemo(
    () => diffParagraphs(baseParas.map((p) => ({ paragraphId: p.paragraphId, text: p.text })), alignDraft(baseParas.map((p) => ({ paragraphId: p.paragraphId, text: p.text })), splitDraft(text))),
    [baseParas, text],
  );
  const counts = countChanges(diff);
  const affected = useMemo(
    () => (base === undefined ? [] : impactedShots((shots.data?.shots ?? []) as Shot[], diff, base.id)),
    [shots.data, diff, base],
  );
  // Shots that cite any revision other than the newest saved one stay flagged after a save so
  // they can be pointed at the current version once the draft is clean.
  const staleShots = useMemo(() => {
    if (latest === undefined) return [];
    return ((shots.data?.shots ?? []) as Shot[]).filter((shot) => (shot.sourceSpans ?? []).some((span) => span.revisionId !== latest.id));
  }, [shots.data, latest]);
  const pending = diff.filter((item) => item.kind !== 'same');
  const diffDirty = pending.length > 0;
  const dirty = diffDirty || draftDirty;
  const allAdopted = pending.length > 0 && pending.every((item) => adopted.has(item.key));

  // Saving with a partial adoption writes only the ticked changes on top of the base text.
  const partial = adopted.size > 0 && !allAdopted;

  function toggle(key: string): void {
    setAdopted((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  async function save(): Promise<void> {
    if (base === undefined) return;
    const paragraphs = assembleRevision(diff, adopted);
    if (paragraphs.length === 0) { setError('剧本至少要保留一段'); return; }
    setSaving(true);
    setError(null);
    try {
      const created = await api.createScriptRevision(projectId, {
        episodeId: base.episodeId,
        paragraphs,
        parentRevisionId: base.id,
        title: base.title || ('第 ' + (base.revisionNo + 1) + ' 版'),
        summary: partial ? '在 v' + base.revisionNo + ' 基础上采纳了 ' + adopted.size + ' 项改动' : '在 v' + base.revisionNo + ' 基础上修订',
      });
      await queryClient.invalidateQueries({ queryKey: ['script-revisions', projectId, episodeId] });
      await queryClient.invalidateQueries({ queryKey: ['project-events', projectId] });
      if (episodeId) clearScriptDraft(projectId, episodeId, base.id);
      clearScriptDraft(projectId, base.episodeId, base.id);
      setDraftInfo({ restored: false, savedAt: null, staleBase: false });
      const createdText = created.paragraphs.map((p) => p.text).join('\n\n');
      lastSyncedTextRef.current = createdText;
      setBaseId(created.id);
      setLoadedFor(projectId + ':' + base.episodeId + ':' + created.id);
      setText(created.paragraphs.map((p) => p.text).join('\n\n'));
      setAdopted(new Set());
      setBreakdown(null);
      setBreakdownError(null);
      setNotice('剧本已保存为第 ' + created.revisionNo + ' 版，段落引用保持可查');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '保存剧本失败');
    } finally {
      setSaving(false);
    }
  }

  async function validateBreakdown(): Promise<void> {
    setBreakdownError(null);
    const source = base;
    if (source === undefined) return;
    const drafts = breakdownShots(source.paragraphs.map((p) => ({ paragraphId: p.paragraphId, ordinal: p.ordinal, text: p.text })));
    if (drafts.length === 0) { setBreakdownError('当前版本没有可以拆成镜头的段落'); return; }
    if (conversationId === undefined) {
      setBreakdown({ baseRevisionId: source.id, drafts, validation: null });
      setBreakdownError('已生成 ' + drafts.length + ' 个拆镜草稿；当前没有对话，无法调用服务端 schema 校验。');
      return;
    }
    try {
      const validation = await api.validateDraft(conversationId, { kind: 'shots', draft: shotsDraftPayload(drafts) });
      setBreakdown({ baseRevisionId: source.id, drafts, validation });
      if (!validation.valid) {
        const hint = validation.repairHints[0] ?? validation.issues[0]?.message ?? validation.outcome;
        setBreakdownError('服务端校验未通过：' + hint);
      }
    } catch (cause) {
      setBreakdownError(cause instanceof ApiError ? cause.message : '拆镜校验失败');
    }
  }

  /** Points shots that still cite an older revision at the newest one, clamped to its text. */
  async function repointShots(): Promise<void> {
    const target = latest;
    if (target === undefined) return;
    setRepointing(true);
    setRepointNote(null);
    try {
      const texts = new Map(target.paragraphs.map((p) => [p.paragraphId, p.text]));
      let moved = 0;
      const skipped: string[] = [];
      for (const shot of staleShots) {
        const spans = shot.sourceSpans ?? [];
        const olderRevs = [...new Set(spans.filter((span) => span.revisionId !== target.id).map((span) => span.revisionId))];
        const movedSpans = olderRevs.flatMap((rev) => rebaseShotSpans(spans.filter((span) => span.revisionId === rev), rev, target.id, texts));
        // A paragraph deleted in the new version cannot be re-pointed; leave that shot untouched.
        if (movedSpans.some((span) => !texts.has(span.paragraphId))) { skipped.push('#' + shot.shotNo); continue; }
        const kept = spans.filter((span) => span.revisionId === target.id);
        const merged = [...kept, ...movedSpans].map((s) => ({ revisionId: s.revisionId, paragraphId: s.paragraphId, startOffset: s.startOffset, endOffset: s.endOffset }));
        await api.updateShot(projectId, shot.id, { expectedLockVersion: shot.lockVersion, sourceSpans: merged, changeSummary: '剧本更新后指向第 ' + target.revisionNo + ' 版' });
        moved += 1;
      }
      await queryClient.invalidateQueries({ queryKey: ['shots', projectId] });
      setRepointNote('已把 ' + moved + ' 个镜头指向第 ' + target.revisionNo + ' 版' + (skipped.length > 0 ? '；' + skipped.join('、') + ' 引用的段落已不在新版本里，保持原样' : ''));
    } catch (cause) {
      setRepointNote(cause instanceof ApiError ? cause.message : '更新镜头引用失败');
    } finally {
      setRepointing(false);
    }
  }

  return (
    <div className="screenplay">
      <header className="schead">
        <div>
          <h2>编剧工作台 <small>{episodeId === null ? '尚无剧集' : (episodes.data?.episodes.find((e) => e.id === episodeId)?.title ?? '')}</small></h2>
          <p className="muted">改动在保存前只是草稿；保存才产生新版本，旧版本与已有段落引用不会被覆盖。</p>
        </div>
        <div className="scheadctl">
          <label>
            剧集
            <select value={episodeId ?? ''} onChange={(e) => { setEpisodeId(e.target.value || null); setBaseId(null); setLoadedFor(null); }} disabled={(episodes.data?.episodes ?? []).length === 0}>
              {(episodes.data?.episodes ?? []).map((ep) => <option key={ep.id} value={ep.id}>第 {ep.episodeNo} 集 · {ep.title}</option>)}
            </select>
          </label>
          <label>
            基线版本
            <select value={base?.id ?? ''} onChange={(e) => { setBaseId(e.target.value || null); setLoadedFor(null); }} disabled={list.length === 0} style={{ minWidth: 130 }}>
              {list.length === 0 ? <option value="">暂无基线版本</option> : null}
              {list.map((rev) => <option key={rev.id} value={rev.id}>v{rev.revisionNo}{rev.title ? ' · ' + rev.title : ''}</option>)}
            </select>
          </label>
        </div>
      </header>

      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}
      {episodeId === null ? (
        <p className="empty">这个项目还没有剧集。先在项目首页的导入向导里导入剧本，或从对话创建第一个版本。</p>
      ) : (
        <div className="scgrid">
          <section className="sceditor" aria-label="剧本编辑器">
            <div className="sceditorbar">
              <b>正文（空行分段）</b>
              <span className="muted small" data-testid="script-save-status">{dirty ? (draftInfo.savedAt ? '草稿已自动保留 · 未发布新版本' : '有未保存修改 · 正在保留草稿…') : (base === undefined ? '草稿' : '基于 v' + base.revisionNo + ' · 已同步')} · {splitDraft(text).length} 段</span>
            </div>
            {draftInfo.restored && dirty ? (
              <div className="sc-draft-banner" data-testid="script-draft-banner" role="status">
                <span>已恢复本地未发布草稿（切页/刷新不会丢失）{draftInfo.staleBase ? '；注意：基线版本可能有远端更新，保存前请核对下方差异' : ''}</span>
                <button type="button" className="link" onClick={() => { if (base) { setText(base.paragraphs.map((p) => p.text).join('\n\n')); clearScriptDraft(projectId, episodeId || '', base.id); setDraftInfo({ restored: false, savedAt: null, staleBase: false }); } }}>放弃草稿恢复基线</button>
              </div>
            ) : null}
            <textarea value={text} onChange={(e) => { lastSyncedTextRef.current = e.target.value; setText(e.target.value); setBreakdown(null); }} onSelect={handleEditorSelect} onMouseUp={handleEditorSelect} onKeyUp={handleEditorSelect} aria-label="剧本正文" spellCheck={false} />
            {error === null ? null : <p className="error" role="alert">{error}</p>}
            <div className="scactions">
              <button className="solid" type="button" disabled={saving || !dirty || base === undefined} onClick={() => void save()}>
                {saving ? '保存中…' : partial ? '保存并采纳 ' + adopted.size + ' 项改动' : '保存为新版本'}
              </button>
              <span className="muted small">
                {!dirty ? '没有改动。编辑正文后这里会出现差异。' : '差异：修改 ' + counts.modified + ' · 新增 ' + counts.added + ' · 删除 ' + counts.removed}
              </span>
            </div>
            <div className="schistory">
              <b>版本历史</b>
              <ul>
                {list.slice().reverse().map((rev) => (
                  <li key={rev.id} className={rev.id === base?.id ? 'on' : ''}>
                    <button type="button" onClick={() => { setBaseId(rev.id); setLoadedFor(null); }}>
                      <span>v{rev.revisionNo}</span>
                      <span>{rev.title || '未命名'}</span>
                      <small>{rev.paragraphs.length} 段 · {shortTime(rev.createdAt)}{rev.parentRevisionId === null ? ' · 初版' : ''}</small>
                    </button>
                  </li>
                ))}
                {list.length === 0 ? <li className="muted">还没有版本。</li> : null}
              </ul>
            </div>
          </section>

          <section className="scside" aria-label="差异、受影响镜头与拆镜">
            <div className="scblock">
              <header className="scblockhead">
                <h3>相对基线的差异 <small>{pending.length} 项</small></h3>
                {pending.length > 1 ? (
                  <button className="link" type="button" onClick={() => setAdopted(allAdopted ? new Set() : new Set(pending.map((i) => i.key)))}>
                    {allAdopted ? '全部不采纳' : '全部采纳'}
                  </button>
                ) : null}
              </header>
              {pending.length === 0 ? (
                <p className="muted">没有改动。在左侧编辑正文后，修改、新增与删除的段落会逐项列出。</p>
              ) : (
                <ul className="scdiff">
                  {pending.map((item) => (
                    <li key={item.key} className={'delta ' + item.kind}>
                      <label>
                        <input type="checkbox" checked={adopted.has(item.key)} onChange={() => toggle(item.key)} />
                        <span className="badge">{KIND_LABEL[item.kind]}</span>
                        <span className="muted small">{item.paragraphId === null ? '新段落' : '段落 ' + (item.paragraphId.slice(0, 8))}</span>
                      </label>
                      {item.kind === 'modified' ? (
                        <>
                          <pre className="old">{item.baseText}</pre>
                          <pre className="new">{item.nextText}</pre>
                        </>
                      ) : item.kind === 'added' ? (
                        <pre className="new">{item.nextText}</pre>
                      ) : (
                        <pre className="old">{item.baseText}</pre>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {pending.length > 0 ? (
                <p className="hint">勾选后保存只写入选中的改动；不勾选则按左侧正文整篇保存为新版本。</p>
              ) : null}
            </div>

            <div className="scblock">
              <header className="scblockhead">
                <h3>受影响镜头 <small>本次改动 {affected.length} · 仍引用旧版本 {staleShots.length}</small></h3>
                {staleShots.length > 0 && latest !== undefined ? (
                  <button className="flat" type="button" disabled={repointing || dirty} title={dirty ? '先保存新版本' : '把仍引用旧版本的镜头改指向最新版本'} onClick={() => void repointShots()}>
                    {repointing ? '更新中…' : '改指向最新版本'}
                  </button>
                ) : null}
              </header>
              {affected.length === 0 ? (
                <p className="muted">当前草稿没有改动被镜头引用的段落。</p>
              ) : (
                <ul className="scaffected">
                  {affected.map((impact) => (
                    <li key={impact.shotId}>
                      <b>#{impact.shotNo} {impact.title}</b>
                      <small className="muted">
                        {impact.reasons.map((reason) => (reason.kind === 'removed' ? '引用的段落被删除' : '引用的段落有改动')).filter((v, i, a) => a.indexOf(v) === i).join(' · ')}
                      </small>
                    </li>
                  ))}
                </ul>
              )}
              {staleShots.length > 0 && affected.length === 0 ? (
                <ul className="scaffected">
                  {staleShots.map((shot) => (
                    <li key={shot.id}>
                      <b>#{shot.shotNo} {shot.title}</b>
                      <small className="muted">仍引用旧版本剧本</small>
                    </li>
                  ))}
                </ul>
              ) : null}
              {repointNote === null ? null : <p className="notice" role="status">{repointNote}</p>}
              {dirty && staleShots.length > 0 ? <p className="hint">保存新版本后，可以把这些镜头改指向最新版本（偏移量按新正文裁剪）。</p> : null}
            </div>

            <div className="scblock">
              <header className="scblockhead">
                <h3>结构化拆镜 <small>{breakdown === null ? '未生成' : breakdown.drafts.length + ' 个镜头'}</small></h3>
                <button className="flat" type="button" disabled={base === undefined || dirty} title={dirty ? '先保存版本再拆镜' : ''} onClick={() => void validateBreakdown()}>
                  按段落拆镜
                </button>
              </header>
              {breakdownError === null ? null : <p className="error" role="alert">{breakdownError}</p>}
              {breakdown === null ? (
                <p className="muted">按句子边界把当前版本拆成镜头草稿，并交给服务端 schema 校验。</p>
              ) : (
                <>
                  {breakdown.validation === null ? null : (
                    <p className={breakdown.validation.valid ? 'ok' : 'warn'} role="status">
                      {breakdown.validation.valid ? '服务端校验通过 · ' + breakdown.validation.schemaVersion : '服务端校验未通过 · ' + breakdown.validation.outcome}
                    </p>
                  )}
                  <ul className="scshots">
                    {breakdown.drafts.map((draft, index) => (
                      <li key={draft.key}>
                        <b>{index + 1}. {draft.title}</b>
                        <small className="muted">第 {draft.paragraphOrdinal + 1} 段 · 引用偏移 {draft.sources[0].startOffset}–{draft.sources[0].endOffset} · {draft.sentenceCount} 句</small>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
