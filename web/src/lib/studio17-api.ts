/**
 * Typed HTTP client for the preview.17 studio endpoints. Kept separate from `api.ts` so the
 * new workspaces never mutate legacy client methods; all requests go through `request` with
 * the shared bearer token and instance base URL.
 */
import { request } from './api';
import type { Asset, AssetRevision, AssetKind, CreateImageGenerationRequest, ImageGeneration, ScriptRevision, Shot } from './types';
import type {
  BlueprintNode, BlueprintEdge, CompareRoute, CompareSession, CreateCompareRequest, CreateCompareResponse,
  ImageRefList, ImageRefSlot, NleClipTransform, NleItemInput, NleTimeline, NleTrackItem, NleTrackMix,
  NlEditPreview, SkillStudioPreflight, SkillStudioState, StoryboardResponse, ScriptDiffRow, ShotImageRef,
} from './studio17';

function qs(params: Record<string, string | undefined>): string {
  const parts = Object.entries(params).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v!));
  return parts.length ? '?' + parts.join('&') : '';
}

export const studio17Api = {
  // NLE
  nleTimeline: (projectId: string, revisionId?: string) =>
    request<NleTimeline & { clips: NleTimeline['clips'] }>('/v1/projects/' + projectId + '/nle' + qs({ revisionId })),
  addNleItem: (projectId: string, input: NleItemInput) =>
    request<{ item: NleTrackItem }>('/v1/projects/' + projectId + '/nle/items', { method: 'POST', body: input }),
  updateNleItem: (projectId: string, itemId: string, patch: Partial<NleItemInput>) =>
    request<{ item: NleTrackItem }>('/v1/projects/' + projectId + '/nle/items/' + itemId, { method: 'PATCH', body: patch }),
  deleteNleItem: (projectId: string, itemId: string) =>
    request<{ deleted: boolean }>('/v1/projects/' + projectId + '/nle/items/' + itemId, { method: 'DELETE' }),
  upsertClipTransform: (projectId: string, clipId: string, patch: Partial<NleClipTransform>) =>
    request<{ transform: NleClipTransform }>('/v1/projects/' + projectId + '/nle/clips/' + clipId + '/transform', { method: 'PUT', body: patch }),
  upsertNleMix: (projectId: string, patch: Partial<NleTrackMix> & { revisionId?: string }) =>
    request<{ mix: NleTrackMix; revisionId: string }>('/v1/projects/' + projectId + '/nle/mix', { method: 'PUT', body: patch }),
  nlEditCut: (projectId: string, input: { instruction: string; revisionId?: string; apply?: boolean }) =>
    request<NlEditPreview>('/v1/projects/' + projectId + '/nle/nl-edit', { method: 'POST', body: input }),

  // Model compare
  compareRoutes: (projectId: string, kind: 'image' | 'video') =>
    request<{ routes: CompareRoute[] }>('/v1/projects/' + projectId + '/compare-routes' + qs({ kind })),
  listModelCompares: (projectId: string) =>
    request<{ sessions: CompareSession[] }>('/v1/projects/' + projectId + '/model-compares'),
  getModelCompare: (projectId: string, sessionId: string) =>
    request<CompareSession>('/v1/projects/' + projectId + '/model-compares/' + sessionId),
  createModelCompare: (projectId: string, input: CreateCompareRequest) =>
    request<CreateCompareResponse>('/v1/projects/' + projectId + '/model-compares', { method: 'POST', body: input }),
  rateCompareSlot: (projectId: string, sessionId: string, slotId: string, input: { rating: number | null; note?: string }) =>
    request<CompareSession>('/v1/projects/' + projectId + '/model-compares/' + sessionId + '/slots/' + slotId + '/rate', { method: 'POST', body: input }),
  adoptCompareSlot: (projectId: string, sessionId: string, slotId: string) =>
    request<CompareSession>('/v1/projects/' + projectId + '/model-compares/' + sessionId + '/slots/' + slotId + '/adopt', { method: 'POST', body: {} }),

  // Skill Studio
  skillStudio: (projectId: string) =>
    request<SkillStudioState>('/v1/projects/' + projectId + '/skill-studio'),
  toggleSkillSetting: (projectId: string, packageId: string, enabled: boolean) =>
    request<SkillStudioState>('/v1/projects/' + projectId + '/skill-studio/settings', { method: 'PUT', body: { packageId, enabled } }),
  saveSkillBlueprint: (projectId: string, input: { id?: string; name: string; category?: string; description?: string; graph: { nodes: BlueprintNode[]; edges: BlueprintEdge[] } }) =>
    request<{ blueprint: SkillStudioState['blueprints'][number] }>('/v1/projects/' + projectId + '/skill-studio/blueprints', { method: 'POST', body: input }),
  deleteSkillBlueprint: (projectId: string, blueprintId: string) =>
    request<{ deleted: boolean }>('/v1/projects/' + projectId + '/skill-studio/blueprints/' + blueprintId, { method: 'DELETE' }),
  preflightSkillStudio: (projectId: string, input: { packageIds: string[]; blueprintId?: string; shotIds?: string[]; externalInputs?: Record<string, string> }) =>
    request<SkillStudioPreflight>('/v1/projects/' + projectId + '/skill-studio/preflight', { method: 'POST', body: input }),

  // Image workspace
  imageCapabilities: (projectId: string) =>
    request<{ routes: Array<{ routeId: string; operation: 'image.generate' | 'image.reference'; channelId: string; channelName: string; modelId: string; modelVersion: string; region: string; parameters: { usable: boolean; reason: string | null; supported: string[]; maxReferences: number; maxVariants: number; sizes: string[]; aspects: string[] } }> }>('/v1/projects/' + projectId + '/image-capabilities'),
  imageGenerations: (projectId: string) =>
    request<{ generations: ImageGeneration[] }>('/v1/projects/' + projectId + '/image-generations'),
  getImageGeneration: (projectId: string, generationId: string) =>
    request<ImageGeneration>('/v1/projects/' + projectId + '/image-generations/' + generationId),
  createImageGeneration: (projectId: string, input: CreateImageGenerationRequest) =>
    request<ImageGeneration>('/v1/projects/' + projectId + '/image-generations', { method: 'POST', body: input }),
  listAssets: (projectId: string, kind?: string) =>
    request<{ assets: Asset[] }>('/v1/projects/' + projectId + '/assets' + qs({ kind })),
  createAsset: (projectId: string, input: { kind: string; name: string; description?: string }) =>
    request<Asset>('/v1/projects/' + projectId + '/assets', { method: 'POST', body: input as { kind: AssetKind; name: string } }),
  createAssetRevision: (projectId: string, assetId: string, input: { label: string; description?: string; media?: Array<{ mediaObjectId: string; role?: string; sortOrder?: number }> }) =>
    request<AssetRevision>('/v1/projects/' + projectId + '/assets/' + assetId + '/revisions', { method: 'POST', body: input }),
  saveImageRef: (projectId: string, input: { shotId?: string | null; slot: ImageRefSlot | 'reference' | 'library'; mediaObjectId: string; fileId?: string | null; label?: string; tags?: string[] }) =>
    request<{ ref: ShotImageRef }>('/v1/projects/' + projectId + '/image-refs', { method: 'POST', body: input }),
  listImageRefs: (projectId: string, shotId?: string) =>
    request<ImageRefList>('/v1/projects/' + projectId + '/image-refs' + qs({ shotId })),

  // Storyboard & shots
  listShots: (projectId: string) =>
    request<{ shots: Shot[] }>('/v1/projects/' + projectId + '/shots'),
  patchShot: (projectId: string, shotId: string, input: { expectedLockVersion: number; title?: string; description?: string; shotSize?: string | null; cameraMove?: string | null; durationFrames?: number; status?: string; changeSummary?: string }) =>
    request<Shot>('/v1/projects/' + projectId + '/shots/' + shotId, { method: 'PATCH', body: input }),
  storyboard: (projectId: string, episodeId?: string) =>
    request<StoryboardResponse>('/v1/projects/' + projectId + '/storyboard' + qs({ episodeId })),
  reorderStoryboard: (projectId: string, episodeId: string, shotIds: string[]) =>
    request<StoryboardResponse>('/v1/projects/' + projectId + '/storyboard/reorder', { method: 'PUT', body: { episodeId, shotIds } }),
  splitShot: (projectId: string, shotId: string, input?: { atFrame?: number }) =>
    request<{ shot: Shot }>('/v1/projects/' + projectId + '/shots/' + shotId + '/split', { method: 'POST', body: input ?? {} }),
  mergeShots: (projectId: string, shotIds: string[]) =>
    request<{ shot: Shot }>('/v1/projects/' + projectId + '/shots/merge', { method: 'POST', body: { shotIds } }),

  // Script versions
  scriptRevisions: (projectId: string, episodeId?: string) =>
    request<{ revisions: ScriptRevision[] }>('/v1/projects/' + projectId + '/script-revisions' + qs({ episodeId })),
  getScriptRevision: (projectId: string, revisionId: string) =>
    request<ScriptRevision>('/v1/projects/' + projectId + '/script-revisions/' + revisionId),
  compareScriptRevision: (projectId: string, revisionId: string, againstRevisionId: string) =>
    request<{ base: ScriptRevision; target: ScriptRevision; rows: ScriptDiffRow[]; summary: { added: number; removed: number; changed: number; same: number } }>('/v1/projects/' + projectId + '/script-revisions/' + revisionId + '/compare' + qs({ againstRevisionId })),
  restoreScriptRevision: (projectId: string, revisionId: string) =>
    request<ScriptRevision>('/v1/projects/' + projectId + '/script-revisions/' + revisionId + '/restore', { method: 'POST', body: {} }),
};
