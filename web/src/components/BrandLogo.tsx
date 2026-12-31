import type { JSX } from 'react';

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
  ark: { key: 'ark', label: '火山方舟', short: '方舟', bg: 'linear-gradient(135deg, #ff5b3a, #ff8a3d)', fg: '#ffffff' },
  doubao: { key: 'doubao', label: '豆包', short: '豆包', bg: 'linear-gradient(135deg, #3b7cff, #7b5cff)', fg: '#ffffff' },
  deepseek: { key: 'deepseek', label: 'DeepSeek', short: 'DS', bg: 'linear-gradient(135deg, #2b6cf6, #5b8cff)', fg: '#ffffff' },
  openai: { key: 'openai', label: 'OpenAI', short: 'AI', bg: 'linear-gradient(135deg, #10a37f, #1fc8a0)', fg: '#ffffff' },
  qwen: { key: 'qwen', label: '通义千问', short: 'Qwen', bg: 'linear-gradient(135deg, #615ced, #9a5cf5)', fg: '#ffffff' },
  zhipu: { key: 'zhipu', label: '智谱 AI', short: 'GLM', bg: 'linear-gradient(135deg, #3b5bfd, #7c3aed)', fg: '#ffffff' },
  minimax: { key: 'minimax', label: 'MiniMax', short: 'MM', bg: 'linear-gradient(135deg, #ff3b6b, #ff7a45)', fg: '#ffffff' },
  kimi: { key: 'kimi', label: 'Kimi', short: 'K', bg: 'linear-gradient(135deg, #1f2430, #3e4b6b)', fg: '#ffffff' },
  siliconflow: { key: 'siliconflow', label: '硅基流动', short: 'SF', bg: 'linear-gradient(135deg, #5b4dff, #00b4d8)', fg: '#ffffff' },
  xai: { key: 'xai', label: 'xAI / Grok', short: 'X', bg: 'linear-gradient(135deg, #181a20, #4a4f5c)', fg: '#ffffff' },
  anthropic: { key: 'anthropic', label: 'Anthropic', short: 'Claude', bg: 'linear-gradient(135deg, #d97757, #e89576)', fg: '#ffffff' },
  gemini: { key: 'gemini', label: 'Google Gemini', short: 'G', bg: 'linear-gradient(135deg, #4285f4, #a142f4)', fg: '#ffffff' },
  kolors: { key: 'kolors', label: '可图 Kolors', short: 'K', bg: 'linear-gradient(135deg, #ff6b35, #ffb703)', fg: '#ffffff' },
  flux: { key: 'flux', label: 'FLUX', short: 'FX', bg: 'linear-gradient(135deg, #111827, #4b5563)', fg: '#ffffff' },
  acme: { key: 'acme', label: 'Acme AI Studio', short: 'Ac', bg: 'linear-gradient(135deg, #5b8cff, #8b5cf6)', fg: '#ffffff' },
  generic: { key: 'generic', label: '自定义渠道', short: 'AI', bg: 'linear-gradient(135deg, #64748b, #94a3b8)', fg: '#ffffff' },
};

/** Identify brand from a model id or model family name. */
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
  if (m.includes('grok')) return 'xai';
  if (m.includes('claude')) return 'anthropic';
  if (m.includes('gemini') || m.includes('imagen') || m.includes('veo')) return 'gemini';
  if (m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || m.includes('dall-e') || m.includes('sora') || m.includes('openai')) return 'openai';
  if (m.includes('mock')) return 'acme';
  return 'generic';
}

