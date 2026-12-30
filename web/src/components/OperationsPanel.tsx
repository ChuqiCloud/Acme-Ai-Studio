import { useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import {
  OPS_SEVERITY_LABEL, opsCards, opsStatusChipClass, opsStatusLabel, alertChipClass, opsCategoryLabel, sortOpsAlerts,
} from '../lib/operations';

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.detailCode === null ? error.message : error.message + '（' + error.detailCode + '）';
  return '读取运维基线失败，请确认当前账号为实例管理员';
}

/**
 * P5-04 operations baseline dashboard: queue depth/latency, pending-review costs, collection
 * failures & expired temporary links, storage headroom, backup freshness and recovery alerts.
 * Only shown to instance administrators.
 */
export function OperationsPanel(): JSX.Element {
  const [refreshing, setRefreshing] = useState(false);
  const overview = useQuery({
    queryKey: ['admin-operations-overview'],
    queryFn: () => api.operationsOverview(),
    refetchInterval: 30_000,
  });

  async function onRefresh(): Promise<void> {
    setRefreshing(true);
    try { await overview.refetch(); } finally { setRefreshing(false); }
  }

  const data = overview.data;
  const cards = data !== undefined ? opsCards(data) : [];
  const alerts = data !== undefined ? sortOpsAlerts(data.alerts) : [];

  return (
    <div className="screenplay capcat opspanel">
      <header className="schead">
        <div>
          <h2>运维基线</h2>
          <p className="muted">定位排队、待核费用、转存失败、存储余量和备份新鲜度。每 30 秒自动刷新。</p>
        </div>
        <div className="scheadctl">
          {data ? <span className={opsStatusChipClass(data.status)}>{opsStatusLabel(data.status)}</span> : null}
          {data ? <small className="muted">采样 {data.generatedAt}</small> : null}
          <button type="button" className="flat" disabled={refreshing || overview.isFetching} onClick={() => void onRefresh()}>
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {overview.isError ? <p className="error" role="alert">{errorText(overview.error)}</p> : null}
      {data === undefined && !overview.isError ? <p className="empty">正在读取运维基线指标…</p> : null}

      {data !== undefined ? (
        <>
          <section className="sceditor opsblock" aria-label="恢复与定位告警">
            <h3 className="scblockhead">告警与处理建议 <small>{alerts.length} 条</small></h3>
            {alerts.length === 0 ? (
              <p className="okline">当前没有触发阈值告警：队列、费用、转存、存储和备份均在基线范围内。</p>
            ) : (
              <ul className="alist opsalertlist">
                {alerts.map((alert) => (
                  <li key={alert.code} className="acard">
                    <div className="arevhead">
                      <span className={alertChipClass(alert.severity)}>{OPS_SEVERITY_LABEL[alert.severity]}</span>
                      <b>{opsCategoryLabel(alert.category)} · {alert.code}</b>
                    </div>
                    <p className="opsmsg">{alert.message}</p>
                    <small className="muted">处理建议：{alert.remedy}</small>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <div className="scgrid altwo opsgrid">
            {cards.map((card) => (
              <section key={card.key} className="sceditor" aria-label={card.title}>
                <h3 className="scblockhead">
                  {card.title}
                  <span className={card.tone === 'critical' ? 'chip crit' : card.tone === 'warning' ? 'chip warn' : 'chip ok'}>{card.headline}</span>
                </h3>
                <ul className="opslines">
                  {card.lines.map((line, idx) => <li key={idx}>{line}</li>)}
                </ul>
              </section>
            ))}
          </div>

          {data.queue.byChannel.length > 0 ? (
            <section className="sceditor opsblock" aria-label="渠道并发与排队分布">
              <h3 className="scblockhead">渠道并发与限流</h3>
              <ul className="alist">
                {data.queue.byChannel.map((ch) => (
                  <li key={ch.channelId} className="acard">
                    <div className="arevhead">
                      <b>{ch.name}</b>
                      <span className={ch.throttled ? 'chip warn' : 'chip neutral'}>{ch.throttled ? '近 5 分钟限流' : '未限流'}</span>
                    </div>
                    <small className="muted">排队 {ch.queued} · 在途 {ch.inFlight} · 并发上限 {ch.concurrencyLimit} · 频率上限 {ch.rateLimitPerMinute}/分</small>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <div className="scgrid altwo opsgrid">
            <section className="sceditor" aria-label="排队与受理未知样本">
              <h3 className="scblockhead">待处理作业样本 <small>{data.queue.sampleStuckJobs.length} 条</small></h3>
              {data.queue.sampleStuckJobs.length === 0 ? <p className="muted">没有排队的待处理样本。</p> : (
                <ul className="opslines">
                  {data.queue.sampleStuckJobs.map((j) => <li key={j.id}><code>{j.id.slice(0, 12)}</code> · 项目 {j.projectId.slice(0, 8)} · {j.state}{j.errorCode ? '（' + j.errorCode + '）' : ''} · 已等待 {Math.round(j.ageMs / 1000)} 秒</li>)}
                </ul>
              )}
            </section>
            <section className="sceditor" aria-label="转存失败与链接过期样本">
              <h3 className="scblockhead">转存失败与过期链接样本</h3>
              {data.collection.failedTransferSamples.length === 0 && data.collection.expiredLinkSamples.length === 0 ? <p className="muted">近期没有转存失败或临时链接过期样本。</p> : (
                <ul className="opslines">
                  {data.collection.failedTransferSamples.slice(0, 5).map((f) => <li key={'f-' + f.jobId + '-' + f.attemptNo}>转存失败 · 作业 <code>{f.jobId.slice(0, 12)}</code> 第 {f.attemptNo} 次 · {f.errorCode ?? 'UNKNOWN'} · {f.updatedAt}</li>)}
                  {data.collection.expiredLinkSamples.slice(0, 5).map((e) => <li key={'e-' + e.id}>链接过期 · 作业 <code>{e.id.slice(0, 12)}</code> · 项目 {e.projectId.slice(0, 8)} · {e.completedAt ?? '—'}</li>)}
                </ul>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
