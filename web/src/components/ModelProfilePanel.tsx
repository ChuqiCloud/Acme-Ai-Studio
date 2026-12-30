import { useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import type { Channel, ModelProfileInfo } from '../lib/types';

const SOURCE_LABEL: Record<ModelProfileInfo['source'], string> = {
  auto_detected: '智能识别',
  manual_channel: '手动指定(渠道)',
  manual_capability: '手动指定(能力)',
  manual_payload: '手动指定(单次任务)',
};

function profileSummary(p: ModelProfileInfo): string {
  const familyMap: Record<string, string> = { video: '视频', image: '图像', text: '文本', audio: '音频', unknown: '未识别' };
  const voiceMap: Record<string, string> = {
    none: '不支持参考音色',
    audio_file: '支持音频样本参考音色',
    asset_id: '仅支持平台音色ID参考',
    unknown: '参考音色未知(建议手动指定)',
  };
  return familyMap[p.family] + ' · ' + (p.nativeAudio ? '自带配音/音轨' : '无原生音轨') + ' · ' + (p.family === 'video' ? voiceMap[p.voiceReferenceMode] : p.label);
}

export function ModelProfilePanel({ channels }: { channels: Channel[] }): JSX.Element {
  const queryClient = useQueryClient();
  const [channelId, setChannelId] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [customResult, setCustomResult] = useState<ModelProfileInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const effectiveChannel = channelId || (channels[0]?.id ?? '');
  const selectedChannel = channels.find((c) => c.id === effectiveChannel);
  const options = useQuery({ queryKey: ['model-profile-options'], queryFn: async () => api.modelProfileOptions() });
  const profiles = useQuery({
    queryKey: ['channel-model-profiles', effectiveChannel],
    queryFn: async () => api.channelModelProfiles(effectiveChannel),
    enabled: effectiveChannel !== '',
  });

  async function applyKind(modelId: string, kind: string | null): Promise<void> {
    if (!effectiveChannel) { setError('请先选择渠道'); return; }
    setBusy('set:' + modelId);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setChannelModelProfile(effectiveChannel, modelId, kind === null ? { modelKind: null, reset: true } : { modelKind: kind });
      setNotice('模型 ' + modelId + ' 的类型已更新：' + profileSummary(res.profile));
      await queryClient.invalidateQueries({ queryKey: ['channel-model-profiles', effectiveChannel] });
      if (customModelId.trim() === modelId) setCustomResult(res.profile);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '保存模型类型失败');
    } finally {
      setBusy(null);
    }
  }

  async function runCustomDetect(): Promise<void> {
    const id = customModelId.trim();
    if (!id) { setError('请输入模型 ID'); return; }
    setBusy('detect');
    setError(null);
    setNotice(null);
    try {
      const res = await api.detectModelProfile({ modelId: id, ...(effectiveChannel ? { channelId: effectiveChannel } : {}) });
      setCustomResult(res.profile);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '识别失败');
    } finally {
      setBusy(null);
    }
  }

  async function applySuggestedProtocol(modelId: string, protocol: string): Promise<void> {
    if (!effectiveChannel) return;
    setBusy('proto:' + modelId);
    setError(null);
    try {
      await api.patchChannelProfileHint(effectiveChannel, protocol);
      await queryClient.invalidateQueries({ queryKey: ['channels'] });
      setNotice('渠道协议已切换为 ' + protocol + '（适配 ' + modelId + ' 的接口类型）');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '更新渠道协议失败');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="alnew" style={{ flexDirection: 'column', alignItems: 'stretch' }} aria-label="模型类型识别与设置" data-testid="model-profile-panel">
      <div className="alpricehead">
        <b>模型类型（智能识别 + 手动指定）</b>
        <small className="muted">第三方中转常自定义模型名。系统按名称、渠道协议与接口智能识别模型类型、是否自带配音、参考音色方式；识别不准时可手动指定，保存后新任务按指定类型处理。</small>
      </div>

      <div className="renderrow" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
        <label style={{ fontSize: 12 }}>
          所属渠道
          <select value={effectiveChannel} onChange={(e) => { setChannelId(e.target.value); setCustomResult(null); }}>
            {channels.length === 0 ? <option value="">（暂无渠道）</option> : null}
            {channels.map((c) => <option key={c.id} value={c.id}>{c.name} · {c.protocol}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 12, flex: 1 }}>
          测试任意模型 ID（未登记的第三方别名也可识别）
          <input value={customModelId} onChange={(e) => setCustomModelId(e.target.value)} placeholder="如：wan3-t、my-alias-video、h3-native-fast-768p" />
        </label>
        <button type="button" className="flat" disabled={busy !== null} onClick={() => void runCustomDetect()}>
          {busy === 'detect' ? '识别中…' : '智能识别该模型'}
        </button>
      </div>

      {customResult !== null ? (
        <div className="arev" style={{ marginTop: 4 }}>
          <div className="arevhead">
            <b>{customModelId.trim()}</b>
            <span className="chip neutral">{SOURCE_LABEL[customResult.source]}</span>
            <span className="chip ok">{customResult.label}</span>
          </div>
          <p className="hint" style={{ margin: '4px 0' }}>{profileSummary(customResult)} · 推荐协议：{customResult.suggestedProtocol}</p>
          <div className="arevactions" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <select
              defaultValue=""
              onChange={(e) => {
                const val = e.target.value;
                if (val === '__reset') void applyKind(customModelId.trim(), null);
                else if (val !== '') void applyKind(customModelId.trim(), val);
                e.currentTarget.value = '';
              }}
            >
              <option value="">手动指定此模型类型…</option>
              {(options.data?.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              <option value="__reset">恢复智能自动识别</option>
            </select>
          </div>
        </div>
      ) : null}

      {profiles.isLoading ? <p className="muted small">正在读取模型画像…</p> : null}
      {(profiles.data?.modelProfiles ?? []).length === 0 && !profiles.isLoading ? <p className="hint">当前渠道还没有登记路由能力模型，可在上方直接输入任意模型 ID 进行识别与预设类型。</p> : null}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
        {(profiles.data?.modelProfiles ?? []).map((item) => {
          const override = profiles.data?.overrides?.[item.modelId] as { modelKind?: string } | undefined;
          const selectVal = typeof override?.modelKind === 'string' ? override.modelKind : '';
          return (
            <div key={item.modelId} className="arev" data-testid="model-profile-row">
              <div className="arevhead">
                <b>{item.modelId}</b>
                <span className={item.profile.source === 'auto_detected' ? 'chip neutral' : 'chip ok'}>{SOURCE_LABEL[item.profile.source]}</span>
              </div>
              <div className="arevmeta">
                <small className="muted">{profileSummary(item.profile)} · 推荐协议 {item.profile.suggestedProtocol}</small>
              </div>
              <div className="arevactions" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 4 }}>
                <select value={selectVal} onChange={(e) => void applyKind(item.modelId, e.target.value === '' ? null : e.target.value)} disabled={busy !== null} aria-label={'模型类型 ' + item.modelId}>
                  <option value="">智能自动识别（当前：{item.profile.label}）</option>
                  {(options.data?.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                {selectedChannel !== undefined && selectedChannel.protocol !== item.profile.suggestedProtocol ? (
                  <button type="button" className="link" disabled={busy !== null} onClick={() => void applySuggestedProtocol(item.modelId, item.profile.suggestedProtocol)}>
                    切换渠道协议为 {item.profile.suggestedProtocol}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {notice !== null ? <p className="notice" role="status">{notice}</p> : null}
      {error !== null ? <p className="error-inline" role="alert">{error}</p> : null}
    </section>
  );
}
