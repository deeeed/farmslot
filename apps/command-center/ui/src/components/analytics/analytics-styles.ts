import { css, unsafeCSS } from 'lit';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

export const analyticsStyles = css`
  :host {
    display: block;
    height: 100%;
    overflow: auto;
    padding: ${unsafeCSS(spacing.lg)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    background: ${unsafeCSS(colors.bgBase)};
  }
  .header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    margin-bottom: ${unsafeCSS(spacing.md)};
    flex-wrap: wrap;
  }
  h2 {
    margin: 0 0 ${unsafeCSS(spacing.xs)} 0;
    font-size: ${unsafeCSS(fonts.sizeLg)};
  }
  .subtitle {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    max-width: 760px;
  }
  button {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    padding: 6px 10px;
    cursor: pointer;
  }
  button:hover {
    border-color: ${unsafeCSS(colors.accent)};
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
  }
  /* Filter rows — one-click pills per dimension so switching selection is a single tap. */
  .filters {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: ${unsafeCSS(spacing.md)};
    padding-bottom: ${unsafeCSS(spacing.sm)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
  }
  .filter-row {
    display: grid;
    grid-template-columns: 64px 1fr;
    align-items: start;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .filter-row .dim-label {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    padding-top: 5px;
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .pill {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 999px;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 3px 11px;
    cursor: pointer;
    transition:
      background 0.1s,
      color 0.1s,
      border-color 0.1s;
  }
  .pill:hover {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .pill.active {
    background: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.bgBase)};
    font-weight: 600;
  }
  .error {
    border: 1px solid ${unsafeCSS(colors.statusFail)};
    border-radius: 8px;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.statusFail)};
    background: ${unsafeCSS(colors.statusFail)}14;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .notice {
    border: 1px solid ${unsafeCSS(colors.accent)};
    border-radius: 8px;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}14;
    margin-bottom: ${unsafeCSS(spacing.md)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .empty {
    border: 1px dashed ${unsafeCSS(colors.bgCard)};
    border-radius: 8px;
    color: ${unsafeCSS(colors.textMuted)};
    padding: ${unsafeCSS(spacing.lg)};
    text-align: center;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
    gap: ${unsafeCSS(spacing.md)};
    transition: opacity 0.12s;
  }
  .grid.reloading {
    opacity: 0.55;
  }
  .card {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .card h3 {
    margin: 0 0 ${unsafeCSS(spacing.sm)} 0;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .bar-row {
    display: grid;
    grid-template-columns: 96px 1fr auto;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: 6px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .bar-track {
    position: relative;
    height: 14px;
    background: ${unsafeCSS(colors.bgBase)};
    border-radius: 4px;
    overflow: hidden;
  }
  .bar-fill {
    position: absolute;
    inset: 0 auto 0 0;
    background: ${unsafeCSS(colors.accent)};
    opacity: 0.55;
    border-radius: 4px;
  }
  .bar-fill.p90 {
    opacity: 0.25;
  }
  .bar-label {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .bar-stat {
    color: ${unsafeCSS(colors.textMuted)};
    white-space: nowrap;
  }
  .kv {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    gap: 6px;
    padding: 3px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 999px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .chip .v {
    color: ${unsafeCSS(colors.accent)};
    font-weight: 600;
  }
  .chip.fail .v {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .stat-line {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .muted {
    color: ${unsafeCSS(colors.textMuted)};
  }

  .tabs,
  .segmented {
    display: inline-flex;
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 8px;
    overflow: hidden;
  }
  .tabs button,
  .segmented button {
    border: none;
    border-radius: 0;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .tabs button.active,
  .segmented button.active {
    background: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .controls {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .control-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .control-row .dim-label {
    min-width: 56px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
  }
  input[type='date'],
  input[type='search'] {
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 6px;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    padding: 4px 6px;
    color-scheme: dark;
  }
  .summary {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    margin: 0 0 ${unsafeCSS(spacing.md)} 0;
  }
  .warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .small {
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .kpis {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: ${unsafeCSS(spacing.md)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .kpi {
    display: flex;
    flex-direction: column;
    gap: 4px;
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: 8px;
    background: ${unsafeCSS(colors.bgSurface)};
    padding: ${unsafeCSS(spacing.md)};
    min-width: 0;
  }
  .kpi strong {
    font-size: ${unsafeCSS(fonts.sizeXl)};
  }
  .kpi-label,
  .kpi-note {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .kpi-delta {
    color: ${unsafeCSS(colors.statusWarn)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .cost-grid {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.md)};
  }
  .cost-grid .wide {
    grid-column: 1 / -1;
  }
  @media (max-width: 900px) {
    .cost-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .card {
    min-width: 0;
  }
  .card-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .chart {
    width: 100%;
    height: auto;
    display: block;
  }
  .chart .axis {
    fill: ${unsafeCSS(colors.textSecondary)};
    font-size: 10px;
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .chart-empty {
    color: ${unsafeCSS(colors.textMuted)};
    padding: ${unsafeCSS(spacing.lg)};
    text-align: center;
  }
  .sparkline {
    width: 100%;
    height: 40px;
    display: block;
  }
  .legend-row {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.md)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .legend-row i,
  .legend-list i {
    display: inline-block;
    width: 10px;
    height: 10px;
    border-radius: 2px;
    margin-right: 4px;
  }
  .legend-list,
  .totals-list,
  .slices {
    list-style: none;
    padding: 0;
    margin: 0 0 ${unsafeCSS(spacing.md)} 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .legend-list li,
  .totals-list li {
    display: flex;
    gap: 6px;
    align-items: baseline;
    flex-wrap: wrap;
    padding: 3px 0;
  }
  .totals-list li span {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .share-bar {
    display: flex;
    height: 10px;
    border-radius: 5px;
    overflow: hidden;
    background: ${unsafeCSS(colors.bgBase)};
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .table-scroll {
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  th,
  td {
    text-align: left;
    padding: 5px 6px;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    white-space: nowrap;
  }
  th {
    color: ${unsafeCSS(colors.textSecondary)};
    font-weight: 500;
    text-transform: uppercase;
  }
  .num {
    text-align: right;
  }
  .value-bar {
    position: relative;
    min-width: 120px;
    height: 16px;
    background: ${unsafeCSS(colors.bgBase)};
    border-radius: 3px;
  }
  .value-bar span {
    position: absolute;
    inset: 0 auto 0 0;
    background: ${unsafeCSS(colors.accent)};
    opacity: 0.6;
    border-radius: 3px;
  }
  .value-bar em {
    position: relative;
    font-style: normal;
    padding-left: 4px;
  }
  .tag {
    border: 1px solid;
    border-radius: 999px;
    padding: 1px 6px;
  }
  button.link {
    background: none;
    border: none;
    padding: 0;
    color: ${unsafeCSS(colors.accentHover)};
    text-decoration: underline;
  }
  button.back {
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  a {
    color: ${unsafeCSS(colors.accentHover)};
  }
  .top-run {
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    padding: 4px 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .top-run summary {
    display: flex;
    gap: ${unsafeCSS(spacing.md)};
    align-items: baseline;
    flex-wrap: wrap;
    cursor: pointer;
  }
  .top-title {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .slices li {
    display: grid;
    grid-template-columns: 70px minmax(0, 1fr) auto auto auto;
    gap: 8px;
    padding: 3px 0 3px 16px;
    overflow-wrap: anywhere;
  }
  .reloading {
    opacity: 0.55;
  }
`;
