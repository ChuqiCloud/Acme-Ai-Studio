import { compile, type JsonSchema, type ValidationError } from '@earendil-works/pi-schema';
import { arr, int, obj, oneOf, opt, str, tuple, union, num } from '@earendil-works/pi-schema';
import { createHash } from 'node:crypto';
import { DomainError } from './errors.js';

/**
 * P2-02 structured plan schemas and model-output validation.
 *
 * Boundaries (docs/product.md section 04, docs/architecture.md section 08):
 * - Four draft shapes are defined here: structured script, shot breakdown, production plan and
 *   per-shot generation input. Tool argument envelopes stay open so that a model that returns
 *   malformed or partial JSON still reaches server code, where the raw draft is preserved.
 * - Validation never trusts the model: locked source text and locked ad/brand facts are derived
 *   from server-owned rows, and a draft that rewrites them is rejected with a diff.
 * - Every rejection returns a machine-readable issue list (JSON Pointer + keyword) plus repair
 *   hints, and the raw draft is kept verbatim so a client can show it and a human can repair it.
 */

/** Bumped whenever a shape below changes in a way that invalidates stored drafts. */
export const PLAN_SCHEMA_VERSION = '2026-12-28.p2-02';

export const DRAFT_KINDS = ['script_revision', 'shots', 'production_plan', 'skill_plan', 'shot_inputs'] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

export const LOCKED_SPAN_KINDS = ['dialogue', 'ad_copy', 'fact'] as const;
export type LockedSpanKind = (typeof LOCKED_SPAN_KINDS)[number];

export const DRAFT_OUTCOMES = ['accepted', 'invalid_json', 'schema_invalid', 'locked_content_modified'] as const;
export type DraftOutcome = (typeof DRAFT_OUTCOMES)[number];

/** Controlled vocabulary for shot size. English codes and the Chinese labels writers use. */
export const SHOT_SIZES = ['extreme_wide', 'wide', 'full', 'medium', 'close', 'extreme_close', 'insert', '远景', '全景', '中景', '近景', '特写', '大特写', '空镜'] as const;
export type ShotSize = (typeof SHOT_SIZES)[number];

/** Controlled vocabulary for camera movement, English codes plus Chinese labels. */
export const CAMERA_MOVES = ['static', 'pan', 'tilt', 'dolly', 'truck', 'zoom', 'handheld', 'crane', '固定', '摇', '俯仰', '推', '移', '变焦', '手持', '升降'] as const;
export type CameraMove = (typeof CAMERA_MOVES)[number];

export const MAX_SHOTS_PER_DRAFT = 200;
export const MAX_PARAGRAPHS_PER_DRAFT = 500;
export const MAX_PLAN_STEPS = 200;
export const MAX_RAW_DRAFT_LENGTH = 40_000;

export interface DraftIssue {
  /** JSON Pointer into the validated value, '' for the value itself. */
  path: string;
  keyword: string;
  message: string;
  /** Dotted path as the model reads it, e.g. shots.0.durationFrames. */
  field: string;
  hint: string;
}

// ---------- draft shapes ----------

/** Where a draft paragraph came from. Spans are half-open [startOffset, endOffset). */
export const SOURCE_SPAN = obj({
  revisionId: str({ minLength: 1, maxLength: 200 }),
  paragraphId: str({ minLength: 1, maxLength: 200 }),
  startOffset: int({ minimum: 0 }),
  endOffset: int({ minimum: 1 }),
});

export const SCRIPT_PARAGRAPH = obj({
  paragraphId: opt(str({ minLength: 1, maxLength: 200 })),
  speaker: opt(str({ maxLength: 200 })),
  text: str({ minLength: 1, maxLength: 50_000 }),
  source: opt(SOURCE_SPAN),
});

export const SCRIPT_FACT = obj({
  label: str({ minLength: 1, maxLength: 200 }),
  value: str({ minLength: 1, maxLength: 2_000 }),
});

/** Structured script draft: ordered paragraphs, each optionally citing a source span. */
export const SCRIPT_DRAFT_SCHEMA = obj({
  note: opt(str({ maxLength: 2_000 })),
  paragraphs: arr(SCRIPT_PARAGRAPH, { minItems: 1, maxItems: MAX_PARAGRAPHS_PER_DRAFT }),
  facts: opt(arr(SCRIPT_FACT, { maxItems: 200 })),
});

