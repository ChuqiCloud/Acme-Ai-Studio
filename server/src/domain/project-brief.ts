import { randomUUID } from 'node:crypto';
import type { Database, DbExecutor } from '../db/database.js';
import type { Actor } from './identity.js';
import { DomainError } from './errors.js';
import { requireProjectPermission, appendProjectEvent } from './projects.js';
import { requireConversationAccess, appendEvent } from './conversations.js';

/**
 * Project creative positioning (项目创作定位 / Creative Brief) + interactive Agent question cards.
 *
 * Why: the Agent previously only saw `project.template` (3 coarse buckets) and `project.aspect`,
 * so a 漫剧, 真人短剧, 企业宣传片 and 软件产品宣传片 all got the same generic treatment. This module
 * stores a structured creative brief (片种 / 目的 / 受众 / 平台 / 画风调性 / 时长节奏 / 品牌卖点等),
 * computes completeness + recommended next questions, injects it into the Agent's system context,
 * and provides `ask_user_question` cards that render clickable options right inside the chat.
 */

export const BRIEF_CATEGORIES = [
  { id: 'comic_drama', label: '漫剧 / 动态漫', shortLabel: '漫剧', template: 'comic_drama', defaultAspect: '9:16', suggestedSkillDoc: 'builtin.genre-comic-drama' },
  { id: 'live_drama', label: '真人短剧 / 竖屏短剧', shortLabel: '真人短剧', template: 'live_drama', defaultAspect: '9:16', suggestedSkillDoc: 'builtin.genre-live-drama' },
  { id: 'corporate_film', label: '企业宣传片 / 品牌宣传片', shortLabel: '企业宣传片', template: 'brand_film', defaultAspect: '16:9', suggestedSkillDoc: 'builtin.genre-corporate-film' },
  { id: 'product_promo', label: '软件 / App 产品宣传片', shortLabel: '软件宣传片', template: 'brand_film', defaultAspect: '16:9', suggestedSkillDoc: 'builtin.genre-product-promo' },
  { id: 'ecommerce_ad', label: '电商带货 / 产品广告短片', shortLabel: '电商广告', template: 'brand_film', defaultAspect: '9:16', suggestedSkillDoc: 'builtin.genre-ecommerce-ad' },
  { id: 'mv_trailer', label: '音乐 MV / 概念预告片', shortLabel: 'MV / 预告片', template: 'live_drama', defaultAspect: '16:9', suggestedSkillDoc: 'builtin.genre-mv-trailer' },
  { id: 'other', label: '其他自定义类型', shortLabel: '其他', template: 'brand_film', defaultAspect: '16:9', suggestedSkillDoc: 'builtin.creative-brief' },
] as const;

export type BriefCategoryId = (typeof BRIEF_CATEGORIES)[number]['id'];

export const ASPECT_CHOICES = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;

/** Maps Chinese/label answers (e.g. option labels from ask_user_question) back to canonical category ids. */
export function normalizeBriefCategoryValue(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if ((BRIEF_CATEGORIES as readonly { id: string }[]).some((c) => c.id === s)) return s;
  const low = s.toLowerCase();
  if (low.includes('软件') || low.includes('app') || low.includes('saas') || low.includes('产品宣传')) return 'product_promo';
  if (s.includes('企业宣传') || s.includes('品牌宣传') || s.includes('企业形象')) return 'corporate_film';
  if (s.includes('漫剧') || s.includes('动态漫') || s.includes('条漫')) return 'comic_drama';
  if (s.includes('真人') || s.includes('短剧')) return 'live_drama';
  if (s.includes('电商') || s.includes('带货') || s.includes('种草')) return 'ecommerce_ad';
  if (s.includes('mv') || s.includes('预告') || s.includes('混剪')) return 'mv_trailer';
  return s.slice(0, 40);
}

