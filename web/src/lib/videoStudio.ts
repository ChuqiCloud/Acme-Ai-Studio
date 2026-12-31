import type {
  CutRevision, MediaObjectItem, ProShotState, VideoModelRouteOption, VideoTakeRecord,
} from './types';
import {
  DEFAULT_FPS_DEN, DEFAULT_FPS_NUM, draftFromMedia, draftFromRevision,
  clipsInputFromDrafts, effectiveDuration, type CutClipDraft,
} from './timeline';

/** Keeps newest-first takes for one shot (server already orders created_at DESC). */
export function takesForShot(takes: readonly VideoTakeRecord[], shotId: string): VideoTakeRecord[] {
  return takes.filter((t) => t.shotId === shotId);
}

export function unassignedVideoTakes(takes: readonly VideoTakeRecord[]): VideoTakeRecord[] {
  return takes.filter((t) => t.shotId === null || t.shotId === '');
}

/** Latest succeeded video take for a shot (first in created_at DESC order). */
export function latestReadyTakeForShot(takes: readonly VideoTakeRecord[], shotId: string): VideoTakeRecord | null {
  return takesForShot(takes, shotId).find((t) => t.phase === 'succeeded' && t.fileId !== null && t.mediaObjectId !== null) ?? null;
}

/** True while any video job is still queued or running upstream. */
export function hasActiveVideoJobs(takes: readonly VideoTakeRecord[]): boolean {
  return takes.some((t) => t.phase === 'queued' || t.phase === 'running');
}

export interface KeyframeOption {
  /** mediaObjectId (preferred by video adapters) or null if only a fileId is known. */
  mediaObjectId: string | null;
  fileId: string;
  label: string;
  origin: 'shot-adopted' | 'shot-candidate' | 'media-library' | 'media-file';
  createdAt: string;
}

/**
 * Candidate keyframe images for a shot, best-first:
 *  1. adopted in-cut image candidate (or latest ready image candidate)
 *  2. other ready image candidates on this shot
 *  3. image media objects in the project library (manual uploads / generated images)
 * Deduplicated by fileId/mediaObjectId.
 */
