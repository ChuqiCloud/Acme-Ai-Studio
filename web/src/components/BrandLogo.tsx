import { useId, type JSX } from 'react';
import { AppLogo } from './AppLogo';
import volcengineColorSvg from '@lobehub/icons-static-svg/icons/volcengine-color.svg?raw';
import doubaoColorSvg from '@lobehub/icons-static-svg/icons/doubao-color.svg?raw';
import deepseekColorSvg from '@lobehub/icons-static-svg/icons/deepseek-color.svg?raw';
import openaiSvg from '@lobehub/icons-static-svg/icons/openai.svg?raw';
import qwenColorSvg from '@lobehub/icons-static-svg/icons/qwen-color.svg?raw';
import zhipuColorSvg from '@lobehub/icons-static-svg/icons/zhipu-color.svg?raw';
import minimaxColorSvg from '@lobehub/icons-static-svg/icons/minimax-color.svg?raw';
import kimiColorSvg from '@lobehub/icons-static-svg/icons/kimi-color.svg?raw';
import siliconcloudColorSvg from '@lobehub/icons-static-svg/icons/siliconcloud-color.svg?raw';
import xaiSvg from '@lobehub/icons-static-svg/icons/xai.svg?raw';
import claudeColorSvg from '@lobehub/icons-static-svg/icons/claude-color.svg?raw';
import geminiColorSvg from '@lobehub/icons-static-svg/icons/gemini-color.svg?raw';
import kolorsColorSvg from '@lobehub/icons-static-svg/icons/kolors-color.svg?raw';
import fluxSvg from '@lobehub/icons-static-svg/icons/flux.svg?raw';

export type BrandKey =
  | 'ark' | 'doubao' | 'deepseek' | 'openai' | 'qwen' | 'zhipu' | 'minimax'
  | 'kimi' | 'siliconflow' | 'xai' | 'anthropic' | 'gemini' | 'kolors' | 'flux' | 'acme' | 'generic';

export interface BrandMeta {
  key: BrandKey;
  label: string;
  short: string;
  bg: string;
  fg: string;
}

export const BRAND_META: Record<BrandKey, BrandMeta> = {
  ark: { key: 'ark', label: '火山方舟', short: '方舟', bg: '#ffffff', fg: '#ff5b3a' },
  doubao: { key: 'doubao', label: '豆包', short: '豆包', bg: '#ffffff', fg: '#3b7cff' },
  deepseek: { key: 'deepseek', label: 'DeepSeek', short: 'DS', bg: '#ffffff', fg: '#4d6bfe' },
  openai: { key: 'openai', label: 'OpenAI', short: 'AI', bg: '#ffffff', fg: '#111827' },
  qwen: { key: 'qwen', label: '通义千问', short: 'Qwen', bg: '#ffffff', fg: '#615ced' },
  zhipu: { key: 'zhipu', label: '智谱 AI', short: 'GLM', bg: '#ffffff', fg: '#3859ff' },
  minimax: { key: 'minimax', label: 'MiniMax', short: 'MM', bg: '#ffffff', fg: '#ff3b6b' },
  kimi: { key: 'kimi', label: 'Kimi', short: 'K', bg: '#ffffff', fg: '#111827' },
  siliconflow: { key: 'siliconflow', label: '硅基流动', short: 'SF', bg: '#ffffff', fg: '#6c5ce7' },
  xai: { key: 'xai', label: 'xAI / Grok', short: 'X', bg: '#ffffff', fg: '#111827' },
  anthropic: { key: 'anthropic', label: 'Anthropic', short: 'Claude', bg: '#ffffff', fg: '#d97757' },
  gemini: { key: 'gemini', label: 'Google Gemini', short: 'G', bg: '#ffffff', fg: '#4285f4' },
  kolors: { key: 'kolors', label: '可图 Kolors', short: 'K', bg: '#ffffff', fg: '#ff6b35' },
  flux: { key: 'flux', label: 'FLUX', short: 'FX', bg: '#ffffff', fg: '#111827' },
  acme: { key: 'acme', label: 'Acme AI Studio', short: 'Ac', bg: 'linear-gradient(135deg, #2b5ce6, #6a8bff)', fg: '#ffffff' },
  generic: { key: 'generic', label: '自定义渠道', short: 'AI', bg: '#eef1f6', fg: '#5b6474' },
};

