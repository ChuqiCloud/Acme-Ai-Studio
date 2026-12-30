import type { OperationsAlert, OperationsOverview, OpsSeverity } from './types';

export type { OperationsOverview, OperationsAlert };

export const OPS_SEVERITY_LABEL: Record<OpsSeverity, string> = {
  info: '提示',
  warning: '警告',
  critical: '严重',
};

export function opsStatusLabel(status: OperationsOverview['status']): string {
  if (status === 'critical') return '存在严重告警';
  if (status === 'warning') return '存在警告项';
  return '运行正常';
}

export function opsStatusChipClass(status: OperationsOverview['status']): string {
  if (status === 'critical') return 'chip crit';
  if (status === 'warning') return 'chip warn';
  return 'chip ok';
}

export function alertChipClass(severity: OpsSeverity): string {
  if (severity === 'critical') return 'chip crit';
  if (severity === 'warning') return 'chip warn';
  return 'chip neutral';
}

export function opsCategoryLabel(category: OperationsAlert['category']): string {
  switch (category) {
    case 'queue': return '队列延迟';
    case 'cost': return '待核费用';
    case 'collection': return '转存失败';
    case 'storage': return '存储余量';
    case 'backup': return '备份新鲜度';
    case 'recovery': return '恢复就绪';
    default: return category;
  }
}

export function formatOpsDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + ' 毫秒';
  if (ms < 60_000) return (ms / 1000).toFixed(1) + ' 秒';
  if (ms < 3_600_000) return (ms / 60_000).toFixed(1) + ' 分钟';
  return (ms / 3_600_000).toFixed(1) + ' 小时';
}

export function formatOpsMoney(minor: number, currency = 'CNY'): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return sign + currency + ' ' + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
}

export interface OpsCardSummary {
  key: string;
  title: string;
  headline: string;
  tone: 'ok' | 'warning' | 'critical';
  lines: string[];
}

