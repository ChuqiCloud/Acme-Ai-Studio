/**
 * Preview.17 studio contracts: pure types + helpers shared by the NLE timeline, multi-model
 * compare, Skill Studio, image workspace, storyboard views and script version panels.
 *
 * Only `import type` is allowed here so node tests can transpile this file standalone.
 */
import type {
  Asset, AssetRevision, CompiledPlan, CreateImageGenerationRequest, FrozenQuote, ImageCapabilityList,
  ImageGeneration, ScriptRevision, Shot, SkillPreset,
} from './types';

// ---------- multi-track NLE ----------

export type NleTrackKind = 'video_overlay' | 'voiceover' | 'music' | 'sfx';

export const NLE_TRACK_KINDS: NleTrackKind[] = ['video_overlay', 'voiceover', 'music', 'sfx'];

export const NLE_TRACK_META: Record<NleTrackKind, { label: string; short: string; color: string }> = {
  video_overlay: { label: '画中画/叠加视频轨', short: '叠加', color: '#e6a23c' },
  voiceover: { label: '配音轨', short: '配音', color: '#4f8cff' },
  music: { label: '音乐轨', short: '音乐', color: '#16a36a' },
  sfx: { label: '音效轨', short: '音效', color: '#c47cf5' },
};

export interface NleTrackItem {
  id: string; projectId: string; cutRevisionId: string;
  trackKind: NleTrackKind; trackIndex: number;
  mediaObjectId: string | null; shotId: string | null; label: string;
  startFrame: number; endFrame: number; sourceStartFrame: number;
  speed: number; volume: number; muted: boolean; opacity: number;
  posX: number; posY: number; scale: number; widthPct: number;
  fadeInFrames: number; fadeOutFrames: number;
  mediaFileId: string | null; mediaKind: string | null; mediaContentType: string | null;
  createdAt: string; updatedAt: string;
}

export interface NleClipTransform {
  clipId: string; volume: number; muted: boolean; scale: number; posX: number; posY: number;
  fadeInFrames: number; fadeOutFrames: number; speed: number;
}

export interface NleTrackMix {
  normalizeDialogue: boolean; musicVolume: number;
  transitionKind: 'none' | 'fade' | 'dissolve'; transitionFrames: number; notes: string;
}

export interface NleClip {
  id: string; clipOrder: number; shotId: string; shotNo: number; title: string;
  durationFrames: number; targetInFrame: number; targetOutFrame: number;
}

export interface NleTimeline {
  revisionId: string; revisionNo: number; fpsNum: number; fpsDen: number; totalFrames: number; durationMs: number;
  hasCustomTracks: boolean; items: NleTrackItem[]; transforms: Record<string, NleClipTransform>; mix: NleTrackMix;
  clips: NleClip[];
}

export interface NleItemInput {
  revisionId?: string; trackKind: NleTrackKind; trackIndex?: number;
  mediaObjectId?: string; shotId?: string; label?: string;
  startFrame: number; endFrame: number; sourceStartFrame?: number;
  speed?: number; volume?: number; muted?: boolean; opacity?: number;
  posX?: number; posY?: number; scale?: number; widthPct?: number;
  fadeInFrames?: number; fadeOutFrames?: number;
}

export interface NlEditPreview {
  instruction: string; supported: boolean; summaries: string[];
  ops: Array<{ kind: string; label: string }>;
  baseRevisionId: string; baseRevisionNo: number;
  clipChanges: Array<{ clipOrder: number; shotNo: number; title: string; beforeDurationFrames: number; afterDurationFrames: number; action: string }>;
  mixPatch: Partial<NleTrackMix>;
  newTotalFrames: number;
  newRevisionId?: string; newRevisionNo?: number;
}

// ---------- multi-model compare ----------

export interface CompareRoute {
  channelId: string; channelName: string; modelId: string; modelVersion: string; operation: string;
  region: string; kind: 'image' | 'video'; label: string; supportedOperations: string[];
  unitAmount: number; minimumCharge: number; currency: string; unit: string; rateVersion: string;
}

