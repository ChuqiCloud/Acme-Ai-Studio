import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { onTablistKeyDown } from '../lib/tablist';
import { MediaThumb } from './MediaThumb';
import {
  adoptBlockReason, adoptionHistoryRows, candidateChipLabel, candidateOf, candidateStateTone,
  candidateVersionLabel, filterProShots, framesToSeconds, hasPendingGenerations, inCutLabel, previewTitle, proSummary,
  resolvePreviewId, sortCandidates,
  type ProFilter,
} from '../lib/pro';
import { useStudio } from '../state/store';
import { patchProjectSelection, readProjectSelection } from '../lib/workspaceSelection';
import { canSubmitImageOperation, moveReferenceId, referencePayloadFor, toggleReferenceId } from '../lib/previewLogic';
import { SkillPanel } from './SkillPanel';
import type { ImageOperation, ProShotState, Shot, VerifiedImageRoute, VideoTakeRecord } from '../lib/types';
import { MediaView } from './MediaView';
import { VideoGenerationPanel, shotVideoMeta } from './VideoStudioPanels';
import {
  defaultKeyframeForShot, hasActiveVideoJobs, takesForShot, videoPipelineSummary,
} from '../lib/videoStudio';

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


function cutLabelOrEmpty(shot: ProShotState): string {
  const label = inCutLabel(shot);
  return label === null ? '首帧图采纳后会作为静态镜头入剪；生成视频后在右侧「视频生成」里点「选用入剪」。' : '当前首帧入剪：' + label + '（视频入剪请在「视频生成」面板选用视频）';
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

function latestReadyVideoIdFor(takes: readonly VideoTakeRecord[], shotId: string): string | null {
  return takes.find((t) => t.shotId === shotId && t.phase === 'succeeded' && t.fileId)?.fileId ?? null;
}

function KeyframeLibraryPreview({ projectId, fileId }: { projectId: string; fileId: string }): JSX.Element {
  return <MediaView projectId={projectId} fileId={fileId} kind="image" className="promonitorimg" alt="当前首帧图" />;
}

export function ProWorkspace({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const uiMode = useStudio((s) => s.mode);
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
  const [filter, setFilter] = useState<ProFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(() => readProjectSelection(projectId).shotId ?? null);
  const setGlobalFocus = useStudio((state) => state.setFocus);
  const [previewByShot, setPreviewByShot] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [selectionRestored, setSelectionRestored] = useState(false);
  const firstSelected = useRef<string | null>(null);
  const [studioMode, setStudioMode] = useState<'keyframe' | 'video'>('video');
  const [stageSource, setStageSource] = useState<'video' | 'image'>('video');
  const [selectedKeyframeFileId, setSelectedKeyframeFileId] = useState<string | null>(null);
  const [previewTake, setPreviewTake] = useState<VideoTakeRecord | null>(null);

  const videoTakesQuery = useQuery({
    queryKey: ['video-takes', projectId],
    queryFn: async () => api.videoTakes(projectId),
    refetchInterval: (q) => hasActiveVideoJobs(q.state.data?.takes ?? []) ? 3000 : false,
  });
  const videoTakes = useMemo(() => videoTakesQuery.data?.takes ?? [], [videoTakesQuery.data]);
  const mediaObjectsQuery = useQuery({
    queryKey: ['project-media-objects', projectId],
    queryFn: async () => api.mediaObjects(projectId),
  });
  const mediaObjects = useMemo(() => mediaObjectsQuery.data?.mediaObjects ?? [], [mediaObjectsQuery.data]);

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
    if (selected) {
      setSelectedId((prev) => prev === selected.shotId ? prev : selected.shotId);
      patchProjectSelection(projectId, { shotId: selected.shotId, panel: 'pro' });
      setGlobalFocus({ shotIds: [selected.shotId], shotLabels: ['第 ' + selected.shotNo + ' 镜' + (selected.title ? '·' + selected.title : '')] });
    }
  }, [selected?.shotId, selected?.shotNo, selected?.title, projectId, setGlobalFocus]);

  // Poll while a candidate is still generating so ready candidates appear without a manual reload.
  const pending = hasPendingGenerations(shots);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => void queryClient.invalidateQueries({ queryKey: ['pro-shots', projectId] }), 2500);
    return () => window.clearInterval(timer);
  }, [pending, projectId, queryClient]);

  const previewId = selected === undefined ? null : resolvePreviewId(selected, previewByShot[selected.shotId] ?? null);
  const preview = selected === undefined ? null : candidateOf(selected, previewId);
  useEffect(() => {
    setPreviewTake(null);
    setSelectedKeyframeFileId(null);
    setStageSource('video');
  }, [selected?.shotId]);
  const latestReadyVideo = useMemo(() => {
    if (!selected) return null;
    return takesForShot(videoTakes, selected.shotId).find((t) => t.phase === 'succeeded' && t.fileId && t.mediaObjectId) ?? null;
  }, [selected, videoTakes]);
  const activeShotVideoCount = useMemo(
    () => selected ? takesForShot(videoTakes, selected.shotId).filter((t) => t.phase === 'queued' || t.phase === 'running').length : 0,
    [selected, videoTakes],
  );
  const activeKeyframeFileId = selectedKeyframeFileId
    ?? (preview && preview.status === 'ready' ? preview.fileId : null)
    ?? (selected ? (defaultKeyframeForShot(selected, mediaObjects)?.fileId ?? null) : null);
  const kfShotsCount = useMemo(
    () => shots.filter((s) => defaultKeyframeForShot(s, mediaObjects) !== null || s.candidates.some((c) => c.status === 'ready')).length,
    [shots, mediaObjects],
  );
  const videoShotsCount = useMemo(
    () => shots.filter((s) => latestReadyVideoIdFor(videoTakes, s.shotId) !== null).length,
    [shots, videoTakes],
  );
  void latestReadyVideo;
  const block = preview === null ? '先选择一个已生成的候选' : preview.reviewState === 'adopted' ? '已是当前入剪版本' : adoptBlockReason(preview);
  const summary = proSummary(shots);

  async function refresh(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['pro-shots', projectId] }),
      queryClient.invalidateQueries({ queryKey: ['shots', projectId] }),
      queryClient.invalidateQueries({ queryKey: ['video-takes', projectId] }),
      queryClient.invalidateQueries({ queryKey: ['project-media-objects', projectId] }),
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

  if (pro.isLoading) return <div className="proworkspace"><p className="empty">正在载入视频制作镜头表…</p></div>;
  if (pro.isError) return <div className="proworkspace"><p className="error" role="alert">{errText(pro.error)}</p></div>;

  const shownVideo = stageSource === 'video' ? (previewTake ?? latestReadyVideo) : null;
  const showVideoStage = shownVideo !== null && shownVideo.fileId !== null;

  return (
    <div className={'proworkspace vs-workspace' + (uiMode === 'normal' ? ' is-simple-mode' : '')} data-testid="video-studio-workspace">
      <header className="schead vs-head">
        <div>
          <h2>视频制作 <small>首帧画面 → 镜头视频 → 选用入剪</small></h2>
          <p className="hint">
            {videoPipelineSummary(summary.shots, kfShotsCount, videoShotsCount, videoTakes.filter((t) => t.phase === 'queued' || t.phase === 'running').length)}
          </p>
        </div>
        <div className="scheadctl">
          <span className="modeswitch" role="tablist" aria-label="镜头过滤" onKeyDown={onTablistKeyDown}>
            <button type="button" role="tab" aria-selected={filter === 'review'} tabIndex={filter === 'review' ? 0 : -1} className={filter === 'review' ? 'on' : ''} onClick={() => setFilter('review')}>有候选/入剪</button>
            <button type="button" role="tab" aria-selected={filter === 'all'} tabIndex={filter === 'all' ? 0 : -1} className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>全部镜头（{shots.length}）</button>
          </span>
          <button type="button" className="flat" onClick={() => useStudio.getState().setPanel('image-studio')}>图片工作区</button>
          <button type="button" className="flat" onClick={() => useStudio.getState().setPanel('storyboard')}>分镜三视图</button>
          <button type="button" className="flat" onClick={() => useStudio.getState().setPanel('compare')}>多模型对比</button>
          <button type="button" className="flat" onClick={() => useStudio.getState().setPanel('skill-studio')}>Skill 市场</button>
          <button type="button" className="flat" onClick={() => void refresh()}>刷新</button>
        </div>
      </header>
      <div className="vs-pipeline" aria-label="视频制作流程">
        <button type="button" className={'vs-pstep' + (studioMode === 'keyframe' ? ' on' : '')} onClick={() => setStudioMode('keyframe')}>
          <b>1 首帧画面</b><span>{kfShotsCount}/{summary.shots} 镜已有图</span>
        </button>
        <span className="vs-parrow" aria-hidden="true">→</span>
        <button type="button" className={'vs-pstep' + (studioMode === 'video' ? ' on' : '')} onClick={() => setStudioMode('video')}>
          <b>2 镜头视频</b><span>{videoShotsCount}/{summary.shots} 镜已出片{videoTakes.filter((t) => t.phase === 'queued' || t.phase === 'running').length > 0 ? ' · ' + videoTakes.filter((t) => t.phase === 'queued' || t.phase === 'running').length + ' 生成中' : ''}</span>
        </button>
        <span className="vs-parrow" aria-hidden="true">→</span>
        <button type="button" className="vs-pstep vs-pstep-link" onClick={() => useStudio.getState().setPanel('cut')}>
          <b>3 视频编辑 / 导出</b><span>拼接、字幕与成片导出 →</span>
        </button>
      </div>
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
              const meta = shotVideoMeta(shot, videoTakes, mediaObjects);
              return (
                <li key={shot.shotId}>
                  <button
                    type="button"
                    className={'proshotrow vs-shotrow' + (selected?.shotId === shot.shotId ? ' on' : '')}
                    aria-pressed={selected?.shotId === shot.shotId}
                    aria-label={'第 ' + shot.shotNo + ' 镜 ' + shot.title}
                    data-shot-id={shot.shotId}
                    onClick={() => { setSelectedId(shot.shotId); setPreviewTake(null); }}
                  >
                    <span className="vs-thumb">
                      {meta.coverFileId ? <MediaThumb projectId={projectId} fileId={meta.coverFileId} alt={shot.title} /> : <span className="vs-thumb-empty">{String(shot.shotNo).padStart(2, '0')}</span>}
                      {meta.latestVideoFileId ? <span className="vs-thumb-play" aria-hidden="true">▶</span> : null}
                    </span>
                    <span className="proshotmain">
                      <b>{String(shot.shotNo).padStart(2, '0')} · {shot.title}</b>
                      <small>{(shot.shotSize ?? '景别未定') + ' · ' + (shot.cameraMove ?? '运镜未定') + ' · ' + framesToSeconds(shot.durationFrames)}</small>
                      <small className="vs-badges">
                        {meta.activeCount > 0 ? <span className="chip blue">视频生成中 {meta.activeCount}</span> : null}
                        {meta.readyCount > 0 ? <span className="chip ok">视频 {meta.readyCount} 条</span> : null}
                        {meta.readyCount === 0 && meta.activeCount === 0 ? <span className="chip neutral">{meta.coverFileId ? '有首帧 · 未生视频' : '待做首帧'}</span> : null}
                      </small>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="promain">
          {selected === undefined ? (
            <p className="empty">选择左侧一个镜头查看主监看、首帧图与视频镜头。</p>
          ) : (
            <>
              <section className="promonitor vs-monitor" aria-label="中央监看">
                <header className="promonitorhead">
                  <div>
                    <b>监看 · 第 {selected.shotNo} 镜</b>
                    <small>{selected.title} · {framesToSeconds(selected.durationFrames)}</small>
                  </div>
                  <div className="prochips">
                    <span className="modeswitch vs-stageswitch" role="tablist" aria-label="监看内容切换">
                      <button type="button" role="tab" aria-selected={showVideoStage} className={showVideoStage ? 'on' : ''} disabled={latestReadyVideo === null && previewTake === null} onClick={() => { setStageSource('video'); if (!previewTake) setPreviewTake(latestReadyVideo); }}>视频</button>
                      <button type="button" role="tab" aria-selected={!showVideoStage} className={!showVideoStage ? 'on' : ''} onClick={() => { setStageSource('image'); setPreviewTake(null); }}>首帧图</button>
                    </span>
                    <span className={'chip ' + (showVideoStage ? 'ok' : 'neutral')} data-testid="stage-kind-badge">
                      {showVideoStage ? '视频播放' : '首帧预览'}
                    </span>
                  </div>
                </header>
                <div className="promonitorscreen vs-screen">
                  {showVideoStage && shownVideo?.fileId ? (
                    <div className="promonitorframe vs-frame">
                      <MediaView projectId={projectId} fileId={shownVideo.fileId} kind="video" className="vs-video-player" alt="视频预览" {...(shownVideo.firstFrameFileId ? { posterFileId: shownVideo.firstFrameFileId } : {})} />
                    </div>
                  ) : activeKeyframeFileId ? (
                    <div className="promonitorframe vs-frame">
                      <KeyframeLibraryPreview projectId={projectId} fileId={activeKeyframeFileId} />
                      {preview && preview.reviewState !== 'adopted' ? <span className="promowatermark">{previewTitle(preview)}</span> : null}
                    </div>
                  ) : (
                    <div className="promonitorplaceholder vs-empty-stage">
                      <p>{activeShotVideoCount > 0 ? '本镜有 ' + activeShotVideoCount + ' 个视频正在生成，完成后自动出现在视频列表。' : '这一镜还没有首帧图或视频。'}</p>
                      <small>在右侧「{studioMode === 'keyframe' ? '首帧图' : '视频生成'}」面板生成，或展开右侧 AI 助手说「帮第 {selected.shotNo} 镜生成首帧图」。</small>
                    </div>
                  )}
                </div>
                <div className="promonitorctl">
                  <small>{shownVideo && showVideoStage ? shownVideo.model + ' · ' + shownVideo.durationSeconds + ' 秒 · ' + shownVideo.statusLabel : cutLabelOrEmpty(selected)}</small>
                  {activeShotVideoCount > 0 ? <span className="chip blue">本镜 {activeShotVideoCount} 条视频生成中</span> : null}
                </div>
              </section>

              {takesForShot(videoTakes, selected.shotId).filter((t) => t.phase === 'succeeded' && t.fileId).length > 0 ? (
                <div className="vs-video-strip" aria-label="本镜视频条">
                  <span className="vs-strip-label">视频镜头</span>
                  {takesForShot(videoTakes, selected.shotId).filter((t) => t.phase === 'succeeded' && t.fileId).map((t, i, arr) => (
                    <button
                      key={t.jobId}
                      type="button"
                      className={'vs-vstrip-btn' + (shownVideo?.jobId === t.jobId ? ' on' : '')}
                      onClick={() => { setPreviewTake(t); setStageSource('video'); }}
                    >
                      ▶ 视频 {arr.length - i} · {t.durationSeconds}s
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="proadopt">
                <div className="proadoptinfo">
                  <b>首帧图候选</b>
                  <small>{preview !== null && preview.status === 'ready' ? previewTitle(preview) : '还没有可预览的图片候选'}</small>
                </div>
                <button
                  type="button"
                  className="flat"
                  onClick={() => { setStudioMode('video'); setPreviewTake(latestReadyVideo); setStageSource('video'); }}
                  disabled={latestReadyVideo === null}
                >
                  去生视频 →
                </button>
                <button type="button" className="solid" disabled={busy || block !== null} onClick={() => void adopt()}>
                  {busy ? '正在采纳…' : preview !== null && preview.reviewState === 'adopted' ? '已采纳首帧' : '采纳首帧'}
                </button>
                {block !== null && preview !== null ? <small className="hint" data-testid="adopt-block">{block}</small> : null}
              </div>
              <CandidateStrip
                shot={selected}
                previewId={previewId}
                onPreview={(id) => {
                  setPreviewByShot((prev) => ({ ...prev, [selected.shotId]: id }));
                  const c = candidateOf(selected, id);
                  if (c && c.fileId) setSelectedKeyframeFileId(c.fileId);
                  setPreviewTake(null);
                  setStageSource('image');
                  setError(null);
                }}
              />
              <details className="prohistorywrap">
                <summary>首帧采纳历史（{selected.history.length}）</summary>
                <HistoryList shot={selected} />
              </details>
            </>
          )}
        </section>

        <aside className="proside">
          <div className="vs-side-inner vs-side-tabs-inner">
            <div className="vs-side-tabs-col">
              <div className="modeswitch vs-side-tabs" role="tablist" aria-label="生成面板类型" onKeyDown={onTablistKeyDown}>
                <button type="button" role="tab" aria-selected={studioMode === 'keyframe'} className={studioMode === 'keyframe' ? 'on' : ''} data-testid="tab-keyframe" onClick={() => setStudioMode('keyframe')}>首帧图</button>
                <button type="button" role="tab" aria-selected={studioMode === 'video'} className={studioMode === 'video' ? 'on' : ''} data-testid="tab-video" onClick={() => setStudioMode('video')}>视频生成</button>
              </div>
              {studioMode === 'keyframe' ? (
                selected === undefined ? null : <ParamPanel projectId={projectId} shot={selected} onDone={refresh} />
              ) : (
                <VideoGenerationPanel
                  projectId={projectId}
                  shot={selected}
                  shots={shots}
                  shotList={shotList}
                  selectedKeyframeFileId={selectedKeyframeFileId}
                  onSelectKeyframeFile={setSelectedKeyframeFileId}
                  onPreviewTake={(t) => { setPreviewTake(t); setStageSource('video'); }}
                  previewTake={previewTake}
                  onRefresh={refresh}
                />
              )}
            </div>
            <div className="vs-side-skill-col">
              <details className="proskillpanel proskill-details" aria-label="Skill 组合">
                <summary className="problockhead"><b>Skill 组合（高级）</b><small>点击展开配置</small></summary>
                <SkillPanel
                  projectId={projectId}
                  skills={skillsQuery.data?.skills ?? []}
                  presets={skillsQuery.data?.presets ?? []}
                  builtinPresets={skillsQuery.data?.builtinPresets ?? []}
                  shots={shotList}
                  scopeShotIds={panelShotIds}
                  scopeMode="project"
                />
              </details>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
