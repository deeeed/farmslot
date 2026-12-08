import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../../styles/theme-tokens.js';

export const nativeInteractiveCardFormStyles = css`
  .question {
    display: grid;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid #24243e;
  }
  .question:first-of-type {
    padding-top: 0;
    border-top: 0;
  }
  .question-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .question-prompt {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .question-hint {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .option-list {
    display: grid;
    gap: 8px;
  }
  .option-card {
    width: 100%;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 10px 12px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #2d2d4a;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-align: left;
    cursor: pointer;
    font: inherit;
    transition:
      border-color 0.14s ease,
      background 0.14s ease,
      box-shadow 0.14s ease;
  }
  .option-card:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .option-card:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  .option-card.selected {
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.18);
    box-shadow: 0 0 0 1px rgba(129, 140, 248, 0.35);
  }
  .option-card:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .indicator {
    flex: none;
    width: 16px;
    height: 16px;
    margin-top: 2px;
    border: 1.5px solid #55557a;
    border-radius: 999px;
    display: inline-grid;
    place-items: center;
    font-size: 10px;
    font-weight: 700;
    color: ${unsafeCSS(colors.bgBase)};
    background: transparent;
  }
  .indicator--multi {
    border-radius: 4px;
  }
  .option-card.selected .indicator {
    border-color: ${unsafeCSS(colors.accentHover)};
    background: ${unsafeCSS(colors.accent)};
    color: #ffffff;
  }
  .option-body {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 3px;
  }
  .option-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .option-label {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .option-desc {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.4;
  }
  .custom-input,
  .field-input {
    width: 100%;
    padding: 7px 10px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #30304d;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .custom-input:focus,
  .field-input:focus {
    outline: none;
    border-color: ${unsafeCSS(colors.accent)};
    box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.24);
  }
  .custom-input:disabled,
  .field-input:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .dispatch-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 10px;
  }
  .field {
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .field--wide {
    grid-column: 1 / -1;
  }
  .field-label {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .picker-wrap {
    padding: 10px 12px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #262642;
    background: rgba(10, 10, 18, 0.55);
  }
  .full-dispatch-link {
    flex: none;
    align-self: flex-start;
    font-size: 11px;
    font-weight: 500;
    color: ${unsafeCSS(colors.textSecondary)};
    text-decoration: none;
    white-space: nowrap;
    padding: 2px 4px;
    border-radius: ${unsafeCSS(radii.sm)};
    transition: color 0.14s ease;
  }
  .full-dispatch-link:hover {
    color: ${unsafeCSS(colors.accentHover)};
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .full-dispatch-link:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  .confirm-steps {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: 6px;
  }
  .confirm-step {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 7px 10px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #262642;
    background: ${unsafeCSS(colors.bgCard)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
    line-height: 1.4;
  }
  .confirm-step-num {
    flex: none;
    width: 18px;
    height: 18px;
    border-radius: 999px;
    background: rgba(99, 102, 241, 0.18);
    color: ${unsafeCSS(colors.accentHover)};
    font-size: 10px;
    font-weight: 700;
    display: inline-grid;
    place-items: center;
    margin-top: 1px;
  }
`;
