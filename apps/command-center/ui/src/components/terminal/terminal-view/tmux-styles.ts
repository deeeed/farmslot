import { css, unsafeCSS } from 'lit';

import { colors, fonts, spacing } from '../../../styles/theme-tokens.js';

export const tmuxStyles = css`
  .tmux-toolbar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgCard)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
    flex-wrap: wrap;
    min-height: 26px;
  }

  .tmux-group {
    display: flex;
    align-items: center;
    gap: 1px;
  }

  .tmux-sep {
    width: 1px;
    height: 16px;
    background: #2a2a44;
    margin: 0 4px;
    flex-shrink: 0;
  }

  .tmux-btn {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    padding: 2px 6px;
    border: 1px solid transparent;
    border-radius: 3px;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.1s;
  }

  .tmux-btn:hover {
    background: rgba(99, 102, 241, 0.12);
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: #2a2a44;
  }

  .tmux-btn.active {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}44;
  }

  .tmux-btn.danger:hover {
    background: rgba(255, 68, 68, 0.12);
    color: ${unsafeCSS(colors.statusFail)};
  }

  .tmux-btn.warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .tmux-btn.warn:hover {
    background: rgba(255, 204, 0, 0.12);
  }

  .tmux-label {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-right: 2px;
  }

  .tmux-windows {
    display: flex;
    gap: 1px;
    margin-left: auto;
  }

  .worker-windows .tmux-windows {
    overflow-x: auto;
    white-space: nowrap;
    margin-left: 0;
  }

  .tmux-win-btn {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    padding: 2px 6px;
    border: 1px solid transparent;
    border-radius: 3px;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    transition: all 0.1s;
  }

  .tmux-win-btn:disabled {
    opacity: 0.6;
    cursor: wait;
  }

  .tmux-win-btn:hover {
    background: rgba(99, 102, 241, 0.12);
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .tmux-win-btn[role='tab'] {
    min-height: 44px;
  }

  .tmux-win-btn.active {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}44;
  }

  .tmux-rename-bar {
    display: flex;
    align-items: center;
    gap: 4px;
    width: 100%;
    margin-top: 2px;
  }

  .tmux-rename-input {
    flex: 1;
    max-width: 200px;
    padding: 2px 6px;
    border: 1px solid ${unsafeCSS(colors.accent)}44;
    border-radius: 3px;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    outline: none;
  }

  .tmux-rename-input:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }
`;
