import { useEffect, useMemo, useRef, useState, type DragEvent, type JSX } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api';
import { studio17Api } from '../../lib/studio17-api';
import type { BoardShot, StoryboardView } from '../../lib/studio17';
import type { CreateImageGenerationRequest, Episode } from '../../lib/types';
import { MediaThumb } from '../MediaThumb';
import './studio-pages.css';

type ImageRoute = Awaited<ReturnType<typeof studio17Api.imageCapabilities>>['routes'][number];

interface RowDraft {
  description: string;
  shotSize: string;
  cameraMove: string;
  durationFrames: number;
}

const SHOT_SIZE_OPTIONS = ['远景', '全景', '中景', '近景', '特写', '大特写'];
const CAMERA_MOVE_OPTIONS = ['固定', '推', '拉', '摇', '移', '跟', '升降', '手持'];
const STATUS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'planned', label: '待制作' },
  { value: 'review', label: '待审' },
  { value: 'approved', label: '已通过' },
  { value: 'archived', label: '归档' },
];
const STATUS_LABEL: Record<string, string> = {
  planned: '待制作', review: '待审', approved: '已通过', archived: '归档',
};
const VIEW_LABEL: Record<StoryboardView, string> = { card: '卡片视图', table: '表格视图', board: '故事板视图' };

function errText(error: unknown): string {
  if (error instanceof ApiError) return error.message || '请求失败';
  return error instanceof Error && error.message ? error.message : '请求失败，请稍后重试';
}

function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

function statusTone(status: string): string {
  if (status === 'approved') return 'ok';
  if (status === 'review') return 'warn';
  if (status === 'archived') return 'muted';
  return 'neutral';
}

function secondsLabel(frames: number): string {
  const safe = Number.isFinite(frames) ? Math.max(0, frames) : 0;
  return (safe / 24).toFixed(1) + 's（按 24fps 估算）';
}