export interface CompareSlot {
  id: string; sessionId: string; projectId: string; slotIndex: number;
  channelId: string; modelId: string; modelVersion: string; operation: string; region: string; label: string;
  status: 'pending' | 'submitted' | 'ready' | 'failed' | 'cancelled';
  actionRequestId: string | null; generationId: string | null; jobId: string | null;
  candidateId: string | null; mediaObjectId: string | null; fileId: string | null;
  errorMessage: string; rating: number | null; note: string; adopted: boolean;
}

export interface CompareSession {
  id: string; projectId: string; kind: 'image' | 'video';
  prompt: string; negativePrompt: string; referenceMediaIds: string[];
  ratio: string; durationSeconds: number; shotId: string | null;
  status: 'draft' | 'quoted' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  conversationId: string | null; quotedMinor: number;
  quote: Record<string, unknown>;
  slots: CompareSlot[];
  createdAt: string; updatedAt: string;
}

export interface CreateCompareRequest {
  kind: 'image' | 'video'; prompt: string; negativePrompt?: string; referenceMediaIds?: string[];
  ratio?: string; durationSeconds?: number; shotId?: string | null;
  models: Array<{ channelId: string; modelId: string; modelVersion?: string; region?: string }>;
}

export interface CreateCompareResponse {
  session: CompareSession;
  actionRequest: { id: string; title: string; summary: string };
  autoApproved: boolean;
}

// ---------- Skill Studio ----------

export interface SkillCategoryInfo { key: string; label: string; builtinSkills: string[]; }

export interface SkillVersionInfo { id: string; version: string; status: string; pinned: boolean; granted: boolean; disabledReason: string | null; }

export interface SkillMarketItem {
  packageId: string; title: string; description: string; kind: string; scope: string; origin: string;
  category: string; categoryLabel: string; enabled: boolean; builtin: boolean;
  effectiveVersion: string; versions: SkillVersionInfo[];
  tools: string[]; requires: string[]; provides: string[]; permissions: string[];
  priceHint: { unit: string; unitAmountMinor: number; currency: string; minimumChargeMinor: number } | null;
  failureHint: string;
}

export interface CoreSkillNode { key: string; label: string; children: string[]; optional?: boolean; }

export interface CoreSkillInfo { key: string; title: string; description: string; defaultEnabled: boolean; branches: CoreSkillNode[]; depthByTemplate: Record<string, string[]>; }

export interface BlueprintNode { id: string; packageId: string; title?: string; x?: number; y?: number; retryMode?: 'retry_failed_only' | 'skip' | 'requote'; params?: Record<string, string>; }
export interface BlueprintEdge { from: string; to: string; slot?: string; }
export interface SkillBlueprint {
  id: string; projectId: string | null; name: string; category: string; description: string;
  graph: { nodes: BlueprintNode[]; edges: BlueprintEdge[] }; updatedAt: string;
}
export interface SkillStudioState {
  categories: SkillCategoryInfo[];
  coreSkill: CoreSkillInfo;
  items: SkillMarketItem[];
  blueprints: SkillBlueprint[];
  presets: SkillPreset[];
  builtinPresets: Array<{ name: string; title: string; packageIds: string[] }>;
  failureRecovery: Array<{ code: string; label: string; action: string }>;
}
export interface SkillPreflightIssue { code: string; message: string; hint: string; nodeKey?: string | null; skillPackageId?: string | null; slot?: string | null; remedies?: string[]; providers?: Array<{ packageId: string; title: string }>; }
export interface SkillStudioPreflight {
  ready: boolean; packageIds: string[]; plan: CompiledPlan;
  quote: FrozenQuote | null; issues: SkillPreflightIssue[];
  totalMinor: number; currency: string; expiresAt: string | null;
}

// ---------- image workspace ----------

export type ImageRefSlot = 'first_frame' | 'last_frame' | 'reference';

