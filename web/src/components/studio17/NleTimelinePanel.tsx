import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { ApiError, api } from '../../lib/api';
import { studio17Api } from '../../lib/studio17-api';
import {
  NLE_TRACK_KINDS,
  NLE_TRACK_META,
  formatFrameSeconds,
  formatTimecode,
  type NleClip,
  type NleClipTransform,
  type NleItemInput,
  type NleTimeline,
  type NleTrackItem,
  type NleTrackKind,
  type NleTrackMix,
  type NlEditPreview,
} from '../../lib/studio17';
import type { MediaObjectItem, Shot } from '../../lib/types';
import { useMediaUrl } from '../MediaThumb';

/**
 * 多轨时间线（NLE）面板：
 * - 顶部工具栏：当前粗剪版本、缩放、撤销/重做、状态提示（侧表已保存 · 原粗剪版本不变）
 * - 自然语言 AI 剪辑框：预演（apply:false）/ 保存为新粗剪（apply:true）
 * - 多轨可视化：字幕轨（只读）+ 视频主轨 + 4 条次级轨（画中画/配音/音乐/音效）
 * - 右侧属性面板：主轨片段 transform / 轨道 item 属性 / 添加素材 / 混音与转场
 */

type Selection = { kind: 'clip'; clipId: string } | { kind: 'item'; itemId: string } | null;

interface ClipTransformDraft {
  clipId: string; volume: number; muted: boolean; scale: number; posX: number; posY: number;
  fadeInFrames: number; fadeOutFrames: number; speed: number;
}

interface HistoryEntry { label: string; undo: () => void; redo: () => void; }

const EMPTY_TIMELINE: NleTimeline = {
  revisionId: '', revisionNo: 0, fpsNum: 25, fpsDen: 1, totalFrames: 0, durationMs: 0,
  hasCustomTracks: false, items: [], transforms: {}, mix: { normalizeDialogue: false, musicVolume: 0.35, transitionKind: 'none', transitionFrames: 8, notes: '' },
  clips: [],
};

const ACTION_LABELS: Record<string, string> = {
  keep: '保持不变', trim: '裁短', extend: '延长', remove: '删除', replace_media: '替换素材', reorder: '重排',
};

const TRANSITION_LABELS: Record<string, string> = { none: '无转场', fade: '淡入淡出', dissolve: '叠化' };

function errText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detailCode === 'CUT_REVISION_REQUIRED') return '还没有保存粗剪版本，请先在「视频剪辑」页生成第一版粗剪，再回到多轨时间线编辑。';
    if (error.detailCode === 'CUT_CONFLICT') return '时间线在别处已更新，请重新加载后再保存。';
    return error.message;
  }
  return error instanceof Error ? error.message : '操作失败';
}

function isRevisionRequired(error: unknown): boolean {
  return error instanceof ApiError && (error.detailCode === 'CUT_REVISION_REQUIRED' || error.detailCode === 'CUT_NOT_FOUND');
}

function clamp(n: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, n)); }

function defaultTransform(clipId: string): ClipTransformDraft {
  return { clipId, volume: 1, muted: false, scale: 1, posX: 0, posY: 0, fadeInFrames: 0, fadeOutFrames: 0, speed: 1 };
}

function transformFrom(t: NleClipTransform | undefined, clipId: string): ClipTransformDraft {
  if (!t) return defaultTransform(clipId);
  return { clipId, volume: t.volume, muted: t.muted, scale: t.scale, posX: t.posX, posY: t.posY, fadeInFrames: t.fadeInFrames, fadeOutFrames: t.fadeOutFrames, speed: t.speed };
}

function makeEmptyTimeline(): NleTimeline {
  return { ...EMPTY_TIMELINE, clips: [], items: [], transforms: {}, mix: { ...EMPTY_TIMELINE.mix } };
}

/** Authenticated media preview for the selected track item (uses useMediaUrl). */
function NleItemMediaPreview({ projectId, fileId, kind, label }: { projectId: string; fileId: string | null; kind: string | null; label: string }): JSX.Element | null {
  const { url, failed } = useMediaUrl(projectId, fileId);
  if (!fileId) return null;
  if (failed) return <div className="nle-card-sub">素材预览读取失败（{label}）</div>;
  if (!url) return <div className="nle-card-sub">正在加载素材预览…</div>;
  if (kind === 'video') {
    return <video src={url} controls preload="metadata" style={{ width: '100%', maxHeight: 150, borderRadius: 6, background: '#000' }} data-testid="nle-item-preview-video" />;
  }
  return <img src={url} alt={label} style={{ width: '100%', maxHeight: 150, objectFit: 'contain', borderRadius: 6, background: '#000' }} data-testid="nle-item-preview-img" />;
}

