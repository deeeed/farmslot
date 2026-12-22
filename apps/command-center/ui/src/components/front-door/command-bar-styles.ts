import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import { frontDoorStyles } from './front-door-styles.js';

export const commandBarStyles = [
  frontDoorStyles,
  css`
    :host {
      display: block;
    }
    .bar {
      display: grid;
      gap: 8px;
      padding: 10px 12px;
      border: 1px solid ${unsafeCSS(colors.accent)};
      border-radius: ${unsafeCSS(radii.lg)};
      background: ${unsafeCSS(colors.bgSurface)};
    }
    .entry {
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }
    .entry .tag {
      margin-top: 4px;
      max-width: 200px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    textarea {
      flex: 1;
      min-width: 0;
      min-height: 30px;
      max-height: 32vh;
      padding: 4px 6px;
      border: 0;
      border-radius: ${unsafeCSS(radii.sm)};
      resize: none;
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeMd)};
      line-height: 1.5;
    }
    textarea::placeholder {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .chip[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .panel {
      padding-top: 8px;
      border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .jumps {
      display: grid;
      gap: 2px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .jump {
      display: flex;
      gap: 10px;
      width: 100%;
      padding: 5px 8px;
      border: 0;
      border-radius: ${unsafeCSS(radii.sm)};
      background: transparent;
      text-align: left;
    }
    .jump:hover,
    .jump:focus-visible {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .jump span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    p {
      margin: 0;
    }
    @media (max-width: 720px) {
      .entry {
        flex-wrap: wrap;
      }
      textarea {
        order: 3;
        flex-basis: 100%;
      }
      kbd {
        display: none;
      }
    }
  `,
];
