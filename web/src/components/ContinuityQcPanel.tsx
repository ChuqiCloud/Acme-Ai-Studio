import { useMemo, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useStudio } from '../state/store';
import { patchProjectSelection } from '../lib/workspaceSelection';
import type { ContinuityFinding, ContinuityRun } from '../lib/types';

/**
 * Continuity QC panel (穿帮检查工作台):
 * - Run a check on the currently selected shot (anchor: neighbours before/after) or the whole
 *   timeline / episode with the configured vision model (falls back to free local rules when no
 *   vision model is configured).
 * - Each finding shows severity, category, shot pair, evidence and suggestion, with the four
 *   product actions from the plan: 修复问题镜 (queues a pending image-repair confirmation card),
 *   查看两镜 (jumps the focus to both shots), 标记为剧情需要 (records a locked plot memory),
 *   忽略本次提醒 / 标记已解决.
 */
const SEV_LABEL: Record<string, string> = { high: '严重', medium: '中等', low: '轻微' };
const STATUS_LABEL: Record<string, string> = { open: '待处理', story_intent: '剧情需要', ignored: '已忽略', repairing: '返修中', resolved: '已解决' };
const CAT_LABEL: Record<string, string> = { wardrobe: '人物服装', hairstyle: '发型/外貌', scene_time: '场景/时间', lighting: '光线', prop: '道具', voice: '角色音色', aspect: '画幅', plot: '剧情连续性', character: '人物设定', other: '其他' };

function errMsg(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.detailCode === 'NO_SHOTS') return '当前剧集还没有分镜，无法检查。';
    if (e.detailCode === 'NOT_ENOUGH_CLIPS') return '时间线至少需要 2 个镜头才能做连续性对比。';
    if (e.detailCode === 'CUT_REVISION_REQUIRED') return '还没有保存粗剪版本，请先保存一版。';
    if (e.detailCode === 'SHOT_REQUIRED') return '请先在镜头列表选中一镜再检查相邻镜头，或直接点击「检查当前剧集镜头」。';
    if (e.detailCode === 'SECRET_BOX_UNAVAILABLE') return '服务端密钥盒未就绪，无法调用视觉模型。';
    if (e.code === 'FORBIDDEN') return e.message;
    return e.message;
  }
  return e instanceof Error ? e.message : '穿帮检查失败';
}

