import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { colors } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(foreground: string, background: string): number {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

const SURFACES = {
  bgBase: colors.bgBase,
  bgSurface: colors.bgSurface,
  bgCard: colors.bgCard,
  bgCardHover: colors.bgCardHover,
  bgInput: colors.bgInput,
};

test('Settings text tokens meet WCAG AA 4.5:1 on every Settings surface', () => {
  for (const [token, foreground] of Object.entries(configText))
    for (const [surface, background] of Object.entries(SURFACES))
      assert.ok(
        contrast(foreground, background) >= 4.5,
        `${token} on ${surface}: ${contrast(foreground, background).toFixed(2)}:1`,
      );
});