/** Builds the six dashboard cards from a single overview payload. */
export function opsCards(overview: OperationsOverview): OpsCardSummary[] {
  const q = overview.queue;
  const queueTone: OpsCardSummary['tone'] = q.waitP95Ms !== null && q.waitP95Ms > overview.thresholds.queueLagP95Ms * 4
    ? 'critical'
    : (q.dueQueued > overview.thresholds.queueBacklogMax || (q.waitP95Ms !== null && q.waitP95Ms > overview.thresholds.queueLagP95Ms)) ? 'warning' : 'ok';

  const c = overview.costs;
  const costTone: OpsCardSummary['tone'] = c.budgets.overBudgetProjects > 0
    ? 'critical'
    : c.pendingReview.count > overview.thresholds.pendingReviewCountMax ? 'warning' : 'ok';

  const col = overview.collection;
  const colTone: OpsCardSummary['tone'] = col.failures24h > overview.thresholds.collectionFailures24hMax * 3
    ? 'critical'
    : (col.failures24h > overview.thresholds.collectionFailures24hMax || col.expiredLinks24h > overview.thresholds.expiredLinks24hMax) ? 'warning' : 'ok';

  const st = overview.storage;
  const stTone: OpsCardSummary['tone'] = st.status === 'critical' || st.status === 'warning' ? st.status : 'ok';

  const b = overview.backups;
  const bTone: OpsCardSummary['tone'] = b.status === 'critical' || b.status === 'missing' ? 'critical' : b.status === 'stale' ? 'warning' : 'ok';

  const r = overview.recovery;
  const rTone: OpsCardSummary['tone'] = !r.rtoReady || r.unclosedUnknownAcceptance > 0 ? 'warning' : 'ok';

  return [
    {
      key: 'queue', title: '排队与队列延迟', headline: '到期未领取 ' + q.dueQueued + ' 个', tone: queueTone,
      lines: [
        '队列总作业 ' + q.totalJobs + ' 个（queued ' + (q.byState.queued ?? 0) + '，in-flight ' + r.remoteInFlight + '）',
        '排队等待 p50 ' + formatOpsDuration(q.waitP50Ms) + ' / p95 ' + formatOpsDuration(q.waitP95Ms) + ' / 最大 ' + formatOpsDuration(q.waitMaxMs),
        '发件箱待投递 ' + q.outboxPending + ' 条 · 过期租约 ' + q.activeLeasesExpired + ' 个 · 受理未知 ' + q.acceptanceUnknown + ' 个',
      ],
    },
    {
      key: 'cost', title: '待核费用与预算', headline: '待核 ' + c.pendingReview.count + ' 笔', tone: costTone,
      lines: [
        '实付账单累计 ' + formatOpsMoney(c.totalBilledAmount, c.currency) + '（入账 ' + (c.bookedCharges ?? c.totalCharges) + ' 笔）',
        '待核费用预估风险 ' + formatOpsMoney(c.pendingReview.estimatedRiskAmount, c.currency) + '（仅预估，未计入实付）',
        '超预算项目 ' + c.budgets.overBudgetProjects + ' 个 · 紧张项目 ' + c.budgets.tightProjects + ' 个',
      ],
    },
    {
      key: 'collection', title: '转存失败与链接过期', headline: '24h 失败 ' + col.failures24h + ' 次', tone: colTone,
      lines: [
        '当前转存中 ' + col.collectingNow + ' 个 · 最老转存已持续 ' + formatOpsDuration(col.oldestCollectingAgeMs),
        '临时链接过期共 ' + col.expiredLinksTotal + ' 个（24h 内 ' + col.expiredLinks24h + ' 个）',
        ...Object.entries(col.failuresByCode).slice(0, 3).map(([k, v]) => k + '：' + v + ' 次'),
      ],
    },
    {
      key: 'storage', title: '存储余量', headline: st.disk ? '可用 ' + st.disk.freeHuman : '文件 ' + st.mediaObjectFiles + ' 个', tone: stTone,
      lines: [
        '媒体目录占用 ' + st.mediaBytesHuman + '（' + st.mediaObjectFiles + ' 个对象文件）',
        st.disk ? '磁盘总量 ' + st.disk.totalHuman + '，可用比例 ' + (st.disk.freeRatio * 100).toFixed(1) + '%' : '文件系统容量信息不可用（当前平台不支持 statfs）',
        st.sqliteDbBytes !== null ? 'SQLite 数据库文件 ' + (st.sqliteDbBytes / 1024 / 1024).toFixed(2) + ' MiB' : 'PostgreSQL 模式（数据库容量由数据库服务单独监控）',
      ],
    },
    {
      key: 'backup', title: '备份新鲜度', headline: b.status === 'missing' ? '未找到备份' : '距今 ' + formatOpsDuration(b.ageMs), tone: bTone,
      lines: [
        b.lastBackupAt ? '最近备份：' + b.lastBackupAt : '尚未产生备份记录（运行 deploy/backup.sh）',
        '清单校验：' + (b.manifestVerified ? '已通过' : '未通过或元数据缺失') + ' · 备份目录：' + (b.lastBackupPath ?? '—'),
        '新鲜度目标：预警 ' + overview.thresholds.backupWarnHours + ' 小时 / 严重 ' + overview.thresholds.backupCriticalHours + ' 小时',
      ],
    },
    {
      key: 'recovery', title: '恢复就绪与未决项', headline: r.rtoReady ? 'RTO 就绪' : 'RTO 未就绪', tone: rTone,
      lines: [
        'RPO 目标（备份预警窗口）：' + r.rpoTargetHours + ' 小时',
        '远端在途作业 ' + r.remoteInFlight + ' 个 · 受理未知未决 ' + r.unclosedUnknownAcceptance + ' 个',
        '恢复前需人工核对的阻塞项 ' + r.blockingJobs + ' 项（恢复前先 reconcile 未知受理）',
      ],
    },
  ];
}

/** Sorts alerts by severity (critical first), then category for stable display. */
export function sortOpsAlerts(alerts: readonly OperationsAlert[]): OperationsAlert[] {
  const rank: Record<OpsSeverity, number> = { critical: 0, warning: 1, info: 2 };
  return [...alerts].sort((a, b) => rank[a.severity] - rank[b.severity] || a.category.localeCompare(b.category) || a.code.localeCompare(b.code));
}
