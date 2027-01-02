import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DomainError } from './errors.js';

/**
 * Pure-local character dossier layout engine.
 *
 * Composes a 2560x1440 PNG sheet from already-generated slot images using local ffmpeg only.
 * Zero model calls, zero vendor quota. All text is rendered locally through drawtext textfile
 * (UTF-8 without BOM, expansion=none), so Chinese labels are crisp and user-supplied characters
 * such as % or quotes can never be misinterpreted as filter syntax.
 */

export const DOSSIER_WIDTH = 2560;
export const DOSSIER_HEIGHT = 1440;

export interface CharacterSlotDef {
  key: string;
  label: string;
  enLabel: string;
  group: 'hero' | 'turnaround' | 'expression' | 'detail';
  hint: string;
  required: boolean;
}

export const CHARACTER_DOSSIER_SLOTS: CharacterSlotDef[] = [
  { key: 'hero', label: '主肖像', enLabel: 'HERO PORTRAIT', group: 'hero', hint: '高清正面或微侧半身/全身立绘，作为档案主视觉与锁脸基准', required: true },
  { key: 'viewFront', label: '正面视图', enLabel: 'FRONT', group: 'turnaround', hint: '纯白/纯色干净底，正面全身，双臂自然下垂，无文字无边框', required: false },
  { key: 'viewSide', label: '侧面视图', enLabel: 'SIDE', group: 'turnaround', hint: '与正面同比例同站位侧面全身，干净纯色底', required: false },
  { key: 'viewBack', label: '背面视图', enLabel: 'BACK', group: 'turnaround', hint: '与正面同比例背面全身，展示发型背部与服装背面结构', required: false },
  { key: 'expr1', label: '表情 1', enLabel: 'EXP 01', group: 'expression', hint: '胸像/面部特写，继承主肖像脸型与发型，仅改变表情', required: false },
  { key: 'expr2', label: '表情 2', enLabel: 'EXP 02', group: 'expression', hint: '胸像/面部特写，与主肖像同一张脸', required: false },
  { key: 'expr3', label: '表情 3', enLabel: 'EXP 03', group: 'expression', hint: '胸像/面部特写，与主肖像同一张脸', required: false },
  { key: 'expr4', label: '表情 4', enLabel: 'EXP 04', group: 'expression', hint: '胸像/面部特写，与主肖像同一张脸', required: false },
  { key: 'expr5', label: '表情 5', enLabel: 'EXP 05', group: 'expression', hint: '胸像/面部特写，与主肖像同一张脸', required: false },
  { key: 'expr6', label: '表情 6', enLabel: 'EXP 06', group: 'expression', hint: '胸像/面部特写，与主肖像同一张脸', required: false },
  { key: 'outfit', label: '服装展示', enLabel: 'WARDROBE', group: 'detail', hint: '服装平铺/人台单品图或服装局部图；圆盘自动裁取领口、腰部、面料细节', required: false },
  { key: 'accessories', label: '配饰展示', enLabel: 'ACCESSORIES', group: 'detail', hint: '配饰特写图；圆盘自动裁取局部细节', required: false },
  { key: 'materials', label: '材质细节', enLabel: 'MATERIALS', group: 'detail', hint: '面料/材质特写图；圆盘自动裁取三处纹理', required: false },
];

export const DEFAULT_EXPRESSION_LABELS = ['平静', '微笑', '惊讶', '愤怒', '悲伤', '坚定'] as const;

export type DossierTheme = 'light' | 'dark';

export interface DossierProfile {
  name: string;
  code: string;
  ageIdentity: string;
  temperament: string;
  bodyType: string;
  skinHair: string;
  keywords: string;
  outfitNotes: string;
  accessoryNotes: string;
  materialNotes: string;
  signature: string;
  styleTag: string;
}

export interface DossierSwatchSpec {
  /** Optional explicit media id (mediaObjectId or fileId in this project) for this detail circle. */
  media?: string;
  /** Horizontal focal point 0..1 inside the square crop (default 0.5 = center). */
  fx?: number;
  /** Vertical focal point 0..1 inside the square crop (default 0.5 = center). */
  fy?: number;
  /** Square crop side as fraction of min(width, height), 0.08..1 (default 0.32-0.36). */
  ratio?: number;
  /** Short label under the circle (max 8 chars displayed). */
  label?: string;
}

export interface CharacterDossierInput {
  title?: unknown;
  profile?: unknown;
  slots?: unknown;
  expressionLabels?: unknown;
  theme?: unknown;
  accentColor?: unknown;
  styleTag?: unknown;
  swatches?: unknown;
}

export interface NormalizedSwatch {
  media: string;
  fx: number;
  fy: number;
  ratio: number;
  label: string;
}

export interface NormalizedDossierInput {
  title: string;
  profile: DossierProfile;
  slots: Record<string, string>;
  expressionLabels: string[];
  theme: DossierTheme;
  accentColor: string | null;
  swatches: Record<'outfit' | 'accessories' | 'materials', NormalizedSwatch[]>;
}

