import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { onTablistKeyDown } from '../lib/tablist';
import { MediaThumb, useMediaUrl } from './MediaThumb';
import {
  adoptBlockReason, adoptionHistoryRows, candidateChipLabel, candidateOf, candidateStateTone,
  candidateVersionLabel, filterProShots, framesToSeconds, hasPendingGenerations, inCutLabel, previewTitle, proSummary,
  resolvePreviewId, SHOT_REVIEW_LABEL, SHOT_REVIEW_TONE, shotReview, sortCandidates, adoptedTitle,
  type ProFilter,
} from '../lib/pro';
import { useStudio } from '../state/store';
import { canSubmitImageOperation, moveReferenceId, referencePayloadFor, toggleReferenceId } from '../lib/previewLogic';
import { SkillPanel } from './SkillPanel';
import type { ImageOperation, ProShotState, Shot, ShotCandidate, VerifiedImageRoute } from '../lib/types';

/**
 * Professional mode (task P3-07): shot table, central monitor, generation parameters, candidate
 * comparison and adoption state.
 *
 * Every distinction is textual, never colour alone: "预览 Vn · 未入剪" vs "入剪 Vn · 已采纳" on
 * the monitor, a separate chip for 待审 / 生成中 / 已采纳 / 未生成 in the table, and each
 * candidate chip states adopted+in-cut, pending+not adopted, or replaced+not in-cut. Selecting a
 * candidate only changes the local preview; the server pointer moves only on "采纳入剪".
 */

function errText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detailCode === 'ADOPTION_CONFLICT') return '采纳指针已被他人更新，已刷新最新状态，请重新确认';
    if (error.detailCode === 'ADOPTION_UNCHANGED') return '该候选已是当前入剪版本';
    if (error.detailCode === 'CANDIDATE_NOT_READY') return '候选尚未生成完成，不能采纳';
    if (error.detailCode === 'IMAGE_CAPABILITY_NOT_VERIFIED') return '该路由尚未通过真实验证，不能生成';
    if (error.detailCode === 'IMAGE_PARAM_NOT_VERIFIED' || error.detailCode === 'IMAGE_PARAM_INVALID') return error.message;
    return error.message;
  }
  return '请求失败，请稍后重试';
}

function MonitorImage({ projectId, candidate, alt }: { projectId: string; candidate: ShotCandidate; alt: string }): JSX.Element {
  // Every preview image goes through one bounded LRU (task P4-01 "媒体请求有预算"): a repeated
  // fileId is served from memory (and, in the desktop shell, from the bounded disk cache first)
  // while concurrent mounts of the same picture share one request.
  const image = useMediaUrl(projectId, candidate.fileId);
  if (image.failed) return <p className="error">图片读取失败（候选 {candidate.id.slice(0, 8)}）</p>;
  if (image.url === null) return <div className="promonitorplaceholder">正在载入 {alt} …</div>;
  return <img className="promonitorimg" src={image.url} alt={alt} />;
}

