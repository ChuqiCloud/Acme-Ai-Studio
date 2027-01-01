/**
 * Canonical video aspect-ratio (画幅) handling.
 *
 * Background: video upstreams (e.g. H3 via TokenFree / xAI-compatible /v1/videos) only honour the
 * structured `ratio` field; writing "16:9" in the prompt text is ignored and an omitted ratio
 * defaults to `adaptive` (which produced 4:7 vertical clips for 16:9 projects). This module is the
 * single source of truth for accepted ratio values and project fallback.
 */
import { DomainError } from './errors.js';

export const VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive'] as const;
export type VideoRatio = (typeof VIDEO_RATIOS)[number];

const RATIO_SET = new Set<string>(VIDEO_RATIOS);

/** Returns a normalized ratio string if valid, otherwise null (never throws). */
export function normalizeVideoRatio(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim().toLowerCase();
  if (t === 'adaptive') return 'adaptive';
  return RATIO_SET.has(t) ? t : null;
}

/**
 * Resolves the effective ratio for a video job:
 *   explicit (ratio / aspectRatio) > project.aspect (when supported) > '16:9'.
 * Throws VALIDATION_FAILED when the caller explicitly passed an invalid ratio value.
 */
export function resolveVideoRatio(explicit: unknown, projectAspect?: unknown): string {
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    const normalized = normalizeVideoRatio(explicit);
    if (!normalized) {
      throw new DomainError('VALIDATION_FAILED', '不支持的视频画幅比例「' + String(explicit) + '」，可选：' + VIDEO_RATIOS.join(' / '));
    }
    return normalized;
  }
  const fallback = normalizeVideoRatio(projectAspect);
  return fallback ?? '16:9';
}

/**
 * Ark (Seedance) expresses ratio/resolution either as structured fields (2.x) or as a `--ratio`
 * text suffix on the prompt (1.0). Only append when the prompt does not already carry --ratio.
 */
export function withArkRatioPrompt(prompt: string, ratio: string): string {
  if (ratio === 'adaptive') return prompt;
  if (/(?:^|\s)--ratio(?:\s|=)/.test(prompt)) return prompt;
  return prompt + ' --ratio ' + ratio;
}