function str(value: unknown, max: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

function joinList(value: unknown, maxItems: number, maxLen: number): string {
  if (Array.isArray(value)) {
    return value.map((v) => str(v, 120)).filter(Boolean).slice(0, maxItems).join(' · ').slice(0, maxLen);
  }
  return str(value, maxLen);
}

function numInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function normalizeDossierInput(input: CharacterDossierInput): NormalizedDossierInput {
  const p = (input.profile && typeof input.profile === 'object' && !Array.isArray(input.profile) ? input.profile : {}) as Record<string, unknown>;
  const rawSlots = (input.slots && typeof input.slots === 'object' && !Array.isArray(input.slots) ? input.slots : {}) as Record<string, unknown>;
  const slots: Record<string, string> = {};
  for (const def of CHARACTER_DOSSIER_SLOTS) {
    const v = rawSlots[def.key];
    if (typeof v === 'string' && v.trim()) slots[def.key] = v.trim().slice(0, 120);
  }
  if (!slots.hero && typeof p.portraitMediaObjectId === 'string' && p.portraitMediaObjectId.trim()) {
    slots.hero = p.portraitMediaObjectId.trim();
  }
  const rawLabels = Array.isArray(input.expressionLabels) ? input.expressionLabels : [];
  const expressionLabels = Array.from({ length: 6 }, (_, i) => str(rawLabels[i], 10) || DEFAULT_EXPRESSION_LABELS[i] || ('表情' + String(i + 1)));
  const theme: DossierTheme = input.theme === 'dark' ? 'dark' : 'light';
  const rawAccent = str(input.accentColor, 10);
  const accentColor = /^#[0-9a-fA-F]{6}$/.test(rawAccent) ? rawAccent.toUpperCase() : null;
  const codeRaw = str(p.code ?? p.codeNo ?? p.serial, 24) || '001';

  const swatchDefaults: Record<'outfit' | 'accessories' | 'materials', Array<{ fx: number; fy: number; ratio: number; label: string }>> = {
    outfit: [
      { fx: 0.5, fy: 0.22, ratio: 0.34, label: '领口结构' },
      { fx: 0.5, fy: 0.5, ratio: 0.34, label: '版型剪裁' },
      { fx: 0.5, fy: 0.8, ratio: 0.34, label: '面料下摆' },
    ],
    accessories: [
      { fx: 0.25, fy: 0.35, ratio: 0.36, label: '主配饰' },
      { fx: 0.72, fy: 0.35, ratio: 0.36, label: '随身小物' },
      { fx: 0.5, fy: 0.75, ratio: 0.36, label: '细节工艺' },
    ],
    materials: [
      { fx: 0.3, fy: 0.3, ratio: 0.32, label: '主面料' },
      { fx: 0.7, fy: 0.35, ratio: 0.32, label: '辅料质感' },
      { fx: 0.5, fy: 0.75, ratio: 0.32, label: '纹理特写' },
    ],
  };
  const rawSwatches = (input.swatches && typeof input.swatches === 'object' && !Array.isArray(input.swatches) ? input.swatches : {}) as Record<string, unknown>;
  const swatches = {} as NormalizedDossierInput['swatches'];
  for (const col of ['outfit', 'accessories', 'materials'] as const) {
    const given = Array.isArray(rawSwatches[col]) ? rawSwatches[col] : [];
    swatches[col] = [0, 1, 2].map((i) => {
      const item = (given[i] && typeof given[i] === 'object' && !Array.isArray(given[i]) ? given[i] : {}) as Record<string, unknown>;
      const d = swatchDefaults[col][i]!;
      return {
        media: str(item.media ?? item.mediaObjectId, 120),
        fx: numInRange(item.fx, 0, 1, d.fx),
        fy: numInRange(item.fy, 0, 1, d.fy),
        ratio: numInRange(item.ratio, 0.08, 1, d.ratio),
        label: str(item.label, 8) || d.label,
      };
    });
  }

  const age = str(p.age, 24);
  const identity = str(p.roleTitle ?? p.identity, 60);
  const ageIdentity = str(p.ageIdentity, 80) || [age, identity].filter(Boolean).join(' · ');

  return {
    title: str(input.title, 24) || '人物设定档案',
    theme,
    accentColor,
    expressionLabels,
    slots,
    swatches,
    profile: {
      name: str(p.name ?? p.characterName, 24) || '未命名角色',
      code: codeRaw.replace(/^NO\.?\s*/i, ''),
      ageIdentity,
      temperament: str(p.temperament ?? p.vibe, 60),
      bodyType: str(p.bodyType ?? p.silhouette, 60),
      skinHair: str(p.skinHair ?? p.skinAndHair, 60),
      keywords: joinList(p.keywords ?? p.visualKeywords, 8, 90),
      outfitNotes: joinList(p.outfitNotes ?? p.outfitList ?? p.wardrobeItems, 6, 90),
      accessoryNotes: joinList(p.accessoryNotes ?? p.accessoriesList ?? p.accessoryItems, 6, 90),
      materialNotes: joinList(p.materialNotes ?? p.materials, 6, 90),
      signature: str(p.signature ?? p.summary, 120),
      styleTag: str(input.styleTag ?? p.styleTag, 40),
    },
  };
}

/** Character-unit width estimate (CJK ~1.05em, ASCII ~0.56em) kept conservative so text never spills. */
function charUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2e80 || code > 0xffff) return 1.05;
  if (ch === ' ') return 0.34;
  if (/[A-Z0-9]/.test(ch)) return 0.64;
  return 0.54;
}

export function truncateForWidth(text: string, fontSize: number, maxWidth: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const budget = maxWidth / fontSize;
  let used = 0;
  let out = '';
  for (const ch of clean) {
    const u = charUnits(ch);
    if (used + u > budget * 0.96) return out.replace(/[·\s,，、]+$/g, '') + '…';
    out += ch;
    used += u;
  }
  return out;
}

interface Palette {
  bg: string; card: string; cardAlt: string; title: string; text: string; muted: string;
  accent: string; border: string; tint: string; onAccent: string;
}