export interface ProjectCreativeBrief {
  /** 一级片种定位 id（BRIEF_CATEGORIES.id） */
  category: string;
  /** 细分类别/题材补充（如 古风玄幻漫剧、霸道总裁真人短剧、SaaS 效率工具宣传片） */
  subGenre: string;
  /** 核心目的（品牌曝光 / 产品拉新转化 / 剧情追更吸粉 / 周年庆典回顾 / 招商路演…） */
  purpose: string;
  /** 目标观众画像 */
  targetAudience: string;
  /** 投放平台与场景（抖音/快手/视频号/B站/官网发布会/展厅大屏…） */
  platform: string;
  /** 画面与叙事风格调性（如 国风水墨+赛博霓虹、冷峻写实电影感、Apple 极简科技感） */
  visualStyle: string;
  /** 情绪基调（热血燃向 / 温暖治愈 / 悬疑紧张 / 专业可信 / 轻松幽默…） */
  tone: string;
  /** 画幅比例（默认 16:9 或 9:16，同步项目 aspect） */
  aspect: string;
  /** 单集/单条时长目标描述（如 60-90秒/集、30秒广告、3分钟宣传片） */
  durationTarget: string;
  /** 画幅节奏与剪辑风格（如 前3秒强钩子快节奏卡点 / 沉稳叙事长镜头） */
  pacing: string;
  /** 核心内容、故事梗概或产品卖点 */
  coreContent: string;
  /** 品牌/主角/关键信息（品牌名、Slogan、必须出现的 Logo 或产品界面、核心角色） */
  keyElements: string;
  /** 禁忌与限制（不能出现的元素、版权避讳、画风红线、台词限制） */
  constraints: string;
  /** 参考对标（参考片名、对标账号、参考风格链接说明） */
  referencesNote: string;
  /** 用户希望 AI 先做到哪一步（先聊创意定位 / 先出剧本大纲 / 直接拆分镜出图 / 先做样片测试） */
  startStage: string;
}

export interface BriefCompleteness {
  /** 0-100 score */
  score: number;
  filledCount: number;
  totalCount: number;
  missingFields: string[];
  missingLabels: string[];
  summaryLabel: string;
  recommendedSkillDocs: string[];
}

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface BriefQuestion {
  id: string;
  question: string;
  /** Which brief field answering this question updates (optional) */
  field?: keyof ProjectCreativeBrief | string;
  multi?: boolean;
  allowCustom?: boolean;
  options: QuestionOption[];
}

