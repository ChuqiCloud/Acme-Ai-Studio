/**
 * Visual tokens for the phone app (P4-03). Kept as plain objects so screens share one dark
 * palette and touch-target sizing without importing a styling library.
 */
export const theme = {
  color: {
    bg: '#0f1216',
    surface: '#171c23',
    surfaceRaised: '#1f2630',
    border: '#2a3340',
    text: '#e7edf5',
    textMuted: '#8d9aab',
    accent: '#4da3ff',
    ok: '#3fbf7f',
    warn: '#e0a53c',
    bad: '#e5645b',
    neutral: '#6c7a8c',
  },
  radius: { sm: 8, md: 12, lg: 16 },
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  touch: { minHeight: 44, minWidth: 44 },
  font: { sm: 13, md: 15, lg: 18, xl: 22 },
} as const;

export function toneColor(tone: 'ok' | 'bad' | 'warn' | 'blue' | 'neutral'): string {
  if (tone === 'ok') return theme.color.ok;
  if (tone === 'bad') return theme.color.bad;
  if (tone === 'warn') return theme.color.warn;
  if (tone === 'blue') return theme.color.accent;
  return theme.color.neutral;
}
