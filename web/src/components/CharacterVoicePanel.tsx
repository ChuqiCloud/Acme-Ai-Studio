import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import type { Asset, MediaObjectItem, VoiceAnalysisResult } from '../lib/types';
import { uploadFileChunked } from '../lib/uploadBlob';

interface VoicePanelProps {
  projectId: string;
  asset: Asset;
}

export function CharacterVoicePanel({ projectId, asset }: VoicePanelProps): JSX.Element {
  const queryClient = useQueryClient();
  const mediaList = useQuery({ queryKey: ['media-objects', projectId], queryFn: async () => api.mediaObjects(projectId) });
  const renders = useQuery({ queryKey: ['renders', projectId], queryFn: async () => api.renders(projectId) });

  const [sourceKey, setSourceKey] = useState(''); // 'media:<id>' | 'render:<id>' | 'file:<fileId>'
  const [localPath, setLocalPath] = useState('');
  const [uploadedFileId, setUploadedFileId] = useState<string | null>(null);
  const [uploadedName, setUploadedName] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [analysis, setAnalysis] = useState<VoiceAnalysisResult | null>(null);
  const [startSec, setStartSec] = useState('0');
  const [durSec, setDurSec] = useState('8');
  const [cleanup, setCleanup] = useState<'voice' | 'clean' | 'raw'>('voice');
  const [updateShots, setUpdateShots] = useState(true);
  const [upstreamVoiceIdInput, setUpstreamVoiceIdInput] = useState('');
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
  const boundUpstreamVoiceId = useMemo(() => {
    const raw = currentRevision?.attributes?.upstreamVoiceAssetId;
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }, [currentRevision]);

  useEffect(() => {
    setAnalysis(null);
    setSourceKey('');
    setUploadedFileId(null);
    setUploadedName('');
    setLocalPath('');
    setError(null);
    setInfo(null);
  }, [asset.id]);

  useEffect(() => () => { if (previewUrl !== null) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  function currentSourcePayload(): Record<string, string> {
    if (sourceKey.startsWith('render:')) return { renderId: sourceKey.slice('render:'.length) };
    if (sourceKey.startsWith('media:')) return { mediaObjectId: sourceKey.slice('media:'.length) };
    if (sourceKey.startsWith('file:')) return { fileId: sourceKey.slice('file:'.length) };
    if (localPath.trim()) {
      const p = localPath.trim();
      const isAbs = /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/');
      return isAbs ? { filePath: p } : { sourceWorkspaceRelPath: p };
    }
    return {};
  }

  async function handleLocalFileChosen(file: File): Promise<void> {
    setBusy('upload');
    setError(null);
    setInfo('正在上传「' + file.name + '」并准备声线分析…');
    try {
      const res = await uploadFileChunked(projectId, file, file.name);
      setUploadedFileId(res.fileId);
      setUploadedName(file.name);
      setSourceKey('file:' + res.fileId);
      await queryClient.invalidateQueries({ queryKey: ['media-objects', projectId] });
      await analyzePayload({ fileId: res.fileId });
    } catch (e) {
      setError(e instanceof Error ? e.message : '文件上传失败');
    } finally {
      setBusy(null);
    }
  }

  async function analyzePayload(payloadOverride?: Record<string, string>): Promise<void> {
    const payload = payloadOverride ?? currentSourcePayload();
    if (Object.keys(payload).length === 0) { setError('请先选择视频/音频、上传本地音视频文件，或填写文件路径'); return; }
    setBusy('analyze');
    setError(null);
    setInfo(null);
    try {
      const res = await api.analyzeAudioTrack(projectId, payload);
      setAnalysis(res);
      const rec = res.recommendedSegment ?? { startMs: res.suggestedStartMs, durationMs: res.suggestedDurationMs };
      setStartSec((rec.startMs / 1000).toFixed(2));
      setDurSec((rec.durationMs / 1000).toFixed(2));
      if (!res.hasAudio) setError('这个文件没有音轨');
      else if (res.profile) {
        setInfo('声线画像：' + res.profile.voiceLabel + '。已自动选中声学评分最高的人声片段（' + (rec.startMs / 1000).toFixed(2) + 's 起，' + (rec.durationMs / 1000).toFixed(2) + 's），可在下方切换候选片段。');
      } else {
        setInfo('分析完成，建议区间：' + (rec.startMs / 1000).toFixed(2) + 's – ' + ((rec.startMs + rec.durationMs) / 1000).toFixed(2) + 's。');
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '音轨分析失败');
    } finally {
      setBusy(null);
    }
  }

  async function runExtract(useRecommended = false): Promise<void> {
    if (Object.keys(currentSourcePayload()).length === 0) { setError('请先选择音源并智能分析'); return; }
    const startMs = Math.max(0, Math.round(Number(startSec) * 1000));
    const durationMs = Math.round(Number(durSec) * 1000);
    if (!useRecommended && (!Number.isFinite(startMs) || !Number.isFinite(durationMs) || durationMs < 200)) {
      setError('请填写有效的起止时间（时长至少 0.2 秒，最长 60 秒）');
      return;
    }
    setBusy('extract');
    setError(null);
    try {
      const extracted = await api.extractAudioTrack(projectId, {
        ...currentSourcePayload(),
        ...(useRecommended ? { useRecommended: true } : { startMs, durationMs }),
        cleanup, format: 'wav', name: asset.name + '-参考音色',
      });
      await queryClient.invalidateQueries({ queryKey: ['media-objects', projectId] });
      setInfo('已提取 ' + (extracted.segment.durationMs / 1000).toFixed(2) + 's 人声片段（' + (extracted.voiceLabel || '') + '），正在绑定到「' + asset.name + '」…');
      await bindLocalVoice(extracted.mediaObject.id);
      await previewAudio(extracted.mediaObject);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '提取音轨失败');
      setBusy(null);
    }
  }

  async function bindLocalVoice(mediaObjectId: string | null): Promise<void> {
    setBusy('bind');
    setError(null);
    try {
      const res = await api.bindCharacterVoice(projectId, asset.id, {
        voiceMediaObjectId: mediaObjectId,
        ...(mediaObjectId === null ? { label: '解除参考音色', preserveOtherVoice: false } : { preserveOtherVoice: true }),
        updateLinkedShots: updateShots,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['assets', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['asset-governance', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['asset-governance-one', projectId, asset.id] }),
        queryClient.invalidateQueries({ queryKey: ['shots', projectId] }),
      ]);
      const shotHint = res.updatedShots && res.updatedShots.length > 0 ? '，并已同步更新 ' + res.updatedShots.length + ' 个引用镜头的角色版本' : (mediaObjectId === null ? '' : '；之后将镜头绑定该角色时即自动携带此音色（若已有镜头未同步可手动更新其角色版本）');
      setInfo(mediaObjectId === null ? '已解除本地参考音色（v' + res.revisionNo + '）' : '已绑定角色参考音色，生成新版本 v' + res.revisionNo + shotHint);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '绑定参考音色失败');
    } finally {
      setBusy(null);
    }
  }

  async function bindPlatformVoice(): Promise<void> {
    const id = upstreamVoiceIdInput.trim();
    if (!id) { setError('请填写平台音色库资产 ID（H3 音色 ID）'); return; }
    setBusy('bind');
    setError(null);
    try {
      const res = await api.bindCharacterVoice(projectId, asset.id, {
        voiceMediaObjectId: null, upstreamVoiceAssetId: id,
        label: '平台音色 ' + id.slice(0, 12), updateLinkedShots: updateShots, preserveOtherVoice: true,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['assets', projectId] }),
        queryClient.invalidateQueries({ queryKey: ['asset-governance-one', projectId, asset.id] }),
      ]);
      setUpstreamVoiceIdInput('');
      setInfo('已绑定平台音色 ID（v' + res.revisionNo + '），H3 等 asset_id 模型将直接使用该平台音色；本地参考音频也予以保留，Seedance 2.x 会自动使用本地参考音频。');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '绑定平台音色失败');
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

  async function previewExistingAudio(m: MediaObjectItem): Promise<void> {
    await previewAudio(m);
    await analyzePayload({ mediaObjectId: m.id });
    setInfo('已加载项目内现有音频「' + (m.name || m.id.slice(0, 8)) + '」的声线画像；点击「绑定此音频」可直接绑定而无需重新提取。');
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

  const profile = analysis?.profile ?? null;
  const candidates = analysis?.candidateSegments ?? [];
  const activeMediaObjectForSource = sourceKey.startsWith('media:') ? sourceKey.slice('media:'.length) : uploadedFileId ? null : null;

  return (
    <div className="scblock" data-testid="character-voice-panel" aria-label="角色参考音色">
      <header className="scblockhead">
        <h3>参考音色 <small>声线智能分析 · 角色声音一致</small></h3>
        {boundVoiceId === null && boundUpstreamVoiceId === null ? <span className="chip neutral">未绑定</span> : <span className="chip ok">已绑定</span>}
      </header>
      <p className="hint">
        可从<b>试音音频（MP3/WAV/M4A 等）、角色视频、成片</b>或本机路径提取干净人声，本地声线分析（基频 F0、音色明暗、语速与噪声风险）自动推荐最佳片段，全程不花模型额度。
      </p>

      {currentRevision !== undefined && (boundVoiceId !== null || boundUpstreamVoiceId !== null) ? (
        <div className="arev" style={{ marginBottom: 8 }}>
          <div className="arevhead">
            <b>当前音色绑定</b>
            <small className="muted">v{currentRevision.revisionNo}</small>
          </div>
          {boundVoiceId !== null ? (
            <div className="arevactions" style={{ marginTop: 4 }}>
              <span className="small">本地参考音频：{audioMedia.find((m) => m.id === boundVoiceId)?.name || boundVoiceId.slice(0, 8)}</span>
              <button type="button" className="flat" onClick={() => {
                const m = audioMedia.find((item) => item.id === boundVoiceId);
                if (m) void previewAudio(m);
              }}>试听</button>
              <button type="button" className="flat" disabled={busy !== null} onClick={() => void bindLocalVoice(null)}>解绑本地</button>
            </div>
          ) : null}
          {boundUpstreamVoiceId !== null ? (
            <div className="arevactions" style={{ marginTop: 4 }}>
              <span className="small">平台音色 ID（H3）：<code>{boundUpstreamVoiceId}</code></span>
              <button type="button" className="flat" disabled={busy !== null} onClick={() => void (async () => {
                await api.bindCharacterVoice(projectId, asset.id, { voiceMediaObjectId: boundVoiceId, upstreamVoiceAssetId: undefined, preserveOtherVoice: false, updateLinkedShots: updateShots });
                await queryClient.invalidateQueries({ queryKey: ['assets', projectId] });
                setInfo('已解绑平台音色 ID（本地参考音频保留）');
              })()}>解绑平台 ID</button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="cv-source-area">
        <label className="areason">
          项目内视频 / 音频素材
          <select value={sourceKey} onChange={(e) => { setSourceKey(e.target.value); setAnalysis(null); setUploadedFileId(null); }} aria-label="参考音色来源">
            <option value="">选择项目视频、音频或导出成片…</option>
            {videos.length > 0 ? <optgroup label="项目视频">{videos.map((v) => <option key={v.id} value={'media:' + v.id}>{v.name ? v.name + ' · ' : ''}{v.durationMs ? Math.round(v.durationMs / 100) / 10 + 's · ' : ''}{v.id.slice(0, 8)}</option>)}</optgroup> : null}
            {audioMedia.length > 0 ? <optgroup label="项目音频（直接选绑或重新分析）">{audioMedia.map((m) => <option key={m.id} value={'media:' + m.id}>{m.name ? m.name + ' · ' : ''}{m.durationMs ? Math.round(m.durationMs / 100) / 10 + 's' : 'audio'}</option>)}</optgroup> : null}
            {videoRenders.length > 0 ? <optgroup label="导出成片">{videoRenders.map((r) => <option key={r.id} value={'render:' + r.id}>成片 R{r.cutRevisionNo} · {Math.round(r.durationMs / 1000)}s · {r.createdAt.slice(0, 16).replace('T', ' ')}</option>)}</optgroup> : null}
          </select>
        </label>

        <div className="cv-upload-row">
          <input
            ref={fileRef} type="file" accept="audio/*,video/*,.mp3,.wav,.m4a,.aac,.flac,.ogg,.mp4,.mov,.mkv,.webm" style={{ display: 'none' }}
            data-testid="voice-local-file-input"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleLocalFileChosen(f); e.currentTarget.value = ''; }}
          />
          <button type="button" className="flat" disabled={busy !== null} onClick={() => fileRef.current?.click()} data-testid="voice-upload-local-btn">
            {busy === 'upload' ? '上传中…' : '上传本地音频/视频文件'}
          </button>
          {uploadedName ? <small className="muted">已选：{uploadedName}</small> : null}
        </div>

        <div className="cv-path-row">
          <input type="text" placeholder="或填本机路径（如 D:/素材/试音.mp3）/ 项目目录相对路径" value={localPath} onChange={(e) => setLocalPath(e.target.value)} data-testid="voice-local-path-input" />
        </div>

        <div className="arevactions" style={{ marginTop: 6, marginBottom: 8 }}>
          <button type="button" className="flat" disabled={busy !== null} onClick={() => void analyzePayload()} data-testid="voice-analyze-btn">
            {busy === 'analyze' ? '智能分析声线中…' : '智能分析音轨与声线'}
          </button>
          {activeMediaObjectForSource !== null ? (
            <button type="button" className="flat" disabled={busy !== null} onClick={() => void bindLocalVoice(activeMediaObjectForSource)}>
              直接绑定选中音频
            </button>
          ) : null}
          {sourceKey.startsWith('media:') && audioMedia.some((m) => m.id === sourceKey.slice('media:'.length)) ? (
            <button type="button" className="flat" disabled={busy !== null} onClick={() => void bindLocalVoice(sourceKey.slice('media:'.length))}>
              直接绑定此音频
            </button>
          ) : null}
        </div>
      </div>

      {analysis !== null && analysis.hasAudio ? (
        <div className="cv-analysis-result" data-testid="voice-analysis-result">
          <div className="audio-wave" aria-hidden="true" style={{ display: 'flex', alignItems: 'flex-end', gap: 1, height: 34, margin: '4px 0 8px' }}>
            {analysis.peaks.map((p, i) => (
              <span key={i} style={{ flex: 1, background: 'var(--accent, #3b82f6)', opacity: p > 0 ? 0.85 : 0.2, height: Math.max(2, Math.round(p * 32)) + 'px' }} />
            ))}
          </div>

          {profile ? (
            <div className="vp-card" data-testid="voice-profile-card">
              <div className="vp-head">
                <b>{profile.voiceLabel}</b>
                <span className={'chip ' + (profile.noiseOrBgmRisk === 'low' ? 'ok' : profile.noiseOrBgmRisk === 'medium' ? 'warn' : 'danger')}>
                  {profile.noiseOrBgmRisk === 'low' ? '人声干净' : profile.noiseOrBgmRisk === 'medium' ? '轻微底噪/BGM' : '噪声/BGM 风险较高'}
                </span>
              </div>
              <div className="vp-metrics">
                <span>中位基频 <b>{profile.medianF0Hz > 0 ? profile.medianF0Hz.toFixed(0) + 'Hz' : '—'}</b></span>
                <span>音域 P10–P90 <b>{profile.p10F0Hz > 0 ? Math.round(profile.p10F0Hz) + '–' + Math.round(profile.p90F0Hz) + 'Hz' : '—'}</b></span>
                <span>有效人声 <b>{Math.round(profile.voicedRatio * 100)}%</b></span>
                <span>语速 <b>{profile.syllablesPerSec.toFixed(1)}/s</b></span>
                <span>声压 <b>{profile.loudnessDbfs.toFixed(1)} dBFS</b></span>
              </div>
              {profile.timbreTags.length > 0 ? <div className="vp-tags">{profile.timbreTags.map((t) => <span key={t} className="chip neutral">{t}</span>)}</div> : null}
              <p className="vp-disclaimer">声学参考提示（非身份认定）：{profile.genderGuess === 'female' ? '音域偏女声区间' : profile.genderGuess === 'male' ? '音域偏男声区间' : profile.genderGuess === 'child_or_high' ? '基频偏高，偏少年/高亢区间' : '音域居中'}（置信度 {profile.genderConfidence}），建议试听确认。</p>
            </div>
          ) : null}

          {candidates.length > 0 ? (
            <div className="cv-candidates">
              <small className="muted">智能推荐干净人声片段（点击一键采用）：</small>
              {candidates.map((c, idx) => {
                const isSelected = Math.abs(Number(startSec) - c.startMs / 1000) < 0.05 && Math.abs(Number(durSec) - c.durationMs / 1000) < 0.05;
                return (
                  <button
                    key={c.startMs} type="button"
                    className={'cv-cand-item' + (isSelected ? ' is-on' : '')}
                    data-testid={'voice-candidate-' + idx}
                    onClick={() => { setStartSec((c.startMs / 1000).toFixed(2)); setDurSec((c.durationMs / 1000).toFixed(2)); }}
                  >
                    <span className="cv-cand-top"><b>#{idx + 1} · 评分 {c.score}</b><span>{(c.startMs / 1000).toFixed(1)}s – {((c.startMs + c.durationMs) / 1000).toFixed(1)}s（{(c.durationMs / 1000).toFixed(1)}s）</span></span>
                    <small>{c.reason}</small>
                  </button>
                );
              })}
            </div>
          ) : null}

          {analysis.warnings && analysis.warnings.length > 0 ? (
            <ul className="cv-warnings">{analysis.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
          ) : null}

          <div className="renderrow" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
            <label style={{ fontSize: 12 }}>起点(秒)
              <input type="number" min={0} step={0.1} value={startSec} onChange={(e) => setStartSec(e.target.value)} style={{ width: 72 }} data-testid="voice-start-sec" />
            </label>
            <label style={{ fontSize: 12 }}>时长(秒)
              <input type="number" min={0.2} max={60} step={0.1} value={durSec} onChange={(e) => setDurSec(e.target.value)} style={{ width: 72 }} data-testid="voice-dur-sec" />
            </label>
            <label style={{ fontSize: 12 }}>处理
              <select value={cleanup} style={{ minWidth: 124 }} onChange={(e) => setCleanup(e.target.value as 'voice' | 'clean' | 'raw')}>
                <option value="voice">人声优化(降噪+响度)</option>
                <option value="clean">响度归一</option>
                <option value="raw">原始无损</option>
              </select>
            </label>
          </div>
        </div>
      ) : null}

      <label className="cv-sync-check" style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
        <input type="checkbox" checked={updateShots} onChange={(e) => setUpdateShots(e.target.checked)} data-testid="voice-update-shots-check" />
        绑定后自动把引用「{asset.name}」的镜头更新到新音色版本（推荐开启）
      </label>

      {analysis !== null && analysis.hasAudio ? (
        <div className="arevactions" style={{ marginTop: 8 }}>
          <button type="button" className="solid" disabled={busy !== null} onClick={() => void runExtract(false)} data-testid="voice-extract-bind-btn">
            {busy === 'extract' || busy === 'bind' ? '提取并绑定中…' : '提取并绑定到「' + asset.name + '」'}
          </button>
          {sourceKey.startsWith('media:') && audioMedia.some((m) => m.id === sourceKey.slice('media:'.length)) ? (
            <button type="button" className="flat" disabled={busy !== null} onClick={() => void previewExistingAudio(audioMedia.find((m) => m.id === sourceKey.slice('media:'.length))!)}>
              试听原音频并看声线
            </button>
          ) : null}
        </div>
      ) : null}

      <details className="cv-h3-box" style={{ marginTop: 10 }}>
        <summary style={{ fontSize: 12, cursor: 'pointer' }}>平台音色库 ID（H3 模型专用 · 与本地音频可同时绑定）<small className="muted">（点击展开）</small></summary>
        <p className="hint" style={{ marginTop: 6 }}>
          H3 系列模型（如 <code>h3-native-*</code>）只接受平台音色库资产 ID（asset_id），不接受上传本地 WAV；Seedance 2.x 则使用上面的本地参考音频。两者都绑上后系统会按模型自动选择。
        </p>
        <div className="cv-path-row">
          <input type="text" placeholder="粘贴平台音色库资产 ID（如 h3-voice-asset-...）" value={upstreamVoiceIdInput} onChange={(e) => setUpstreamVoiceIdInput(e.target.value)} data-testid="voice-upstream-id-input" />
          <button type="button" className="flat" disabled={busy !== null} onClick={() => void bindPlatformVoice()} data-testid="voice-bind-upstream-btn">绑定平台音色 ID</button>
        </div>
      </details>

      {previewUrl !== null ? <audio controls src={previewUrl} style={{ width: '100%', marginTop: 8 }} aria-label="参考音色试听" data-testid="voice-preview-audio" /> : null}
      {info !== null ? <p className="notice" role="status" style={{ marginTop: 8 }} data-testid="voice-info-msg">{info}</p> : null}
      {error !== null ? <p className="error-inline" role="alert" style={{ marginTop: 8 }} data-testid="voice-error-msg">{error}</p> : null}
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
