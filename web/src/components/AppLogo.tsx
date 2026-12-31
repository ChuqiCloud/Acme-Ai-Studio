import { useId, type JSX } from 'react';

/** Acme AI Studio official app logo (shared with mobile and desktop bundle icons). */
export function AppLogo({ size = 28, radius = 7, className, title = 'Acme AI Studio' }: { size?: number; radius?: number; className?: string; title?: string }): JSX.Element {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const r = (radius / size) * 128;
  return (
    <svg width={size} height={size} viewBox="0 0 128 128" role="img" aria-label={title} className={className} style={{ flexShrink: 0, display: 'inline-block' }}>
      <defs>
        <linearGradient id={'abg' + uid} x1="14" y1="10" x2="114" y2="118" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2B5CE6" />
          <stop offset="55%" stopColor="#1D4ED8" />
          <stop offset="100%" stopColor="#172554" />
        </linearGradient>
        <linearGradient id={'agl' + uid} x1="44" y1="28" x2="58" y2="102" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#DCE8FF" />
        </linearGradient>
      </defs>
      <rect x={0} y={0} width={128} height={128} rx={r} ry={r} fill={'url(#abg' + uid + ')'} />
      <path d="M58.2 27.5C60.7 23.2 67.3 23.2 69.8 27.5L101.6 86.5C103.4 89.8 101 94 97.2 94H87.5C85.6 94 83.9 92.9 83 91.2L64 54.5L45.6 90.8C44.7 92.7 42.9 94 40.9 94H30.8C27 94 24.6 89.8 26.4 86.5L58.2 27.5Z" fill={'url(#agl' + uid + ')'} />
      <path d="M48 76H80L85 85H43L48 76Z" fill="#FFFFFF" opacity={0.96} />
      <rect x={88} y={24} width={13} height={13} rx={3.5} transform="rotate(45 94.5 30.5)" fill="#FBBF24" />
    </svg>
  );
}
