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
    flex-direction: column;
    padding: 5px 10px;
    background: rgba(16, 185, 129, 0.06);
    border-top: 1px solid rgba(16, 185, 129, 0.28);
  }
  .active-subagents-rows {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .active-subagent-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    padding: 2px 6px;
    border-radius: 5px;
    border: 1px solid transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.4;
    text-align: left;
    min-width: 0;
  }
  .active-subagent-row:hover {
    border-color: rgba(16, 185, 129, 0.35);
    background: rgba(16, 185, 129, 0.1);
  }
  .active-subagent-row-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }
  .active-subagent-label {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .active-subagent-model {
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
    flex-shrink: 0;
  }
  .active-subagent-row-right {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .active-subagent-activity {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .active-subagent-elapsed {
    color: #6ee7b7;
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }
  .active-subagent-overflow {
    align-self: flex-start;
    padding: 1px 6px;
    border: 0;
    background: transparent;
    color: #34d399;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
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
    position: relative;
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
  .subagent-popover-open {
    position: absolute;
    inset: 0;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: pointer;
  }
  .subagent-popover-open:hover,
  .subagent-popover-open:focus-visible {
    background: rgba(255, 255, 255, 0.04);
  }
  native-subagent-switcher {
    display: block;
    flex-shrink: 0;
  }
  .subagent-switcher {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    overflow-x: auto;
  }
  .subagent-switcher-chips {
    display: flex;
    gap: 6px;
    min-width: 0;
  }
  .subagent-switch-chip,
  .subagent-back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
    flex-shrink: 0;
  }
  .subagent-switch-chip {
    max-width: 240px;
    border-color: rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.04);
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .subagent-switch-chip[aria-selected='true'] {
    border-color: rgba(16, 185, 129, 0.55);
    background: rgba(16, 185, 129, 0.14);
    color: #34d399;
  }
  .subagent-switch-chip[data-status='running'] {
    border-color: rgba(16, 185, 129, 0.45);
    color: #34d399;
    font-weight: 600;
  }
  .subagent-switch-chip[data-status='completed'],
  .subagent-switch-chip[data-status='failed'] {
    opacity: 0.6;
  }
  .subagent-switch-chip[data-status='failed'] .subagent-switch-label {
    color: #f87171;
    text-decoration: line-through;
  }
  .subagent-switch-chip[aria-selected='true'] {
    opacity: 1;
  }
  .subagent-switcher-count {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
  }
  .subagent-switcher-count[data-running='true'] {
    color: #34d399;
    font-weight: 600;
  }
  .subagent-switch-label {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .subagent-switch-elapsed {
    opacity: 0.7;
    font-variant-numeric: tabular-nums;
  }
  native-subagent-timeline {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }
`;