export const SHOT_SOURCE = obj({
  paragraphId: str({ minLength: 1, maxLength: 200 }),
  startOffset: int({ minimum: 0 }),
  endOffset: int({ minimum: 1 }),
  excerpt: opt(str({ maxLength: 50_000 })),
});

export const SHOT_DRAFT = obj({
  shotId: opt(str({ minLength: 1, maxLength: 200 })),
  shotNo: opt(int({ minimum: 1, maximum: 100_000 })),
  title: str({ minLength: 1, maxLength: 300 }),
  description: opt(str({ maxLength: 5_000 })),
  shotSize: opt(oneOf(SHOT_SIZES)),
  cameraMove: opt(oneOf(CAMERA_MOVES)),
  /** Integer frames only: timing is never a float second count. */
  durationFrames: opt(int({ minimum: 1, maximum: 100_000 })),
  dialogue: opt(arr(str({ minLength: 1, maxLength: 2_000 }), { maxItems: 50 })),
  characters: opt(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: 50 })),
  sources: opt(arr(SHOT_SOURCE, { minItems: 1, maxItems: 50 })),
});

/** Shot breakdown draft. Shot numbers are stable identifiers, not array indexes. */
export const SHOTS_DRAFT_SCHEMA = obj({
  shots: arr(SHOT_DRAFT, { minItems: 1, maxItems: MAX_SHOTS_PER_DRAFT }),
});

export const PLAN_STEP = obj({
  stepId: str({ minLength: 1, maxLength: 200 }),
  kind: oneOf(['derive.local', 'image.generate', 'image.reference', 'video.firstFrame', 'video.generate', 'video.extend', 'text.generate', 'analyze.local'] as const),
  title: opt(str({ maxLength: 300 })),
  skillPackageId: opt(str({ minLength: 1, maxLength: 200 })),
  shotIds: opt(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: MAX_SHOTS_PER_DRAFT })),
  dependsOn: opt(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: MAX_PLAN_STEPS })),
  outputSlot: opt(str({ maxLength: 200 })),
});

/** Production plan draft: steps plus their dependencies. Cycles and dangling edges are rejected. */
export const PRODUCTION_PLAN_SCHEMA = obj({
  goal: opt(str({ maxLength: 4_000 })),
  steps: arr(PLAN_STEP, { minItems: 1, maxItems: MAX_PLAN_STEPS }),
});

export const SHOT_INPUT_SOURCE = obj({
  role: str({ minLength: 1, maxLength: 100 }),
  assetRevision: opt(str({ minLength: 1, maxLength: 200 })),
  /** A future output of this same batch: the step id and which output index it provides. */
  fromStepId: opt(str({ minLength: 1, maxLength: 200 })),
  outputIndex: opt(int({ minimum: 0, maximum: 999 })),
  text: opt(str({ maxLength: 20_000 })),
});

/**
 * Per-shot generation input, matching the documented example shape
 * (docs/architecture.md section 04): rational fps, integer target frames, explicit candidate count.
 */
export const SHOT_INPUT_SCHEMA = obj({
  shotId: str({ minLength: 1, maxLength: 200 }),
  revision: opt(int({ minimum: 1 })),
  operation: str({ minLength: 1, maxLength: 100 }),
  routeVersion: str({ minLength: 1, maxLength: 200 }),
  inputs: arr(SHOT_INPUT_SOURCE, { minItems: 1, maxItems: 50 }),
  targetFrames: int({ minimum: 1, maximum: 1_000_000 }),
  fps: tuple([int({ minimum: 1, maximum: 240 }), int({ minimum: 1, maximum: 10_000 })]),
  aspect: str({ minLength: 1, maxLength: 20 }),
  resolution: opt(str({ minLength: 1, maxLength: 40 })),
  candidates: int({ minimum: 1, maximum: 10 }),
});

export const SHOT_INPUTS_SCHEMA = obj({
  items: arr(SHOT_INPUT_SCHEMA, { minItems: 1, maxItems: MAX_SHOTS_PER_DRAFT }),
});

