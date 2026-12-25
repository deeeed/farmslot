import xtermCss from '@xterm/xterm/css/xterm.css?inline';
import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, runnerColor, spacing } from '../../styles/theme-tokens.js';
import { fastTooltipStyles } from '../shared/fast-tooltip-styles.js';

import { tmuxStyles } from './terminal-view/tmux-styles.js';

export function syncTerminalRunnerAccent(host: HTMLElement, runner: string) {
  const accent = runnerColor(runner);
  if (accent) {
    host.style.setProperty('--runner-accent', accent);
    host.setAttribute('data-has-runner', '');
  } else {
    host.style.removeProperty('--runner-accent');
    host.removeAttribute('data-has-runner');
  }
}

export const terminalViewStyles = css`
  ${unsafeCSS(xtermCss)}
  ${fastTooltipStyles}
  :host {
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid var(--runner-accent, #1e1e36);
    border-radius: ${unsafeCSS(radii.md)};
    overflow: hidden;
    min-height: 200px;
  }

  :host([data-has-runner]) {
    border-left-width: 3px;
  }

  .key-hint {
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    white-space: nowrap;
  }
  @media (hover: none), (max-width: 720px) {
    .key-hint {
      display: none;
    }
  }
  .header {
    position: relative;
    z-index: 10;
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgCard)};
    border-bottom: 1px solid #1e1e36;
    cursor: pointer;
    user-select: none;
    flex-shrink: 0;
  }

  .terminal-kind-icon {
    display: inline-flex;
    align-items: center;
    color: ${unsafeCSS(colors.textSecondary)};
    flex-shrink: 0;
  }

  .header:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }

  .slot-id {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }

  .badge {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 1px 6px;
    border-radius: 3px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .badge.ready {
    background: ${unsafeCSS(colors.lifecycleReady)}22;
    color: ${unsafeCSS(colors.lifecycleReady)};
  }
  .badge.busy {
    background: ${unsafeCSS(colors.lifecycleBusy)}22;
    color: ${unsafeCSS(colors.lifecycleBusy)};
  }
  .badge.held {
    background: ${unsafeCSS(colors.lifecycleHeld)}22;
    color: ${unsafeCSS(colors.lifecycleHeld)};
  }
  .badge.manual {
    background: ${unsafeCSS(colors.lifecycleManual)}22;
    color: ${unsafeCSS(colors.lifecycleManual)};
  }
  .badge.disabled {
    background: ${unsafeCSS(colors.lifecycleDisabled)}22;
    color: ${unsafeCSS(colors.lifecycleDisabled)};
  }

  .badge.mode-pty {
    background: ${unsafeCSS(colors.statusOk)}22;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .badge.mode-poll {
    background: #66666622;
    color: #999;
  }
  .badge.mode-connecting {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.textAccent)};
  }
  .agent-state {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .task-summary {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 300px;
  }
  .slot-link {
    background: transparent;
    border: none;
    font-size: 12px;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    text-decoration: none;
    padding: 2px 4px;
    border-radius: 3px;
  }
  .slot-link:hover {
    color: ${unsafeCSS(colors.textAccent)};
    background: ${unsafeCSS(colors.accent)}18;
  }
  .slot-link:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  .slot-link.close:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }

  .progress-strip {
    padding: 2px ${unsafeCSS(spacing.md)};
    border-bottom: 1px solid #1e1e36;
    background: ${unsafeCSS(colors.bgCard)};
    flex-shrink: 0;
  }

  ${tmuxStyles}

  .terminal-container {
    position: absolute;
    inset: 0;
    min-height: 0;
  }

  .input-bar {
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    border-top: 1px solid #1e1e36;
    background: ${unsafeCSS(colors.bgCard)};
    flex-shrink: 0;
  }

  .input-field {
    flex: 1;
    background: ${unsafeCSS(colors.bgInput)};
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    outline: none;
  }

  .input-field::placeholder {
    color: ${unsafeCSS(colors.textMuted)};
    opacity: 1;
  }

  .input-field:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }

  .send-btn {
    background: ${unsafeCSS(colors.accentDim)};
    color: #fff;
    border: none;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .send-btn:hover {
    box-shadow: 0 0 0 2px ${unsafeCSS(colors.accentHover)};
  }

  .exit-bar {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    border-top: 1px solid ${unsafeCSS(colors.statusWarn)}44;
    background: ${unsafeCSS(colors.statusWarn)}0a;
    flex-shrink: 0;
  }

  .exit-msg {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .reconnect-btn {
    background: ${unsafeCSS(colors.statusWarn)}22;
    color: ${unsafeCSS(colors.statusWarn)};
    border: 1px solid ${unsafeCSS(colors.statusWarn)}44;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
    margin-left: auto;
  }

  .reconnect-btn:hover {
    background: ${unsafeCSS(colors.statusWarn)}33;
  }

  .reconnect-btn:disabled {
    opacity: 0.75;
    cursor: wait;
  }

  .loading-overlay {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: ${unsafeCSS(colors.bgSurface)}cc;
    z-index: 10;
  }

  .spinner {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
  }

  .spinner-dots {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeLg)};
    color: ${unsafeCSS(colors.textAccent)};
    animation: pulse 1.2s ease-in-out infinite;
  }

  .spinner-text {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }

  @keyframes pulse {
    0%,
    100% {
      opacity: 0.3;
    }
    50% {
      opacity: 1;
    }
  }

  .terminal-wrap {
    flex: 1;
    position: relative;
    min-height: 0;
  }

  .copy-toast {
    position: absolute;
    top: 8px;
    right: 12px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.bgCard)}cc;
    padding: 2px 8px;
    border-radius: 3px;
    pointer-events: none;
    z-index: 20;
    animation: toast-fade 1.5s ease-out forwards;
  }
  .copy-toast.notice {
    color: ${unsafeCSS(colors.statusWarn)};
    animation-duration: 4s;
  }

  @keyframes toast-fade {
    0%,
    60% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }

  .xterm {
    height: 100%;
    padding: 4px;
    box-sizing: border-box;
  }
  .xterm .xterm-viewport {
    background-color: transparent;
  }
  .xterm .xterm-viewport::-webkit-scrollbar {
    width: 6px;
  }
  .xterm .xterm-viewport::-webkit-scrollbar-thumb {
    background: ${unsafeCSS(colors.textMuted)};
    border-radius: 3px;
  }

  .quick-asks-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-top: 1px solid #22223a;
    flex-shrink: 0;
    min-height: 28px;
  }

  .quick-asks-toggle {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
  }

  .quick-asks-toggle:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
  }

  .quick-asks-list {
    display: flex;
    align-items: center;
    gap: 5px;
    overflow-x: auto;
    min-width: 0;
    flex: 1;
  }

  .quick-ask-chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.borderControl)};
    background: rgba(99, 102, 241, 0.1);
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
  }

  .quick-ask-chip:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.22);
  }

  .quick-ask-chip:disabled {
    opacity: 0.75;
    cursor: not-allowed;
  }

  .quick-ask-chip--config {
    margin-left: auto;
    padding: 2px 7px;
    border-color: ${unsafeCSS(colors.borderControl)};
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
  }

  .quick-ask-chip--config:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
    background: rgba(99, 102, 241, 0.12);
  }
`;
