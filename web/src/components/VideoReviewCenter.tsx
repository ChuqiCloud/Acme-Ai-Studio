import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useBlobUrl } from './MediaView';
import { cutTimecode } from '../lib/timeline';
import { patchProjectSelection } from '../lib/workspaceSelection';
import { useStudio } from '../state/store';
import type { CutRevisionSummary, ReviewViewerClip, VideoReviewPayload } from '../lib/types';

/**
 * Video-centric review center (审片中心):
 * - Plays the cut revision clip-by-clip (video take when bound, still candidate otherwise) with a
 *   frame-accurate scrubber and a marker lane: click any annotation/finding marker to jump the
 *   player to that frame and show the annotation body + resolution + replies.
 * - Per-shot A/B version compare: when a shot has >=2 ready candidate versions, pick two versions
 *   and compare them side by side (with the clip's history note); this reuses the existing
 *   candidate preview route (image only).
 * - One-click locate original shot (selects the shot in the Pro workspace) and one-click repair
 *   (creates a repair request and queues a pending generate_image confirmation card anchored to
 *   that shot, never auto-executes).
 * - Cut version compare: pick a base revision and a target revision to see changed clips.
 */
const STATUS_TONE: Record<string, string> = { unreviewed: 'neutral', approved: 'ok', rejected: 'bad', needs_recheck: 'warn' };
const STATUS_LABEL: Record<string, string> = { unreviewed: '待审', approved: '已通过', rejected: '已驳回', needs_recheck: '待复核' };
const RES_LABEL: Record<string, string> = { open: '待处理', in_progress: '处理中', resolved: '已解决', wont_fix: '不改' };

function errText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : '审片操作失败';
}

