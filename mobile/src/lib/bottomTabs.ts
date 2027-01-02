/**
 * Bottom five-tab navigation model and review helpers (preview.17). Pure TypeScript with no
 * React Native imports so it runs under node --test and is shared by App.tsx and UI screens.
 */
import type { ShotReviewSummary } from './types';

export type BottomTabKey = 'home' | 'projects' | 'create' | 'assets' | 'me';

export interface BottomTabDefinition {
  key: BottomTabKey;
  /** Short label under the icon. */
  label: string;
  /** Simple linear/character icon rendered as text (no icon font dependency). */
  icon: string;
}

/** Fixed order of the bottom bar: 首页 / 项目 / 创作 / 素材 / 我的. */
export const BOTTOM_TABS: readonly BottomTabDefinition[] = [
  { key: 'home', label: '首页', icon: '⌂' },
  { key: 'projects', label: '项目', icon: '▦' },
  { key: 'create', label: '创作', icon: '✚' },
  { key: 'assets', label: '素材', icon: '▧' },
  { key: 'me', label: '我的', icon: '◎' },
];

export function isBottomTabKey(value: string): value is BottomTabKey {
  return value === 'home' || value === 'projects' || value === 'create' || value === 'assets' || value === 'me';
}

/**
 * Maps a remote-mode screen name to the tab that owns it. Unknown screens fall back to 首页 so
 * navigation never leaves the tab bar without a selected item.
 */
export function tabForScreen(screenName: string): BottomTabKey {
  switch (screenName) {
    case 'home':
      return 'home';
    case 'projects':
    case 'shots':
    case 'shot':
    case 'multi-review':
      return 'projects';
    case 'create':
    case 'remote-create':
    case 'upload':
      return 'create';
    case 'assets':
      return 'assets';
    case 'me':
    case 'notifications':
    case 'sync':
      return 'me';
    default:
      return 'home';
  }
}

/**
 * Frame number -> HH:MM:SS:FF timecode using nominal integer frame rate (fpsNum / fpsDen rounded,
 * e.g. 24/1 -> 24, 25/1 -> 25, 30000/1001 -> 30). Invalid fps falls back to 24/1; negative or
 * non-finite frames clamp to 0.
 */
export function formatTimecode(frame: number, fpsNum: number, fpsDen: number): string {
  const safeFrame = Number.isFinite(frame) ? Math.max(0, Math.floor(frame)) : 0;
  const num = Number.isFinite(fpsNum) && fpsNum > 0 ? fpsNum : 24;
  const den = Number.isFinite(fpsDen) && fpsDen > 0 ? fpsDen : 1;
  const nominal = Math.max(1, Math.round(num / den));
  const ff = safeFrame % nominal;
  const totalSeconds = Math.floor(safeFrame / nominal);
  const ss = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const mm = totalMinutes % 60;
  const hh = Math.floor(totalMinutes / 60);
  const pad = (n: number): string => (n < 10 ? '0' + n : String(n));
  return pad(hh) + ':' + pad(mm) + ':' + pad(ss) + ':' + pad(ff);
}

export interface ShotReviewProgress {
  total: number;
  approved: number;
  rejected: number;
  pending: number;
  needsRecheck: number;
}

type ProgressRow = Pick<ShotReviewSummary, 'needsRecheck' | 'latestDecision' | 'blockingAnnotationCount' | 'annotationCount'>;

/**
 * Counts one project's shots into 已通过 / 已驳回 / 待审 / 待复核. A shot needing recheck always
 * counts as 待复核 (even if its stale latest decision was approved/rejected), so the buckets sum
 * to total and a stale decision never reads as a clean pass.
 */
export function shotReviewProgress(shots: readonly ProgressRow[]): ShotReviewProgress {
  let approved = 0;
  let rejected = 0;
  let pending = 0;
  let needsRecheck = 0;
  for (const s of shots) {
    if (s.needsRecheck) {
      needsRecheck += 1;
    } else if (s.latestDecision !== null) {
      if (s.latestDecision.decision === 'approved') approved += 1;
      else rejected += 1;
    } else {
      pending += 1;
    }
  }
  return { total: shots.length, approved, rejected, pending, needsRecheck };
}

/** Label for a media kind filter / badge. */
export type MediaKindFilter = 'all' | 'image' | 'video' | 'audio' | 'document';

export function mediaKindLabel(kind: MediaKindFilter): string {
  switch (kind) {
    case 'all':
      return '全部';
    case 'image':
      return '图片';
    case 'video':
      return '视频';
    case 'audio':
      return '音频';
    case 'document':
      return '文档';
  }
}
