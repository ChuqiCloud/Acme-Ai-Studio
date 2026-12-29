import { useEffect, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { NODE_STATE_LABEL, percent, shortTime } from '../lib/format';
import { useStudio } from '../state/store';

interface BatchPanelProps {
  projectId: string;
}

/**
 * Progress of the confirmed batch (task P2-07): dependency order, partial success, cancellation of
 * unsent work. The panel polls only while the batch is still moving, so a completed batch stops
 * hitting the API. A cancelled node never implies a refund; the wallet still shows what is held.
 */
export function BatchPanel({ projectId }: BatchPanelProps): JSX.Element | null {
  const queryClient = useQueryClient();
  const batch = useStudio((state) => state.batch);
  const setBatch = useStudio((state) => state.setBatch);
  const setNotice = useStudio((state) => state.setNotice);
  const [confirmCancel, setConfirmCancel] = useState(false);

  // A partial batch has already settled every node (produced + failed): it must stop polling
  // like completed/failed/cancelled, otherwise a terminal batch keeps hitting the API forever.
  const active = batch !== null && !['completed', 'partial', 'failed', 'cancelled'].includes(batch.status);
  const live = useQuery({
    queryKey: ['batch', projectId, batch?.batchId],
    queryFn: async () => api.batch(projectId, batch!.batchId),
    enabled: batch !== null,
    refetchInterval: active ? 2000 : false,
  });

  useEffect(() => {
    if (live.data !== undefined && batch !== null && live.data.updatedAt !== batch.updatedAt) {
      setBatch(live.data);
    }
  }, [live.data, batch, setBatch]);

  const cancel = useMutation({
    mutationFn: async () => api.cancelBatch(projectId, batch!.batchId, []),
    onSuccess: (next) => {
      setBatch(next);
      setConfirmCancel(false);
      setNotice('已取消尚未提交的任务。已提交给供应商的节点无法撤回，也不承诺退款。');
      void queryClient.invalidateQueries({ queryKey: ['budget', projectId] });
    },
    onError: (error: unknown) => {
      setNotice(error instanceof ApiError ? error.message : '取消失败');
    },
  });

  if (batch === null) {
    return (
      <section className="batch empty" aria-label="批次进度">
        <h2>批次进度</h2>
        <p className="muted">还没有已确认的批次。确认报价后，这里会按依赖顺序显示每个节点的状态。</p>
      </section>
    );
  }

  return (
    <section className="batch" aria-label="批次进度">
      <header>
        <h2>批次进度 <small>{batch.batchId.slice(0, 8)}</small></h2>
        <span className={'chip ' + batchStateClass(batch.status)}>{batchStateLabel(batch.status)}</span>
      </header>
      <div className="progress" aria-label={'完成 ' + percent(batch.progress)}>
        <div className="bar"><span style={{ width: percent(batch.progress) }} /></div>
        <span className="muted">
          {batch.settled}/{batch.total} 已结算 · 已产出 {batch.produced} · 失败 {batch.failed} · 阻断 {batch.blocked} · 取消 {batch.cancelled}
        </span>
      </div>
      <ul className="nodes">
        {batch.nodes.map((node) => (
          <li key={node.nodeKey} className={'node ' + node.state}>
            <span className={'dot ' + node.state} aria-hidden="true" />
            <div>
              <b>{node.skillPackageId}</b>
              <small>
                {node.shotId === null ? '共享节点' : '镜头 ' + node.shotId.slice(0, 6)} · {node.outputSlot}#{node.outputIndex}
                {node.dependsOn.length > 0 ? ' · 依赖 ' + node.dependsOn.length : ''}
              </small>
            </div>
            <span className={'state ' + node.state}>
              {NODE_STATE_LABEL[node.state]}
              {node.errorCode !== null ? ' · ' + node.errorCode : ''}
            </span>
          </li>
        ))}
      </ul>
      {batch.status === 'completed' ? (
        <p className="muted small">已完成于 {shortTime(batch.completedAt)}。已成功的候选保留；分镜失败只阻断了依赖它的视频。</p>
      ) : null}
      {active ? (
        <footer className="cancelbar">
          {confirmCancel ? (
            <>
              <p className="warn">取消只停止尚未提交的节点；已提交给供应商的节点仍会继续，取消不承诺退款。</p>
              <button type="button" className="flat" onClick={() => cancel.mutate()} disabled={cancel.isPending || batch.pending === 0 && batch.counts.ready === 0}>
                {cancel.isPending ? '取消中…' : '确认取消未提交任务'}
              </button>
              <button type="button" className="link" onClick={() => setConfirmCancel(false)}>先不取消</button>
            </>
          ) : (
            <button type="button" className="flat" onClick={() => setConfirmCancel(true)}>取消未提交任务…</button>
          )}
        </footer>
      ) : null}
      <p className="muted small">
        报价 {batch.quoteId.slice(0, 8)} · 预留 {batch.reservationId === null ? '待写入' : batch.reservationId.slice(0, 8)}
        {' '}· 取消只停未提交节点，已提交的节点不退款
      </p>
    </section>
  );
}

function batchStateLabel(status: string): string {
  switch (status) {
    case 'completed': return '已完成';
    case 'failed': return '失败';
    case 'cancelled': return '已取消';
    case 'partial': return '部分成功';
    case 'running': return '执行中';
    default: return status;
  }
}

function batchStateClass(status: string): string {
  switch (status) {
    case 'completed': return 'ok';
    case 'failed': case 'cancelled': return 'warn';
    default: return 'neutral';
  }
}
