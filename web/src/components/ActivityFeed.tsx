import { useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { shortTime } from '../lib/format';
import { describeProjectEvent } from '../lib/events';

/**
 * Project activity feed (task P3-01: 项目活动记录).
 *
 * Reads the append-only project event log and renders each record as one readable line: a
 * translated title, a detail built from the stored payload, the raw type as a tooltip and the
 * server timestamp. The event cursor only pages forward (oldest first), so the feed asks for one
 * bounded page, shows the newest records first, and says so when older records remain unloaded.
 */
export function ActivityFeed({ projectId, limit = 100, compact = false }: { projectId: string; limit?: number; compact?: boolean }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const query = useQuery({
    queryKey: ['project-events', projectId, limit],
    queryFn: async () => api.projectEvents(projectId, undefined, limit),
  });
  const events = (query.data?.events ?? []).slice().reverse();
  const visible = compact || !expanded ? events.slice(0, compact ? 6 : 8) : events;
  const hasMore = query.data?.nextCursor !== null && query.data?.nextCursor !== undefined;

  return (
    <div className="activitybody">
      {query.isError ? (
        <p className="error" role="alert">{query.error instanceof ApiError ? query.error.message : '无法读取活动记录'}</p>
      ) : query.isLoading ? (
        <p className="muted">读取中…</p>
      ) : events.length === 0 ? (
        <p className="muted">这个项目还没有事件。</p>
      ) : (
        <>
          <ul className="eventlist">
            {visible.map((event) => {
              const line = describeProjectEvent(event);
              return (
                <li key={event.id}>
                  <span className="etitle">{line.title}</span>
                  {line.detail === '' ? null : <span className="edetail">{line.detail}</span>}
                  <small className="etime" title={event.type}>{shortTime(event.createdAt)}</small>
                </li>
              );
            })}
          </ul>
          <div className="eventfoot">
            {events.length > 8 && !compact ? (
              <button className="link" type="button" onClick={() => setExpanded(!expanded)}>
                {expanded ? '收起' : '显示全部 ' + events.length + ' 条'}
              </button>
            ) : null}
            {hasMore ? <span className="muted small">仅显示最近 {limit} 条，更早的记录未加载</span> : null}
          </div>
        </>
      )}
    </div>
  );
}
