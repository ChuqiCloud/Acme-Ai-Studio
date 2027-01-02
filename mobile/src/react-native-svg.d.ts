/**
 * Minimal ambient typings for react-native-svg (package is declared in package.json but may be
 * absent from a partial node_modules install). Keeps tsc green without adding dependencies.
 */
declare module 'react-native-svg' {
  import type { ComponentType, ReactNode } from 'react';

  type SvgComponent = ComponentType<Record<string, unknown> & { children?: ReactNode }>;

  const Svg: SvgComponent;
  export default Svg;
  export const Circle: SvgComponent;
  export const ClipPath: SvgComponent;
  export const Defs: SvgComponent;
  export const Ellipse: SvgComponent;
  export const G: SvgComponent;
  export const LinearGradient: SvgComponent;
  export const Path: SvgComponent;
  export const RadialGradient: SvgComponent;
  export const Rect: SvgComponent;
  export const Stop: SvgComponent;
}
