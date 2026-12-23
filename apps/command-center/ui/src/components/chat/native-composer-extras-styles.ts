import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

/** Reply actions and banner, pasted text chips and their preview. */
export const nativeComposerExtrasStyles = css`
  .message-reply,
  .reply-cancel,
  .paste-chip-open {
    border: 1px solid transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 1px 6px;
  }
  .paste-chip-open {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .message-reply:hover:not(:disabled),
  .reply-cancel:hover:not(:disabled) {
    color: ${unsafeCSS(colors.textPrimary)};
    background: transparent;
    border-color: ${unsafeCSS(colors.bgCardHover)};
  }
  .reply-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
    padding: 4px 6px 4px 10px;
    border-left: 3px solid ${unsafeCSS(colors.accent)};
    border-radius: 4px;
    background: ${unsafeCSS(colors.bgCard)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .reply-banner-author {
    flex-shrink: 0;
    color: ${unsafeCSS(colors.accentHover)};
    font-weight: 600;
  }
  .reply-banner-preview {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .paste-preview {
    width: min(860px, 90vw);
    max-height: 80vh;
    padding: 14px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .paste-preview::backdrop {
    background: rgba(0, 0, 0, 0.6);
  }
  .paste-preview h2 {
    margin: 0 0 10px;
    font-size: ${unsafeCSS(fonts.sizeMd)};
  }
  .paste-preview pre {
    max-height: 58vh;
    margin: 0 0 12px;
    padding: 10px;
    overflow: auto;
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgInput)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
`;
