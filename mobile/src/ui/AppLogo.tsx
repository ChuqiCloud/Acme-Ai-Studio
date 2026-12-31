import Svg, { Path, Rect } from 'react-native-svg';

/** Acme AI Studio app logo: dark slate tile with the amber fractured-A mark from output/acme-logo. */
export function AppLogo({ size = 32, radius = 9 }: { size?: number; radius?: number }) {
  const r = (radius / size) * 40;
  return (
    <Svg width={size} height={size} viewBox="0 0 40 40" accessibilityLabel="Acme AI Studio Logo">
      <Rect x={0} y={0} width={40} height={40} rx={r} ry={r} fill="#141a21" />
      <Path transform="translate(4 5.5)" fill="#ffbc65" d="M1 26 13 3h8L9 26zM14 26l5-10 12 10zM22 11l3-6 6 13z" />
      <Rect x={0.5} y={0.5} width={39} height={39} rx={Math.max(0, r - 0.5)} ry={Math.max(0, r - 0.5)} fill="none" stroke="rgba(255,255,255,0.16)" strokeWidth={1} />
    </Svg>
  );
}