/** Official SVG strings from @lobehub/icons-static-svg (MIT, https://github.com/lobehub/lobe-icons). */
const RAW_ICON_SVG: Partial<Record<BrandKey, string>> = {
  ark: volcengineColorSvg,
  doubao: doubaoColorSvg,
  deepseek: deepseekColorSvg,
  openai: openaiSvg,
  qwen: qwenColorSvg,
  zhipu: zhipuColorSvg,
  minimax: minimaxColorSvg,
  kimi: kimiColorSvg,
  siliconflow: siliconcloudColorSvg,
  xai: xaiSvg,
  anthropic: claudeColorSvg,
  gemini: geminiColorSvg,
  kolors: kolorsColorSvg,
  flux: fluxSvg,
};

const MONO_BRANDS: ReadonlySet<BrandKey> = new Set(['openai', 'xai', 'flux']);

/** Scope internal SVG ids and references so repeated icons on one page never collide. */
function scopeSvgIds(svgMarkup: string, uid: string): string {
  const idMap = new Map<string, string>();
  let out = svgMarkup.replace(/\sid="([^"]+)"/g, (_m, id: string) => {
    const scoped = uid + '_' + id.replace(/[^a-zA-Z0-9_-]/g, '');
    idMap.set(id, scoped);
    return ' id="' + scoped + '"';
  });
  for (const [oldId, newId] of idMap.entries()) {
    const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp('url\\(#' + escaped + '\\)', 'g'), 'url(#' + newId + ')');
    out = out.replace(new RegExp('href="#' + escaped + '"', 'g'), 'href="#' + newId + '"');
  }
  return out;
}

function innerSvgContent(brand: BrandKey, uid: string): { markup: string; viewBox: string; mono: boolean } | null {
  const raw = RAW_ICON_SVG[brand];
  if (!raw) return null;
  const viewBoxMatch = raw.match(/viewBox="([^"]+)"/);
  const innerMatch = raw.match(/<svg[^>]*>([\s\S]*)<\/svg>/);
  if (!viewBoxMatch || !innerMatch) return null;
  return { markup: scopeSvgIds(innerMatch[1]!, uid), viewBox: viewBoxMatch[1]!, mono: MONO_BRANDS.has(brand) };
}

export function brandFromModelId(modelId: string | null | undefined): BrandKey {
  const m = (modelId ?? '').toLowerCase();
  if (!m) return 'generic';
  if (m.includes('seedance') || m.includes('seedream') || m.startsWith('ep-')) return 'doubao';
  if (m.includes('doubao')) return 'doubao';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('qwen') || m.includes('wanx') || m.includes('wan2')) return 'qwen';
  if (m.includes('glm') || m.includes('cogview') || m.includes('cogvideox') || m.includes('zhipu')) return 'zhipu';
  if (m.includes('minimax') || m.includes('hailuo') || m.startsWith('abab')) return 'minimax';
  if (m.includes('moonshot') || m.includes('kimi')) return 'kimi';
  if (m.includes('kolors')) return 'kolors';
  if (m.includes('flux')) return 'flux';
  if (m.includes('grok') || m.includes('xai')) return 'xai';
  if (m.includes('claude')) return 'anthropic';
  if (m.includes('gemini') || m.includes('imagen') || m.includes('veo')) return 'gemini';
  if (m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || m.includes('dall-e') || m.includes('sora') || m.includes('openai')) return 'openai';
  if (m.includes('mock')) return 'acme';
  return 'generic';
}

