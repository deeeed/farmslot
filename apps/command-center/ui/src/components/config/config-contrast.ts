/**
 * Settings text colors that keep at least 4.5:1 (WCAG AA) on every Settings surface, from
 * `bgBase` through `bgCardHover`. The shared palette's `textMuted` and `accent` sit near 2.4:1 and
 * 3.8:1 there, so Settings text uses these instead; borders and fills keep the shared palette.
 */
export const configText = {
  muted: '#9a9ab4',
  accent: '#a5b4fc',
} as const;
