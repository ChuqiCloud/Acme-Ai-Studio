import { useEffect, useMemo, useState, type JSX } from 'react';
import { api, ApiError } from '../../lib/api';
import { studio17Api } from '../../lib/studio17-api';
import { diffScriptRevisions, diffSummary, type ScriptDiffRow } from '../../lib/studio17';
import type { Episode, ScriptRevision } from '../../lib/types';
import './studio-pages.css';

type CompareMode = 'side' | 'rows';

interface CompareData {
  rows: ScriptDiffRow[];
  summary: { added: number; removed: number; changed: number; same: number };
  source: 'local' | 'server';
}

function errText(error: unknown): string {
  if (error instanceof ApiError) return error.message || '请求失败';
  return error instanceof Error && error.message ? error.message : '请求失败，请稍后重试';
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function compareLocal(base: ScriptRevision, target: ScriptRevision): CompareData {
  const rows = diffScriptRevisions(base.paragraphs, target.paragraphs);
  return { rows, summary: diffSummary(rows), source: 'local' };
}

function kindLabel(kind: ScriptDiffRow['kind']): string {
  if (kind === 'added') return '新增';
  if (kind === 'removed') return '删除';
  if (kind === 'changed') return '修改';
  return '未变';
}

function ordinalLabel(row: ScriptDiffRow): string {
  const before = row.beforeOrdinal === null ? '—' : 'P' + row.beforeOrdinal;
  const after = row.afterOrdinal === null ? '—' : 'P' + row.afterOrdinal;
  return before === after ? before : before + ' → ' + after;
}

export function ScriptVersionsPanel({ projectId }: { projectId: string }): JSX.Element {
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [episodesLoading, setEpisodesLoading] = useState(true);
  const [episodesError, setEpisodesError] = useState<string | null>(null);
  const [episodeId, setEpisodeId] = useState('');

  const [revisions, setRevisions] = useState<ScriptRevision[]>([]);
  const [revisionsLoading, setRevisionsLoading] = useState(false);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [baseId, setBaseId] = useState<string | null>(null);
  const [targetId, setTargetId] = useState<string | null>(null);

  const [compareMode, setCompareMode] = useState<CompareMode>('side');
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [compare, setCompare] = useState<CompareData | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);

  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreBusyId, setRestoreBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sortedRevisions = useMemo(
    () => [...revisions].sort((a, b) => b.revisionNo - a.revisionNo),
    [revisions],
  );
  const descRevisions = sortedRevisions;
  const latestRevision = useMemo(
    () => sortedRevisions.reduce<ScriptRevision | null>((best, rev) => (best === null || rev.revisionNo > best.revisionNo ? rev : best), null),
    [sortedRevisions],
  );
  const maxRevisionNo = latestRevision?.revisionNo ?? 0;
  const baseRevision = useMemo(
    () => sortedRevisions.find((rev) => rev.id === baseId) ?? null,
    [sortedRevisions, baseId],
  );
  const targetRevision = useMemo(
    () => sortedRevisions.find((rev) => rev.id === targetId) ?? null,
    [sortedRevisions, targetId],
  );
  const selectedRevision = useMemo(
    () => sortedRevisions.find((rev) => rev.id === selectedVersionId) ?? null,
    [sortedRevisions, selectedVersionId],
  );
  const episodeName = useMemo(() => {
    const ep = episodes.find((item) => item.id === episodeId);
    return ep ? '第 ' + ep.episodeNo + ' 集' + (ep.title ? ' · ' + ep.title : '') : '未选择剧集';
  }, [episodes, episodeId]);

  async function reloadRevisions(targetEpisodeId: string): Promise<ScriptRevision[]> {
    if (!targetEpisodeId) {
      setRevisions([]);
      return [];
    }
    setRevisionsLoading(true);
    setRevisionsError(null);
    try {
      const res = await studio17Api.scriptRevisions(projectId, targetEpisodeId);
      const list = [...res.revisions].sort((a, b) => b.revisionNo - a.revisionNo);
      setRevisions(list);
      return list;
    } catch (caught) {
      setRevisionsError(errText(caught));
      return [];
    } finally {
      setRevisionsLoading(false);
    }
  }

  useEffect(() => {
    let alive = true;
    setEpisodesLoading(true);
    setEpisodesError(null);
    api.episodes(projectId)
      .then((res) => {
        if (!alive) return;
        const list = [...res.episodes].sort((a, b) => a.episodeNo - b.episodeNo);
        setEpisodes(list);
        setEpisodeId((prev) => (prev && list.some((ep) => ep.id === prev) ? prev : (list[0]?.id ?? '')));
      })
      .catch((caught) => { if (alive) setEpisodesError(errText(caught)); })
      .finally(() => { if (alive) setEpisodesLoading(false); });
    return () => { alive = false; };
  }, [projectId]);

  useEffect(() => {
    if (!episodeId) {
      setRevisions([]);
      setSelectedVersionId(null);
      setBaseId(null);
      setTargetId(null);
      setCompare(null);
      return undefined;
    }
    let alive = true;
    setRevisionsLoading(true);
    setRevisionsError(null);
    setRevisions([]);
    setBaseId(null);
    setTargetId(null);
    setSelectedVersionId(null);
    setCompare(null);
    setRestoreConfirmOpen(false);
    studio17Api.scriptRevisions(projectId, episodeId)
      .then((res) => {
        if (!alive) return;
        const list = [...res.revisions].sort((a, b) => b.revisionNo - a.revisionNo);
        setRevisions(list);
        const newest = list[0] ?? null;
        const older = list[1] ?? list[0] ?? null;
        setTargetId(newest?.id ?? null);
        setBaseId(older?.id ?? null);
        setSelectedVersionId(newest?.id ?? null);
      })
      .catch((caught) => { if (alive) setRevisionsError(errText(caught)); })
      .finally(() => { if (alive) setRevisionsLoading(false); });
    return () => { alive = false; };
  }, [projectId, episodeId]);

  useEffect(() => {
    if (!baseRevision || !targetRevision) {
      setCompare(null);
      setCompareError(null);
      setCompareLoading(false);
      return undefined;
    }
    let alive = true;
    setCompare(compareLocal(baseRevision, targetRevision));
    setCompareError(null);
    setCompareLoading(true);
    studio17Api.compareScriptRevision(projectId, targetRevision.id, baseRevision.id)
      .then((res) => {
        if (!alive) return;
        setCompare({ rows: res.rows, summary: res.summary, source: 'server' });
      })
      .catch((caught) => {
        if (alive) setCompareError(errText(caught));
      })
      .finally(() => {
        if (alive) setCompareLoading(false);
      });
    return () => { alive = false; };
  }, [projectId, baseRevision, targetRevision]);

  function selectEpisode(nextId: string): void {
    setEpisodeId(nextId);
    setNotice(null);
    setError(null);
    setCompareError(null);
    setOnlyDiff(false);
  }

  function swapVersions(): void {
    if (!baseId || !targetId) return;
    setBaseId(targetId);
    setTargetId(baseId);
  }

  function openRestore(revision: ScriptRevision): void {
    if (latestRevision && revision.id === latestRevision.id) return;
    setRestoreBusyId(revision.id);
    setRestoreConfirmOpen(true);
    setError(null);
  }

  async function confirmRestore(): Promise<void> {
    if (!restoreBusyId) return;
    const source = sortedRevisions.find((rev) => rev.id === restoreBusyId);
    if (!source) return;
    setRestoring(true);
    setError(null);
    try {
      const created = await studio17Api.restoreScriptRevision(projectId, source.id);
      const list = await reloadRevisions(episodeId);
      const newest = list.find((rev) => rev.id === created.id) ?? [...list].sort((a, b) => b.revisionNo - a.revisionNo)[0] ?? created;
      setTargetId(newest.id);
      setBaseId(source.id);
      setSelectedVersionId(newest.id);
      setRestoreConfirmOpen(false);
      setRestoreBusyId(null);
      setNotice('已恢复 V' + source.revisionNo + ' 的内容为新的最新版本 V' + created.revisionNo + '；历史版本完整保留，当前对比为 V' + source.revisionNo + ' → V' + created.revisionNo);
    } catch (caught) {
      setError('恢复失败：' + errText(caught));
    } finally {
      setRestoring(false);
    }
  }

  const filteredRows = useMemo(() => {
    if (!compare) return [];
    return onlyDiff ? compare.rows.filter((row) => row.kind !== 'same') : compare.rows;
  }, [compare, onlyDiff]);
  const restoreSource = sortedRevisions.find((rev) => rev.id === restoreBusyId) ?? null;
  const canRestoreTarget = targetRevision !== null && latestRevision !== null && targetRevision.id !== latestRevision.id;

  if (episodesLoading) {
    return <div className="scv-root" data-testid="script-versions-panel"><p className="scv-empty">正在读取剧集…</p></div>;
  }

  if (episodesError) {
    return (
      <div className="scv-root" data-testid="script-versions-panel">
        <div className="scv-inline-error" role="alert">剧集读取失败：{episodesError}</div>
      </div>
    );
  }

  const noEpisodes = episodes.length === 0;
  const noRevisions = !noEpisodes && !revisionsLoading && !revisionsError && sortedRevisions.length === 0;

  return (
    <div className="scv-root" data-testid="script-versions-panel">
      <header className="scv-head">
        <div>
          <h2>编剧版本对比与恢复</h2>
          <p>按剧集查看剧本修订历史，对比任意两个版本（服务端差异为准，切换时先用同一算法本地即时预览），并可把历史版本恢复为新的最新版本且不覆盖历史。</p>
        </div>
        <label className="scv-episode-select">
          <span>剧集</span>
          <select value={episodeId} onChange={(event) => selectEpisode(event.target.value)} disabled={episodes.length === 0}>
            {episodes.length === 0 ? <option value="">暂无剧集</option> : null}
            {episodes.map((ep) => (
              <option key={ep.id} value={ep.id}>第 {ep.episodeNo} 集{ep.title ? ' · ' + ep.title : ''}</option>
            ))}
          </select>
        </label>
      </header>

      {noEpisodes ? (
        <div className="scv-empty-state">
          <h3>项目还没有剧集</h3>
          <p>请先在编剧工作区创建剧集并保存剧本；每次保存都会自动形成剧本修订版本链，随后可在这里对比和恢复。</p>
        </div>
      ) : null}

      {episodesError ? null : revisionsError ? (
        <div className="scv-inline-error" role="alert">剧本版本读取失败：{revisionsError}</div>
      ) : null}

      {episodes.length > 0 && revisionsLoading ? <p className="scv-empty">正在读取「{episodeName}」的剧本版本…</p> : null}

      {noRevisions ? (
        <div className="scv-empty-state">
          <h3>该剧集还没有剧本版本</h3>
          <p>在编剧页保存剧本后，会自动形成版本链（V1、V2…），随后可以在这里并排对比差异、恢复历史版本为新草稿版本。</p>
        </div>
      ) : null}

      {sortedRevisions.length > 0 ? (
        <div className="scv-layout">
          <aside className="scv-sidebar" aria-label="版本列表">
            <header className="scv-sidebar-head">
              <b>版本历史</b>
              <span className="scv-hint">{episodeName} · 共 {sortedRevisions.length} 个版本</span>
            </header>
            <ol className="scv-versionlist">
              {descRevisions.map((rev) => {
                const isLatest = latestRevision !== null && rev.id === latestRevision.id;
                const isSelected = rev.id === selectedVersionId;
                return (
                  <li key={rev.id}>
                    <button
                      type="button"
                      className={'scv-versionitem' + (isSelected ? ' is-selected' : '') + (isLatest ? ' is-latest' : '')}
                      aria-pressed={isSelected}
                      onClick={() => {
                        setSelectedVersionId(rev.id);
                        setTargetId(rev.id);
                      }}
                    >
                      <div className="scv-version-top">
                        <b>V{rev.revisionNo}</b>
                        {isLatest ? <span className="scv-chip scv-chip-accent">当前最新</span> : null}
                        <span className="scv-chip">{rev.paragraphs.length} 段</span>
                      </div>
                      <div className="scv-version-title">{rev.title || '未命名版本'}</div>
                      <div className="scv-version-meta">
                        <span>{formatDateTime(rev.createdAt)}</span>
                        {rev.parentRevisionId ? <span>基于上一版本</span> : <span>初始版本</span>}
                      </div>
                      {rev.summary ? <p className="scv-version-summary">{rev.summary}</p> : null}
                    </button>
                  </li>
                );
              })}
            </ol>
            {selectedRevision ? (
              <div className="scv-selected-preview">
                <div className="scv-selected-head">
                  <b>V{selectedRevision.revisionNo}</b>
                  <span>{selectedRevision.title || '未命名版本'}</span>
                </div>
                <p className="scv-hint">当前点击选中；可在右侧设为基准版本 A 或对比版本 B。</p>
                <div className="scv-selected-actions">
                  <button type="button" className="scv-mini" onClick={() => setBaseId(selectedRevision.id)}>设为基准版本 A</button>
                  <button type="button" className="scv-mini" onClick={() => setTargetId(selectedRevision.id)}>设为对比版本 B</button>
                </div>
              </div>
            ) : null}
          </aside>

          <section className="scv-main" aria-label="版本对比主区">
            <div className="scv-controls">
              <label className="scv-versionsel">
                <span>基准版本 A（旧）</span>
                <select value={baseId ?? ''} onChange={(event) => setBaseId(event.target.value || null)} aria-label="基准版本 A">
                  {sortedRevisions.map((rev) => (
                    <option key={rev.id} value={rev.id}>V{rev.revisionNo} · {rev.title || '未命名版本'} · {formatDateTime(rev.createdAt)}</option>
                  ))}
                </select>
              </label>
              <button type="button" className="scv-swap" aria-label="交换基准与对比版本" title="交换 A/B" onClick={swapVersions}>⇄</button>
              <label className="scv-versionsel">
                <span>对比版本 B（新）</span>
                <select value={targetId ?? ''} onChange={(event) => setTargetId(event.target.value || null)} aria-label="对比版本 B">
                  {sortedRevisions.map((rev) => (
                    <option key={rev.id} value={rev.id}>V{rev.revisionNo} · {rev.title || '未命名版本'} · {formatDateTime(rev.createdAt)}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="scv-toolbar">
              <div className="scv-modeswitch" role="tablist" aria-label="对比视图模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={compareMode === 'side'}
                  className={'scv-modebtn' + (compareMode === 'side' ? ' is-active' : '')}
                  onClick={() => setCompareMode('side')}
                >并排双栏</button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={compareMode === 'rows'}
                  className={'scv-modebtn' + (compareMode === 'rows' ? ' is-active' : '')}
                  onClick={() => setCompareMode('rows')}
                >逐段对照</button>
              </div>
              <label className="scv-onlydiff">
                <input type="checkbox" checked={onlyDiff} onChange={(event) => setOnlyDiff(event.target.checked)} />
                <span>仅看差异（过滤未变段落）</span>
              </label>
              {compareLoading ? <span className="scv-hint">正在获取服务端对比结果…</span> : null}
              {compare && !compareLoading ? (
                <span className="scv-hint">{compare.source === 'server' ? '已与服务端对比一致' : '本地即时对比（等待服务端校验）'}</span>
              ) : null}
            </div>

            {compareError ? <p className="scv-inline-warn" role="status">服务端对比请求失败（下方仍为本地算法结果）：{compareError}</p> : null}

            {baseRevision && targetRevision ? (
              <>
                <div className="scv-comparehead">
                  <div className="scv-compareversion">
                    <span className="scv-chip">A</span>
                    <b>V{baseRevision.revisionNo}</b>
                    <span>{baseRevision.title || '未命名版本'}</span>
                    <small>{formatDateTime(baseRevision.createdAt)} · {baseRevision.paragraphs.length} 段</small>
                  </div>
                  <span className="scv-arrow" aria-hidden="true">→</span>
                  <div className="scv-compareversion">
                    <span className="scv-chip scv-chip-accent">B</span>
                    <b>V{targetRevision.revisionNo}</b>
                    <span>{targetRevision.title || '未命名版本'}</span>
                    <small>{formatDateTime(targetRevision.createdAt)} · {targetRevision.paragraphs.length} 段</small>
                  </div>
                </div>

                {compare ? (
                  <div className="scv-summarybar" aria-label="差异摘要">
                    <span className="scv-badge scv-badge-added">新增 {compare.summary.added} 段</span>
                    <span className="scv-badge scv-badge-removed">删除 {compare.summary.removed} 段</span>
                    <span className="scv-badge scv-badge-changed">修改 {compare.summary.changed} 段</span>
                    <span className="scv-badge scv-badge-same">未变 {compare.summary.same} 段</span>
                  </div>
                ) : null}

                {compare ? (
                  compareMode === 'side' ? (
                    <div className="scv-sides">
                      <div className="scv-sidecol" aria-label="基准版本 A 内容">
                        <header className="scv-sidecol-head"><b>V{baseRevision.revisionNo}（基准 A）</b><span>左：旧内容</span></header>
                        {compare.rows.filter((row) => row.kind !== 'added').length === 0 ? (
                          <p className="scv-hint">此版本在此对比中没有可显示的旧段落。</p>
                        ) : (
                          <ol className="scv-paras">
                            {compare.rows.filter((row) => row.kind !== 'added').map((row) => (
                              <li key={'A:' + row.paragraphId + ':' + (row.beforeOrdinal ?? 'x')} className={'scv-para scv-para-' + row.kind}>
                                <div className="scv-para-head">
                                  <span className="scv-parano">{row.beforeOrdinal === null ? '—' : 'P' + row.beforeOrdinal}</span>
                                  <span className={'scv-parakind scv-parakind-' + row.kind}>{kindLabel(row.kind)}</span>
                                </div>
                                <p className={row.kind === 'removed' ? 'scv-text-removed' : row.kind === 'changed' ? 'scv-text-before' : ''}>{row.beforeText}</p>
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                      <div className="scv-sidecol" aria-label="对比版本 B 内容">
                        <header className="scv-sidecol-head"><b>V{targetRevision.revisionNo}（对比 B）</b><span>右：新内容</span></header>
                        {compare.rows.filter((row) => row.kind !== 'removed').length === 0 ? (
                          <p className="scv-hint">此版本在此对比中没有可显示的新段落。</p>
                        ) : (
                          <ol className="scv-paras">
                            {compare.rows.filter((row) => row.kind !== 'removed').map((row) => (
                              <li key={'B:' + row.paragraphId + ':' + (row.afterOrdinal ?? 'y')} className={'scv-para scv-para-' + row.kind}>
                                <div className="scv-para-head">
                                  <span className="scv-parano">{row.afterOrdinal === null ? '—' : 'P' + row.afterOrdinal}</span>
                                  <span className={'scv-parakind scv-parakind-' + row.kind}>{kindLabel(row.kind)}</span>
                                </div>
                                <p className={row.kind === 'changed' ? 'scv-text-after' : row.kind === 'added' ? 'scv-text-added' : ''}>{row.afterText}</p>
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="scv-rows" aria-label="逐段对照列表">
                      {filteredRows.length === 0 ? (
                        <p className="scv-empty">当前筛选条件下没有差异段落（两个版本内容一致）。</p>
                      ) : (
                        filteredRows.map((row) => (
                          <article key={row.paragraphId + ':' + (row.beforeOrdinal ?? 'x') + ':' + (row.afterOrdinal ?? 'y')} className={'scv-diffrow scv-row-' + row.kind}>
                            <div className="scv-diffrow-head">
                              <span className="scv-parano">{ordinalLabel(row)}</span>
                              <span className={'scv-parakind scv-parakind-' + row.kind}>{kindLabel(row.kind)}</span>
                            </div>
                            {row.kind === 'same' ? (
                              <p className="scv-difftext">{row.afterText}</p>
                            ) : null}
                            {row.kind === 'added' ? (
                              <div className="scv-diffblock scv-block-added">
                                <span className="scv-blocklabel">新增内容</span>
                                <p>{row.afterText}</p>
                              </div>
                            ) : null}
                            {row.kind === 'removed' ? (
                              <div className="scv-diffblock scv-block-removed">
                                <span className="scv-blocklabel">删除内容</span>
                                <p className="scv-text-removed">{row.beforeText}</p>
                              </div>
                            ) : null}
                            {row.kind === 'changed' ? (
                              <div className="scv-diffsplit">
                                <div className="scv-diffblock scv-block-before">
                                  <span className="scv-blocklabel">修改前 · P{row.beforeOrdinal ?? '—'}</span>
                                  <p>{row.beforeText}</p>
                                </div>
                                <div className="scv-diffblock scv-block-after">
                                  <span className="scv-blocklabel">修改后 · P{row.afterOrdinal ?? '—'}</span>
                                  <p>{row.afterText}</p>
                                </div>
                              </div>
                            ) : null}
                          </article>
                        ))
                      )}
                    </div>
                  )
                ) : (
                  <p className="scv-hint">请选择两个不同的版本或等待对比结果。</p>
                )}

                <div className="scv-restorebar">
                  <div className="scv-restorebar-text">
                    {canRestoreTarget && targetRevision ? (
                      <>
                        <b>恢复历史版本 V{targetRevision.revisionNo} 为新草稿版本</b>
                        <span>恢复不会覆盖或删除历史版本，而是把 V{targetRevision.revisionNo} 的内容另存为新的最新版本（V{maxRevisionNo + 1}）。</span>
                      </>
                    ) : (
                      <>
                        <b>历史版本恢复</b>
                        <span>当前对比版本 B 已是最新版本 V{maxRevisionNo}。在左侧选中任意非最新历史版本并设为 B，或在版本列表中点击对应历史版本后开始恢复。</span>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="scv-btn scv-btn-primary"
                    data-testid="script-restore-btn"
                    disabled={targetRevision === null || latestRevision === null || targetRevision.id === latestRevision.id}
                    title={canRestoreTarget ? '把当前对比版本 B 另存为新的最新版本' : '最新版本无需恢复；请在左侧选择非最新历史版本并设为对比版本 B'}
                    onClick={() => targetRevision && openRestore(targetRevision)}
                  >恢复此版本为新草稿版本</button>
                </div>
              </>
            ) : (
              <p className="scv-empty">请选择要对比的两个版本；若只有 1 个版本，可先查看版本列表，保存新修订后再进行对比。</p>
            )}
          </section>
        </div>
      ) : null}

      {restoreConfirmOpen && restoreSource ? (
        <div className="scv-modal-backdrop" role="presentation">
          <div className="scv-modal" role="alertdialog" aria-modal="true" aria-label="确认恢复历史版本">
            <header className="scv-modal-head">
              <b>恢复 V{restoreSource.revisionNo} 为新草稿版本？</b>
              <button type="button" className="scv-iconbtn" aria-label="关闭恢复确认" disabled={restoring} onClick={() => { setRestoreConfirmOpen(false); setRestoreBusyId(null); }}>×</button>
            </header>
            <p className="scv-modal-text">
              恢复不会覆盖或删除历史版本，而是把 <b>V{restoreSource.revisionNo}</b>（{restoreSource.title || '未命名版本'}）的内容另存为新的最新版本（<b>V{maxRevisionNo + 1}</b>）。
            </p>
            <div className="scv-modal-summary">
              <span className="scv-chip">{restoreSource.paragraphs.length} 段</span>
              <span className="scv-chip">{formatDateTime(restoreSource.createdAt)}</span>
              {restoreSource.summary ? <span className="scv-modal-summary-text">{restoreSource.summary}</span> : null}
            </div>
            {error ? <p className="scv-inline-error" role="alert">{error}</p> : null}
            <div className="scv-modal-actions">
              <button
                type="button"
                className="scv-btn scv-btn-primary"
                data-testid="script-restore-confirm"
                disabled={restoring}
                onClick={() => void confirmRestore()}
              >{restoring ? '正在恢复…' : '确认恢复为 V' + (maxRevisionNo + 1)}</button>
              <button
                type="button"
                className="scv-btn"
                disabled={restoring}
                onClick={() => { setRestoreConfirmOpen(false); setRestoreBusyId(null); setError(null); }}
              >取消</button>
            </div>
          </div>
        </div>
      ) : null}

      {(notice || error) && !restoreConfirmOpen ? (
        <div className="scv-toast-stack" aria-live="polite">
          {notice ? (
            <div className="scv-toast scv-toast-ok" role="status">
              <span>{notice}</span>
              <button type="button" className="scv-toast-close" aria-label="关闭提示" onClick={() => setNotice(null)}>×</button>
            </div>
          ) : null}
          {error ? (
            <div className="scv-toast scv-toast-err" role="alert">
              <span>{error}</span>
              <button type="button" className="scv-toast-close" aria-label="关闭错误" onClick={() => setError(null)}>×</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
