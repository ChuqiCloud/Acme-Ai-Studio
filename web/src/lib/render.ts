import type { RenderOutput, RenderSummary } from './types';

/**
 * Presentation helpers for render history rows (task P3-09). They are kept as pure functions
 * so the labels can be unit tested without mounting React, and so the history list never has
 * to fetch each render's full report to render a row.
 */

export interface RenderHistoryLike {
  status: RenderSummary['status'];
  format: RenderSummary['format'];
  kind?: RenderSummary['kind'];
  reportStatus: RenderSummary['reportStatus'];
  errorCode: string | null;
}

/** One-line probe verdict for a render history row. */
export function renderReportLabel(row: RenderHistoryLike): string {
  if (row.status === 'failed') return '失败 · ' + (row.errorCode ?? 'RENDER_FAILED');
  if (row.status === 'pending' || row.status === 'running') return row.status === 'pending' ? '等待中' : '渲染中';
  if (row.reportStatus === 'passed') return '报告通过';
  if (row.reportStatus === 'warning') return '报告有提醒';
  if (row.reportStatus === 'failed') return '报告未通过';
  return '未生成报告';
}

/** Chip tone for a render history row: passed is ok, warning is warn, failures are bad. */
export function renderReportTone(row: RenderHistoryLike): 'ok' | 'warn' | 'bad' | 'blue' {
  if (row.status === 'failed' || row.reportStatus === 'failed') return 'bad';
  if (row.reportStatus === 'warning') return 'warn';
  if (row.reportStatus === 'passed') return 'ok';
  return 'blue';
}

/** Button label for downloading one output of a render. */
export function renderOutputLabel(output: Pick<RenderOutput, 'kind'>): string {
  if (output.kind === 'mp4') return '下载 MP4';
  if (output.kind === 'package') return '下载工程包 ZIP';
  if (output.kind === 'srt') return '下载 SRT';
  return '下载清单 JSON';
}

/** Short label for a render's format. */
export function renderFormatLabel(format: RenderSummary['format']): string {
  return format === 'mp4' ? 'MP4' : '工程包';
}

/** Short label for a render's purpose. */
export function renderKindLabel(kind: NonNullable<RenderSummary['kind']>): string {
  return kind === 'review' ? '审片' : '交付';
}

/** Trims an API timestamp to a minute-precision local-looking display string. */
export function renderTimeLabel(iso: string): string {
  return iso.length >= 16 ? iso.slice(0, 16).replace('T', ' ') : iso;
}