export const SKILL_PLAN_SCHEMA = obj({
  goal: str({ minLength: 1, maxLength: 4_000 }),
  skillPackageIds: opt(arr(str({ minLength: 1, maxLength: 200 }), { maxItems: 50 })),
});

/**
 * Open argument envelope for the draft tools.
 *
 * The envelope deliberately accepts anything: a model that emits partial, legacy or malformed
 * arguments must still reach `execute`, otherwise the server can neither preserve the raw draft
 * nor return repair hints. Strict validation happens inside the tool against the schema above.
 */
export function draftEnvelopeSchema(legacy: JsonSchema): Record<string, unknown> {
  const legacyProps = typeof legacy === 'object' && legacy !== null ? (legacy as { properties?: Record<string, JsonSchema> }).properties ?? {} : {};
  return obj(
    {
      draft: opt({}),
      rawJson: opt(str({ maxLength: MAX_RAW_DRAFT_LENGTH })),
      ...Object.fromEntries(Object.entries(legacyProps).map(([key, schema]) => [key, opt(schema as never)])),
    },
    { open: true },
  ) as Record<string, unknown>;
}

interface CompiledDraft {
  schema: JsonSchema;
  validate: (value: unknown) => { ok: true; value: unknown } | { ok: false; errors: ValidationError[] };
}

const COMPILED: Record<string, CompiledDraft> = {};
function compiled(key: string, schema: JsonSchema): CompiledDraft {
  const cached = COMPILED[key];
  if (cached) return cached;
  const validator = compile(schema as never);
  const entry: CompiledDraft = {
    schema,
    validate: (value: unknown) => {
      const result = validator.validate(value) as { ok: true; value: unknown } | { ok: false; errors: ValidationError[] };
      return result;
    },
  };
  COMPILED[key] = entry;
  return entry;
}

export function schemaForKind(kind: DraftKind): JsonSchema {
  switch (kind) {
    case 'script_revision': return SCRIPT_DRAFT_SCHEMA;
    case 'shots': return SHOTS_DRAFT_SCHEMA;
    case 'production_plan': return PRODUCTION_PLAN_SCHEMA;
    case 'skill_plan': return SKILL_PLAN_SCHEMA;
    case 'shot_inputs': return SHOT_INPUTS_SCHEMA;
  }
}

// ---------- repair hints ----------

const FIELD_LABELS: Record<string, string> = {
  paragraphs: '段落列表', text: '段落正文', note: '修改说明', facts: '已确认事实',
  shots: '镜头列表', title: '镜头标题', shotSize: '景别', cameraMove: '运镜',
  durationFrames: '时长（整数帧）', dialogue: '台词', characters: '出场角色',
  sources: '原文来源', shotId: '镜号', shotNo: '镜序',
  steps: '制作步骤', stepId: '步骤 ID', kind: '步骤类型', dependsOn: '前置步骤', shotIds: '涉及镜头',
  goal: '目标', skillPackageIds: 'Skill 包 ID',
  items: '逐镜输入', operation: '操作', routeVersion: '路由版本', inputs: '输入引用',
  targetFrames: '目标帧数', fps: '帧率（分子/分母）', aspect: '画幅', resolution: '分辨率',
  candidates: '候选数量', role: '输入角色', assetRevision: '资产版本', fromStepId: '来源步骤',
  outputIndex: '输出序号', speaker: '说话者', source: '来源片段',
};

function labelFor(segment: string): string {
  if (/^\d+$/.test(segment)) return '第 ' + (Number(segment) + 1) + ' 项';
  return FIELD_LABELS[segment] ?? segment;
}

function pointerToField(pointer: string): string {
  if (pointer === '') return 'root';
  return pointer.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~')).join('.');
}

function friendlyPath(pointer: string): string {
  if (pointer === '') return '整体结构';
  return pointer.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~')).map(labelFor).join(' → ');
}

