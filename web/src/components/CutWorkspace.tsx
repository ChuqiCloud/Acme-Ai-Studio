import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import {
  clipDraftProblem, clipHeadline, clipsInputFromDrafts, cueDraftProblem, cueDraftsFromRevision, cuesInputFromDrafts,
  cuesAtFrame, cutSeconds, cutTimecode, DEFAULT_FPS_DEN, DEFAULT_FPS_NUM, draftFromRevision,
  draftFromMedia, draftFromShot, draftHeadline, draftLayout, effectiveDuration, layoutTotalFrames, manifestSummary, moveClip, revisionRows, shortageOf,
  type CueDraft, type CutClipDraft,
} from '../lib/timeline';
import { RenderPanel } from './RenderPanel';
import { ReviewPanel } from './ReviewPanel';
import { VideoReviewCenter } from './VideoReviewCenter';
import { useBlobUrl } from './MediaView';
import { MediaThumb } from './MediaThumb';
import { hasActiveVideoJobs } from '../lib/videoStudio';
import { useStudio as useStudioStore } from '../state/store';
import { useStudio } from '../state/store';
import type { CutRevision, MediaManifest, Shot } from '../lib/types';

/**
 * Rough cut workspace (task P3-08): ordered clip list with head/tail trims, explicit shortage
 * resolution, a subtitle track whose clip cues follow their clip, and an export panel offering
 * SRT and the media manifest for any saved revision. Saving always appends a new revision; old
 * snapshots stay readable and re-exportable.
 */

function errText(error: unknown): string {
  if (error instanceof ApiError) {
    const d = error.details as { code?: string; field?: string; shortageFrames?: number } | null;
    if (d?.code === 'CUT_CONFLICT') return '时间线在别处已更新，请先载入最新修订再保存（或重新载入）。';
    if (d?.code === 'CUT_SHORTAGE_UNRESOLVED') return '素材短缺 ' + (d?.shortageFrames ?? '?') + ' 帧：请选择定帧补足或缩短后再保存。';
    if (d?.code === 'CUT_TRIM_OUT_OF_RANGE') return '裁切范围超出镜头时长（' + error.message + '）。';
    if (d?.code === 'CANDIDATE_NOT_IN_SHOT') return '所选候选不属于这个镜头。';
    if (d?.code === 'CANDIDATE_NOT_READY') return '所选候选尚未生成完成，不能用于粗剪。';
    if (d?.code === 'CUT_CUE_CLIP_NOT_FOUND') return '字幕引用的片段不在当前序列里。';
    if (d?.code === 'CUT_CUE_OUT_OF_RANGE') return '字幕超出了片段或序列的时长。';
    if (d?.code === 'CUT_SHOT_NOT_FOUND') return '剪辑引用了不在本项目的镜头。';
    if (d?.code === 'CUT_MEDIA_INVALID') return '所选素材不是本项目可入剪的图片或视频素材。';
    return error.message;
  }
  return error instanceof Error ? error.message : '操作失败';
}

function initialDrafts(revision: CutRevision, shotDurations?: Map<string, number>): CutClipDraft[] {
  return draftFromRevision(revision, shotDurations);
}

/**
 * The editor state is local until saved. When the server's latest revision changes (e.g. after
 * a save), the drafts are rebuilt from that revision.
 */

function CleanVideoThumb({ projectId, fileId, posterFileId }: { projectId: string; fileId: string; posterFileId?: string | null }): JSX.Element {
  const poster = useBlobUrl(projectId, posterFileId ?? null);
  const vid = useBlobUrl(projectId, posterFileId ? null : fileId);
  if (poster.url) return <img src={poster.url} alt="视频首帧" className="cutlib-thumb-img" loading="lazy" />;
  if (vid.url) return <video src={vid.url} className="cutlib-video-clean" muted playsInline preload="metadata" />;
  return <div className="cutlib-thumb-fallback">视频片段</div>;
}

