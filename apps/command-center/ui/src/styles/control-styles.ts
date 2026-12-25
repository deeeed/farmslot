// Declarations every action button shares, in Lit `css` and in light-DOM style strings alike.
// Text keeps 4.5:1 and borders 3:1 on the dark surfaces.

import { colors } from './theme-tokens.js';

export const controlDeclarations = `border: 1px solid ${colors.borderControl}; background: ${colors.bgControl}; color: ${colors.textPrimary};`;
export const controlHoverDeclarations = `border-color: ${colors.accentHover}; background: ${colors.bgControlHover}; color: #fff;`;
export const controlFocusDeclarations = `outline: 2px solid ${colors.accentHover}; outline-offset: 1px;`;
/** The main action of a row or panel. */
export const controlPrimaryDeclarations = `border-color: ${colors.accentHover}; background: ${colors.accentDim}; color: #fff;`;
/** A pressed toggle, or an action that stands out among its neighbours. */
export const controlAccentDeclarations = `border-color: ${colors.accentHover}; background: color-mix(in srgb, ${colors.accent} 28%, ${colors.bgSurface}); color: ${colors.textOnAccentTint};`;
export const controlDangerDeclarations = `border-color: ${colors.statusFail}; background: color-mix(in srgb, ${colors.statusFail} 14%, ${colors.bgSurface}); color: ${colors.textDanger};`;
/** Waiting for the second click. */
export const controlConfirmDeclarations = `border-color: ${colors.statusWarn}; background: ${colors.statusWarn}; color: ${colors.bgBase};`;
/** Recedes through its fill and a dashed border, so its label stays readable. */
export const controlDisabledDeclarations = `border-style: dashed; background: transparent; color: ${colors.textMuted}; cursor: not-allowed;`;

/** Status text over a tint of its own color, light enough to read for the darkest statuses. */
export function tintedPill(color: string): string {
  return `background: ${color}22; color: color-mix(in srgb, ${color} 70%, white);`;
}