export interface QuestionCardRecord {
  id: string;
  projectId: string;
  conversationId: string;
  turnId: string | null;
  title: string;
  contextText: string;
  questions: BriefQuestion[];
  briefPatch: Record<string, unknown>;
  status: 'pending' | 'answered' | 'skipped' | 'cancelled';
  answers: Record<string, string[]>;
  customInputs: Record<string, string>;
  answeredBy: string | null;
  answeredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const BRIEF_TEXT_FIELDS: Array<{ key: keyof ProjectCreativeBrief; label: string; weight: number }> = [
  { key: 'category', label: '作品类型定位', weight: 18 },
  { key: 'purpose', label: '创作目的', weight: 13 },
  { key: 'targetAudience', label: '目标受众', weight: 11 },
  { key: 'platform', label: '投放平台', weight: 10 },
  { key: 'visualStyle', label: '画风/视觉风格', weight: 13 },
  { key: 'aspect', label: '画幅比例', weight: 8 },
  { key: 'durationTarget', label: '时长规格', weight: 7 },
  { key: 'coreContent', label: '核心故事/卖点', weight: 12 },
  { key: 'tone', label: '情绪基调', weight: 4 },
  { key: 'pacing', label: '节奏风格', weight: 4 },
];

function cleanStr(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

export function emptyBrief(): ProjectCreativeBrief {
  return {
    category: '', subGenre: '', purpose: '', targetAudience: '', platform: '', visualStyle: '',
    tone: '', aspect: '', durationTarget: '', pacing: '', coreContent: '', keyElements: '',
    constraints: '', referencesNote: '', startStage: '',
  };
}

/** Template default category preset used when a project has no explicit brief saved yet. */
export function presetBriefForTemplate(template: string, projectAspect?: string): Partial<ProjectCreativeBrief> {
  switch (template) {
    case 'comic_drama':
      return { category: 'comic_drama', aspect: projectAspect || '9:16', platform: '抖音 / 快手 / 红果等竖屏短剧平台', visualStyle: '精美二次元/国漫厚涂质感，色彩鲜明，人物造型辨识度高' };
    case 'live_drama':
      return { category: 'live_drama', aspect: projectAspect || '9:16', platform: '抖音 / 快手 / 微信小程序短剧', visualStyle: '真人影视剧写实感，浅景深电影感布光，细腻皮肤与服装质感' };
    case 'brand_film':
      return { category: 'corporate_film', aspect: projectAspect || '16:9', platform: '官网 / 发布会大屏 / 展会 / 视频号 B站', visualStyle: '高端大气企业级质感，干净通透布光，专业品牌视觉统一' };
    default:
      return { aspect: projectAspect || '16:9' };
  }
}

export function normalizeBriefInput(raw: Record<string, unknown>, base?: Partial<ProjectCreativeBrief>): ProjectCreativeBrief {
  const out = { ...emptyBrief(), ...(base ?? {}) } as ProjectCreativeBrief;
  const strMap: Record<string, number> = {
    category: 40, subGenre: 120, purpose: 400, targetAudience: 400, platform: 300, visualStyle: 600,
    tone: 200, durationTarget: 120, pacing: 300, coreContent: 2000, keyElements: 1200,
    constraints: 1200, referencesNote: 800, startStage: 120,
  };
  for (const [k, max] of Object.entries(strMap)) {
    if (raw[k] !== undefined) {
      (out as unknown as Record<string, string>)[k] = cleanStr(raw[k], max);
    }
  }
  if (raw.aspect !== undefined) {
    const a = cleanStr(raw.aspect, 20);
    out.aspect = a;
  }
  if (out.category && !(BRIEF_CATEGORIES as readonly { id: string }[]).some((c) => c.id === out.category)) {
    // Allow custom category labels too (AI may infer a sub-niche label), keep string <= 40.
    out.category = cleanStr(out.category, 40);
  }
  return out;
}

export function computeBriefCompleteness(brief: ProjectCreativeBrief, categoryHint?: string): BriefCompleteness {
  const totalWeight = BRIEF_TEXT_FIELDS.reduce((s, f) => s + f.weight, 0);
  let got = 0;
  const missingFields: string[] = [];
  const missingLabels: string[] = [];
  for (const f of BRIEF_TEXT_FIELDS) {
    const val = String(brief[f.key] ?? '').trim();
    if (val.length > 0) got += f.weight;
    else { missingFields.push(f.key); missingLabels.push(f.label); }
  }
  const score = Math.round((got / totalWeight) * 100);
  const cat = BRIEF_CATEGORIES.find((c) => c.id === brief.category || c.label === categoryHint);
  const docs = ['builtin.creative-brief'];
  if (cat) docs.push(cat.suggestedSkillDoc);
  else docs.push('builtin.prompt-craft');
  return {
    score,
    filledCount: BRIEF_TEXT_FIELDS.length - missingFields.length,
    totalCount: BRIEF_TEXT_FIELDS.length,
    missingFields,
    missingLabels,
    summaryLabel: score >= 85 ? '定位清晰（可直接开拍）' : score >= 50 ? '已有基本方向（可边做边补）' : '定位较模糊（建议先确认核心方向）',
    recommendedSkillDocs: [...new Set(docs)],
  };
}

/** Builds a compact Chinese prompt block so the model always perceives project positioning. */
export function describeBriefForPrompt(brief: ProjectCreativeBrief | null, projectAspect: string, explicit = true): string {
  if (brief && !explicit) {
    const presetCat = BRIEF_CATEGORIES.find((c) => c.id === brief.category)?.label || '未明确';
    return [
      '【项目创作定位（当前为按项目模板推断的初始预设，尚未与用户确认）】',
      '- 模板预设方向：' + presetCat + '；预设画风参考：' + (brief.visualStyle || '未指定') + '；默认画幅：' + (brief.aspect || projectAspect || '16:9') + '。',
      '- 注意：这只是项目模板带来的默认参考，不代表用户真实目的！用户可能想在这个项目里做完全不同的片子（例如企业宣传片、软件产品宣传片、漫剧或真人短剧）。',
      '- 当用户提出写剧本/做宣传片/出分镜/生图生视频等需求时：先结合用户原话判断；若用户没明确说做什么类型、给谁看、什么用途，主动调用 ask_user_question 提 1~4 个带推荐选项的选择题请用户点选确认；若用户已说清楚（如“给我们 SaaS 软件做个 2 分钟产品宣传片”），直接调用 update_project_brief 写入定位并补齐合理默认项后直接开工，不要多此一举追问已明确的信息。',
    ].join('\n');
  }
  if (!brief || (!brief.category && !brief.coreContent && !brief.purpose && !brief.visualStyle)) {
    return [
      '【项目创作定位（尚未明确设定）】',
      '- 当前项目尚未明确具体要做漫剧、真人短剧、企业宣传片还是软件产品宣传片（默认画幅 ' + (projectAspect || '16:9') + '）。',
      '- 当用户提出写剧本、出分镜、生成画面/视频等创作需求，而「作品类型 / 目的受众 / 风格调性」不明确时：先用你的专业知识给出合理默认判断并主动完善定位，对关键分歧（最多 1-4 个问题）调用 ask_user_question 生成可点选的选项提问卡请用户确认；如果用户已经说清楚了（例如“我要做软件宣传片”），直接调用 update_project_brief 把已知信息写入定位并主动补齐合理的默认受众/风格/平台，再开始干活，不要反复追问。',
    ].join('\n');
  }
  const catLabel = BRIEF_CATEGORIES.find((c) => c.id === brief.category)?.label ?? brief.category;
  const lines = [
    '【项目创作定位（必须全程遵循，所有剧本/分镜/画风/视频参数都要对齐此定位）】',
    '- 作品类型：' + (catLabel || '未指定') + (brief.subGenre ? '（细分：' + brief.subGenre + '）' : ''),
    brief.purpose ? '- 创作目的：' + brief.purpose : '',
    brief.targetAudience ? '- 目标受众：' + brief.targetAudience : '',
    brief.platform ? '- 投放平台/场景：' + brief.platform : '',
    '- 画幅比例：' + (brief.aspect || projectAspect || '16:9') + '（调用 generate_video 时务必传对应 ratio 参数，不要只写在提示词里）',
    brief.visualStyle ? '- 视觉画风与质感：' + brief.visualStyle : '',
    brief.tone ? '- 情绪基调：' + brief.tone : '',
    brief.durationTarget ? '- 时长规格：' + brief.durationTarget : '',
    brief.pacing ? '- 节奏与剪辑风格：' + brief.pacing : '',
    brief.coreContent ? '- 核心故事/主题/卖点：' + brief.coreContent : '',
    brief.keyElements ? '- 必须体现的品牌/角色/关键元素：' + brief.keyElements : '',
    brief.constraints ? '- 禁忌与限制（严禁违背）：' + brief.constraints : '',
    brief.referencesNote ? '- 参考对标：' + brief.referencesNote : '',
    brief.startStage ? '- 用户当前希望推进到的阶段：' + brief.startStage : '',
    '- 维护方式：在对话中捕捉到用户对定位的新要求（改风格、改受众、加卖点、换画幅等）时，主动调用 update_project_brief 更新；写剧本/提示词/生图/生视频前先对照上述定位自检。',
  ].filter(Boolean);
  return lines.join('\n');
}

interface BriefRow {
  project_id: string; brief_json: unknown; updated_by: string | null;
  created_at: string | Date; updated_at: string | Date;
}

function isoOf(v: string | Date | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw === 'string') { try { return JSON.parse(raw) as T; } catch { return fallback; } }
  return fallback;
}

export async function getProjectCreativeBrief(
  db: DbExecutor,
  projectId: string,
): Promise<{ brief: ProjectCreativeBrief; explicit: boolean; updatedAt: string | null }> {
  const p = await db.query<{ aspect: string | null; template: string | null }>('SELECT aspect, template FROM project WHERE id = ?', [projectId]);
  const aspect = p.rows[0]?.aspect || '16:9';
  const template = p.rows[0]?.template || 'brand_film';
  const rows = await db.query<BriefRow>('SELECT * FROM project_creative_brief WHERE project_id = ? LIMIT 1', [projectId]);
  const row = rows.rows[0];
  if (!row) {
    const preset = presetBriefForTemplate(template, aspect);
    return { brief: normalizeBriefInput(preset, { aspect }), explicit: false, updatedAt: null };
  }
  const stored = parseJson<Record<string, unknown>>(row.brief_json, {});
  const brief = normalizeBriefInput(stored, presetBriefForTemplate(template, aspect));
  if (!brief.aspect) brief.aspect = aspect;
  return { brief, explicit: true, updatedAt: isoOf(row.updated_at) };
}

export async function saveProjectCreativeBrief(
  db: Database,
  actor: Actor,
  projectId: string,
  patch: Record<string, unknown>,
  options: { merge?: boolean; syncAspect?: boolean } = {},
): Promise<{ brief: ProjectCreativeBrief; completeness: BriefCompleteness }> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  const cur = await getProjectCreativeBrief(db, projectId);
  const base = options.merge === false ? emptyBrief() : cur.brief;
  const next = normalizeBriefInput(patch, base);
  if (!next.aspect) next.aspect = cur.brief.aspect || '16:9';
  if (!(ASPECT_CHOICES as readonly string[]).includes(next.aspect)) {
    throw new DomainError('VALIDATION_FAILED', '画幅比例必须是 ' + ASPECT_CHOICES.join(' / ') + ' 之一', { aspect: next.aspect });
  }
  const syncAspect = options.syncAspect !== false;
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO project_creative_brief (project_id, brief_json, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT (project_id) DO UPDATE SET brief_json = excluded.brief_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
    [projectId, JSON.stringify(next), actor.userId, nowIso, nowIso],
  );
  if (syncAspect && next.aspect && (ASPECT_CHOICES as readonly string[]).includes(next.aspect)) {
    await db.query('UPDATE project SET aspect = ?, updated_at = ? WHERE id = ?', [next.aspect, nowIso, projectId]);
  }
  await appendProjectEvent(db, { projectId, type: 'project.brief_updated', actorUserId: actor.userId, payload: { category: next.category, aspect: next.aspect } }).catch(() => undefined);
  return { brief: next, completeness: computeBriefCompleteness(next) };
}