function actionSnippet(shot: BoardShot, max = 40): string {
  const clean = (shot.description || shot.title || '暂无动作描述').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

function generatePromptForShot(shot: BoardShot): string {
  const parts: string[] = [];
  const desc = shot.description.trim();
  if (desc) parts.push(desc);
  else if (shot.title.trim()) parts.push(shot.title.trim());
  if (shot.shotSize) parts.push('景别：' + shot.shotSize);
  if (shot.cameraMove) parts.push('运镜：' + shot.cameraMove);
  return parts.join('，') || ('镜头 #' + shot.shotNo + ' 首帧画面');
}

function viewOptions(current: string, options: string[]): string[] {
  return current && !options.includes(current) ? [current, ...options] : options;
}

export function StoryboardPanel({ projectId, onOpenImageStudio, onOpenAssistant }: {
  projectId: string;
  onOpenImageStudio?: (shotId: string) => void;
  onOpenAssistant?: (prompt: string) => void;
}): JSX.Element {
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [episodesLoading, setEpisodesLoading] = useState(true);
  const [episodesError, setEpisodesError] = useState<string | null>(null);
  const [episodeId, setEpisodeId] = useState('');
  const [shots, setShots] = useState<BoardShot[]>([]);
  const [boardLoading, setBoardLoading] = useState(true);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [view, setView] = useState<StoryboardView>('card');

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [dirtyOrder, setDirtyOrder] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragHint, setDragHint] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [savingRowId, setSavingRowId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [batchStatus, setBatchStatus] = useState('planned');
  const [splitTargetId, setSplitTargetId] = useState<string | null>(null);
  const [splitAtFrame, setSplitAtFrame] = useState(0);
  const [mergeConfirmOpen, setMergeConfirmOpen] = useState(false);

  const [detailShotId, setDetailShotId] = useState<string | null>(null);
  const [boardGenOpen, setBoardGenOpen] = useState(false);
  const [imageRoutes, setImageRoutes] = useState<ImageRoute[]>([]);
  const [imageRoutesLoading, setImageRoutesLoading] = useState(false);
  const [imageRoutesError, setImageRoutesError] = useState<string | null>(null);
  const [batchRouteId, setBatchRouteId] = useState('');
  const [batchGenBusy, setBatchGenBusy] = useState(false);
  const [batchGenResult, setBatchGenResult] = useState<string | null>(null);

  const detailRef = useRef<HTMLDivElement | null>(null);

  const episodeLabel = useMemo(() => {
    const map = new Map<string, string>();
    for (const ep of episodes) {
      map.set(ep.id, '第 ' + ep.episodeNo + ' 集' + (ep.title ? ' · ' + ep.title : ''));
    }
    return map;
  }, [episodes]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedShots = useMemo(
    () => shots.filter((shot) => selectedSet.has(shot.id)),
    [shots, selectedSet],
  );
  const detailShot = useMemo(
    () => shots.find((shot) => shot.id === detailShotId) ?? null,
    [shots, detailShotId],
  );
  const usableGenerateRoutes = useMemo(
    () => imageRoutes.filter((route) => route.operation === 'image.generate' && route.parameters.usable),
    [imageRoutes],
  );
  const chosenBatchRoute = useMemo(
    () => usableGenerateRoutes.find((route) => route.routeId === batchRouteId) ?? usableGenerateRoutes[0],
    [usableGenerateRoutes, batchRouteId],
  );
  const canReorder = episodeId !== '';

  function patchLocalShot(id: string, patch: Partial<BoardShot>): void {
    setShots((prev) => prev.map((shot) => (shot.id === id ? { ...shot, ...patch } : shot)));
  }

  function buildDraft(shot: BoardShot): RowDraft {
    return {
      description: shot.description,
      shotSize: shot.shotSize ?? '',
      cameraMove: shot.cameraMove ?? '',
      durationFrames: shot.durationFrames,
    };
  }

  function resetDrafts(list: BoardShot[]): void {
    const next: Record<string, RowDraft> = {};
    for (const shot of list) next[shot.id] = buildDraft(shot);
    setDrafts(next);
  }

  const queryClient = useQueryClient();

  function invalidateGlobalShots(): void {
    void queryClient.invalidateQueries({ queryKey: ['shots', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['storyboard', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['pro-shots', projectId] });
  }

  async function loadBoard(targetEpisodeId: string): Promise<void> {
    setBoardLoading(true);
    setBoardError(null);
    try {
      const res = targetEpisodeId
        ? await studio17Api.storyboard(projectId, targetEpisodeId)
        : await studio17Api.storyboard(projectId);
      const list = sortShots(res.shots);
      setShots(list);
      resetDrafts(list);
      setDirtyOrder(false);
      setSelectedIds((prev) => prev.filter((id) => list.some((shot) => shot.id === id)));
      setDetailShotId((prev) => (prev && list.some((shot) => shot.id === prev) ? prev : null));
      setDragHint(null);
    } catch (caught) {
      setBoardError(errText(caught));
    } finally {
      setBoardLoading(false);
    }
  }

  function sortShots(list: BoardShot[]): BoardShot[] {
    return [...list].sort((a, b) => (a.boardOrder - b.boardOrder) || (a.shotNo - b.shotNo));
  }

  async function refreshBoard(): Promise<void> {
    await loadBoard(episodeId);
  }

  useEffect(() => {
    let alive = true;
    setEpisodesLoading(true);
    setEpisodesError(null);
    api.episodes(projectId)
      .then((res) => { if (alive) setEpisodes(res.episodes); })
      .catch((caught) => { if (alive) setEpisodesError(errText(caught)); })
      .finally(() => { if (alive) setEpisodesLoading(false); });
    return () => { alive = false; };
  }, [projectId]);

  useEffect(() => {
    void loadBoard(episodeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, episodeId]);

  useEffect(() => {
    if (!detailShotId) return;
    if (typeof detailRef.current?.scrollIntoView === 'function') {
      detailRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [detailShotId]);

  function toggleSelect(id: string, checked: boolean): void {
    setSelectedIds((prev) => {
      if (checked) return prev.includes(id) ? prev : [...prev, id];
      return prev.filter((item) => item !== id);
    });
  }

  function selectAllVisible(): void {
    setSelectedIds(shots.map((shot) => shot.id));
  }

  function clearSelection(): void {
    setSelectedIds([]);
    setActiveRowId(null);
  }

  function handleDragStart(event: DragEvent<HTMLElement>, shotId: string): void {
    if (!canReorder) {
      event.preventDefault();
      setDragHint('全部剧集混合视图不支持拖拽排序，请先在上方按剧集筛选后再排序。');
      return;
    }
    setDragId(shotId);
    event.dataTransfer.effectAllowed = 'move';
    try { event.dataTransfer.setData('text/plain', shotId); } catch { /* ignore */ }
  }

  function handleDragOver(event: DragEvent<HTMLElement>, targetId: string): void {
    if (!canReorder || !dragId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dragId === targetId) return;
    setShots((prev) => {
      const fromIndex = prev.findIndex((shot) => shot.id === dragId);
      const toIndex = prev.findIndex((shot) => shot.id === targetId);
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return prev;
      const next = [...prev];
      const moved = next.splice(fromIndex, 1)[0];
      if (!moved) return prev;
      next.splice(toIndex, 0, moved);
      return next;
    });
    setDirtyOrder(true);
    setDragHint(null);
  }

  function handleDragEnd(): void {
    setDragId(null);
  }

  async function saveOrder(): Promise<void> {
    if (!episodeId) {
      setDragHint('全部剧集混合视图不支持保存排序，请先按剧集筛选后再排序。');
      return;
    }
    setBusy('reorder');
    setError(null);
    try {
      const res = await studio17Api.reorderStoryboard(projectId, episodeId, shots.map((shot) => shot.id));
      if (res.shots && res.shots.length > 0) {
        const list = sortShots(res.shots);
        setShots(list);
        resetDrafts(list);
      }
      setDirtyOrder(false);
      invalidateGlobalShots();
      setNotice('分镜排序已保存');
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(null);
    }
  }

  function updateDraft(shotId: string, patch: Partial<RowDraft>): void {
    setActiveRowId(shotId);
    setDrafts((prev) => {
      const base = prev[shotId] ?? { description: '', shotSize: '', cameraMove: '', durationFrames: 0 };
      return { ...prev, [shotId]: { ...base, ...patch } };
    });
  }

  async function saveRow(shot: BoardShot): Promise<void> {
    const draft = drafts[shot.id] ?? buildDraft(shot);
    const durationFrames = Number(draft.durationFrames);
    if (!Number.isInteger(durationFrames) || durationFrames < 1) {
      setError('镜头 #' + shot.shotNo + ' 的时长必须是大于 0 的整数帧');
      return;
    }
    setSavingRowId(shot.id);
    setError(null);
    try {
      const updated = await studio17Api.patchShot(projectId, shot.id, {
        expectedLockVersion: shot.lockVersion,
        description: draft.description,
        shotSize: draft.shotSize || null,
        cameraMove: draft.cameraMove || null,
        durationFrames,
        changeSummary: '分镜表格编辑',
      });
      patchLocalShot(shot.id, {
        title: updated.title,
        description: updated.description,
        shotSize: updated.shotSize,
        cameraMove: updated.cameraMove,
        durationFrames: updated.durationFrames,
        status: updated.status,
        lockVersion: updated.lockVersion,
        updatedAt: updated.updatedAt,
      });
      setNotice('镜头 #' + shot.shotNo + ' 已保存');
    } catch (caught) {
      setError('镜头 #' + shot.shotNo + ' 保存失败：' + errText(caught));
    } finally {
      setSavingRowId(null);
    }
  }

  async function applyBatchFields(): Promise<void> {
    if (selectedShots.length === 0) {
      setError('请先勾选要批量修改的镜头');
      return;
    }
    const sourceId = activeRowId && selectedSet.has(activeRowId) ? activeRowId : selectedShots[0]?.id;
    const sourceShot = shots.find((shot) => shot.id === sourceId);
    const sourceDraft = sourceId ? drafts[sourceId] : undefined;
    if (!sourceShot || !sourceDraft) {
      setError('请先在选中行中设置景别/运镜/时长作为批量应用模板');
      return;
    }
    const durationFrames = Number(sourceDraft.durationFrames);
    if (!Number.isInteger(durationFrames) || durationFrames < 1) {
      setError('模板行的时长必须是大于 0 的整数帧');
      return;
    }
    setBusy('batch-fields');
    setError(null);
    let succeeded = 0;
    const failed: string[] = [];
    for (const shot of selectedShots) {
      try {
        const updated = await studio17Api.patchShot(projectId, shot.id, {
          expectedLockVersion: shot.lockVersion,
          shotSize: sourceDraft.shotSize || null,
          cameraMove: sourceDraft.cameraMove || null,
          durationFrames,
          changeSummary: '批量应用分镜字段',
        });
        succeeded += 1;
        patchLocalShot(shot.id, {
          shotSize: updated.shotSize,
          cameraMove: updated.cameraMove,
          durationFrames: updated.durationFrames,
          lockVersion: updated.lockVersion,
          updatedAt: updated.updatedAt,
        });
        setDrafts((prev) => ({
          ...prev,
          [shot.id]: {
            ...(prev[shot.id] ?? buildDraft(shot)),
            shotSize: updated.shotSize ?? '',
            cameraMove: updated.cameraMove ?? '',
            durationFrames: updated.durationFrames,
          },
        }));
      } catch {
        failed.push('#' + shot.shotNo);
      }
    }
    setBusy(null);
    if (failed.length > 0) {
      setError('批量应用完成：成功 ' + succeeded + ' 个，失败 ' + failed.length + ' 个（' + failed.join('、') + '）');
    } else {
      setNotice('批量应用完成：成功 ' + succeeded + ' 个镜头');
    }
  }

  async function applyBatchStatus(): Promise<void> {
    if (selectedShots.length === 0) {
      setError('请先勾选要修改状态的镜头');
      return;
    }
    setBusy('batch-status');
    setError(null);
    let succeeded = 0;
    const failed: string[] = [];
    for (const shot of selectedShots) {
      try {
        const updated = await studio17Api.patchShot(projectId, shot.id, {
          expectedLockVersion: shot.lockVersion,
          status: batchStatus,
          changeSummary: '批量修改分镜状态为' + statusLabel(batchStatus),
        });
        succeeded += 1;
        patchLocalShot(shot.id, { status: updated.status, lockVersion: updated.lockVersion, updatedAt: updated.updatedAt });
      } catch {
        failed.push('#' + shot.shotNo);
      }
    }
    setBusy(null);
    if (failed.length > 0) {
      setError('批量改状态完成：成功 ' + succeeded + ' 个，失败 ' + failed.length + ' 个（' + failed.join('、') + '）');
    } else {
      setNotice('已将 ' + succeeded + ' 个镜头状态改为「' + statusLabel(batchStatus) + '」');
    }
  }

  function beginMerge(): void {
    if (selectedShots.length < 2) {
      setError('合并至少需要勾选 2 个镜头');
      return;
    }
    setMergeConfirmOpen(true);
  }

  async function confirmMerge(): Promise<void> {
    const ids = selectedShots.map((shot) => shot.id);
    if (ids.length < 2) {
      setMergeConfirmOpen(false);
      return;
    }
    setBusy('merge');
    setError(null);
    try {
      const res = await studio17Api.mergeShots(projectId, ids);
      setMergeConfirmOpen(false);
      setSelectedIds([]);
      invalidateGlobalShots();
      await loadBoard(episodeId);
      setNotice('合并完成：已生成镜头 #' + res.shot.shotNo + '，原镜头保留并归档，不会删除');
    } catch (caught) {
      setMergeConfirmOpen(false);
      setError('合并失败：' + errText(caught));
    } finally {
      setBusy(null);
    }
  }

  function openSplit(shot: BoardShot): void {
    if (splitTargetId === shot.id) {
      setSplitTargetId(null);
      return;
    }
    setSplitTargetId(shot.id);
    setSplitAtFrame(Math.max(1, Math.floor(shot.durationFrames / 2)));
  }

  async function confirmSplit(shot: BoardShot): Promise<void> {
    const atFrame = Number(splitAtFrame);
    if (!Number.isInteger(atFrame) || atFrame < 1 || atFrame >= shot.durationFrames) {
      setError('拆分帧位置必须为 1 到 ' + Math.max(1, shot.durationFrames - 1) + ' 之间的整数');
      return;
    }
    setBusy('split:' + shot.id);
    setError(null);
    try {
      const res = await studio17Api.splitShot(projectId, shot.id, { atFrame });
      setSplitTargetId(null);
      invalidateGlobalShots();
      await loadBoard(episodeId);
      setNotice('镜头 #' + shot.shotNo + ' 已拆分为 2 个镜头（新镜头 #' + res.shot.shotNo + '）');
    } catch (caught) {
      setError('拆分失败：' + errText(caught));
    } finally {
      setBusy(null);
    }
  }

  async function openBatchGenerate(): Promise<void> {
    if (selectedShots.length === 0) {
      setError('请先勾选要生成首帧的镜头');
      return;
    }
    setBoardGenOpen(true);
    setBatchGenResult(null);
    setImageRoutesError(null);
    setImageRoutesLoading(true);
    try {
      const res = await studio17Api.imageCapabilities(projectId);
      setImageRoutes(res.routes);
      const usable = res.routes.filter((route) => route.operation === 'image.generate' && route.parameters.usable);
      setBatchRouteId((prev) => (usable.some((route) => route.routeId === prev) ? prev : (usable[0]?.routeId ?? '')));
    } catch (caught) {
      setImageRoutesError(errText(caught));
    } finally {
      setImageRoutesLoading(false);
    }
  }

  async function confirmBatchGenerate(): Promise<void> {
    if (!chosenBatchRoute) {
      setImageRoutesError('暂无已验证可用的图像路由，请先在模型配置启用并验证图像模型');
      return;
    }
    if (selectedShots.length === 0) return;
    setBatchGenBusy(true);
    setImageRoutesError(null);
    setBatchGenResult(null);
    let succeeded = 0;
    const failed: string[] = [];
    for (const shot of selectedShots) {
      const input: CreateImageGenerationRequest = {
        operation: 'image.generate',
        prompt: generatePromptForShot(shot),
        shotId: shot.id,
        route: {
          channelId: chosenBatchRoute.channelId,
          modelId: chosenBatchRoute.modelId,
          modelVersion: chosenBatchRoute.modelVersion,
          region: chosenBatchRoute.region,
        },
      };
      try {
        await studio17Api.createImageGeneration(projectId, input);
        succeeded += 1;
      } catch {
        failed.push('#' + shot.shotNo);
      }
    }
    setBatchGenBusy(false);
    if (failed.length > 0) {
      setBatchGenResult('提交完成：成功 ' + succeeded + ' 个，失败 ' + failed.length + ' 个（' + failed.join('、') + '）');
    } else {
      setBatchGenResult('已提交 ' + succeeded + ' 个镜头的首帧生成任务（' + chosenBatchRoute.channelName + ' · ' + chosenBatchRoute.modelId + '），可在图片生成工作区查看结果。');
    }
  }

  function openAssistantPlan(): void {
    if (selectedShots.length === 0) {
      setError('请先勾选要交给导演助手规划的镜头');
      return;
    }
    const list = selectedShots.map((shot) => '#' + shot.shotNo + ' ' + shot.title).join('、');
    onOpenAssistant?.('请针对以下镜头进行批量分镜规划，检查景别、运镜、节奏与首帧画面提示词，并给出可执行的修改建议：' + list);
  }

  function callAssistantEmpty(): void {
    onOpenAssistant?.('请根据当前剧本为本项目拆分镜头，并生成完整的分镜表（包含景别、运镜、时长与画面描述）。');
  }

  function toggleDetail(id: string): void {
    setDetailShotId((prev) => (prev === id ? null : id));
  }

  function renderShotPlaceholder(): JSX.Element {
    return <div className="sbw-thumb-placeholder">暂无分镜图</div>;
  }

  function renderKeyframe(shot: BoardShot, altPrefix: string): JSX.Element {
    return shot.keyframeFileId
      ? <MediaThumb projectId={projectId} fileId={shot.keyframeFileId} alt={altPrefix + ' #' + shot.shotNo} />
      : renderShotPlaceholder();
  }

  function renderBadges(shot: BoardShot): JSX.Element | null {
    const hasSplit = shot.splitFrom !== null && shot.splitFrom !== '';
    const hasMerged = shot.mergedFrom.length > 0;
    if (!hasSplit && !hasMerged) return null;
    return (
      <span className="sbw-badges">
        {hasSplit ? <span className="sbw-badge sbw-badge-split" title={'拆分自 ' + shot.splitFrom}>拆分</span> : null}
        {hasMerged ? <span className="sbw-badge sbw-badge-merge" title={'合并自 ' + shot.mergedFrom.join('、')}>合并</span> : null}
      </span>
    );
  }

  function renderShotMeta(shot: BoardShot): JSX.Element {
    return (
      <div className="sbw-meta">
        <span className="sbw-meta-chip">景别：{shot.shotSize || '未设定'}</span>
        <span className="sbw-meta-chip">运镜：{shot.cameraMove || '未设定'}</span>
        <span className="sbw-meta-chip">时长：{shot.durationFrames} 帧 · {secondsLabel(shot.durationFrames)}</span>
        <span className="sbw-meta-chip">候选：{shot.candidateCount} 个</span>
        {shot.episodeId ? <span className="sbw-meta-chip">{episodeLabel.get(shot.episodeId) ?? '未命名剧集'}</span> : null}
      </div>
    );
  }

  function renderBindingTags(shot: BoardShot): JSX.Element | null {
    if (shot.bindingNames.length === 0) return null;
    return (
      <div className="sbw-tags">
        {shot.bindingNames.map((name, index) => <span className="sbw-tag" key={name + ':' + index}>{name}</span>)}
      </div>
    );
  }

  function renderSplitInline(shot: BoardShot): JSX.Element | null {
    if (splitTargetId !== shot.id) return null;
    return (
      <div className="sbw-splitbox">
        <label>
          <span>拆分帧位置（1 – {Math.max(1, shot.durationFrames - 1)}）</span>
          <input
            type="number"
            min={1}
            max={Math.max(1, shot.durationFrames - 1)}
            step={1}
            value={splitAtFrame}
            onChange={(event) => setSplitAtFrame(Number.parseInt(event.target.value, 10) || 0)}
          />
        </label>
        <div className="sbw-splitacts">
          <button
            type="button"
            className="sbw-btn sbw-btn-primary"
            disabled={busy === 'split:' + shot.id}
            onClick={() => void confirmSplit(shot)}
          >{busy === 'split:' + shot.id ? '拆分中…' : '确认拆分'}</button>
          <button type="button" className="sbw-btn" onClick={() => setSplitTargetId(null)}>取消</button>
        </div>
      </div>
    );
  }

  function renderShotActions(shot: BoardShot, compact = false): JSX.Element {
    return (
      <div className={'sbw-shot-actions' + (compact ? ' is-compact' : '')}>
        {onOpenImageStudio ? (
          <button type="button" className="sbw-mini sbw-mini-accent" onClick={() => onOpenImageStudio(shot.id)}>去生成分镜图</button>
        ) : null}
        <button type="button" className="sbw-mini" onClick={() => openSplit(shot)}>拆分</button>
        <button type="button" className="sbw-mini" onClick={() => toggleDetail(shot.id)}>{detailShotId === shot.id ? '收起详情' : '查看详情'}</button>
      </div>
    );
  }

  function renderCard(shot: BoardShot): JSX.Element {
    const checked = selectedSet.has(shot.id);
    return (
      <article
        key={shot.id}
        className={'sbw-card' + (checked ? ' is-selected' : '') + (dragId === shot.id ? ' is-dragging' : '') + (detailShotId === shot.id ? ' is-detail' : '')}
        draggable={canReorder}
        onDragStart={(event) => handleDragStart(event, shot.id)}
        onDragOver={(event) => handleDragOver(event, shot.id)}
        onDrop={(event) => { event.preventDefault(); handleDragEnd(); }}
        onDragEnd={handleDragEnd}
        data-shot-id={shot.id}
      >
        <header className="sbw-card-head">
          <label className="sbw-check" title="多选镜头">
            <input type="checkbox" checked={checked} onChange={(event) => toggleSelect(shot.id, event.target.checked)} />
            <span className="sr-only">选择镜头 #{shot.shotNo}</span>
          </label>
          <div className="sbw-shotno">
            <b>#{shot.shotNo}</b>
            {renderBadges(shot)}
          </div>
          <span className={'sbw-chip sbw-chip-' + statusTone(shot.status)}>{statusLabel(shot.status)}</span>
        </header>
        <button type="button" className="sbw-thumb-btn" onClick={() => toggleDetail(shot.id)} aria-label={'查看镜头 ' + shot.shotNo + ' 详情'}>
          <div className="sbw-thumb">{renderKeyframe(shot, '分镜图')}</div>
        </button>
        <div className="sbw-card-body">
          <h4>{shot.title || '未命名镜头'}</h4>
          <p className="sbw-desc">{shot.description || '暂无镜头描述'}</p>
          {renderShotMeta(shot)}
          {renderBindingTags(shot)}
          {renderSplitInline(shot)}
          {renderShotActions(shot)}
        </div>
      </article>
    );
  }

  function renderTable(): JSX.Element {
    return (
      <div className="sbw-tablewrap">
        <table className="sbw-table" aria-label="分镜表格">
          <thead>
            <tr>
              <th scope="col">选择</th>
              <th scope="col">分镜图</th>
              <th scope="col">镜头</th>
              <th scope="col">描述</th>
              <th scope="col">景别</th>
              <th scope="col">运镜</th>
              <th scope="col">时长</th>
              <th scope="col">状态 / 资产 / 候选</th>
              <th scope="col">
                <div className="sbw-th-actions">
                  <span>操作</span>
                  <button
                    type="button"
                    className="sbw-mini sbw-mini-accent"
                    disabled={selectedShots.length === 0 || busy === 'batch-fields'}
                    title="以当前聚焦行（或首个勾选行）的景别/运镜/时长批量应用到所有勾选镜头"
                    onClick={() => void applyBatchFields()}
                  >{busy === 'batch-fields' ? '应用中…' : '批量应用到选中镜头'}</button>
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {shots.map((shot) => {
              const checked = selectedSet.has(shot.id);
              const draft = drafts[shot.id] ?? buildDraft(shot);
              const sizeOptions = viewOptions(draft.shotSize, SHOT_SIZE_OPTIONS);
              const moveOptions = viewOptions(draft.cameraMove, CAMERA_MOVE_OPTIONS);
              return (
                <tr key={shot.id} className={(checked ? 'is-selected ' : '') + (activeRowId === shot.id ? 'is-active' : '')} data-shot-id={shot.id}>
                  <td>
                    <input type="checkbox" checked={checked} onChange={(event) => toggleSelect(shot.id, event.target.checked)} aria-label={'选择镜头 #' + shot.shotNo} />
                  </td>
                  <td>
                    <button type="button" className="sbw-tablethumb-btn" onClick={() => toggleDetail(shot.id)}>
                      <span className="sbw-tablethumb">{renderKeyframe(shot, '分镜图')}</span>
                    </button>
                  </td>
                  <td>
                    <div className="sbw-tableshot">
                      <b>#{shot.shotNo}</b>
                      {renderBadges(shot)}
                      <span>{shot.title || '未命名镜头'}</span>
                    </div>
                  </td>
                  <td>
                    <input
                      type="text"
                      className="sbw-table-input"
                      value={draft.description}
                      onFocus={() => setActiveRowId(shot.id)}
                      onChange={(event) => updateDraft(shot.id, { description: event.target.value })}
                      aria-label={'镜头 #' + shot.shotNo + ' 描述'}
                    />
                  </td>
                  <td>
                    <select
                      value={draft.shotSize}
                      onFocus={() => setActiveRowId(shot.id)}
                      onChange={(event) => updateDraft(shot.id, { shotSize: event.target.value })}
                      aria-label={'镜头 #' + shot.shotNo + ' 景别'}
                    >
                      <option value="">未设定</option>
                      {sizeOptions.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                    </select>
                  </td>
                  <td>
                    <select
                      value={draft.cameraMove}
                      onFocus={() => setActiveRowId(shot.id)}
                      onChange={(event) => updateDraft(shot.id, { cameraMove: event.target.value })}
                      aria-label={'镜头 #' + shot.shotNo + ' 运镜'}
                    >
                      <option value="">未设定</option>
                      {moveOptions.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                    </select>
                  </td>
                  <td>
                    <div className="sbw-duration-cell">
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={draft.durationFrames}
                        onFocus={() => setActiveRowId(shot.id)}
                        onChange={(event) => updateDraft(shot.id, { durationFrames: Number.parseInt(event.target.value, 10) || 0 })}
                        aria-label={'镜头 #' + shot.shotNo + ' 时长（帧）'}
                      />
                      <small>{secondsLabel(shot.durationFrames)}</small>
                    </div>
                  </td>
                  <td>
                    <div className="sbw-tablemeta">
                      <span className={'sbw-chip sbw-chip-' + statusTone(shot.status)}>{statusLabel(shot.status)}</span>
                      <small>候选 {shot.candidateCount}</small>
                      {renderBindingTags(shot)}
                    </div>
                  </td>
                  <td>
                    <div className="sbw-table-actions">
                      <button
                        type="button"
                        className="sbw-mini sbw-mini-accent"
                        disabled={savingRowId === shot.id}
                        onClick={() => void saveRow(shot)}
                      >{savingRowId === shot.id ? '保存中…' : '保存'}</button>
                      {onOpenImageStudio ? (
                        <button type="button" className="sbw-mini" onClick={() => onOpenImageStudio(shot.id)}>去生成分镜图</button>
                      ) : null}
                      <button type="button" className="sbw-mini" onClick={() => openSplit(shot)}>拆分</button>
                    </div>
                    {renderSplitInline(shot)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  function renderBoardView(): JSX.Element {
    return (
      <div className="sbw-filmwrap">
        <div className="sbw-filmstrip" role="list" aria-label="故事板胶片条">
          {shots.map((shot, index) => {
            const checked = selectedSet.has(shot.id);
            return (
              <div
                key={shot.id}
                role="listitem"
                className={'sbw-filmcell' + (checked ? ' is-selected' : '') + (detailShotId === shot.id ? ' is-active' : '')}
                draggable={canReorder}
                onDragStart={(event) => handleDragStart(event, shot.id)}
                onDragOver={(event) => handleDragOver(event, shot.id)}
                onDrop={(event) => { event.preventDefault(); handleDragEnd(); }}
                onDragEnd={handleDragEnd}
                data-shot-id={shot.id}
              >
                <div className="sbw-filmhead">
                  <label className="sbw-check" title="多选镜头">
                    <input type="checkbox" checked={checked} onChange={(event) => toggleSelect(shot.id, event.target.checked)} />
                    <span className="sr-only">选择镜头 #{shot.shotNo}</span>
                  </label>
                  <b>#{shot.shotNo}</b>
                  {renderBadges(shot)}
                  <span className={'sbw-chip sbw-chip-' + statusTone(shot.status)}>{statusLabel(shot.status)}</span>
                </div>
                <button type="button" className="sbw-film-thumb-btn" onClick={() => toggleDetail(shot.id)} aria-label={'查看镜头 ' + shot.shotNo + ' 详情'}>
                  <span className="sbw-filmthumb">{renderKeyframe(shot, '故事板分镜图')}</span>
                </button>
                <div className="sbw-filmcaption">
                  <b>{shot.title || '未命名镜头'}</b>
                  <p>{actionSnippet(shot, 46)}</p>
                  <small>{shot.durationFrames} 帧 · {shot.shotSize || '景别未设'} · {shot.cameraMove || '运镜未设'}</small>
                </div>
                <div className="sbw-filmarrow" aria-hidden="true">{index < shots.length - 1 ? '→' : '■'}</div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (episodesLoading) {
    return <div className="sbw-root" data-testid="storyboard-panel"><p className="sbw-empty">正在读取剧集与分镜…</p></div>;
  }

  if (episodesError) {
    return (
      <div className="sbw-root" data-testid="storyboard-panel">
        <div className="sbw-inline-error" role="alert">剧集读取失败：{episodesError}</div>
      </div>
    );
  }

  const noEpisodes = episodes.length === 0;
  const noShots = !boardLoading && !boardError && shots.length === 0;

  return (
    <div className="sbw-root" data-testid="storyboard-panel">
      <header className="sbw-head">
        <div>
          <h2>分镜三视图工作区</h2>
          <p>在同一份分镜数据上切换卡片、表格与故事板视图：拖拽排序、表格批量编辑、多选批量改状态/生成首帧/合并，付费生成前必须二次确认。</p>
        </div>
        <div className="sbw-viewtabs" role="tablist" aria-label="分镜视图">
          {(['card', 'table', 'board'] as StoryboardView[]).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={view === key}
              data-testid={'sb-view-' + key}
              className={'sbw-viewtab' + (view === key ? ' is-active' : '')}
              onClick={() => setView(key)}
            >{VIEW_LABEL[key]}</button>
          ))}
        </div>
      </header>

      <div className="sbw-toolbar">
        <label className="sbw-episode-select">
          <span>剧集</span>
          <select value={episodeId} onChange={(event) => { setEpisodeId(event.target.value); setDirtyOrder(false); setActiveRowId(null); setSplitTargetId(null); setDragHint(null); }}>
            <option value="">全部剧集</option>
            {episodes.map((ep) => (
              <option key={ep.id} value={ep.id}>第 {ep.episodeNo} 集{ep.title ? ' · ' + ep.title : ''}</option>
            ))}
          </select>
        </label>
        <span className="sbw-hint">共 {shots.length} 个镜头 · 已选 {selectedShots.length} 个</span>
        {dirtyOrder ? (
          <div className="sbw-order-actions">
            <span className="sbw-hint sbw-order-hint">本地顺序已调整，点击保存后写入分镜排序。</span>
            <button
              type="button"
              className="sbw-btn sbw-btn-primary"
              disabled={busy === 'reorder' || !canReorder}
              onClick={() => void saveOrder()}
            >{busy === 'reorder' ? '保存中…' : '保存排序'}</button>
            <button type="button" className="sbw-btn" disabled={busy === 'reorder'} onClick={() => { void loadBoard(episodeId); }}>放弃排序</button>
          </div>
        ) : null}
        <button type="button" className="sbw-btn sbw-refresh" onClick={() => void refreshBoard()} disabled={boardLoading}>{boardLoading ? '刷新中…' : '刷新分镜'}</button>
      </div>

      {!canReorder ? (
        <p className="sbw-hint sbw-mixed-hint">当前为全部剧集混合视图：如需拖拽调整镜头顺序，请先在上方按剧集筛选（分镜排序按集提交）。</p>
      ) : null}
      {dragHint ? <p className="sbw-inline-warn" role="status">{dragHint}</p> : null}

      {selectedShots.length > 0 ? (
        <div className="sbw-batchbar" role="region" aria-label="批量操作">
          <div className="sbw-batchbar-head">
            <b>已选 {selectedShots.length} 个镜头</b>
            <button type="button" className="sbw-mini" onClick={selectAllVisible}>全选</button>
            <button type="button" className="sbw-mini" onClick={clearSelection}>清空</button>
          </div>
          <div className="sbw-batchbar-actions">
            <button type="button" className="sbw-btn sbw-btn-primary" onClick={() => void openBatchGenerate()}>批量生成图片</button>
            <button
              type="button"
              className="sbw-btn"
              disabled={!onOpenAssistant}
              onClick={openAssistantPlan}
            >交给导演助手批量规划</button>
            <span className="sbw-batchfield">
              <span>批量修改状态</span>
              <select value={batchStatus} onChange={(event) => setBatchStatus(event.target.value)} aria-label="批量修改状态目标">
                {STATUS_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
              <button type="button" className="sbw-btn" disabled={busy === 'batch-status'} onClick={() => void applyBatchStatus()}>{busy === 'batch-status' ? '修改中…' : '应用'}</button>
            </span>
            <button type="button" className="sbw-btn sbw-btn-danger" disabled={selectedShots.length < 2} onClick={beginMerge}>合并选中镜头</button>
          </div>
        </div>
      ) : null}

      {mergeConfirmOpen ? (
        <div className="sbw-confirm" role="alertdialog" aria-label="确认合并镜头">
          <div className="sbw-confirm-head">
            <b>确认合并选中的 {selectedShots.length} 个镜头？</b>
            <span className="sbw-hint">原镜头会保留并归档，不会删除；合并后生成一个新镜头。</span>
          </div>
          <div className="sbw-confirm-list">
            {selectedShots.map((shot) => <span className="sbw-chip" key={shot.id}>#{shot.shotNo} {shot.title || '未命名镜头'}</span>)}
          </div>
          <div className="sbw-confirm-actions">
            <button type="button" className="sbw-btn sbw-btn-danger" disabled={busy === 'merge'} onClick={() => void confirmMerge()}>{busy === 'merge' ? '合并中…' : '确认合并'}</button>
            <button type="button" className="sbw-btn" disabled={busy === 'merge'} onClick={() => setMergeConfirmOpen(false)}>取消</button>
          </div>
        </div>
      ) : null}

      {boardGenOpen ? (
        <div className="sbw-confirm sbw-batchgen" role="alertdialog" aria-label="确认批量生成首帧">
          <div className="sbw-confirm-head">
            <b>确认提交 {selectedShots.length} 个镜头的首帧生成</b>
            <span className="sbw-hint">图片生成是真实付费操作：核对镜头、提示词与模型路由后再明确确认，本面板不会自动提交。</span>
          </div>
          {imageRoutesLoading ? <p className="sbw-hint">正在读取已验证的图像路由…</p> : null}
          {imageRoutesError ? <p className="sbw-inline-error" role="alert">{imageRoutesError}</p> : null}
          {!imageRoutesLoading && usableGenerateRoutes.length === 0 && !imageRoutesError ? (
            <p className="sbw-inline-error">暂无已验证可用的图像路由（image.generate）。请先在模型配置启用并验证图像模型。</p>
          ) : null}
          {usableGenerateRoutes.length > 0 ? (
            <label className="sbw-route-select">
              <span>图像模型路由</span>
              <select value={chosenBatchRoute?.routeId ?? ''} onChange={(event) => setBatchRouteId(event.target.value)}>
                {usableGenerateRoutes.map((route) => (
                  <option key={route.routeId} value={route.routeId}>
                    {route.channelName} · {route.modelId} {route.modelVersion} · {route.region}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <p className="sbw-price-hint">所选模型单价提示：正式环境将按路由计费，具体单价与预算以模型配置/费率卡为准；每个镜头提交 1 个 image.generate 首帧生成请求。</p>
          <ul className="sbw-batchgen-list">
            {selectedShots.map((shot) => (
              <li key={shot.id}>
                <b>#{shot.shotNo} {shot.title || '未命名镜头'}</b>
                <span>{generatePromptForShot(shot)}</span>
              </li>
            ))}
          </ul>
          {batchGenResult ? <p className="sbw-inline-notice" role="status">{batchGenResult}</p> : null}
          <div className="sbw-confirm-actions">
            <button
              type="button"
              className="sbw-btn sbw-btn-primary"
              disabled={batchGenBusy || usableGenerateRoutes.length === 0}
              onClick={() => void confirmBatchGenerate()}
            >{batchGenBusy ? '正在逐个提交…' : '确认提交 ' + selectedShots.length + ' 个镜头的首帧生成'}</button>
            <button type="button" className="sbw-btn" disabled={batchGenBusy} onClick={() => { setBoardGenOpen(false); setBatchGenResult(null); }}>取消</button>
          </div>
        </div>
      ) : null}

      {boardError ? <div className="sbw-inline-error" role="alert">分镜读取失败：{boardError}</div> : null}
      {boardLoading && shots.length === 0 ? <p className="sbw-empty">正在读取分镜…</p> : null}

      {noEpisodes || noShots ? (
        <div className="sbw-empty-state">
          <h3>{noEpisodes ? '项目还没有剧集' : '当前范围还没有分镜'}</h3>
          <p>
            {noEpisodes
              ? '请先在剧本工作区创建剧集并保存剧本，然后让导演助手把剧本拆分为分镜镜头；拆分后的镜头会出现在卡片、表格和故事板三种视图中。'
              : '这个范围内还没有分镜镜头。可以让导演助手根据当前剧本拆分镜头，生成包含景别、运镜与时长的基础分镜表。'}
          </p>
          <button
            type="button"
            className="sbw-btn sbw-btn-primary"
            disabled={!onOpenAssistant}
            onClick={callAssistantEmpty}
          >呼叫导演助手拆分镜头</button>
          {!onOpenAssistant ? <small className="sbw-hint">当前未注入导演助手入口，请从导演助手面板发起拆镜。</small> : null}
        </div>
      ) : null}

      {!noEpisodes && !noShots && !boardError && !(boardLoading && shots.length === 0) ? (
        <div className="sbw-content">
          {view === 'card' ? <div className="sbw-cardgrid">{shots.map(renderCard)}</div> : null}
          {view === 'table' ? renderTable() : null}
          {view === 'board' ? renderBoardView() : null}

          {detailShot ? (
            <aside className="sbw-detail" ref={detailRef} aria-label={'镜头 #' + detailShot.shotNo + ' 详情'}>
              <header className="sbw-detail-head">
                <div>
                  <b>#{detailShot.shotNo} {detailShot.title || '未命名镜头'}</b>
                  {renderBadges(detailShot)}
                </div>
                <button type="button" className="sbw-iconbtn" aria-label="关闭镜头详情" onClick={() => setDetailShotId(null)}>×</button>
              </header>
              <button type="button" className="sbw-detail-thumb-btn" onClick={() => toggleDetail(detailShot.id)}>
                <div className="sbw-detailthumb">{renderKeyframe(detailShot, '分镜大图')}</div>
              </button>
              <p className="sbw-detail-desc">{detailShot.description || '暂无镜头描述'}</p>
              {renderShotMeta(detailShot)}
              {renderBindingTags(detailShot)}
              <div className="sbw-detail-status">
                <span className={'sbw-chip sbw-chip-' + statusTone(detailShot.status)}>{statusLabel(detailShot.status)}</span>
                <small>锁版本 v{detailShot.lockVersion} · 更新于 {detailShot.updatedAt || '—'}</small>
              </div>
              {renderSplitInline(detailShot)}
              {renderShotActions(detailShot, true)}
            </aside>
          ) : null}
        </div>
      ) : null}

      {(notice || error) ? (
        <div className="sbw-toast-stack" aria-live="polite">
          {notice ? (
            <div className="sbw-toast sbw-toast-ok" role="status">
              <span>{notice}</span>
              <button type="button" className="sbw-toast-close" aria-label="关闭提示" onClick={() => setNotice(null)}>×</button>
            </div>
          ) : null}
          {error ? (
            <div className="sbw-toast sbw-toast-err" role="alert">
              <span>{error}</span>
              <button type="button" className="sbw-toast-close" aria-label="关闭错误" onClick={() => setError(null)}>×</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
