import { useEffect, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { cutSeconds } from '../lib/timeline';
import { renderFormatLabel, renderKindLabel, renderOutputLabel, renderReportLabel, renderReportTone, renderTimeLabel } from '../lib/render';
import { PreExportCheckCard } from './PreExportCheckCard';
import type { CutRevisionSummary, Render, RenderOutput, RenderSummary } from '../lib/types';

/**
 * Render & export panel (task P3-09). Lives inside the rough cut workspace:
 * - MP4: freezes the chosen (or latest) cut revision and renders it with ffmpeg, then shows the
 *   probe report (frame count, duration, dimensions, fps) next to the expected plan;
 * - project package: a portable ZIP (manifest.json, subtitles.srt, project.json, media) whose
 *   outputs carry SHA-256 checksums;
 * - history lists every render of the project newest first, and each succeeded render can be
 *   re-opened and its outputs downloaded.
 */

function renderErr(error: unknown): string {
  if (error instanceof ApiError) {
    const d = error.details as { code?: string } | null;
    if (d?.code === 'RENDER_REVISION_REQUIRED') return '还没有可渲染的粗剪修订，请先在上方保存一版。';
    if (d?.code === 'RENDER_INVALID') return '渲染参数不合法（' + error.message + '）。';
    if (d?.code === 'CUT_REVISION_NOT_FOUND') return '所选粗剪修订不存在。';
    if (error.code === 'FORBIDDEN') return '当前成员没有渲染权限（需要编辑者或所有者）。';
    return error.message;
  }
  return error instanceof Error ? error.message : '渲染失败';
}

function historyDetail(render: Render | null, summary: RenderSummary): string {
  if (render !== null && render.report !== null) {
    return renderReportLabel({ ...summary, reportStatus: render.report.status });
  }
  return renderReportLabel(summary);
}

export interface RenderPanelProps {
  projectId: string;
  /** Latest saved cut revision; when absent there is nothing to render. */
  latestRevisionNo: number | null;
  /** Revision history, used to pick an older snapshot to re-export. */
  revisions: CutRevisionSummary[];
  /** Optional cut revision currently displayed (pre-export check follows it). */
  activeRevisionId?: string | null;
}

export function RenderPanel({ projectId, latestRevisionNo, revisions, activeRevisionId }: RenderPanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const renders = useQuery({ queryKey: ['renders', projectId], queryFn: async () => api.renders(projectId) });
  const [format, setFormat] = useState<'mp4' | 'package'>('mp4');
  const [kind, setKind] = useState<'review' | 'delivery'>('review');
  const [width, setWidth] = useState(1280);
  const [height, setHeight] = useState(720);
  const [burn, setBurn] = useState(true);
  const [revisionId, setRevisionId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Render | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [audioBusy, setAudioBusy] = useState<string | null>(null);
  const [audioNotice, setAudioNotice] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);

  useEffect(() => () => { if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current); }, []);

  async function create(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createRender(projectId, {
        format, kind, width, height, burnSubtitles: burn,
        ...(revisionId === '' ? {} : { revisionId }),
      });
      await queryClient.invalidateQueries({ queryKey: ['renders', projectId] });
      setSelected(created);
      if (created.status === 'failed') setError('渲染未完成：' + (created.errorMessage ?? created.errorCode ?? '未知错误'));
    } catch (e) {
      setError(renderErr(e));
    } finally {
      setBusy(false);
    }
  }

  async function open(renderId: string): Promise<void> {
    setError(null);
    try {
      const full = await api.render(projectId, renderId);
      setSelected(full);
    } catch (e) {
      setError(renderErr(e));
    }
  }

  async function preview(render: Render, output: RenderOutput): Promise<void> {
    setError(null);
    try {
      const blob = await api.renderOutputBlob(projectId, render.id, output.id);
      if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      setVideoUrl(url);
    } catch (e) {
      setError(renderErr(e));
    }
  }

  async function download(render: Render, output: RenderOutput): Promise<void> {
    setError(null);
    try {
      const blob = await api.renderOutputBlob(projectId, render.id, output.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = output.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(renderErr(e));
    }
  }

  async function exportAudioTrack(render: Render, mode: 'download_mp3' | 'voice_wav'): Promise<void> {
    setAudioBusy(render.id + ':' + mode);
    setAudioNotice(null);
    setError(null);
    try {
      const res = await api.extractAudioTrack(projectId, mode === 'download_mp3'
        ? { renderId: render.id, format: 'mp3', cleanup: 'clean', fullTrack: true }
        : { renderId: render.id, format: 'wav', cleanup: 'voice', fullTrack: true });
      if (mode === 'download_mp3') {
        const blob = await api.audioContentBlob(projectId, res.mediaObject.id);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'render-R' + render.cutRevisionNo + '-音轨.mp3';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        setAudioNotice('已导出成片 R' + render.cutRevisionNo + ' 的完整 MP3 音轨');
      } else {
        await queryClient.invalidateQueries({ queryKey: ['media-objects', projectId] });
        setAudioNotice('已将成片 R' + render.cutRevisionNo + ' 的人声参考音轨（WAV）存入项目媒体库，可到「资产库 → 角色 → 参考音色」绑定使用');
      }
    } catch (e) {
      setError(e instanceof ApiError ? '音轨提取失败：' + e.message : '音轨提取失败，请确认服务器已安装 ffmpeg 且源文件含音轨');
    } finally {
      setAudioBusy(null);
    }
  }

  const list = renders.data?.renders ?? [];
  const selectedVideo = selected?.outputs.find((o) => o.kind === 'mp4') ?? null;

  return (
    <section className="renderpanel" aria-label="渲染与导出">
      <header className="problockhead"><b>渲染与导出</b><small>{latestRevisionNo === null ? '尚无粗剪修订' : '当前 R' + latestRevisionNo}</small></header>
      {latestRevisionNo !== null ? <PreExportCheckCard projectId={projectId} revisionId={activeRevisionId || revisionId || undefined} /> : null}
      <div className="renderform">
        <div className="renderrow">
          <label>格式
            <select aria-label="渲染格式" value={format} onChange={(e) => setFormat(e.target.value as 'mp4' | 'package')}>
              <option value="mp4">MP4 样片（ffmpeg 渲染 + 探测）</option>
              <option value="package">工程包 ZIP（可干净实例重开）</option>
            </select>
          </label>
          <label>用途
            <select aria-label="渲染用途" value={kind} onChange={(e) => setKind(e.target.value as 'review' | 'delivery')}>
              <option value="review">审片</option>
              <option value="delivery">交付</option>
            </select>
          </label>
        </div>
        <div className="renderrow">
          <label>修订
            <select aria-label="渲染的粗剪修订" value={revisionId} onChange={(e) => setRevisionId(e.target.value)}>
              <option value="">最新修订</option>
              {revisions.map((r) => <option key={r.id} value={r.id}>R{r.revisionNo}{r.note.length > 0 ? ' · ' + r.note : ''}</option>)}
            </select>
          </label>
          <label>宽<input type="number" min={16} max={8192} step={2} value={width} onChange={(e) => setWidth(Number(e.target.value))} /></label>
          <label>高<input type="number" min={16} max={8192} step={2} value={height} onChange={(e) => setHeight(Number(e.target.value))} /></label>
        </div>
        {format === 'mp4' ? (
          <label className="rendercheck"><input type="checkbox" checked={burn} onChange={(e) => setBurn(e.target.checked)} />烧录字幕（按修订的字幕轨生成 SRT 并压进画面）</label>
        ) : null}
        <button type="button" className="solid" disabled={busy || latestRevisionNo === null} onClick={() => void create()}>
          {busy ? '正在渲染…' : format === 'mp4' ? '渲染 MP4 样片' : '生成工程包 ZIP'}
        </button>
        {latestRevisionNo === null ? <p className="hint">先保存一版粗剪修订，再渲染或导出工程包。</p> : null}
        <p className="hint">渲染快照冻结所选修订的片段与字幕；输出文件与其校验值只追加，不会覆盖历史渲染。</p>
      </div>
      {error === null ? null : <p className="error-inline" role="alert">{error}</p>}
      {audioNotice === null ? null : <p className="notice" role="status">{audioNotice}</p>}

      {selected === null ? null : (
        <div className="renderdetail" aria-label="渲染结果">
          <header className="problockhead">
            <b>{renderFormatLabel(selected.format)} · R{selected.cutRevisionNo}</b>
            <small>{selected.status === 'succeeded' ? '已完成' : selected.status === 'failed' ? '失败' : selected.status === 'running' ? '渲染中' : '等待中'}</small>
          </header>
          {selected.status === 'failed' ? (
            <p className="error-inline">{selected.errorCode}: {selected.errorMessage}</p>
          ) : null}
          {selected.report === null ? null : (
            <ul className="renderreport">
              <li><span>判定</span><b>{selected.report.status === 'passed' ? '通过' : selected.report.status === 'warning' ? '有提醒' : '未通过'}</b></li>
              <li><span>帧数</span><b>{selected.report.probedFrames} / 预期 {selected.report.expectedFrames}</b></li>
              <li><span>时长</span><b>{selected.report.probedDurationMs} ms / 预期 {selected.report.expectedDurationMs} ms</b></li>
              <li><span>画面</span><b>{selected.report.width}×{selected.report.height} · {selected.report.fpsNum}/{selected.report.fpsDen} fps · 音频 {selected.report.hasAudio ? '有' : '无'}</b></li>
              <li><span>校验值</span><b className="checksum">{selected.report.checksum.slice(0, 16)}…</b></li>
              <li><span>计划</span><b>{cutSeconds(selected.totalFrames, selected.fpsNum, selected.fpsDen)} · {renderKindLabel(selected.kind)} · {selected.burnSubtitles ? '烧录字幕' : '不烧录字幕'}</b></li>
            </ul>
          )}
          {selected.outputs.length === 0 ? null : (
            <ul className="renderoutputs">
              {selected.outputs.map((o) => (
                <li key={o.id}>
                  <span>
                    <b>{o.name}</b>
                    <small>{o.contentType} · {o.byteSize} 字节 · {o.checksum.slice(0, 12)}…</small>
                  </span>
                  <span className="renderoutputctl">
                    {o.kind === 'mp4' ? <button type="button" className="flat" onClick={() => void preview(selected, o)}>预览</button> : null}
                    {o.kind === 'mp4' && selected.report?.hasAudio !== false ? (
                      <>
                        <button type="button" className="flat" data-testid="export-mp3-track" disabled={audioBusy !== null} onClick={() => void exportAudioTrack(selected, 'download_mp3')}>导出 MP3 音轨</button>
                        <button type="button" className="flat" data-testid="extract-voice-wav" disabled={audioBusy !== null} onClick={() => void exportAudioTrack(selected, 'voice_wav')}>提取人声入库</button>
                      </>
                    ) : null}
                    <button type="button" className="flat" aria-label={'下载 ' + o.name} onClick={() => void download(selected, o)}>{renderOutputLabel(o)}</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {videoUrl !== null && selectedVideo !== null ? (
            <video className="renderpreview" controls src={videoUrl} aria-label={'预览 ' + selectedVideo.name} />
          ) : null}
        </div>
      )}

      <div className="renderhistory" aria-label="渲染历史">
        <header className="problockhead"><b>渲染历史</b><small>{list.length} 次</small></header>
        <ol className="renderhistorylist">
          {list.map((item) => (
            <li key={item.id} className={selected?.id === item.id ? 'on' : ''}>
              <div className="renderhistoryhead">
                <b>{renderFormatLabel(item.format)} · R{item.cutRevisionNo}</b>
                <small>{item.width}×{item.height} · {item.status === 'failed' ? '失败' : item.status === 'succeeded' ? '已完成' : item.status} · {renderTimeLabel(item.createdAt)}</small>
              </div>
              <div className="renderhistorymeta">
                <span className={'chip ' + renderReportTone(item)}>{historyDetail(selected?.id === item.id ? selected : null, item)}</span>
                <button type="button" className="flat" aria-label={'查看渲染 ' + item.id.slice(0, 8)} onClick={() => void open(item.id)}>查看</button>
              </div>
            </li>
          ))}
          {list.length === 0 ? <li className="muted small">还没有渲染记录。渲染一次 MP4 或生成工程包后会出现在这里，并可随时下载。</li> : null}
        </ol>
      </div>
    </section>
  );
}
