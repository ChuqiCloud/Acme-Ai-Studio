/**
 * P3-08 rough cut timeline helpers. Pure functions, no React: the cut workspace and its tests
 * share the same rules for frame/time conversion, clip ordering, trim validation and shortage
 * decisions, cue labels and the revision history.
 */
import type { CutClip, CutClipInput, CutCue, CutCueInput, CutRevision, CutRevisionSummary, MediaManifest } from './types';

export const DEFAULT_FPS_NUM = 25;
export const DEFAULT_FPS_DEN = 1;

/** Seconds from integer frames at a rational fps, one decimal place. */
export function cutSeconds(frames: number, fpsNum = DEFAULT_FPS_NUM, fpsDen = DEFAULT_FPS_DEN): string {
  const seconds = (frames * fpsDen) / fpsNum;
  return seconds.toFixed(1) + ' 秒';
}

/** SRT-style timestamp for a preview label; the export itself is computed on the server. */
export function cutTimecode(frames: number, fpsNum = DEFAULT_FPS_NUM, fpsDen = DEFAULT_FPS_DEN): string {
  const ms = Math.round((frames * 1000 * fpsDen) / fpsNum);
  const safe = Math.max(0, ms);
  const mm = Math.floor((safe % 3_600_000) / 60_000);
  const ss = Math.floor((safe % 60_000) / 1000);
  const p = (n: number, w: number) => String(n).padStart(w, '0');
  return p(mm, 2) + ':' + p(ss, 2) + '.' + String(safe % 1000).padStart(3, '0');
}

export interface CutClipDraft {
  key: string;
  shotId: string;
  shotNo: number;
  title: string;
  sourceFrames: number;
  candidateId: string | null;
  /** Bound media_object (video take or image file) when placed via mediaObjectId instead of candidateId. */
  mediaObjectId?: string | null;
  sourceKind?: 'image' | 'video' | null;
  label?: string;
  /** Source in/out points in frames (half-open). */
  inFrame: number;
  outFrame: number;
  /** Requested duration on the timeline; defaults to the source range length. */
  durationFrames: number;
  shortageAction: 'hold' | 'shorten' | null;
}

/** Builds a draft row from a shot (a freshly added clip has no trims yet). */
export function draftFromShot(shot: { shotId?: string; id?: string; shotNo: number; title: string; durationFrames: number }, key: string): CutClipDraft {
  const shotId = shot.shotId ?? shot.id ?? '';
  return {
    key, shotId, shotNo: shot.shotNo, title: shot.title, sourceFrames: shot.durationFrames, candidateId: null,
    inFrame: 0, outFrame: shot.durationFrames, durationFrames: shot.durationFrames, shortageAction: null,
  };
}

/** Builds a draft row for a concrete media_object (e.g. a generated video take) linked to a shot. */
export function draftFromMedia(shot: { id?: string; shotId?: string; shotNo: number; title: string; durationFrames: number }, media: { id: string; kind: 'image' | 'video'; durationMs?: number | null; label?: string }, key: string, fpsNum = DEFAULT_FPS_NUM, fpsDen = DEFAULT_FPS_DEN): CutClipDraft {
  const base = draftFromShot(shot, key);
  const durationFrames = media.kind === 'video' && media.durationMs != null && media.durationMs > 0
    ? Math.max(1, Math.round((media.durationMs * fpsNum) / (1000 * fpsDen)))
    : base.sourceFrames;
  return {
    ...base, candidateId: null, mediaObjectId: media.id, sourceKind: media.kind,
    sourceFrames: durationFrames, inFrame: 0, outFrame: durationFrames, durationFrames,
    label: media.label ?? (media.kind === 'video' ? '视频素材' : '图片素材'),
  };
}

