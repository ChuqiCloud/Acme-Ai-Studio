import { useMemo, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { MediaObjectItem, ProShotState, Shot, VideoTakeRecord } from '../lib/types';
import { MediaThumb } from './MediaThumb';
import { MediaView } from './MediaView';
import {
  defaultKeyframeForShot, formatTakeDuration, hasActiveVideoJobs, keyframeOptionsForShot,
  placeVideoInDrafts, revisionDraftsOrEmpty, takesForShot, videoPipelineSummary, videoRouteLabel,
  clipsInputFromDrafts, effectiveDuration,
} from '../lib/videoStudio';
import { cutSeconds, cuesInputFromDrafts } from '../lib/timeline';
import { cueDraftsFromRevision } from '../lib/timeline';
import { useStudio } from '../state/store';

export const VIDEO_RATIO_OPTIONS = ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9', 'adaptive'] as const;
const VIDEO_RATIO_LABELS: Record<string, string> = {
  '16:9': '16:9（横屏）', '9:16': '9:16（竖屏）', '4:3': '4:3（横屏）', '3:4': '3:4（竖屏）',
  '1:1': '1:1（方形）', '21:9': '21:9（宽银幕）', adaptive: 'adaptive（自适应）',
};

/** Step progress indicator (排队中 / 提交上游 / 生成中 / 下载成片) with indeterminate motion. */
export function VideoTakeProgress({ take }: { take: VideoTakeRecord }): JSX.Element {
  const step = take.phase === 'queued' ? 0 : take.state === 'submitting' ? 1 : take.state === 'collecting' ? 3 : 2;
  const labels = ['排队', '提交上游', '生成中', '下载成片'];
  return (
    <div className="vt-progress" data-testid="video-take-progress">
      <div className="vt-progress-top">
        <span className="vt-spin" aria-hidden="true" />
        <b>{take.statusLabel}</b>
        <span className="muted small">{take.model}</span>
      </div>
      <div className="vt-steps" aria-hidden="true">
        {labels.map((l, i) => (
          <span key={l} className={'vt-step' + (i < step ? ' is-done' : i === step ? ' is-now' : '')}>{l}</span>
        ))}
      </div>
    </div>
  );
}

interface KeyframeVideoPanelProps {
  projectId: string;
  shot: ProShotState | undefined;
  shots: ProShotState[];
  shotList: Shot[];
  selectedKeyframeFileId: string | null;
  onSelectKeyframeFile: (fileId: string | null) => void;
  onPreviewTake: (take: VideoTakeRecord | null) => void;
  previewTake: VideoTakeRecord | null;
  onRefresh: () => Promise<void>;
}

/**
 * Right-hand「首帧图 / 视频生成」workbench panel for the Video Studio page.
 * - 首帧图 tab reuses the verified image generation parameters (ParamPanel is rendered by parent).
 * - 视频生成 tab: pick video model, duration, motion prompt, first-frame reference, and submit
 *   directly to the backend worker with live progress and inline playback on completion.
 */
export function VideoGenerationPanel({
  projectId, shot, shots, shotList, selectedKeyframeFileId, onSelectKeyframeFile, onPreviewTake, previewTake, onRefresh,
}: KeyframeVideoPanelProps): JSX.Element {
  const setNotice = useStudio((s) => s.setNotice);
  const requestChatPrompt = useStudio((s) => s.requestChatPrompt);
  const queryClient = useQueryClient();

  const videoCaps = useQuery({
    queryKey: ['video-capabilities', projectId],
    queryFn: async () => api.videoCapabilities(projectId),
  });
  const routes = useMemo(() => videoCaps.data?.routes ?? [], [videoCaps.data]);
  const [routeId, setRouteId] = useState('');
  const chosenRoute = routes.find((r) => r.routeId === routeId) ?? routes[0];

  const projectQuery = useQuery({
    queryKey: ['projects'],
    queryFn: async () => api.projects(),
  });
  const projectAspect = useMemo(() => {
    const found = projectQuery.data?.projects.find((p) => p.id === projectId);
    const a = found?.aspect ?? '';
    return (VIDEO_RATIO_OPTIONS as readonly string[]).includes(a) ? a : '16:9';
  }, [projectQuery.data, projectId]);

  const [prompt, setPrompt] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(5);
  const [ratio, setRatio] = useState<string>('16:9');
  const [ratioTouched, setRatioTouched] = useState(false);
  const effectiveRatio = ratioTouched ? ratio : projectAspect;
  const [manualKeyframeMoId, setManualKeyframeMoId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mediaObjects = useQuery({
    queryKey: ['project-media-objects', projectId],
    queryFn: async () => api.mediaObjects(projectId),
  });
  const takesQuery = useQuery({
    queryKey: ['video-takes', projectId],
    queryFn: async () => api.videoTakes(projectId),
    refetchInterval: (q) => hasActiveVideoJobs(q.state.data?.takes ?? []) ? 2500 : false,
  });
  const takes = useMemo(() => takesQuery.data?.takes ?? [], [takesQuery.data]);
  const mos = useMemo(() => mediaObjects.data?.mediaObjects ?? [], [mediaObjects.data]);
  const keyframes = useMemo(() => keyframeOptionsForShot(shot, mos, 16), [shot, mos]);

  const effectiveKfMediaId = useMemo(() => {
    if (manualKeyframeMoId) return manualKeyframeMoId;
    if (selectedKeyframeFileId) {
      const match = keyframes.find((k) => k.fileId === selectedKeyframeFileId);
      if (match?.mediaObjectId) return match.mediaObjectId;
    }
    return defaultKeyframeForShot(shot, mos)?.mediaObjectId ?? '';
  }, [manualKeyframeMoId, selectedKeyframeFileId, keyframes, shot, mos]);

  const previewKfFileId = useMemo(() => {
    if (selectedKeyframeFileId) return selectedKeyframeFileId;
    if (manualKeyframeMoId) {
      const kf = keyframes.find((k) => k.mediaObjectId === manualKeyframeMoId);
      if (kf?.fileId) return kf.fileId;
    }
    return keyframes[0]?.fileId ?? null;
  }, [selectedKeyframeFileId, manualKeyframeMoId, keyframes]);

  const shotTakes = useMemo(() => (shot ? takesForShot(takes, shot.shotId) : []), [takes, shot]);
  const activeJobs = useMemo(() => hasActiveVideoJobs(shotTakes), [shotTakes]);

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (!chosenRoute) throw new Error('请先选择视频模型');
      const promptText = prompt.trim() || (shot ? (shot.cameraMove ? shot.cameraMove + '，画面自然流畅运动，电影质感' : '画面主体自然运动，镜头平稳推进，电影质感') : '');
      const res = await api.submitVideoGeneration(projectId, {
        prompt: promptText,
        channelId: chosenRoute.channelId,
        modelId: chosenRoute.modelId,
        modelVersion: chosenRoute.modelVersion,
        region: chosenRoute.region,
        durationSeconds,
        ratio: effectiveRatio,
        ...(shot ? { shotId: shot.shotId } : {}),
        ...(effectiveKfMediaId ? { firstFrameMediaId: effectiveKfMediaId } : {}),
        clientRequestId: 'vs-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      });
      return res;
    },
    onSuccess: async () => {
      setError(null);
      setPrompt('');
      setNotice((shot ? shot.shotNo + ' 镜' : '视频') + '已提交生成，后台执行中，完成后可直接在这里播放并选用入剪');
      onPreviewTake(null);
      await queryClient.invalidateQueries({ queryKey: ['video-takes', projectId] });
      await onRefresh();
    },
    onError: (err: unknown) => setError(err instanceof Error ? err.message : '提交视频生成失败'),
  });

  const cancelMutation = useMutation({
    mutationFn: async (jobId: string) => api.cancelJob(projectId, jobId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['video-takes', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['generation-status'] });
      await queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
    },
  });

  const cutQuery = useQuery({
    queryKey: ['cut', projectId],
    queryFn: async () => api.cutState(projectId),
  });

  const [placingJobId, setPlacingJobId] = useState<string | null>(null);
  const placeTakeInCut = async (take: VideoTakeRecord): Promise<void> => {
    if (!take.mediaObjectId) return;
    setPlacingJobId(take.jobId);
    setError(null);
    try {
      const latestRev = cutQuery.data?.revision ?? (await api.cutState(projectId)).revision;
      const sm = new Map<string, number>(shotList.map((s) => [s.id, s.durationFrames]));
      const baseDrafts = revisionDraftsOrEmpty(latestRev, sm);
      const targetShot = shotList.find((s) => s.id === take.shotId)
        ?? shotList.find((s) => s.id === shot?.shotId)
        ?? shotList[0];
      if (!targetShot) {
        setError('当前项目还没有镜头，请先建立分镜后再入剪。');
        return;
      }
      const nextDrafts = placeVideoInDrafts(
        baseDrafts,
        targetShot,
        { id: take.mediaObjectId, kind: 'video', durationMs: take.durationMs },
        'take-' + take.jobId,
        latestRev?.fpsNum ?? 25,
        latestRev?.fpsDen ?? 1,
      );
      const created = await api.createCutRevision(projectId, {
        parentRevisionId: latestRev?.id ?? null,
        note: `选用 ${take.model || '视频'} 镜头入剪`,
        fpsNum: latestRev?.fpsNum ?? 25,
        fpsDen: latestRev?.fpsDen ?? 1,
        clips: clipsInputFromDrafts(nextDrafts),
        cues: latestRev ? cuesInputFromDrafts(cueDraftsFromRevision(latestRev)) : [],
      });
      void effectiveDuration;
      setNotice(`已将视频放入第 ${targetShot.shotNo} 镜并保存粗剪 R${created.revisionNo}，可切到「视频编辑」微调或导出成片`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['cut', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['video-takes', projectId] }),
      ]);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '入剪失败');
    } finally {
      setPlacingJobId(null);
    }
  };

  const assembleAllInCut = async (): Promise<void> => {
    setError(null);
    try {
      requestChatPrompt('请根据当前项目所有镜头的最新已生成视频创建一版粗剪时间线（用 create_rough_cut），完成后告诉我版本号和时长。', true);
      setNotice('已请右侧 AI 助手把已生成的视频镜头汇总成粗剪时间线，请稍候片刻');
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    }
  };

  return (
    <section className="proparams vt-panel" aria-label="视频生成" data-testid="video-generation-panel">
      <header className="problockhead">
        <b>视频生成</b>
        <small>{shot ? `第 ${shot.shotNo} 镜 · 首帧生视频` : '项目视频'}</small>
      </header>

      {videoCaps.isLoading ? <p className="hint">正在读取可用视频模型…</p> : null}
      {videoCaps.data && routes.length === 0 ? (
        <div className="vt-empty-route">
          <p className="hint">还没有可用视频模型。桌面端视频适配器支持火山方舟 Seedance（ark_video）和 Grok 视频（xai_video）。</p>
          <button type="button" className="flat" onClick={() => useStudio.getState().setPanel('catalog')}>去「模型配置」添加视频模型</button>
        </div>
      ) : null}

      {routes.length > 0 ? (
        <>
          <label className="profield">
            <span>视频模型</span>
            <select aria-label="视频模型" data-testid="video-model-select" value={chosenRoute?.routeId ?? ''} onChange={(e) => setRouteId(e.target.value)}>
              {routes.map((r) => <option key={r.routeId} value={r.routeId}>{videoRouteLabel(r)}</option>)}
            </select>
          </label>

          <div className="profield">
            <span>首帧参考图（默认用本镜已选首帧，可换）</span>
            <div className="vt-kf-row">
              <div className="vt-kf-preview">
                {previewKfFileId
                  ? <MediaThumb projectId={projectId} fileId={previewKfFileId} alt="首帧参考图" />
                  : <span className="muted small">无首帧</span>}
              </div>
              <div className="vt-kf-ctl">
                <select
                  aria-label="首帧参考图选择"
                  value={manualKeyframeMoId ?? ''}
                  onChange={(e) => {
                    const v = e.target.value || null;
                    setManualKeyframeMoId(v);
                    const kf = keyframes.find((k) => k.mediaObjectId === v);
                    onSelectKeyframeFile(kf?.fileId ?? selectedKeyframeFileId);
                  }}
                >
                  <option value="">自动使用当前首帧 / 最新首帧图</option>
                  {keyframes.filter((k) => k.mediaObjectId).map((k, i) => (
                    <option key={k.mediaObjectId} value={k.mediaObjectId!}>首帧 {i + 1} · {k.label}</option>
                  ))}
                </select>
                <small className="muted">{effectiveKfMediaId ? '将按首帧图生视频（image-to-video）' : '未选首帧时将走文生视频'}</small>
              </div>
            </div>
          </div>

          <div className="profield">
            <div className="vt-prompt-label">
              <span>运动提示词</span>
              <button
                type="button"
                className="flat vt-mini-link"
                disabled={!shot}
                title="让右侧 AI 助手按分镜景别/运镜帮我扩写视频运动提示词"
                onClick={() => {
                  if (!shot) return;
                  const ready = shotTakes.find((t) => t.prompt)?.prompt || '';
                  const text = `请阅读第 ${shot.shotNo} 镜「${shot.title}」（景别 ${shot.shotSize ?? '未指定'}、运镜 ${shot.cameraMove ?? '未指定'}）的项目分镜信息，按 builtin.prompt-craft 规范给我 1 条精炼的中文首帧生视频运动提示词（写清主体动作、镜头运动、光线变化，40–90 字），直接给出提示词文本即可${ready ? '；可参考已有提示词：“' + ready.slice(0, 100) + '”' : ''}。`;
                  requestChatPrompt(text, true);
                }}
              >
                ✦ AI 帮我写运动提示词
              </button>
            </div>
            <textarea
              aria-label="运动提示词"
              data-testid="video-motion-prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={2}
              maxLength={4000}
              placeholder={shot ? `例如：镜头${shot.cameraMove || '缓慢推近'}，人物眼神微抬，发丝随风轻动，光影流动` : '描述画面主体动作与镜头运动'}
            />
          </div>

          <div className="vt-two-cols">
            <label className="profield">
              <span>时长（秒）</span>
              <select aria-label="视频时长" value={durationSeconds} onChange={(e) => setDurationSeconds(Number(e.target.value))}>
                {[3, 4, 5, 6, 8, 10].map((n) => <option key={n} value={n}>{n} 秒</option>)}
              </select>
            </label>
            <label className="profield">
              <span>画幅</span>
              <select
                aria-label="视频画幅"
                data-testid="video-ratio-select"
                value={effectiveRatio}
                onChange={(e) => { setRatioTouched(true); setRatio(e.target.value); }}
              >
                {VIDEO_RATIO_OPTIONS.map((r) => <option key={r} value={r}>{VIDEO_RATIO_LABELS[r]}</option>)}
              </select>
            </label>
          </div>
          <div className="profield">
            <span>参考费率</span>
            <div className="vt-rate-chip">
              {chosenRoute?.unitAmount !== null && chosenRoute?.unitAmount !== undefined ? `${chosenRoute.unitAmount} 分/${chosenRoute.unit === 'second' ? '秒' : chosenRoute.unit}` : '按渠道计量'}
            </div>
          </div>

          {error ? <p className="error" role="alert">{error}</p> : null}
          <button
            type="button"
            className="solid vt-submit-btn"
            data-testid="submit-video-btn"
            disabled={submitMutation.isPending || !chosenRoute}
            onClick={() => submitMutation.mutate()}
          >
            {submitMutation.isPending ? '正在提交…' : `▶ 生成 ${shot ? shot.shotNo + ' 镜' : ''}视频（${durationSeconds} 秒）`}
          </button>
        </>
      ) : null}

      {/* In-context takes & live progress for this shot */}
      <div className="vt-takes-block">
        <header className="vt-takes-head">
          <b>本镜视频记录（{shotTakes.length}）</b>
          {activeJobs ? <span className="chip blue">生成中</span> : null}
        </header>
        {shotTakes.length === 0 ? <p className="hint">这一镜还没有提交过视频任务。点击上方「生成视频」开始制作。</p> : null}
        <div className="vt-take-list" data-testid="video-take-list">
          {shotTakes.map((take) => {
            const isPreviewing = previewTake?.jobId === take.jobId;
            return (
              <div key={take.jobId} className={'vt-take-item' + (isPreviewing ? ' is-previewing' : '')} data-job-id={take.jobId}>
                {take.phase === 'succeeded' && take.fileId ? (
                  <button
                    type="button"
                    className="vt-take-ready"
                    onClick={() => {
                      onSelectKeyframeFile(null);
                      onPreviewTake(take);
                    }}
                    title="在中央监看播放这条视频"
                  >
                    <MediaView
                      projectId={projectId}
                      fileId={take.fileId}
                      kind="video"
                      className="vt-thumb-video"
                      {...(take.firstFrameFileId ? { posterFileId: take.firstFrameFileId } : {})}
                    />
                    <div className="vt-take-meta">
                      <b>{formatTakeDuration(take)}</b>
                      <span>{take.model}</span>
                      {isPreviewing ? <span className="chip ok">监看中</span> : null}
                    </div>
                  </button>
                ) : take.phase === 'failed' || take.phase === 'cancelled' ? (
                  <div className="vt-take-failed">
                    <span className={'chip ' + (take.phase === 'cancelled' ? 'neutral' : 'warn')}>{take.statusLabel}</span>
                    <small title={take.errorMessage ?? ''}>{(take.errorMessage ?? take.errorCode ?? '上游未成功').slice(0, 110)}</small>
                  </div>
                ) : (
                  <VideoTakeProgress take={take} />
                )}
                <div className="vt-take-actions">
                  <small className="muted">{take.source === 'agent' ? 'AI 对话提交' : take.source === 'batch' ? '批量任务' : '页内提交'}</small>
                  {take.phase === 'succeeded' && take.mediaObjectId ? (
                    <button
                      type="button"
                      className="solid vt-mini-btn"
                      data-testid={'place-take-cut-' + take.jobId}
                      disabled={placingJobId !== null}
                      onClick={() => void placeTakeInCut(take)}
                    >{placingJobId === take.jobId ? '入剪中…' : '选用入剪'}</button>
                  ) : null}
                  {(take.phase === 'queued' || take.phase === 'running') ? (
                    <button type="button" className="flat vt-mini-btn" disabled={cancelMutation.isPending} onClick={() => cancelMutation.mutate(take.jobId)}>取消</button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="vt-next-step">
        <button
          type="button"
          className="flat vt-assemble-btn"
          data-testid="assemble-cut-btn"
          disabled={shots.length === 0}
          onClick={() => void assembleAllInCut()}
        >
          ✦ 一键把已生成视频汇总成粗剪
        </button>
        <p className="hint">汇总后自动切到「视频编辑」可微调顺序、字幕并导出成片。</p>
      </div>
    </section>
  );
}

/** Shot-table row helper: returns keyframe cover fileId, ready video count and active job count. */
export function shotVideoMeta(
  shot: ProShotState,
  takes: readonly VideoTakeRecord[],
  mediaObjects: readonly MediaObjectItem[],
): { coverFileId: string | null; latestVideoFileId: string | null; readyCount: number; activeCount: number } {
  const st = takesForShot(takes, shot.shotId);
  const ready = st.filter((t) => t.phase === 'succeeded' && t.fileId);
  const kf = defaultKeyframeForShot(shot, mediaObjects as never);
  return {
    coverFileId: kf?.fileId ?? (shot.candidates.find((c) => c.status === 'ready' && c.fileId)?.fileId ?? null),
    latestVideoFileId: ready[0]?.fileId ?? null,
    readyCount: ready.length,
    activeCount: st.filter((t) => t.phase === 'queued' || t.phase === 'running').length,
  };
}

export { cutSeconds, videoPipelineSummary };
