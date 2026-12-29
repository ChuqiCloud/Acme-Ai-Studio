import { createHash } from 'node:crypto';

/**
 * P3-12b playable prompts.
 *
 * A compiled node carries the exact prompt a vendor route will receive, resolved on the server
 * from frozen, structured facts: the skill's own one-line directive, the shot it belongs to, the
 * scene it takes place in and the asset revisions bound to that shot. The full script, unrelated
 * characters and the raw skill instructions are never copied into the prompt, so an image route
 * receives only the setting this node needs and a video route receives only this shot's facts.
 *
 * The builder is pure: identical facts always produce the same text and the same sha256, which
 * is what the frozen quote and its freshness re-check bind to.
 */

export interface PromptAssetFact {
  role: string;
  assetId: string;
  assetName: string;
  assetDescription: string;
  revisionId: string;
  revisionLabel: string;
  revisionDescription: string;
}

export interface PromptSceneFact {
  title: string;
  location: string;
  timeOfDay: string;
  description: string;
}

export interface PromptShotFact {
  shotId: string;
  shotNo: number;
  title: string;
  description: string;
  shotSize: string | null;
  cameraMove: string | null;
  durationFrames: number;
  scene: PromptSceneFact | null;
  assets: PromptAssetFact[];
}

export interface PromptSkillFact {
  packageId: string;
  title: string;
  description: string;
  outputSlot: string;
  scope: string;
}

export interface BuildNodePromptInput {
  skill: PromptSkillFact;
  /** The shot this node is bound to; null for a project-scoped node. */
  shot: PromptShotFact | null;
  /** Every shot in the compiled range, used only by project-scoped nodes. */
  range: PromptShotFact[];
  projectName: string;
  units: number;
  /** Display unit for `units` in the header: 张 for images, 秒 for video, '' for local steps. */
  unitsUnit: string;
  outputIndex: number;
  /** Video duration in seconds after a per-shot override, when one applied. */
  durationSeconds: number | null;
  overrideReason: string | null;
}

/** Unit view labels shared with candidate adoption, so candidates and prompts name views alike. */
export function unitViewLabel(outputSlot: string, unitIndex: number): string {
  if (outputSlot === 'characterSheet') {
    return unitIndex === 0 ? '正面' : unitIndex === 1 ? '侧面' : unitIndex === 2 ? '背面' : unitIndex === 3 ? '细节' : '视图' + String(unitIndex + 1);
  }
  if (outputSlot === 'sceneRefs') return unitIndex === 0 ? '全景' : unitIndex === 1 ? '地标细节' : '参考' + String(unitIndex + 1);
  return '输出' + String(unitIndex + 1);
}

function clean(value: string | null | undefined, max: number): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

function assetLine(asset: PromptAssetFact): string {
  const roleLabel = asset.role === 'character' ? '角色' : asset.role === 'costume' ? '造型' : asset.role === 'scene' ? '场景' : '道具';
  const label = clean(asset.revisionLabel, 80);
  const detail = clean(asset.revisionDescription || asset.assetDescription, 200);
  const name = clean(asset.assetName, 80);
  return '- ' + roleLabel + '：' + name + '（' + label + '）' + (detail.length > 0 ? ' — ' + detail : '');
}

function sceneLine(scene: PromptSceneFact): string {
  const place = clean(scene.location || scene.title, 80);
  const time = clean(scene.timeOfDay, 40);
  const detail = clean(scene.description, 200);
  return '-' + ' 场景：' + clean(scene.title, 80) + (place.length > 0 && place !== clean(scene.title, 80) ? ' · ' + place : '')
    + (time.length > 0 ? ' · ' + time : '') + (detail.length > 0 ? ' — ' + detail : '');
}

const SHOT_SIZE_LABELS: Record<string, string> = {
  extreme_wide: '大远景', wide: '全景', full: '中全景', medium: '中景', close: '近景', extreme_close: '特写', insert: '插入镜头',
};
const CAMERA_MOVE_LABELS: Record<string, string> = {
  static: '固定', pan: '横摇', tilt: '俯仰', dolly: '推拉', truck: '横移', zoom: '变焦', handheld: '手持', crane: '升降',
};