/** Rebuilds editable drafts from a saved revision (using its stored trim and target length). */
export function draftFromRevision(revision: CutRevision, shotDurations?: Map<string, number>): CutClipDraft[] {
  return revision.clips.map((clip) => {
    const boundVideo = clip.mediaObjectId != null && clip.sourceKind === 'video';
    const capacity = shotDurations?.get(clip.shotId) ?? (boundVideo ? Math.max(clip.outFrame, clip.inFrame + clip.durationFrames) : Math.max(clip.outFrame, clip.inFrame + clip.durationFrames));
    return {
      key: clip.shotId + ':' + clip.clipOrder, shotId: clip.shotId, shotNo: clip.shotNo, title: clip.title,
      sourceFrames: capacity,
      candidateId: clip.candidateId,
      mediaObjectId: clip.mediaObjectId ?? null,
      sourceKind: clip.sourceKind ?? null,
      inFrame: clip.inFrame, outFrame: clip.outFrame,
      durationFrames: clip.durationFrames,
      // Restore hold only when the saved revision actually held frames; do not re-mark a shortened range.
      shortageAction: clip.holdFrames > 0 ? 'hold' : null,
    };
  });
}

/** Moves the clip at index by delta, keeping every other clip's relative order. */
export function moveClip<T>(items: readonly T[], index: number, delta: number): T[] {
  const next = index + delta;
  if (index < 0 || index >= items.length || next < 0 || next >= items.length) return [...items];
  const copy = [...items];
  const [item] = copy.splice(index, 1);
  if (item === undefined) return [...items];
  copy.splice(next, 0, item);
  return copy;
}

/** Number of missing frames for a draft, and whether the choice is still unresolved. */
export function selectedSourceFrames(draft: Pick<CutClipDraft, 'inFrame' | 'outFrame' | 'sourceFrames'>): number {
  const range = draft.outFrame - draft.inFrame;
  return Number.isInteger(range) && range > 0 ? range : Math.max(0, draft.sourceFrames);
}

export function shortageOf(draft: Pick<CutClipDraft, 'sourceFrames' | 'durationFrames' | 'inFrame' | 'outFrame'>): number {
  return Math.max(0, draft.durationFrames - selectedSourceFrames(draft));
}

/** True when the draft cannot be saved yet: trim out of range or an unresolved shortage. */
export function clipDraftProblem(draft: CutClipDraft): string | null {
  if (!Number.isInteger(draft.inFrame) || !Number.isInteger(draft.outFrame)) return '源入出点必须是整数帧';
  if (draft.inFrame < 0) return '源入点不能小于 0';
  if (draft.outFrame <= draft.inFrame) return '源出点必须大于源入点';
  if (draft.mediaObjectId != null && draft.sourceKind === 'video') {
    // Video source duration is verified by ffprobe at render time (duration_ms may be null on vendor MP4s).
  } else if (draft.outFrame > draft.sourceFrames) return '源出点不能超过镜头时长（' + draft.sourceFrames + ' 帧）';
  if (!Number.isInteger(draft.durationFrames) || draft.durationFrames <= 0) return '目标时长必须是正整数帧';
  if (shortageOf(draft) > 0 && draft.shortageAction === null) return '素材短缺 ' + shortageOf(draft) + ' 帧，请选择定帧补足或缩短';
  return null;
}

/** Resulting duration on the timeline after the shortage choice. */
export function effectiveDuration(draft: CutClipDraft): number {
  const shortage = shortageOf(draft);
  if (shortage > 0 && draft.shortageAction === 'shorten') return selectedSourceFrames(draft);
  return draft.durationFrames;
}

/** Builds the request clip list from drafts. */
export function clipsInputFromDrafts(drafts: CutClipDraft[]): CutClipInput[] {
  return drafts.map((draft) => {
    const outage = shortageOf(draft) > 0 && draft.shortageAction !== null;
    return {
      key: draft.key, shotId: draft.shotId,
      ...(draft.candidateId !== null ? { candidateId: draft.candidateId } : {}),
      ...(draft.candidateId === null && draft.mediaObjectId != null ? { mediaObjectId: draft.mediaObjectId } : {}),
      inFrame: draft.inFrame, outFrame: draft.outFrame, durationFrames: draft.durationFrames,
      ...(outage ? { shortageAction: draft.shortageAction as 'hold' | 'shorten' } : {}),
    };
  });
}

