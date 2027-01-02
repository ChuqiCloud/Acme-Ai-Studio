import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type JSX, type PointerEvent as ReactPointerEvent } from 'react';
import { api, ApiError, request } from '../../lib/api';
import { studio17Api } from '../../lib/studio17-api';
import { IMAGE_WORKFLOWS, type ImageWorkflowKey, type ReferenceLibraryImage } from '../../lib/studio17';
import type {
  Asset, AssetKind, CreateImageGenerationRequest, ImageCandidate, ImageGeneration, MediaObjectItem, Shot, VideoModelRouteOption,
} from '../../lib/types';
import { MediaThumb } from '../MediaThumb';
import { CharacterDossierPanel } from './CharacterDossierPanel';
import './studio-pages.css';

type ImageRoute = Awaited<ReturnType<typeof studio17Api.imageCapabilities>>['routes'][number];
type AssetKindChoice = Extract<AssetKind, 'character' | 'scene' | 'prop'>;

interface RefItem {
  mediaObjectId: string;
  fileId: string | null;
  label: string;
}

interface AssetTarget {
  candidateKey: string;
  mediaObjectId: string;
  kind: AssetKindChoice;
}

interface VideoTarget {
  candidateKey: string;
  mediaObjectId: string;
  shotId: string | null;
}

const MASK_CANVAS_W = 640;
const MASK_CANVAS_H = 360;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const RATIO_OPTIONS = ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'];
const GEN_STATUS_LABEL: Record<ImageGeneration['status'], string> = {
  pending: '排队中', running: '生成中', succeeded: '已完成', partial: '部分完成', failed: '失败',
};
const CAND_STATUS_LABEL: Record<ImageCandidate['status'], string> = {
  pending: '排队中', ready: '已就绪', failed: '失败',
};
const ASSET_KIND_LABEL: Record<AssetKindChoice, string> = { character: '角色', scene: '场景', prop: '道具' };
const ASSET_KIND_OPTIONS: Array<{ kind: AssetKindChoice; action: string }> = [
  { kind: 'character', action: '存为角色资产' },
  { kind: 'scene', action: '存为场景资产' },
  { kind: 'prop', action: '存为道具资产' },
];

function errText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detailCode === 'IMAGE_CAPABILITY_NOT_VERIFIED') return '该图像模型路由尚未通过验证，请到模型配置重新启用并验证';
    if (error.detailCode === 'IMAGE_PARAM_NOT_VERIFIED' || error.detailCode === 'IMAGE_PARAM_INVALID') return error.message;
    if (error.detailCode === 'IMAGE_OPERATION_MISMATCH') return '当前工作流的生成方式与所选模型路由不一致，请切换模型';
    if (error.detailCode === 'VIDEO_ROUTE_NOT_CONFIGURED') return '暂无可用视频模型，请先在模型配置启用视频模型';
    return error.message || '请求失败';
  }
  return error instanceof Error && error.message ? error.message : '请求失败，请稍后重试';
}