export function VideoReviewCenter({ projectId, revisionId, revisions }: { projectId: string; revisionId: string | null; revisions: CutRevisionSummary[] }): JSX.Element {
  const queryClient = useQueryClient();
  const setPanel = useStudio((s) => s.setPanel);
  const setFocus = useStudio((s) => s.setFocus);
  const setConversation = useStudio((s) => s.setConversation);
  const setAssistantOpen = useStudio((s) => s.setAssistantOpen);
  const view = useQuery({ queryKey: ['video-review', projectId, revisionId ?? 'latest'], queryFn: async () => api.videoReviewView(projectId, revisionId ?? undefined) });
  const payload: VideoReviewPayload | undefined = view.data;
  const [activeClipOrder, setActiveClipOrder] = useState(1);
  const [scrubGlobal, setScrubGlobal] = useState(0);
  const [selectedAnnId, setSelectedAnnId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newAnnBody, setNewAnnBody] = useState('');
  const [newAnnBlocking, setNewAnnBlocking] = useState(false);
  const [abShotId, setAbShotId] = useState<string | null>(null);
  const [abA, setAbA] = useState<string>('');
  const [abB, setAbB] = useState<string>('');
  const [compareBase, setCompareBase] = useState<string>('');
  const [compareTarget, setCompareTarget] = useState<string>('');
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const clips: ReviewViewerClip[] = payload?.clips ?? [];
  const activeClip = clips.find((c) => c.clipOrder === activeClipOrder) ?? clips[0] ?? null;
  const { url, failed } = useBlobUrl(projectId, activeClip?.fileId ?? null);
  const fpsNum = payload?.fpsNum ?? 24; const fpsDen = payload?.fpsDen ?? 1;

  useEffect(() => {
    if (activeClip && scrubGlobal < activeClip.targetInFrame) setScrubGlobal(activeClip.targetInFrame);
    if (activeClip && scrubGlobal >= activeClip.targetOutFrame) setScrubGlobal(activeClip.targetInFrame);
  }, [activeClip?.clipOrder]);

  const selectedAnn = useMemo(() => {
    for (const c of clips) { const hit = c.annotations.find((a) => a.id === selectedAnnId); if (hit) return hit; }
    return null;
  }, [clips, selectedAnnId]);

  const seekGlobal = (frame: number): void => {
    if (!payload || !clips.length) return;
    const f = Math.max(0, Math.min(payload.totalFrames - 1, Math.round(frame)));
    setScrubGlobal(f);
    const clip = clips.find((c) => f >= c.targetInFrame && f < c.targetOutFrame) ?? clips[0]!;
    setActiveClipOrder(clip.clipOrder);
    if (activeClip && clip.clipOrder === activeClip.clipOrder && activeClip.status === 'ready' && activeClip.sourceKind === 'video' && videoRef.current) {
      const localSec = Math.max(0, f - clip.targetInFrame + clip.sourceInFrame) * fpsDen / fpsNum;
      try { videoRef.current.currentTime = localSec; } catch { /* metadata pending */ }
    }
  };

  const run = async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(key); setError(null); setNotice(null);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(null); }
  };

  const refresh = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: ['video-review', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['review', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['review-collab', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['ann-replies', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['review-repairs', projectId] });
    await queryClient.invalidateQueries({ queryKey: ['pre-export-check', projectId] });
  };

  const openQcCard = (conversationId?: string | null): void => {
    if (conversationId) setConversation(conversationId);
    void queryClient.invalidateQueries({ queryKey: ['messages', conversationId] });
    void queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
    void queryClient.invalidateQueries({ queryKey: ['conversations', projectId] });
    setAssistantOpen(true);
  };

  const setResolution = (annId: string, status: string): Promise<void> => run(annId + status, async () => {
    await api.setAnnotationResolution(projectId, annId, { status });
    setNotice('批注状态已更新：' + (RES_LABEL[status] || status));
    await refresh();
  });

  const sendReply = (annId: string): Promise<void> => run(annId + 'reply', async () => {
    if (!replyDraft.trim()) return;
    const text = replyDraft.trim();
    await api.addAnnotationReply(projectId, annId, { body: text, clientReplyId: 'ui-' + annId + '-' + Date.now() });
    setReplyDraft('');
    setNotice('回复已追加。');
    await refresh();
  });

  const submitAnnotation = (): Promise<void> => run('new-ann', async () => {
    if (!activeClip || !payload || !newAnnBody.trim()) return;
    const frame = Math.max(0, Math.min(payload.totalFrames - 1, scrubGlobal));
    if (activeClip.adoptedCandidateId) {
      const localSource = Math.max(0, activeClip.sourceInFrame + (frame - activeClip.targetInFrame));
      await api.createReviewAnnotation(projectId, {
        scope: 'candidate', shotId: activeClip.shotId, candidateId: activeClip.adoptedCandidateId,
        sourceFrame: localSource, body: newAnnBody.trim(), blocking: newAnnBlocking,
      });
    } else {
      await api.createReviewAnnotation(projectId, {
        scope: 'cut', cutRevisionId: payload.revisionId, sequenceFrame: frame,
        body: newAnnBody.trim(), blocking: newAnnBlocking,
      });
    }
    setNewAnnBody(''); setNewAnnBlocking(false);
    setNotice('已在当前帧（' + cutTimecode(frame, fpsNum, fpsDen) + '）新建' + (newAnnBlocking ? '阻断批注' : '批注') + '。');
    await refresh();
  });

  const locateShot = (clip: ReviewViewerClip): void => {
    patchProjectSelection(projectId, { shotId: clip.shotId });
    setFocus({ shotIds: [clip.shotId], shotLabels: ['第 ' + clip.shotNo + ' 镜·' + clip.title], timecodeSeconds: scrubGlobal * fpsDen / fpsNum });
    setPanel('pro');
  };

  const createRepair = (clip: ReviewViewerClip, annId: string | null, body: string): Promise<void> => run('repair-' + clip.clipOrder, async () => {
    const res = await api.createRepairRequest(projectId, {
      shotId: clip.shotId, ...(annId ? { annotationId: annId } : {}), ...(payload ? { cutRevisionId: payload.revisionId } : {}),
      sequenceFrame: scrubGlobal, body: body || ('修复第 ' + clip.shotNo + ' 镜：' + (selectedAnn?.body ?? '审片批注问题')),
      autoDispatch: true,
    });
    await refresh();
    if (res.repairRequest.actionRequestId) {
      openQcCard(res.repairRequest.conversationId);
      setNotice('已生成第 ' + clip.shotNo + ' 镜的图片返修确认卡（未自动扣费），请在右侧「AI 质检与返修」确认费用后执行。');
    } else {
      setNotice('已保存第 ' + clip.shotNo + ' 镜返修请求单（草稿状态）。');
    }
  });

  const repairsQ = useQuery({ queryKey: ['review-repairs', projectId], queryFn: async () => api.listRepairRequests(projectId) });
  const repairRequestsForActive = activeClip ? (repairsQ.data?.repairRequests ?? []).filter((r) => r.shotId === activeClip.shotId).slice(0, 8) : [];

  const compareQ = useQuery({
    queryKey: ['cut-compare', projectId, compareBase, compareTarget],
    queryFn: async () => api.compareCutVersions(projectId, compareBase, compareTarget),
    enabled: Boolean(compareBase && compareTarget && compareBase !== compareTarget),
    retry: false,
  });

  if (view.isLoading) return <section className="videoreview" data-testid="video-review-center"><p className="muted small">正在载入审片视频…</p></section>;
  if (!payload) return <section className="videoreview" data-testid="video-review-center"><p className="hint">还没有可审的粗剪版本，请先保存一版粗剪。</p></section>;

  const abClip = abShotId ? clips.find((c) => c.shotId === abShotId) ?? null : null;
  const abVersions = abClip?.versions ?? [];
  const globalMarkers = payload.markers;

  return (
    <section className="videoreview" aria-label="审片中心" data-testid="video-review-center">
      <header className="videoreviewhead">
        <b>审片中心</b>
        <small data-testid="vrc-summary">R{payload.revisionNo} · {payload.clips.length} 镜 · 待审 {payload.counts.clips - payload.counts.approved - payload.counts.rejected} · 通过 {payload.counts.approved} · 驳回 {payload.counts.rejected} · 阻断 {payload.counts.openBlocking} · 标记 {payload.markers.length}</small>
      </header>
      {error ? <p className="error-inline" role="alert" data-testid="vrc-error">{error}</p> : null}
      {notice ? <p className="hint" role="status" data-testid="vrc-notice">{notice}</p> : null}

      <div className="vrc-stage">
        <div className="vrc-screen">
          {activeClip === null ? <span className="emptyshot">没有可用片段</span>
            : activeClip.status !== 'ready' || !activeClip.fileId ? <span className="emptyshot">第 {activeClip.shotNo} 镜尚未绑定媒体（占位）</span>
            : failed ? <span className="emptyshot">媒体加载失败</span>
            : !url ? <span className="emptyshot">正在载入…</span>
            : activeClip.sourceKind === 'video' ? (
              <video
                key={activeClip.clipId + '-' + activeClip.fileId}
                ref={videoRef}
                src={url + '#t=0.5'}
                className="vrc-video"
                controls
                playsInline
                preload="metadata"
                data-testid="vrc-video"
                onTimeUpdate={(e) => {
                  const cur = (e.target as HTMLVideoElement).currentTime;
                  const local = activeClip.sourceInFrame + Math.round(cur * fpsNum / fpsDen);
                  setScrubGlobal(Math.max(activeClip.targetInFrame, Math.min(payload.totalFrames - 1, activeClip.targetInFrame + (local - activeClip.sourceInFrame))));
                }}
              />
            ) : (
              <img src={url} alt={'第 ' + activeClip.shotNo + ' 镜'} className="vrc-image" />
            )}
          <div className="vrc-clipbadge">
            {activeClip ? ('第 ' + activeClip.clipOrder + ' 段 · 第 ' + activeClip.shotNo + ' 镜 · ' + activeClip.title + (activeClip.adoptedVersion ? (' · 采纳 V' + activeClip.adoptedVersion) : '')) : ''}
          </div>
        </div>
        <div className="vrc-scrubrow">
          <input type="range" min={0} max={Math.max(0, payload.totalFrames - 1)} value={Math.min(scrubGlobal, Math.max(0, payload.totalFrames - 1))} aria-label="拖动查看帧" data-testid="vrc-scrubber" onChange={(e) => seekGlobal(Number(e.target.value))} />
          <span className="cutclock" data-testid="vrc-timecode">{cutTimecode(scrubGlobal, fpsNum, fpsDen)} / {cutTimecode(payload.totalFrames, fpsNum, fpsDen)}</span>
          <span className="muted small">第 {payload.revisionNo} 版 · {(payload.durationMs / 1000).toFixed(1)} 秒</span>
        </div>
        {(() => {
          const laneRows: Array<Array<{ m: VideoReviewPayload['markers'][number]; leftPct: number; row: number }>> = [];
          const sorted = [...globalMarkers].sort((a, b) => a.timecodeFrame - b.timecodeFrame);
          for (const m of sorted) {
            const leftPct = Math.max(0, Math.min(92, (m.timecodeFrame / Math.max(1, payload.totalFrames)) * 100));
            // Estimate pill width (~34px out of ~320px lane ≈ 11% min) so labels never overlap
            const rowTails = laneRows.map((r) => (r.length ? r[r.length - 1]!.leftPct + 11 : -100));
            let rowIdx = rowTails.findIndex((tail) => leftPct >= tail);
            if (rowIdx === -1) { rowIdx = laneRows.length; laneRows.push([]); }
            laneRows[rowIdx]!.push({ m, leftPct, row: rowIdx });
          }
          return (
            <div className="vrc-marker-lane" style={{ height: Math.max(26, laneRows.length * 18 + 6) + 'px' }} aria-label="批注与问题标记" data-testid="vrc-marker-lane">
              {laneRows.flat().map(({ m, leftPct, row }) => (
                <button
                  key={m.kind + '-' + m.id}
                  type="button"
                  className={'vrc-marker ' + m.kind + ' sev-' + m.severity + (selectedAnnId === m.id ? ' on' : '')}
                  style={{ left: leftPct + '%', top: (3 + row * 18) + 'px' }}
                  title={m.clipTitle + ' · ' + m.label + ' · ' + m.timecodeSeconds.toFixed(2) + 's'}
                  data-testid="vrc-marker"
                  onClick={() => { seekGlobal(m.timecodeFrame); if (m.kind === 'annotation') setSelectedAnnId(m.id); }}
                >
                  {m.kind === 'annotation' ? (m.blocking ? '阻断' : '批注') : '穿帮'}
                </button>
              ))}
            </div>
          );
        })()}
      </div>

      <div className="vrc-cliplist" data-testid="vrc-cliplist">
        {clips.map((c) => (
          <button
            key={c.clipId}
            type="button"
            className={'vrc-clipitem' + (c.clipOrder === activeClip?.clipOrder ? ' on' : '')}
            data-testid={'vrc-clip-' + c.clipOrder}
            onClick={() => { setActiveClipOrder(c.clipOrder); seekGlobal(c.targetInFrame); setSelectedAnnId(null); }}
          >
            <b>{String(c.clipOrder).padStart(2, '0')} {c.title}</b>
            <span className={'chip ' + (STATUS_TONE[c.reviewStatus] ?? 'neutral')}>{STATUS_LABEL[c.reviewStatus] ?? c.reviewStatus}</span>
            {c.annotations.length > 0 ? <span className="chip neutral">批注 {c.annotations.length}</span> : null}
            {c.findings.length > 0 ? <span className="chip warn">穿帮 {c.findings.length}</span> : null}
            {c.versions.length > 1 ? <span className="chip blue">版本 {c.versions.length}</span> : null}
          </button>
        ))}
      </div>

      {activeClip ? (
        <div className="vrc-clipdetail">
          <div className="vrc-clipops">
            <button type="button" className="flat" data-testid="vrc-locate-shot" onClick={() => locateShot(activeClip)}>一键定位原镜头（第 {activeClip.shotNo} 镜）</button>
            {activeClip.versions.length >= 2 ? <button type="button" className="flat" data-testid="vrc-ab-open" onClick={() => { setAbShotId(activeClip.shotId); setAbA(activeClip.versions[1]!.candidateId); setAbB(activeClip.versions[0]!.candidateId); }}>版本对比（{activeClip.versions.length} 个版本）</button> : null}
            <button type="button" className="flat" data-testid="vrc-repair-clip" disabled={busy !== null} onClick={() => void createRepair(activeClip, selectedAnnId, preferredRepairBody(activeClip, selectedAnn?.body))}>一键返修本镜</button>
          </div>
          <div className="vrc-newann">
            <input value={newAnnBody} onChange={(e) => setNewAnnBody(e.target.value)} placeholder={'在当前时间码 ' + cutTimecode(scrubGlobal, fpsNum, fpsDen) + ' 记录批注…'} aria-label="新建批注内容" data-testid="vrc-new-ann-input" onKeyDown={(e) => { if (e.key === 'Enter') void submitAnnotation(); }} />
            <label className="vrc-blocking-check"><input type="checkbox" checked={newAnnBlocking} onChange={(e) => setNewAnnBlocking(e.target.checked)} data-testid="vrc-new-ann-blocking" /> 阻断导出</label>
            <button type="button" className="flat" disabled={busy !== null || !newAnnBody.trim()} onClick={() => void submitAnnotation()} data-testid="vrc-new-ann-btn">添加批注</button>
          </div>
          {activeClip.annotations.length === 0 ? <p className="muted small">本镜暂无批注。可在上方为当前帧新建批注或发起返修。</p> : (
            <ul className="vrc-annlist">
              {activeClip.annotations.map((a) => (
                <li key={a.id} className={'vrc-ann' + (selectedAnnId === a.id ? ' on' : '') + (a.blocking ? ' blocking' : '')} data-testid="vrc-annotation" data-resolution={a.resolution}>
                  <div className="vrc-annhead">
                    <b>{a.blocking ? '阻断批注' : '批注'}</b>
                    <span className="muted small">{a.authorDisplayName} · {a.candidateVersion ? ('V' + a.candidateVersion + ' · ') : ''}帧 {a.sequenceFrame ?? a.sourceFrame ?? '-'}</span>
                    <span className={'chip ' + (a.resolution === 'resolved' ? 'ok' : a.resolution === 'wont_fix' ? 'neutral' : a.resolution === 'in_progress' ? 'warn' : 'neutral')} data-testid="vrc-ann-status">{RES_LABEL[a.resolution] || a.resolution}</span>
                    {a.stale ? <span className="chip warn">版本已变</span> : null}
                  </div>
                  <p>{a.body}</p>
                  {a.replyCount > 0 ? <small className="muted">已有 {a.replyCount} 条回复</small> : null}
                  <div className="vrc-annops">
                    <button type="button" className="link" data-testid="vrc-ann-select" onClick={() => setSelectedAnnId(a.id)}>查看/回复</button>
                    {a.resolution === 'open' ? <button type="button" className="link" data-testid="vrc-ann-progress" disabled={busy !== null} onClick={() => void setResolution(a.id, 'in_progress')}>开始处理</button> : null}
                    {a.resolution !== 'resolved' ? <button type="button" className="link" data-testid="vrc-ann-resolve" disabled={busy !== null} onClick={() => void setResolution(a.id, 'resolved')}>标记已解决</button> : null}
                    {a.resolution !== 'wont_fix' ? <button type="button" className="link" disabled={busy !== null} onClick={() => void setResolution(a.id, 'wont_fix')}>不改</button> : null}
                    <button type="button" className="link" disabled={busy !== null} onClick={() => void createRepair(activeClip, a.id, preferredRepairBody(activeClip, a.body))}>一键返修</button>
                  </div>
                  {selectedAnnId === a.id ? (
                    <div className="vrc-annthread">
                      <AnnotationThread projectId={projectId} annotationId={a.id} />
                      <div className="vrc-replybox">
                        <input value={replyDraft} onChange={(e) => setReplyDraft(e.target.value)} placeholder="回复这条批注…" aria-label="回复批注" onKeyDown={(e) => { if (e.key === 'Enter') void sendReply(a.id); }} />
                        <button type="button" className="flat" disabled={busy !== null || !replyDraft.trim()} onClick={() => void sendReply(a.id)}>发送回复</button>
                      </div>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {repairRequestsForActive.length > 0 ? (
            <div className="vrc-repairlist" data-testid="vrc-repair-list">
              <b>本镜返修记录</b>
              <ul>
                {repairRequestsForActive.map((r) => (
                  <li key={r.id}>
                    <span className={'chip ' + (r.status === 'done' ? 'ok' : r.status === 'dispatched' ? 'blue' : 'neutral')}>{({ draft: '草稿', quoted: '待确认', dispatched: '待生成确认', done: '已完成', cancelled: '已取消' } as Record<string, string>)[r.status] || r.status}</span>
                    <span>{r.body.slice(0, 60)}</span>
                    {r.status === 'dispatched' && r.actionRequestId ? <button type="button" className="link" onClick={() => openQcCard(r.conversationId)}>查看确认卡</button> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {activeClip.findings.length > 0 ? (
            <div className="vrc-findings">
              <b>本镜穿帮发现</b>
              <ul>
                {activeClip.findings.map((f) => <li key={f.id}><span className={'chip ' + (f.severity === 'high' ? 'bad' : f.severity === 'medium' ? 'warn' : 'neutral')}>{f.title}</span></li>)}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {abClip && abVersions.length >= 2 ? (
        <div className="vrc-ab" data-testid="vrc-ab-panel">
          <header className="problockhead"><b>第 {abClip.shotNo} 镜版本对比</b><button type="button" className="flat" onClick={() => setAbShotId(null)}>关闭</button></header>
          <div className="vrc-ab-selects">
            <label>A 版本 <select value={abA} onChange={(e) => setAbA(e.target.value)} data-testid="vrc-ab-a">{abVersions.map((v) => <option key={v.candidateId} value={v.candidateId}>V{v.version}{v.adopted ? '（当前采纳）' : ''}</option>)}</select></label>
            <label>B 版本 <select value={abB} onChange={(e) => setAbB(e.target.value)} data-testid="vrc-ab-b">{abVersions.map((v) => <option key={v.candidateId} value={v.candidateId}>V{v.version}{v.adopted ? '（当前采纳）' : ''}</option>)}</select></label>
          </div>
          <div className="vrc-ab-grid">
            {[abA, abB].map((cid, i) => {
              const v = abVersions.find((x) => x.candidateId === cid);
              return v ? <AbVersionImage key={i} projectId={projectId} candidateId={v.candidateId} label={(i === 0 ? 'A · V' : 'B · V') + v.version} /> : null;
            })}
          </div>
          {abA === abB ? <p className="hint">A 和 B 选了同一个版本，请选择不同版本对比。</p> : null}
        </div>
      ) : null}

      {revisions.length >= 2 ? (
        <div className="vrc-compare" data-testid="vrc-compare">
          <header className="problockhead"><b>粗剪版本对比</b><small>比较大版本差异：镜头增删、替换、时长</small></header>
          <div className="vrc-compare-selects">
            <label>基准 <select value={compareBase} onChange={(e) => setCompareBase(e.target.value)} data-testid="vrc-compare-base"><option value="">选择…</option>{revisions.map((r) => <option key={r.id} value={r.id}>R{r.revisionNo}{r.note ? ' · ' + r.note : ''}</option>)}</select></label>
            <label>对比 <select value={compareTarget} onChange={(e) => setCompareTarget(e.target.value)} data-testid="vrc-compare-target"><option value="">选择…</option>{revisions.map((r) => <option key={r.id} value={r.id}>R{r.revisionNo}{r.note ? ' · ' + r.note : ''}</option>)}</select></label>
          </div>
          {compareQ.data ? (
            <div className="vrc-compare-result" data-testid="vrc-compare-result">
              <p>R{compareQ.data.baseRevisionNo} → R{compareQ.data.targetRevisionNo}：{compareQ.data.sameTotalFrames ? '总时长一致' : ('总帧数 ' + compareQ.data.baseTotalFrames + ' → ' + compareQ.data.targetTotalFrames)} · 字幕 {compareQ.data.cueDelta.base} → {compareQ.data.cueDelta.target} · 变化片段 {compareQ.data.changedClips.length} 个</p>
              {compareQ.data.changedClips.length === 0 ? <p className="muted small">两个版本片段完全一致。</p> : (
                <ul>{compareQ.data.changedClips.map((c) => <li key={c.shotId}><b>第 {c.shotNo} 镜</b> {c.title} — {{ added: '新增', removed: '删除', replaced_media: '替换媒体/版本', timing_changed: '时长变化', moved: '位置调整', unchanged: '未变' }[c.change]}</li>)}</ul>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function preferredRepairBody(clip: ReviewViewerClip, annBody?: string | null): string {
  return '请修复第 ' + clip.shotNo + ' 镜：' + (annBody ? annBody.slice(0, 300) : '按剧本保持上一镜角色服装、发型、光线与道具位置连续一致') + '（保留已定稿角色/场景资产外观，先给方案与费用再生成）。';
}

function AnnotationThread({ projectId, annotationId }: { projectId: string; annotationId: string }): JSX.Element {
  const replies = useQuery({ queryKey: ['ann-replies', projectId, annotationId], queryFn: async () => api.listAnnotationReplies(projectId, annotationId) });
  const list = replies.data?.replies ?? [];
  return (
    <div className="vrc-thread-list" data-testid="vrc-ann-replies">
      {list.length === 0 ? <p className="muted small">暂无回复</p> : list.map((r) => (
        <div key={r.id} className="vrc-reply"><b>{r.authorDisplayName || r.authorUsername || '成员'}</b>：{r.body}</div>
      ))}
    </div>
  );
}

function AbVersionImage({ projectId, candidateId, label }: { projectId: string; candidateId: string; label: string }): JSX.Element {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true; let obj: string | null = null;
    api.reviewCandidatePreview(projectId, candidateId).then((blob) => { if (!alive) return; obj = URL.createObjectURL(blob); setSrc(obj); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; if (obj) URL.revokeObjectURL(obj); };
  }, [projectId, candidateId]);
  return (
    <div className="vrc-ab-imgbox">
      <b>{label}</b>
      {failed ? <span className="emptyshot">预览不可用</span> : !src ? <span className="emptyshot">加载中…</span> : <img src={src} alt={label} data-testid="vrc-ab-img" />}
    </div>
  );
}
