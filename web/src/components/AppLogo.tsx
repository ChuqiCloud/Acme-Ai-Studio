import { useId, type JSX } from 'react';

/** Acme AI Studio app logo: dark slate tile with the amber fractured-A mark from output/acme-logo. */
export function AppLogo({ size = 28, radius = 7, className, title = 'Acme AI Studio' }: { size?: number; radius?: number; className?: string; title?: string }): JSX.Element {
  const r = (radius / size) * 40;
  const clipId = 'ac' + useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" role="img" aria-label={title} className={className} style={{ flexShrink: 0, display: 'inline-block' }}>
      <defs>
        <clipPath id={clipId}>
          <rect x={0} y={0} width={40} height={40} rx={r} ry={r} />
        </clipPath>
      </defs>
      <g clipPath={'url(#' + clipId + ')'}>
        <rect width={40} height={40} fill="#141a21" />
        <path transform="translate(4 5.5)" fill="#ffbc65" d="M1 26 13 3h8L9 26zM14 26l5-10 12 10zM22 11l3-6 6 13z" />
      </g>
      <rect x={0.5} y={0.5} width={39} height={39} rx={Math.max(0, r - 0.5)} ry={Math.max(0, r - 0.5)} fill="none" stroke="rgba(255,255,255,0.16)" strokeWidth={1} />
    </svg>
  );
}