/** Clip positions (target offsets) for a set of drafts, matching the server's packing. */
export function draftLayout(drafts: CutClipDraft[]): Array<{ key: string; order: number; targetIn: number; targetOut: number; duration: number }> {
  let cursor = 0;
  return drafts.map((draft, index) => {
    const duration = effectiveDuration(draft);
    const item = { key: draft.key, order: index + 1, targetIn: cursor, targetOut: cursor + duration, duration };
    cursor += duration;
    return item;
  });
}

export function layoutTotalFrames(drafts: CutClipDraft[]): number {
  return drafts.reduce((sum, draft) => sum + effectiveDuration(draft), 0);
}

/** Label for a clip in the timeline: "01 雾中海岬" (shot number is the stable script number, not the position). */
export function clipHeadline(clip: Pick<CutClip, 'shotNo' | 'title'>): string {
  return String(clip.shotNo).padStart(2, '0') + ' ' + clip.title;
}

/** Draft label showing a direct media binding when present. */
export function draftHeadline(draft: Pick<CutClipDraft, 'shotNo' | 'title' | 'mediaObjectId' | 'sourceKind' | 'label'>): string {
  const base = String(draft.shotNo).padStart(2, '0') + ' ' + draft.title;
  if (draft.mediaObjectId == null) return base;
  const tag = draft.sourceKind === 'video' ? '视频素材' : '图片素材';
  return base + '（' + tag + '）';
}

export interface DisplayCue {
  id: string;
  scope: 'clip' | 'sequence';
  /** Absolute sequence frame range after resolving clip-relative cues. */
  startFrame: number;
  endFrame: number;
  text: string;
  /** For clip cues: the timeline order (1-based) of the clip the cue follows; null for sequence cues. */
  followsOrder: number | null;
  anchorLabel: string;
}

/** Resolves every cue to absolute timeline frames for display, ordered by start then end. */
export function displayCues(revision: CutRevision): DisplayCue[] {
  const byId = new Map(revision.clips.map((clip) => [clip.id, clip]));
  const cues = revision.cues.map((cue): DisplayCue => {
    if (cue.scope === 'clip') {
      const clip = cue.clipId === null ? undefined : byId.get(cue.clipId);
      const base = clip?.targetInFrame ?? 0;
      const order = clip?.clipOrder ?? null;
      return {
        id: cue.id, scope: cue.scope, startFrame: base + cue.startFrame, endFrame: base + cue.endFrame, text: cue.text,
        followsOrder: order, anchorLabel: order === null ? '随片段（未知片段）' : '随第 ' + order + ' 段',
      };
    }
    return { id: cue.id, scope: cue.scope, startFrame: cue.startFrame, endFrame: cue.endFrame, text: cue.text, followsOrder: null, anchorLabel: '序列绝对时间' };
  });
  cues.sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame || a.id.localeCompare(b.id));
  return cues;
}

/** Finds which clip occupies an absolute timeline frame (half-open), or null past the end. */
export function clipAtFrame(revision: Pick<CutRevision, 'clips' | 'totalFrames'>, frame: number): CutClip | null {
  if (frame < 0 || frame >= revision.totalFrames) return null;
  return revision.clips.find((clip) => frame >= clip.targetInFrame && frame < clip.targetOutFrame) ?? null;
}

/** Cues visible at one absolute timeline frame. */
export function cuesAtFrame(cues: DisplayCue[], frame: number): DisplayCue[] {
  return cues.filter((cue) => frame >= cue.startFrame && frame < cue.endFrame);
}

