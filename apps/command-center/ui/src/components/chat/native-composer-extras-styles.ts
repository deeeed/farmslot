import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

/** Reply actions and banner, the message box with its chips, and their preview. */
export const nativeComposerExtrasStyles = css`
  .message-reply,
  .reply-cancel {
    border: 1px solid transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 1px 6px;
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
  .paste-preview pre:has(+ .paste-preview-note) {
    max-height: 40vh;
  }
  .paste-preview-note {
    box-sizing: border-box;
    width: 100%;
    margin: 0 0 12px;
    resize: vertical;
  }
  .paste-preview-image {
    display: block;
    max-width: 100%;
    max-height: 62vh;
    margin: 0 auto 12px;
    border-radius: 6px;
    object-fit: contain;
  }
  .composer-field {
    display: grid;
    gap: 5px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  inline-token-composer {
    display: block;
    box-sizing: border-box;
    min-width: 0;
    padding: 6px 10px;
    overflow: hidden auto;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: inherit;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    cursor: text;
  }
  inline-token-composer:empty::before {
    content: attr(data-placeholder);
    color: ${unsafeCSS(colors.textSecondary)};
    pointer-events: none;
  }
  inline-token-composer:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  inline-token-composer[disabled] {
    border-style: dashed;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: not-allowed;
  }
  .token {
    display: inline-flex;
    align-items: center;
    max-width: calc(100% - 4px);
    margin: 1px 2px;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: 5px;
    background: ${unsafeCSS(colors.bgCardHover)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.35;
    white-space: nowrap;
    vertical-align: middle;
    cursor: default;
    user-select: none;
  }
  .token[data-status='error'] {
    border-color: ${unsafeCSS(colors.statusFail)};
  }
  .token button {
    padding: 1px 6px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
  }
  .token button:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgControlHover)};
    color: #fff;
  }
  .token button:focus-visible {
    outline-offset: 0;
  }
  .token .token-open {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    font-weight: 600;
  }
  .token .token-retry {
    text-decoration: underline;
  }
  .token img {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
    border-radius: 3px;
    object-fit: cover;
  }
  .token-label,
  .token-status {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .token-status {
    padding-right: 4px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .token[data-status='error'] .token-status {
    color: ${unsafeCSS(colors.textDanger)};
  }
`;
