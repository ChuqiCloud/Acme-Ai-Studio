import { useEffect, useState, type JSX } from 'react';
import { api, ApiError } from '../lib/api';
import type { Capability, ResolvedModelMetadata } from '../lib/types';

function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : '请求失败';
}

export function ModelContextEditor(props: {
  modelId: string;
  capability: Capability | undefined;
  onSaved: () => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { modelId, capability, onSaved, onClose } = props;
  const limits = capability?.limits ?? {};
  const limitsKey = JSON.stringify({
    cw: limits.contextWindow ?? null,
    mo: limits.maxOutputTokens ?? null,
    th: limits.autoCompactThreshold ?? null,
    ac: limits.autoCompactEnabled ?? null,
    vis: limits.supportsVision ?? null,
    rea: limits.supportsReasoning ?? null,
  });
  const [contextWindow, setContextWindow] = useState<string>(typeof limits.contextWindow === 'number' ? String(limits.contextWindow) : '');
  const [maxOutputTokens, setMaxOutputTokens] = useState<string>(typeof limits.maxOutputTokens === 'number' ? String(limits.maxOutputTokens) : '');
  const [thresholdPct, setThresholdPct] = useState<string>(String(Math.round((typeof limits.autoCompactThreshold === 'number' ? limits.autoCompactThreshold : 0.8) * 100)));
  const [autoCompactEnabled, setAutoCompactEnabled] = useState<boolean>(limits.autoCompactEnabled !== false);
  const [supportsVision, setSupportsVision] = useState<boolean | null>(typeof limits.supportsVision === 'boolean' ? limits.supportsVision : null);
  const [supportsReasoning, setSupportsReasoning] = useState<boolean | null>(typeof limits.supportsReasoning === 'boolean' ? limits.supportsReasoning : null);

  // Keep inputs & summary in sync when capability limits refresh externally (or after reset/smart-fill).
  useEffect(() => {
    const l = capability?.limits ?? {};
    setContextWindow(typeof l.contextWindow === 'number' ? String(l.contextWindow) : '');
    setMaxOutputTokens(typeof l.maxOutputTokens === 'number' ? String(l.maxOutputTokens) : '');
    setThresholdPct(String(Math.round((typeof l.autoCompactThreshold === 'number' ? l.autoCompactThreshold : 0.8) * 100)));
    setAutoCompactEnabled(l.autoCompactEnabled !== false);
    setSupportsVision(typeof l.supportsVision === 'boolean' ? l.supportsVision : null);
    setSupportsReasoning(typeof l.supportsReasoning === 'boolean' ? l.supportsReasoning : null);
  }, [capability?.id, limitsKey]);
  const [resolved, setResolved] = useState<ResolvedModelMetadata | null>(null);
  const [sourceLabel, setSourceLabel] = useState<string>('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.lookupModelMetadata(modelId, capability?.id)
      .then((res) => {
        if (cancelled) return;
        setResolved(res.effective);
        const labels: Record<string, string> = {
          'user': '用户自定义设置',
          'models.dev-cache': 'models.dev 在线缓存（' + (res.meta.provider ?? '多平台') + '）',
          'models.dev-snapshot': '内置 models.dev 快照（' + (res.meta.provider ?? '官方') + '）',
          'default': '通用保守默认值（未在 models.dev 匹配到精确同名模型）',
        };
        setSourceLabel(labels[res.effective.source] ?? res.effective.source);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [modelId, capability?.id, limitsKey]);

  async function save(): Promise<void> {
    if (!capability) { setError('该模型尚未有具体模型能力记录，请先添加该用途（如 text.chat）'); return; }
    setBusy('save'); setError(null); setNotice(null);
    try {
      const cwRaw = contextWindow.trim();
      const moRaw = maxOutputTokens.trim();
      const cw = cwRaw ? Number(cwRaw) : 0;
      const mo = moRaw ? Number(moRaw) : 0;
      const pct = Number(thresholdPct);
      if (!Number.isFinite(cw) || cw < 0 || (cw > 0 && cw < 1024)) { setError('上下文窗口请留空（自动跟随元数据）或填写 ≥1024 的整数'); return; }
      if (!Number.isFinite(mo) || mo < 0 || (mo > 0 && mo < 256)) { setError('最大输出 tokens 请留空（跟随元数据/规划配置）或填写 ≥256 的整数'); return; }
      if (!Number.isFinite(pct) || pct < 10 || pct > 95) { setError('自动压缩阈值需在 10% 到 95% 之间'); return; }
      const saved = await api.patchModelContext(capability.id, {
        contextWindow: cw,
        maxOutputTokens: mo,
        autoCompactThreshold: pct / 100,
        autoCompactEnabled,
        ...(supportsVision !== null ? { supportsVision } : {}),
        ...(supportsReasoning !== null ? { supportsReasoning } : {}),
      });
      if (saved.resolvedMetadata?.resolved) setResolved(saved.resolvedMetadata.resolved);
      setNotice('已保存「' + modelId + '」的上下文与自动压缩设置。');
      await onSaved();
    } catch (e) {
      setError(errMsg(e));
    } finally { setBusy(null); }
  }

  async function smartFill(): Promise<void> {
    if (!capability) { setError('该模型暂无具体能力记录，请先添加用途'); return; }
    setBusy('smart'); setError(null); setNotice(null);
    try {
      const res = await api.applyModelMetadata(capability.id);
      const lim = res.limits ?? {};
      if (typeof lim.contextWindow === 'number') setContextWindow(String(lim.contextWindow));
      if (typeof lim.maxOutputTokens === 'number') setMaxOutputTokens(String(lim.maxOutputTokens));
      if (typeof lim.autoCompactThreshold === 'number') setThresholdPct(String(Math.round(lim.autoCompactThreshold * 100)));
      if (typeof lim.autoCompactEnabled === 'boolean') setAutoCompactEnabled(lim.autoCompactEnabled);
      if (typeof lim.supportsVision === 'boolean') setSupportsVision(lim.supportsVision);
      if (typeof lim.supportsReasoning === 'boolean') setSupportsReasoning(lim.supportsReasoning);
      if (res.resolvedMetadata?.resolved) setResolved(res.resolvedMetadata.resolved);
      setNotice('已从 models.dev 公开元数据智能填充并保存：contextWindow=' + String(lim.contextWindow ?? '') + '，maxOutputTokens=' + String(lim.maxOutputTokens ?? '') + '。');
      await onSaved();
    } catch (e) {
      setError(errMsg(e));
    } finally { setBusy(null); }
  }

  return (
    <div className="mh-inline-editor mcx-editor" data-testid={'model-context-editor-' + modelId}>
      <div className="mcx-head">
        <b>上下文与智能压缩设置</b>
        {resolved ? (
          <span className="hint" data-testid="model-context-resolved">
            当前生效：窗口 {resolved.contextWindow.toLocaleString()} tokens · 最大输出 {resolved.maxOutputTokens.toLocaleString()} tokens
            {sourceLabel ? ' · 来源：' + sourceLabel : ''}
          </span>
        ) : null}
      </div>
      <div className="mcx-grid">
        <label>
          上下文窗口（tokens，留空自动）
          <input data-testid="ctx-input-contextWindow" value={contextWindow} onChange={(e) => setContextWindow(e.target.value.replace(/[^0-9]/g, ''))} placeholder="自动（models.dev）" inputMode="numeric" />
        </label>
        <label>
          最大输出 tokens（留空自动）
          <input data-testid="ctx-input-maxOutputTokens" value={maxOutputTokens} onChange={(e) => setMaxOutputTokens(e.target.value.replace(/[^0-9]/g, ''))} placeholder="自动（32768）" inputMode="numeric" />
        </label>
        <label>
          自动压缩阈值（%）
          <input data-testid="ctx-input-autoCompactThreshold" value={thresholdPct} onChange={(e) => setThresholdPct(e.target.value.replace(/[^0-9]/g, ''))} placeholder="80" inputMode="numeric" />
        </label>
      </div>
      <div className="mcx-checks">
        <label><input type="checkbox" checked={autoCompactEnabled} onChange={(e) => setAutoCompactEnabled(e.target.checked)} /><span>启用跨轮历史自动智能压缩</span></label>
        <label><input type="checkbox" checked={supportsVision === true} onChange={(e) => setSupportsVision(e.target.checked ? true : false)} /><span>支持视觉输入（图片）</span></label>
        <label><input type="checkbox" checked={supportsReasoning === true} onChange={(e) => setSupportsReasoning(e.target.checked ? true : false)} /><span>支持推理标记</span></label>
      </div>
      <p className="hint">模型在对话中还可通过 <code>compact_context</code> 工具自主选择性压缩较早的工具结果或历史区间；压缩在本轮后续请求中持续生效且不修改数据库原始记录，聊天历史永不删除。</p>
      {error ? <p className="mcx-error">{error}</p> : null}
      {notice ? <p className="mcx-ok">{notice}</p> : null}
      <div className="mh-model-actions">
        <button type="button" className="solid" disabled={busy !== null} onClick={() => void save()} data-testid="ctx-save-btn">{busy === 'save' ? '保存中…' : '保存设置'}</button>
        <button type="button" className="flat" disabled={busy !== null} onClick={() => void smartFill()} data-testid="ctx-smart-fill-btn">{busy === 'smart' ? '填充中…' : '从 models.dev 智能填充'}</button>
        <button type="button" className="flat" disabled={busy !== null} onClick={onClose}>收起</button>
      </div>
    </div>
  );
}