/** Revision history rows newest first, marking the latest snapshot as current. */
export function revisionRows(revisions: CutRevisionSummary[]): Array<CutRevisionSummary & { isLatest: boolean; label: string }> {
  const sorted = [...revisions].sort((a, b) => b.revisionNo - a.revisionNo);
  return sorted.map((row, index) => ({
    ...row, isLatest: index === 0,
    label: 'R' + row.revisionNo + ' · ' + row.clipCount + ' 段 · ' + row.cueCount + ' 条字幕 · ' + row.totalFrames + ' 帧',
  }));
}

/** Short badge for a save note or revision. */
export function cutRevisionBadge(revision: Pick<CutRevision, 'revisionNo' | 'clips' | 'cues' | 'totalFrames'>, fpsNum: number, fpsDen: number): string {
  return 'R' + revision.revisionNo + ' · ' + revision.clips.length + ' 段 ' + cutSeconds(revision.totalFrames, fpsNum, fpsDen) + ' · ' + revision.cues.length + ' 条字幕';
}

/** Preview text for the export panel once the manifest is known. */
export function manifestSummary(manifest: MediaManifest): string {
  const withFile = manifest.clips.filter((clip) => clip.fileId !== null).length;
  return manifest.clips.length + ' 段 · ' + manifest.cues.length + ' 条字幕 · ' + (manifest.durationMs / 1000).toFixed(1) + ' 秒 · ' + withFile + ' 段已有媒体文件';
}

/** Validates a cue draft before it is added locally. */
export function cueDraftProblem(input: { scope: 'clip' | 'sequence'; clipKey: string | null; startFrame: number; endFrame: number; text: string }, clips: CutClipDraft[], totalFrames: number): string | null {
  if (input.text.trim().length === 0) return '字幕文字不能为空';
  if (/[\r\n]/.test(input.text)) return '字幕必须是一行';
  if (!Number.isInteger(input.startFrame) || !Number.isInteger(input.endFrame)) return '起止帧必须是整数';
  if (input.startFrame < 0 || input.endFrame <= input.startFrame) return '结束帧必须大于开始帧';
  if (input.scope === 'clip') {
    const clip = clips.find((item) => item.key === input.clipKey);
    if (clip === undefined) return '请选择字幕跟随的片段';
    if (input.endFrame > effectiveDuration(clip)) return '字幕超出片段时长（' + effectiveDuration(clip) + ' 帧）';
  } else if (input.endFrame > totalFrames) {
    return '字幕超出序列总时长（' + totalFrames + ' 帧）';
  }
  return null;
}

/** Editable cue row used by the conductor. */
export interface CueDraft extends CutCueInput {
  key: string;
}

/** Builds cue inputs from drafts; clip cues carry clipKey, sequence cues omit it. */
export function cuesInputFromDrafts(drafts: CueDraft[]): CutCueInput[] {
  return drafts.map((draft) => ({
    scope: draft.scope, ...(draft.scope === 'clip' && draft.clipKey !== undefined ? { clipKey: draft.clipKey } : {}),
    startFrame: draft.startFrame, endFrame: draft.endFrame, text: draft.text,
    ...(draft.language === undefined ? {} : { language: draft.language }),
  }));
}

/** Draft cues restored from a saved revision (matching clip keys stay by shotId:order). */
export function cueDraftsFromRevision(revision: CutRevision): CueDraft[] {
  const keyByClip = new Map(revision.clips.map((clip) => [clip.id, clip.shotId + ':' + clip.clipOrder]));
  return revision.cues.map((cue: CutCue): CueDraft => {
    const key = cue.clipId === null ? undefined : keyByClip.get(cue.clipId);
    return {
      key: cue.id, scope: cue.scope, ...(key === undefined ? {} : { clipKey: key }),
      startFrame: cue.startFrame, endFrame: cue.endFrame, text: cue.text, language: cue.language,
    };
  });
}