export interface ShotImageRef {
  id: string; projectId: string; shotId: string | null; slot: ImageRefSlot;
  mediaObjectId: string; fileId: string | null; label: string; createdAt: string;
}
export interface ReferenceLibraryImage {
  id: string; projectId: string; mediaObjectId: string; fileId: string | null;
  label: string; tags: string[]; createdAt: string;
}
export interface ImageRefList { refs: ShotImageRef[]; library: ReferenceLibraryImage[]; }

export type ImageWorkflowKey =
  | 'text_to_image' | 'image_to_image' | 'multi_reference' | 'inpaint' | 'outpaint'
  | 'background_replace' | 'style_transfer' | 'character_consistency' | 'upscale' | 'batch' | 'character_dossier';

export interface ImageWorkflowDef { key: ImageWorkflowKey; label: string; hint: string; operation: 'image.generate' | 'image.reference' | 'local.compose'; minReferences: number; maxReferences: number; defaultCandidates: number; needsMask?: boolean; promptPrefix?: string; };

export const IMAGE_WORKFLOWS: ImageWorkflowDef[] = [
  { key: 'text_to_image', label: '文生图', hint: '只用提示词生成画面', operation: 'image.generate', minReferences: 0, maxReferences: 0, defaultCandidates: 1 },
  { key: 'image_to_image', label: '图生图', hint: '以一张参考图为基础重绘', operation: 'image.reference', minReferences: 1, maxReferences: 1, defaultCandidates: 1 },
  { key: 'multi_reference', label: '多参考图', hint: '组合多张参考图（角色/场景/风格）', operation: 'image.reference', minReferences: 2, maxReferences: 8, defaultCandidates: 1 },
  { key: 'inpaint', label: '局部重绘', hint: '只重绘画面局部区域，其余保持', operation: 'image.reference', minReferences: 1, maxReferences: 3, defaultCandidates: 1, needsMask: true, promptPrefix: '仅重绘指定局部区域并保持其余区域不变：' },
  { key: 'outpaint', label: '扩图', hint: '向画布外扩展场景', operation: 'image.reference', minReferences: 1, maxReferences: 1, defaultCandidates: 1, promptPrefix: '在保持主体不变的前提下向画面外扩展构图：' },
  { key: 'background_replace', label: '背景替换', hint: '保留主体，替换背景环境', operation: 'image.reference', minReferences: 1, maxReferences: 3, defaultCandidates: 1, promptPrefix: '保持主体人物与服装不变，将背景替换为：' },
  { key: 'style_transfer', label: '风格迁移', hint: '把参考风格应用到画面', operation: 'image.reference', minReferences: 1, maxReferences: 3, defaultCandidates: 1, promptPrefix: '按参考风格迁移画面笔触、色彩与光影：' },
  { key: 'character_consistency', label: '角色一致性', hint: '跨镜头保持角色外观一致', operation: 'image.reference', minReferences: 1, maxReferences: 4, defaultCandidates: 2, promptPrefix: '严格保持角色脸型、发型、服装与配色一致，仅改变动作与场景：' },
  { key: 'upscale', label: '高清修复', hint: '补充细节与清晰度', operation: 'image.reference', minReferences: 1, maxReferences: 1, defaultCandidates: 1, promptPrefix: '对画面做高清修复：增强细节、纹理与边缘清晰度，修正噪点与模糊，不改变构图：' },
  { key: 'batch', label: '批量生成', hint: '一次生成多张候选', operation: 'image.generate', minReferences: 0, maxReferences: 0, defaultCandidates: 4 },
  { key: 'character_dossier', label: '人物设定档案', hint: '纯本地排版：主肖像+档案、三视图、6表情、服装配饰材质高清合成', operation: 'local.compose', minReferences: 1, maxReferences: 13, defaultCandidates: 1 },
];

// ---------- storyboard ----------