function CutPreviewStage({
  projectId, currentDraft, fileId, isVideo, scrubFrame, inFrame, fpsNum, fpsDen, totalFrames, onScrubChange, cues,
}: {
  projectId: string;
  currentDraft: CutClipDraft | null;
  fileId: string | null;
  isVideo: boolean;
  scrubFrame: number;
  inFrame: number;
  fpsNum: number;
  fpsDen: number;
  totalFrames: number;
  onScrubChange: (frame: number) => void;
  cues: Array<{ id: string; text: string }>;
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const { url, failed } = useBlobUrl(projectId, fileId);

  useEffect(() => { setPlaying(false); }, [currentDraft?.key]);

  const seekToFrame = (targetFrame: number) => {
    onScrubChange(Math.max(0, Math.min(Math.max(0, totalFrames - 1), targetFrame)));
    const el = videoRef.current;
    if (el && isVideo) {
      const localSec = Math.max(0, targetFrame - inFrame) * fpsDen / fpsNum;
      try { el.currentTime = localSec; } catch { /* metadata pending */ }
    }
  };

  const togglePlay = () => {
    if (isVideo && videoRef.current) {
      if (videoRef.current.paused) void videoRef.current.play().catch(() => undefined);
      else videoRef.current.pause();
      return;
    }
    setPlaying((p) => !p);
  };

  useEffect(() => {
    if (!playing || isVideo || !currentDraft) return undefined;
    const intervalMs = Math.max(25, Math.round(500 * fpsDen / fpsNum));
    const timer = window.setInterval(() => {
      const next = scrubFrame + Math.max(1, Math.round(0.5 * fpsNum / fpsDen));
      if (next >= inFrame + (currentDraft.outFrame - currentDraft.inFrame) || next >= totalFrames) {
        setPlaying(false);
        return;
      }
      onScrubChange(next);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [playing, isVideo, currentDraft, scrubFrame, fpsNum, fpsDen, inFrame, totalFrames, onScrubChange]);

  return (
    <div className="cutscreen" aria-label="预演画面">
      <div className="cutscreenframe cutscreenplayer">
        {currentDraft === null ? (
          <span className="emptyshot">尚未加入片段到时间线</span>
        ) : failed ? (
          <span className="emptyshot">媒体加载失败</span>
        ) : !fileId ? (
          <span className="emptyshot">{currentDraft.title || '当前片段尚未绑定媒体文件（占位片段）'}</span>
        ) : !url ? (
          <span className="emptyshot">正在载入片段…</span>
        ) : isVideo ? (
          <video
            key={currentDraft.key + '-' + fileId}
            ref={videoRef}
            src={url}
            className="cutscreen-video-real"
            controls
            playsInline
            preload="metadata"
            data-testid="cut-preview-video"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => {
              const cur = (e.target as HTMLVideoElement).currentTime;
              onScrubChange(Math.min(totalFrames - 1, inFrame + Math.round(cur * fpsNum / fpsDen)));
            }}
          />
        ) : (
          <img src={url} alt="预演画面" className="cutscreen-img-real" />
        )}
        <div className="cutcue-overlay">
          {cues.map((c) => <span key={c.id} className="cutsubtitle">{c.text}</span>)}
        </div>
        <div className="cutscreen-badge">
          {currentDraft ? ('第 ' + currentDraft.shotNo + ' 镜 · ' + currentDraft.title) : '序列起点'}
        </div>
      </div>
      <div className="cutscrub">
        <button type="button" className="flat cut-play-btn" disabled={!currentDraft || !fileId} onClick={togglePlay} data-testid="cut-play-btn">
          {playing ? '暂停' : '▶ 播放'}
        </button>
        <input type="range" min={0} max={Math.max(0, totalFrames - 1)} value={Math.min(scrubFrame, Math.max(0, totalFrames - 1))} aria-label="拖动查看帧" onChange={(e) => seekToFrame(Number(e.target.value))} />
        <span className="cutclock">{cutTimecode(scrubFrame, fpsNum, fpsDen)} / {cutTimecode(totalFrames, fpsNum, fpsDen)}</span>
      </div>
    </div>
  );
}

export function CutWorkspace({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const notice = useStudio((state) => state.notice);
  const setNotice = useStudio((state) => state.setNotice);

  const cut = useQuery({ queryKey: ['cut', projectId], queryFn: async () => api.cutState(projectId) });
  const shots = useQuery({ queryKey: ['shots', projectId], queryFn: async () => api.shots(projectId) });
  const shotDurationsRef = useRef<Map<string, number>>(new Map());
  const mediaObjects = useQuery({ queryKey: ['cut-media-objects', projectId], queryFn: async () => api.mediaObjects(projectId) });
  const videoTakes = useQuery({
    queryKey: ['video-takes', projectId],
    queryFn: async () => api.videoTakes(projectId),
    refetchInterval: (q) => hasActiveVideoJobs(q.state.data?.takes ?? []) ? 3000 : false,
  });
  const proShotsForMap = useQuery({ queryKey: ['pro-shots', projectId], queryFn: async () => api.proShots(projectId) });
  const candidateFileMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of proShotsForMap.data?.shots ?? []) for (const c of s.candidates) if (c.fileId) m.set(c.id, c.fileId);
    return m;
  }, [proShotsForMap.data]);
  const requestChatPrompt = useStudioStore((st) => st.requestChatPrompt);
  const [mediaFilter, setMediaFilter] = useState<'video' | 'image' | 'all'>('video');
  const [drafts, setDrafts] = useState<CutClipDraft[]>([]);
  const [cues, setCues] = useState<CueDraft[]>([]);
  const [note, setNote] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [scrubFrame, setScrubFrame] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<MediaManifest | null>(null);
  const [cueScope, setCueScope] = useState<'clip' | 'sequence'>('clip');
  const [cueText, setCueText] = useState('');
  const [cueStart, setCueStart] = useState(0);
  const [cueEnd, setCueEnd] = useState(Math.min(50, 50));
  const [cueClipKey, setCueClipKey] = useState<string | null>(null);
  const [addShotKey, setAddShotKey] = useState('');
  const loadedRevisionNo = useRef<number | null>(null);
  const keySeed = useRef(0);
  const nextKey = () => 'k' + (keySeed.current += 1);

  const latest = cut.data?.revision ?? null;

  // Adopt the latest saved revision as the editing baseline on first load and after each save.
  useEffect(() => {
    if (cut.data === undefined) return;
    const rev = cut.data.revision;
    if (rev === null) {
      if (loadedRevisionNo.current !== 0) { loadedRevisionNo.current = 0; setDrafts([]); setCues([]); }
      return;
    }
    if (loadedRevisionNo.current === rev.revisionNo) return;
    loadedRevisionNo.current = rev.revisionNo;
    const sm = new Map<string, number>();
    for (const s of shots.data?.shots ?? []) sm.set(s.id, s.durationFrames);
    shotDurationsRef.current = sm;
    setDrafts(initialDrafts(rev, sm.size > 0 ? sm : undefined));
    setCues(cueDraftsFromRevision(rev));
    setScrubFrame(0);
    setError(null);
  }, [cut.data, shots.data]);

  const revision = useMemo<CutRevision | null>(() => latest, [latest]);
  const displayedRevision = revision;
  const fpsNum = displayedRevision?.fpsNum ?? DEFAULT_FPS_NUM;
  const fpsDen = displayedRevision?.fpsDen ?? DEFAULT_FPS_DEN;
  const totalFrames = layoutTotalFrames(drafts);
  const layout = draftLayout(drafts);
  const selected = drafts.find((d) => d.key === selectedKey) ?? drafts[0] ?? null;
  const projectShots: Shot[] = shots.data?.shots ?? [];
  const layoutOf = (key: string) => layout.find((row) => row.key === key);
  const clipForFrame = (frame: number) => layout.find((row) => frame >= row.targetIn && frame < row.targetOut) ?? null;
  const currentClip = clipForFrame(scrubFrame);
  const currentDraft = currentClip === null ? null : drafts.find((d) => d.key === currentClip.key) ?? null;
  const setGlobalFocus = useStudio((s) => s.setFocus);
  useEffect(() => {
    const sec = (scrubFrame * fpsDen) / Math.max(1, fpsNum);
    const shotRef = currentDraft?.shotId ? projectShots.find((s) => s.id === currentDraft.shotId) : undefined;
    setGlobalFocus({
      timecodeSeconds: Math.round(sec * 100) / 100,
      ...(shotRef ? { shotIds: [shotRef.id], shotLabels: ['第 ' + shotRef.shotNo + ' 镜' + (shotRef.title ? '·' + shotRef.title : '')] } : {}),
    });
  }, [scrubFrame, fpsDen, fpsNum, currentDraft?.shotId, currentDraft?.key, projectShots.length, setGlobalFocus]);

  // Draft cues resolve against the current draft layout so unsaved edits preview immediately.
  const visibleCues = useMemo(() => {
    const out: Array<{ id: string; scope: 'clip' | 'sequence'; startFrame: number; endFrame: number; text: string; followsOrder: number | null; anchorLabel: string }> = [];
    for (const cue of cues) {
      if (cue.scope === 'clip') {
        const row = cue.clipKey === undefined ? undefined : layout.find((r) => r.key === cue.clipKey);
        if (row === undefined) continue;
        out.push({ id: cue.key, scope: 'clip', startFrame: row.targetIn + cue.startFrame, endFrame: row.targetIn + cue.endFrame, text: cue.text, followsOrder: row.order, anchorLabel: '随第 ' + row.order + ' 段' });
      } else {
        out.push({ id: cue.key, scope: 'sequence', startFrame: cue.startFrame, endFrame: cue.endFrame, text: cue.text, followsOrder: null, anchorLabel: '序列绝对时间' });
      }
    }
    return out.sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  }, [cues, layout]);
  const cuesNow = cuesAtFrame(visibleCues, scrubFrame);

  // When the timeline shrinks (clips removed), keep the scrub head inside the new sequence.
  useEffect(() => {
    if (scrubFrame >= totalFrames && totalFrames > 0) setScrubFrame(Math.max(0, totalFrames - 1));
  }, [totalFrames, scrubFrame]);

  async function refresh(): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: ['cut', projectId] });
  }

  function patchDraft(key: string, patch: Partial<CutClipDraft>): void {
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)));
    setManifest(null);
  }

  function addClip(): void {
    const shot = projectShots.find((s) => s.id === addShotKey);
    if (shot === undefined) return;
    const key = nextKey();
    setDrafts((prev) => [...prev, draftFromShot(shot, key)]);
    setSelectedKey(key);
    setAddShotKey('');
    setManifest(null);
  }

  function addSpecificMediaToTimeline(moId: string, where: 'end' | 'afterSelected' = 'end'): void {
    const mo = (mediaObjects.data?.mediaObjects ?? []).find((m) => m.id === moId);
    if (mo === undefined || (mo.kind !== 'video' && mo.kind !== 'image')) return;
    const kind: 'video' | 'image' = mo.kind;
    const ownerShot = projectShots.find((s) => s.id === (selected?.shotId ?? addShotKey)) ?? projectShots[0];
    if (ownerShot === undefined) { setError('请先在「编剧」或对话里创建分镜，再把素材放入时间线。'); return; }
    const key = nextKey();
    const draft = draftFromMedia(ownerShot, {
      id: mo.id, kind, durationMs: mo.durationMs,
      label: (kind === 'video' ? '视频 ' : '图片 ') + (mo.name ? mo.name.slice(0, 12) : mo.id.slice(0, 8)),
    }, key, fpsNum, fpsDen);
    setDrafts((prev) => {
      if (where === 'afterSelected' && selected !== null) {
        const idx = prev.findIndex((d) => d.key === selected.key);
        if (idx >= 0) { const next = [...prev]; next.splice(idx + 1, 0, draft); return next; }
      }
      return [...prev, draft];
    });
    setSelectedKey(key);
    setManifest(null);
    setNotice('已把' + (kind === 'video' ? '视频素材' : '图片素材') + '加入编辑草稿，记得点击右侧「保存为新修订」');
  }

  function removeClip(key: string): void {
    setDrafts(drafts.filter((d) => d.key !== key));
    setCues(cues.filter((c) => c.scope === 'sequence' || c.clipKey !== key));
    setManifest(null);
  }

  function move(key: string, delta: number): void {
    const index = drafts.findIndex((d) => d.key === key);
    if (index < 0) return;
    setDrafts(moveClip(drafts, index, delta));
    setManifest(null);
  }

  function addCue(): void {
    const problem = cueDraftProblem({ scope: cueScope, clipKey: cueScope === 'clip' ? cueClipKey : null, startFrame: cueStart, endFrame: cueEnd, text: cueText }, drafts, totalFrames);
    if (problem !== null) { setError(problem); return; }
    const key = nextKey();
    setCues((prev) => [...prev, {
      key, scope: cueScope, ...(cueScope === 'clip' && cueClipKey !== null ? { clipKey: cueClipKey } : {}),
      startFrame: cueStart, endFrame: cueEnd, text: cueText.trim(),
    }]);
    setCueText('');
    setError(null);
    setManifest(null);
  }

  function removeCue(key: string): void {
    setCues((prev) => prev.filter((c) => c.key !== key));
    setManifest(null);
  }

  const firstProblem = drafts.map(clipDraftProblem).find((p) => p !== null) ?? null;

  async function save(): Promise<void> {
    if (drafts.length === 0) { setError('至少需要一段才能保存粗剪修订。'); return; }
    if (firstProblem !== null) { setError(firstProblem); return; }
    setBusy(true);
    setError(null);
    try {
      const created = await api.createCutRevision(projectId, {
        parentRevisionId: latest?.id ?? null,
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
        fpsNum, fpsDen,
        clips: clipsInputFromDrafts(drafts),
        cues: cuesInputFromDrafts(cues),
      });
      setNote('');
      loadedRevisionNo.current = created.revisionNo;
      setDrafts(initialDrafts(created));
      setCues(cueDraftsFromRevision(created));
      setNotice('粗剪 R' + created.revisionNo + ' 已保存：' + created.clips.length + ' 段 · ' + created.totalFrames + ' 帧（' + cutSeconds(created.totalFrames, created.fpsNum, created.fpsDen) + '）· ' + created.cues.length + ' 条字幕');
      await refresh();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  }

  async function downloadSrt(revisionId: string, revisionNo: number): Promise<void> {
    setError(null);
    try {
      const text = await api.cutSrt(projectId, revisionId);
      const url = URL.createObjectURL(new Blob([text], { type: 'application/x-subrip;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url; a.download = 'cut-r' + revisionNo + '.srt';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
      setNotice('已导出 R' + revisionNo + ' 的 SRT（按当前剪辑顺序解析字幕，时间在服务端由整数帧换算）。');
    } catch (caught) {
      setError(errText(caught));
    }
  }

  async function loadManifest(revisionId: string): Promise<void> {
    setError(null);
    try {
      const m = await api.cutManifest(projectId, revisionId);
      setManifest(m);
    } catch (caught) {
      setError(errText(caught));
    }
  }

  if (cut.isLoading) return <div className="cutworkspace"><p className="empty">正在载入粗剪时间线…</p></div>;
  if (cut.isError) return <div className="cutworkspace"><p className="error" role="alert">{errText(cut.error)}</p></div>;

  const rows = revisionRows(cut.data?.revisions ?? []);

  return (
    <div className="cutworkspace">
      <header className="schead">
        <div>
          <h2>视频编辑 <small>素材库 · 时间线 · 裁头尾 · 字幕 · 成片导出</small></h2>
          <p className="hint">
            {displayedRevision === null
              ? '尚未保存粗剪修订。加入镜头、调整顺序后保存第一版。'
              : '当前第 R' + displayedRevision.revisionNo + ' 版 · ' + displayedRevision.clips.length + ' 段 · ' + cutSeconds(displayedRevision.totalFrames, fpsNum, fpsDen) + ' · ' + displayedRevision.cues.length + ' 条字幕'}
            {drafts.length > 0 ? ' · 正在编辑 ' + drafts.length + ' 段 / ' + totalFrames + ' 帧（' + cutSeconds(totalFrames, fpsNum, fpsDen) + '）' : ''}
          </p>
        </div>
        <div className="scheadctl">
          <button type="button" className="solid" data-testid="cut-open-nle" onClick={() => useStudioStore.getState().setPanel('nle')}>多轨剪辑 →</button>
          <button type="button" className="flat" onClick={() => useStudioStore.getState().setPanel('compare')}>多模型对比</button>
          <button type="button" className="flat" onClick={() => { void refresh(); void queryClient.invalidateQueries({ queryKey: ['video-takes', projectId] }); }}>刷新</button>
          <button type="button" className="flat cut-ai-btn" data-testid="ai-edit-cut-btn" onClick={() => requestChatPrompt('请查看当前项目的分镜与已生成的视频素材，帮我生成一版粗剪时间线（调用 create_rough_cut，优先使用已生成的视频镜头），完成后简要说明剪辑结构与总时长。', true)}>✦ 让 AI 帮我剪一版</button>
        </div>
      </header>
      {notice === null ? null : (
        <p className="notice" role="status">
          {notice}
          <button type="button" className="link" onClick={() => setNotice(null)}>知道了</button>
        </p>
      )}
      {error === null ? null : <p className="error" role="alert">{error}</p>}

      <section className="cutmedialib cutmedialib-top" data-testid="cut-media-library" aria-label="项目视频与首帧素材库">
        <header className="problockhead"><b>项目素材库</b><small>视频与首帧缩略图一览 · 点「＋ 加入末尾」放入时间线</small></header>
            <div className="cutmedialib-head">
              <div className="cutmedialib-tabs" role="tablist" aria-label="素材类型筛选">
                <button type="button" role="tab" aria-selected={mediaFilter === 'video'} className={mediaFilter === 'video' ? 'on' : ''} onClick={() => setMediaFilter('video')}>视频素材</button>
                <button type="button" role="tab" aria-selected={mediaFilter === 'image'} className={mediaFilter === 'image' ? 'on' : ''} onClick={() => setMediaFilter('image')}>首帧/图片</button>
                <button type="button" role="tab" aria-selected={mediaFilter === 'all'} className={mediaFilter === 'all' ? 'on' : ''} onClick={() => setMediaFilter('all')}>全部</button>
              </div>
              {latest !== null ? <button type="button" className="flat cutlib-btn" onClick={() => { loadedRevisionNo.current = latest.revisionNo; setDrafts(initialDrafts(latest)); setCues(cueDraftsFromRevision(latest)); setManifest(null); }}>还原 R{latest.revisionNo}</button> : null}
            </div>
            {(() => {
              const allMos = (mediaObjects.data?.mediaObjects ?? []).filter((m) => (m.kind === 'video' || m.kind === 'image') && (mediaFilter === 'all' || m.kind === mediaFilter));
              const byId = new Map(allMos.map((m) => [m.id, m]));
              const takeCards = mediaFilter === 'image' ? [] : (videoTakes.data?.takes ?? []).filter((t) => t.phase === 'succeeded' && t.mediaObjectId && byId.has(t.mediaObjectId));
              const takeMoIds = new Set(takeCards.map((t) => t.mediaObjectId));
              const restMos = allMos.filter((m) => !takeMoIds.has(m.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
              const totalCards = takeCards.length + restMos.length;
              return totalCards === 0 ? (
                <p className="hint cutlib-empty">暂无{mediaFilter === 'video' ? '视频' : mediaFilter === 'image' ? '图片' : ''}素材。去「视频制作」生成镜头视频，或在「对话」里让 Agent 生图/生视频。</p>
              ) : (
                <div className="cutlib-grid">
                  {takeCards.map((t, idx) => {
                    const mo = byId.get(t.mediaObjectId!)!;
                    return (
                      <div key={'take-' + t.jobId} className="cutlib-card" data-media-id={mo.id}>
                        <div className="cutlib-thumb">
                          <CleanVideoThumb projectId={projectId} fileId={mo.fileId} posterFileId={t.firstFrameFileId} />
                          <span className="cutlib-badge">#{idx + 1} · {t.durationSeconds}s</span>
                        </div>
                        <div className="cutlib-info">
                          <b title={t.prompt}>{t.model || '镜头视频'}</b>
                          <small>{t.shotId ? '镜头视频素材' : '项目视频素材'} · {t.durationSeconds}s</small>
                          <div className="cutlib-actions">
                            <button type="button" className="solid cutlib-add" data-testid={'add-media-' + mo.id} onClick={() => addSpecificMediaToTimeline(mo.id, 'end')}>＋ 加入末尾</button>
                            <button type="button" className="flat cutlib-add" disabled={selected === null} onClick={() => addSpecificMediaToTimeline(mo.id, 'afterSelected')}>插到当前后</button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {restMos.map((mo) => (
                    <div key={mo.id} className="cutlib-card" data-media-id={mo.id}>
                      <div className="cutlib-thumb">
                        {mo.kind === 'video'
                          ? <CleanVideoThumb projectId={projectId} fileId={mo.fileId} />
                          : <MediaThumb projectId={projectId} fileId={mo.fileId} alt={mo.name || '图片素材'} />}
                        <span className="cutlib-badge">{mo.kind === 'video' ? '视频' + (mo.durationMs ? ' · ' + (mo.durationMs / 1000).toFixed(1) + 's' : '') : '图片'}</span>
                      </div>
                      <div className="cutlib-info">
                        <b title={mo.name || mo.id}>{mo.name || (mo.kind === 'video' ? '视频素材' : '图片素材')}</b>
                        <small>{mo.id.slice(0, 8)}</small>
                        <div className="cutlib-actions">
                          <button type="button" className="solid cutlib-add" onClick={() => addSpecificMediaToTimeline(mo.id, 'end')}>＋ 加入末尾</button>
                          <button type="button" className="flat cutlib-add" disabled={selected === null} onClick={() => addSpecificMediaToTimeline(mo.id, 'afterSelected')}>插到当前后</button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
      </section>

      <div className="cutgrid">
        <section className="cutclips" aria-label="剪辑顺序">
          <header className="problockhead"><b>剪辑顺序</b><small>{drafts.length} 段 · {totalFrames} 帧</small></header>
          {drafts.length === 0 ? (
            <div className="cut-empty-cta" data-testid="cut-empty-cta">
              <p className="empty" style={{ margin: 0 }}>{projectShots.length === 0 ? '这个项目还没有分镜，暂时不能粗剪。' : (mediaObjects.data?.mediaObjects?.length ?? 0) === 0 ? '还没有可剪辑的视频或首帧素材，分镜已就绪。' : '时间线还是空的，可以一键把分镜按剧本顺序加入时间线，或到素材库挑片段。'}</p>
              <div className="cut-empty-btns">
                {projectShots.length > 0 ? (
                  <button type="button" className="solid" onClick={() => {
                    const created = projectShots.slice().sort((a, b) => a.shotNo - b.shotNo).map((s) => { const k = nextKey(); return { k, d: draftFromShot(s, k) }; });
                    setDrafts(created.map((x) => x.d));
                    if (created[0]) setSelectedKey(created[0].k);
                    setManifest(null);
                  }} data-testid="cut-add-all-shots">一键加入全部 {projectShots.length} 个分镜</button>
                ) : null}
                <button type="button" className="flat" onClick={() => useStudio.getState().setPanel('pro')}>{projectShots.length === 0 ? '去编剧/制作页建分镜' : '去视频制作生成镜头 →'}</button>
              </div>
            </div>
          ) : null}
          <ol className="cutlist">
            {drafts.map((draft, index) => {
              const row = layoutOf(draft.key);
              const shortage = shortageOf(draft);
              const problem = clipDraftProblem(draft);
              return (
                <li key={draft.key}>
                  <div className={'cutrow' + (selected !== null && selected.key === draft.key ? ' on' : '')}>
                    <button type="button" className="cutpick" aria-pressed={selected?.key === draft.key} aria-label={'选择第 ' + (index + 1) + ' 段 ' + draftHeadline(draft)} onClick={() => setSelectedKey(draft.key)}>
                      <span className="cuttag">#{index + 1}</span>
                      <b>{draftHeadline(draft)}</b>
                      <small>
                        {'镜号 ' + String(draft.shotNo).padStart(2, '0') + ' · 源 ' + draft.inFrame + '–' + draft.outFrame + ' (' + (draft.outFrame - draft.inFrame) + 'f) → 目标 ' + effectiveDuration(draft) + 'f'}
                        {draft.candidateId !== null ? ' · 已有候选' : draft.mediaObjectId != null ? ' · ' + (draft.sourceKind === 'video' ? '视频素材（保留原声）' : '图片素材') : ''}
                      </small>
                    </button>
                    <span className="cutrowctl">
                      <button type="button" className="flat" aria-label="上移" disabled={index === 0} onClick={() => move(draft.key, -1)}>↑</button>
                      <button type="button" className="flat" aria-label="下移" disabled={index === drafts.length - 1} onClick={() => move(draft.key, 1)}>↓</button>
                      <button type="button" className="flat" aria-label="移除片段" onClick={() => removeClip(draft.key)}>移除</button>
                    </span>
                  </div>
                  {row === undefined ? null : (
                    <div className="cutrowmeta">
                      <small>时间线位置 {cutTimecode(row.targetIn, fpsNum, fpsDen)} – {cutTimecode(row.targetOut, fpsNum, fpsDen)}（第 {row.order} 位）</small>
                      {shortage > 0 ? (
                        <span className={'chip ' + (draft.shortageAction === null ? 'bad' : 'blue')}>
                          {'素材短缺 ' + shortage + ' 帧'}
                          {draft.shortageAction === null ? ' · 待定' : draft.shortageAction === 'hold' ? ' · 定帧补足' : ' · 已缩短'}
                        </span>
                      ) : null}
                      {problem !== null ? <span className="error-inline">{problem}</span> : null}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          <div className="cutadd">
            <select aria-label="选择镜头加入" value={addShotKey} onChange={(e) => setAddShotKey(e.target.value)}>
              <option value="">选择镜头…</option>
              {projectShots.map((s) => <option key={s.id} value={s.id}>{String(s.shotNo).padStart(2, '0') + ' ' + s.title}</option>)}
            </select>
            <button type="button" className="flat" disabled={addShotKey === ''} onClick={addClip}>加入时间线</button>
          </div>
        </section>

        <section className="cutmain">
          <CutPreviewStage
            projectId={projectId}
            currentDraft={currentDraft}
            fileId={(() => {
              if (!currentDraft) return null;
              if (currentDraft.mediaObjectId) {
                const mo = (mediaObjects.data?.mediaObjects ?? []).find((m) => m.id === currentDraft.mediaObjectId);
                if (mo) return mo.fileId;
              }
              if (currentDraft.candidateId) return candidateFileMap.get(currentDraft.candidateId) ?? null;
              return null;
            })()}
            isVideo={currentDraft?.mediaObjectId != null ? (mediaObjects.data?.mediaObjects ?? []).find((m) => m.id === currentDraft.mediaObjectId)?.kind === 'video' : false}
            scrubFrame={scrubFrame}
            inFrame={currentClip?.targetIn ?? 0}
            fpsNum={fpsNum}
            fpsDen={fpsDen}
            totalFrames={totalFrames}
            onScrubChange={setScrubFrame}
            cues={cuesNow}
          />
          <div className="cutstrip" aria-label="时间线片段条">
            {layout.map((row) => {
              const d = drafts.find((x) => x.key === row.key);
              if (d === undefined) return null;
              const active = scrubFrame >= row.targetIn && scrubFrame < row.targetOut;
              return (
                <button key={row.key} type="button" className={'cutstripseg' + (active ? ' on' : '')} style={{ flexGrow: Math.max(1, row.duration) }} title={'第 ' + row.order + ' 段 ' + clipHeadline(d)} onClick={() => { setScrubFrame(row.targetIn); setSelectedKey(d.key); }}>
                  <span>#{row.order}</span>
                  <b>{clipHeadline(d)}</b>
                  <small>{row.duration}f</small>
                </button>
              );
            })}
          </div>

          {selected === null ? null : (
            <div className="cuttrim" aria-label="裁头尾">
              <header className="problockhead"><b>裁头尾 · {clipHeadline(selected)}</b><small>源长度 {selected.sourceFrames} 帧</small></header>
              <div className="cutfields">
                <label>源入点（帧）<input type="number" min={0} max={selected.sourceFrames - 1} value={selected.inFrame} onChange={(e) => patchDraft(selected.key, { inFrame: Number(e.target.value) })} /></label>
                <label>源出点（帧）<input type="number" min={1} max={selected.sourceFrames} value={selected.outFrame} onChange={(e) => patchDraft(selected.key, { outFrame: Number(e.target.value) })} /></label>
                <label>目标时长（帧）<input type="number" min={1} value={selected.durationFrames} onChange={(e) => patchDraft(selected.key, { durationFrames: Number(e.target.value) })} /></label>
              </div>
              <p className="hint">
                镜号 {String(selected.shotNo).padStart(2, '0')} 保持固定，在时间线上的位次由上下按钮调整；裁切只影响本段在时间线上的入出点。
                {selected.outFrame - selected.inFrame < selected.durationFrames ? ' 当前源范围比目标时长少 ' + shortageOf(selected) + ' 帧。' : ''}
              </p>
              {shortageOf(selected) > 0 ? (
                <div className="cutshortage" role="group" aria-label="素材短缺处理">
                  <span className="error-inline">素材短缺 {shortageOf(selected)} 帧，请选择处理方式（不会自动变速或无声延长）：</span>
                  <button type="button" className={'flat' + (selected.shortageAction === 'hold' ? ' on' : '')} aria-pressed={selected.shortageAction === 'hold'} onClick={() => patchDraft(selected.key, { shortageAction: 'hold' })}>定帧补足（末帧保持 {shortageOf(selected)} 帧）</button>
                  <button type="button" className={'flat' + (selected.shortageAction === 'shorten' ? ' on' : '')} aria-pressed={selected.shortageAction === 'shorten'} onClick={() => patchDraft(selected.key, { shortageAction: 'shorten' })}>缩短到 {selected.sourceFrames} 帧</button>
                </div>
              ) : null}
            </div>
          )}

          <div className="cutcues" aria-label="字幕轨">
            <header className="problockhead"><b>字幕轨</b><small>{cues.length} 条（随片段或绝对时间）</small></header>
            <ol className="cuelist">
              {cues.map((cue, index) => (
                <li key={cue.key} className="cuerow">
                  <span className="cuerange">{cue.startFrame}–{cue.endFrame}f · {cue.scope === 'clip' ? '随片段 ' + (cue.clipKey ?? '?') : '序列绝对时间'}</span>
                  <span className="cuerowtext">{cue.text}</span>
                  <button type="button" className="flat" aria-label={'删除字幕 ' + (index + 1)} onClick={() => removeCue(cue.key)}>删除</button>
                </li>
              ))}
              {cues.length === 0 ? <li className="muted small">还没有字幕。可以给某个片段加相对时间字幕（跟随片段移动），或给序列加绝对时间字幕。</li> : null}
            </ol>
            <div className="cutcueform">
              <select aria-label="字幕类型" value={cueScope} onChange={(e) => setCueScope(e.target.value as 'clip' | 'sequence')}>
                <option value="clip">随片段</option>
                <option value="sequence">序列绝对时间</option>
              </select>
              {cueScope === 'clip' ? (
                <select aria-label="跟随片段" value={cueClipKey ?? ''} onChange={(e) => setCueClipKey(e.target.value === '' ? null : e.target.value)}>
                  <option value="">选择片段…</option>
                  {drafts.map((d, i) => <option key={d.key} value={d.key}>#{i + 1} {clipHeadline(d)}</option>)}
                </select>
              ) : null}
              <label>起（帧）<input type="number" min={0} value={cueStart} onChange={(e) => setCueStart(Number(e.target.value))} /></label>
              <label>止（帧）<input type="number" min={1} value={cueEnd} onChange={(e) => setCueEnd(Number(e.target.value))} /></label>
              <input type="text" className="cutcuetext" aria-label="字幕文字" maxLength={500} placeholder="一行字幕文字" value={cueText} onChange={(e) => setCueText(e.target.value)} />
              <button type="button" className="flat" onClick={addCue}>添加字幕</button>
            </div>
          </div>
        </section>

        <aside className="cutside">
          <div className="cutsave">
            <header className="problockhead"><b>保存修订</b></header>
            <p className="hint">每次保存追加新修订，旧修订与旧导出不受影响。</p>
            <label>修订备注<input type="text" maxLength={500} placeholder="例如：缩短旁白、换顺序" value={note} onChange={(e) => setNote(e.target.value)} /></label>
            <button type="button" className="solid" disabled={busy || drafts.length === 0} onClick={() => void save()}>{busy ? '正在保存…' : '保存为新修订 R' + ((latest?.revisionNo ?? 0) + 1)}</button>
            {firstProblem !== null ? <p className="error-inline" role="alert">{firstProblem}</p> : null}
          </div>

          <div className="cuthistory">
            <header className="problockhead"><b>修订历史</b><small>{rows.length} 版</small></header>
            <ol className="cuthistorylist">
              {rows.map((row) => (
                <li key={row.id} className={row.isLatest ? 'on' : ''}>
                  <div className="cuthistoryhead">
                    <b>R{row.revisionNo}</b>
                    <small>{row.label}{row.note.length > 0 ? ' · ' + row.note : ''}</small>
                  </div>
                  <div className="cuthistoryctl">
                    <button type="button" className="flat" aria-label={'导出 R' + row.revisionNo + ' 的 SRT'} onClick={() => void downloadSrt(row.id, row.revisionNo)}>下载 SRT</button>
                    <button type="button" className="flat" aria-label={'查看 R' + row.revisionNo + ' 的媒体清单'} onClick={() => void loadManifest(row.id)}>媒体清单</button>
                  </div>
                </li>
              ))}
              {rows.length === 0 ? <li className="muted small">保存第一版后可以在这里回看旧修订并导出。</li> : null}
            </ol>
          </div>

          {manifest === null ? null : (
            <div className="cutmanifest" aria-label="媒体清单">
              <header className="problockhead"><b>媒体清单 R{manifest.revisionNo}</b><small>{manifestSummary(manifest)}</small></header>
              <ol className="cutmanifestlist">
                {manifest.clips.map((c) => (
                  <li key={c.clipOrder}>
                    <b>#{c.clipOrder} {String(c.shotNo).padStart(2, '0')} {c.title}</b>
                    <small>源 {c.sourceInFrame}–{c.sourceOutFrame}f{c.holdFrames > 0 ? ' + 定帧 ' + c.holdFrames + 'f' : ''} · 目标 {c.durationFrames}f · {c.fileId === null ? '无媒体文件（占位）' : c.fileId}</small>
                    {c.checksum === null ? null : <small>校验 {c.checksum.slice(0, 12)}… · {c.contentType ?? ''} · {c.byteSize ?? 0} 字节</small>}
                  </li>
                ))}
              </ol>
              <p className="hint">字幕 {manifest.cues.length} 条 · 总 {manifest.durationMs} ms（{cutSeconds(manifest.totalFrames, manifest.fpsNum, manifest.fpsDen)}）</p>
            </div>
          )}

          <RenderPanel
            projectId={projectId}
            latestRevisionNo={displayedRevision?.revisionNo ?? null}
            revisions={cut.data?.revisions ?? []}
            activeRevisionId={displayedRevision?.id ?? null}
          />

          <VideoReviewCenter
            projectId={projectId}
            revisionId={displayedRevision?.id ?? null}
            revisions={cut.data?.revisions ?? []}
          />

          <ReviewPanel
            projectId={projectId}
            latestRevisionId={displayedRevision?.id ?? null}
            latestRevisionNo={displayedRevision?.revisionNo ?? null}
            revisions={cut.data?.revisions ?? []}
          />
        </aside>
      </div>
    </div>
  );
}