// ---------------- Question cards ----------------

interface QuestionRow {
  id: string; project_id: string; conversation_id: string; turn_id: string | null;
  title: string; context_text: string; questions_json: unknown; brief_patch_json: unknown;
  status: QuestionCardRecord['status']; answers_json: unknown; answered_by: string | null;
  answered_at: string | Date | null; created_at: string | Date; updated_at: string | Date;
}

function mapQuestionCard(r: QuestionRow): QuestionCardRecord {
  const rawAns = parseJson<Record<string, unknown>>(r.answers_json, {});
  const answers: Record<string, string[]> = {};
  const customInputs: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawAns)) {
    if (Array.isArray(v)) answers[k] = v.filter((x): x is string => typeof x === 'string');
    else if (typeof v === 'string' && k.endsWith('__custom')) customInputs[k.slice(0, -8)] = v;
    else if (typeof v === 'string') answers[k] = [v];
  }
  return {
    id: r.id, projectId: r.project_id, conversationId: r.conversation_id, turnId: r.turn_id,
    title: r.title, contextText: r.context_text,
    questions: parseJson<BriefQuestion[]>(r.questions_json, []),
    briefPatch: parseJson<Record<string, unknown>>(r.brief_patch_json, {}),
    status: r.status, answers, customInputs,
    answeredBy: r.answered_by, answeredAt: isoOf(r.answered_at),
    createdAt: isoOf(r.created_at) ?? '', updatedAt: isoOf(r.updated_at) ?? '',
  };
}