export interface BoardShot {
  id: string; projectId: string; episodeId: string | null; sceneId: string | null;
  shotNo: number; boardOrder: number; title: string; description: string;
  shotSize: string | null; cameraMove: string | null; durationFrames: number;
  status: string; lockVersion: number; updatedAt: string;
  bindingNames: string[]; keyframeFileId: string | null; videoFileId: string | null;
  candidateCount: number; adoptedCandidateId: string | null; adoptedVersion: number | null;
  mergedFrom: string[]; splitFrom: string | null;
}

export interface StoryboardResponse { episodeId: string | null; shots: BoardShot[]; }

export type StoryboardView = 'card' | 'table' | 'board';

// ---------- script versions ----------

export interface ScriptDiffRow {
  kind: 'same' | 'changed' | 'added' | 'removed';
  paragraphId: string;
  beforeOrdinal: number | null; afterOrdinal: number | null;
  beforeText: string; afterText: string;
}

// ---------- API surface consumed by studio17 components (implemented by lib/api.ts) ----------

export interface Studio17Api {
  // multi-track NLE
  nleTimeline(projectId: string, revisionId?: string): Promise<NleTimeline>;
  addNleItem(projectId: string, input: NleItemInput): Promise<{ item: NleTrackItem }>;
  updateNleItem(projectId: string, itemId: string, patch: Partial<NleItemInput>): Promise<{ item: NleTrackItem }>;
  deleteNleItem(projectId: string, itemId: string): Promise<{ deleted: boolean }>;
  upsertClipTransform(projectId: string, clipId: string, patch: Partial<NleClipTransform>): Promise<{ transform: NleClipTransform }>;
  upsertNleMix(projectId: string, patch: Partial<NleTrackMix> & { revisionId?: string }): Promise<{ mix: NleTrackMix; revisionId: string }>;
  nlEditCut(projectId: string, input: { instruction: string; revisionId?: string; apply?: boolean }): Promise<NlEditPreview>;
  // multi-model compare
  compareRoutes(projectId: string, kind: 'image' | 'video'): Promise<{ routes: CompareRoute[] }>;
  listModelCompares(projectId: string): Promise<{ sessions: CompareSession[] }>;
  getModelCompare(projectId: string, sessionId: string): Promise<CompareSession>;
  createModelCompare(projectId: string, input: CreateCompareRequest): Promise<CreateCompareResponse>;
  rateCompareSlot(projectId: string, sessionId: string, slotId: string, input: { rating: number | null; note?: string }): Promise<CompareSession>;
  adoptCompareSlot(projectId: string, sessionId: string, slotId: string): Promise<CompareSession>;
  // Skill Studio
  skillStudio(projectId: string): Promise<SkillStudioState>;
  toggleSkillSetting(projectId: string, packageId: string, enabled: boolean): Promise<SkillStudioState>;
  saveSkillBlueprint(projectId: string, input: { id?: string; name: string; category?: string; description?: string; graph: { nodes: BlueprintNode[]; edges: BlueprintEdge[] } }): Promise<{ blueprint: SkillBlueprint }>;
  deleteSkillBlueprint(projectId: string, blueprintId: string): Promise<{ deleted: boolean }>;
  preflightSkillStudio(projectId: string, input: { packageIds: string[]; blueprintId?: string; shotIds?: string[]; externalInputs?: Record<string, string> }): Promise<SkillStudioPreflight>;
  // image workspace
  imageCapabilities(projectId: string): Promise<ImageCapabilityList>;
  imageGenerations(projectId: string): Promise<{ generations: ImageGeneration[] }>;
  getImageGeneration(projectId: string, generationId: string): Promise<ImageGeneration>;
  createImageGeneration(projectId: string, input: CreateImageGenerationRequest): Promise<ImageGeneration>;
  listAssets(projectId: string, kind?: string): Promise<{ assets: Asset[] }>;
  createAsset(projectId: string, input: { kind: string; name: string; description?: string }): Promise<Asset>;
  createAssetRevision(projectId: string, assetId: string, input: { label: string; description?: string; media?: Array<{ mediaObjectId: string; role?: string; sortOrder?: number }> }): Promise<AssetRevision>;
  saveImageRef(projectId: string, input: { shotId?: string | null; slot: ImageRefSlot; mediaObjectId: string; fileId?: string | null; label?: string; tags?: string[] }): Promise<{ ref: ShotImageRef }>;
  listImageRefs(projectId: string, shotId?: string): Promise<ImageRefList>;
  // storyboard & shots
  listShots(projectId: string): Promise<{ shots: Shot[] }>;
  patchShot(projectId: string, shotId: string, input: { expectedLockVersion: number; title?: string; description?: string; shotSize?: string | null; cameraMove?: string | null; durationFrames?: number; status?: string; changeSummary?: string }): Promise<Shot>;
  storyboard(projectId: string, episodeId?: string): Promise<StoryboardResponse>;
  reorderStoryboard(projectId: string, episodeId: string, shotIds: string[]): Promise<StoryboardResponse>;
  splitShot(projectId: string, shotId: string, input?: { atFrame?: number }): Promise<{ shot: Shot }>;
  mergeShots(projectId: string, shotIds: string[]): Promise<{ shot: Shot }>;
  // script versions
  scriptRevisions(projectId: string, episodeId?: string): Promise<{ revisions: ScriptRevision[] }>;
  getScriptRevision(projectId: string, revisionId: string): Promise<ScriptRevision>;
  compareScriptRevision(projectId: string, revisionId: string, againstRevisionId: string): Promise<{ base: ScriptRevision; target: ScriptRevision; rows: ScriptDiffRow[]; summary: { added: number; removed: number; changed: number; same: number } }>;
  restoreScriptRevision(projectId: string, revisionId: string): Promise<ScriptRevision>;
  createScriptRevision(projectId: string, input: { episodeId: string; paragraphs: Array<{ paragraphId?: string; text: string }>; parentRevisionId?: string; title?: string; summary?: string }): Promise<ScriptRevision>;
}

