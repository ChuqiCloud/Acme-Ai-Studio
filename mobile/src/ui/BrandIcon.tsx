import { createElement, useId, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Svg, { Circle, ClipPath, Defs, Ellipse, G, LinearGradient, Path, RadialGradient, Rect, Stop } from 'react-native-svg';
import { LOBEHUB_ICONS, type LobeIconNode } from '../lib/lobehubIcons';

export type MobileBrandKey =
  | 'ark' | 'doubao' | 'deepseek' | 'openai' | 'qwen' | 'zhipu' | 'minimax'
  | 'kimi' | 'siliconflow' | 'xai' | 'anthropic' | 'gemini' | 'kolors' | 'flux'
  | 'hailuo' | 'jimeng' | 'kling' | 'bailian' | 'wenxin' | 'hunyuan'
  | 'bytedance' | 'alibaba' | 'baidu' | 'tencent' | 'runway' | 'luma';

const MONO_BRANDS: ReadonlySet<string> = new Set(['openai', 'xai', 'flux', 'runway', 'luma']);

/** Map a model id / channel name / provider kind to an official lobehub icon key. */
export function mobileBrandFromModelOrProvider(input: string | null | undefined, baseUrl?: string | null): string | null {
  const s = ((input ?? '') + ' ' + (baseUrl ?? '')).toLowerCase();
  if (!s.trim()) return null;
  if (s.includes('volces.com') || s.includes('volcengine') || s.includes('火山') || s.includes('方舟')) return 'ark';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('moonshot') || s.includes('kimi') || s.includes('月之暗面')) return 'kimi';
  if (s.includes('bigmodel') || s.includes('zhipu') || s.includes('z.ai') || s.includes('glm') || s.includes('智谱') || s.includes('cogview')) return 'zhipu';
  if (s.includes('siliconflow') || s.includes('硅基')) return 'siliconflow';
  if (s.includes('minimax') || s.includes('海螺')) return s.includes('hailuo') ? 'hailuo' : 'minimax';
  if (s.includes('hailuo')) return 'hailuo';
  if (s.includes('dashscope') || s.includes('aliyuncs') || s.includes('百炼') || s.includes('阿里')) return 'bailian';
  if (s.includes('seedance') || s.includes('seedream') || s.includes('doubao') || s.startsWith('ep-')) return 'doubao';
  if (s.includes('doubao')) return 'doubao';
  if (s.includes('qwen') || s.includes('wanx') || s.includes('wan2')) return 'qwen';
  if (s.includes('kolors')) return 'kolors';
  if (s.includes('jimeng') || s.includes('即梦')) return 'jimeng';
  if (s.includes('kling') || s.includes('可灵')) return 'kling';
  if (s.includes('flux')) return 'flux';
  if (s.includes('grok') || s.includes('x.ai') || s.includes('xai')) return 'xai';
  if (s.includes('claude') || s.includes('anthropic')) return 'anthropic';
  if (s.includes('gemini') || s.includes('google') || s.includes('veo') || s.includes('imagen')) return 'gemini';
  if (s.includes('runway')) return 'runway';
  if (s.includes('luma')) return 'luma';
  if (s.includes('wenxin') || s.includes('文心') || s.includes('baidu')) return 'wenxin';
  if (s.includes('hunyuan') || s.includes('混元')) return 'hunyuan';
  if (s.includes('gpt') || s.startsWith('o1') || s.startsWith('o3') || s.includes('dall-e') || s.includes('openai')) return 'openai';
  return null;
}

const TAG_MAP: Record<string, unknown> = {
  path: Path,
  rect: Rect,
  circle: Circle,
  ellipse: Ellipse,
  g: G,
  defs: Defs,
  linearGradient: LinearGradient,
  radialGradient: RadialGradient,
  stop: Stop,
  clipPath: ClipPath,
};

function camelKey(k: string): string {
  return k.replace(/-([a-z])/g, (_m, ch: string) => ch.toUpperCase());
}

function renderNodes(nodes: LobeIconNode[] | undefined, uid: string, mono: boolean, monoColor: string, parentFill: string | undefined): ReactNode[] {
  if (!nodes) return [];
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const Comp = TAG_MAP[node.tag];
    if (!Comp) continue;
    const props: Record<string, unknown> = { key: uid + '-k' + i };
    for (const [rawK, rawV] of Object.entries(node.attrs)) {
      if (rawK === 'xmlns' || rawK === 'xmlns:xlink') continue;
      const k = camelKey(rawK);
      if (rawK === 'id') { props.id = uid + '_' + rawV; continue; }
      const v = rawV.replace(/url\(#([^)]+)\)/g, (_m, id: string) => 'url(#' + uid + '_' + id + ')');
      if (k === 'fill' || k === 'stopColor') {
        if (v === 'currentColor') {
          props[k] = mono ? monoColor : (parentFill ?? monoColor);
          continue;
        }
      }
      props[k] = v;
    }
    const inherited = typeof props.fill === 'string' && !(props.fill as string).startsWith('url(') ? (props.fill as string) : parentFill;
    const children = renderNodes(node.children, uid, mono, monoColor, inherited);
    if (node.tag === 'stop') out.push(createElement(Comp, props));
    else out.push(createElement(Comp as never, props as never, ...children));
  }
  return out;
}

export function BrandIcon({
  iconKey, size = 18, color = '#111827', style,
}: {
  iconKey: string | null | undefined;
  size?: number;
  color?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const data = iconKey ? LOBEHUB_ICONS[iconKey] : undefined;
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, '');
  if (!data) return null;
  const isMono = iconKey ? MONO_BRANDS.has(iconKey) : false;
  return (
    <Svg
      width={size}
      height={size}
      viewBox={data.viewBox}
      fill={isMono ? color : undefined}
      style={[{ flexShrink: 0 }, style]}
      accessibilityLabel={iconKey ?? undefined}
    >
      {renderNodes(data.nodes, 'ic' + rawId, isMono, color, isMono ? color : undefined)}
    </Svg>
  );
}
