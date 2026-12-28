import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { fastTooltipStyles } from '../shared/fast-tooltip-styles.js';

export const nativeSessionCompactStyles = css`
  ${fastTooltipStyles}
  .actions button.danger {
    border-color: rgba(239, 68, 68, 0.55);
    background: rgba(239, 68, 68, 0.12);
    color: ${unsafeCSS(colors.statusFail)};
  }
  .actions button.danger:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.statusFail)};
    background: rgba(239, 68, 68, 0.22);
    color: #fca5a5;
  }
  .actions button:focus-visible,
  .quick-steer-chip:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  .quick-steer-bar {
    flex-wrap: wrap;
    overflow: visible;
  }
  /* The composer scrolls, so even a hidden tooltip that leaves it on the right makes it scroll
     sideways. In a narrow one, tooltips start at their row's left edge instead of their control. */
  .composer {
    container-type: inline-size;
  }
  @container (max-width: 560px) {
    .quick-steer-bar,
    .actions {
      position: relative;
    }
    :is(.quick-steer-bar, .actions) > [data-tooltip] {
      position: static;
    }
    .composer :is(.quick-steer-bar, .actions) > [data-tooltip]:not([data-tooltip=''])::after {
      left: 0;
      right: auto;
      box-sizing: border-box;
      max-width: min(260px, 100%);
      overflow-wrap: anywhere;
      transform: none;
    }
  }
  /* Compact inline mode for embedded Slot View & split-view panes */
  :host([compact]) {
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  :host([compact]) .bar--compact-worker {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 3px 6px;
    min-height: 34px;
    padding: 3px 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid #262640;
    overflow: visible;
  }
  :host([compact]) .bar-group {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  :host([compact]) .bar-group--left {
    flex: 1 1 180px;
    overflow: hidden;
  }
  :host([compact]) .bar-group--right {
    flex: 0 1 auto;
    flex-wrap: wrap;
    justify-content: flex-end;
    margin-left: auto;
  }
  :host([compact]) .worker-role-chip {
    flex-shrink: 0;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid rgba(99, 102, 241, 0.34);
    background: rgba(99, 102, 241, 0.14);
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 11px;
    font-weight: 600;
    line-height: 1.3;
    white-space: nowrap;
  }
  :host([compact]) .bar--compact-worker button,
  :host([compact]) .bar--compact-worker a.bar-link,
  :host([compact]) .compact-details-trigger {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    min-height: 24px;
    border-radius: 5px;
    font-size: 11px;
    line-height: 1.3;
    white-space: nowrap;
  }
  :host([compact]) .bar--compact-worker .display-mode-pill,
  :host([compact]) .bar--compact-worker .load-omitted-pill,
  :host([compact]) .bar--compact-worker .artifacts-badge {
    border-radius: 999px;
    padding: 2px 8px;
  }
  :host([compact]) .bar--compact-worker .session-liveness-pill {
    padding: 2px 7px;
    font-size: 11px;
    line-height: 1.25;
  }
  :host([compact]) .bar--compact-worker native-read-status.inline-status {
    display: flex;
    flex: 0 1 280px;
    min-width: 0;
    min-height: 0;
  }
  :host([compact]) .bar--compact-worker .native-read-status {
    flex: 1 1 auto;
    width: 100%;
    min-width: 0;
    min-height: 22px;
    height: auto;
    padding: 2px 8px;
    gap: 6px;
    border: 1px solid rgba(245, 158, 11, 0.32);
    border-radius: 999px;
    background: rgba(245, 158, 11, 0.08);
  }
  :host([compact]) .bar--compact-worker .native-read-status[data-state='unavailable'] {
    border-color: rgba(239, 68, 68, 0.45);
    background: rgba(239, 68, 68, 0.12);
  }
  :host([compact]) .bar--compact-worker .native-read-status-text {
    flex-direction: row;
    align-items: center;
    gap: 6px;
  }
  :host([compact]) .bar--compact-worker .native-read-status-text > span {
    font-size: 11px;
    line-height: 1.3;
  }
  :host([compact]) .bar--compact-worker .native-read-status[data-state='ready'] .meta {
    display: none;
  }
  :host([compact]) .bar--compact-worker .native-read-status button {
    min-height: 20px;
    padding: 1px 6px;
    font-size: 10px;
  }
  .compact-details-trigger {
    list-style: none;
    cursor: pointer;
    color: ${unsafeCSS(colors.textSecondary)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #323252;
    transition:
      border-color 0.14s ease,
      background 0.14s ease,
      color 0.14s ease;
  }
  .compact-details-trigger:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accent)};
  }
  dialog.session-details {
    position: fixed;
    inset: 0;
    margin: auto;
    box-sizing: border-box;
    width: min(520px, calc(100vw - 28px));
    max-height: 85dvh;
    padding: 0;
    border-radius: 12px;
    border: 1px solid #323252;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    box-shadow: 0 16px 60px #0008;
    font-size: 13px;
    line-height: 1.45;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .session-details::backdrop {
    background: #050712aa;
  }
  .session-details section {
    display: grid;
    gap: 12px;
    padding: 20px;
    grid-template-columns: minmax(0, 1fr);
  }
  .session-details form,
  .session-id {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .session-details form {
    font-size: 16px;
  }
  .session-details form button {
    font-size: 20px;
  }
  .session-id {
    flex-wrap: wrap;
  }
  .session-id code {
    flex: 1;
    min-width: 120px;
    user-select: all;
  }
  .session-token-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 10px;
    margin: 0;
  }
  .session-token-grid div {
    background: ${unsafeCSS(colors.bgCardHover)};
    border-radius: 6px;
    padding: 8px;
  }
  .session-token-grid dt,
  .session-id span {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .session-token-grid dd {
    font-variant-numeric: tabular-nums;
    margin: 0;
  }
  :host([compact]) native-read-status {
    flex: 0 0 auto;
    min-height: 0;
  }
  :host([compact]) .native-read-status {
    flex: 0 0 auto;
    height: auto;
    min-height: 26px;
    padding: 3px 8px;
  }
  :host([compact]) .native-read-status button {
    min-height: 24px;
    padding: 2px 8px;
    font-size: 11px;
  }
  :host([compact]) .launch-error {
    height: auto;
    max-height: 44px;
    padding: 4px 8px;
    font-size: 11px;
  }
  :host([compact]) .timeline {
    --timeline-pad: 8px;
    padding: var(--timeline-pad);
  }
  :host([compact]) article {
    margin: 0 0 8px;
  }
  :host([compact]) article.user {
    margin-left: 8%;
    padding: 6px 8px;
  }
  :host([compact]) article.user.relay {
    margin-left: 0;
    margin-right: 8%;
  }
  :host([compact]) .composer {
    padding: 5px 8px;
    gap: 4px;
    max-height: 45%;
  }
  :host([compact]) .composer-field {
    gap: 0;
    font-size: 11px;
  }
  :host([compact]) .composer inline-token-composer {
    min-height: 36px;
    max-height: 120px;
    padding: 6px 8px;
    line-height: 1.35;
  }
  :host([compact]) .quick-steer-bar {
    gap: 4px;
    padding: 0;
  }
  :host([compact]) .quick-steer-chip {
    padding: 2px 7px;
    font-size: 11px;
    line-height: 1.3;
  }
  :host([compact]) .actions {
    gap: 4px;
  }
  :host([compact]) .actions button {
    padding: 3px 7px;
    font-size: 11px;
    line-height: 1.25;
  }
  :host([compact]) .work-toggle,
  :host([compact]) .message-toggle,
  :host([compact]) .turn-file {
    min-height: 28px;
  }
  :host([compact]) .layout {
    grid-template-columns: minmax(0, 1fr);
  }
  :host([compact]) .layout.workspace-visible .conversation {
    display: none;
  }
  :host([compact]) .compact-workspace-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    flex: 1;
  }
  :host([compact]) .compact-workspace-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: 11px;
    flex-shrink: 0;
  }
  :host([compact]) .compact-workspace-bar button {
    padding: 2px 8px;
    font-size: 11px;
  }
  :host([compact]) .compact-workspace-pane native-workspace {
    flex: 1;
    min-height: 0;
  }
  /* Takes only the room the controls leave, so it never adds a line. */
  .key-hint {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    opacity: 0.75;
  }
  .key-hint kbd {
    font: inherit;
  }
  @media (hover: none), (max-width: 720px) {
    .key-hint {
      display: none;
    }
  }
`;