// ---------- pure helpers ----------

/** Formats a frame index as HH:MM:SS:FF (and a seconds string) against a rational frame rate. */
export function formatTimecode(frame: number, fpsNum: number, fpsDen = 1): string {
  const fps = fpsNum > 0 && fpsDen > 0 ? fpsNum / fpsDen : 25;
  const safe = Math.max(0, Math.round(frame));
  const totalSeconds = Math.floor(safe / fps);
  const ff = Math.floor(safe - totalSeconds * fps);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60) % 60;
  const hh = Math.floor(totalSeconds / 3600);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return pad(hh) + ':' + pad(mm) + ':' + pad(ss) + ':' + pad(ff);
}

export function formatFrameSeconds(frame: number, fpsNum: number, fpsDen = 1): string {
  const fps = fpsNum > 0 && fpsDen > 0 ? fpsNum / fpsDen : 25;
  return (Math.max(0, frame) / fps).toFixed(2) + 's';
}

/** Formats integer minor units (分) as a yuan string. */
export function formatYuan(minor: number, digits = 2): string {
  const n = Number.isFinite(minor) ? minor : 0;
  return '¥' + (n / 100).toFixed(digits);
}

/**
 * Paragraph-level diff between two script revisions. Paragraphs are matched by paragraphId first
 * (so an edited paragraph reads as `changed` in place); leftovers are aligned in ordinal order
 * and reported as removed/added.
 */