function hexNoHash(hex: string): string {
  return '0x' + hex.replace(/^#/, '');
}

function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace(/^#/, '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function paletteFor(theme: DossierTheme, accent: string | null): Palette {
  const defaultAccent = theme === 'dark' ? '#60A5FA' : '#2B5CE6';
  const acc = accent ?? defaultAccent;
  const [r, g, b] = hexRgb(acc);
  const tintHex = theme === 'dark'
    ? '#' + [r, g, b].map((c) => Math.round(c * 0.22 + 20).toString(16).padStart(2, '0')).join('')
    : '#' + [r, g, b].map((c) => Math.round(c * 0.13 + 255 * 0.87).toString(16).padStart(2, '0')).join('');
  return {
    bg: theme === 'dark' ? '#0F1520' : '#F2F5FA',
    card: theme === 'dark' ? '#182130' : '#FFFFFF',
    cardAlt: theme === 'dark' ? '#1F2A3D' : '#EEF2F8',
    title: theme === 'dark' ? '#F1F5F9' : '#14213D',
    text: theme === 'dark' ? '#D7E0EE' : '#263449',
    muted: theme === 'dark' ? '#8FA1BC' : '#6B7A90',
    accent: acc,
    border: theme === 'dark' ? '#2B3A52' : '#DCE4F0',
    tint: tintHex,
    onAccent: '#FFFFFF',
  };
}

const FONT_CANDIDATES_REGULAR: string[] = [
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/Deng.ttf',
  'C:/Windows/Fonts/NotoSansSC-VF.ttf',
  '/usr/share/fonts/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJKsc-Regular.otf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
  '/System/Library/Fonts/PingFang.ttc',
];

const FONT_CANDIDATES_BOLD: string[] = [
  'C:/Windows/Fonts/msyhbd.ttc',
  '/usr/share/fonts/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJKsc-Bold.otf',
  'C:/Windows/Fonts/simhei.ttf',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simhei.ttf',
];

let cachedFonts: { regular: string; bold: string } | null = null;

function scanFontDir(dir: string, depth: number, hits: string[]): void {
  if (depth > 4 || hits.length > 80 || !existsSync(dir)) return;
  let entries: string[] = [];
  try { entries = readdirSync(dir).sort(); } catch { return; }
  for (const name of entries.slice(0, 200)) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) scanFontDir(full, depth + 1, hits);
      else if (/\.(ttf|ttc|otf)$/i.test(name) && /NotoSansCJK|NotoSansSC|wqy|DroidSansFallback|SourceHanSans|msyh|simhei/i.test(name)) hits.push(full.replace(/\\/g, '/'));
    } catch { /* ignore */ }
  }
}

export function resolveCjkFonts(fontPath?: string): { regular: string; bold: string } {
  if (fontPath && existsSync(fontPath)) return { regular: fontPath, bold: fontPath };
  if (cachedFonts && existsSync(cachedFonts.regular) && existsSync(cachedFonts.bold)) return cachedFonts;
  const envFont = process.env.ACME_FONT_PATH || process.env.ACME_CJK_FONT_PATH || '';
  const windir = process.env.WINDIR || process.env.SystemRoot || '';
  const extra: string[] = [];
  if (envFont) extra.push(envFont);
  if (windir) extra.push(join(windir, 'Fonts', 'msyh.ttc'), join(windir, 'Fonts', 'simhei.ttf'));
  let regular = [...extra, ...FONT_CANDIDATES_REGULAR].find((p) => p && existsSync(p)) ?? '';
  let bold = [envFont, ...FONT_CANDIDATES_BOLD].filter(Boolean).find((p) => existsSync(p)) ?? '';
  if (!regular || !bold) {
    const hits: string[] = [];
    scanFontDir('/usr/share/fonts', 0, hits);
    scanFontDir('/usr/local/share/fonts', 0, hits);
    if (!regular) regular = hits.find((h) => !/Bold|Black|Light/i.test(h)) ?? hits[0] ?? '';
    if (!bold) bold = hits.find((h) => /Bold/i.test(h)) ?? regular;
  }
  if (!regular) {
    throw new DomainError('VALIDATION_FAILED', '未找到可用于本地排版的中文字体（请设置 ACME_FONT_PATH 指向 .ttf/.ttc 中文字体；Docker 镜像已内置 Noto Sans CJK）', {
      code: 'DOSSIER_FONT_NOT_FOUND',
    });
  }
  if (!bold) bold = regular;
  cachedFonts = { regular, bold };
  return cachedFonts;
}

function runProcess(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new DomainError('VALIDATION_FAILED', '人物档案本地排版超时', { code: 'DOSSIER_RENDER_TIMEOUT' }));
    }, timeoutMs);
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(new DomainError('VALIDATION_FAILED', '无法启动本地 ffmpeg：' + err.message, { code: 'DOSSIER_FFMPEG_UNAVAILABLE' }));
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, '');
}

/**
 * Renders the dossier PNG bytes locally. `imageFiles` maps slot keys and swatch keys
 * (`sw:<col>:<0|1|2>`) to local image file paths already on disk. No model calls happen here.
 */