/** Validates and normalizes LLM-provided questions into safe clickable option cards. */
export function normalizeQuestionsInput(rawQuestions: unknown): BriefQuestion[] {
  const arr = Array.isArray(rawQuestions) ? rawQuestions.slice(0, 4) : [];
  const out: BriefQuestion[] = [];
  for (let i = 0; i < arr.length; i++) {
    const q = arr[i];
    if (!q || typeof q !== 'object') continue;
    const rec = q as Record<string, unknown>;
    const questionText = cleanStr(rec.question ?? rec.text ?? rec.title, 300);
    if (!questionText) continue;
    const rawOpts = Array.isArray(rec.options) ? rec.options.slice(0, 8) : [];
    const opts: QuestionOption[] = [];
    for (let j = 0; j < rawOpts.length; j++) {
      const o = rawOpts[j];
      if (typeof o === 'string') {
        if (o.trim()) opts.push({ id: 'opt_' + j, label: o.trim().slice(0, 80) });
      } else if (o && typeof o === 'object') {
        const or = o as Record<string, unknown>;
        const label = cleanStr(or.label, 80);
        if (!label) continue;
        opts.push({
          id: cleanStr(or.id, 40) || 'opt_' + j,
          label,
          ...(cleanStr(or.description, 160) ? { description: cleanStr(or.description, 160) } : {}),
          ...(or.recommended === true ? { recommended: true } : {}),
        });
      }
    }
    out.push({
      id: cleanStr(rec.id, 40) || 'q' + (i + 1),
      question: questionText,
      ...(cleanStr(rec.field, 40) ? { field: cleanStr(rec.field, 40) } : {}),
      multi: rec.multi === true || rec.multiSelect === true,
      allowCustom: rec.allowCustom !== false,
      options: opts,
    });
  }
  return out;
}