/** Identify channel/provider brand from channel name + base URL (+ protocol). */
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
  brand, size = 32, rounded = 10, className, title,
}: { brand: BrandKey; size?: number; rounded?: number; className?: string; title?: string }): JSX.Element {
  const meta = BRAND_META[brand];
  const style = {
    width: size,
    height: size,
    borderRadius: rounded,
    background: meta.bg,
    color: meta.fg,
    flexShrink: 0,
    display: 'inline-grid',
    placeItems: 'center',
  } as const;
  const s = size;
  const icon = (() => {
    switch (brand) {
      case 'ark':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M3 19L10.5 5l3.2 6.2L17.5 7 22 19H3z" fill="currentColor" opacity="0.95" />
            <path d="M12.2 19l3.4-7.4L19.2 19h-7z" fill="currentColor" opacity="0.55" />
          </svg>
        );
      case 'doubao':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9" fill="currentColor" />
            <circle cx="9.2" cy="11" r="1.4" fill="#3b7cff" />
            <circle cx="14.8" cy="11" r="1.4" fill="#3b7cff" />
            <path d="M9 15.2c1.6 1.4 4.4 1.4 6 0" stroke="#3b7cff" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
        );
      case 'deepseek':
        return (
          <svg width={s * 0.72} height={s * 0.72} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M3.2 14.6c0-4.3 4.1-7.8 9.4-7.8 3.1 0 5.3-1 6.9-2.6.3 1.4.1 2.8-.6 4.1 1.4.5 2.1 1.6 2.1 3.1 0 4.2-4.4 7.4-9.6 7.4-3.4 0-6.1-1.4-7.6-3.5-.4.3-.4.3-.6.3.2.5.1 1.1-.4 1.4-.6.4-1.6-.5-1.6-2.2z" fill="currentColor" />
            <circle cx="8.7" cy="13.2" r="1.1" fill="#2b6cf6" />
          </svg>
        );
      case 'openai':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <g stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M12 3.4a4.3 4.3 0 0 1 7.4 3l-7.4 3.2V3.4z" />
              <path d="M19.4 6.4a4.3 4.3 0 0 1 0 8.5l-7.4-3.2 7.4-5.3z" opacity="0.85" />
              <path d="M19.4 14.9a4.3 4.3 0 0 1-7.4 3v-7.4l7.4 4.4z" />
              <path d="M12 20.6a4.3 4.3 0 0 1-7.4-3l7.4-3.2v6.2z" opacity="0.85" />
              <path d="M4.6 17.6a4.3 4.3 0 0 1 0-8.5l7.4 3.2-7.4 5.3z" />
              <path d="M4.6 9.1a4.3 4.3 0 0 1 7.4-3v7.4l-7.4-4.4z" opacity="0.85" />
            </g>
          </svg>
        );
      case 'qwen':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="3.5" y="3.5" width="17" height="17" rx="5" fill="currentColor" opacity="0.92" />
            <path d="M8 8.5l3.6 7M16 8.5l-4.5 8.5" stroke="#615ced" strokeWidth="2.1" strokeLinecap="round" />
          </svg>
        );
      case 'zhipu':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="8.2" stroke="currentColor" strokeWidth="2.5" strokeDasharray="13 5" strokeLinecap="round" />
            <circle cx="12" cy="12" r="4.4" fill="currentColor" />
          </svg>
        );
      case 'minimax':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 3.5c4.7 0 8.5 3.8 8.5 8.5S16.7 20.5 12 20.5 3.5 16.7 3.5 12c0-3.3 2.7-6 6-6 2.5 0 4.5 2 4.5 4.5s-2 4.5-4.5 4.5c-1.4 0-2.5-1.1-2.5-2.5s1.1-2.5 2.5-2.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          </svg>
        );
      case 'kimi':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M16.8 3.8a8.5 8.5 0 1 0 3.4 11.7A7.2 7.2 0 0 1 16.8 3.8z" fill="currentColor" />
            <circle cx="17.8" cy="6.4" r="1.4" fill="#a78bfa" />
          </svg>
        );
      case 'siliconflow':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M6 7.5h12l-3.5 4.5H9L6 16.5h12" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        );
      case 'xai':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M4 19L17.5 5M4 5l6.5 6.5M13.5 12.5L20 19" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
          </svg>
        );
      case 'anthropic':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 12L12 3M12 12L19.8 7.5M12 12L19.8 16.5M12 12L12 21M12 12L4.2 16.5M12 12L4.2 7.5" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
          </svg>
        );
      case 'gemini':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 2.5c.6 5.8 3.7 8.9 9.5 9.5-5.8.6-8.9 3.7-9.5 9.5-.6-5.8-3.7-8.9-9.5-9.5 5.8-.6 8.9-3.7 9.5-9.5z" fill="currentColor" />
          </svg>
        );
      case 'acme':
        return (
          <svg width={s * 0.68} height={s * 0.68} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 2.8l8 4.6v9.2l-8 4.6-8-4.6V7.4l8-4.6z" fill="currentColor" opacity="0.28" />
            <path d="M13 5.5L7.5 13H12l-1 5.5L16.5 11H12l1-5.5z" fill="currentColor" />
          </svg>
        );
      default:
        return (
          <svg width={s * 0.66} height={s * 0.66} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="2" />
            <path d="M8.5 12h7M12 8.5v7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        );
    }
  })();
  return (
    <span className={'brand-logo brand-logo-' + brand + (className ? ' ' + className : '')} style={style} title={title ?? meta.label} aria-label={meta.label}>
      {icon}
    </span>
  );
}

/** Compact logo + brand name pill for use in cards / selectors. */
export function BrandTag({ brand, text, size = 24 }: { brand: BrandKey; text?: string; size?: number }): JSX.Element {
  const meta = BRAND_META[brand];
  return (
    <span className="brand-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
      <BrandLogo brand={brand} size={size} rounded={Math.max(6, Math.round(size * 0.3))} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text ?? meta.label}</span>
    </span>
  );
}