function shotLine(shot: PromptShotFact): string {
  const parts = ['镜 ' + String(shot.shotNo) + '「' + clean(shot.title, 80) + '」'];
  if (shot.shotSize !== null && shot.shotSize.trim().length > 0) {
    const raw = shot.shotSize.trim();
    parts.push('景别 ' + (SHOT_SIZE_LABELS[raw] ?? clean(raw, 40)));
  }
  if (shot.cameraMove !== null && shot.cameraMove.trim().length > 0) {
    const raw = shot.cameraMove.trim();
    parts.push('运镜 ' + (CAMERA_MOVE_LABELS[raw] ?? clean(raw, 40)));
  }
  const seconds = Math.max(0.1, Math.round((shot.durationFrames / 25) * 10) / 10);
  parts.push('时长 ' + String(seconds) + ' 秒');
  return parts.join('，');
}

/** Resolves the full prompt for one compiled node. Deterministic: same facts, same bytes. */
export function buildNodePrompt(input: BuildNodePromptInput): string {
  const lines: string[] = [];
  lines.push(input.skill.title + '（' + input.skill.packageId + ' · ' + input.skill.outputSlot + (input.units > 1 && input.unitsUnit !== '' ? ' · ' + String(input.units) + ' ' + input.unitsUnit : '') + '）');
  const directive = clean(input.skill.description, 200);
  if (directive.length > 0) lines.push('要求：' + directive);

  const referenceSlot = input.skill.scope === 'batch' && (input.skill.outputSlot === 'characterSheet' || input.skill.outputSlot === 'sceneRefs');
  if (input.shot !== null && referenceSlot) {
    // A shared reference node (a character look or a scene) resolves from the bound asset
    // revisions alone. It never carries a representative shot's framing or description, so the
    // same look or scene yields the same prompt no matter which shot happened to create it.
    const subjectAssets = input.skill.outputSlot === 'sceneRefs'
      ? input.shot.assets.filter((a) => a.role === 'scene')
      : input.shot.assets.filter((a) => a.role === 'character' || a.role === 'costume');
    if (subjectAssets.length > 0) {
      lines.push('出场与设定：');
      for (const asset of subjectAssets) lines.push(assetLine(asset));
    } else if (input.skill.outputSlot === 'sceneRefs' && input.shot.scene !== null) {
      // A scene that has no bound scene asset still resolves from its scene record.
      lines.push(sceneLine(input.shot.scene));
    }
  } else if (input.shot !== null) {
    lines.push(shotLine(input.shot));
    const description = clean(input.shot.description, 400);
    if (description.length > 0) lines.push('画面：' + description);
    if (input.shot.scene !== null) lines.push(sceneLine(input.shot.scene));
    const assets = input.shot.assets;
    const subjectAssets = input.skill.outputSlot === 'sceneRefs'
      ? assets.filter((a) => a.role === 'scene')
      : input.skill.outputSlot === 'characterSheet'
        ? assets.filter((a) => a.role === 'character' || a.role === 'costume')
        : assets;
    if (subjectAssets.length > 0) {
      lines.push('出场与设定：');
      for (const asset of subjectAssets) lines.push(assetLine(asset));
    }
  } else {
    lines.push('项目：' + clean(input.projectName, 100));
    if (input.range.length > 0) {
      lines.push('镜头范围（' + String(input.range.length) + ' 镜）：');
      // A project-scoped node lists the shots in range as framing lines only; shot descriptions
      // and script text stay out of shared prompts.
      for (const shot of input.range) lines.push('- ' + shotLine(shot));
    }
  }
  if (input.durationSeconds !== null) lines.push('指定时长：' + String(input.durationSeconds) + ' 秒');
  if (input.overrideReason !== null && input.overrideReason.trim().length > 0) lines.push('按镜覆盖原因：' + clean(input.overrideReason, 200));
  return lines.join('\n');
}

/** The per-unit text actually submitted: the frozen prompt plus the deterministic view suffix. */
export function unitPrompt(prompt: string, outputSlot: string, unitIndex: number, unitCount: number): string {
  if (unitCount <= 1) return prompt;
  return prompt + '\n本次输出（' + String(unitIndex + 1) + '/' + String(unitCount) + '）：' + unitViewLabel(outputSlot, unitIndex);
}

export function promptHash(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex');
}