export function diffScriptRevisions(
  base: Array<{ paragraphId: string; ordinal: number; text: string }>,
  target: Array<{ paragraphId: string; ordinal: number; text: string }>,
): ScriptDiffRow[] {
  const rows: ScriptDiffRow[] = [];
  const baseById = new Map(base.map((p) => [p.paragraphId, p]));
  const usedBase = new Set<string>();
  const usedTarget = new Set<string>();
  for (const t of target) {
    const b = baseById.get(t.paragraphId);
    if (!b) continue;
    usedBase.add(b.paragraphId); usedTarget.add(t.paragraphId);
    rows.push({
      kind: b.text === t.text ? 'same' : 'changed',
      paragraphId: t.paragraphId,
      beforeOrdinal: b.ordinal, afterOrdinal: t.ordinal,
      beforeText: b.text, afterText: t.text,
    });
  }
  const restBase = base.filter((b) => !usedBase.has(b.paragraphId)).sort((a, b) => a.ordinal - b.ordinal);
  const restTarget = target.filter((t) => !usedTarget.has(t.paragraphId)).sort((a, b) => a.ordinal - b.ordinal);
  // Pair leftovers positionally; identical text stays `same` (moved paragraph), otherwise changed.
  const pairCount = Math.min(restBase.length, restTarget.length);
  for (let i = 0; i < pairCount; i += 1) {
    const b = restBase[i]!; const t = restTarget[i]!;
    rows.push({
      kind: b.text === t.text ? 'same' : 'changed',
      paragraphId: t.paragraphId,
      beforeOrdinal: b.ordinal, afterOrdinal: t.ordinal,
      beforeText: b.text, afterText: t.text,
    });
  }
  for (let i = pairCount; i < restBase.length; i += 1) {
    const b = restBase[i]!;
    rows.push({ kind: 'removed', paragraphId: b.paragraphId, beforeOrdinal: b.ordinal, afterOrdinal: null, beforeText: b.text, afterText: '' });
  }
  for (let i = pairCount; i < restTarget.length; i += 1) {
    const t = restTarget[i]!;
    rows.push({ kind: 'added', paragraphId: t.paragraphId, beforeOrdinal: null, afterOrdinal: t.ordinal, beforeText: '', afterText: t.text });
  }
  // Order rows by the target/build order: changed/same in target order first, then removed.
  const orderKey = new Map<string, number>();
  target.forEach((t, i) => orderKey.set(t.paragraphId, i));
  base.forEach((b, i) => { if (!orderKey.has(b.paragraphId)) orderKey.set(b.paragraphId, target.length + i); });
  rows.sort((a, b) => (orderKey.get(a.paragraphId) ?? 0) - (orderKey.get(b.paragraphId) ?? 0));
  return rows;
}

export function diffSummary(rows: ScriptDiffRow[]): { added: number; removed: number; changed: number; same: number } {
  const out = { added: 0, removed: 0, changed: 0, same: 0 };
  for (const r of rows) out[r.kind] += 1;
  return out;
}

/** Computes layered positions for a DAG (longest-path levels); cycles are broken at visit order. */
export function layoutDag(nodes: BlueprintNode[], edges: BlueprintEdge[], dx = 220, dy = 110): { positions: Record<string, { x: number; y: number; level: number }>; levels: string[][] } {
  const ids = nodes.map((n) => n.id);
  const idSet = new Set(ids);
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  for (const id of ids) { incoming.set(id, []); outgoing.set(id, []); }
  for (const e of edges) {
    if (!idSet.has(e.from) || !idSet.has(e.to) || e.from === e.to) continue;
    incoming.get(e.to)!.push(e.from);
    outgoing.get(e.from)!.push(e.to);
  }
  const level = new Map<string, number>();
  const visiting = new Set<string>();
  const compute = (id: string): number => {
    if (level.has(id)) return level.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let lv = 0;
    for (const from of incoming.get(id) ?? []) lv = Math.max(lv, compute(from) + 1);
    visiting.delete(id);
    level.set(id, lv);
    return lv;
  };
  for (const id of ids) compute(id);
  const levels: string[][] = [];
  const positions: Record<string, { x: number; y: number; level: number }> = {};
  for (const id of ids) {
    const lv = level.get(id) ?? 0;
    while (levels.length <= lv) levels.push([]);
    const row = levels[lv]!;
    positions[id] = { x: 24 + lv * dx, y: 24 + row.length * dy, level: lv };
    row.push(id);
  }
  return { positions, levels };
}