export function repairHintFor(error: ValidationError, kind: DraftKind): string {
  const where = friendlyPath(error.path);
  switch (error.keyword) {
    case 'required':
      return where + ' 缺少必填字段，请补齐后再提交。';
    case 'additionalProperties':
      return where + ' 不是 ' + kind + ' 允许的字段，请删除或改用已定义的字段。';
    case 'type':
      return where + ' 类型不符：' + error.message + '。';
    case 'minItems':
      return where + ' 至少要有一项。';
    case 'maxItems':
      return where + ' 项数超出上限，请拆分为多次草案。';
    case 'minLength':
    case 'maxLength':
      return where + ' 长度不符合要求：' + error.message + '。';
    case 'minimum':
    case 'maximum':
      return where + ' 取值越界：' + error.message + '。';
    case 'pattern':
      return where + ' 格式不符，请检查字符集与写法。';
    case 'enum':
      return where + ' 只能是预定义取值之一：' + error.message + '。';
    default:
      return where + ' 校验未通过（' + error.keyword + '）：' + error.message + '。';
  }
}

export function toDraftIssues(errors: ValidationError[], kind: DraftKind): DraftIssue[] {
  return errors.map((error) => {
    const field = pointerToField(error.path);
    return { path: error.path, keyword: error.keyword, message: error.message, field, hint: repairHintFor(error, kind) };
  });
}

// ---------- structural checks beyond JSON Schema ----------

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function issue(path: string, keyword: string, message: string, kind: DraftKind): DraftIssue {
  return { path, keyword, message, field: pointerToField(path), hint: message === '' ? repairHintFor({ path, keyword, message }, kind) : message };
}

/** Duplicate shot numbers/ids make a breakdown ambiguous, so they are rejected with both indexes. */
function checkUniqueShots(shots: unknown[]): DraftIssue[] {
  const out: DraftIssue[] = [];
  const byNo = new Map<number, number>();
  const byId = new Map<string, number>();
  shots.forEach((raw, index) => {
    const shot = asRecord(raw);
    if (typeof shot.shotNo === 'number') {
      const first = byNo.get(shot.shotNo);
      if (first !== undefined) {
        out.push(issue('/shots/' + index + '/shotNo', 'uniqueItems', '第 ' + (first + 1) + ' 镜与第 ' + (index + 1) + ' 镜使用了相同镜序 ' + shot.shotNo + '，请重新编号。', 'shots'));
      } else byNo.set(shot.shotNo, index);
    }
    if (typeof shot.shotId === 'string') {
      const first = byId.get(shot.shotId);
      if (first !== undefined) {
        out.push(issue('/shots/' + index + '/shotId', 'uniqueItems', '镜号 ' + shot.shotId + ' 重复出现（第 ' + (first + 1) + ' 项与第 ' + (index + 1) + ' 项）。', 'shots'));
      } else byId.set(shot.shotId, index);
    }
    if (Array.isArray(shot.sources)) {
      shot.sources.forEach((rawSource, sourceIndex) => {
        const source = asRecord(rawSource);
        if (typeof source.startOffset === 'number' && typeof source.endOffset === 'number' && source.endOffset <= source.startOffset) {
          out.push(issue('/shots/' + index + '/sources/' + sourceIndex + '/endOffset', 'range', '第 ' + (index + 1) + ' 镜第 ' + (sourceIndex + 1) + ' 个来源区间的结束位置必须大于起始位置（区间左闭右开）。', 'shots'));
        }
      });
    }
  });
  return out;
}

/** Cycle detection over plan step dependencies, reporting the involved step path. */
function checkPlanCycles(steps: unknown[]): DraftIssue[] {
  const out: DraftIssue[] = [];
  const edges = new Map<string, string[]>();
  const indexOf = new Map<string, number>();
  steps.forEach((raw, index) => {
    const step = asRecord(raw);
    const id = typeof step.stepId === 'string' ? step.stepId : '';
    if (id !== '') {
      indexOf.set(id, index);
      edges.set(id, Array.isArray(step.dependsOn) ? step.dependsOn.filter((d): d is string => typeof d === 'string') : []);
    }
  });
  for (const [from, deps] of edges) {
    for (const dep of deps) {
      if (!edges.has(dep)) {
        const at = indexOf.get(from);
        out.push(issue('/steps/' + (at ?? 0) + '/dependsOn', 'dependency', '步骤 ' + from + ' 依赖的 ' + dep + ' 不在本计划的步骤中，请补充该步骤或删除这条依赖。', 'production_plan'));
      }
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') {
      const at = stack.indexOf(id);
      const cycle = stack.slice(at === -1 ? 0 : at).concat(id).join(' -> ');
      const index = indexOf.get(id) ?? 0;
      out.push(issue('/steps/' + index + '/dependsOn', 'cycle', '步骤依赖成环：' + cycle + '。请去掉其中一条依赖。', 'production_plan'));
      return;
    }
    state.set(id, 'visiting');
    stack.push(id);
    for (const dep of edges.get(id) ?? []) if (edges.has(dep)) visit(dep);
    stack.pop();
    state.set(id, 'done');
  };
  for (const id of edges.keys()) visit(id);
  return out;
}