export function ContinuityQcPanel({ projectId }: { projectId: string }): JSX.Element {
  const queryClient = useQueryClient();
  const focus = useStudio((s) => s.focus);
  const setFocus = useStudio((s) => s.setFocus);
  const setPanel = useStudio((s) => s.setPanel);
  const setConversation = useStudio((s) => s.setConversation);
  const setAssistantOpen = useStudio((s) => s.setAssistantOpen);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'open'>('open');
  const [latestRun, setLatestRun] = useState<ContinuityRun | null>(null);
  const [repairCard, setRepairCard] = useState<{ actionRequestId: string; conversationId: string | null } | null>(null);

  const findings = useQuery({ queryKey: ['continuity-findings', projectId, filter], queryFn: async () => api.continuityFindings(projectId, filter === 'open' ? { status: 'open', limit: 100 } : { limit: 100 }) });
  const runs = useQuery({ queryKey: ['continuity-runs', projectId], queryFn: async () => api.continuityRuns(projectId, 5) });
  const selectedShotId = focus.shotIds && focus.shotIds.length > 0 ? focus.shotIds[0]! : null;

  const list: ContinuityFinding[] = (findings.data?.findings ?? []) as ContinuityFinding[];
  // Always render server-authoritative finding rows so status changes (ignore / story_intent /
  // repair / resolve) immediately reflect real state and never resurrect stale 'open' snapshots.
  const displayList = useMemo(() => list, [list]);

  const runCheck = async (scope: 'anchor' | 'timeline' | 'episode', mode: 'auto' | 'rule_only'): Promise<void> => {
    const effScope: 'anchor' | 'timeline' | 'episode' = scope === 'anchor' && !selectedShotId ? 'episode' : scope;
    setBusy(scope + mode); setError(null); setNotice(null);
    try {
      const payload: Record<string, unknown> = { scope: effScope, mode };
      if (effScope === 'anchor' && selectedShotId) {
        payload.shotId = selectedShotId;
        if (focus.episodeId) payload.episodeId = focus.episodeId;
      } else if (effScope === 'episode' && focus.episodeId) {
        payload.episodeId = focus.episodeId;
      }
      const res = await api.runContinuityCheck(projectId, payload);
      if (res && res.id) {
        setLatestRun(res);
        setNotice(res.status === 'failed' ? ('检查失败：' + (res.errorMessage || res.errorCode || '')) : ('检查完成：' + res.findingCount + ' 条问题（高 ' + res.highCount + '）' + (res.visionUsed ? '，视觉模型 ' + (res.modelId || '') : '，未配置视觉模型时已用本地规则') + (res.costMinor > 0 ? '，消耗 token 费用 ' + (res.costMinor / 100).toFixed(2) + ' 元' : '')));
      }
      await queryClient.invalidateQueries({ queryKey: ['continuity-findings', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['continuity-runs', projectId] });
    } catch (e) { setError(errMsg(e)); } finally { setBusy(null); }
  };

  const act = async (f: ContinuityFinding, action: 'repair' | 'story_intent' | 'ignore' | 'resolve' | 'reopen', note?: string): Promise<void> => {
    setBusy(f.id + action); setError(null); setNotice(null);
    try {
      const res = await api.actOnFinding(projectId, f.id, { action, ...(note ? { note } : {}) });
      if (action === 'repair') {
        if (res.actionRequestId) {
          setRepairCard({ actionRequestId: res.actionRequestId, conversationId: res.conversationId });
          setNotice('已生成图片修复确认卡（不会自动扣费），请在右侧「AI 质检与返修」确认费用后执行。');
        } else {
          setNotice('已标记为返修中。');
        }
      }
      else if (action === 'story_intent') setNotice('已标记为剧情需要，并写入项目剧情记忆（已锁定）。');
      else if (action === 'ignore') setNotice('已忽略本次提醒。');
      else setNotice('已更新问题状态。');
      await queryClient.invalidateQueries({ queryKey: ['continuity-findings', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['project-memory', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['continuity-runs', projectId] });
    } catch (e) { setError(errMsg(e)); } finally { setBusy(null); }
  };

  return (
    <section className="continuityqc" aria-label="穿帮检查" data-testid="continuity-qc-panel">
      <header className="problockhead">
        <b>AI 穿帮检查</b>
        <small>{latestRun ? ('上次检查：' + latestRun.findingCount + ' 条（高 ' + latestRun.highCount + ' · 中 ' + latestRun.mediumCount + '）') : (runs.data?.runs[0] ? ('上次检查：' + runs.data.runs[0].findingCount + ' 条（高 ' + runs.data.runs[0].highCount + '）') : '选中镜头或检查整条时间线')}</small>
      </header>
      <div className="qc-actions">
        <button type="button" className="solid" data-testid="qc-run-shot-btn" disabled={busy !== null} onClick={() => void runCheck('anchor', 'auto')}>{busy === 'anchorauto' ? '检查中…' : (selectedShotId ? '检查当前选中镜头及前后镜' : '检查当前剧集镜头')}</button>
        <button type="button" className="flat" data-testid="qc-run-timeline-btn" disabled={busy !== null} onClick={() => void runCheck('timeline', 'auto')}>{busy === 'timelineauto' ? '检查中…' : '检查整条时间线'}</button>
        <button type="button" className="flat" data-testid="qc-run-rule-btn" disabled={busy !== null} onClick={() => void runCheck('anchor', 'rule_only')} title="只用免费本地规则检查，不调用视觉模型">本地规则快检（免费）</button>
        <button type="button" className="flat" onClick={() => setFilter((v) => v === 'open' ? 'all' : 'open')}>{filter === 'open' ? '只看待处理' : '全部状态'}</button>
      </div>
      {error ? <p className="error-inline" role="alert">{error}</p> : null}
      {notice ? <p className="hint" role="status" data-testid="qc-notice">{notice}</p> : null}
      {repairCard ? (
        <div className="qc-card-bar" data-testid="qc-repair-card-bar">
          <span>待确认图片生成卡已就绪（确认后才会扣费生成）。</span>
          <button type="button" className="solid" data-testid="qc-open-card-btn" onClick={() => {
            if (repairCard.conversationId) setConversation(repairCard.conversationId);
            void queryClient.invalidateQueries({ queryKey: ['messages', repairCard.conversationId] });
            void queryClient.invalidateQueries({ queryKey: ['conversation-actions'] });
            void queryClient.invalidateQueries({ queryKey: ['conversations', projectId] });
            setAssistantOpen(true);
          }}>打开确认卡</button>
        </div>
      ) : null}
      {latestRun && latestRun.status === 'completed' && latestRun.errorCode ? <p className="hint">提示：{latestRun.errorCode} {latestRun.errorMessage}</p> : null}
      {displayList.length === 0 ? (
        <p className="muted small" data-testid="qc-empty">还没有待处理的穿帮问题。选中镜头点「检查当前选中镜头及前后镜」，或检查整条时间线；也可让导演助手在对话里直接做穿帮检查。</p>
      ) : (
        <ol className="qc-list">
          {displayList.map((f) => (
            <li key={f.id} className={'qc-item sev-' + f.severity} data-testid="qc-finding-item" data-severity={f.severity} data-status={f.status}>
              <div className="qc-item-head">
                <span className={'chip ' + (f.severity === 'high' ? 'bad' : f.severity === 'medium' ? 'warn' : 'neutral')} data-testid="qc-item-severity">{SEV_LABEL[f.severity] || f.severity}</span>
                <span className="chip neutral">{CAT_LABEL[f.category] || f.category}</span>
                <b>{f.title}</b>
                <span className="muted small">{f.source === 'rule' ? '本地规则' : '视觉模型'}</span>
                <span className={'chip ' + (f.status === 'open' ? 'warn' : f.status === 'story_intent' ? 'ok' : 'neutral')} data-testid="qc-item-status">{STATUS_LABEL[f.status] || f.status}</span>
              </div>
              {(f.shotANo || f.shotBNo) ? <div className="qc-item-shots">第 {f.shotANo ?? '?'} 镜 → 第 {f.shotBNo ?? '?'} 镜</div> : null}
              {f.detail ? <p className="qc-item-detail">{f.detail}</p> : null}
              {f.suggestion ? <p className="qc-item-sugg"><b>修复建议：</b>{f.suggestion}</p> : null}
              {f.actionNote ? <p className="muted small">处理记录：{f.actionNote}</p> : null}
              <div className="qc-item-ops">
                {f.shotAId ? <button type="button" className="flat" data-testid="qc-view-shots" onClick={() => { patchProjectSelection(projectId, { shotId: f.shotAId! }); setFocus({ shotIds: [f.shotAId!, f.shotBId].filter(Boolean) as string[], shotLabels: [f.shotANo ? '第 ' + f.shotANo + ' 镜' : '', f.shotBNo ? '第 ' + f.shotBNo + ' 镜' : ''].filter(Boolean) }); setPanel('pro'); }}>查看两镜</button> : null}
                {f.status !== 'resolved' && f.status !== 'repairing' ? <button type="button" className="solid" data-testid="qc-repair-btn" disabled={busy !== null} onClick={() => void act(f, 'repair')}>{busy === f.id + 'repair' ? '生成确认卡…' : '修复问题镜'}</button> : null}
                {f.status !== 'story_intent' ? <button type="button" className="flat" data-testid="qc-story-btn" disabled={busy !== null} onClick={() => void act(f, 'story_intent', '用户确认按剧情需要保留')}>标记为剧情需要</button> : null}
                {f.status !== 'ignored' && f.status !== 'resolved' ? <button type="button" className="flat" data-testid="qc-ignore-btn" disabled={busy !== null} onClick={() => void act(f, 'ignore')}>忽略本次提醒</button> : null}
                {f.status !== 'open' && f.status !== 'resolved' ? <button type="button" className="flat" onClick={() => void act(f, 'reopen')}>重新打开</button> : null}
                {f.status === 'open' ? <button type="button" className="flat" onClick={() => void act(f, 'resolve')}>标记已解决</button> : null}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
