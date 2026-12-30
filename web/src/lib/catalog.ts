import type { CapabilityStatus, ContractMatrixRow, ContractRun } from './types';

/**
 * Pure presentation rules for the capability catalog (task P3-06): status/protocol labels, the
 * per-capability contract summary and the grouping of confirmations and runs. Kept in one module
 * with no React imports so the same rules are unit-tested against the shipped TypeScript.
 */
export const CAPABILITY_STATUS_LABEL: Record<CapabilityStatus, string> = {
  pending_verification: '待验证',
  trial: '试用',
  enabled: '已启用',
  paused: '已暂停',
  retired: '已退役',
};

export const CAPABILITY_STATUS_TONE: Record<CapabilityStatus, 'ok' | 'warn' | 'neutral'> = {
  pending_verification: 'neutral',
  trial: 'warn',
  enabled: 'ok',
  paused: 'warn',
  retired: 'neutral',
};

export const CHANNEL_PROTOCOL_LABEL: Record<string, string> = {
  openai_compatible: 'OpenAI 兼容',
  anthropic_compatible: 'Anthropic 兼容',
  xai_video: 'Grok 视频 (xai_video)',
  ark_video: 'Seedance / Ark (ark_video)',
  mock_vendor: 'Mock 供应商',
  runway: 'Runway',
  luma: 'Luma',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
  internal_http: '内部 HTTP',
};

export function protocolLabel(protocol: string): string {
  return CHANNEL_PROTOCOL_LABEL[protocol] ?? protocol;
}

export function comboStatusLabel(status: 'passed' | 'failed' | 'never'): string {
  return status === 'passed' ? '通过' : status === 'failed' ? '失败' : '未运行';
}

export interface ContractSummary {
  total: number;
  supported: number;
  passed: number;
  failed: number;
  never: number;
  verified: number;
}

/** Counts the combos of one matrix row: only supported combinations count toward progress. */
export function contractSummary(row: ContractMatrixRow): ContractSummary {
  const summary: ContractSummary = { total: row.combos.length, supported: 0, passed: 0, failed: 0, never: 0, verified: 0 };
  for (const combo of row.combos) {
    if (!combo.supported) continue;
    summary.supported += 1;
    if (combo.status === 'passed') summary.passed += 1;
    else if (combo.status === 'failed') summary.failed += 1;
    else summary.never += 1;
    if (combo.verified) summary.verified += 1;
  }
  return summary;
}

/** True when every supported combination is both passed and written back into the capability. */
export function fullyVerified(row: ContractMatrixRow): boolean {
  const summary = contractSummary(row);
  return summary.supported > 0 && summary.verified === summary.supported;
}

export interface RunCaseGroup {
  passed: number;
  failed: number;
  skipped: number;
}

export function caseCounts(run: Pick<ContractRun, 'cases'>): RunCaseGroup {
  const counts: RunCaseGroup = { passed: 0, failed: 0, skipped: 0 };
  for (const item of run.cases) counts[item.status] += 1;
  return counts;
}

/** Stable key for the runs list: identifies one channel capability combination run. */
export function runKey(run: Pick<ContractRun, 'id'>): string {
  return run.id;
}

/**
 * Merges one model-specific price row into a channel rate card version without dropping other
 * models' or operations' rows. Model-specific rows use variant = modelId and spec.modelId = modelId.
 */
export function mergeModelRateItems(
  existing: Array<{ operation: string; unit: string; variant?: string; unitAmount: number; minimumCharge?: number; spec?: Record<string, unknown> }>,
  next: { modelId: string; operation: string; unit: 'token' | 'image' | 'second' | 'request' | 'minute'; unitAmount: number; minimumCharge: number },
): Array<{ operation: string; unit: string; variant: string; unitAmount: number; minimumCharge: number; spec?: Record<string, unknown> }> {
  const modelId = next.modelId.trim();
  const kept = existing
    .filter((item) => {
      if (item.operation !== next.operation || item.unit !== next.unit) return true;
      const pinnedModel = typeof item.spec?.modelId === 'string' ? item.spec.modelId : null;
      if (pinnedModel !== null) return pinnedModel !== modelId;
      return item.variant !== modelId;
    })
    .map((item) => ({
      operation: item.operation,
      unit: item.unit,
      variant: item.variant ?? 'default',
      unitAmount: item.unitAmount,
      minimumCharge: item.minimumCharge ?? 0,
      ...(item.spec !== undefined && Object.keys(item.spec).length > 0 ? { spec: item.spec } : {}),
    }));
  return [
    ...kept,
    { operation: next.operation, unit: next.unit, variant: modelId, unitAmount: next.unitAmount, minimumCharge: next.minimumCharge, spec: { modelId } },
  ];
}

/** Converts a decimal yuan string (e.g. "0.04") to integer minor units (fen). */
export function yuanToMinor(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [whole, frac = ''] = trimmed.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}
