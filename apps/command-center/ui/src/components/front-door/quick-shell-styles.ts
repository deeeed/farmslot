import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../styles/theme-tokens.js';

export const quickShellStyles = css`
  section {
    position: fixed;
    right: 12px;
    bottom: 12px;
    z-index: 44;
    display: flex;
    flex-direction: column;
    width: min(960px, calc(100vw - 24px));
    height: min(440px, calc(100vh - 80px));
    border: 1px solid ${unsafeCSS(colors.accent)};
    border-radius: ${unsafeCSS(radii.lg)};
    background: ${unsafeCSS(colors.bgSurface)};
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
  }
  header {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  section:focus {
    outline: none;
  }
  .folders {
    display: flex;
    flex: 1 1 100%;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .choice-grid {
    min-width: 0;
  }
  .choice-button {
    max-width: 280px;
    overflow: hidden;
    white-space: nowrap;
  }
  .choice-hint {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  input {
    flex: 1 1 140px;
    min-width: 0;
    max-width: 280px;
    padding: 2px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    color: inherit;
    font: inherit;
  }
  .start {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 14px 12px;
  }
  .start code {
    overflow-wrap: anywhere;
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  terminal-view {
    flex: 1;
    min-height: 0;
    overflow: hidden;
    border-radius: 0 0 ${unsafeCSS(radii.lg)} ${unsafeCSS(radii.lg)};
  }
  p {
    margin: 0;
    padding: 10px 12px;
  }
`;