export async function createQuestionCard(
  db: Database,
  input: {
    projectId: string; conversationId: string; turnId?: string | null;
    title?: string; contextText?: string; questions: BriefQuestion[];
    briefPatch?: Record<string, unknown>;
  },
): Promise<QuestionCardRecord> {
  if (input.questions.length === 0) {
    throw new DomainError('VALIDATION_FAILED', '提问卡至少需要 1 个有效问题（每个问题带清晰的问题文字，最好带 2-6 个候选 options）');
  }
  const id = randomUUID();
  const nowIso = new Date().toISOString();
  await db.query(
    'INSERT INTO agent_question_card (id, project_id, conversation_id, turn_id, title, context_text, questions_json, brief_patch_json, status, answers_json, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      id, input.projectId, input.conversationId, input.turnId ?? null,
      cleanStr(input.title, 200) || '想先和你确认几个方向',
      cleanStr(input.contextText, 1000),
      JSON.stringify(input.questions), JSON.stringify(input.briefPatch ?? {}),
      'pending', '{}', nowIso, nowIso,
    ],
  );
  const card = mapQuestionCard((await db.query<QuestionRow>('SELECT * FROM agent_question_card WHERE id = ?', [id])).rows[0]!);
  await appendEvent(db, {
    conversationId: input.conversationId, turnId: input.turnId ?? null, type: 'question_requested',
    payload: { questionId: id, card: { type: 'question_card', questionId: id } },
  }).catch(() => undefined);
  return card;
}

export async function listQuestionCards(
  db: DbExecutor,
  actor: Actor,
  conversationId: string,
): Promise<QuestionCardRecord[]> {
  await requireConversationAccess(db, actor, conversationId, 'read');
  const rows = await db.query<QuestionRow>(
    'SELECT * FROM agent_question_card WHERE conversation_id = ? ORDER BY created_at ASC LIMIT 100',
    [conversationId],
  );
  return rows.rows.map(mapQuestionCard);
}

export async function getQuestionCard(db: DbExecutor, questionId: string): Promise<QuestionCardRecord | null> {
  const r = await db.query<QuestionRow>('SELECT * FROM agent_question_card WHERE id = ? LIMIT 1', [questionId]);
  return r.rows[0] ? mapQuestionCard(r.rows[0]) : null;
}

/** Formats answered question cards into a crisp prompt for the next Agent turn. */
export function describeQuestionAnswersForTurn(card: QuestionCardRecord): string {
  const lines: string[] = [];
  for (const q of card.questions) {
    const picked = (card.answers[q.id] ?? []).map((optId) => {
      if (optId.startsWith('custom:')) return optId.slice(7);
      const opt = q.options.find((o) => o.id === optId || o.label === optId);
      return opt ? opt.label : optId;
    });
    const custom = card.customInputs[q.id]?.trim();
    const parts = [...picked];
    if (custom) parts.push(custom);
    lines.push('- ' + q.question + '：' + (parts.length > 0 ? parts.join('、') : '（未选，按你推荐的默认方案）'));
  }
  return lines.join('\n');
}