/** Validates a blueprint graph: returns human-readable problems (empty = valid). */
export function validateBlueprintGraph(nodes: BlueprintNode[], edges: BlueprintEdge[]): string[] {
  const problems: string[] = [];
  if (nodes.length === 0) problems.push('编排至少需要一个 Skill 节点');
  const ids = new Set<string>();
  for (const n of nodes) {
    if (!n.id.trim()) problems.push('节点缺少 id');
    if (ids.has(n.id)) problems.push('节点 id 重复：' + n.id);
    ids.add(n.id);
    if (!n.packageId.trim()) problems.push('节点 ' + n.id + ' 未选择 Skill');
  }
  const seen = new Set<string>();
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) problems.push('连线指向不存在的节点');
    if (e.from === e.to) problems.push('节点不能连接到自身');
    const key = e.from + '->' + e.to;
    if (seen.has(key)) problems.push('重复连线：' + key);
    seen.add(key);
  }
  // cycle check (Kahn)
  const indeg = new Map<string, number>();
  for (const id of ids) indeg.set(id, 0);
  const out = new Map<string, string[]>();
  for (const id of ids) out.set(id, []);
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
    out.get(e.from)!.push(e.to);
  }
  const queue = [...ids].filter((id) => (indeg.get(id) ?? 0) === 0);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited += 1;
    for (const nxt of out.get(id) ?? []) {
      indeg.set(nxt, (indeg.get(nxt) ?? 1) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  if (visited !== ids.size) problems.push('编排存在循环依赖，请调整连线');
  return problems;
}

/** Best-effort mapping from release kind/scope to one of the 12 categories when no explicit category is set. */
export function guessSkillCategory(packageId: string, kind: string): string {
  if (packageId === 'builtin.breakdown') return 'director';
  if (packageId === 'builtin.style') return 'art';
  if (packageId === 'builtin.character') return 'character';
  if (packageId === 'builtin.scene') return 'scene';
  if (packageId === 'builtin.board') return 'storyboard';
  if (packageId === 'builtin.motion') return 'video';
  if (kind === 'video') return 'video';
  if (kind === 'image') return 'storyboard';
  if (kind === 'workflow') return 'director';
  if (kind === 'guide') return 'quality';
  return 'other';
}

export const SKILL_CATEGORY_DEFS: SkillCategoryInfo[] = [
  { key: 'creative', label: '创意策划', builtinSkills: ['小说改编', '短剧策划', '广告策划', '剧情分析'] },
  { key: 'screenwriting', label: '编剧', builtinSkills: ['大纲设计', '人物小传', '对白优化', '剧情续写'] },
  { key: 'director', label: '导演', builtinSkills: ['拆镜', '景别设计', '运镜设计', '节奏控制'] },
  { key: 'art', label: '美术', builtinSkills: ['画风设计', '色彩设计', '视觉规范'] },
  { key: 'character', label: '角色', builtinSkills: ['多视图立绘', '表情设定', '服装设计', '角色一致性'] },
  { key: 'scene', label: '场景', builtinSkills: ['场景设定', '多机位参考', '昼夜变化'] },
  { key: 'prop', label: '道具', builtinSkills: ['道具设定', '细节图', '比例控制'] },
  { key: 'storyboard', label: '分镜', builtinSkills: ['分镜绘制', '构图优化', '关键帧生成'] },
  { key: 'video', label: '视频', builtinSkills: ['文生视频', '图生视频', '首尾帧', '多参考生成'] },
  { key: 'audio', label: '声音', builtinSkills: ['配音', '音色匹配', '音效设计'] },
  { key: 'post', label: '后期', builtinSkills: ['智能剪辑', '字幕', '转场', '色彩调整'] },
  { key: 'quality', label: '质量检查', builtinSkills: ['穿帮检查', '画面一致性', '剧情连续性'] },
];

/** Resolves a workflow to the concrete reference count before calling createImageGeneration. */
export function clampWorkflowReferences(workflow: ImageWorkflowDef, referenceCount: number): number {
  return Math.min(workflow.maxReferences, Math.max(workflow.minReferences, referenceCount));
}