export function NleTimelinePanel({ projectId, onOpenAssistant }: { projectId: string; onOpenAssistant?: (prompt: string) => void }): JSX.Element {
  const [timeline, setTimeline] = useState<NleTimeline>(() => makeEmptyTimeline());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [needsCut, setNeedsCut] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // revisions (cut state)
  const [revisions, setRevisions] = useState<Array<{ id: string; revisionNo: number; note: string; totalFrames: number; clipCount: number }>>([]);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string>('');

  // timeline view
  const [pxPerSecond, setPxPerSecond] = useState(28);
  const [selection, setSelection] = useState<Selection>(null);
  const [clipDraft, setClipDraft] = useState<ClipTransformDraft | null>(null);
  const [itemDraft, setItemDraft] = useState<NleTrackItem | null>(null);
  const [mixDraft, setMixDraft] = useState<NleTrackMix | null>(null);

  // history for parameter mistakes / item edits
  const historyRef = useRef<{ undo: HistoryEntry[]; redo: HistoryEntry[] }>({ undo: [], redo: [] });
  const [historyTick, setHistoryTick] = useState(0);

  // media & shots library for add panel
  const [mediaObjects, setMediaObjects] = useState<MediaObjectItem[]>([]);
  const [shots, setShots] = useState<Shot[]>([]);
  const [addingOpen, setAddingOpen] = useState(false);
  const [addTrackKind, setAddTrackKind] = useState<NleTrackKind>('video_overlay');
  const [addTrackIndex, setAddTrackIndex] = useState(1);
  const [addSourceMode, setAddSourceMode] = useState<'media' | 'shot'>('media');
  const [addMediaKindFilter, setAddMediaKindFilter] = useState<'all' | 'video' | 'audio' | 'image'>('all');
  const [addMediaObjectId, setAddMediaObjectId] = useState('');
  const [addShotId, setAddShotId] = useState('');
  const [addLabel, setAddLabel] = useState('');
  const [addStartFrame, setAddStartFrame] = useState(0);
  const [addEndFrame, setAddEndFrame] = useState(125);
  const [addVolume, setAddVolume] = useState(1);
  const [addOpacity, setAddOpacity] = useState(1);
  const [addWidthPct, setAddWidthPct] = useState(0.35);

  // NL edit
  const [nlInstruction, setNlInstruction] = useState('');
  const [nlPreview, setNlPreview] = useState<NlEditPreview | null>(null);
  const [nlError, setNlError] = useState<string | null>(null);
  const [nlBusy, setNlBusy] = useState<'preview' | 'apply' | null>(null);
  const [nlApplied, setNlApplied] = useState<{ revisionNo: number; baseRevisionNo: number } | null>(null);

  const refreshRevisions = useCallback(async () => {
    try {
      const state = await api.cutState(projectId);
      const list = state.revisions.map((r) => ({ id: r.id, revisionNo: r.revisionNo, note: r.note, totalFrames: r.totalFrames, clipCount: r.clipCount }));
      setRevisions(list);
      setSelectedRevisionId((cur) => {
        if (cur && list.some((r) => r.id === cur)) return cur;
        return state.revision?.id ?? list[0]?.id ?? '';
      });
    } catch {
      // cut state is optional; the NLE endpoint is the source of truth
    }
  }, [projectId]);

  const loadTimeline = useCallback(async (revisionId?: string) => {
    setLoading(true);
    setLoadError(null);
    setNeedsCut(false);
    try {
      const data = await studio17Api.nleTimeline(projectId, revisionId || undefined);
      setTimeline({ ...data, clips: Array.isArray(data.clips) ? data.clips : [], items: Array.isArray(data.items) ? data.items : [], transforms: data.transforms ?? {} });
      setMixDraft(null);
      setSelection((cur) => {
        if (cur === null) return null;
        if (cur.kind === 'clip' && data.clips.some((c) => c.id === cur.clipId)) return cur;
        if (cur.kind === 'item' && data.items.some((i) => i.id === cur.itemId)) return cur;
        return null;
      });
    } catch (e) {
      if (isRevisionRequired(e)) {
        setNeedsCut(true);
        setTimeline({ ...makeEmptyTimeline(), revisionId: '' });
      } else {
        setLoadError(errText(e));
      }
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refreshRevisions();
  }, [refreshRevisions]);

  useEffect(() => {
    void loadTimeline(selectedRevisionId || undefined);
  }, [loadTimeline, selectedRevisionId]);

  useEffect(() => {
    let alive = true;
    api.mediaObjects(projectId).then((r) => { if (alive) setMediaObjects(r.mediaObjects); }).catch(() => undefined);
    api.shots(projectId).then((r) => { if (alive) setShots(r.shots); }).catch(() => undefined);
    return () => { alive = false; };
  }, [projectId]);

  const fps = timeline.fpsNum > 0 && timeline.fpsDen > 0 ? timeline.fpsNum / timeline.fpsDen : 25;
  const totalFrames = Math.max(timeline.totalFrames, timeline.clips.reduce((s, c) => s + Math.max(0, c.durationFrames), 0), 1);
  const totalSeconds = totalFrames / fps;
  const pxPerFrame = pxPerSecond / fps;
  const trackWidth = Math.max(480, Math.ceil(totalSeconds * pxPerSecond) + Math.max(0, timeline.items.reduce((m, it) => Math.max(m, it.endFrame), 0) / fps * pxPerSecond - totalSeconds * pxPerSecond) + 48);
  const rulerTicks = useMemo(() => {
    const stepSec = pxPerSecond >= 60 ? 1 : pxPerSecond >= 30 ? 2 : pxPerSecond >= 16 ? 5 : 10;
    const ticks: Array<{ sec: number; x: number; major: boolean }> = [];
    const maxSec = Math.ceil(trackWidth / pxPerSecond);
    for (let s = 0; s <= maxSec; s += 1) {
      ticks.push({ sec: s, x: s * pxPerSecond, major: s % stepSec === 0 });
    }
    return ticks;
  }, [pxPerSecond, trackWidth]);

  // Clip layout: contiguous offsets by clipOrder
  const clipLayout = useMemo(() => {
    const sorted = [...timeline.clips].sort((a, b) => a.clipOrder - b.clipOrder);
    let cursor = 0;
    const out: Array<{ clip: NleClip; startFrame: number; endFrame: number }> = [];
    for (const c of sorted) {
      const dur = Math.max(0, c.durationFrames);
      out.push({ clip: c, startFrame: cursor, endFrame: cursor + dur });
      cursor += dur;
    }
    return out;
  }, [timeline.clips]);

  const groupedItems = useMemo(() => {
    const out: Record<NleTrackKind, NleTrackItem[]> = { video_overlay: [], voiceover: [], music: [], sfx: [] };
    for (const it of timeline.items) {
      if (out[it.trackKind]) out[it.trackKind].push(it);
    }
    for (const k of NLE_TRACK_KINDS) out[k].sort((a, b) => a.trackIndex - b.trackIndex || a.startFrame - b.startFrame);
    return out;
  }, [timeline.items]);

  const selectedClipLayout = selection?.kind === 'clip' ? clipLayout.find((x) => x.clip.id === selection.clipId) ?? null : null;
  const selectedItem = selection?.kind === 'item' ? timeline.items.find((i) => i.id === selection.itemId) ?? null : null;

  // Sync drafts when selection changes or timeline reloads; resetNonce lets "撤销/重置" refresh from committed values
  useEffect(() => {
    if (selection?.kind === 'clip') {
      setClipDraft(transformFrom(timeline.transforms[selection.clipId], selection.clipId));
      setItemDraft(null);
    } else if (selection?.kind === 'item') {
      const it = timeline.items.find((i) => i.id === selection.itemId) ?? null;
      setItemDraft(it ? { ...it } : null);
      setClipDraft(null);
    } else {
      setClipDraft(null);
      setItemDraft(null);
    }
  }, [selection, timeline]);

  useEffect(() => {
    setMixDraft(timeline.mix ? { ...timeline.mix } : null);
  }, [timeline.mix, timeline.revisionId]);

  const pushHistory = useCallback((entry: HistoryEntry) => {
    historyRef.current.undo.push(entry);
    if (historyRef.current.undo.length > 40) historyRef.current.undo.shift();
    historyRef.current.redo = [];
    setHistoryTick((t) => t + 1);
  }, []);

  const canUndo = historyRef.current.undo.length > 0;
  const canRedo = historyRef.current.redo.length > 0;
  void historyTick;

  const undo = () => {
    const entry = historyRef.current.undo.pop();
    if (!entry) return;
    entry.undo();
    historyRef.current.redo.push(entry);
    setStatus({ kind: 'info', text: '已撤销：' + entry.label });
    setHistoryTick((t) => t + 1);
  };
  const redo = () => {
    const entry = historyRef.current.redo.pop();
    if (!entry) return;
    entry.redo();
    historyRef.current.undo.push(entry);
    setStatus({ kind: 'info', text: '已重做：' + entry.label });
    setHistoryTick((t) => t + 1);
  };

  // Track local drafts for undo/redo: capture previous value when a slider gesture starts
  const clipGestureStartRef = useRef<ClipTransformDraft | null>(null);
  const itemGestureStartRef = useRef<NleTrackItem | null>(null);
  const mixGestureStartRef = useRef<NleTrackMix | null>(null);

  const recordClipUndo = (prev: ClipTransformDraft, next: ClipTransformDraft) => {
    const before = { ...prev };
    pushHistory({
      label: '主轨片段参数调整',
      undo: () => setClipDraft(before),
      redo: () => setClipDraft({ ...next }),
    });
  };

  const saveClipTransform = async (next: ClipTransformDraft) => {
    if (selection?.kind !== 'clip') return;
    setBusy('clip');
    setStatus(null);
    try {
      const res = await studio17Api.upsertClipTransform(projectId, selection.clipId, {
        volume: next.volume, muted: next.muted, scale: next.scale, posX: next.posX, posY: next.posY,
        fadeInFrames: next.fadeInFrames, fadeOutFrames: next.fadeOutFrames, speed: next.speed,
      });
      setTimeline((cur) => ({ ...cur, transforms: { ...cur.transforms, [selection.clipId]: res.transform } }));
      setClipDraft(transformFrom(res.transform, selection.clipId));
      setStatus({ kind: 'ok', text: '侧表已保存 · 原粗剪版本不变' });
    } catch (e) {
      setStatus({ kind: 'err', text: '保存片段参数失败：' + errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const saveItem = async (next: NleTrackItem) => {
    setBusy('item');
    setStatus(null);
    try {
      const res = await studio17Api.updateNleItem(projectId, next.id, {
        label: next.label, startFrame: next.startFrame, endFrame: next.endFrame,
        volume: next.volume, speed: next.speed, muted: next.muted,
        opacity: next.opacity, posX: next.posX, posY: next.posY, widthPct: next.widthPct,
        fadeInFrames: next.fadeInFrames, fadeOutFrames: next.fadeOutFrames,
      });
      setTimeline((cur) => ({ ...cur, items: cur.items.map((i) => (i.id === res.item.id ? res.item : i)) }));
      setItemDraft({ ...res.item });
      setStatus({ kind: 'ok', text: '侧表已保存 · 原粗剪版本不变' });
    } catch (e) {
      setStatus({ kind: 'err', text: '保存轨道素材失败：' + errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const removeItem = async (id: string) => {
    setBusy('item-delete');
    setStatus(null);
    try {
      await studio17Api.deleteNleItem(projectId, id);
      setTimeline((cur) => ({ ...cur, items: cur.items.filter((i) => i.id !== id) }));
      setSelection((cur) => (cur?.kind === 'item' && cur.itemId === id ? null : cur));
      setItemDraft(null);
      setStatus({ kind: 'ok', text: '已删除轨道素材 · 原粗剪版本不变' });
    } catch (e) {
      setStatus({ kind: 'err', text: '删除失败：' + errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const saveMix = async (next: NleTrackMix) => {
    setBusy('mix');
    setStatus(null);
    try {
      const res = await studio17Api.upsertNleMix(projectId, {
        revisionId: timeline.revisionId || undefined,
        normalizeDialogue: next.normalizeDialogue, musicVolume: next.musicVolume,
        transitionKind: next.transitionKind, transitionFrames: next.transitionFrames,
      });
      setTimeline((cur) => ({ ...cur, mix: res.mix }));
      setMixDraft({ ...res.mix });
      setStatus({ kind: 'ok', text: '侧表已保存 · 原粗剪版本不变（混音设置）' });
    } catch (e) {
      setStatus({ kind: 'err', text: '保存混音设置失败：' + errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const submitAddItem = async () => {
    const startFrame = Math.max(0, Math.round(addStartFrame));
    const endFrame = Math.max(startFrame + 1, Math.round(addEndFrame));
    if (addSourceMode === 'media' && !addMediaObjectId) {
      setStatus({ kind: 'err', text: '请选择媒体素材，或切换到「按镜头」选择镜头' });
      return;
    }
    if (addSourceMode === 'shot' && !addShotId) {
      setStatus({ kind: 'err', text: '请选择一个镜头' });
      return;
    }
    const input: NleItemInput = {
      revisionId: timeline.revisionId || undefined,
      trackKind: addTrackKind,
      trackIndex: addTrackIndex,
      ...(addSourceMode === 'media' ? { mediaObjectId: addMediaObjectId } : { shotId: addShotId }),
      ...(addLabel.trim() ? { label: addLabel.trim() } : {}),
      startFrame, endFrame,
      volume: addVolume,
      ...(addTrackKind === 'video_overlay' ? { opacity: addOpacity, widthPct: addWidthPct } : {}),
    };
    setBusy('add');
    setStatus(null);
    try {
      const res = await studio17Api.addNleItem(projectId, input);
      setTimeline((cur) => ({ ...cur, items: [...cur.items, res.item], hasCustomTracks: true }));
      setSelection({ kind: 'item', itemId: res.item.id });
      setAddingOpen(false);
      setStatus({ kind: 'ok', text: '已添加轨道素材 · 侧表已保存 · 原粗剪版本不变' });
    } catch (e) {
      setStatus({ kind: 'err', text: '添加轨道素材失败：' + errText(e) });
    } finally {
      setBusy(null);
    }
  };

  // NL edit
  const runNlPreview = async () => {
    const instruction = nlInstruction.trim();
    if (!instruction) { setNlError('请输入剪辑指令，例如「删除前面两秒」或「统一对白音量」'); return; }
    setNlBusy('preview');
    setNlError(null);
    setNlApplied(null);
    try {
      const res = await studio17Api.nlEditCut(projectId, { instruction, revisionId: timeline.revisionId || undefined, apply: false });
      setNlPreview(res);
    } catch (e) {
      setNlError(errText(e));
      setNlPreview(null);
    } finally {
      setNlBusy(null);
    }
  };

  const runNlApply = async () => {
    const instruction = nlInstruction.trim();
    if (!instruction) { setNlError('请输入剪辑指令，例如「删除前面两秒」或「统一对白音量」'); return; }
    if (nlPreview && !nlPreview.supported) { setNlError('当前指令无法识别为可执行的剪辑操作，请调整指令后重新预演。'); return; }
    setNlBusy('apply');
    setNlError(null);
    try {
      const baseNo = nlPreview?.baseRevisionNo ?? timeline.revisionNo;
      const res = await studio17Api.nlEditCut(projectId, { instruction, revisionId: timeline.revisionId || undefined, apply: true });
      if (!res.newRevisionId) {
        setNlPreview(res);
        setNlError(res.supported ? '未能生成新粗剪版本，请重试。' : '当前指令无法识别为可执行的剪辑操作，请调整指令后重新预演。');
        return;
      }
      setNlApplied({ revisionNo: res.newRevisionNo ?? baseNo + 1, baseRevisionNo: baseNo });
      setNlPreview(res);
      setStatus({ kind: 'ok', text: '已保存为新的粗剪版本 R' + (res.newRevisionNo ?? '') + '，原版本 R' + baseNo + ' 保持不变' });
      await refreshRevisions();
      setSelectedRevisionId(res.newRevisionId);
      await loadTimeline(res.newRevisionId);
    } catch (e) {
      setNlError(errText(e));
    } finally {
      setNlBusy(null);
    }
  };

  const openAssistant = () => {
    if (onOpenAssistant) onOpenAssistant('请帮我对多轨时间线继续做节奏与混音调整：' + (nlInstruction.trim() || '查看当前粗剪并给出建议'));
  };

  // Filtered media objects according to track kind
  const filteredMedia = useMemo(() => {
    return mediaObjects.filter((mo) => {
      if (addTrackKind === 'video_overlay') {
        if (mo.kind === 'audio') return false;
        if (addMediaKindFilter !== 'all' && mo.kind !== addMediaKindFilter) return false;
        return mo.kind === 'video' || mo.kind === 'image';
      }
      if (mo.kind === 'audio' || mo.kind === 'video') {
        if (addMediaKindFilter !== 'all' && mo.kind !== addMediaKindFilter) return false;
        return true;
      }
      return false;
    });
  }, [mediaObjects, addTrackKind, addMediaKindFilter]);

  // If the current filter hides the selected media, clear it
  useEffect(() => {
    if (addMediaObjectId && !filteredMedia.some((m) => m.id === addMediaObjectId)) setAddMediaObjectId('');
  }, [filteredMedia, addMediaObjectId]);

  const onPickAddTrackKind = (kind: NleTrackKind) => {
    setAddTrackKind(kind);
    setAddMediaKindFilter('all');
  };

  // ---------- render helpers ----------
  const renderClipBlock = (entry: { clip: NleClip; startFrame: number; endFrame: number }) => {
    const c = entry.clip;
    const left = entry.startFrame * pxPerFrame;
    const width = Math.max(36, Math.max(0, entry.endFrame - entry.startFrame) * pxPerFrame);
    const selected = selection?.kind === 'clip' && selection.clipId === c.id;
    const tf = timeline.transforms[c.id];
    const flags: string[] = [];
    if (tf?.muted) flags.push('静');
    if (tf && Math.abs(tf.speed - 1) > 0.001) flags.push(tf.speed.toFixed(2) + 'x');
    return (
      <button
        key={c.id}
        type="button"
        className={'nle-clip' + (selected ? ' is-selected' : '')}
        style={{ left, width }}
        onClick={() => setSelection({ kind: 'clip', clipId: c.id })}
        title={c.title + ' · ' + formatTimecode(c.durationFrames, timeline.fpsNum, timeline.fpsDen)}
        data-testid={'nle-clip-' + c.id}
      >
        <span className="nle-clip-title">镜 {c.shotNo} · {c.title || '未命名'}</span>
        <span className="nle-clip-meta">{formatFrameSeconds(c.durationFrames, timeline.fpsNum, timeline.fpsDen)} · {c.durationFrames}f</span>
        {flags.length > 0 && <span className="nle-clip-flag">{flags.join(' ')}</span>}
      </button>
    );
  };

  const renderTrackItem = (it: NleTrackItem) => {
    const left = Math.max(0, it.startFrame) * pxPerFrame;
    const width = Math.max(24, Math.max(1, it.endFrame - it.startFrame) * pxPerFrame);
    const selected = selection?.kind === 'item' && selection.itemId === it.id;
    const color = NLE_TRACK_META[it.trackKind].color;
    return (
      <button
        key={it.id}
        type="button"
        className={'nle-item' + (selected ? ' is-selected' : '')}
        style={{ left, width, borderLeftColor: color }}
        onClick={() => setSelection({ kind: 'item', itemId: it.id })}
        title={it.label + ' · ' + formatTimecode(it.startFrame, timeline.fpsNum, timeline.fpsDen) + ' → ' + formatTimecode(it.endFrame, timeline.fpsNum, timeline.fpsDen)}
        data-testid={'nle-item-' + it.id}
      >
        <span className="nle-item-label">{it.label || NLE_TRACK_META[it.trackKind].short + ' ' + it.trackIndex}</span>
        <span className="nle-item-meta">轨{it.trackIndex} · {formatFrameSeconds(it.endFrame - it.startFrame, timeline.fpsNum, timeline.fpsDen)}{it.muted ? ' · 静音' : ''}</span>
      </button>
    );
  };

  const changeClipField = (patch: Partial<ClipTransformDraft>) => {
    if (!clipDraft) return;
    const next = { ...clipDraft, ...patch };
    if (clipGestureStartRef.current === null) clipGestureStartRef.current = { ...clipDraft };
    setClipDraft(next);
  };

  const commitClipChange = () => {
    if (!clipDraft) return;
    const start = clipGestureStartRef.current;
    clipGestureStartRef.current = null;
    if (start && JSON.stringify(start) !== JSON.stringify(clipDraft)) {
      recordClipUndo(start, { ...clipDraft });
      void saveClipTransform(clipDraft);
    }
  };

  const resetClipParams = () => {
    if (!clipDraft) return;
    const prev = { ...clipDraft };
    const next = defaultTransform(clipDraft.clipId);
    recordClipUndo(prev, next);
    setClipDraft(next);
    void saveClipTransform(next);
  };

  const changeItemField = (patch: Partial<NleTrackItem>) => {
    if (!itemDraft) return;
    const next = { ...itemDraft, ...patch };
    if (itemGestureStartRef.current === null) itemGestureStartRef.current = { ...itemDraft };
    setItemDraft(next);
  };

  const commitItemChange = () => {
    if (!itemDraft) return;
    const cur = timeline.items.find((i) => i.id === itemDraft.id);
    const start = itemGestureStartRef.current;
    itemGestureStartRef.current = null;
    if (cur && JSON.stringify(cur) !== JSON.stringify(itemDraft)) {
      const before = { ...cur };
      const after = { ...itemDraft };
      pushHistory({
        label: '轨道素材参数调整',
        undo: () => setItemDraft(before),
        redo: () => setItemDraft(after),
      });
      void saveItem(itemDraft);
    }
    void start;
  };

  const resetItemParams = () => {
    if (!itemDraft) return;
    const cur = timeline.items.find((i) => i.id === itemDraft.id);
    if (!cur) return;
    setItemDraft({ ...cur });
    setStatus({ kind: 'info', text: '已重置为上次保存的参数' });
  };

  const changeMixField = (patch: Partial<NleTrackMix>) => {
    if (!mixDraft) return;
    if (mixGestureStartRef.current === null) mixGestureStartRef.current = { ...mixDraft };
    setMixDraft({ ...mixDraft, ...patch });
  };

  const commitMixChange = () => {
    if (!mixDraft) return;
    mixGestureStartRef.current = null;
    if (JSON.stringify(mixDraft) !== JSON.stringify(timeline.mix)) void saveMix(mixDraft);
  };

  const latestRevision = timeline.revisionNo;
  const nextRevisionNo = latestRevision + 1;
  const isTimelineEmpty = timeline.clips.length === 0 && timeline.items.length === 0;

  // ---------- render ----------
  if (needsCut) {
    return (
      <section className="nle-panel" data-testid="nle-panel">
        <div className="nle-toolbar">
          <div className="nle-toolbar-title">多轨时间线</div>
        </div>
        <div className="nle-empty" data-testid="nle-empty-cut">
          <div className="nle-empty-icon" aria-hidden="true">🎞</div>
          <div className="nle-empty-title">还没有可编辑的粗剪版本</div>
          <p>多轨时间线、自然语言剪辑与混音设置都基于已保存的粗剪修订。请先在「视频剪辑」页生成第一版粗剪，再回来添加画中画、配音、音乐与音效轨。</p>
          <div className="nle-empty-actions">
            <button type="button" className="nle-btn nle-btn-primary" onClick={() => onOpenAssistant?.('请帮我把当前镜头生成第一版粗剪')} data-testid="nle-go-cut">
              去视频剪辑页生成粗剪
            </button>
            <button type="button" className="nle-btn" onClick={() => { void refreshRevisions(); void loadTimeline(selectedRevisionId || undefined); }} data-testid="nle-retry">
              重试
            </button>
          </div>
          {onOpenAssistant && <p className="nle-hint">点击上方按钮会把「请帮我把当前镜头生成第一版粗剪」发送给导演助手。</p>}
        </div>
      </section>
    );
  }

  return (
    <section className="nle-panel" data-testid="nle-panel">
      {/* 1. Toolbar */}
      <div className="nle-toolbar">
        <div className="nle-toolbar-title">多轨时间线</div>
        <div className="nle-toolbar-group">
          <span className="nle-chip nle-chip-ok">R{timeline.revisionNo}</span>
          {revisions.length > 0 ? (
            <>
              <span className="nle-toolbar-label">粗剪版本</span>
              <select
                className="nle-select inline"
                value={selectedRevisionId}
                onChange={(e) => setSelectedRevisionId(e.target.value)}
                aria-label="选择粗剪版本"
                data-testid="nle-revision-select"
              >
                {revisions.map((r) => (
                  <option key={r.id} value={r.id}>R{r.revisionNo} · {r.clipCount} 镜 · {r.note || '无说明'}</option>
                ))}
              </select>
            </>
          ) : (
            <span className="nle-chip">只读 · 当前版本 R{timeline.revisionNo}</span>
          )}
          <span className="nle-chip">{formatTimecode(totalFrames, timeline.fpsNum, timeline.fpsDen)} · {totalFrames}f</span>
        </div>
        <div className="nle-toolbar-group grow">
          <div className="nle-zoom" title="时间线缩放">
            <span className="nle-toolbar-label">缩放</span>
            <input
              type="range" min={10} max={90} step={1} value={pxPerSecond}
              onChange={(e) => setPxPerSecond(Number(e.target.value))}
              aria-label="时间线缩放（每秒像素）"
              data-testid="nle-zoom"
            />
            <span className="nle-toolbar-label">{pxPerSecond}px/s</span>
          </div>
          <button type="button" className="nle-btn nle-btn-sm" onClick={undo} disabled={!canUndo} data-testid="nle-undo" title="撤销上一步参数调整">↶ 撤销</button>
          <button type="button" className="nle-btn nle-btn-sm" onClick={redo} disabled={!canRedo} data-testid="nle-redo" title="重做参数调整">↷ 重做</button>
          <button
            type="button"
            className="nle-btn nle-btn-sm nle-btn-primary"
            onClick={() => {
              void refreshRevisions();
              void loadTimeline(selectedRevisionId || undefined);
              setStatus({ kind: 'ok', text: '多轨属性已实时写入侧表 · 原粗剪版本不变；如需生成新的粗剪版本，请用下方「保存为新粗剪」或到视频剪辑页保存' });
            }}
            data-testid="nle-save-reload"
            title="多轨属性实时保存到侧表；新版本请使用下方自然语言「保存为新粗剪」或到视频剪辑页保存"
          >
            保存新版本 / 刷新
          </button>
        </div>
      </div>

      {status && (
        <div className={'nle-banner ' + (status.kind === 'err' ? 'nle-error' : status.kind === 'ok' ? 'nle-note-ok' : 'nle-note')} data-testid="nle-status" role="status">
          {status.text}
        </div>
      )}
      {loadError && (
        <div className="nle-banner nle-error" data-testid="nle-load-error" role="alert">
          {loadError}{' '}
          <button type="button" className="nle-btn nle-btn-sm" onClick={() => void loadTimeline(selectedRevisionId || undefined)}>重试</button>
        </div>
      )}

      {/* 2. NL edit */}
      <div className="nle-nl">
        <div className="nle-nl-head">
          <span className="nle-nl-title">✦ 自然语言 AI 剪辑</span>
          <span className="nle-hint">用一句话描述剪辑意图，先预演再决定是否生成新粗剪版本（旧版本永远保留）</span>
          {onOpenAssistant && (
            <button type="button" className="nle-btn nle-btn-sm nle-btn-ghost" onClick={openAssistant} style={{ marginLeft: 'auto' }} data-testid="nle-open-assistant-top">
              让导演助手继续调整
            </button>
          )}
        </div>
        <div className="nle-nl-row">
          <textarea
            className="nle-textarea"
            value={nlInstruction}
            onChange={(e) => { setNlInstruction(e.target.value); setNlError(null); }}
            placeholder="输入剪辑指令，例如：删除前面两秒 / 把第 1 镜延长 1 秒 / 节奏紧凑 / 按剧本重排镜头 / 统一对白音量 / 音乐音量调低"
            aria-label="自然语言剪辑指令"
            data-testid="nle-nl-input"
            rows={2}
          />
          <div className="nle-nl-actions">
            <button type="button" className="nle-btn" onClick={() => void runNlPreview()} disabled={nlBusy !== null} data-testid="nle-nl-preview">
              {nlBusy === 'preview' ? '预演中…' : '预演'}
            </button>
            <button type="button" className="nle-btn nle-btn-primary" onClick={() => void runNlApply()} disabled={nlBusy !== null} data-testid="nle-nl-apply">
              {nlBusy === 'apply' ? '生成中…' : '保存为新粗剪'}
            </button>
          </div>
        </div>
        {nlError && <div className="nle-error" role="alert" data-testid="nle-nl-error">{nlError}</div>}
        {nlPreview && (
          <div className={'nle-nl-preview' + (nlApplied ? ' is-preview' : '')} data-testid="nle-nl-preview-box">
            <div className="nle-nl-head">
              <b>预演结果 · 基于 R{nlPreview.baseRevisionNo}</b>
              {nlPreview.supported ? (
                <span className="nle-chip nle-chip-ok">可执行 · 预计新总时长 {nlPreview.newTotalFrames}f / {formatFrameSeconds(nlPreview.newTotalFrames, timeline.fpsNum, timeline.fpsDen)}</span>
              ) : (
                <span className="nle-chip nle-chip-err">暂不支持该指令</span>
              )}
            </div>
            {!nlPreview.supported && (
              <div className="nle-note">当前指令无法识别为可执行的剪辑操作。请尝试：删除前面两秒 / 删除第 2 段 / 把第 1 镜延长 1 秒 / 节奏紧凑 / 按剧本重排镜头 / 统一对白音量 / 音乐音量调低。</div>
            )}
            {nlPreview.summaries.length > 0 && (
              <ul className="nle-nl-list">
                {nlPreview.summaries.map((s, i) => <li key={i}>{s}</li>)}
              </ul>
            )}
            {nlPreview.clipChanges.length > 0 && (
              <div className="nle-nl-changes" data-testid="nle-nl-changes">
                {nlPreview.clipChanges.map((ch, i) => (
                  <div className="nle-nl-change" key={i}>
                    <span className={'nle-tag nle-tag-' + ch.action}>{ACTION_LABELS[ch.action] ?? ch.action}</span>
                    <b>#{ch.clipOrder} 镜 {ch.shotNo} {ch.title}</b>
                    <span className="nle-nl-frames">{ch.beforeDurationFrames}f ({formatFrameSeconds(ch.beforeDurationFrames, timeline.fpsNum, timeline.fpsDen)}) → {ch.afterDurationFrames}f ({formatFrameSeconds(ch.afterDurationFrames, timeline.fpsNum, timeline.fpsDen)})</span>
                  </div>
                ))}
              </div>
            )}
            {Object.keys(nlPreview.mixPatch).length > 0 && (
              <div className="nle-nl-mix" data-testid="nle-nl-mix-patch">
                {Object.entries(nlPreview.mixPatch).map(([k, v]) => (
                  <span className="nle-chip nle-chip-warn" key={k}>
                    {k === 'normalizeDialogue' ? '统一对白响度' : k === 'musicVolume' ? '背景音乐音量' : k === 'transitionKind' ? '转场' : k === 'transitionFrames' ? '转场帧数' : k}：{String(v)}
                  </span>
                ))}
              </div>
            )}
            <div className="nle-nl-head">
              {nlApplied ? (
                <span className="nle-note-ok" data-testid="nle-nl-applied">
                  ✓ 已保存为新粗剪版本 R{nlApplied.revisionNo}（基于 R{nlApplied.baseRevisionNo}）· 原版本 R{nlApplied.baseRevisionNo} 保持不变
                </span>
              ) : (
                <span className="nle-note" data-testid="nle-nl-disclaimer">
                  预演不会修改当前剪辑，确认后将生成新粗剪版本 R{nlPreview.newRevisionNo ?? nextRevisionNo}
                </span>
              )}
              {onOpenAssistant && (
                <button type="button" className="nle-btn nle-btn-sm nle-btn-ghost" onClick={openAssistant} data-testid="nle-open-assistant">
                  让导演助手继续调整
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Body */}
      <div className="nle-body">
        <div className="nle-timeline-col">
          {loading ? (
            <div className="nle-loading">正在加载多轨时间线…</div>
          ) : (
            <div className="nle-timeline-scroll" data-testid="nle-timeline-scroll">
              <div className="nle-timeline-inner" style={{ width: 124 + trackWidth }}>
                {/* Ruler */}
                <div className="nle-ruler-row">
                  <div className="nle-row-head"><b>时间标尺</b><small>{timeline.fpsNum}/{timeline.fpsDen} fps</small></div>
                  <div className="nle-ruler" style={{ width: trackWidth }}>
                    {rulerTicks.map((t) => (
                      <span
                        key={t.sec}
                        className={'nle-ruler-tick' + (t.major ? '' : ' minor')}
                        style={{ left: t.x, height: t.major ? 30 : 12, bottom: 0, top: 'auto', lineHeight: '14px', paddingTop: 0 }}
                      >
                        {t.major ? (t.sec % 60 === 0 ? (t.sec / 60) + 'm' : t.sec + 's') : ''}
                      </span>
                    ))}
                  </div>
                </div>

                {/* Subtitle track (read-only) */}
                <div className="nle-lane nle-lane--subtitle">
                  <div className="nle-row-head"><b>字幕轨</b><small>只读 · 跟随主轨</small></div>
                  <div className="nle-lane-track" style={{ width: trackWidth }}>
                    <span className="nle-lane-placeholder">字幕由粗剪修订的 cue 生成，正式导出时自动烧录；此处只读展示。</span>
                  </div>
                </div>

                {/* Main video track */}
                <div className="nle-lane nle-lane--main">
                  <div className="nle-row-head"><b>视频主轨</b><small>{timeline.clips.length} 个片段</small></div>
                  <div className="nle-lane-track" style={{ width: trackWidth }}>
                    {clipLayout.length === 0 && <span className="nle-lane-placeholder" style={{ lineHeight: '58px', paddingLeft: 10, display: 'inline-block' }}>主轨暂无片段</span>}
                    {clipLayout.map(renderClipBlock)}
                  </div>
                </div>

                {/* 4 secondary tracks */}
                {NLE_TRACK_KINDS.map((kind) => {
                  const meta = NLE_TRACK_META[kind];
                  const items = groupedItems[kind];
                  return (
                    <div className={'nle-lane nle-lane--' + kind} key={kind} data-testid={'nle-lane-' + kind}>
                      <div className="nle-row-head">
                        <b><span className="nle-color-dot" style={{ background: meta.color }} />{meta.label}</b>
                        <small>{items.length} 个素材{items.length > 0 ? ' · 轨 ' + items.map((i) => i.trackIndex).filter((v, i, a) => a.indexOf(v) === i).sort().join('/') : ''}</small>
                      </div>
                      <div className="nle-lane-track" style={{ width: trackWidth, height: 44 }}>
                        {items.length === 0 ? (
                          <button
                            type="button"
                            className="nle-lane-add"
                            onClick={() => {
                              onPickAddTrackKind(kind);
                              setAddStartFrame(Math.min(totalFrames, Math.max(0, totalFrames)));
                              setAddEndFrame(Math.max(totalFrames + Math.round(fps * 3), Math.round(fps * 5)));
                              setAddingOpen(true);
                            }}
                            data-testid={'nle-add-empty-' + kind}
                          >
                            ＋ 添加素材
                          </button>
                        ) : (
                          items.map(renderTrackItem)
                        )}
                      </div>
                    </div>
                  );
                })}

                {/* Quick add on lanes with items */}
                {NLE_TRACK_KINDS.some((k) => groupedItems[k].length > 0) && (
                  <div className="nle-lane" style={{ padding: '6px 10px', gap: 6, flexWrap: 'wrap', borderBottom: '1px solid var(--nle-border-soft)' }}>
                    <span className="nle-hint">已在轨道上的素材可点击选中后在右侧编辑；继续添加：</span>
                    {NLE_TRACK_KINDS.map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        className="nle-btn nle-btn-sm"
                        onClick={() => {
                          onPickAddTrackKind(kind);
                          setAddStartFrame(Math.min(totalFrames, Math.max(0, totalFrames)));
                          setAddEndFrame(Math.max(totalFrames + Math.round(fps * 3), Math.round(fps * 5)));
                          setAddingOpen(true);
                        }}
                        data-testid={'nle-add-' + kind}
                      >
                        ＋ {NLE_TRACK_META[kind].short}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
          <div className="nle-legend">
            <span className="nle-legend-item"><i style={{ background: '#e6a23c' }} />主轨视频</span>
            {NLE_TRACK_KINDS.map((k) => (
              <span className="nle-legend-item" key={k}><i style={{ background: NLE_TRACK_META[k].color }} />{NLE_TRACK_META[k].short}</span>
            ))}
            <span className="nle-legend-item">提示：点击片段或轨道素材，在右侧属性面板编辑并实时保存到侧表</span>
          </div>
        </div>

        {/* Inspector */}
        <aside className="nle-inspector" data-testid="nle-inspector">
          {isTimelineEmpty && !selectedClipLayout && !selectedItem && (
            <div className="nle-empty" style={{ padding: '24px 10px' }}>
              <div className="nle-empty-title" style={{ fontSize: 13 }}>还没有选中任何片段</div>
              <p>点击主轨片段编辑音量/缩放/位移/淡入淡出/速度；点击次级轨素材编辑时间与定位；也可以先添加素材或配置混音。</p>
            </div>
          )}

          {/* Add item panel */}
          {addingOpen && (
            <div className="nle-card" data-testid="nle-add-panel">
              <div className="nle-card-head">
                <span className="nle-card-title">＋ 添加轨道素材</span>
                <button type="button" className="nle-btn nle-btn-sm" onClick={() => setAddingOpen(false)}>收起</button>
              </div>
              <div className="nle-field wide">
                <span className="nle-field-label">轨道类型</span>
                <select className="nle-select" value={addTrackKind} onChange={(e) => onPickAddTrackKind(e.target.value as NleTrackKind)} data-testid="nle-add-track-kind">
                  {NLE_TRACK_KINDS.map((k) => <option key={k} value={k}>{NLE_TRACK_META[k].label}</option>)}
                </select>
              </div>
              <div className="nle-field wide">
                <span className="nle-field-label">轨道序号</span>
                <select className="nle-select" value={addTrackIndex} onChange={(e) => setAddTrackIndex(Number(e.target.value))} data-testid="nle-add-track-index">
                  {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>轨 {n}</option>)}
                </select>
              </div>
              <div className="nle-field wide">
                <span className="nle-field-label">素材来源</span>
                <div className="nle-inline-actions">
                  <label className="nle-checkbox"><input type="radio" name="nle-source-mode" checked={addSourceMode === 'media'} onChange={() => setAddSourceMode('media')} />媒体库</label>
                  <label className="nle-checkbox"><input type="radio" name="nle-source-mode" checked={addSourceMode === 'shot'} onChange={() => setAddSourceMode('shot')} />按镜头</label>
                </div>
              </div>
              {addSourceMode === 'media' ? (
                <>
                  <div className="nle-field wide">
                    <span className="nle-field-label">类型过滤</span>
                    <select className="nle-select" value={addMediaKindFilter} onChange={(e) => setAddMediaKindFilter(e.target.value as 'all' | 'video' | 'audio' | 'image')} data-testid="nle-add-media-filter">
                      <option value="all">全部可用类型</option>
                      {addTrackKind === 'video_overlay' ? (
                        <>
                          <option value="video">视频</option>
                          <option value="image">图片</option>
                        </>
                      ) : (
                        <>
                          <option value="audio">音频</option>
                          <option value="video">视频</option>
                        </>
                      )}
                    </select>
                  </div>
                  <div className="nle-field wide">
                    <span className="nle-field-label">媒体素材</span>
                    <select className="nle-select" value={addMediaObjectId} onChange={(e) => setAddMediaObjectId(e.target.value)} data-testid="nle-add-media-object">
                      <option value="">{filteredMedia.length === 0 ? '（没有可用素材）' : '请选择素材…'}</option>
                      {filteredMedia.map((mo) => (
                        <option key={mo.id} value={mo.id}>
                          {(mo.name || mo.id.slice(0, 8)) + ' · ' + mo.kind + (mo.durationMs ? ' · ' + (mo.durationMs / 1000).toFixed(1) + 's' : '')}
                        </option>
                      ))}
                    </select>
                  </div>
                  {addTrackKind !== 'video_overlay' && (
                    <p className="nle-hint">音频轨（配音/音乐/音效）只列音频与带声音的视频素材；叠加轨只列视频与图片。</p>
                  )}
                </>
              ) : (
                <div className="nle-field wide">
                  <span className="nle-field-label">选择镜头</span>
                  <select className="nle-select" value={addShotId} onChange={(e) => setAddShotId(e.target.value)} data-testid="nle-add-shot">
                    <option value="">{shots.length === 0 ? '（项目暂无镜头）' : '请选择镜头…'}</option>
                    {shots.map((s) => <option key={s.id} value={s.id}>镜 {s.shotNo} · {s.title || '未命名'} · {s.durationFrames}f</option>)}
                  </select>
                </div>
              )}
              <div className="nle-field wide">
                <span className="nle-field-label">显示名称</span>
                <input className="nle-input" value={addLabel} onChange={(e) => setAddLabel(e.target.value)} placeholder="可选，默认取文件名/镜头标题" data-testid="nle-add-label" />
              </div>
              <div className="nle-field-row2">
                <div className="nle-field">
                  <span className="nle-field-label">起始帧</span>
                  <input type="number" className="nle-num" min={0} value={addStartFrame} onChange={(e) => setAddStartFrame(Math.max(0, Number(e.target.value)))} data-testid="nle-add-start" />
                </div>
                <div className="nle-field">
                  <span className="nle-field-label">结束帧</span>
                  <input type="number" className="nle-num" min={1} value={addEndFrame} onChange={(e) => setAddEndFrame(Math.max(1, Number(e.target.value)))} data-testid="nle-add-end" />
                </div>
              </div>
              <div className="nle-field">
                <span className="nle-field-label">音量</span>
                <input type="range" min={0} max={2} step={0.05} value={addVolume} onChange={(e) => setAddVolume(Number(e.target.value))} data-testid="nle-add-volume" />
                <span className="nle-field-val">{Math.round(addVolume * 100)}%</span>
              </div>
              {addTrackKind === 'video_overlay' && (
                <>
                  <div className="nle-field">
                    <span className="nle-field-label">不透明度</span>
                    <input type="range" min={0} max={1} step={0.05} value={addOpacity} onChange={(e) => setAddOpacity(Number(e.target.value))} data-testid="nle-add-opacity" />
                    <span className="nle-field-val">{Math.round(addOpacity * 100)}%</span>
                  </div>
                  <div className="nle-field">
                    <span className="nle-field-label">宽度占比</span>
                    <input type="range" min={0.05} max={1} step={0.01} value={addWidthPct} onChange={(e) => setAddWidthPct(Number(e.target.value))} data-testid="nle-add-width" />
                    <span className="nle-field-val">{Math.round(addWidthPct * 100)}%</span>
                  </div>
                </>
              )}
              <div className="nle-inline-actions">
                <button type="button" className="nle-btn nle-btn-primary" onClick={() => void submitAddItem()} disabled={busy === 'add'} data-testid="nle-add-submit">
                  {busy === 'add' ? '添加中…' : '添加素材'}
                </button>
                <span className="nle-hint">起始/结束帧按时间线帧数计算，默认从时间线末尾开始</span>
              </div>
            </div>
          )}

          {/* Clip transform inspector */}
          {selection?.kind === 'clip' && clipDraft && selectedClipLayout && (
            <div className="nle-card" data-testid="nle-clip-inspector">
              <div className="nle-card-head">
                <span className="nle-card-title">主轨片段 · 镜 {selectedClipLayout.clip.shotNo} {selectedClipLayout.clip.title}</span>
                <span className="nle-chip">{selectedClipLayout.startFrame}f → {selectedClipLayout.endFrame}f</span>
              </div>
              <span className="nle-card-sub">
                {formatFrameSeconds(selectedClipLayout.clip.durationFrames, timeline.fpsNum, timeline.fpsDen)} · {selectedClipLayout.clip.durationFrames} 帧 · 速度/缩放/位移会体现在基础渲染参数与导出报告中
              </span>
              <div className="nle-field">
                <span className="nle-field-label">音量</span>
                <input
                  type="range" min={0} max={200} step={1} value={Math.round(clipDraft.volume * 100)}
                  onChange={(e) => changeClipField({ volume: clamp(Number(e.target.value), 0, 200) / 100 })}
                  onMouseUp={commitClipChange} onTouchEnd={commitClipChange} onKeyUp={commitClipChange} onBlur={commitClipChange}
                  data-testid="nle-clip-volume"
                />
                <span className="nle-field-val">{Math.round(clipDraft.volume * 100)}%</span>
              </div>
              <label className="nle-checkbox">
                <input type="checkbox" checked={clipDraft.muted} onChange={(e) => { const next = { ...clipDraft, muted: e.target.checked }; const prev = { ...clipDraft }; recordClipUndo(prev, next); setClipDraft(next); void saveClipTransform(next); }} data-testid="nle-clip-muted" />
                静音该片段
              </label>
              <div className="nle-field">
                <span className="nle-field-label">缩放</span>
                <input
                  type="range" min={0.2} max={2} step={0.05} value={clipDraft.scale}
                  onChange={(e) => changeClipField({ scale: Number(e.target.value) })}
                  onMouseUp={commitClipChange} onTouchEnd={commitClipChange} onKeyUp={commitClipChange} onBlur={commitClipChange}
                  data-testid="nle-clip-scale"
                />
                <span className="nle-field-val">{clipDraft.scale.toFixed(2)}x</span>
              </div>
              <div className="nle-field-row2">
                <div className="nle-field">
                  <span className="nle-field-label">位移 X</span>
                  <input
                    type="range" min={-1} max={1} step={0.02} value={clipDraft.posX}
                    onChange={(e) => changeClipField({ posX: Number(e.target.value) })}
                    onMouseUp={commitClipChange} onTouchEnd={commitClipChange} onKeyUp={commitClipChange} onBlur={commitClipChange}
                    data-testid="nle-clip-posx"
                  />
                  <span className="nle-field-val">{clipDraft.posX.toFixed(2)}</span>
                </div>
                <div className="nle-field">
                  <span className="nle-field-label">位移 Y</span>
                  <input
                    type="range" min={-1} max={1} step={0.02} value={clipDraft.posY}
                    onChange={(e) => changeClipField({ posY: Number(e.target.value) })}
                    onMouseUp={commitClipChange} onTouchEnd={commitClipChange} onKeyUp={commitClipChange} onBlur={commitClipChange}
                    data-testid="nle-clip-posy"
                  />
                  <span className="nle-field-val">{clipDraft.posY.toFixed(2)}</span>
                </div>
              </div>
              <div className="nle-field-row2">
                <div className="nle-field">
                  <span className="nle-field-label">淡入帧</span>
                  <input
                    type="number" className="nle-num" min={0} max={9999} value={clipDraft.fadeInFrames}
                    onChange={(e) => changeClipField({ fadeInFrames: Math.max(0, Math.round(Number(e.target.value))) })}
                    onBlur={commitClipChange}
                    data-testid="nle-clip-fadein"
                  />
                </div>
                <div className="nle-field">
                  <span className="nle-field-label">淡出帧</span>
                  <input
                    type="number" className="nle-num" min={0} max={9999} value={clipDraft.fadeOutFrames}
                    onChange={(e) => changeClipField({ fadeOutFrames: Math.max(0, Math.round(Number(e.target.value))) })}
                    onBlur={commitClipChange}
                    data-testid="nle-clip-fadeout"
                  />
                </div>
              </div>
              <div className="nle-field">
                <span className="nle-field-label">速度</span>
                <input
                  type="range" min={0.25} max={4} step={0.05} value={clipDraft.speed}
                  onChange={(e) => changeClipField({ speed: Number(e.target.value) })}
                  onMouseUp={commitClipChange} onTouchEnd={commitClipChange} onKeyUp={commitClipChange} onBlur={commitClipChange}
                  data-testid="nle-clip-speed"
                />
                <span className="nle-field-val">{clipDraft.speed.toFixed(2)}x</span>
              </div>
              <div className="nle-inline-actions">
                <button type="button" className="nle-btn nle-btn-sm" onClick={resetClipParams} disabled={busy === 'clip'} data-testid="nle-clip-reset">重置本段参数</button>
                <button type="button" className="nle-btn nle-btn-sm nle-btn-primary" onClick={() => clipDraft && void saveClipTransform(clipDraft)} disabled={busy === 'clip'} data-testid="nle-clip-save">
                  {busy === 'clip' ? '保存中…' : '保存片段参数'}
                </button>
              </div>
              <p className="nle-hint">参数实时保存到侧表，不改动原粗剪修订；滑杆拖动结束/失焦时提交。</p>
            </div>
          )}

          {/* Track item inspector */}
          {selection?.kind === 'item' && itemDraft && (
            <div className="nle-card" data-testid="nle-item-inspector">
              <div className="nle-card-head">
                <span className="nle-card-title" style={{ color: NLE_TRACK_META[itemDraft.trackKind].color }}>
                  {NLE_TRACK_META[itemDraft.trackKind].label} · 轨 {itemDraft.trackIndex}
                </span>
                <span className="nle-chip">{formatTimecode(itemDraft.startFrame, timeline.fpsNum, timeline.fpsDen)} → {formatTimecode(itemDraft.endFrame, timeline.fpsNum, timeline.fpsDen)}</span>
              </div>
              <NleItemMediaPreview projectId={projectId} fileId={itemDraft.mediaFileId} kind={itemDraft.mediaKind} label={itemDraft.label || '轨道素材'} />
              <div className="nle-field wide">
                <span className="nle-field-label">显示名称</span>
                <input className="nle-input" value={itemDraft.label} onChange={(e) => changeItemField({ label: e.target.value })} onBlur={commitItemChange} data-testid="nle-item-label" />
              </div>
              <div className="nle-field-row2">
                <div className="nle-field">
                  <span className="nle-field-label">起始帧</span>
                  <input type="number" className="nle-num" min={0} value={itemDraft.startFrame}
                    onChange={(e) => changeItemField({ startFrame: Math.max(0, Math.round(Number(e.target.value))) })}
                    onBlur={commitItemChange} data-testid="nle-item-start" />
                </div>
                <div className="nle-field">
                  <span className="nle-field-label">结束帧</span>
                  <input type="number" className="nle-num" min={1} value={itemDraft.endFrame}
                    onChange={(e) => changeItemField({ endFrame: Math.max(1, Math.round(Number(e.target.value))) })}
                    onBlur={commitItemChange} data-testid="nle-item-end" />
                </div>
              </div>
              <div className="nle-field">
                <span className="nle-field-label">音量</span>
                <input type="range" min={0} max={2} step={0.05} value={itemDraft.volume}
                  onChange={(e) => changeItemField({ volume: Number(e.target.value) })}
                  onMouseUp={commitItemChange} onTouchEnd={commitItemChange} onKeyUp={commitItemChange} onBlur={commitItemChange}
                  data-testid="nle-item-volume" />
                <span className="nle-field-val">{Math.round(itemDraft.volume * 100)}%</span>
              </div>
              <div className="nle-field">
                <span className="nle-field-label">速度</span>
                <input type="range" min={0.25} max={4} step={0.05} value={itemDraft.speed}
                  onChange={(e) => changeItemField({ speed: Number(e.target.value) })}
                  onMouseUp={commitItemChange} onTouchEnd={commitItemChange} onKeyUp={commitItemChange} onBlur={commitItemChange}
                  data-testid="nle-item-speed" />
                <span className="nle-field-val">{itemDraft.speed.toFixed(2)}x</span>
              </div>
              <label className="nle-checkbox">
                <input type="checkbox" checked={itemDraft.muted} onChange={(e) => { const next = { ...itemDraft, muted: e.target.checked }; const cur = timeline.items.find((i) => i.id === itemDraft.id); if (cur && JSON.stringify(cur) !== JSON.stringify(next)) pushHistory({ label: '轨道素材静音切换', undo: () => setItemDraft({ ...cur }), redo: () => setItemDraft({ ...next }) }); setItemDraft(next); void saveItem(next); }} data-testid="nle-item-muted" />
                静音
              </label>
              {itemDraft.trackKind === 'video_overlay' && (
                <>
                  <div className="nle-field">
                    <span className="nle-field-label">不透明度</span>
                    <input type="range" min={0} max={1} step={0.05} value={itemDraft.opacity}
                      onChange={(e) => changeItemField({ opacity: Number(e.target.value) })}
                      onMouseUp={commitItemChange} onTouchEnd={commitItemChange} onKeyUp={commitItemChange} onBlur={commitItemChange}
                      data-testid="nle-item-opacity" />
                    <span className="nle-field-val">{Math.round(itemDraft.opacity * 100)}%</span>
                  </div>
                  <div className="nle-field-row2">
                    <div className="nle-field">
                      <span className="nle-field-label">位置 X</span>
                      <input type="range" min={-1} max={1} step={0.02} value={itemDraft.posX}
                        onChange={(e) => changeItemField({ posX: Number(e.target.value) })}
                        onMouseUp={commitItemChange} onTouchEnd={commitItemChange} onKeyUp={commitItemChange} onBlur={commitItemChange}
                        data-testid="nle-item-posx" />
                      <span className="nle-field-val">{itemDraft.posX.toFixed(2)}</span>
                    </div>
                    <div className="nle-field">
                      <span className="nle-field-label">位置 Y</span>
                      <input type="range" min={-1} max={1} step={0.02} value={itemDraft.posY}
                        onChange={(e) => changeItemField({ posY: Number(e.target.value) })}
                        onMouseUp={commitItemChange} onTouchEnd={commitItemChange} onKeyUp={commitItemChange} onBlur={commitItemChange}
                        data-testid="nle-item-posy" />
                      <span className="nle-field-val">{itemDraft.posY.toFixed(2)}</span>
                    </div>
                  </div>
                  <div className="nle-field">
                    <span className="nle-field-label">宽度占比</span>
                    <input type="range" min={0.05} max={1} step={0.01} value={itemDraft.widthPct}
                      onChange={(e) => changeItemField({ widthPct: Number(e.target.value) })}
                      onMouseUp={commitItemChange} onTouchEnd={commitItemChange} onKeyUp={commitItemChange} onBlur={commitItemChange}
                      data-testid="nle-item-width" />
                    <span className="nle-field-val">{Math.round(itemDraft.widthPct * 100)}%</span>
                  </div>
                </>
              )}
              <div className="nle-field-row2">
                <div className="nle-field">
                  <span className="nle-field-label">淡入帧</span>
                  <input type="number" className="nle-num" min={0} value={itemDraft.fadeInFrames}
                    onChange={(e) => changeItemField({ fadeInFrames: Math.max(0, Math.round(Number(e.target.value))) })}
                    onBlur={commitItemChange} data-testid="nle-item-fadein" />
                </div>
                <div className="nle-field">
                  <span className="nle-field-label">淡出帧</span>
                  <input type="number" className="nle-num" min={0} value={itemDraft.fadeOutFrames}
                    onChange={(e) => changeItemField({ fadeOutFrames: Math.max(0, Math.round(Number(e.target.value))) })}
                    onBlur={commitItemChange} data-testid="nle-item-fadeout" />
                </div>
              </div>
              <div className="nle-inline-actions">
                <button type="button" className="nle-btn nle-btn-sm" onClick={resetItemParams} data-testid="nle-item-reset">重置</button>
                <button type="button" className="nle-btn nle-btn-sm nle-btn-primary" onClick={() => void saveItem(itemDraft)} disabled={busy === 'item'} data-testid="nle-item-save">
                  {busy === 'item' ? '保存中…' : '保存素材参数'}
                </button>
                <button type="button" className="nle-btn nle-btn-sm nle-btn-danger" onClick={() => void removeItem(itemDraft.id)} disabled={busy === 'item-delete'} data-testid="nle-item-delete">
                  {busy === 'item-delete' ? '删除中…' : '删除片段'}
                </button>
              </div>
              <p className="nle-hint">修改会实时保存到侧表（不改变原粗剪版本）；删除后其他轨道的素材保持不变。</p>
            </div>
          )}

          {/* Track quick toggles + add button */}
          <div className="nle-card">
            <div className="nle-card-head">
              <span className="nle-card-title">轨道素材</span>
              <button type="button" className="nle-btn nle-btn-sm" onClick={() => setAddingOpen((v) => !v)} data-testid="nle-toggle-add">
                {addingOpen ? '收起添加面板' : '＋ 添加素材'}
              </button>
            </div>
            {NLE_TRACK_KINDS.map((k) => (
              <div key={k} className="nle-card-sub" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="nle-color-dot" style={{ background: NLE_TRACK_META[k].color, width: 8, height: 8, borderRadius: '50%', display: 'inline-block' }} />
                <span style={{ flex: '1 1 auto' }}>{NLE_TRACK_META[k].label}</span>
                <span className="nle-chip">{groupedItems[k].length} 个</span>
              </div>
            ))}
          </div>

          {/* Mix & transition panel */}
          {mixDraft && (
            <div className="nle-card" data-testid="nle-mix-panel">
              <div className="nle-card-head">
                <span className="nle-card-title">混音与转场</span>
                <span className="nle-chip nle-chip-warn">导出时自动执行</span>
              </div>
              <label className="nle-checkbox">
                <input type="checkbox" checked={mixDraft.normalizeDialogue} onChange={(e) => { const next = { ...mixDraft, normalizeDialogue: e.target.checked }; setMixDraft(next); void saveMix(next); }} data-testid="nle-mix-normalize" />
                统一对白响度（loudnorm）
              </label>
              <div className="nle-field">
                <span className="nle-field-label">背景音乐音量</span>
                <input type="range" min={0} max={2} step={0.05} value={mixDraft.musicVolume}
                  onChange={(e) => changeMixField({ musicVolume: Number(e.target.value) })}
                  onMouseUp={commitMixChange} onTouchEnd={commitMixChange} onKeyUp={commitMixChange} onBlur={commitMixChange}
                  data-testid="nle-mix-music-volume" />
                <span className="nle-field-val">{Math.round(mixDraft.musicVolume * 100)}%</span>
              </div>
              <div className="nle-field-row2">
                <div className="nle-field">
                  <span className="nle-field-label">转场类型</span>
                  <select className="nle-select" value={mixDraft.transitionKind} onChange={(e) => { const next = { ...mixDraft, transitionKind: e.target.value as NleTrackMix['transitionKind'] }; setMixDraft(next); void saveMix(next); }} data-testid="nle-mix-transition-kind">
                    {(['none', 'fade', 'dissolve'] as const).map((k) => <option key={k} value={k}>{TRANSITION_LABELS[k]}</option>)}
                  </select>
                </div>
                <div className="nle-field">
                  <span className="nle-field-label">转场帧数</span>
                  <input type="number" className="nle-num" min={0} max={120} value={mixDraft.transitionFrames}
                    onChange={(e) => changeMixField({ transitionFrames: Math.max(0, Math.min(120, Math.round(Number(e.target.value)))) })}
                    onBlur={commitMixChange} data-testid="nle-mix-transition-frames" />
                </div>
              </div>
              <div className="nle-inline-actions">
                <button type="button" className="nle-btn nle-btn-sm nle-btn-primary" onClick={() => { commitMixChange(); }} disabled={busy === 'mix'} data-testid="nle-mix-save">
                  {busy === 'mix' ? '保存中…' : '保存混音设置'}
                </button>
                <span className="nle-hint">正式导出 MP4 时自动执行多轨混流（叠加画面 + 音量/淡入淡出 + 对白响度统一 + 音乐音量 + 转场）。</span>
              </div>
            </div>
          )}
        </aside>
      </div>
    </section>
  );
}