function promptSnippet(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function sortGenerations(list: ImageGeneration[]): ImageGeneration[] {
  return [...list].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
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

function maskPointFromEvent(event: ReactPointerEvent<HTMLCanvasElement>): { x: number; y: number } {
  const rect = event.currentTarget.getBoundingClientRect();
  const width = Math.max(1, rect.width);
  const height = Math.max(1, rect.height);
  return {
    x: ((event.clientX - rect.left) / width) * MASK_CANVAS_W,
    y: ((event.clientY - rect.top) / height) * MASK_CANVAS_H,
  };
}

function paintMaskSegment(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, brush: number): void {
  const radius = Math.max(2, brush / 2);
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(1, Math.ceil(dist / Math.max(1, radius * 0.35)));
  ctx.fillStyle = 'rgba(239, 68, 68, 0.58)';
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t;
    const y = y0 + (y1 - y0) * t;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function ImageStudioPanel({ projectId, initialShotId, initialWorkflow, onOpenAssistant }: {
  projectId: string;
  initialShotId?: string | null;
  initialWorkflow?: ImageWorkflowKey;
  onOpenAssistant?: (prompt: string) => void;
}): JSX.Element {
  const [workflowKey, setWorkflowKey] = useState<ImageWorkflowKey>(() => (
    initialWorkflow && IMAGE_WORKFLOWS.some((item) => item.key === initialWorkflow) ? initialWorkflow : 'text_to_image'
  ));
  const workflow = IMAGE_WORKFLOWS.find((item) => item.key === workflowKey) ?? IMAGE_WORKFLOWS[0];

  const [prompt, setPrompt] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('');
  const [maskPrompt, setMaskPrompt] = useState('');
  const [brushSize, setBrushSize] = useState(28);
  const [maskCoverage, setMaskCoverage] = useState(0);
  const [candidates, setCandidates] = useState(Math.min(4, Math.max(1, workflow.defaultCandidates)));
  const [size, setSize] = useState('');
  const [aspect, setAspect] = useState('');
  const [refItems, setRefItems] = useState<RefItem[]>([]);
  const [picker, setPicker] = useState<'none' | 'library' | 'media'>('none');
  const [mediaObjects, setMediaObjects] = useState<MediaObjectItem[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [routes, setRoutes] = useState<ImageRoute[]>([]);
  const [capsLoading, setCapsLoading] = useState(true);
  const [capsError, setCapsError] = useState<string | null>(null);
  const [routeId, setRouteId] = useState('');
  const [shots, setShots] = useState<Shot[]>([]);
  const [selectedShotId, setSelectedShotId] = useState(initialShotId ?? '');
  const [generations, setGenerations] = useState<ImageGeneration[]>([]);
  const [gensLoading, setGensLoading] = useState(true);
  const [gensError, setGensError] = useState<string | null>(null);
  const [generationShotMap, setGenerationShotMap] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [library, setLibrary] = useState<ReferenceLibraryImage[]>([]);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetTarget, setAssetTarget] = useState<AssetTarget | null>(null);
  const [assetMode, setAssetMode] = useState<'existing' | 'new'>('new');
  const [assetExistingId, setAssetExistingId] = useState('');
  const [assetName, setAssetName] = useState('');
  const [assetBusy, setAssetBusy] = useState(false);
  const [videoTarget, setVideoTarget] = useState<VideoTarget | null>(null);
  const [videoRoutes, setVideoRoutes] = useState<VideoModelRouteOption[]>([]);
  const [videoRoutesLoading, setVideoRoutesLoading] = useState(false);
  const [videoRouteId, setVideoRouteId] = useState('');
  const [videoMotionPrompt, setVideoMotionPrompt] = useState('');
  const [videoDuration, setVideoDuration] = useState(5);
  const [videoRatio, setVideoRatio] = useState('16:9');
  const [videoBusy, setVideoBusy] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskDrawingRef = useRef(false);
  const maskStrokesRef = useRef<Array<{ brush: number; points: Array<{ x: number; y: number }> }>>([]);

  const isDossierMode = workflow.key === 'character_dossier';
  const matchingRoutes = useMemo(
    () => routes.filter((route) => route.operation === workflow.operation && route.parameters.usable),
    [routes, workflow.operation],
  );
  const unavailableRoutes = useMemo(
    () => routes.filter((route) => route.operation === workflow.operation && !route.parameters.usable),
    [routes, workflow.operation],
  );
  const selectedRoute = useMemo(
    () => matchingRoutes.find((route) => route.routeId === routeId) ?? matchingRoutes[0],
    [matchingRoutes, routeId],
  );
  const supportsNegativePrompt = selectedRoute?.parameters.supported.includes('negativePrompt') ?? false;
  const supportsVariants = selectedRoute?.parameters.supported.includes('variants') ?? false;
  const sizes = selectedRoute?.parameters.sizes ?? [];
  const aspects = selectedRoute?.parameters.aspects ?? [];
  const variantsEnough = supportsVariants && selectedRoute !== undefined && selectedRoute.parameters.maxVariants >= candidates;
  const effectiveCandidates = candidates > 1 && !variantsEnough ? 1 : candidates;
  const candidatesDegraded = candidates > 1 && effectiveCandidates === 1;
  const baseRef = refItems[0];

  function clearMask(): void {
    maskStrokesRef.current = [];
    maskDrawingRef.current = false;
    const canvas = maskCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    setMaskCoverage(0);
  }

  function computeMaskCoverage(): void {
    const canvas = maskCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const total = canvas.width * canvas.height;
    let marked = 0;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 0) marked += 1;
    }
    setMaskCoverage(Math.round((marked / Math.max(1, total)) * 100));
  }

  function handleMaskDown(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const ctx = event.currentTarget.getContext('2d');
    if (!ctx) return;
    event.preventDefault();
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    maskDrawingRef.current = true;
    const pt = maskPointFromEvent(event);
    maskStrokesRef.current.push({ brush: brushSize, points: [pt] });
    paintMaskSegment(ctx, pt.x, pt.y, pt.x, pt.y, brushSize);
  }

  function handleMaskMove(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (!maskDrawingRef.current) return;
    const ctx = event.currentTarget.getContext('2d');
    if (!ctx) return;
    const stroke = maskStrokesRef.current[maskStrokesRef.current.length - 1];
    if (!stroke) return;
    const prev = stroke.points[stroke.points.length - 1];
    if (!prev) return;
    const pt = maskPointFromEvent(event);
    stroke.points.push(pt);
    paintMaskSegment(ctx, prev.x, prev.y, pt.x, pt.y, stroke.brush);
  }

  function handleMaskUp(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (!maskDrawingRef.current) return;
    maskDrawingRef.current = false;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    } catch { /* ignore */ }
    computeMaskCoverage();
  }

  async function reloadAssetsList(): Promise<void> {
    try {
      const res = await studio17Api.listAssets(projectId);
      setAssets(res.assets);
    } catch { /* best-effort */ }
  }

  async function refreshLibrary(): Promise<void> {
    try {
      const res = await studio17Api.listImageRefs(projectId);
      setLibrary(res.library);
    } catch {
      // Best-effort refresh; existing library remains visible.
    }
  }

  async function reloadGenerations(): Promise<void> {
    setGensLoading(true);
    setGensError(null);
    try {
      const res = await studio17Api.imageGenerations(projectId);
      setGenerations(sortGenerations(res.generations));
    } catch (caught) {
      setGensError(errText(caught));
    } finally {
      setGensLoading(false);
    }
  }

  function generationShotId(gen: ImageGeneration): string | null {
    const raw = gen as ImageGeneration & { shotId?: unknown; shot_id?: unknown };
    if (typeof raw.shotId === 'string' && raw.shotId) return raw.shotId;
    if (typeof raw.shot_id === 'string' && raw.shot_id) return raw.shot_id;
    return generationShotMap[gen.id] ?? null;
  }

  function shotLabelById(shotId: string | null): string {
    if (!shotId) return '未关联镜头';
    const shot = shots.find((item) => item.id === shotId);
    return shot ? '#' + shot.shotNo + ' ' + shot.title : shotId;
  }

  function chooseWorkflow(nextKey: ImageWorkflowKey): void {
    setWorkflowKey(nextKey);
    setRouteId('');
    setPicker('none');
    setError(null);
  }

  function addReference(item: RefItem): void {
    if (workflow.minReferences === 0) {
      setError('当前工作流不使用参考图，请切换到图生图/多参考图等工作流');
      return;
    }
    if (refItems.some((entry) => entry.mediaObjectId === item.mediaObjectId)) {
      setNotice('该图片已在当前参考图列表中');
      return;
    }
    if (refItems.length >= workflow.maxReferences) {
      setError('当前工作流最多添加 ' + workflow.maxReferences + ' 张参考图');
      return;
    }
    setRefItems((prev) => (
      prev.some((entry) => entry.mediaObjectId === item.mediaObjectId) || prev.length >= workflow.maxReferences
        ? prev
        : [...prev, item]
    ));
    setError(null);
  }

  function removeReference(mediaObjectId: string): void {
    setRefItems((prev) => prev.filter((entry) => entry.mediaObjectId !== mediaObjectId));
  }

  function makeBaseRef(mediaObjectId: string): void {
    setRefItems((prev) => {
      const index = prev.findIndex((entry) => entry.mediaObjectId === mediaObjectId);
      if (index <= 0) return prev;
      const picked = prev[index];
      if (!picked) return prev;
      return [picked, ...prev.slice(0, index), ...prev.slice(index + 1)];
    });
  }

  async function handleFiles(fileList: FileList | File[]): Promise<void> {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    if (isDossierMode) return;
    if (workflow.minReferences === 0) {
      setError('当前工作流不使用参考图，请切换到图生图/多参考图等工作流');
      return;
    }
    const room = Math.max(0, workflow.maxReferences - refItems.length);
    if (room === 0) {
      setError('当前工作流最多添加 ' + workflow.maxReferences + ' 张参考图');
      return;
    }
    const selected = files.slice(0, room);
    const errors: string[] = [];
    if (files.length > selected.length) errors.push('参考图最多 ' + workflow.maxReferences + ' 张，本次仅处理前 ' + selected.length + ' 个文件');
    setUploading(true);
    setError(null);
    const uploaded: RefItem[] = [];
    for (const file of selected) {
      if (!file.type.startsWith('image/')) {
        errors.push('仅支持图片文件：' + file.name);
        continue;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        errors.push('单张图片不能超过 4MB：' + file.name);
        continue;
      }
      try {
        const contentBase64 = await fileToBase64(file);
        const savedFile = await api.uploadFile(projectId, {
          name: file.name || 'reference.png',
          contentType: file.type || 'image/png',
          contentBase64,
          mediaKind: 'original',
        });
        const media = await request<{ id: string }>('/v1/projects/' + projectId + '/media-objects', {
          method: 'POST',
          body: { fileId: savedFile.id, kind: 'image', mediaKind: 'original' },
        });
        uploaded.push({ mediaObjectId: media.id, fileId: savedFile.id, label: file.name || '参考图' });
      } catch (caught) {
        errors.push((file.name || '图片') + '：' + errText(caught));
      }
    }
    if (uploaded.length > 0) {
      setRefItems((prev) => {
        const next = [...prev];
        for (const item of uploaded) {
          if (next.some((entry) => entry.mediaObjectId === item.mediaObjectId)) continue;
          if (next.length >= workflow.maxReferences) continue;
          next.push(item);
        }
        return next;
      });
    }
    setUploading(false);
    if (errors.length > 0) setError(errors.join('；'));
    else if (uploaded.length > 0) setNotice('已上传并添加 ' + uploaded.length + ' 张参考图');
  }

  function handleFileInput(event: ChangeEvent<HTMLInputElement>): void {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (files.length > 0) void handleFiles(files);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    const files = event.dataTransfer.files;
    if (files && files.length > 0) void handleFiles(files);
  }

  async function toggleMediaPicker(): Promise<void> {
    if (picker === 'media') {
      setPicker('none');
      return;
    }
    setPicker('media');
    setMediaLoading(true);
    try {
      const res = await api.mediaObjects(projectId);
      setMediaObjects(res.mediaObjects.filter((item) => item.kind === 'image'));
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setMediaLoading(false);
    }
  }

  async function handleGenerate(): Promise<void> {
    if (isDossierMode) return;
    setNotice(null);
    setError(null);
    if (!selectedRoute) {
      setError('请先选择可用的图像模型路由；若列表为空，请先在模型配置启用并验证图像模型');
      return;
    }
    const rawPrompt = prompt.trim();
    if (!rawPrompt) {
      setError('请填写提示词');
      return;
    }
    const refs = workflow.minReferences > 0 ? refItems.map((item) => item.mediaObjectId) : [];
    if (workflow.minReferences > 0) {
      if (refs.length < workflow.minReferences) {
        setError('「' + workflow.label + '」至少需要 ' + workflow.minReferences + ' 张参考图，当前还缺 ' + (workflow.minReferences - refs.length) + ' 张');
        return;
      }
      if (refs.length > workflow.maxReferences) {
        setError('「' + workflow.label + '」最多支持 ' + workflow.maxReferences + ' 张参考图，当前 ' + refs.length + ' 张');
        return;
      }
      if (!selectedRoute.parameters.supported.includes('references')) {
        setError('所选模型未验证参考图（references）参数，请更换模型路由');
        return;
      }
      if (refs.length > selectedRoute.parameters.maxReferences) {
        setError('所选模型最多支持 ' + selectedRoute.parameters.maxReferences + ' 张参考图，当前 ' + refs.length + ' 张');
        return;
      }
    }
    let fullPrompt = (workflow.promptPrefix ?? '') + rawPrompt;
    if (workflow.needsMask) {
      const detail = maskPrompt.trim();
      if (maskCoverage === 0 && !detail) {
        setError('请先在底图上涂抹要重绘的区域，或填写局部重绘区域描述');
        return;
      }
      const range = maskCoverage > 0 ? '涂抹蒙版覆盖约 ' + maskCoverage + '% 画面区域' : '未涂抹蒙版';
      fullPrompt += '（局部重绘范围：' + range + '，具体：' + (detail || '仅重绘涂抹区域，其余保持不变') + '）';
    }
    const params: { size?: string; aspect?: string } = {};
    if (selectedRoute.parameters.supported.includes('size') && size && sizes.includes(size)) params.size = size;
    if (selectedRoute.parameters.supported.includes('aspect') && aspect && aspects.includes(aspect)) params.aspect = aspect;
    if (workflow.operation !== 'image.generate' && workflow.operation !== 'image.reference') return;
    const input: CreateImageGenerationRequest = {
      operation: workflow.operation,
      prompt: fullPrompt,
      ...(supportsNegativePrompt && negativePrompt.trim() ? { negativePrompt: negativePrompt.trim() } : {}),
      ...(workflow.operation === 'image.reference' ? { references: refs } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
      ...(effectiveCandidates > 1 ? { candidates: effectiveCandidates } : {}),
      ...(selectedShotId ? { shotId: selectedShotId } : {}),
      route: {
        channelId: selectedRoute.channelId,
        modelId: selectedRoute.modelId,
        modelVersion: selectedRoute.modelVersion,
        region: selectedRoute.region,
      },
    };
    setSubmitting(true);
    try {
      const created = await studio17Api.createImageGeneration(projectId, input);
      setGenerations((prev) => sortGenerations([created, ...prev.filter((item) => item.id !== created.id)]));
      if (selectedShotId) setGenerationShotMap((prev) => ({ ...prev, [created.id]: selectedShotId }));
      setNotice('已提交「' + workflow.label + '」生成任务（' + selectedRoute.channelName + ' · ' + selectedRoute.modelId + '），共 ' + effectiveCandidates + ' 张，请等待结果返回。');
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setSubmitting(false);
    }
  }

  function openAssetForm(gen: ImageGeneration, cand: ImageCandidate, kind: AssetKindChoice): void {
    if (!cand.mediaObjectId) return;
    const key = gen.id + ':' + cand.id;
    if (assetTarget?.candidateKey === key && assetTarget.kind === kind) {
      setAssetTarget(null);
      return;
    }
    const existing = assets.filter((item) => item.kind === kind);
    setAssetTarget({ candidateKey: key, mediaObjectId: cand.mediaObjectId, kind });
    setAssetMode(existing.length > 0 ? 'existing' : 'new');
    setAssetExistingId(existing[0]?.id ?? '');
    setAssetName('');
    setError(null);
  }

  async function confirmSaveAsset(): Promise<void> {
    if (!assetTarget) return;
    const kind = assetTarget.kind;
    const kindLabel = ASSET_KIND_LABEL[kind];
    if (assetMode === 'new' && !assetName.trim()) {
      setError('请输入新' + kindLabel + '资产名称');
      return;
    }
    if (assetMode === 'existing' && !assetExistingId) {
      setError('请选择要追加的已有' + kindLabel + '资产');
      return;
    }
    setAssetBusy(true);
    setError(null);
    try {
      let assetId = assetExistingId;
      if (assetMode === 'new') {
        const created = await studio17Api.createAsset(projectId, { kind, name: assetName.trim() });
        assetId = created.id;
      }
      await studio17Api.createAssetRevision(projectId, assetId, {
        label: '生图 V' + Date.now(),
        media: [{ mediaObjectId: assetTarget.mediaObjectId, role: 'original', sortOrder: 0 }],
      });
      setNotice('已保存到' + kindLabel + '资产');
      setAssetTarget(null);
      setAssetName('');
      try {
        const refreshed = await studio17Api.listAssets(projectId);
        setAssets(refreshed.assets);
      } catch { /* asset saved; refresh is best-effort */ }
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setAssetBusy(false);
    }
  }

  async function handleImageRefAction(slot: 'first_frame' | 'last_frame' | 'library', gen: ImageGeneration, cand: ImageCandidate): Promise<void> {
    if (cand.status !== 'ready' || !cand.mediaObjectId) {
      setError('候选图尚未生成完成，无法转存');
      return;
    }
    const mediaObjectId = cand.mediaObjectId;
    const fileId = cand.fileId;
    setBusyAction('ref:' + cand.id + ':' + slot);
    setError(null);
    try {
      if (slot === 'first_frame') {
        const shotId = generationShotId(gen) ?? (selectedShotId || null);
        if (!shotId) {
          setError('请先在下方的「关联镜头」中选择镜头，再设为分镜首帧');
          return;
        }
        const saved = await studio17Api.saveImageRef(projectId, {
          shotId, slot: 'first_frame', mediaObjectId, fileId, label: '分镜首帧 · ' + promptSnippet(gen.prompt, 24),
        });
        const adoptedFlag = (saved as unknown as { adopted?: boolean }).adopted;
        setNotice(adoptedFlag === false
          ? '已保存为镜头首帧参考图（' + shotLabelById(shotId) + '）；该图非本镜头候选生成，未改动镜头已采纳候选'
          : '已设为镜头首帧并更新当前采纳（' + shotLabelById(shotId) + '）');
      } else if (slot === 'last_frame') {
        const shotId = generationShotId(gen) ?? (selectedShotId || null);
        await studio17Api.saveImageRef(projectId, {
          shotId, slot: 'last_frame', mediaObjectId, fileId, label: '视频尾帧用途 · ' + promptSnippet(gen.prompt, 24),
        });
        setNotice(shotId ? '已设为镜头视频尾帧（' + shotLabelById(shotId) + '）' : '已保存为视频尾帧参考（未关联镜头）');
      } else {
        await studio17Api.saveImageRef(projectId, {
          slot: 'library', mediaObjectId, fileId,
          label: '参考图库 · ' + promptSnippet(gen.prompt, 28),
          tags: [workflow.label],
        });
        await refreshLibrary();
        setNotice('已加入参考图库，可在底部参考图库或参考图选择中使用');
      }
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusyAction(null);
    }
  }

  async function openVideoForm(gen: ImageGeneration, cand: ImageCandidate): Promise<void> {
    if (!cand.mediaObjectId) return;
    const key = gen.id + ':' + cand.id;
    if (videoTarget?.candidateKey === key) {
      setVideoTarget(null);
      setVideoError(null);
      return;
    }
    setVideoTarget({
      candidateKey: key,
      mediaObjectId: cand.mediaObjectId,
      shotId: generationShotId(gen) ?? (selectedShotId || null),
    });
    setVideoMotionPrompt('');
    setVideoDuration(5);
    setVideoRatio('16:9');
    setVideoError(null);
    setVideoRouteId((prev) => (videoRoutes.some((route) => route.routeId === prev) ? prev : (videoRoutes[0]?.routeId ?? '')));
    if (videoRoutes.length === 0) {
      setVideoRoutesLoading(true);
      try {
        const res = await api.videoCapabilities(projectId);
        setVideoRoutes(res.routes);
        setVideoRouteId(res.routes[0]?.routeId ?? '');
      } catch (caught) {
        setVideoError(errText(caught));
      } finally {
        setVideoRoutesLoading(false);
      }
    }
  }

  async function submitVideo(): Promise<void> {
    if (!videoTarget) return;
    const route = videoRoutes.find((item) => item.routeId === videoRouteId) ?? videoRoutes[0];
    if (!route) {
      setVideoError('暂无可用视频模型，请先在模型配置启用视频模型');
      return;
    }
    if (!videoMotionPrompt.trim()) {
      setVideoError('请填写运动提示词');
      return;
    }
    if (!Number.isInteger(videoDuration) || videoDuration < 1 || videoDuration > 15) {
      setVideoError('视频时长必须是 1–15 秒的整数');
      return;
    }
    if (!videoTarget.mediaObjectId) {
      setVideoError('候选图缺少 mediaObjectId，无法作为首帧');
      return;
    }
    setVideoBusy(true);
    setVideoError(null);
    try {
      const body: Record<string, unknown> = {
        prompt: videoMotionPrompt.trim(),
        modelId: route.modelId,
        channelId: route.channelId,
        durationSeconds: videoDuration,
        ratio: videoRatio,
        firstFrameMediaId: videoTarget.mediaObjectId,
        ...(videoTarget.shotId ? { shotId: videoTarget.shotId } : {}),
      };
      const res = await request<Record<string, unknown>>('/v1/projects/' + projectId + '/video-generations', { method: 'POST', body });
      const job = typeof res.job === 'object' && res.job !== null ? (res.job as Record<string, unknown>) : null;
      let jobId = '';
      if (typeof res.jobId === 'string') jobId = res.jobId;
      else if (typeof res.job_id === 'string') jobId = res.job_id;
      else if (job && typeof job.id === 'string') jobId = job.id;
      setNotice(jobId
        ? '图生视频任务已提交（Job ID：' + jobId + '），首帧使用当前候选图'
        : '图生视频任务已提交，首帧使用当前候选图');
      setVideoTarget(null);
      setVideoMotionPrompt('');
    } catch (caught) {
      setVideoError(errText(caught));
    } finally {
      setVideoBusy(false);
    }
  }

  function genStatusTone(status: ImageGeneration['status']): string {
    if (status === 'succeeded') return 'ok';
    if (status === 'failed') return 'err';
    if (status === 'partial') return 'warn';
    return 'neutral';
  }

  useEffect(() => {
    if (initialWorkflow && IMAGE_WORKFLOWS.some((item) => item.key === initialWorkflow)) setWorkflowKey(initialWorkflow);
  }, [initialWorkflow]);

  useEffect(() => {
    if (initialShotId !== undefined) setSelectedShotId(initialShotId ?? '');
  }, [initialShotId]);

  useEffect(() => {
    setCandidates(Math.min(4, Math.max(1, workflow.defaultCandidates)));
  }, [workflow.defaultCandidates]);

  useEffect(() => {
    const nextSizes = selectedRoute?.parameters.sizes ?? [];
    setSize((prev) => (prev && nextSizes.includes(prev) ? prev : ''));
    const nextAspects = selectedRoute?.parameters.aspects ?? [];
    setAspect((prev) => (prev && nextAspects.includes(prev) ? prev : ''));
  }, [selectedRoute]);

  useEffect(() => {
    maskStrokesRef.current = [];
    maskDrawingRef.current = false;
    const canvas = maskCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    setMaskCoverage(0);
  }, [workflowKey, baseRef?.mediaObjectId]);

  useEffect(() => {
    let alive = true;
    if (isDossierMode) { setCapsLoading(false); return undefined; }
    setCapsLoading(true);
    setCapsError(null);
    studio17Api.imageCapabilities(projectId)
      .then((res) => { if (alive) setRoutes(res.routes); })
      .catch((caught) => { if (alive) setCapsError(errText(caught)); })
      .finally(() => { if (alive) setCapsLoading(false); });
    return () => { alive = false; };
  }, [projectId, isDossierMode]);

  useEffect(() => {
    let alive = true;
    setGensLoading(true);
    setGensError(null);
    studio17Api.imageGenerations(projectId)
      .then((res) => { if (alive) setGenerations(sortGenerations(res.generations)); })
      .catch((caught) => { if (alive) setGensError(errText(caught)); })
      .finally(() => { if (alive) setGensLoading(false); });
    return () => { alive = false; };
  }, [projectId]);

  useEffect(() => {
    let alive = true;
    api.shots(projectId)
      .then((res) => { if (alive) setShots(res.shots); })
      .catch(() => { /* optional shot linkage */ });
    studio17Api.listAssets(projectId)
      .then((res) => { if (alive) setAssets(res.assets); })
      .catch(() => { /* optional asset save targets */ });
    studio17Api.listImageRefs(projectId)
      .then((res) => { if (alive) setLibrary(res.library); })
      .catch(() => { /* library panel shows empty on failure */ });
    return () => { alive = false; };
  }, [projectId]);

  const activeKey = generations
    .filter((gen) => gen.status === 'pending' || gen.status === 'running')
    .map((gen) => gen.id)
    .join(',');

  useEffect(() => {
    if (!activeKey) return undefined;
    const ids = activeKey.split(',');
    let cancelled = false;
    const timer = window.setInterval(() => {
      void Promise.all(ids.map(async (id) => {
        try {
          const updated = await studio17Api.getImageGeneration(projectId, id);
          if (!cancelled) {
            setGenerations((prev) => prev.map((gen) => (gen.id === updated.id ? updated : gen)));
          }
        } catch {
          // Transient poll failure: keep the last known generation state.
        }
      }));
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectId, activeKey]);

  return (
    <div className="imgw-root" data-testid="image-studio-panel">
      <header className="imgw-head">
        <div className="imgw-head-text">
          <h2>{isDossierMode ? '人物设定档案 · 本地排版工作区' : '图片生成工作区'}</h2>
          <p>{isDossierMode ? '用项目已有或上传的子图按设定集结构本地合成 2560×1440 高清档案 PNG，可一键绑定角色资产版本，全程不调用图像模型。' : '选择工作流与已验证路由生成图片；候选图可直接转存为角色/场景/道具资产、分镜首尾帧、参考图库，或继续图生视频，无需下载后重新上传。'}</p>
        </div>
        <div className="imgw-head-badges">
          <span className={'imgw-chip ' + (isDossierMode ? 'imgw-chip-ok' : 'imgw-chip-warn')} data-testid="imgw-billing-badge">{isDossierMode ? '纯本地排版 · 零模型额度' : '真实模型任务 · 按路由计费'}</span>
          <span className="imgw-chip">{isDossierMode ? '点击排版才合成' : '不点击不提交'}</span>
        </div>
      </header>

      <section className="imgw-workflows" aria-label="图片工作流">
        {IMAGE_WORKFLOWS.map((item) => (
          <button
            key={item.key}
            type="button"
            className={'imgw-wf' + (item.key === workflowKey ? ' is-active' : '')}
            aria-pressed={item.key === workflowKey}
            data-testid={'imgw-workflow-' + item.key}
            onClick={() => chooseWorkflow(item.key)}
          >
            <b>{item.label}</b>
            <small>{item.hint}</small>
          </button>
        ))}
      </section>

      {isDossierMode ? (
        <CharacterDossierPanel
          projectId={projectId}
          assets={assets}
          onAssetsChanged={reloadAssetsList}
          {...(onOpenAssistant ? { onOpenAssistant } : {})}
        />
      ) : null}

      <div className="imgw-layout" style={isDossierMode ? { display: 'none' } : undefined} hidden={isDossierMode} aria-hidden={isDossierMode}>
        <section className="imgw-panel imgw-params" aria-label="生成参数">
          <header className="imgw-panel-head">
            <div>
              <h3>生成参数 · {workflow.label}</h3>
              <p className="imgw-hint">{workflow.hint}</p>
            </div>
            <span className={'imgw-chip ' + (workflow.minReferences > 0 ? 'imgw-chip-neutral' : '')}>
              {workflow.minReferences > 0 ? '需要 ' + workflow.minReferences + '–' + workflow.maxReferences + ' 张参考图' : '无需参考图'}
            </span>
          </header>

          <div className="imgw-billinghint" role="note">
            提示：点击「生成预览」会提交真实模型任务，正式环境按所选路由计费；本面板不会在未点击生成前自动发起任何生成。
          </div>

          <label className="imgw-field">
            <span className="imgw-field-head">
              <span>提示词（必填）</span>
              <button
                type="button"
                className="imgw-linkbtn"
                disabled={!prompt.trim() || !onOpenAssistant}
                onClick={() => onOpenAssistant?.(
                  '请帮我优化这张图片的生成提示词（' + workflow.label + '）：' + prompt.trim()
                  + (negativePrompt.trim() ? '；需要避免：' + negativePrompt.trim() : ''),
                )}
              >交给助手优化提示词</button>
            </span>
            <textarea
              rows={5}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="描述主体、场景、构图、光线、风格与画面细节…"
            />
          </label>

          {selectedRoute ? (
            supportsNegativePrompt ? (
              <label className="imgw-field">
                <span>负面提示词（可选）</span>
                <textarea
                  rows={2}
                  value={negativePrompt}
                  onChange={(event) => setNegativePrompt(event.target.value)}
                  placeholder="描述不想出现的元素，例如：多余手指、文字水印、画面模糊…"
                />
              </label>
            ) : (
              <p className="imgw-hint imgw-neg-hint">当前模型未验证负面提示词参数，本次不会提交负面提示词。</p>
            )
          ) : null}

          <div className="imgw-subblock">
            <div className="imgw-subhead">
              <b>模型路由</b>
              {capsLoading ? <span className="imgw-hint">正在读取已验证路由…</span> : null}
            </div>
            {capsError ? <p className="imgw-inline-error" role="alert">{capsError}</p> : null}
            {!capsLoading && !capsError && matchingRoutes.length === 0 ? (
              <div className="imgw-guide">
                <b>请先在模型配置启用并验证图像模型</b>
                <p>当前工作流需要 <code>{workflow.operation}</code> 类型的可用路由；在顶栏「模型配置」添加并验证图像模型后会自动出现在这里。</p>
                {unavailableRoutes.length > 0 ? (
                  <ul className="imgw-route-reasons">
                    {unavailableRoutes.map((route) => (
                      <li key={route.routeId}>
                        {route.channelName} · {route.modelId}：{route.parameters.reason || '尚未通过验证'}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {matchingRoutes.length > 0 ? (
              <>
                <label className="imgw-field">
                  <span>模型选择（仅列出可用路由）</span>
                  <select value={selectedRoute?.routeId ?? ''} onChange={(event) => setRouteId(event.target.value)}>
                    {matchingRoutes.map((route) => (
                      <option key={route.routeId} value={route.routeId}>
                        {route.channelName} · {route.modelId} {route.modelVersion} · {route.region}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedRoute ? (
                  <>
                    <div className="imgw-route-meta">
                      <span className="imgw-chip">{selectedRoute.channelName}</span>
                      <span className="imgw-chip">{selectedRoute.modelId}</span>
                      <span className="imgw-chip">{selectedRoute.modelVersion}</span>
                      <span className="imgw-chip">{selectedRoute.region}</span>
                      <span className="imgw-chip imgw-chip-neutral">
                        画幅支持：{sizes.length > 0 ? sizes.join(' / ') : '模型默认'}
                      </span>
                    </div>
                    <div className="imgw-grid2">
                      {sizes.length > 0 ? (
                        <label className="imgw-field">
                          <span>尺寸 / 分辨率</span>
                          <select value={size} onChange={(event) => setSize(event.target.value)}>
                            <option value="">模型默认</option>
                            {sizes.map((item) => <option key={item} value={item}>{item}</option>)}
                          </select>
                        </label>
                      ) : null}
                      {aspects.length > 0 ? (
                        <label className="imgw-field">
                          <span>画幅比例</span>
                          <select value={aspect} onChange={(event) => setAspect(event.target.value)}>
                            <option value="">模型默认</option>
                            {aspects.map((item) => <option key={item} value={item}>{item}</option>)}
                          </select>
                        </label>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </>
            ) : null}
          </div>

          {workflow.minReferences > 0 ? (
            <div className="imgw-subblock">
              <div className="imgw-subhead">
                <b>参考图（{workflow.minReferences}–{workflow.maxReferences} 张）</b>
                <span className="imgw-chip imgw-chip-neutral">已选 {refItems.length} / {workflow.maxReferences}</span>
              </div>
              {selectedRoute && !selectedRoute.parameters.supported.includes('references') ? (
                <p className="imgw-inline-error">所选模型路由未验证参考图参数，请更换模型。</p>
              ) : null}
              {selectedRoute && selectedRoute.parameters.supported.includes('references') ? (
                <p className="imgw-hint">所选模型最多支持 {selectedRoute.parameters.maxReferences} 张参考图；首张参考图作为底图与蒙版底图。</p>
              ) : null}
              <div className="imgw-refdrop" onDragOver={(event) => event.preventDefault()} onDrop={handleDrop}>
                <div className="imgw-refdrop-text">
                  <b>拖拽图片到此处上传（单张 ≤ 4MB）</b>
                  <span>也可以从参考图库或项目媒体库直接选择，无需下载再上传。</span>
                </div>
                <div className="imgw-refdrop-actions">
                  <label className={'imgw-btn imgw-upload-label' + (uploading ? ' is-disabled' : '')}>
                    {uploading ? '正在上传…' : '选择图片上传'}
                    <input type="file" accept="image/*" multiple disabled={uploading} onChange={handleFileInput} className="imgw-fileinput" />
                  </label>
                  <button
                    type="button"
                    className="imgw-btn"
                    disabled={uploading}
                    aria-expanded={picker === 'library'}
                    onClick={() => {
                      const next = picker === 'library' ? 'none' : 'library';
                      setPicker(next);
                      if (next === 'library') void refreshLibrary();
                    }}
                  >从参考图库选择</button>
                  <button
                    type="button"
                    className="imgw-btn"
                    disabled={uploading}
                    aria-expanded={picker === 'media'}
                    onClick={() => void toggleMediaPicker()}
                  >从项目媒体库选择</button>
                </div>
              </div>

              {picker === 'library' ? (
                <div className="imgw-picker">
                  <div className="imgw-picker-head"><b>参考图库</b><span className="imgw-hint">点击添加到当前参考图列表</span></div>
                  {library.length === 0 ? <p className="imgw-hint">参考图库为空。可在生成结果中将候选图「加入参考图库」。</p> : (
                    <div className="imgw-pickgrid">
                      {library.map((item) => {
                        const already = refItems.some((entry) => entry.mediaObjectId === item.mediaObjectId);
                        const itemLabel = item.label || '参考图库图片';
                        return (
                          <div className="imgw-pickcard" key={item.id}>
                            <div className="imgw-pickthumb"><MediaThumb projectId={projectId} fileId={item.fileId} alt={itemLabel} /></div>
                            <b>{itemLabel}</b>
                            <small>{item.tags.length > 0 ? item.tags.join(' · ') : '无标签'}</small>
                            <button
                              type="button"
                              className="imgw-mini"
                              disabled={already || uploading}
                              onClick={() => addReference({ mediaObjectId: item.mediaObjectId, fileId: item.fileId, label: itemLabel })}
                            >{already ? '已在参考图' : '添加参考图'}</button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}

              {picker === 'media' ? (
                <div className="imgw-picker">
                  <div className="imgw-picker-head"><b>项目媒体库（图片）</b><span className="imgw-hint">来自当前项目已有图片媒体</span></div>
                  {mediaLoading ? <p className="imgw-hint">正在读取项目媒体库…</p> : mediaObjects.length === 0 ? <p className="imgw-hint">项目媒体库暂无图片。</p> : (
                    <div className="imgw-pickgrid">
                      {mediaObjects.map((item) => {
                        const already = refItems.some((entry) => entry.mediaObjectId === item.id);
                        const itemLabel = item.name || ('项目媒体 #' + item.id.slice(0, 6));
                        return (
                          <div className="imgw-pickcard" key={item.id}>
                            <div className="imgw-pickthumb"><MediaThumb projectId={projectId} fileId={item.fileId} alt={itemLabel} /></div>
                            <b>{itemLabel}</b>
                            <small>{item.width && item.height ? item.width + '×' + item.height : item.contentType}</small>
                            <button
                              type="button"
                              className="imgw-mini"
                              disabled={already || uploading}
                              onClick={() => addReference({ mediaObjectId: item.id, fileId: item.fileId, label: itemLabel })}
                            >{already ? '已在参考图' : '添加参考图'}</button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}

              {refItems.length > 0 ? (
                <div className="imgw-reflist" role="list" aria-label="当前参考图">
                  {refItems.map((ref, index) => (
                    <div className="imgw-refitem" role="listitem" key={ref.mediaObjectId}>
                      <div className="imgw-refthumb"><MediaThumb projectId={projectId} fileId={ref.fileId} alt={ref.label} /></div>
                      <div className="imgw-refmeta">
                        <b>{index === 0 ? '底图 / 参考 1 · ' : '参考 ' + (index + 1) + ' · '}{ref.label}</b>
                        <small>{index === 0 && workflow.needsMask ? '局部重绘蒙版底图' : 'mediaObjectId: ' + ref.mediaObjectId}</small>
                      </div>
                      <div className="imgw-refacts">
                        {index > 0 ? <button type="button" className="imgw-mini" onClick={() => makeBaseRef(ref.mediaObjectId)}>设为底图</button> : null}
                        <button type="button" className="imgw-mini imgw-mini-danger" onClick={() => removeReference(ref.mediaObjectId)}>移除</button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {workflow.needsMask ? (
                <div className="imgw-maskbox">
                  <div className="imgw-subhead">
                    <b>局部重绘蒙版</b>
                    <span className="imgw-chip imgw-chip-warn">蒙版覆盖率 {maskCoverage}%</span>
                  </div>
                  {baseRef ? (
                    <>
                      <div className="imgw-mask-controls">
                        <label className="imgw-slider">
                          笔刷大小
                          <input
                            type="range"
                            min={6}
                            max={80}
                            step={2}
                            value={brushSize}
                            onChange={(event) => setBrushSize(Number.parseInt(event.target.value, 10) || 24)}
                          />
                          <span>{brushSize}px</span>
                        </label>
                        <button type="button" className="imgw-btn" onClick={clearMask}>清除蒙版</button>
                      </div>
                      <div className="imgw-mask-stage">
                        <div className="imgw-mask-bg">
                          <MediaThumb projectId={projectId} fileId={baseRef.fileId} alt="局部重绘底图" />
                        </div>
                        <canvas
                          ref={maskCanvasRef}
                          className="imgw-mask-canvas"
                          width={MASK_CANVAS_W}
                          height={MASK_CANVAS_H}
                          aria-label="局部重绘蒙版涂抹画布"
                          onPointerDown={handleMaskDown}
                          onPointerMove={handleMaskMove}
                          onPointerUp={handleMaskUp}
                          onPointerCancel={handleMaskUp}
                        />
                      </div>
                      <p className="imgw-hint">按住鼠标在底图上涂抹要重绘的区域（红色半透明为蒙版）。提交时把覆盖比例与区域描述写进提示词后缀，不会额外上传蒙版图改变参考语义。</p>
                      <label className="imgw-field">
                        <span>区域描述（可选）</span>
                        <input
                          type="text"
                          value={maskPrompt}
                          onChange={(event) => setMaskPrompt(event.target.value)}
                          placeholder="例如：把右上方天空换成黄昏晚霞，人物与服装保持不变"
                        />
                      </label>
                    </>
                  ) : (
                    <p className="imgw-hint">请先添加 1 张参考图作为局部重绘底图，再在底图上涂抹蒙版并填写区域描述。</p>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="imgw-subblock">
            <div className="imgw-grid2">
              <label className="imgw-field">
                <span>生成张数（1–4）</span>
                <select
                  value={candidates}
                  onChange={(event) => setCandidates(Math.min(4, Math.max(1, Number.parseInt(event.target.value, 10) || 1)))}
                >
                  {[1, 2, 3, 4].map((count) => <option key={count} value={count}>{count} 张</option>)}
                </select>
                <small>工作流默认：{workflow.defaultCandidates} 张</small>
              </label>
              <label className="imgw-field">
                <span>关联镜头（可选）</span>
                <select value={selectedShotId} onChange={(event) => setSelectedShotId(event.target.value)}>
                  <option value="">不关联镜头</option>
                  {shots.map((shot) => (
                    <option key={shot.id} value={shot.id}>#{shot.shotNo} {shot.title}</option>
                  ))}
                </select>
                <small>{selectedShotId ? '生成结果将关联此镜头，便于设为分镜首帧' : '不选择时仍可生成并转存到资产/图库'}</small>
              </label>
            </div>
            {candidatesDegraded ? (
              <p className="imgw-hint imgw-degrade-hint">该模型未验证多候选参数，已按 1 张提交。</p>
            ) : null}
          </div>

          <button
            type="button"
            className="imgw-btn imgw-btn-primary imgw-generate"
            data-testid="imgw-generate"
            disabled={submitting || uploading}
            onClick={() => void handleGenerate()}
          >{submitting ? '正在提交生成任务…' : '生成预览'}</button>
          <p className="imgw-hint">「生成预览」会按当前工作流、参考图、提示词与所选路由提交一次真实生成；提交前请确认依赖项与预算。</p>
        </section>

        <section className="imgw-panel imgw-results" aria-label="生成结果">
          <header className="imgw-panel-head">
            <div>
              <h3>生成历史与结果</h3>
              <p className="imgw-hint">存在排队/生成中的任务时，每 3 秒自动轮询更新；候选就绪后可直接一键转存。</p>
            </div>
            <button type="button" className="imgw-btn" onClick={() => void reloadGenerations()} disabled={gensLoading}>{gensLoading ? '刷新中…' : '刷新列表'}</button>
          </header>
          {gensError ? <div className="imgw-inline-error" role="alert">{gensError}</div> : null}
          {gensLoading && generations.length === 0 ? <p className="imgw-empty">正在读取生成历史…</p> : null}
          {!gensLoading && !gensError && generations.length === 0 ? (
            <div className="imgw-empty">
              <b>还没有图片生成记录</b>
              <p>在左侧选择工作流并填写提示词，点击「生成预览」后提交第一个任务。也可以从「批量生成」开始一次产出多张候选。</p>
            </div>
          ) : null}
          <div className="imgw-genlist">
            {generations.map((gen) => {
              const linkedShotId = generationShotId(gen);
              const sortedCands = [...gen.candidates].sort((a, b) => a.candidateIndex - b.candidateIndex);
              return (
                <article className="imgw-gen" key={gen.id}>
                  <header className="imgw-gen-head">
                    <div className="imgw-gen-title">
                      <span className="imgw-chip">{gen.operation === 'image.generate' ? '文生图' : '图生图/参考'}</span>
                      <b title={gen.prompt}>{promptSnippet(gen.prompt, 90)}</b>
                    </div>
                    <div className="imgw-gen-badges">
                      <span className={'imgw-chip imgw-chip-' + genStatusTone(gen.status)}>{GEN_STATUS_LABEL[gen.status]}</span>
                      <span className="imgw-chip">{gen.route.modelId}{gen.route.modelVersion ? ' ' + gen.route.modelVersion : ''}</span>
                    </div>
                  </header>
                  <div className="imgw-gen-meta">
                    <span>{formatDateTime(gen.createdAt)}</span>
                    <span>候选 {gen.candidateCount} 张</span>
                    {gen.params.size ? <span>尺寸 {gen.params.size}</span> : null}
                    {gen.params.aspect ? <span>画幅 {gen.params.aspect}</span> : null}
                    <span>{gen.referenceIds.length > 0 ? '参考图 ' + gen.referenceIds.length + ' 张' : '无参考图'}</span>
                    {linkedShotId ? <span>关联镜头 {shotLabelById(linkedShotId)}</span> : null}
                  </div>
                  {gen.errorMessage ? <p className="imgw-gen-error">任务错误：{gen.errorMessage}</p> : null}
                  {sortedCands.length === 0 ? (
                    <p className="imgw-hint">{gen.status === 'pending' || gen.status === 'running' ? '任务已提交，等待候选图返回…' : '该任务没有候选图。'}</p>
                  ) : (
                    <div className="imgw-candgrid">
                      {sortedCands.map((cand) => {
                        const candKey = gen.id + ':' + cand.id;
                        const canUse = cand.status === 'ready' && cand.mediaObjectId !== null;
                        const actionsDisabled = !canUse || assetBusy || videoBusy || busyAction !== null;
                        const assetsOfKind = assetTarget ? assets.filter((item) => item.kind === assetTarget.kind) : [];
                        return (
                          <div className={'imgw-cand' + (cand.status === 'failed' ? ' is-failed' : '')} key={cand.id}>
                            <div className="imgw-cand-media">
                              {cand.status === 'ready' && cand.fileId ? (
                                <MediaThumb projectId={projectId} fileId={cand.fileId} alt={'候选图 ' + (cand.candidateIndex + 1)} />
                              ) : (
                                <div className={'imgw-cand-placeholder' + (cand.status === 'failed' ? ' is-failed' : '')}>
                                  {cand.status === 'failed' ? '生成失败' : CAND_STATUS_LABEL[cand.status] + '…'}
                                </div>
                              )}
                            </div>
                            <div className="imgw-cand-body">
                              <div className="imgw-cand-top">
                                <b>候选 {cand.candidateIndex + 1}</b>
                                <span className={'imgw-chip ' + (cand.status === 'ready' ? 'imgw-chip-ok' : cand.status === 'failed' ? 'imgw-chip-err' : 'imgw-chip-neutral')}>
                                  {CAND_STATUS_LABEL[cand.status]}
                                </span>
                              </div>
                              <p className="imgw-cand-prompt" title={gen.prompt}>{promptSnippet(gen.prompt, 54)}</p>
                              <div className="imgw-cand-meta">
                                {cand.width && cand.height ? <span>{cand.width} × {cand.height}</span> : <span>尺寸待定</span>}
                                <span>{gen.route.modelId}</span>
                                {cand.contentType ? <span>{cand.contentType.replace('image/', '').toUpperCase()}</span> : null}
                              </div>
                              {cand.status === 'failed' ? (
                                <p className="imgw-inline-error">失败原因：{cand.errorMessage || cand.errorCode || '生成失败'}</p>
                              ) : null}
                              {cand.status === 'pending' ? <p className="imgw-hint">正在排队或生成中，请稍候…</p> : null}
                              {cand.status === 'ready' ? (
                                <>
                                  <div className="imgw-cand-actions">
                                    {ASSET_KIND_OPTIONS.map((opt) => (
                                      <button
                                        key={opt.kind}
                                        type="button"
                                        className="imgw-mini"
                                        disabled={actionsDisabled}
                                        onClick={() => openAssetForm(gen, cand, opt.kind)}
                                      >{opt.action}</button>
                                    ))}
                                    <button
                                      type="button"
                                      className="imgw-mini"
                                      disabled={actionsDisabled}
                                      onClick={() => void handleImageRefAction('first_frame', gen, cand)}
                                    >设为分镜首帧</button>
                                    <button
                                      type="button"
                                      className="imgw-mini"
                                      disabled={actionsDisabled}
                                      onClick={() => void handleImageRefAction('last_frame', gen, cand)}
                                    >设为视频尾帧</button>
                                    <button
                                      type="button"
                                      className="imgw-mini"
                                      disabled={actionsDisabled}
                                      onClick={() => void handleImageRefAction('library', gen, cand)}
                                    >加入参考图库</button>
                                    <button
                                      type="button"
                                      className="imgw-mini imgw-mini-accent"
                                      disabled={actionsDisabled}
                                      onClick={() => void openVideoForm(gen, cand)}
                                    >继续图生视频</button>
                                  </div>
                                  <div className="imgw-cand-foot">首帧目标：{shotLabelById(linkedShotId ?? (selectedShotId || null))}</div>

                                  {assetTarget?.candidateKey === candKey ? (
                                    <div className="imgw-inlineform">
                                      <div className="imgw-inlineform-head">
                                        <b>存为{ASSET_KIND_LABEL[assetTarget.kind]}资产</b>
                                        <button type="button" className="imgw-iconbtn" aria-label="关闭资产表单" onClick={() => setAssetTarget(null)}>×</button>
                                      </div>
                                      <div className="imgw-radios">
                                        <label>
                                          <input
                                            type="radio"
                                            name={'imgw-asset-mode-' + candKey}
                                            checked={assetMode === 'existing'}
                                            disabled={assetsOfKind.length === 0}
                                            onChange={() => setAssetMode('existing')}
                                          /> 追加到已有{ASSET_KIND_LABEL[assetTarget.kind]}资产
                                        </label>
                                        <label>
                                          <input
                                            type="radio"
                                            name={'imgw-asset-mode-' + candKey}
                                            checked={assetMode === 'new'}
                                            onChange={() => setAssetMode('new')}
                                          /> 新建{ASSET_KIND_LABEL[assetTarget.kind]}资产
                                        </label>
                                      </div>
                                      {assetMode === 'existing' ? (
                                        <select value={assetExistingId} onChange={(event) => setAssetExistingId(event.target.value)}>
                                          {assetsOfKind.map((asset) => (
                                            <option key={asset.id} value={asset.id}>{asset.name}（{asset.revisions.length} 个版本）</option>
                                          ))}
                                        </select>
                                      ) : (
                                        <input
                                          type="text"
                                          value={assetName}
                                          onChange={(event) => setAssetName(event.target.value)}
                                          placeholder={'输入新的' + ASSET_KIND_LABEL[assetTarget.kind] + '资产名称'}
                                        />
                                      )}
                                      <div className="imgw-inlineform-actions">
                                        <button type="button" className="imgw-btn imgw-btn-primary" disabled={assetBusy} onClick={() => void confirmSaveAsset()}>{assetBusy ? '保存中…' : '保存到资产'}</button>
                                        <button type="button" className="imgw-btn" disabled={assetBusy} onClick={() => setAssetTarget(null)}>取消</button>
                                      </div>
                                    </div>
                                  ) : null}

                                  {videoTarget?.candidateKey === candKey ? (
                                    <div className="imgw-inlineform">
                                      <div className="imgw-inlineform-head">
                                        <b>继续图生视频</b>
                                        <button type="button" className="imgw-iconbtn" aria-label="关闭图生视频表单" onClick={() => { setVideoTarget(null); setVideoError(null); }}>×</button>
                                      </div>
                                      {videoRoutesLoading ? <p className="imgw-hint">正在读取可用视频模型…</p> : (
                                        <>
                                          <label className="imgw-field">
                                            <span>视频模型路由</span>
                                            {videoRoutes.length === 0 ? (
                                              <span className="imgw-hint">暂无可用视频模型，请先在模型配置启用视频模型。</span>
                                            ) : (
                                              <select value={videoRouteId} onChange={(event) => setVideoRouteId(event.target.value)}>
                                                {videoRoutes.map((route) => (
                                                  <option key={route.routeId} value={route.routeId}>
                                                    {route.channelName} · {route.modelId}{route.modelVersion ? ' · ' + route.modelVersion : ''}{route.supportsFirstFrame ? '（支持首帧）' : ''}
                                                  </option>
                                                ))}
                                              </select>
                                            )}
                                          </label>
                                          <div className="imgw-inlinegrid">
                                            <label className="imgw-field">
                                              <span>运动提示词</span>
                                              <input
                                                type="text"
                                                value={videoMotionPrompt}
                                                onChange={(event) => setVideoMotionPrompt(event.target.value)}
                                                placeholder="例如：镜头缓慢推进，人物回头，衣摆随风摆动"
                                              />
                                            </label>
                                            <label className="imgw-field imgw-field-narrow">
                                              <span>时长（秒）</span>
                                              <input
                                                type="number"
                                                min={1}
                                                max={15}
                                                step={1}
                                                value={videoDuration}
                                                onChange={(event) => setVideoDuration(Number.parseInt(event.target.value, 10) || 0)}
                                              />
                                            </label>
                                            <label className="imgw-field imgw-field-narrow">
                                              <span>画幅</span>
                                              <select value={videoRatio} onChange={(event) => setVideoRatio(event.target.value)}>
                                                {RATIO_OPTIONS.map((ratio) => <option key={ratio} value={ratio}>{ratio}</option>)}
                                              </select>
                                            </label>
                                          </div>
                                          <p className="imgw-hint">首帧使用当前候选图（mediaObjectId）；提交会创建真实视频生成任务并按所选视频模型计费。</p>
                                          <div className="imgw-inlineform-actions">
                                            <button
                                              type="button"
                                              className="imgw-btn imgw-btn-primary"
                                              disabled={videoBusy || videoRoutes.length === 0}
                                              onClick={() => void submitVideo()}
                                            >{videoBusy ? '提交中…' : '提交图生视频'}</button>
                                            <button type="button" className="imgw-btn" disabled={videoBusy} onClick={() => { setVideoTarget(null); setVideoError(null); }}>取消</button>
                                          </div>
                                        </>
                                      )}
                                      {videoError ? <p className="imgw-inline-error" role="alert">{videoError}</p> : null}
                                    </div>
                                  ) : null}
                                </>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      </div>

      <details className="imgw-panel imgw-library">
        <summary>
          <b>参考图库</b>
          <span className="imgw-chip imgw-chip-neutral">{library.length} 张</span>
          <span className="imgw-hint">保存的参考图可直接用作当前工作流的参考图</span>
        </summary>
        <div className="imgw-library-body">
          {workflow.minReferences === 0 ? (
            <p className="imgw-hint">当前工作流不使用参考图；切换到图生图 / 多参考图 / 局部重绘等工作流后，可将图库图片「用作参考图」。</p>
          ) : null}
          {library.length === 0 ? (
            <p className="imgw-empty">参考图库为空。在生成结果中点击「加入参考图库」后，候选图会出现在这里。</p>
          ) : (
            <div className="imgw-libgrid">
              {library.map((item) => {
                const itemLabel = item.label || '参考图库图片';
                return (
                  <div className="imgw-libcard" key={item.id}>
                    <div className="imgw-libthumb"><MediaThumb projectId={projectId} fileId={item.fileId} alt={itemLabel} /></div>
                    <div className="imgw-libmeta">
                      <b title={itemLabel}>{itemLabel}</b>
                      <div className="imgw-tags">
                        {item.tags.length > 0 ? item.tags.map((tag) => <span className="imgw-chip" key={tag}>{tag}</span>) : <span className="imgw-hint">无标签</span>}
                      </div>
                      <small>{formatDateTime(item.createdAt)}</small>
                    </div>
                    <button
                      type="button"
                      className="imgw-mini imgw-mini-accent"
                      disabled={workflow.minReferences === 0 || uploading}
                      title={workflow.minReferences === 0 ? '当前工作流不使用参考图' : '将此图加入当前参考图列表'}
                      onClick={() => addReference({ mediaObjectId: item.mediaObjectId, fileId: item.fileId, label: itemLabel })}
                    >用作参考图</button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>

      {(notice || error) ? (
        <div className="imgw-toast-stack" aria-live="polite">
          {notice ? (
            <div className="imgw-toast imgw-toast-ok" role="status">
              <span>{notice}</span>
              <button type="button" className="imgw-toast-close" aria-label="关闭提示" onClick={() => setNotice(null)}>×</button>
            </div>
          ) : null}
          {error ? (
            <div className="imgw-toast imgw-toast-err" role="alert">
              <span>{error}</span>
              <button type="button" className="imgw-toast-close" aria-label="关闭错误" onClick={() => setError(null)}>×</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
