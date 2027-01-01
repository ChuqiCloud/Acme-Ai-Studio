import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useStudio } from '../state/store';

/**
 * Bottom workstation status bar:
 * - Saved / context indicator on the left
 * - Live task pills: 生成中 N · 待确认 M · 失败 K (click to open a lightweight task popover with jump/cancel/retry)
 */
export function TaskStatusBar({ projectId, saveStateText }: { projectId: string; saveStateText?: string }): JSX.Element {
  const setPanel = useStudio((s) => s.setPanel);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLElement | null>(null);
  const panel = useStudio((s) => s.panel);

  useEffect(() => {
    setOpen(false);
  }, [panel, projectId]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node | null;
      if (rootRef.current && t && !rootRef.current.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const gens = useQuery({
    queryKey: ['statusbar-generations', projectId],
    queryFn: async () => {
      try { return await api.listProjectJobs(projectId, 80); } catch { return { jobs: [] }; }
    },
    refetchInterval: 8000,
  });
  const convId = useStudio((s) => s.activeConversationId);
  const actionsQ = useQuery({
    queryKey: ['statusbar-actions', convId],
    queryFn: async () => {
      if (!convId) return { actions: [] };
      try { return await api.conversationActions(convId); } catch { return { actions: [] }; }
    },
    refetchInterval: 8000,
  });

  const summary = useMemo(() => {
    const items: Array<Record<string, unknown>> = ((gens.data?.jobs ?? []) as unknown as Array<Record<string, unknown>>);
    let running = 0, failed = 0, done = 0;
    const failedRows: Array<Record<string, unknown>> = [];
    const runningRows: Array<Record<string, unknown>> = [];
    for (const it of items) {
      const st = String(it.state || it.status || '').toLowerCase();
      if (['queued', 'submitting', 'accepted', 'collecting', 'running', 'processing', 'submitted', 'pending', 'paused'].includes(st)) {
        running += 1;
        if (runningRows.length < 12) runningRows.push(it);
      } else if (['failed', 'error', 'rejected', 'expired', 'cancelled', 'acceptance_unknown', 'submit_unknown'].includes(st)) {
        failed += 1;
        if (failedRows.length < 12) failedRows.push(it);
      } else if (['succeeded', 'completed', 'ready', 'success'].includes(st)) done += 1;
    }
    const acts = actionsQ.data?.actions ?? [];
    const pendingConfirm = acts.filter((a) => a.status === 'pending').length;
    return { running, failed, done, pendingConfirm, runningRows, failedRows, pendingActs: acts.filter((a) => a.status === 'pending').slice(0, 8) };
  }, [gens.data, actionsQ.data]);

  return (
    <footer ref={rootRef} className="task-statusbar" data-testid="task-statusbar">
      <div className="tsb-left">
        <span className="tsb-saved"><span className="tsb-dot" />{saveStateText || '工作台已就绪 · 草稿自动保留'}</span>
        <span className="tsb-hint">按 Ctrl+K 随时呼叫 AI · @ 引用资产 · / 调用 Skill</span>
      </div>
      <div className="tsb-right">
        <button type="button" className={'tsb-pill running' + (open ? ' on' : '')} data-testid="tsb-tasks-btn" onClick={() => setOpen((v) => !v)} title="打开全站任务中心">
          任务中心
        </button>
        <span className="tsb-pill running">生成中 {summary.running}</span>
        <button type="button" className="tsb-pill pending" onClick={() => { setPanel('chat'); }} title="查看待确认生成卡">待确认 {summary.pendingConfirm}</button>
        <button type="button" className="tsb-pill failed" onClick={() => setOpen(true)} title="查看失败任务">失败 {summary.failed}</button>
      </div>
      {open ? (
        <div className="tsb-popover" data-testid="tsb-popover">
          <div className="tsb-pop-head">
            <b>全站任务状态</b>
            <span className="muted small">已完成 {summary.done}</span>
            <button type="button" className="flat tsb-mini" onClick={() => { void gens.refetch(); void actionsQ.refetch(); }}>刷新</button>
            <button type="button" className="flat tsb-mini" onClick={() => setOpen(false)}>关闭</button>
          </div>
          {summary.pendingActs.length > 0 ? (
            <div className="tsb-group">
              <div className="tsb-gtitle">等待你确认（{summary.pendingConfirm}）</div>
              {summary.pendingActs.map((a) => (
                <div key={String(a.id)} className="tsb-row">
                  <span>{String(a.toolName || '生成任务')}</span>
                  <button type="button" className="link" onClick={() => { setPanel('chat'); setOpen(false); }}>去确认</button>
                </div>
              ))}
            </div>
          ) : null}
          {summary.runningRows.length > 0 ? (
            <div className="tsb-group">
              <div className="tsb-gtitle">正在执行（{summary.running}）</div>
              {summary.runningRows.map((it, idx) => (
                <div key={String(it.id || idx)} className="tsb-row">
                  <span>{String(it.kind || it.model || '媒体生成')} · {String(it.status || it.state || '')}</span>
                  <button type="button" className="link" onClick={() => { setPanel('pro'); setOpen(false); }}>查看</button>
                </div>
              ))}
            </div>
          ) : null}
          {summary.failedRows.length > 0 ? (
            <div className="tsb-group">
              <div className="tsb-gtitle">失败 / 异常（{summary.failed}）</div>
              {summary.failedRows.map((it, idx) => (
                <div key={String(it.id || idx)} className="tsb-row failed-row">
                  <span>{String(it.errorMessage || it.errorCode || it.kind || '生成失败')}</span>
                  <button type="button" className="link" onClick={() => {
                    setPanel('pro');
                    useStudio.getState().setAssistantOpen(true);
                    useStudio.getState().requestChatPrompt('项目里有失败的生成任务（错误：' + String(it.errorMessage || it.errorCode || '未知') + '）。请用 list_generations 查明具体失败原因，并只针对失败的那部分给出重试或换模型方案（先告诉我再执行）。', true, useStudio.getState().activeConversationId, 'global-assistant');
                    setOpen(false);
                  }}>让 AI 处理</button>
                </div>
              ))}
            </div>
          ) : null}
          {summary.running === 0 && summary.failed === 0 && summary.pendingConfirm === 0 ? (
            <p className="muted small" style={{ padding: '8px 4px', margin: 0 }}>当前没有正在跑、待确认或失败的任务。发起生成后可跨页面在这里查看进度。</p>
          ) : null}
          <div className="tsb-pop-foot">
            <span className="muted small">当前面板：{panel}</span>
            <button type="button" className="link" onClick={() => { void queryClient.invalidateQueries({ queryKey: ['statusbar-generations', projectId] }); setPanel('pro'); setOpen(false); }}>去视频制作页 →</button>
          </div>
        </div>
      ) : null}
    </footer>
  );
}
