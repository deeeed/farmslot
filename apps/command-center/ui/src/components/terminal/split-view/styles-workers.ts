import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const splitViewWorkerStyles = css`
  .worker-panel {
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgBase)};
    border-bottom: 1px solid #1e1e36;
    flex-shrink: 0;
  }

  .sessions-bar {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    min-height: 38px;
    padding: 5px ${unsafeCSS(spacing.lg)};
    flex-wrap: wrap;
  }

  .sessions-catalog-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid #262642;
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textPrimary)};
    cursor: pointer;
    flex-shrink: 0;
    line-height: 1.2;
  }

  .sessions-catalog-toggle:hover {
    border-color: ${unsafeCSS(colors.accent)}88;
    background: ${unsafeCSS(colors.bgCardHover)};
  }

  .sessions-toggle-caret {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
    width: 10px;
    text-align: center;
  }

  .worker-panel-title {
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-transform: uppercase;
    letter-spacing: 0.5px;
    white-space: nowrap;
  }

  .worker-search {
    flex: 1 1 200px;
    min-width: 150px;
    max-width: 420px;
    height: 28px;
    padding: 3px 9px;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    outline: none;
  }

  .worker-search:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }

  .sessions-health-chips {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    flex-wrap: wrap;
  }

  .sessions-status-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.2;
    white-space: nowrap;
  }

  button.sessions-status-chip {
    cursor: pointer;
  }

  .sessions-status-chip.needs-input {
    border-color: ${unsafeCSS(colors.statusFail)}88;
    background: ${unsafeCSS(colors.statusFail)}1a;
    color: #ff8a8a;
  }

  .sessions-status-chip.needs-input:hover,
  .sessions-status-chip.needs-input.active {
    border-color: ${unsafeCSS(colors.statusFail)};
    background: ${unsafeCSS(colors.statusFail)}30;
    color: #fff;
  }

  .sessions-status-chip.stalled {
    border-color: ${unsafeCSS(colors.statusWarn)}88;
    background: ${unsafeCSS(colors.statusWarn)}18;
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .sessions-status-chip.stalled:hover,
  .sessions-status-chip.stalled.active {
    border-color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}30;
    color: #fff;
  }

  .sessions-status-chip.error {
    border-color: ${unsafeCSS(colors.statusWarn)}88;
    background: ${unsafeCSS(colors.statusWarn)}18;
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .sessions-status-chip.error:hover {
    border-color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}2e;
    color: #fff;
  }

  .sessions-status-chip.running {
    border-color: ${unsafeCSS(colors.statusOk)}66;
    background: ${unsafeCSS(colors.statusOk)}14;
    color: ${unsafeCSS(colors.statusOk)};
  }

  .sessions-status-chip.running:hover,
  .sessions-status-chip.running.active {
    border-color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.statusOk)}30;
    color: #fff;
  }

  .sessions-status-chip.active-state {
    border-color: ${unsafeCSS(colors.accentHover)}66;
    background: ${unsafeCSS(colors.accentHover)}14;
    color: ${unsafeCSS(colors.accentHover)};
  }

  .sessions-status-chip.active-state:hover,
  .sessions-status-chip.active-state.active {
    border-color: ${unsafeCSS(colors.accentHover)};
    background: ${unsafeCSS(colors.accentHover)}30;
    color: #fff;
  }

  .sessions-status-chip.idle {
    border-color: ${unsafeCSS(colors.textSecondary)}66;
    background: ${unsafeCSS(colors.textSecondary)}14;
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .sessions-status-chip.idle:hover,
  .sessions-status-chip.idle.active {
    border-color: ${unsafeCSS(colors.textSecondary)};
    background: ${unsafeCSS(colors.textSecondary)}30;
    color: #fff;
  }

  .attention-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .attention-dot.needs-input {
    background: ${unsafeCSS(colors.statusFail)};
    box-shadow: 0 0 0 2px ${unsafeCSS(colors.statusFail)}33;
    animation: sessions-attention-pulse 2s ease-in-out infinite;
  }

  .attention-dot.stalled {
    background: ${unsafeCSS(colors.statusWarn)};
  }

  .attention-dot.working,
  .attention-dot.running {
    background: ${unsafeCSS(colors.statusOk)};
  }

  .attention-dot.active-state {
    background: ${unsafeCSS(colors.accentHover)};
  }

  .attention-dot.idle {
    background: ${unsafeCSS(colors.textSecondary)};
  }

  .sessions-alert-strip {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 ${unsafeCSS(spacing.lg)} 6px;
    overflow-x: auto;
    white-space: nowrap;
    scrollbar-width: thin;
  }

  .sessions-alert-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2a2a44;
    background: ${unsafeCSS(colors.bgSurface)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
    flex-shrink: 0;
  }

  .sessions-alert-chip.needs-input {
    border-color: ${unsafeCSS(colors.statusFail)}88;
    background: ${unsafeCSS(colors.statusFail)}16;
    color: #ff9c9c;
  }

  .sessions-alert-chip.needs-input:hover {
    border-color: ${unsafeCSS(colors.statusFail)};
    background: ${unsafeCSS(colors.statusFail)}2b;
    color: #fff;
  }

  .sessions-alert-chip.stalled {
    border-color: ${unsafeCSS(colors.statusWarn)}88;
    background: ${unsafeCSS(colors.statusWarn)}14;
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .sessions-alert-chip.stalled:hover {
    border-color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}2a;
    color: #fff;
  }

  .sessions-drawer {
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.sm)};
    padding: 0 ${unsafeCSS(spacing.lg)} ${unsafeCSS(spacing.md)};
  }

  .worker-filter-row {
    display: flex;
    gap: 4px;
    align-items: center;
    flex-wrap: wrap;
  }

  .worker-filter-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    border: 1px solid #1e1e36;
    border-radius: ${unsafeCSS(radii.sm)};
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 3px ${unsafeCSS(spacing.md)};
  }

  .worker-filter-btn.active {
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}66;
  }

  .worker-filter-btn.attention {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}55;
  }

  .worker-filter-btn.attention.active {
    background: ${unsafeCSS(colors.statusWarn)}26;
    color: #fff;
    border-color: ${unsafeCSS(colors.statusWarn)};
  }

  .worker-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    max-height: min(260px, 34vh);
    overflow-y: auto;
    overflow-x: hidden;
  }

  .worker-chip-actions {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .worker-chip-btn.danger {
    color: ${unsafeCSS(colors.statusFail)};
  }

  .worker-chip-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .worker-empty {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 12px;
    padding: 8px;
  }

  .worker-chip {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.md)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .worker-chip.live {
    border-color: ${unsafeCSS(colors.statusOk)}55;
  }

  .worker-chip.needs-attention {
    border-color: ${unsafeCSS(colors.statusFail)}aa;
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.statusFail)}28;
  }

  .worker-chip.attention-stalled {
    border-color: ${unsafeCSS(colors.statusWarn)}aa;
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.statusWarn)}22;
  }

  .worker-chip.stale {
    opacity: 0.7;
  }

  .worker-chip.copilot-pinned {
    border-color: ${unsafeCSS(colors.accent)}88;
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.accent)}22;
  }

  .card-attention-badge {
    display: inline-flex;
    align-items: center;
    margin-left: 6px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 600;
    vertical-align: middle;
  }

  .card-attention-badge.needs-input {
    background: ${unsafeCSS(colors.statusFail)}22;
    color: #ff8a8a;
    border: 1px solid ${unsafeCSS(colors.statusFail)}66;
  }

  .card-attention-badge.stalled {
    background: ${unsafeCSS(colors.statusWarn)}20;
    color: ${unsafeCSS(colors.statusWarn)};
    border: 1px solid ${unsafeCSS(colors.statusWarn)}66;
  }

  .session-kind-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid #2a2a44;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.4px;
  }

  .session-kind-badge.copilot {
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}14;
  }

  .session-kind-badge.native {
    border-color: ${unsafeCSS(colors.statusOk)}55;
    color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.statusOk)}12;
  }

  .session-kind-badge.run {
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}14;
  }

  .worker-chip-title {
    color: ${unsafeCSS(colors.textPrimary)};
    min-width: 0;
    overflow-wrap: anywhere;
    line-height: 1.4;
  }

  .worker-chip-meta {
    color: ${unsafeCSS(colors.textMuted)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    grid-column: 1 / -1;
  }

  .worker-chip-btn {
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    border: 1px solid #2a2a44;
    border-radius: ${unsafeCSS(radii.sm)};
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 2px 6px;
  }

  .worker-chip-btn:hover,
  .worker-chip-btn.active {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}66;
    background: ${unsafeCSS(colors.accent)}12;
  }

  .worker-chip-btn.pinned {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    background: ${unsafeCSS(colors.statusWarn)}12;
  }

  .worker-error {
    color: ${unsafeCSS(colors.statusWarn)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  @keyframes sessions-attention-pulse {
    0%,
    100% {
      opacity: 1;
      transform: scale(1);
    }
    50% {
      opacity: 0.55;
      transform: scale(0.9);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .attention-dot.needs-input {
      animation: none;
    }
  }
`;