export async function renderCharacterDossierPng(
  input: NormalizedDossierInput,
  imageFiles: Record<string, string>,
  options: { ffmpegPath?: string; timeoutMs?: number; fontPath?: string } = {},
): Promise<Uint8Array> {
  if (!imageFiles.hero) {
    throw new DomainError('VALIDATION_FAILED', '排版人物设定档案至少需要 1 张主肖像（hero）图片', { code: 'DOSSIER_HERO_REQUIRED' });
  }
  const fonts = resolveCjkFonts(options.fontPath);
  const palette = paletteFor(input.theme, input.accentColor);
  const baseDir = [process.env.TEMP, process.env.TMP, tmpdir()].find((d) => d && existsSync(d)) || tmpdir();
  const workDir = await mkdtemp(join(baseDir, 'acme-dossier-'));

  try {
    const regularFontLocal = join(workDir, 'font_regular.ttf');
    const boldFontLocal = join(workDir, 'font_bold.ttf');
    await copyFile(fonts.regular, regularFontLocal);
    await copyFile(fonts.bold, boldFontLocal);

    const pendingTextWrites: Array<Promise<void>> = [];
    let textSeq = 0;
    const textFilter = (text: string, opts: { size: number; color: string; x: string; y: string; bold?: boolean }): string => {
      const localPath = join(workDir, 't' + String(textSeq++) + '.txt');
      pendingTextWrites.push(writeFile(localPath, text, 'utf8'));
      const fontPath = opts.bold ? boldFontLocal : regularFontLocal;
      return "drawtext=fontfile='" + escapeFilterPath(fontPath) + "':textfile='" + escapeFilterPath(localPath) + "':expansion=none:fontsize="
        + opts.size + ':fontcolor=' + hexNoHash(opts.color) + ":x='" + opts.x + "':y='" + opts.y + "'";
    };
    const box = (x: number, y: number, w: number, h: number, color: string, thickness: number | 'fill' = 'fill'): string =>
      'drawbox=x=' + x + ':y=' + y + ':w=' + w + ':h=' + h + ':color=' + hexNoHash(color) + ':t=' + thickness;
    const centerX = (x: number, w: number): string => String(x) + '+(' + String(w) + '-tw)/2';
    const centerY = (y: number, h: number, offset = 0): string => String(y + offset) + '+(' + String(h) + '-th)/2';

    const sources: string[] = [];
    const chainSteps: string[] = [];
    const imageSourcePaths = new Map<string, string>();
    let current = 'canvas';
    let nextLabel = 0;
    let imgSeq = 0;
    const chain = (filter: string): void => {
      const out = 'c' + String(nextLabel++);
      chainSteps.push('[' + current + ']' + filter + '[' + out + ']');
      current = out;
    };
    const boxChain = (x: number, y: number, w: number, h: number, color: string, thickness: number | 'fill' = 'fill'): void => {
      chain(box(x, y, w, h, color, thickness));
    };
    const textChain = (text: string, opts: { size: number; color: string; x: string; y: string; bold?: boolean }): void => {
      if (!text.trim()) return;
      chain(textFilter(text, opts));
    };
    const scheduleImage = (filePath: string, prepBody: string): string => {
      const tag = 'p' + String(imgSeq++);
      imageSourcePaths.set(tag, filePath);
      sources.push('[' + tag + ':v]' + prepBody + '[' + tag + 'out]');
      return tag + 'out';
    };
    const overlayPrepared = (outLabel: string, x: number, y: number): void => {
      const out = 'c' + String(nextLabel++);
      chainSteps.push('[' + current + '][' + outLabel + ']overlay=x=' + x + ':y=' + y + ':format=auto[' + out + ']');
      current = out;
    };

    sources.push('color=c=' + hexNoHash(palette.bg) + ':s=' + DOSSIER_WIDTH + 'x' + DOSSIER_HEIGHT + ':d=1,format=rgba[canvas]');

    // ---- 1. Header band ----
    boxChain(48, 32, 2464, 96, palette.card, 'fill');
    boxChain(48, 32, 10, 96, palette.accent, 'fill');
    boxChain(48, 126, 2464, 2, palette.border, 'fill');
    textChain(input.title, { size: 42, color: palette.title, x: '84', y: '54', bold: true });
    textChain('CHARACTER DOSSIER', { size: 21, color: palette.muted, x: '384', y: '66' });
    textChain(input.profile.name, { size: 38, color: palette.accent, x: '688', y: '58', bold: true });
    textChain('NO. ' + input.profile.code, { size: 22, color: palette.muted, x: '1044', y: '69' });
    if (input.profile.styleTag) {
      textChain(truncateForWidth(input.profile.styleTag, 21, 660), { size: 21, color: palette.text, x: '2312-tw', y: '67' });
    }
    boxChain(2336, 54, 152, 52, palette.accent, 'fill');
    textChain('设定档案', { size: 22, color: palette.onAccent, x: centerX(2336, 152), y: centerY(54, 52), bold: true });

    // ---- 2. Left hero portrait card ----
    boxChain(48, 144, 660, 780, palette.card, 'fill');
    overlayPrepared(scheduleImage(imageFiles.hero!, 'scale=636:700:force_original_aspect_ratio=increase:flags=lanczos,crop=636:700,setsar=1,format=rgba'), 60, 156);
    boxChain(48, 144, 660, 780, palette.border, 2);
    boxChain(60, 864, 636, 48, palette.tint, 'fill');
    boxChain(60, 864, 5, 48, palette.accent, 'fill');
    textChain('主视觉 · HERO PORTRAIT', { size: 20, color: palette.title, x: '78', y: '878', bold: true });
    textChain(truncateForWidth(input.profile.name, 19, 200), { size: 19, color: palette.accent, x: '672-tw', y: '879', bold: true });

    // ---- 3. Left profile field card ----
    boxChain(48, 940, 660, 452, palette.card, 'fill');
    textChain('人物档案', { size: 26, color: palette.title, x: '72', y: '958', bold: true });
    textChain('PROFILE', { size: 18, color: palette.muted, x: '684-tw', y: '966' });
    boxChain(72, 1004, 612, 2, palette.border, 'fill');
    const fieldRows: Array<[string, string]> = [
      ['身份年龄', input.profile.ageIdentity],
      ['气质特征', input.profile.temperament],
      ['身形比例', input.profile.bodyType],
      ['肤色发色', input.profile.skinHair],
      ['视觉关键词', input.profile.keywords],
      ['核心服装', input.profile.outfitNotes],
    ];
    fieldRows.forEach(([label, value], i) => {
      const rowY = 1020 + i * 50;
      boxChain(72, rowY, 118, 34, palette.tint, 'fill');
      textChain(label, { size: 17, color: palette.accent, x: centerX(72, 118), y: centerY(rowY, 34), bold: true });
      textChain(value ? truncateForWidth(value, 20, 476) : '—', {
        size: 20, color: value ? palette.text : palette.muted, x: '208', y: String(rowY + 5),
      });
    });
    boxChain(64, 1324, 628, 54, palette.tint, 'fill');
    boxChain(64, 1324, 5, 54, palette.accent, 'fill');
    textChain(input.profile.signature ? truncateForWidth(input.profile.signature, 19, 596) : '用一句话记录角色最具辨识度的记忆点', {
      size: 19, color: input.profile.signature ? palette.text : palette.muted, x: '84', y: centerY(1324, 54),
    });
    boxChain(48, 940, 660, 452, palette.border, 2);

    // ---- 4. Turnaround ----
    boxChain(728, 144, 1784, 536, palette.card, 'fill');
    textChain('三视图设定', { size: 26, color: palette.title, x: '748', y: '160', bold: true });
    textChain('TURNAROUND · 同比例 · 纯色干净底 · 无文字', { size: 18, color: palette.muted, x: '2492-tw', y: '168' });
    const views: Array<{ slot: string; label: string; fallback?: string }> = [
      { slot: 'viewFront', label: '正面 · FRONT', fallback: 'hero' },
      { slot: 'viewSide', label: '侧面 · SIDE' },
      { slot: 'viewBack', label: '背面 · BACK' },
    ];
    const viewWidths = [565, 565, 566];
    views.forEach((v, i) => {
      const gw = viewWidths[i]!;
      const gx = 748 + i * (565 + 24);
      const gy = 212, gh = 412;
      const src = imageFiles[v.slot] || (v.fallback ? imageFiles[v.fallback] : undefined);
      if (src) {
        overlayPrepared(scheduleImage(src, 'scale=' + gw + ':' + gh + ':force_original_aspect_ratio=increase:flags=lanczos,crop=' + gw + ':' + gh + ',setsar=1,format=rgba'), gx, gy);
      } else {
        boxChain(gx, gy, gw, gh, palette.cardAlt, 'fill');
        textChain(v.label, { size: 24, color: palette.muted, x: centerX(gx, gw), y: centerY(gy, gh, -22), bold: true });
        textChain('单独生成后填入可补全三视图', { size: 17, color: palette.muted, x: centerX(gx, gw), y: centerY(gy, gh) + 14 });
      }
      boxChain(gx, gy, gw, gh, palette.border, 2);
      boxChain(gx, 628, gw, 36, palette.tint, 'fill');
      textChain(v.label, { size: 21, color: palette.title, x: centerX(gx, gw), y: centerY(628, 36), bold: true });
    });
    boxChain(728, 144, 1784, 536, palette.border, 2);

    // ---- 5. Six expressions ----
    boxChain(728, 700, 1784, 392, palette.card, 'fill');
    textChain('表情设定', { size: 26, color: palette.title, x: '748', y: '714', bold: true });
    textChain('EXPRESSIONS · 继承主肖像骨相，仅改变五官表情', { size: 18, color: palette.muted, x: '2492-tw', y: '722' });
    for (let i = 0; i < 6; i += 1) {
      const gx = 748 + i * (274 + 20);
      const label = input.expressionLabels[i] || DEFAULT_EXPRESSION_LABELS[i] || '';
      const src = imageFiles['expr' + String(i + 1)];
      if (src) {
        overlayPrepared(scheduleImage(src, 'scale=244:244:force_original_aspect_ratio=increase:flags=lanczos,crop=244:244,setsar=1,format=rgba'), gx + 15, 762);
      } else {
        boxChain(gx + 15, 762, 244, 244, palette.cardAlt, 'fill');
        textChain('表情 ' + String(i + 1), { size: 24, color: palette.muted, x: centerX(gx + 15, 244), y: centerY(762, 244, -18), bold: true });
        textChain('待补充', { size: 17, color: palette.muted, x: centerX(gx + 15, 244), y: centerY(762, 244) + 16 });
      }
      boxChain(gx + 15, 762, 244, 244, palette.border, 2);
      textChain(truncateForWidth(label, 21, 264), { size: 21, color: palette.title, x: centerX(gx, 274), y: '1020', bold: true });
    }
    boxChain(728, 700, 1784, 392, palette.border, 2);

    // ---- 6. Bottom three columns with circular detail swatches ----
    const cols: Array<{ key: 'outfit' | 'accessories' | 'materials'; title: string; en: string; x: number; w: number; notes: string }> = [
      { key: 'outfit', title: '服装展示', en: 'WARDROBE', x: 728, w: 581, notes: input.profile.outfitNotes },
      { key: 'accessories', title: '配饰展示', en: 'ACCESSORIES', x: 1329, w: 581, notes: input.profile.accessoryNotes },
      { key: 'materials', title: '材质细节', en: 'MATERIALS', x: 1930, w: 582, notes: input.profile.materialNotes },
    ];
    for (const col of cols) {
      boxChain(col.x, 1112, col.w, 280, palette.card, 'fill');
      textChain(col.title, { size: 24, color: palette.title, x: String(col.x + 20), y: '1124', bold: true });
      textChain(col.en, { size: 15, color: palette.muted, x: String(col.x + col.w - 20) + '-tw', y: '1133' });
      const cxCenter = col.x + col.w / 2;
      input.swatches[col.key].forEach((sp, i) => {
        const cx = Math.round(cxCenter - 170 + i * 170);
        const cy = 1228;
        const ringD = 128;
        const discD = 118;
        const ringOut = 'r' + col.key + String(i);
        sources.push('color=c=' + hexNoHash(palette.accent) + ':s=' + ringD + 'x' + ringD + ':d=1,format=rgba,geq=r=\'r(X,Y)\':g=\'g(X,Y)\':b=\'b(X,Y)\':a=\'if(lte(hypot(X-W/2,Y-H/2),' + String(ringD / 2) + '),255,0)\'[' + ringOut + ']');
        overlayPrepared(ringOut, cx - Math.round(ringD / 2), cy - Math.round(ringD / 2));

        const key = 'sw:' + col.key + ':' + String(i);
        const srcPath = imageFiles[key] || imageFiles[col.key] || imageFiles.hero!;
        const discLabel = scheduleImage(
          srcPath,
          "crop=w='min(iw,ih)*" + sp.ratio.toFixed(4) + "':h='min(iw,ih)*" + sp.ratio.toFixed(4) + "':x='(iw-ow)*" + sp.fx.toFixed(4) + "':y='(ih-oh)*" + sp.fy.toFixed(4) + "',scale=" + discD + ':' + discD + ":flags=lanczos,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(X-W/2,Y-H/2)," + String(discD / 2) + "),255,0)'",
        );
        overlayPrepared(discLabel, cx - Math.round(discD / 2), cy - Math.round(discD / 2));
        textChain(truncateForWidth(sp.label, 16, 152), { size: 16, color: palette.muted, x: centerX(cx - 76, 152), y: '1298' });
      });
      textChain(col.notes ? truncateForWidth(col.notes, 17, col.w - 40) : '可在表单补充' + col.title + '说明', {
        size: 17, color: col.notes ? palette.text : palette.muted, x: String(col.x + 20), y: '1334',
      });
      boxChain(col.x, 1112, col.w, 280, palette.border, 2);
    }

    const outLabel = 'finalout';
    chainSteps.push('[' + current + ']format=rgb24[' + outLabel + ']');

    // Map unique image file paths to sequential ffmpeg input indices.
    const inputPaths: string[] = [];
    const inputIndexByPath = new Map<string, number>();
    const indexOfImage = (p: string): number => {
      const existing = inputIndexByPath.get(p);
      if (existing !== undefined) return existing;
      const idx = inputPaths.length;
      inputPaths.push(p);
      inputIndexByPath.set(p, idx);
      return idx;
    };
    const preparedSources = sources.map((s) => {
      const m = s.match(/^\[(p\d+):v\](.*)$/);
      if (m && imageSourcePaths.has(m[1]!)) {
        const idx = indexOfImage(imageSourcePaths.get(m[1]!)!);
        return '[' + String(idx) + ':v]' + m[2];
      }
      return s;
    });

    const scriptPath = join(workDir, 'graph.txt');
    pendingTextWrites.push(writeFile(scriptPath, [...preparedSources, ...chainSteps].join(';\n'), 'utf8'));
    await Promise.all(pendingTextWrites);

    const outPng = join(workDir, 'dossier.png');
    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
    for (const p of inputPaths) args.push('-i', p);
    args.push('-filter_complex', readFileSync(scriptPath, 'utf8'), '-map', '[' + outLabel + ']', '-frames:v', '1', '-update', '1', outPng);

    const res = await runProcess(options.ffmpegPath || 'ffmpeg', args, options.timeoutMs ?? 120_000);
    if (res.code !== 0) {
      throw new DomainError('VALIDATION_FAILED', '人物设定档案本地排版失败：' + (res.stderr.trim().split('\n').slice(-3).join(' ') || 'ffmpeg 返回非零状态'), {
        code: 'DOSSIER_RENDER_FAILED',
      });
    }
    const { readFile } = await import('node:fs/promises');
    const bytes = await readFile(outPng);
    return new Uint8Array(bytes);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------- Domain orchestration (project files, media objects, asset revision) ----------------

import { randomUUID, createHash } from 'node:crypto';
import { writeFile as writeFsFile, mkdtemp as mkdtempFs } from 'node:fs/promises';
import type { Database } from '../db/database.js';
import type { MediaStore } from '../media/store.js';
import type { Actor } from './identity.js';
import { appendProjectEvent, getProjectFileContent, getProjectFileStorage, requireProjectPermission } from './projects.js';
import { createAsset, createAssetRevision, getAsset, updateAsset } from './content.js';
import { resolveFfmpegTools } from './video-edit.js';

export interface DossierComposeResult {
  kind: 'image';
  status: 'succeeded';
  fileId: string;
  mediaObjectId: string;
  fileIds: string[];
  width: number;
  height: number;
  byteSize: number;
  theme: DossierTheme;
  characterName: string;
  usedSlots: Record<string, string>;
  referenceMediaObjectIds: string[];
  assetId?: string;
  assetRevisionId?: string;
  revisionNo?: number;
  message: string;
}

/** Reads project-owned image bytes from storage_key (mediaStore) or inline content. */
export async function readProjectImageBytes(
  db: Database,
  mediaStore: MediaStore | undefined,
  projectId: string,
  refId: string,
): Promise<{ bytes: Uint8Array; contentType: string; mediaObjectId: string | null; fileId: string }> {
  let fileId = refId;
  const moRows = await db.query<{ file_id: string; id: string; kind: string }>(
    'SELECT id, file_id, kind FROM media_object WHERE id = ? AND project_id = ?',
    [refId, projectId],
  );
  let mediaObjectId: string | null = null;
  if (moRows.rows[0]) {
    if (moRows.rows[0].kind !== 'image') {
      throw new DomainError('VALIDATION_FAILED', '选中的媒体不是图片，人物设定档案只能使用图片槽位', { code: 'DOSSIER_IMAGE_REQUIRED', refId });
    }
    mediaObjectId = moRows.rows[0].id;
    fileId = moRows.rows[0].file_id;
  } else {
    const byFile = await db.query<{ file_id: string; id: string }>(
      "SELECT mo.file_id AS file_id, mo.id AS id FROM media_object mo WHERE mo.file_id = ? AND mo.project_id = ? AND mo.kind = 'image' LIMIT 1",
      [refId, projectId],
    );
    if (byFile.rows[0]) {
      mediaObjectId = byFile.rows[0].id;
      fileId = byFile.rows[0].file_id;
    }
  }
  const stored = await getProjectFileStorage(db, projectId, fileId);
  const contentType = stored.file.contentType || 'image/png';
  if (!contentType.startsWith('image/')) {
    throw new DomainError('VALIDATION_FAILED', '文件不是图片格式，无法放入人物设定档案槽位', { code: 'DOSSIER_IMAGE_REQUIRED', fileId, contentType });
  }
  if (stored.storageKey && mediaStore) {
    const bytes = await mediaStore.get(stored.storageKey);
    if (!bytes) throw new DomainError('NOT_FOUND', '图片文件在对象存储中不存在', { fileId });
    return { bytes, contentType, mediaObjectId, fileId };
  }
  const withContent = await getProjectFileContent(db, projectId, fileId);
  return { bytes: withContent.content, contentType: withContent.contentType, mediaObjectId, fileId };
}

/**
 * Composes a dossier PNG from project slot images and stores it as an immutable image file +
 * media object in the project. Optionally binds the profile AND curated independent reference
 * sub-images into ONE new asset revision (or creates a new character asset when assetId is absent
 * and createAsset is true), never dropping dossier fields on a follow-up media-only revision.
 */
export async function composeCharacterDossier(
  db: Database,
  actor: Actor,
  projectId: string,
  input: CharacterDossierInput & {
    assetId?: unknown;
    createAsset?: unknown;
    bindToAsset?: unknown;
    label?: unknown;
    extraReferenceMediaIds?: unknown;
  },
  opts: { mediaStore?: MediaStore; ffmpegPath?: string; fontPath?: string } = {},
): Promise<DossierComposeResult> {
  await requireProjectPermission(db, actor, projectId, 'content_write');
  if (!opts.mediaStore) {
    throw new DomainError('VALIDATION_FAILED', '服务端未配置媒体存储，无法保存人物设定档案', { code: 'MEDIA_STORE_REQUIRED' });
  }
  const normalized = normalizeDossierInput(input);
  if (!normalized.slots.hero) {
    throw new DomainError('VALIDATION_FAILED', '请至少指定主肖像 slots.hero（mediaObjectId 或 fileId）后再排版', { code: 'DOSSIER_HERO_REQUIRED' });
  }

  const resolvedTools = resolveFfmpegTools({ ...(opts.ffmpegPath ? { ffmpegPath: opts.ffmpegPath } : {}) });
  const baseDir = [process.env.TEMP, process.env.TMP, tmpdir()].find((d) => d && existsSync(d)) || tmpdir();
  const dlDir = await mkdtempFs(join(baseDir, 'acme-dossier-media-'));
  const slotMoIds: string[] = [];

  try {
    const imageFiles: Record<string, string> = {};
    const extFor = (ct: string): string => ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : ct.includes('webp') ? '.webp' : '.png';
    const loadToDisk = async (refId: string, targetKey: string): Promise<void> => {
      const found = await readProjectImageBytes(db, opts.mediaStore, projectId, refId);
      const p = join(dlDir, targetKey.replace(/[^a-zA-Z0-9:_-]/g, '_') + extFor(found.contentType));
      await writeFsFile(p, found.bytes);
      imageFiles[targetKey] = p;
      if (targetKey.indexOf('sw:') !== 0 && !slotMoIds.includes(refId) && found.mediaObjectId) slotMoIds.push(found.mediaObjectId);
    };

    for (const def of CHARACTER_DOSSIER_SLOTS) {
      const ref = normalized.slots[def.key];
      if (ref) await loadToDisk(ref, def.key);
    }
    for (const col of ['outfit', 'accessories', 'materials'] as const) {
      const list = normalized.swatches[col];
      for (let i = 0; i < list.length; i += 1) {
        const sp = list[i]!;
        if (sp.media) {
          await loadToDisk(sp.media, 'sw:' + col + ':' + String(i));
          if (!slotMoIds.includes(sp.media)) {
            const mo = await readProjectImageBytes(db, opts.mediaStore, projectId, sp.media);
            if (mo.mediaObjectId) slotMoIds.push(mo.mediaObjectId);
          }
        }
      }
    }

    const bytes = await renderCharacterDossierPng(normalized, imageFiles, {
      ffmpegPath: resolvedTools.ffmpegPath,
      ...(opts.fontPath ? { fontPath: opts.fontPath } : {}),
    });

    // Persist immutably into mediaStore under character-dossiers/ prefix + project_file + media_object.
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const storageKey = 'character-dossiers/' + projectId + '/' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8) + '.png';
    await opts.mediaStore.put(storageKey, bytes);
    const fileId = randomUUID();
    const nowIso = new Date().toISOString();
    const safeName = normalized.profile.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '角色';
    const fileName = ('人物设定档案-' + safeName + '-' + normalized.profile.code + '.png').slice(0, 180);
    await db.query(
      'INSERT INTO project_file (id, project_id, name, media_kind, content_type, storage_key, byte_size, checksum, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [fileId, projectId, fileName, 'original', 'image/png', storageKey, bytes.byteLength, checksum, actor.userId, nowIso],
    );
    const mediaObjectId = randomUUID();
    await db.query(
      'INSERT INTO media_object (id, project_id, file_id, media_kind, kind, content_type, byte_size, checksum, width, height, duration_ms, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [mediaObjectId, projectId, fileId, 'original', 'image', 'image/png', bytes.byteLength, checksum, DOSSIER_WIDTH, DOSSIER_HEIGHT, null, actor.userId, nowIso],
    );

    const dossierRecord = {
      profile: normalized.profile,
      expressionLabels: normalized.expressionLabels,
      slotMedia: { ...normalized.slots },
      swatches: normalized.swatches,
      dossierMediaObjectId: mediaObjectId,
      dossierFileId: fileId,
      theme: normalized.theme,
      updatedAt: nowIso,
    };

    const extraRefs = Array.isArray(input.extraReferenceMediaIds)
      ? input.extraReferenceMediaIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    // Curated independent sub-images (not the text-grid poster itself as the sole reference).
    const preferredSlotOrder = ['hero', 'viewFront', 'viewSide', 'viewBack', 'outfit', 'accessories', 'expr1', 'expr2'];
    const refIds: string[] = [];
    const moIdForSlot = async (ref: string): Promise<string | null> => {
      const mo = await readProjectImageBytes(db, opts.mediaStore, projectId, ref);
      return mo.mediaObjectId;
    };
    for (const key of preferredSlotOrder) {
      const slotRef = normalized.slots[key];
      if (!slotRef) continue;
      const mid = await moIdForSlot(slotRef);
      if (mid && !refIds.includes(mid)) refIds.push(mid);
      if (refIds.length >= 7) break;
    }
    for (const mid of extraRefs) {
      if (!refIds.includes(mid) && refIds.length < 8) refIds.push(mid);
    }

    let assetId: string | undefined;
    let assetRevisionId: string | undefined;
    let revisionNo: number | undefined;
    const wantBind = input.bindToAsset !== false && (typeof input.assetId === 'string' && input.assetId.trim().length > 0 || input.createAsset === true);
    if (wantBind) {
      const summaryDesc = [
        normalized.profile.ageIdentity, normalized.profile.temperament, normalized.profile.bodyType,
        normalized.profile.skinHair, normalized.profile.keywords, normalized.profile.signature,
      ].filter(Boolean).join('；').slice(0, 4800);
      if (typeof input.assetId === 'string' && input.assetId.trim()) {
        assetId = input.assetId.trim();
        const asset = await getAsset(db, projectId, assetId);
        const revs = asset.revisions ?? [];
        const prevAttrs = revs.length > 0 ? (revs[revs.length - 1]!.attributes ?? {}) : {};
        const mergedAttrs = { ...prevAttrs, dossier: dossierRecord };
        const labelRaw = str(input.label, 100) || ('人物设定档案 · ' + normalized.profile.code);
        const descText = summaryDesc || asset.description || '';
        const rev = await createAssetRevision(db, actor, {
          projectId, assetId, label: labelRaw,
          ...(descText ? { description: descText } : {}),
          attributes: mergedAttrs,
          media: refIds.map((mid, idx) => ({ mediaObjectId: mid, role: 'reference' as const, sortOrder: idx })),
        });
        assetRevisionId = rev.id;
        revisionNo = rev.revisionNo;
        if (asset.description !== summaryDesc && summaryDesc.length > 0) {
          await updateAsset(db, actor, { projectId, assetId, description: summaryDesc }).catch(() => undefined);
        }
      } else {
        const created = await createAsset(db, actor, {
          projectId, kind: 'character', name: normalized.profile.name,
          ...(summaryDesc ? { description: summaryDesc } : {}),
          revision: {
            label: str(input.label, 100) || '人物设定档案 v1',
            ...(summaryDesc ? { description: summaryDesc } : {}),
            attributes: { dossier: dossierRecord },
            media: refIds.map((mid, idx) => ({ mediaObjectId: mid, role: 'reference' as const, sortOrder: idx })),
          },
        });
        assetId = created.id;
        const cRevs = created.revisions ?? [];
        const latest = cRevs[cRevs.length - 1];
        assetRevisionId = latest?.id;
        revisionNo = latest?.revisionNo;
      }
    }

    await appendProjectEvent(db, {
      projectId, type: 'character_dossier.composed', actorUserId: actor.userId,
      payload: { fileId, mediaObjectId, width: DOSSIER_WIDTH, height: DOSSIER_HEIGHT, theme: normalized.theme, characterName: normalized.profile.name, ...(assetId ? { assetId } : {}), ...(assetRevisionId ? { assetRevisionId } : {}), localOnly: true },
    });

    return {
      kind: 'image',
      status: 'succeeded',
      fileId,
      mediaObjectId,
      fileIds: [fileId],
      width: DOSSIER_WIDTH,
      height: DOSSIER_HEIGHT,
      byteSize: bytes.byteLength,
      theme: normalized.theme,
      characterName: normalized.profile.name,
      usedSlots: { ...normalized.slots },
      referenceMediaObjectIds: refIds,
      ...(assetId ? { assetId } : {}),
      ...(assetRevisionId ? { assetRevisionId } : {}),
      ...(revisionNo !== undefined ? { revisionNo } : {}),
      message: '已在本地排版生成 2560×1440《' + inputTitleLabel(normalized.title) + '》（纯本地合成，零模型额度）'
        + (assetId ? '，并将档案字段与 ' + String(refIds.length) + ' 张独立参考子图写入同一角色资产版本。' : '，已存入项目媒体库。'),
    };
  } finally {
    await rm(dlDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function inputTitleLabel(title: string): string {
  return title || '人物设定档案';
}
