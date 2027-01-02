import { useState, type JSX } from 'react';
import { api, ApiError } from '../lib/api';
import type { Channel } from '../lib/types';
import { CHANNEL_TYPE_OPTIONS, protocolLabelForChannelEdit } from './channelEditOptions';

function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : '请求失败';
}

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return url.trim(); }
}

export function ChannelEditForm(props: {
  channel: Channel;
  onSaved: () => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { channel, onSaved, onClose } = props;
  const [name, setName] = useState(channel.name);
  const [protocol, setProtocol] = useState<string>(channel.protocol);
  const [baseUrl, setBaseUrl] = useState(channel.baseUrl);
  const [region, setRegion] = useState(channel.region);
  const [concurrencyLimit, setConcurrencyLimit] = useState(String(channel.concurrencyLimit));
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState(String(channel.rateLimitPerMinute));
  const [status, setStatus] = useState<'active' | 'disabled'>(channel.status);
  const [noTraining, setNoTraining] = useState(Boolean(channel.dataPolicy?.noTraining || channel.dataPolicy?.zeroRetention));
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const originChanged = originOf(baseUrl.trim()) !== originOf(channel.baseUrl);
  const opts = CHANNEL_TYPE_OPTIONS.some((o) => o.value === channel.protocol)
    ? CHANNEL_TYPE_OPTIONS
    : [{ value: channel.protocol, label: protocolLabelForChannelEdit(channel.protocol), hint: '', group: 'other' as const }, ...CHANNEL_TYPE_OPTIONS];

  async function save(): Promise<void> {
    setError(null); setNotice(null);
    const nm = name.trim();
    const bu = baseUrl.trim();
    if (!nm) { setError('渠道名称不能为空'); return; }
    if (!bu) { setError('Base URL 不能为空'); return; }
    if (originChanged && channel.keyRef && apiKey.trim().length < 8) {
      setError('Base URL 的域名/端口已变更：为防止旧 API Key 泄露给新主机，请在此输入新 Key（至少 8 位）后再保存。');
      return;
    }
    const cl = Number(concurrencyLimit);
    const rl = Number(rateLimitPerMinute);
    if (!Number.isInteger(cl) || cl < 1 || cl > 200) { setError('并发数需为 1~200 的整数'); return; }
    if (!Number.isInteger(rl) || rl < 1 || rl > 10000) { setError('每分钟限速需为 1~10000 的整数'); return; }
    setBusy(true);
    try {
      const input: Parameters<typeof api.patchChannel>[1] = {
        name: nm,
        protocol,
        baseUrl: bu,
        concurrencyLimit: cl,
        rateLimitPerMinute: rl,
        status,
        dataPolicy: { ...channel.dataPolicy, noTraining },
      };
      // Region is frozen once route classifications exist; only send when unchanged or user edited it.
      if (region.trim() && region.trim() !== channel.region) input.region = region.trim();
      if (apiKey.trim()) input.apiKey = apiKey.trim();
      await api.patchChannel(channel.id, input);
      setApiKey('');
      setNotice('渠道配置已保存' + (input.apiKey ? '，新 API Key 已加密入库' : '（API Key 保持不变）') + '。');
      await onSaved();
    } catch (e) {
      setError(errMsg(e));
    } finally { setBusy(false); }
  }

  return (
    <div className="mh-inline-editor ch-edit-form" data-testid={'channel-edit-form-' + channel.id}>
      <b>编辑渠道配置</b>
      <div className="ch-edit-grid">
        <label>渠道名称<input value={name} onChange={(e) => setName(e.target.value)} data-testid="ch-edit-name" maxLength={120} /></label>
        <label>
          接口协议
          <select value={protocol} onChange={(e) => setProtocol(e.target.value)} data-testid="ch-edit-protocol">
            {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        <label className="ch-edit-wide">Base URL<input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} data-testid="ch-edit-baseUrl" spellCheck={false} /></label>
        <label>区域代码<input value={region} onChange={(e) => setRegion(e.target.value)} data-testid="ch-edit-region" maxLength={64} /></label>
        <label>并发数<input value={concurrencyLimit} onChange={(e) => setConcurrencyLimit(e.target.value.replace(/[^0-9]/g, ''))} inputMode="numeric" data-testid="ch-edit-concurrency" /></label>
        <label>每分钟限速<input value={rateLimitPerMinute} onChange={(e) => setRateLimitPerMinute(e.target.value.replace(/[^0-9]/g, ''))} inputMode="numeric" data-testid="ch-edit-rate" /></label>
        <label>
          渠道状态
          <select value={status} onChange={(e) => setStatus(e.target.value as 'active' | 'disabled')} data-testid="ch-edit-status">
            <option value="active">启用（active）</option>
            <option value="disabled">停用（disabled）</option>
          </select>
        </label>
        <label className="ch-edit-wide">API Key（留空保持不变）<input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={originChanged ? '域名已变更，必须输入新 API Key' : '不修改请留空'} autoComplete="off" spellCheck={false} data-testid="ch-edit-apikey" /></label>
      </div>
      <div className="mcx-checks">
        <label><input type="checkbox" checked={noTraining} onChange={(e) => setNoTraining(e.target.checked)} /><span>数据策略：标记「不得用于训练 / 零留存」（dataPolicy.noTraining）</span></label>
      </div>
      {region !== channel.region ? <p className="hint">注意：若该渠道已存在路由分类（route_classification），服务端会冻结区域代码变更（409 CHANNEL_CLASSIFIED），届时请改回原区域代码后再保存。</p> : null}
      {originChanged ? <p className="mcx-warn">你已更改 Base URL 的域名或端口。保存时必须同时输入新 API Key，避免旧密钥发送到新地址。</p> : null}
      {error ? <p className="mcx-error">{error}</p> : null}
      {notice ? <p className="mcx-ok">{notice}</p> : null}
      <div className="mh-model-actions">
        <button type="button" className="solid" disabled={busy} onClick={() => void save()} data-testid="ch-edit-save">{busy ? '保存中…' : '保存渠道配置'}</button>
        <button type="button" className="flat" disabled={busy} onClick={onClose}>取消</button>
      </div>
    </div>
  );
}