function Monitor({ projectId, shot, preview }: { projectId: string; shot: ProShotState; preview: ShotCandidate | null }): JSX.Element {
  const [compare, setCompare] = useState(false);
  const cut = candidateOf(shot, shot.current?.candidateId ?? null);
  const canCompare = cut !== null && cut.status === 'ready' && preview !== null && preview.id !== cut.id;
  const cutLabel = inCutLabel(shot);
  return (
    <section className="promonitor" aria-label="中央监看">
      <header className="promonitorhead">
        <div>
          <b>主监看 · {shot.shotNo} 镜</b>
          <small>{shot.title}</small>
        </div>
        <span className="prochips">
          <span className="chip neutral" data-testid="preview-label">{previewTitle(preview)}</span>
          <span className={'chip ' + (shot.current === null ? 'neutral' : 'ok')} data-testid="cut-label">{adoptedTitle(shot)}</span>
        </span>
      </header>
      <div className="promonitorscreen">
        {preview === null ? (
          <div className="promonitorplaceholder">
            {shot.counts.pending > 0 ? '候选生成中，完成后在此预览。' : shot.current === null ? '这一镜还没有可预览的候选，先在右侧生成参数里发起生成。' : '入剪候选缺失。'}
          </div>
        ) : (
          <div className="promonitorframe">
            <MonitorImage projectId={projectId} candidate={preview} alt={'预览 ' + candidateVersionLabel(preview)} />
            {preview.reviewState !== 'adopted' ? <span className="promowatermark">预览 · 未入剪</span> : null}
          </div>
        )}
        {compare && canCompare && cut !== null ? (
          <div className="promonitorframe compare">
            <MonitorImage projectId={projectId} candidate={cut} alt={'入剪 ' + candidateVersionLabel(cut)} />
            <span className="promowatermark ok">入剪 {candidateVersionLabel(cut)} · 已采纳</span>
          </div>
        ) : null}
      </div>
      <div className="promonitorctl">
        <button type="button" className={'flat' + (compare ? ' on' : '')} disabled={!canCompare} onClick={() => setCompare((v) => !v)}>
          {compare ? '收起对比' : '与入剪版本对比'}
        </button>
        <small>{cutLabel === null ? '尚未入剪：时间线此刻没有这一镜的版本' : '时间线播放 ' + cutLabel + '（已采纳）'}</small>
      </div>
    </section>
  );
}

function CandidateStrip({ shot, previewId, onPreview }: { shot: ProShotState; previewId: string | null; onPreview: (id: string) => void }): JSX.Element {
  const list = sortCandidates(shot.candidates);
  if (list.length === 0) return <p className="hint">这一镜还没有候选。</p>;
  return (
    <div className="procandidates" role="list" aria-label="候选比较">
      {list.map((candidate) => {
        const isPreview = candidate.id === previewId;
        const versionLabel = candidateVersionLabel(candidate);
        return (
          <button
            key={candidate.id}
            type="button"
            role="listitem"
            className={'procand' + (isPreview ? ' on' : '') + (candidate.reviewState === 'adopted' ? ' adopted' : '')}
            aria-pressed={isPreview}
            data-candidate-id={candidate.id}
            data-review-state={candidate.reviewState}
            onClick={() => onPreview(candidate.id)}
          >
            <b>{versionLabel}</b>
            <span className={'chip ' + candidateStateTone(candidate)}>{candidateChipLabel(candidate, isPreview)}</span>
            <small>{candidate.route.modelId} · {candidate.route.zone === 'internal' ? '内网' : '外发'}</small>
            {candidate.status === 'failed' ? <small className="error-inline">{candidate.errorCode ?? '生成失败'}</small> : null}
          </button>
        );
      })}
    </div>
  );
}

function HistoryList({ shot }: { shot: ProShotState }): JSX.Element {
  const rows = adoptionHistoryRows(shot);
  if (rows.length === 0) return <p className="hint">尚无采纳记录；采纳入剪后这里会保留每次指针变化。</p>;
  return (
    <ol className="prohistory">
      {rows.map((row) => (
        <li key={row.id} className={row.isCurrent ? 'on' : ''}>
          <b>{row.versionLabel}</b>
          <span className={'chip ' + (row.isCurrent ? 'ok' : 'neutral')}>{row.isCurrent ? '当前入剪' : '已被替换'}</span>
          <small>{row.isCurrent ? '第 ' + row.sequence + ' 次采纳 · 生效中' : '第 ' + row.sequence + ' 次采纳 · 历史'}</small>
          <small>{shortTime(row.time)}{row.note.length > 0 ? ' · ' + row.note : ''}</small>
        </li>
      ))}
    </ol>
  );
}

async function fileToBase64(file: File): Promise<string> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < buffer.length; i += step) {
    binary += String.fromCharCode(...buffer.subarray(i, i + step));
  }
  return btoa(binary);
}