/** Rational frame rates are kept as an integer pair with a positive denominator. */
function checkShotInputs(items: unknown[]): DraftIssue[] {
  const out: DraftIssue[] = [];
  const seen = new Set<string>();
  items.forEach((raw, index) => {
    const item = asRecord(raw);
    if (typeof item.shotId === 'string') {
      if (seen.has(item.shotId)) {
        out.push(issue('/items/' + index + '/shotId', 'uniqueItems', '镜号 ' + item.shotId + ' 在本批逐镜输入中重复出现，每个镜头只应有输入。', 'shot_inputs'));
      }
      seen.add(item.shotId);
    }
    const fps = item.fps;
    if (Array.isArray(fps) && fps.length === 2 && typeof fps[0] === 'number' && typeof fps[1] === 'number') {
      if (fps[1] === 0) out.push(issue('/items/' + index + '/fps', 'range', '第 ' + (index + 1) + ' 项帧率的分母不能为 0。', 'shot_inputs'));
      else if (fps[0] % fps[1] === 0 && fps[1] !== 1) {
        out.push(issue('/items/' + index + '/fps', 'range', '第 ' + (index + 1) + ' 项帧率 ' + fps[0] + '/' + fps[1] + ' 不是最简有理数，请写成 25/1 这样的整数帧率。', 'shot_inputs'));
      }
    }
    if (Array.isArray(item.inputs)) {
      item.inputs.forEach((rawInput, inputIndex) => {
        const source = asRecord(rawInput);
        const hasAsset = typeof source.assetRevision === 'string';
        const hasStep = typeof source.fromStepId === 'string';
        if (!hasAsset && !hasStep) {
          out.push(issue('/items/' + index + '/inputs/' + inputIndex, 'oneOf', '第 ' + (index + 1) + ' 项输入必须给出 assetRevision 或 fromStepId 之一，不能两个都缺。', 'shot_inputs'));
        }
        if (hasAsset && hasStep) {
          out.push(issue('/items/' + index + '/inputs/' + inputIndex, 'oneOf', '第 ' + (index + 1) + ' 项输入同时给了 assetRevision 和 fromStepId，请只保留一种来源。', 'shot_inputs'));
        }
        if (hasStep && typeof source.outputIndex !== 'number') {
          out.push(issue('/items/' + index + '/inputs/' + inputIndex + '/outputIndex', 'required', '引用本批上游产物时必须写明 outputIndex（取上游第几个输出）。', 'shot_inputs'));
        }
      });
    }
  });
  return out;
}

export interface DraftValidationResult {
  ok: boolean;
  /** Validated (and unchanged) value when ok. */
  value: unknown;
  issues: DraftIssue[];
  schemaVersion: string;
}

/** Validates a draft payload against the kind's schema plus the structural checks above. */
export function validateDraft(kind: DraftKind, payload: unknown): DraftValidationResult {
  const entry = compiled(kind, schemaForKind(kind));
  const result = entry.validate(payload);
  if (!result.ok) {
    const issues = toDraftIssues(result.errors, kind);
    return { ok: false, value: null, issues, schemaVersion: PLAN_SCHEMA_VERSION };
  }
  const value = result.value;
  const extra: DraftIssue[] = [];
  const record = asRecord(value);
  if (kind === 'shots' && Array.isArray(record.shots)) extra.push(...checkUniqueShots(record.shots));
  if (kind === 'production_plan' && Array.isArray(record.steps)) extra.push(...checkPlanCycles(record.steps));
  if (kind === 'shot_inputs' && Array.isArray(record.items)) extra.push(...checkShotInputs(record.items));
  if (extra.length > 0) return { ok: false, value: null, issues: extra, schemaVersion: PLAN_SCHEMA_VERSION };
  return { ok: true, value, issues: [], schemaVersion: PLAN_SCHEMA_VERSION };
}

