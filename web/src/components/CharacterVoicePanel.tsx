import { useEffect, useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import type { Asset, MediaObjectItem } from '../lib/types';

/**
 * Character reference voice panel.
 * - Pick any project video (or exported MP4 render) and preview its audio track: energy buckets +
 *   auto-detected loudest active segment, with manual start/duration override.
 * - Extract as a voice-optimised WAV/MP3 (high-pass + FFT denoise + loudness normalisation) into
 *   the project media library (media_object kind='audio'), then bind it to this character by
 *   creating an immutable asset revision (original look images are preserved).
 * - Subsequent video jobs for shots bound to this character automatically send this reference
 *   voice upstream (for native-dialogue models such as Seedance 2.x).
 */
interface VoicePanelProps {
  projectId: string;
  asset: Asset;
}

interface AnalysisState {
  hasAudio: boolean;
  durationMs: number;
  codec: string | null;
  sampleRate: number | null;
  channels: number | null;
  suggestedStartMs: number;
  suggestedDurationMs: number;
  peaks: number[];
}

export function CharacterVoicePanel({ projectId, asset }: VoicePanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const mediaList = useQuery({ queryKey: ['media-objects', projectId], queryFn: async () => api.mediaObjects(projectId) });
  const renders = useQuery({ queryKey: ['renders', projectId], queryFn: async () => api.renders(projectId) });

  const [sourceKey, setSourceKey] = useState(''); // 'media:<id>' or 'render:<id>'
  const [analysis, setAnalysis] = useState<AnalysisState | null>(null);
  const [startSec, setStartSec] = useState('0');
  const [durSec, setDurSec] = useState('5');
  const [cleanup, setCleanup] = useState<'voice' | 'clean' | 'raw'>('voice');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const videos = useMemo(() => (mediaList.data?.mediaObjects ?? []).filter((m) => m.kind === 'video'), [mediaList.data]);
  const videoRenders = useMemo(() => (renders.data?.renders ?? []).filter((r) => r.format === 'mp4' && r.status === 'succeeded'), [renders.data]);
  const audioMedia = useMemo(() => (mediaList.data?.mediaObjects ?? []).filter((m) => m.kind === 'audio'), [mediaList.data]);

  const currentRevision = asset.revisions[asset.revisions.length - 1];
  const boundVoiceId = useMemo(() => {
    const raw = currentRevision?.attributes?.referenceVoiceMediaObjectId;
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }, [currentRevision]);

  useEffect(() => {
    setAnalysis(null);
    setSourceKey('');
    setError(null);
    setInfo(null);
  }, [asset.id]);

  useEffect(() => () => { if (previewUrl !== null) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  async function runAnalyze(): Promise<void> {
    if (sourceKey === '') { setError('请先选择一段视频或成片'); return; }
    setBusy('analyze');
    setError(null);
    setInfo(null);
    try {
      const payload = sourceKey.startsWith('render:') ? { renderId: sourceKey.slice('render:'.length) } : { mediaObjectId: sourceKey.slice('media:'.length) };
      const res = await api.analyzeAudioTrack(projectId, payload);
      setAnalysis(res);
      setStartSec((res.suggestedStartMs / 1000).toFixed(2));
      setDurSec((res.suggestedDurationMs / 1000).toFixed(2));
      if (!res.hasAudio) setError('这个视频没有音轨');
      else setInfo('建议人声区间：' + (res.suggestedStartMs / 1000).toFixed(2) + 's – ' + ((res.suggestedStartMs + res.suggestedDurationMs) / 1000).toFixed(2) + 's，可直接使用或手动微调。');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '音轨分析失败');
    } finally {
      setBusy(null);
    }
  }

  async function runExtract(): Promise<void> {
    if (sourceKey === '') { setError('请先选择视频并分析音轨'); return; }
    const startMs = Math.max(0, Math.round(Number(startSec) * 1000));
    const durationMs = Math.round(Number(durSec) * 1000);
    if (!Number.isFinite(startMs) || !Number.isFinite(durationMs) || durationMs < 200) {
      setError('请填写有效的起止时间（时长至少 0.2 秒）');
      return;
    }
    setBusy('extract');
    setError(null);
    try {
      const payload = sourceKey.startsWith('render:') ? { renderId: sourceKey.slice('render:'.length) } : { mediaObjectId: sourceKey.slice('media:'.length) };
      const extracted = await api.extractAudioTrack(projectId, {
        ...payload, startMs, durationMs, cleanup, format: 'wav', name: asset.name + '-参考音色',
      });
      await queryClient.invalidateQueries({ queryKey: ['media-objects', projectId] });
      setInfo('已提取 ' + (extracted.segment.durationMs / 1000).toFixed(2) + 's 音轨并入库，正在绑定到角色…');
      await bindVoice(extracted.mediaObject.id);
      await previewAudio(extracted.mediaObject);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '提取音轨失败');
      setBusy(null);
    }
  }

  async function bindVoice(mediaObjectId: string | null): Promise<void> {
    setBusy('bind');
    setError(null);
    try {
      const res = await api.bindCharacterVoice(projectId, asset.id, {
        voiceMediaObjectId: mediaObjectId,
        ...(mediaObjectId === null ? { label: '解除参考音色' } : {}),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['assets', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['asset-governance', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['asset-governance-one', projectId, asset.id] }),
      ]);
      setInfo(mediaObjectId === null ? '已解除参考音色（新版本 v' + res.revisionNo + '）' : '已绑定角色参考音色，生成新版本 v' + res.revisionNo + '（镜头绑定新版本后生效）');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '绑定参考音色失败');
    } finally {
      setBusy(null);
    }
  }

  async function previewAudio(m: MediaObjectItem): Promise<void> {
    setError(null);
    try {
      const blob = await api.audioContentBlob(projectId, m.id);
      if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(URL.createObjectURL(blob));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '音频试听加载失败');
    }
  }

  async function downloadAudio(m: MediaObjectItem): Promise<void> {
    try {
      const blob = await api.audioContentBlob(projectId, m.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = asset.name + '-参考音色.' + (m.contentType.includes('wav') ? 'wav' : 'mp3');
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '下载失败');
    }
  }

  return (
    <div className="scblock" data-testid="character-voice-panel" aria-label="角色参考音色">
      <header className="scblockhead">
        <h3>参考音色 <small>后续生成保持角色声音一致</small></h3>
        {boundVoiceId === null ? <span className="chip neutral">未绑定</span> : <span className="chip ok">已绑定</span>}
      </header>
      <p className="hint">从成片或角色视频里智能提取人声，绑定到「{asset.name}」后，该角色镜头用支持原生配音的模型（如 Seedance 2.x）生成时会携带参考音色。提示：绑定后请将镜头引用的角色版本更新到最新版本。</p>

      {currentRevision !== undefined && boundVoiceId !== null ? (
        <div className="arev" style={{ marginBottom: 8 }}>
          <div className="arevhead">
            <b>当前音色</b>
            <small className="muted">v{currentRevision.revisionNo} · {audioMedia.find((m) => m.id === boundVoiceId)?.contentType ?? 'audio'}</small>
          </div>
          <div className="arevactions">
            <button type="button" className="flat" onClick={() => {
              const m = audioMedia.find((item) => item.id === boundVoiceId);
              if (m) void previewAudio(m);
            }}>试听当前音色</button>
            <button type="button" className="flat" disabled={busy !== null} onClick={() => void bindVoice(null)}>解除绑定</button>
          </div>
        </div>
      ) : null}

      <label className="areason">
        来源视频
        <select value={sourceKey} onChange={(e) => { setSourceKey(e.target.value); setAnalysis(null); }} aria-label="参考音色来源视频">
          <option value="">选择项目视频或导出成片…</option>
          {videos.length > 0 ? <optgroup label="项目视频">{videos.map((v) => <option key={v.id} value={'media:' + v.id}>{v.name ? v.name + ' · ' : ''}{v.durationMs ? Math.round(v.durationMs / 100) / 10 + 's · ' : ''}{v.id.slice(0, 8)}</option>)}</optgroup> : null}
          {videoRenders.length > 0 ? <optgroup label="导出成片">{videoRenders.map((r) => <option key={r.id} value={'render:' + r.id}>成片 R{r.cutRevisionNo} · {Math.round(r.durationMs / 1000)}s · {r.createdAt.slice(0, 16).replace('T', ' ')}</option>)}</optgroup> : null}
        </select>
      </label>

      <div className="arevactions" style={{ marginTop: 6, marginBottom: 8 }}>
        <button type="button" className="flat" disabled={busy !== null || sourceKey === ''} onClick={() => void runAnalyze()}>
          {busy === 'analyze' ? '分析音轨中…' : '智能分析音轨'}
        </button>
      </div>

      {analysis !== null && analysis.hasAudio ? (
        <div className="audio-wave-wrap">
          <div className="audio-wave" aria-hidden="true" style={{ display: 'flex', alignItems: 'flex-end', gap: 1, height: 36, margin: '6px 0' }}>
            {analysis.peaks.map((p, i) => (
              <span key={i} style={{ flex: 1, background: 'var(--accent, #3b82f6)', opacity: p > 0 ? 0.85 : 0.2, height: Math.max(2, Math.round(p * 34)) + 'px' }} />
            ))}
          </div>
          <div className="renderrow" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <label style={{ fontSize: 12 }}>起点(秒)
              <input type="number" min={0} step={0.1} value={startSec} onChange={(e) => setStartSec(e.target.value)} style={{ width: 72 }} />
            </label>
            <label style={{ fontSize: 12 }}>时长(秒)
              <input type="number" min={0.2} max={60} step={0.1} value={durSec} onChange={(e) => setDurSec(e.target.value)} style={{ width: 72 }} />
            </label>
            <label style={{ fontSize: 12 }}>处理
              <select value={cleanup} style={{ minWidth: 124 }} onChange={(e) => setCleanup(e.target.value as 'voice' | 'clean' | 'raw')}>
                <option value="voice">人声优化</option>
                <option value="clean">响度归一</option>
                <option value="raw">原始无损</option>
              </select>
            </label>
          </div>
        </div>
      ) : null}

      {analysis !== null && analysis.hasAudio ? (
        <div className="arevactions" style={{ marginTop: 8 }}>
          <button type="button" className="solid" disabled={busy !== null} onClick={() => void runExtract()}>
            {busy === 'extract' || busy === 'bind' ? '提取并绑定中…' : '提取并绑定到「' + asset.name + '」'}
          </button>
        </div>
      ) : null}

      {previewUrl !== null ? <audio controls src={previewUrl} style={{ width: '100%', marginTop: 8 }} aria-label="参考音色试听" /> : null}
      {info !== null ? <p className="notice" role="status" style={{ marginTop: 8 }}>{info}</p> : null}
      {error !== null ? <p className="error-inline" role="alert" style={{ marginTop: 8 }}>{error}</p> : null}
      {boundVoiceId !== null ? (
        <div className="arevactions" style={{ marginTop: 8 }}>
          {audioMedia.filter((m) => m.id === boundVoiceId).map((m) => (
            <button key={m.id} type="button" className="link" onClick={() => void downloadAudio(m)}>下载参考音色文件</button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
