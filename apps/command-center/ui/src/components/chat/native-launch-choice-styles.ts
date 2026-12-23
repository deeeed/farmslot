import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

/** Node and tool-approval buttons. Hover, focus and pressed colors are the view's own buttons'. */
export const nativeLaunchChoiceStyles = css`
  .launch-field {
    display: grid;
    align-content: start;
    gap: 5px;
    min-width: 0;
  }
  .choice-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }
  .choice-button {
    max-width: 100%;
    padding: 3px 9px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .choice-hint {
    color: ${unsafeCSS(colors.statusWarn)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  /* A header control sits beside its label, so the header stays one row high. */
  .identity > .approval-mode {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .approval-mode .choice-button[data-choice-value='bypass'][aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}29;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .approval-mode .choice-button[data-choice-value='bypass'][aria-pressed='true']:hover:enabled {
    background: ${unsafeCSS(colors.statusWarn)}3d;
  }
`;