/** Deterministic short digest of an issue list, used to detect repeated identical attempts. */
export function digestIssues(issues: DraftIssue[]): string {
  return createHash('sha256').update(JSON.stringify(issues.map((i) => [i.path, i.keyword]))).digest('hex').slice(0, 32);
}

// ---------- invalid JSON salvage ----------

export interface SalvagedJson {
  ok: boolean;
  value: unknown;
  /** Text as received from the model, always preserved. */
  raw: string;
  error: string;
  /**
   * True when the value only parsed after structural repair (an unbalanced or truncated object).
   * A repaired value may be missing trailing items, so callers must not accept it as a complete
   * draft; they keep it next to the raw text as "the parseable part".
   */
  repaired: boolean;
}

function stripCodeFence(text: string): string {
  const fence = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(text);
  return fence && typeof fence[1] === 'string' ? fence[1] : text;
}

/** Closes unbalanced braces/brackets and drops a trailing comma, the two common truncations. */
export function balanceJson(text: string): string {
  let out = '';
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const char of text) {
    if (escaped) { out += char; escaped = false; continue; }
    if (inString) {
      if (char === '\\') { out += char; escaped = true; continue; }
      if (char === '"') { inString = false; out += char; continue; }
      out += char; continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === '{' || char === '[') { stack.push(char); out += char; continue; }
    if (char === '}' || char === ']') { stack.pop(); out += char; continue; }
    out += char;
  }
  if (inString) out += '"';
  let trimmed = out.replace(/[,\s]+$/, '');
  // A truncated key/value pair is dropped rather than guessed.
  trimmed = trimmed.replace(/,\s*"[^"]*"\s*:\s*$/, '');
  for (let i = stack.length - 1; i >= 0; i -= 1) trimmed += stack[i] === '{' ? '}' : ']';
  return removeTrailingCommas(trimmed);
}

/** Drops a comma directly before a closing bracket, the common model-produced trailing comma. */
function removeTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (escaped) { out += char; escaped = false; continue; }
    if (inString) {
      if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      out += char; continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      const next = text[j];
      if (next === ']' || next === '}') continue;
    }
    out += char;
  }
  return out;
}

/**
 * Best-effort recovery of the value a model meant to send. The raw text is always returned so a
 * broken draft can be preserved verbatim and shown for repair.
 */
export function salvageJson(raw: string): SalvagedJson {
  const text = typeof raw === 'string' ? raw : '';
  const unwrapped = stripCodeFence(text);
  // Intact JSON first: a code fence is transport noise, not a damaged draft.
  for (const candidate of [text, unwrapped]) {
    if (candidate.trim() === '') continue;
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed === 'object' && parsed !== null) return { ok: true, value: parsed, raw: text, error: '', repaired: false };
    } catch {
      // Fall through to the repair attempt below.
    }
  }
  const repaired = balanceJson(unwrapped);
  try {
    const parsed = JSON.parse(repaired);
    if (typeof parsed === 'object' && parsed !== null && repaired !== text && repaired !== unwrapped) {
      return { ok: true, value: parsed, raw: text, error: '', repaired: true };
    }
  } catch {
    // Fall through to the failure result.
  }
  let message = 'draft is not valid JSON';
  try { JSON.parse(text); } catch (error) { message = error instanceof Error ? error.message : message; }
  return { ok: false, value: null, raw: text, error: message, repaired: false };
}

// ---------- locked source text and locked facts ----------

export interface LockedSpanInput {
  id: string;
  revisionId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
  kind: LockedSpanKind;
  excerpt: string;
  contentHash: string;
}

export interface LockedFactInput {
  id: string;
  label: string;
  value: string;
  contentHash: string;
}

export interface LockedDifference {
  code: 'missing' | 'modified' | 'value_changed';
  path: string;
  lockId: string;
  label: string;
  expected: string;
  actual: string | null;
  hint: string;
}

function spansOverlap(a: { paragraphId: string; startOffset: number; endOffset: number }, b: LockedSpanInput, revisionId: string | null): boolean {
  if (revisionId !== null && b.revisionId !== revisionId) return false;
  return a.paragraphId === b.paragraphId && a.startOffset < b.endOffset && b.startOffset < a.endOffset;
}

