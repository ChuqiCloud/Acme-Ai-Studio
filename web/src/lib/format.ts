import type { BatchNodeState, FrozenQuote } from './types';

const CURRENCY_SIGN: Record<string, string> = { CNY: '¥', USD: '$', EUR: '€' };

/**
 * Money is an integer in minor units everywhere in this codebase. Rendering it as a float rounded
 * with toFixed keeps every intermediate step exact, which is why the studio never adds up prices.
 */
export function money(minor: number, currency = 'CNY'): string {
  const sign = CURRENCY_SIGN[currency] ?? '';
  return sign + (minor / 100).toFixed(2);
}

export function percent(value: number): string {
  return Math.round(value * 100) + '%';
}

export function shortTime(iso: string | null): string {
  if (iso === null) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Remaining lifetime of a quote, in minutes; negative means already expired. */
export function minutesLeft(expiresAt: string): number {
  return Math.floor((Date.parse(expiresAt) - Date.now()) / 60_000);
}

export function expiryLabel(expiresAt: string): string {
  const left = minutesLeft(expiresAt);
  if (left < 0) return '已过期';
  if (left < 1) return '不到 1 分钟';
  return '剩余 ' + left + ' 分钟';
}

export const NODE_STATE_LABEL: Record<BatchNodeState, string> = {
  pending: '待派发',
  ready: '可提交',
  submitting: '生成中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  blocked: '上游阻断',
};

/** Packages the quote priced, grouped so the card shows one line per skill rather than per node. */
export function quoteBySkill(quote: FrozenQuote): Array<{ skillId: string; amount: number; nodes: number }> {
  const map = new Map<string, { skillId: string; amount: number; nodes: number }>();
  for (const item of quote.items) {
    const entry = map.get(item.skillId) ?? { skillId: item.skillId, amount: 0, nodes: 0 };
    entry.amount += item.amount;
    entry.nodes += 1;
    map.set(item.skillId, entry);
  }
  return [...map.values()].sort((a, b) => b.amount - a.amount);
}