export function brandFromChannel(name: string | null | undefined, baseUrl?: string | null, protocol?: string | null): BrandKey {
  const s = ((name ?? '') + ' ' + (baseUrl ?? '')).toLowerCase();
  if (/mock/.test(s)) return 'acme';
  if (s.includes('volces.com') || s.includes('火山') || s.includes('方舟')) return 'ark';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('dashscope') || s.includes('aliyun') || s.includes('百炼') || s.includes('阿里')) return 'qwen';
  if (s.includes('bigmodel') || s.includes('智谱') || s.includes('zhipu')) return 'zhipu';
  if (s.includes('siliconflow') || s.includes('硅基')) return 'siliconflow';
  if (s.includes('minimax') || s.includes('海螺')) return 'minimax';
  if (s.includes('moonshot') || s.includes('kimi') || s.includes('月之暗面')) return 'kimi';
  if (s.includes('x.ai') || s.includes('xai') || s.includes('grok')) return 'xai';
  if (s.includes('anthropic')) return 'anthropic';
  if (s.includes('google') || s.includes('gemini')) return 'gemini';
  if (s.includes('openai')) return 'openai';
  if (protocol === 'mock_vendor') return 'acme';
  return 'generic';
}

export function BrandLogo({
  brand, size = 32, rounded = 10, className, title, plain = false,
}: { brand: BrandKey; size?: number; rounded?: number; className?: string; title?: string; plain?: boolean }): JSX.Element {
  const meta = BRAND_META[brand];
  const rawId = useId().replace(/:/g, '');
  const icon = innerSvgContent(brand, brand + rawId);
  const iconSize = Math.round(size * (icon ? 0.66 : 0.62));

  if (brand === 'acme') {
    if (plain) {
      return (
        <span className="brand-logo-plain brand-logo-acme" style={{ width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }} title={title ?? meta.label} aria-label={meta.label}>
          <AppLogo size={iconSize} radius={Math.max(4, Math.round(iconSize * 0.24))} />
        </span>
      );
    }
    return (
      <span className={'brand-logo brand-logo-acme' + (className ? ' ' + className : '')} style={{ width: size, height: size, borderRadius: rounded, overflow: 'hidden', flexShrink: 0, display: 'inline-flex' }} title={title ?? meta.label} aria-label={meta.label}>
        <AppLogo size={size} radius={rounded} />
      </span>
    );
  }
  const glyph = icon ? (
    <svg
      width={iconSize}
      height={iconSize}
      viewBox={icon.viewBox}
      fill={icon.mono ? meta.fg : 'currentColor'}
      style={{ display: 'block', flexShrink: 0 }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: icon.markup }}
    />
  ) : (
    <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 2.8l8 4.6v9.2l-8 4.6-8-4.6V7.4l8-4.6z" fill="currentColor" opacity="0.24" />
      <path d="M13 5.5L7.5 13H12l-1 5.5L16.5 11H12l1-5.5z" fill="currentColor" />
    </svg>
  );

  if (plain) {
    return (
      <span
        className={'brand-logo-plain brand-logo-' + brand + (className ? ' ' + className : '')}
        style={{ width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        title={title ?? meta.label}
        aria-label={meta.label}
      >
        {glyph}
      </span>
    );
  }

  const style = {
    width: size,
    height: size,
    borderRadius: rounded,
    background: icon ? meta.bg : meta.bg,
    color: meta.fg,
    border: icon ? '1px solid rgba(15, 23, 42, 0.08)' : 'none',
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
  } as const;

  return (
    <span className={'brand-logo brand-logo-' + brand + (className ? ' ' + className : '')} style={style} title={title ?? meta.label} aria-label={meta.label}>
      {glyph}
    </span>
  );
}

export function BrandTag({ brand, text, size = 24 }: { brand: BrandKey; text?: string; size?: number }): JSX.Element {
  const meta = BRAND_META[brand];
  return (
    <span className="brand-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
      <BrandLogo brand={brand} size={size} rounded={Math.max(6, Math.round(size * 0.28))} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text ?? meta.label}</span>
    </span>
  );
}