function ParamPanel({ projectId, shot, onDone }: { projectId: string; shot: ProShotState; onDone: () => Promise<void> }): JSX.Element {
  const setNotice = useStudio((state) => state.setNotice);
  const routes = useQuery({ queryKey: ['image-capabilities', projectId], queryFn: async () => api.imageCapabilities(projectId) });
  const routeList: VerifiedImageRoute[] = (routes.data?.routes ?? []).filter((route) => route.parameters.usable);
  const [operation, setOperation] = useState<ImageOperation>('image.generate');
  const [routeKey, setRouteKey] = useState('');
  const [prompt, setPrompt] = useState('');
  const [candidates, setCandidates] = useState(1);
  const [referenceIds, setReferenceIds] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mediaQuery = useQuery({
    queryKey: ['project-media-objects', projectId],
    queryFn: async () => api.mediaObjects(projectId),
    enabled: operation === 'image.reference',
  });
  const projectQuery = useQuery({
    queryKey: ['projects'],
    queryFn: async () => api.projects(),
    enabled: operation === 'image.reference',
  });
  const imageMediaObjects = useMemo(() => {
    const list = (mediaQuery.data?.mediaObjects ?? []).filter((m) => m.kind === 'image');
    const byFile = new Map<string, typeof list>();
    for (const m of list) {
      const arr = byFile.get(m.fileId) ?? [];
      arr.push(m);
      byFile.set(m.fileId, arr);
    }
    // Keep latest media object per file to avoid duplicate cards for proxies.
    return [...byFile.values()].map((arr) => arr[arr.length - 1]!).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [mediaQuery.data]);
  const mediaById = useMemo(() => new Map((mediaQuery.data?.mediaObjects ?? []).filter((m) => m.kind === 'image').map((m) => [m.id, m])), [mediaQuery.data]);
  const filesQuery = useQuery({
    queryKey: ['project-files', projectId],
    queryFn: async () => api.projectFiles(projectId),
    enabled: operation === 'image.reference',
  });
  const fileNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of filesQuery.data?.files ?? []) map.set(f.id, f.name);
    return map;
  }, [filesQuery.data]);
  async function uploadReferenceFile(file: File): Promise<void> {
    setUploading(true);
    setError(null);
    try {
      const contentBase64 = await fileToBase64(file);
      const uploaded = await api.uploadFile(projectId, {
        name: file.name || 'reference.png',
        contentType: file.type || 'image/png',
        contentBase64,
        mediaKind: 'original',
      });
      const mo = await api.createMediaObject(projectId, {
        fileId: uploaded.id, kind: 'image', mediaKind: 'original',
      });
      await Promise.all([mediaQuery.refetch(), filesQuery.refetch()]);
      setReferenceIds((prev) => (prev.includes(mo.id) || prev.length >= maxReferences ? prev : [...prev, mo.id]));
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setUploading(false);
    }
  }

  const matching = useMemo(() => routeList.filter((route) => route.operation === operation), [routeList, operation]);
  const selected: VerifiedImageRoute | undefined = matching.find((route) => route.routeId === routeKey) ?? matching[0];
  const variantsAllowed = selected !== undefined && selected.parameters.supported.includes('variants') && selected.parameters.maxVariants > 0;
  const maxVariants = variantsAllowed && selected !== undefined ? Math.min(4, selected.parameters.maxVariants) : 1;
  const maxReferences = selected !== undefined ? Math.max(1, selected.parameters.maxReferences || 8) : 8;

  // When switching to image-to-image, prefill with this shot's ready candidates (in view order).
  useEffect(() => {
    if (operation !== 'image.reference') return;
    setReferenceIds((prev) => {
      if (prev.length > 0) return prev;
      const shotRefs: string[] = [];
      for (const c of sortCandidates(shot.candidates)) {
        if (c.status === 'ready' && c.mediaObjectId && !shotRefs.includes(c.mediaObjectId)) shotRefs.push(c.mediaObjectId);
      }
      return shotRefs.slice(0, maxReferences);
    });
  }, [operation, shot.shotId, shot.candidates, maxReferences]);


  useEffect(() => {
    if (candidates > maxVariants) setCandidates(maxVariants);
  }, [candidates, maxVariants]);

  const canSubmit = canSubmitImageOperation({
    operation,
    prompt,
    hasRoute: selected !== undefined,
    referenceIds,
    maxReferences,
    routeSupportsReferences: selected?.parameters.supported.includes('references') ?? false,
  }) && !busy && !uploading;

  async function submit(): Promise<void> {
    if (selected === undefined || prompt.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await api.createImageGeneration(projectId, {
        operation,
        prompt: prompt.trim(),
        ...referencePayloadFor(operation, referenceIds),
        ...(candidates > 1 ? { candidates } : {}),
        shotId: shot.shotId,
        route: { channelId: selected.channelId, modelId: selected.modelId, modelVersion: selected.modelVersion, region: selected.region },
      });
      setPrompt('');
      setNotice(shot.shotNo + ' 镜已提交生成：' + (candidates > 1 ? candidates + ' 个候选' : '1 个候选') + '，完成后出现在候选条，需手动采纳才会入剪');
      await onDone();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="proparams" aria-label="生成参数">
      <header className="problockhead"><b>生成参数</b><small>{shot.shotNo} 镜 · 新请求会挂在当前镜头下</small></header>
      <div className="proop" role="tablist" aria-label="生成类型" onKeyDown={onTablistKeyDown}>
        <button type="button" role="tab" aria-selected={operation === 'image.generate'} tabIndex={operation === 'image.generate' ? 0 : -1} className={operation === 'image.generate' ? 'on' : ''} onClick={() => { setOperation('image.generate'); setRouteKey(''); }}>分镜图 · 文生图</button>
        <button type="button" role="tab" aria-selected={operation === 'image.reference'} tabIndex={operation === 'image.reference' ? 0 : -1} className={operation === 'image.reference' ? 'on' : ''} onClick={() => { setOperation('image.reference'); setRouteKey(''); }}>分镜图 · 图生图</button>
      </div>
      {routes.isLoading ? <p className="hint">正在读取已通过验证的生成路由…</p> : null}
      {routes.data !== undefined && matching.length === 0 ? (
        <p className="hint">当前没有通过真实验证的「{operation === 'image.generate' ? '文生图' : '图生图'}」路由，管理员在顶栏「模型配置」添加并启用该模型后才会出现。</p>
      ) : null}
      {matching.length > 0 ? (
        <>
          <label className="profield">
            <span>模型 / 路由</span>
            <select value={selected?.routeId ?? ''} onChange={(event) => setRouteKey(event.target.value)}>
              {matching.map((route) => (
                <option key={route.routeId} value={route.routeId}>{route.modelId} · {route.modelVersion} · {route.channelName}（{route.zone === 'internal' ? '内网' : '外发'}）</option>
              ))}
            </select>
          </label>
          <label className="profield">
            <span>提示词</span>
            <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={3} placeholder="描述这一镜的画面、动作和光线" maxLength={4000} />
          </label>
          <label className="profield">
            <span>候选数量（{maxVariants > 1 ? '最多 ' + maxVariants + ' 个' : '该路由仅支持 1 个'}）</span>
            <select value={candidates} disabled={maxVariants <= 1} onChange={(event) => setCandidates(Number(event.target.value))}>
              {Array.from({ length: maxVariants }, (_, index) => index + 1).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          {operation === 'image.reference' ? (
            <div className="profield" data-testid="reference-picker">
              <b>参考图（{referenceIds.length} / {maxReferences}，按顺序参与生成）</b>
              {!(selected?.parameters.supported.includes('references') ?? false) ? (
                <p className="error" role="alert">该图生图路由尚未验证参考图能力，请先换路由或在能力目录通过参考图契约。</p>
              ) : referenceIds.length === 0 ? (
                <p className="hint">请至少选择一张参考图（可选本镜头候选、项目图片素材，或上传本地图片）。</p>
              ) : null}
              {referenceIds.length > 0 ? (
                <ul className="prereflist">
                  {referenceIds.map((id, index) => {
                    const mo = mediaById.get(id);
                    const fileName = mo ? (fileNameById.get(mo.fileId) ?? mo.contentType) : id.slice(0, 12);
                    return (
                      <li key={id} className="prerefitem" data-reference-id={id}>
                        <span className="prerefthumb">
                          {mo ? <MediaThumb projectId={projectId} fileId={mo.fileId} alt={'参考图 ' + (index + 1)} /> : null}
                        </span>
                        <span className="prerefname" title={fileName}>
                          <b>{index + 1}</b> {fileName}
                          {index === 0 ? <small className="muted"> · 主参考图</small> : null}
                        </span>
                        <span className="prerefbtns">
                          <button type="button" className="flat" aria-label="上移参考图" disabled={index === 0} onClick={() => setReferenceIds((prev) => moveReferenceId(prev, index, -1))}>上移</button>
                          <button type="button" className="flat" aria-label="下移参考图" disabled={index === referenceIds.length - 1} onClick={() => setReferenceIds((prev) => moveReferenceId(prev, index, 1))}>下移</button>
                          <button type="button" className="flat" onClick={() => setReferenceIds((prev) => prev.filter((item) => item !== id))}>移除</button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              <label className="profield">
                <span>选择项目图片素材</span>
                <select
                  value=""
                  disabled={uploading || referenceIds.length >= maxReferences}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v) setReferenceIds((prev) => toggleReferenceId(prev, v, maxReferences));
                  }}
                >
                  <option value="">{referenceIds.length >= maxReferences ? '已达最大参考图数量' : '＋ 添加项目图片（可多次选择）'}</option>
                  {imageMediaObjects.filter((m) => !referenceIds.includes(m.id)).map((m) => (
                    <option key={m.id} value={m.id}>{m.contentType} · {m.id.slice(0, 8)}</option>
                  ))}
                </select>
              </label>
              <label className="flat" style={{ display: 'inline-block', cursor: 'pointer' }}>
                {uploading ? '正在上传参考图…' : '上传本地参考图'}
                <input
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  disabled={uploading || referenceIds.length >= maxReferences}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void uploadReferenceFile(file);
                  }}
                />
              </label>
              <small className="muted">
                外发范围：当前模型路由为{selected?.zone === 'internal' ? '「内网路由」' : '「外发路由」'}（{selected?.channelName ?? ''}）
                {(projectQuery.data?.projects.find((p) => p.id === projectId)?.egressPolicy ?? '') === 'internal_only'
                  ? '，项目策略为仅限内部（internal_only），不会向外部渠道发送参考图字节。'
                  : selected?.zone === 'external'
                    ? '，所选参考图字节会发送到该外部模型供应商处理。'
                    : '，参考图字节仅发往内网渠道。'}
              </small>
            </div>
          ) : null}
          {error === null ? null : <p className="error" role="alert">{error}</p>}
          <button type="button" className="solid" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? '正在提交…' : '生成到 ' + shot.shotNo + ' 镜'}
          </button>
          <p className="hint">生成不会改变入剪版本；完成后在选择候选并点「采纳入剪」才移动指针。</p>
        </>
      ) : null}
    </section>
  );
}

export function ProWorkspace({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const notice = useStudio((state) => state.notice);
  const setNotice = useStudio((state) => state.setNotice);
  const pro = useQuery({ queryKey: ['pro-shots', projectId], queryFn: async () => api.proShots(projectId) });
  const shots = pro.data?.shots ?? [];
  // P3-12: the professional mode renders the same shared Skill panel as normal mode and reads the
  // same store selection, so ticks, overrides and presets survive switching modes.
  const skillsQuery = useQuery({ queryKey: ['skills', projectId], queryFn: async () => api.skills(projectId) });
  const shotListQuery = useQuery({ queryKey: ['shots', projectId], queryFn: async () => api.shots(projectId) });
  const shotList: Shot[] = shotListQuery.data?.shots ?? [];
  const panelShotIds = shotList.map((shot) => shot.id);
  const [filter, setFilter] = useState<ProFilter>('review');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewByShot, setPreviewByShot] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [selectionRestored, setSelectionRestored] = useState(false);
  const firstSelected = useRef<string | null>(null);

  const visible = useMemo(() => filterProShots(shots, filter), [shots, filter]);
  const selected: ProShotState | undefined = useMemo(() => {
    if (selectedId !== null) return shots.find((shot) => shot.shotId === selectedId) ?? visible[0] ?? shots[0];
    return visible[0] ?? shots[0];
  }, [shots, visible, selectedId]);

  // First visit: land on review/current shots when there are any, otherwise on all shots.
  useEffect(() => {
    if (selectionRestored || pro.data === undefined) return;
    setSelectionRestored(true);
    if (filter === 'review' && visible.length === 0 && shots.length > 0) setFilter('all');
  }, [pro.data, filter, visible.length, shots.length, selectionRestored]);

  useEffect(() => {
    if (selected !== undefined && selected.shotId !== firstSelected.current) firstSelected.current = selected.shotId;
  }, [selected]);

  // Poll while a candidate is still generating so ready candidates appear without a manual reload.
  const pending = hasPendingGenerations(shots);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void queryClient.invalidateQueries({ queryKey: ['pro-shots', projectId] }), 2500);
    return () => window.clearInterval(timer);
  }, [pending, projectId, queryClient]);

  const previewId = selected === undefined ? null : resolvePreviewId(selected, previewByShot[selected.shotId] ?? null);
  const preview = selected === undefined ? null : candidateOf(selected, previewId);
  const block = preview === null ? '先选择一个已生成的候选' : preview.reviewState === 'adopted' ? '已是当前入剪版本' : adoptBlockReason(preview);
  const summary = proSummary(shots);

  async function refresh(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['pro-shots', projectId] }),
      queryClient.invalidateQueries({ queryKey: ['shots', projectId] }),
    ]);
  }

  async function adopt(): Promise<void> {
    if (selected === undefined || preview === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.adoptCandidate(projectId, selected.shotId, {
        candidateId: preview.id,
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
        expectedAdoptionId: selected.current?.id ?? null,
      });
      const label = candidateVersionLabel(preview);
      setPreviewByShot((prev) => ({ ...prev, [selected.shotId]: preview.id }));
      setNote('');
      const previousLabel = result.previous === null ? null : (() => {
        const old = candidateOf(selected, result.previous!.candidateId);
        return old === null ? null : candidateVersionLabel(old);
      })();
      setNotice(selected.shotNo + ' 镜已采纳 ' + label + ' 入剪' + (previousLabel !== null ? '（替换 ' + previousLabel + '，旧版本留在历史里）' : ''));
      await refresh();
    } catch (caught) {
      setError(errText(caught));
      // A pointer conflict refreshes the server truth so the reviewer re-reads before retrying.
      if (caught instanceof ApiError && caught.detailCode === 'ADOPTION_CONFLICT') await refresh();
    } finally {
      setBusy(false);
    }
  }

  if (pro.isLoading) return <div className="proworkspace"><p className="empty">正在载入专业模式镜头表…</p></div>;
  if (pro.isError) return <div className="proworkspace"><p className="error" role="alert">{errText(pro.error)}</p></div>;

  return (
    <div className="proworkspace">
      <header className="schead">
        <div>
          <h2>专业模式 <small>镜头表 · 主监看 · 生成参数 · 候选比较 · 采纳状态</small></h2>
          <p className="hint">
            共 {summary.shots} 镜：已采纳 {summary.adopted} · 待审 {summary.review} · 生成中 {summary.generating} · 未生成 {summary.empty}
            {summary.unsaved > 0 ? ' · 待审候选 ' + summary.unsaved : ''}
          </p>
        </div>
        <div className="scheadctl">
          <span className="modeswitch" role="tablist" aria-label="镜头过滤" onKeyDown={onTablistKeyDown}>
            <button type="button" role="tab" aria-selected={filter === 'review'} tabIndex={filter === 'review' ? 0 : -1} className={filter === 'review' ? 'on' : ''} onClick={() => setFilter('review')}>待审及当前</button>
            <button type="button" role="tab" aria-selected={filter === 'all'} tabIndex={filter === 'all' ? 0 : -1} className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>全部镜头</button>
          </span>
          <button type="button" className="flat" onClick={() => void refresh()}>刷新</button>
        </div>
      </header>
      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}
      {error === null ? null : <p className="error" role="alert">{error}</p>}
      <div className="progrid">
        <section className="proshots" aria-label="镜头表">
          <header className="problockhead"><b>镜头表</b><small>{visible.length} / {shots.length} 镜</small></header>
          {shots.length === 0 ? <p className="empty">这个项目还没有镜头。先在编剧或导入向导里建立镜头。</p> : null}
          {shots.length > 0 && visible.length === 0 ? <p className="empty">没有待审或已入剪的镜头，切到「全部镜头」查看。</p> : null}
          <ul className="proshotlist">
            {visible.map((shot) => {
              const state = shotReview(shot);
              return (
                <li key={shot.shotId}>
                  <button
                    type="button"
                    className={'proshotrow' + (selected?.shotId === shot.shotId ? ' on' : '')}
                    aria-pressed={selected?.shotId === shot.shotId}
                    aria-label={'第 ' + shot.shotNo + ' 镜 ' + shot.title + ' ' + SHOT_REVIEW_LABEL[state]}
                    data-shot-id={shot.shotId}
                    data-review={state}
                    onClick={() => setSelectedId(shot.shotId)}
                  >
                    <span className="proshotno">{String(shot.shotNo).padStart(2, '0')}</span>
                    <span className="proshotmain">
                      <b>{shot.title}</b>
                      <small>{(shot.shotSize ?? '景别未定') + ' · ' + (shot.cameraMove ?? '运镜未定') + ' · ' + framesToSeconds(shot.durationFrames)}</small>
                      <small>{shot.current === null ? '未入剪' : inCutLabel(shot) + ' 已采纳'}{shot.counts.unsaved > 0 ? ' · 待审 ' + shot.counts.unsaved : ''}{shot.counts.pending > 0 ? ' · 生成中 ' + shot.counts.pending : ''}</small>
                    </span>
                    <span className={'chip ' + SHOT_REVIEW_TONE[state]}>{SHOT_REVIEW_LABEL[state]}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="promain">
          {selected === undefined ? (
            <p className="empty">选择左侧一个镜头查看主监看与候选。</p>
          ) : (
            <>
              <Monitor projectId={projectId} shot={selected} preview={preview} />
              <div className="proadopt">
                <div className="proadoptinfo">
                  <b>采纳状态</b>
                  <small>{selected.current === null ? '尚未采纳任何候选，时间线还没有这一镜。' : '当前入剪：' + (inCutLabel(selected) ?? '') + ' · 共 ' + selected.history.length + ' 次采纳记录'}</small>
                </div>
                <label className="profield grown">
                  <span>采纳备注（可选）</span>
                  <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：第二版光线更稳" maxLength={500} />
                </label>
                <button type="button" className="solid" disabled={busy || block !== null} onClick={() => void adopt()}>
                  {busy ? '正在采纳…' : preview !== null && preview.reviewState === 'adopted' ? '已采纳' : '采纳入剪'}
                </button>
                {block !== null ? <small className="hint" data-testid="adopt-block">{block}</small> : null}
              </div>
              <CandidateStrip
                shot={selected}
                previewId={previewId}
                onPreview={(id) => {
                  setPreviewByShot((prev) => ({ ...prev, [selected.shotId]: id }));
                  setError(null);
                }}
              />
              <details className="prohistorywrap" open>
                <summary>采纳历史（{selected.history.length}）</summary>
                <HistoryList shot={selected} />
              </details>
            </>
          )}
        </section>

        <aside className="proside">
          {selected === undefined ? null : <ParamPanel projectId={projectId} shot={selected} onDone={refresh} />}
          <section className="proskillpanel" aria-label="Skill 组合">
            <header className="problockhead"><b>Skill 组合</b><small>与普通模式共用同一份选择</small></header>
            <SkillPanel
              projectId={projectId}
              skills={skillsQuery.data?.skills ?? []}
              presets={skillsQuery.data?.presets ?? []}
              builtinPresets={skillsQuery.data?.builtinPresets ?? []}
              shots={shotList}
              scopeShotIds={panelShotIds}
              scopeMode="project"
            />
          </section>
        </aside>
      </div>
    </div>
  );
}