/**
 * Compares a structured script draft against server-owned locked spans.
 *
 * A locked excerpt must survive verbatim in whichever draft paragraph cites an overlapping source
 * span. Deleting the paragraph, pointing it elsewhere, or paraphrasing the excerpt all count as a
 * rewrite. Locks supplied by the model are ignored entirely.
 */
export function checkLockedSpans(
  locks: LockedSpanInput[],
  draft: { paragraphs: Array<{ text: string; source?: { revisionId?: string; paragraphId?: string; startOffset?: number; endOffset?: number } }> },
  revisionId: string | null = null,
): LockedDifference[] {
  const out: LockedDifference[] = [];
  for (const lock of locks) {
    if (revisionId !== null && lock.revisionId !== revisionId) continue;
    const candidates = draft.paragraphs.filter((paragraph) => {
      const source = paragraph.source;
      if (!source || typeof source.paragraphId !== 'string') return false;
      // A source citing a different script revision never satisfies (or collides with) this lock.
      if (typeof source.revisionId === 'string' && source.revisionId !== lock.revisionId) return false;
      return spansOverlap({
        paragraphId: source.paragraphId,
        startOffset: typeof source.startOffset === 'number' ? source.startOffset : 0,
        endOffset: typeof source.endOffset === 'number' ? source.endOffset : Number.MAX_SAFE_INTEGER,
      }, lock, revisionId);
    });
    if (candidates.length === 0) {
      out.push({
        code: 'missing', path: lock.revisionId + '/' + lock.paragraphId, lockId: lock.id, label: lock.kind,
        expected: lock.excerpt, actual: null,
        hint: '锁定内容 ' + lock.kind + ' 在草案中没有对应段落（' + lock.paragraphId + ' 的 ' + lock.startOffset + '–' + lock.endOffset + '），请保留原文并与草案段落建立来源引用。',
      });
      continue;
    }
    if (candidates.some((paragraph) => paragraph.text.includes(lock.excerpt))) continue;
    out.push({
      code: 'modified', path: lock.revisionId + '/' + lock.paragraphId, lockId: lock.id, label: lock.kind,
      expected: lock.excerpt, actual: candidates[0]?.text.slice(0, 200) ?? null,
      hint: '锁定内容 ' + lock.kind + ' 被改写。锁定台词、广告原文与已确认事实不能由模型自动改写，请恢复原文或改为在草案中提出待人工确认的建议。',
    });
  }
  return out;
}

/** Locked facts (ad copy, brand claims, confirmed canon) must keep their exact value. */
export function checkLockedFacts(locks: LockedFactInput[], draftFacts: Array<{ label: string; value: string }> | undefined): LockedDifference[] {
  const out: LockedDifference[] = [];
  const byLabel = new Map<string, { label: string; value: string }>();
  for (const fact of draftFacts ?? []) byLabel.set(fact.label, fact);
  for (const lock of locks) {
    const fact = byLabel.get(lock.label);
    if (!fact) {
      out.push({
        code: 'missing', path: 'facts/' + lock.label, lockId: lock.id, label: lock.label,
        expected: lock.value, actual: null,
        hint: '已锁定事实「' + lock.label + '」没有出现在草案 facts 中。锁定事实请原样携带，不要在草案里删除。',
      });
      continue;
    }
    const hash = createHash('sha256').update(fact.value, 'utf8').digest('hex');
    if (hash !== lock.contentHash) {
      out.push({
        code: 'value_changed', path: 'facts/' + lock.label, lockId: lock.id, label: lock.label,
        expected: lock.value, actual: fact.value,
        hint: '已锁定事实「' + lock.label + '」的取值被改动（' + lock.value + ' → ' + fact.value + '）。广告原文与已确认事实不能被自动改写。',
      });
    }
  }
  return out;
}

/** Raises the domain error the HTTP layer reports when a draft rewrites locked content. */
export function assertNoLockedRewrite(differences: LockedDifference[]): void {
  if (differences.length === 0) return;
  throw new DomainError('VALIDATION_FAILED', 'draft rewrites locked source text or locked facts', {
    code: 'LOCKED_CONTENT_MODIFIED',
    differences,
  });
}
