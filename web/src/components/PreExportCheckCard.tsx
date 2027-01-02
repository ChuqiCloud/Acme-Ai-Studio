import { useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';

/**
 * Pre-export local check card (导出前预检). Sits inside the render/export panel so the user sees
 * missing clips, aspect ratio mismatch, subtitle/audio status, running jobs, unresolved blocking
 * annotations and high findings before exporting a review MP4 or project package.
 */
export function PreExportCheckCard({ projectId, revisionId }: { projectId: string; revisionId?: string }): JSX.Element {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const check = useQuery({
    queryKey: ['pre-export-check', projectId, revisionId ?? 'latest'],
    queryFn: async () => api.preExportCheck(projectId, revisionId),
    retry: false,
  });
  const refresh = useMutation({
    mutationFn: async () => api.preExportCheck(projectId, revisionId),
    onSuccess: (data) => { queryClient.setQueryData(['pre-export-check', projectId, revisionId ?? 'latest'], data); setError(null); },
    onError: (e) => setError(e instanceof ApiError ? e.message : (e instanceof Error ? e.message : '预检失败')),
  });
  const report = check.data;
  return (
    <div className="cut-precheck" data-testid="pre-export-check">
      <header className="problockhead">
        <b>导出前预检</b>
        <small>{report ? (report.ready ? '可以导出' : '建议先处理阻断项') + ' · R' + report.revisionNo : '点一下预检当前粗剪'}</small>
        <button type="button" className="flat" data-testid="precheck-refresh-btn" disabled={refresh.isPending || check.isFetching} onClick={() => refresh.mutate()}>{refresh.isPending ? '检查中…' : '重新预检'}</button>
      </header>
      {error ? <p className="error-inline" role="alert">{error}</p> : null}
      {report ? (
        <ul className="cut-precheck-list">
          {report.items.map((it) => (
            <li key={it.id} className={'cut-precheck-item ' + it.status} data-testid={'precheck-' + it.id}>
              <span className={'chip ' + (it.status === 'pass' ? 'ok' : it.status === 'fail' ? 'bad' : 'warn')}>{it.status === 'pass' ? '通过' : it.status === 'fail' ? '阻断' : '提醒'}</span>
              <div><b>{it.label}</b><small>{it.detail}</small></div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
