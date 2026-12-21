import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const fleetHealthOverviewStyles = css`
  :host {
    display: block;
    margin-bottom: ${unsafeCSS(spacing.xl)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.5;
  }
  h2,
  h3 {
    margin: 0;
    font-size: ${unsafeCSS(fonts.sizeLg)};
  }
  h3 {
    font-size: ${unsafeCSS(fonts.sizeMd)};
  }
  header,
  .filters,
  .title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
  }
  header {
    justify-content: space-between;
  }
  header,
  .filters,
  .card,
  .incidents {
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  button {
    min-height: 32px;
    padding: 4px 12px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    font: inherit;
    cursor: pointer;
  }
  button[aria-pressed='true'],
  button.primary {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .card,
  .incidents {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-left-width: 4px;
    border-radius: ${unsafeCSS(radii.lg)};
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .incidents,
  .gateway,
  .body {
    padding: ${unsafeCSS(spacing.lg)};
  }
  .body {
    padding-top: 0;
  }
  .card.healthy {
    border-left-color: ${unsafeCSS(colors.statusOk)};
  }
  .card.warning {
    border-left-color: ${unsafeCSS(colors.statusWarn)};
  }
  .card.degraded,
  .card.offline {
    border-left-color: ${unsafeCSS(colors.statusFail)};
  }
  button.title {
    width: 100%;
    min-height: 44px;
    padding: ${unsafeCSS(spacing.lg)};
    border: 0;
    background: none;
    color: ${unsafeCSS(colors.textPrimary)};
    text-align: left;
  }
  .grow {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .muted {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .healthy > .severity,
  .ok {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .warning > .severity,
  .warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .degraded > .severity,
  .offline > .severity,
  .fail {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .unknown {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .severity {
    font-weight: 700;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .fact,
  .incident {
    display: grid;
    grid-template-columns: 72px 180px minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.sm)} 0;
    overflow-wrap: anywhere;
  }
  .incident {
    grid-template-columns: 200px minmax(0, 1fr);
  }
  .command {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    margin: ${unsafeCSS(spacing.md)} 0;
  }
  code {
    padding: 4px 8px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    overflow-wrap: anywhere;
  }
  @media (max-width: 600px) {
    .fact,
    .incident {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .fact > :last-child,
    .incident > :last-child {
      grid-column: 1 / -1;
    }
  }
`;
