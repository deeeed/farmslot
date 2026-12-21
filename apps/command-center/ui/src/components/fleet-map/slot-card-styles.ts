import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';

export const slotCardStyles = css`
  :host {
    display: block;
  }
  .card {
    background: ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.lg)};
    border-left: 3px solid transparent;
    box-shadow: ${unsafeCSS(shadows.card)};
    cursor: pointer;
    transition:
      background 0.15s,
      border-color 0.15s;
    min-width: 180px;
  }
  .card:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .card.working {
    border-left-width: 4px;
    animation: work-pulse 2.5s ease-in-out infinite;
  }
  .card.node-offline {
    opacity: 0.45;
    filter: grayscale(0.9);
  }
  .card.node-offline:hover {
    opacity: 0.6;
  }
  @keyframes work-pulse {
    0%,
    100% {
      box-shadow:
        ${unsafeCSS(shadows.card)},
        0 0 0 0 rgba(245, 158, 11, 0);
    }
    50% {
      box-shadow:
        ${unsafeCSS(shadows.card)},
        0 0 14px 3px rgba(245, 158, 11, 0.28);
    }
  }
  .working-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #f59e0b;
    margin-left: auto;
    animation: dot-blink 1.2s ease-in-out infinite;
  }
  @keyframes dot-blink {
    0%,
    100% {
      opacity: 1;
      transform: scale(1);
    }
    50% {
      opacity: 0.4;
      transform: scale(0.7);
    }
  }
  .slot-id {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
    margin-bottom: 4px;
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .lifecycle {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 1px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    text-transform: uppercase;
    letter-spacing: 0.5px;
    font-weight: 600;
  }
  .meta {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.5;
  }
  /* Exactly one line, so the distance arriving or growing never moves the cards below. */
  .meta .behind {
    height: 1.5em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta .branch {
    color: ${unsafeCSS(colors.accent)};
  }
  .meta .branch.main,
  .meta .branch.tracking {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .meta .branch.stale {
    color: ${unsafeCSS(colors.accent)};
  }
  .meta .task {
    color: ${unsafeCSS(colors.lifecycleBusy)};
  }
  .meta .runner {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .presence-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .agent-indicator {
    display: inline-block;
    margin-left: 4px;
  }
  .agent-indicator.working {
    animation: spin 1.5s linear infinite;
  }
  @keyframes spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }
  .terminal-btn,
  .actions-btn {
    background: none;
    border: none;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    cursor: pointer;
    padding: 0 4px;
    line-height: 1;
    border-radius: 3px;
  }
  .terminal-btn:hover,
  .actions-btn:hover {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
  }
  .mini-progress {
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .mini-progress-bar {
    height: 3px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-radius: 2px;
    overflow: hidden;
    margin-bottom: 3px;
  }
  .mini-progress-fill {
    height: 100%;
    background: ${unsafeCSS(colors.accent)};
    border-radius: 2px;
    transition: width 0.3s ease;
  }
  .mini-progress-label {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .mini-progress-phase {
    color: ${unsafeCSS(colors.accent)};
  }
  .run-badge {
    margin-top: ${unsafeCSS(spacing.md)};
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    padding: 2px 6px;
    border-radius: 3px;
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .run-badge:hover {
    background: ${unsafeCSS(colors.accent)}15;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .pr-health {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: ${unsafeCSS(spacing.md)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
  }
  .pr-health-badge {
    padding: 1px 5px;
    border-radius: 3px;
    font-weight: 600;
    letter-spacing: 0.3px;
  }
  .pr-health-badge.conflict {
    background: ${unsafeCSS(colors.statusFail)}22;
    color: ${unsafeCSS(colors.statusFail)};
  }
  .pr-health-badge.ci-pass {
    background: ${unsafeCSS(colors.statusOk)}22;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .pr-health-badge.ci-fail {
    background: ${unsafeCSS(colors.statusFail)}22;
    color: ${unsafeCSS(colors.statusFail)};
  }
  .pr-health-badge.ci-pending {
    background: ${unsafeCSS(colors.statusWarn)}22;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .run-badge-status {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .run-summary {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
    margin-top: 2px;
  }
  .run-family-link {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
  }
  .run-family-link:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .run-family-link:focus-visible {
    outline: 1.5px solid ${unsafeCSS(colors.accent)};
    outline-offset: -1px;
  }
  .card.expandable {
    border-bottom-color: ${unsafeCSS(colors.accent)}44;
  }
  .card.expandable.is-expanded {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .expand-chevron {
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
    transition: transform 0.15s;
  }
  .expand-chevron.open {
    transform: rotate(90deg);
  }
  .card-body {
    display: flex;
    gap: ${unsafeCSS(spacing.md)};
  }
  .thumbnail {
    flex-shrink: 0;
    width: 60px;
    border-radius: ${unsafeCSS(radii.sm)};
    overflow: hidden;
    opacity: 0;
    transition: opacity 0.3s ease;
  }
  .thumbnail.loaded {
    opacity: 1;
  }
  .thumbnail img {
    width: 100%;
    height: auto;
    display: block;
    border-radius: ${unsafeCSS(radii.sm)};
  }
  .card-content {
    flex: 1;
    min-width: 0;
  }
  .pending-work-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-top: ${unsafeCSS(spacing.md)};
    padding: 2px 7px;
    border-radius: 3px;
    background: ${unsafeCSS(colors.accent)}18;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    font-weight: 700;
    color: ${unsafeCSS(colors.accent)};
  }
  .pending-work-list {
    margin-top: 4px;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .decision-badge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    margin-top: ${unsafeCSS(spacing.md)};
    padding: 2px 7px;
    border-radius: 3px;
    background: ${unsafeCSS(colors.statusWarn)}22;
    border: 1px solid ${unsafeCSS(colors.statusWarn)}55;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    font-weight: 700;
    color: ${unsafeCSS(colors.statusWarn)};
    cursor: pointer;
    animation: decision-pulse 2s ease-in-out infinite;
  }
  .decision-badge:hover {
    background: ${unsafeCSS(colors.statusWarn)}33;
  }
  .slot-ask-copilot-btn {
    display: inline-flex;
    align-items: center;
    margin-top: ${unsafeCSS(spacing.md)};
    padding: 2px 7px;
    border-radius: 3px;
    background: ${unsafeCSS(colors.accent)}14;
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 9px;
    font-weight: 600;
    color: ${unsafeCSS(colors.accent)};
    cursor: pointer;
  }
  .slot-ask-copilot-btn:hover {
    background: ${unsafeCSS(colors.accent)}26;
    border-color: ${unsafeCSS(colors.accent)};
  }
  @keyframes decision-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.65;
    }
  }
`;