export function keyframeOptionsForShot(
  shot: Pick<ProShotState, 'candidates' | 'current'> | undefined,
  mediaObjects: readonly MediaObjectItem[],
  limit = 24,
): KeyframeOption[] {
  const out: KeyframeOption[] = [];
  const seen = new Set<string>();
  const push = (opt: KeyframeOption) => {
    const key = opt.fileId;
    if (seen.has(key) || opt.fileId === '') return;
    seen.add(key);
    out.push(opt);
  };

  if (shot) {
    const ready = shot.candidates.filter((c) => c.status === 'ready' && c.fileId);
    const adopted = shot.current
      ? ready.find((c) => c.id === shot.current!.candidateId)
      : undefined;
    const ordered = [
      ...(adopted ? [adopted] : []),
      ...[...ready].filter((c) => c.id !== adopted?.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    ];
    ordered.forEach((c, i) => {
      push({
        mediaObjectId: c.mediaObjectId,
        fileId: c.fileId!,
        label: (adopted?.id === c.id ? '已采纳首帧' : '分镜候选图') + (i === 0 && !adopted ? '（最新）' : ''),
        origin: adopted?.id === c.id ? 'shot-adopted' : 'shot-candidate',
        createdAt: c.createdAt,
      });
    });
  }

  // Also pair media_objects to candidate fileIds so mediaObjectId is always populated when possible.
  const moByFile = new Map<string, MediaObjectItem>();
  for (const m of mediaObjects) {
    if (m.kind === 'image') moByFile.set(m.fileId, m);
  }
  for (const o of out) {
    if (!o.mediaObjectId) {
      const m = moByFile.get(o.fileId);
      if (m) o.mediaObjectId = m.id;
    }
  }

  const libraryImages = mediaObjects
    .filter((m) => m.kind === 'image')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const m of libraryImages) {
    push({
      mediaObjectId: m.id, fileId: m.fileId, label: '项目图片素材', origin: 'media-library', createdAt: m.createdAt,
    });
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

export function defaultKeyframeForShot(
  shot: Pick<ProShotState, 'candidates' | 'current'> | undefined,
  mediaObjects: readonly MediaObjectItem[],
): KeyframeOption | null {
  const opts = keyframeOptionsForShot(shot, mediaObjects, 8);
  // Prefer a keyframe with a mediaObjectId so it can be sent straight to video.firstFrame.
  return opts.find((o) => o.mediaObjectId !== null) ?? null;
}

/** Builds a draft for a media object attached to a specific shot (or fallback shot). */
export function draftForVideoTake(
  shot: { id?: string; shotId?: string; shotNo: number; title: string; durationFrames: number },
  take: VideoTakeRecord,
  key: string,
  fpsNum = DEFAULT_FPS_NUM,
  fpsDen = DEFAULT_FPS_DEN,
): CutClipDraft {
  const media: { id: string; kind: 'video'; durationMs?: number | null; label: string } = {
    id: take.mediaObjectId ?? '',
    kind: 'video',
    durationMs: take.durationMs,
    label: '视频 ' + take.model.slice(0, 20),
  };
  const durationFrames = media.durationMs && media.durationMs > 0
    ? Math.max(1, Math.round((media.durationMs * fpsNum) / (1000 * fpsDen)))
    : Math.max(1, Math.round(take.durationSeconds * fpsNum / fpsDen));
  return {
    ...draftFromMedia(shot, { ...media, durationMs: durationFrames * 1000 * fpsDen / fpsNum }, key, fpsNum, fpsDen),
    sourceFrames: durationFrames,
    inFrame: 0,
    outFrame: durationFrames,
    durationFrames,
  };
}

export interface ShotClipPlacement {
  draft: CutClipDraft;
  replacedExisting: boolean;
}

/**
 * Replaces (or appends) a shot's clip inside an existing timeline draft list using a chosen
 * video media_object. Keeps every other shot's clip untouched.
 */
export function placeVideoInDrafts(
  baseDrafts: readonly CutClipDraft[],
  shot: { id?: string; shotId?: string; shotNo: number; title: string; durationFrames: number },
  media: { id: string; kind: 'video' | 'image'; durationMs?: number | null },
  newKey: string,
  fpsNum = DEFAULT_FPS_NUM,
  fpsDen = DEFAULT_FPS_DEN,
): CutClipDraft[] {
  const shotId = shot.id ?? shot.shotId ?? '';
  const durationFrames = media.kind === 'video' && media.durationMs && media.durationMs > 0
    ? Math.max(1, Math.round((media.durationMs * fpsNum) / (1000 * fpsDen)))
    : shot.durationFrames;
  const draft: CutClipDraft = {
    ...draftFromMedia(shot, { ...media, durationMs: durationFrames * 1000 * fpsDen / fpsNum }, newKey, fpsNum, fpsDen),
    sourceFrames: durationFrames, inFrame: 0, outFrame: durationFrames, durationFrames,
  };
  const idx = baseDrafts.findIndex((d) => d.shotId === shotId);
  if (idx < 0) return [...baseDrafts, draft];
  const next = [...baseDrafts];
  next[idx] = { ...draft, inFrame: 0 };
  return next;
}

/**
 * Picks the best ready take for every shot (explicit preferred map wins, else latest succeeded video,
 * else latest ready image candidate/media object) and builds a complete rough-cut draft list.
 */
export function buildRoughCutDraftsFromShots(
  shots: ReadonlyArray<{ shotId: string; shotNo: number; title: string; durationFrames: number; candidates?: ProShotState['candidates']; current?: ProShotState['current'] }>,
  takes: readonly VideoTakeRecord[],
  preferredMediaByShot: Readonly<Record<string, string>> = {},
  fpsNum = DEFAULT_FPS_NUM,
  fpsDen = DEFAULT_FPS_DEN,
): CutClipDraft[] {
  const drafts: CutClipDraft[] = [];
  for (const shot of shots) {
    const chosenMoId = preferredMediaByShot[shot.shotId];
    const shotTakes = takesForShot(takes, shot.shotId).filter((t) => t.phase === 'succeeded' && t.mediaObjectId);
    const take = (chosenMoId ? shotTakes.find((t) => t.mediaObjectId === chosenMoId) : undefined)
      ?? latestReadyTakeForShot(takes, shot.shotId);
    const shotInput = { shotId: shot.shotId, id: shot.shotId, shotNo: shot.shotNo, title: shot.title, durationFrames: shot.durationFrames };
    const key = 'vs-' + shot.shotId + '-' + (drafts.length + 1);
    if (take) {
      drafts.push(draftForVideoTake(shotInput, take, key, fpsNum, fpsDen));
      continue;
    }
    // Fall back to a ready image candidate or keyframe duration only when the user explicitly includes still shots.
    const readyImg = (shot.candidates ?? []).filter((c) => c.status === 'ready' && c.mediaObjectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (readyImg?.mediaObjectId) {
      drafts.push(draftFromMedia(shotInput, { id: readyImg.mediaObjectId, kind: 'image' }, key, fpsNum, fpsDen));
    }
  }
  return drafts;
}

export function revisionDraftsOrEmpty(
  revision: CutRevision | null,
  shotDurations?: Map<string, number>,
): CutClipDraft[] {
  return revision ? draftFromRevision(revision, shotDurations) : [];
}

export { clipsInputFromDrafts, effectiveDuration };

export function formatTakeDuration(take: Pick<VideoTakeRecord, 'durationMs' | 'durationSeconds'>): string {
  if (take.durationMs && take.durationMs > 0) return (take.durationMs / 1000).toFixed(1) + 's';
  return take.durationSeconds + 's';
}

export function videoRouteLabel(r: VideoModelRouteOption): string {
  return r.modelId + ' · ' + r.channelName;
}

/** Human guidance line for the video production pipeline banner. */
export function videoPipelineSummary(
  totalShots: number,
  shotsWithKeyframe: number,
  shotsWithVideo: number,
  activeJobs: number,
): string {
  if (totalShots === 0) return '当前项目还没有分镜：先在「对话」或「编剧」里让 Agent 把剧本拆成镜头。';
  if (shotsWithKeyframe === 0) return '第一步：生成或挑选每镜首帧图（右侧「首帧图」面板），确定画面构图与角色一致性。';
  if (activeJobs > 0) return '有 ' + activeJobs + ' 个视频任务正在后台生成，完成后会自动出现在左侧视频条中。';
  if (shotsWithVideo === 0) return '首帧已就绪：切到右侧「视频生成」面板，选模型、时长并写运动提示词开始出片。';
  if (shotsWithVideo < totalShots) return '已出片 ' + shotsWithVideo + '/' + totalShots + ' 镜：点击镜头卡片继续补齐剩余镜头，或先汇总已出片镜头入剪。';
  return '全部 ' + totalShots + ' 镜都已有视频：点击「汇总已选视频到视频编辑」生成完整粗剪时间线。';
}
