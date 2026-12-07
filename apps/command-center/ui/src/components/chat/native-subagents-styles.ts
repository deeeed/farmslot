import { css, unsafeCSS } from 'lit';

import { colors, fonts } from '../../styles/theme-tokens.js';

export const nativeSubagentsStyles = css`
  @keyframes subagent-pulse {
    0%,
    100% {
      opacity: 1;
      transform: scale(1);
    }
    50% {
      opacity: 0.45;
      transform: scale(0.82);
    }
  }
  .subagent-pulse-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #10b981;
    box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.25);
    animation: subagent-pulse 1.5s ease-in-out infinite;
    flex-shrink: 0;
  }
  .subagents-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .subagents-pill[data-state='running'] {
    border-color: rgba(16, 185, 129, 0.55);
    background: rgba(16, 185, 129, 0.14);
    color: #34d399;
  }
  .subagents-pill[data-state='idle'] {
    border-color: rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.04);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  native-active-subagents-strip {
    display: block;
    flex-shrink: 0;
  }
  .active-subagents-strip {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    background: rgba(16, 185, 129, 0.07);
    border-top: 1px solid rgba(16, 185, 129, 0.28);
    overflow-x: auto;
  }
  .active-subagents-heading {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    color: #34d399;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .active-subagents-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .active-subagent-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid rgba(16, 185, 129, 0.42);
    background: rgba(16, 185, 129, 0.12);
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.4;
    white-space: nowrap;
    max-width: 260px;
  }
  .active-subagent-label {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .active-subagent-elapsed {
    color: #6ee7b7;
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }
  .subagents-popover {
    margin: 6px 10px 0;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid #2e2e4f;
    background: ${unsafeCSS(colors.bgSurface)};
    display: flex;
    flex-direction: column;
    gap: 8px;
    flex-shrink: 0;
    max-height: 280px;
    overflow: hidden;
  }
  .subagents-popover-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .subagents-popover-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .subagents-popover-title {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .subagents-popover-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
    overflow-y: auto;
  }
  .subagent-popover-row {
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid #23233d;
    background: ${unsafeCSS(colors.bgCard)};
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .subagent-popover-row[data-status='running'] {
    border-color: rgba(16, 185, 129, 0.4);
  }
  .subagent-popover-main {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .subagent-popover-name {
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .subagent-status-badge {
    font-size: 11px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: 999px;
    white-space: nowrap;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .subagent-status-badge[data-tone='running'] {
    background: rgba(16, 185, 129, 0.16);
    color: #34d399;
    border: 1px solid rgba(16, 185, 129, 0.45);
  }
  .subagent-status-badge[data-tone='completed'] {
    background: rgba(255, 255, 255, 0.05);
    color: ${unsafeCSS(colors.textSecondary)};
    border: 1px solid rgba(255, 255, 255, 0.14);
  }
  .subagent-status-badge[data-tone='failed'] {
    background: rgba(239, 68, 68, 0.16);
    color: ${unsafeCSS(colors.statusFail)};
    border: 1px solid rgba(239, 68, 68, 0.45);
  }
  .subagent-popover-meta {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-variant-numeric: tabular-nums;
  }
  .subagent-popover-desc {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
`;
