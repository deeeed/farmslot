import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { feedbackCandidateStyles } from '../shared/feedback-candidate-styles.js';

export const familyObservabilityLayoutStyles = css`
  :host {
    display: block;
    height: 100%;
    overflow: auto;
    padding: ${unsafeCSS(spacing.lg)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: ${unsafeCSS(fonts.mono)};
    box-sizing: border-box;
  }
  :host(.gate-maximized) {
    overflow: hidden;
  }
  .back {
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    font-size: 12px;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .topbar {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.lg)};
    align-items: flex-start;
    margin-bottom: ${unsafeCSS(spacing.lg)};
  }
  .eyebrow,
  .muted {
    color: ${unsafeCSS(colors.textMuted)};
  }
  h2 {
    margin: 4px 0 8px;
  }
  .summary {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
  }
  .top-actions {
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
  }
  .action-link,
  .action-btn {
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
    background: transparent;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 6px 10px;
    text-decoration: none;
    font-family: inherit;
    font-size: 12px;
  }
  .metrics-grid,
  .content-grid {
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
  }
  .metrics-grid {
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    margin-bottom: ${unsafeCSS(spacing.lg)};
  }
  .content-grid {
    grid-template-columns: 1.2fr 1fr;
    margin-bottom: ${unsafeCSS(spacing.lg)};
  }
  .content-grid.family-run-focus {
    grid-template-columns: minmax(300px, 0.55fr) minmax(0, 1.45fr);
    align-items: start;
  }
  .primary-run-selector {
    position: sticky;
    top: ${unsafeCSS(spacing.md)};
    max-height: calc(100vh - 140px);
    overflow: auto;
  }
  .selected-run-focus {
    min-width: 0;
  }
  .metric-card,
  .panel {
    background: ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.md)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
  }
  .metric-label,
  .panel-title,
  .report-label,
  .detail-title {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .retrospective-rail {
    border-color: ${unsafeCSS(colors.accent)}55;
    background: ${unsafeCSS(colors.accent)}08;
  }
  .retrospective-resolved {
    border-color: ${unsafeCSS(colors.textMuted)}33;
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .retro-resolved-head {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
    margin-bottom: ${unsafeCSS(spacing.xs)};
  }
  .retro-resolved-meta {
    margin-left: auto;
    font-size: 10px;
  }
  .retro-resolved-badge {
    display: inline-flex;
    align-items: center;
    border: 1px solid ${unsafeCSS(colors.textMuted)}55;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 2px 7px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: ${unsafeCSS(colors.textMuted)};
    background: ${unsafeCSS(colors.textMuted)}14;
  }
  .retro-resolved-badge.tone-positive {
    border-color: ${unsafeCSS(colors.statusOk)}66;
    color: ${unsafeCSS(colors.statusOk)};
    background: ${unsafeCSS(colors.statusOk)}16;
  }
  .retro-resolved-badge.tone-accent {
    border-color: ${unsafeCSS(colors.accent)}66;
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}16;
  }
  .retro-resolved-badge.tone-warning {
    border-color: ${unsafeCSS(colors.statusWarn)}66;
    color: ${unsafeCSS(colors.statusWarn)};
    background: ${unsafeCSS(colors.statusWarn)}16;
  }
  .retro-resolved-badge.tone-muted {
    border-color: ${unsafeCSS(colors.textMuted)}55;
    color: ${unsafeCSS(colors.textMuted)};
    background: ${unsafeCSS(colors.textMuted)}14;
  }
  .retro-what,
  .retro-copy,
  .retro-effect span {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    line-height: 1.45;
    white-space: pre-wrap;
  }
  .retro-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .retro-details {
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .retro-details summary {
    cursor: pointer;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
  }
  .retro-effects {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  ${feedbackCandidateStyles}
  .retro-effect {
    display: grid;
    gap: 3px;
  }
  .retro-action-row {
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .metric-value {
    margin-top: 4px;
    font-weight: 700;
    font-size: 13px;
  }
  .comparison-panel {
    margin-bottom: ${unsafeCSS(spacing.lg)};
    border-color: ${unsafeCSS(colors.accent)}44;
  }
  .comparison-head {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    align-items: flex-start;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .comparison-head-actions {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    justify-content: flex-end;
  }
  .comparison-subtitle {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    margin-top: 4px;
    line-height: 1.4;
  }
  .publish-gate-reopen-head {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }
  .publish-gate-reopen-actions {
    margin-left: auto;
    display: flex;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }
  .publish-gate-host {
    margin-top: ${unsafeCSS(spacing.sm)};
    height: min(82vh, 920px);
    min-height: 520px;
    overflow: auto;
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.md)};
  }
  .publish-gate-reopen.maximized {
    position: fixed;
    inset: 0;
    z-index: 1200;
    margin: 0;
    padding: ${unsafeCSS(spacing.md)};
    display: flex;
    flex-direction: column;
    background: ${unsafeCSS(colors.bgCard)};
    border: none;
    border-radius: 0;
  }
  .publish-gate-reopen.maximized .publish-gate-host {
    flex: 1;
    height: auto;
    min-height: 0;
  }
  .compare-tabs {
    display: flex;
    gap: 2px;
    border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}22;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .compare-tab {
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: inherit;
    font-size: 12px;
    padding: 6px 12px;
    cursor: pointer;
  }
  .compare-tab.active {
    color: ${unsafeCSS(colors.accent)};
    border-bottom-color: ${unsafeCSS(colors.accent)};
  }
  .compare-table-scroll {
    overflow-x: auto;
  }
  .compare-leaderboard,
  .compare-matrix,
  .compare-evidence {
    border-collapse: collapse;
    width: 100%;
    font-size: 11px;
  }
  .compare-leaderboard th,
  .compare-leaderboard td,
  .compare-matrix th,
  .compare-matrix td,
  .compare-evidence th,
  .compare-evidence td {
    border: 1px solid ${unsafeCSS(colors.textMuted)}1a;
    padding: 6px 9px;
    text-align: left;
    vertical-align: top;
  }
  .compare-leaderboard th,
  .compare-matrix th,
  .compare-evidence th {
    color: ${unsafeCSS(colors.textMuted)};
    font-weight: 600;
    white-space: nowrap;
  }
  .compare-leaderboard td.num,
  .compare-leaderboard th.num,
  .compare-matrix td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  th.sortable {
    cursor: pointer;
  }
  th.sorted {
    color: ${unsafeCSS(colors.accent)};
  }
  .sort-caret {
    margin-left: 3px;
  }
  .compare-leaderboard tbody tr {
    cursor: pointer;
  }
  .compare-leaderboard tbody tr:hover {
    background: ${unsafeCSS(colors.accent)}0c;
  }
  .compare-leaderboard tbody tr.selected,
  .compare-matrix th.run-head.selected {
    background: ${unsafeCSS(colors.accent)}1a;
  }
  td.winner {
    color: ${unsafeCSS(colors.statusOk)};
    font-weight: 700;
  }
  .winner-dot {
    margin-left: 4px;
    font-size: 8px;
    vertical-align: middle;
  }
  .rank {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .lane-label {
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .lane-sub {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    margin-top: 2px;
  }
  .compare-matrix td.metric-head,
  .compare-evidence td.metric-head {
    color: ${unsafeCSS(colors.textSecondary)};
    font-weight: 600;
    white-space: nowrap;
  }
  .compare-matrix th.run-head,
  .compare-evidence th.run-head {
    cursor: pointer;
    text-align: center;
  }
  .compare-section-label {
    color: ${unsafeCSS(colors.textSecondary)};
    font-weight: 600;
    font-size: 12px;
    margin: ${unsafeCSS(spacing.md)} 0 ${unsafeCSS(spacing.sm)};
  }
  .compare-gate-grid {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(280px, 1fr);
    gap: ${unsafeCSS(spacing.md)};
    overflow-x: auto;
  }
  .compare-gate-col.selected {
    outline: 1px solid ${unsafeCSS(colors.accent)};
    border-radius: 6px;
  }
  .compare-gate-col > .lane-label {
    font-weight: 600;
    margin-bottom: ${unsafeCSS(spacing.xs)};
  }
  .compare-evidence-hint {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    margin-bottom: ${unsafeCSS(spacing.sm)};
    line-height: 1.4;
  }
  .evidence-target {
    font-weight: 700;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  td.evidence-cell {
    text-align: center;
    padding: 4px;
  }
  td.evidence-cell.empty {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .evidence-thumb {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: 0;
    cursor: pointer;
    overflow: hidden;
    display: inline-flex;
    width: 120px;
    height: 76px;
    align-items: center;
    justify-content: center;
  }
  .evidence-thumb:hover {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .evidence-thumb img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  .evidence-video {
    color: ${unsafeCSS(colors.accent)};
    font-size: 22px;
  }
  td.overlay-cell {
    text-align: center;
  }
  .action-btn.small {
    padding: 4px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .uncompared-evidence {
    margin-top: ${unsafeCSS(spacing.md)};
    border-top: 1px solid ${unsafeCSS(colors.textMuted)}22;
    padding-top: ${unsafeCSS(spacing.sm)};
  }
  .uncompared-title {
    font-weight: 700;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
    margin-bottom: 2px;
  }
  .uncompared-run {
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .uncompared-thumbs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 4px;
  }
  .comparison-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
  }
  .comparison-card {
    text-align: left;
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: inherit;
    font-family: inherit;
    padding: ${unsafeCSS(spacing.sm)};
    cursor: pointer;
  }
  .comparison-card.selected {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}11;
  }
  .comparison-card.terminal-alert {
    border-color: var(--run-status-color);
    border-left: 3px solid var(--run-status-color);
    background: linear-gradient(90deg, var(--run-status-bg), ${unsafeCSS(colors.bgSurface)} 45%);
  }
  .comparison-card.terminal-alert.selected {
    border-color: ${unsafeCSS(colors.accent)};
    border-left-color: var(--run-status-color);
  }
  .comparison-card-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .comparison-label {
    font-weight: 700;
    font-size: 12px;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .comparison-meta {
    margin-top: 5px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }
  .comparison-output {
    margin-top: 8px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
    line-height: 1.35;
  }
  .comparison-facts {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 10px;
  }
  .comparison-facts span {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: 999px;
    padding: 2px 7px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }
  .comparison-preview {
    margin-top: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    line-height: 1.4;
    border-left: 2px solid ${unsafeCSS(colors.textMuted)}33;
    padding-left: 8px;
  }
  .comparison-actions {
    display: flex;
    gap: 10px;
    margin-top: 10px;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .comparison-actions a,
  .comparison-actions span {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
  }
  .output-compare-panel {
    margin-bottom: ${unsafeCSS(spacing.lg)};
    border-color: ${unsafeCSS(colors.accent)}55;
  }
  .output-compare-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(220px, 0.8fr) minmax(0, 1fr);
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .output-run-card,
  .output-delta-card {
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.md)};
    min-width: 0;
  }
  .output-delta-card {
    border-color: ${unsafeCSS(colors.accent)}44;
    background: ${unsafeCSS(colors.accent)}0d;
  }
  .output-run-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 12px;
    font-weight: 700;
  }
  .output-run-subtitle {
    margin-top: 4px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .output-metrics {
    display: grid;
    gap: 7px;
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .output-metric {
    display: grid;
    grid-template-columns: minmax(90px, auto) 1fr;
    gap: 4px 10px;
    align-items: baseline;
  }
  .output-metric span {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .output-metric strong {
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 12px;
    word-break: break-word;
  }
  .output-metric small {
    grid-column: 2;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }
  .output-note {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    line-height: 1.4;
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .eval-select {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    padding: 6px 8px;
    font-family: inherit;
    font-size: 11px;
  }
  .eval-package-table {
    display: grid;
    gap: 6px;
    overflow: auto;
  }
  .eval-package-row {
    display: grid;
    grid-template-columns: minmax(150px, 1fr) minmax(210px, 1.3fr) 110px 145px 160px 115px 80px;
    gap: 8px;
    align-items: start;
    min-width: 980px;
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: 12px;
  }
  .eval-package-head {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    border: 0;
    background: transparent;
    padding: 0;
  }
  .eval-package-row span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .eval-package-row small {
    display: block;
    margin-top: 4px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    line-height: 1.35;
  }
  .change-ledger {
    margin-bottom: ${unsafeCSS(spacing.lg)};
  }
  .raw-ledger-details {
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .raw-ledger-details summary {
    color: ${unsafeCSS(colors.textMuted)};
    cursor: pointer;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .iteration-summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .iteration-summary div {
    background: ${unsafeCSS(colors.accent)}0d;
    border: 1px solid ${unsafeCSS(colors.accent)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    display: grid;
    gap: 3px;
    padding: ${unsafeCSS(spacing.sm)};
  }
  .iteration-summary strong {
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 16px;
  }
  .iteration-summary small {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }
  .ledger-metrics {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .ledger-metrics div {
    display: flex;
    flex-direction: column;
    gap: 4px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)};
  }
  .ledger-metrics strong {
    font-size: 12px;
  }
  .ledger-entries {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .ledger-entry {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    background: ${unsafeCSS(colors.bgSurface)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: ${unsafeCSS(spacing.sm)};
  }
  .ledger-entry-main {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12px;
  }
  .ledger-entry-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 6px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }
  .diff-scope-chip {
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    padding: 2px 6px;
    white-space: nowrap;
  }
  .warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .token-panel {
    margin-bottom: ${unsafeCSS(spacing.lg)};
    border-color: ${unsafeCSS(colors.accent)}33;
  }
  .token-head {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    align-items: flex-start;
    margin-bottom: ${unsafeCSS(spacing.md)};
    flex-wrap: wrap;
  }
  .token-controls {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .token-toggle-row {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: center;
  }
  .token-toggle-label {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    min-width: 64px;
  }
  .token-toggle-group {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .token-toggle {
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    border-radius: 999px;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: inherit;
    font-size: 11px;
    padding: 4px 10px;
    cursor: pointer;
  }
  .token-toggle.active {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}12;
  }
  .token-section-hint {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    line-height: 1.4;
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .token-grid-run {
    grid-template-columns: minmax(0, 1.2fr) minmax(220px, 0.8fr);
  }
  .token-context-grid {
    display: grid;
    gap: 8px;
    font-size: 11px;
  }
  .token-context-grid div {
    display: grid;
    gap: 2px;
  }
  .token-context-grid .muted {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .token-context-grid strong {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .token-subtitle {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
    margin-top: 4px;
    line-height: 1.4;
    height: 62px;
    overflow: auto;
  }
  .token-totals {
    display: flex;
    gap: ${unsafeCSS(spacing.lg)};
    align-items: flex-end;
  }
  .token-totals div {
    display: grid;
    gap: 2px;
    text-align: right;
    width: 132px;
  }
  .token-total-label {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .token-totals strong {
    font-size: 18px;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .token-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr);
    gap: ${unsafeCSS(spacing.md)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .token-section-title {
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: ${unsafeCSS(spacing.sm)};
  }
  .token-empty {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 12px;
    padding: ${unsafeCSS(spacing.sm)} 0;
  }
  .token-chart-wrap {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .token-chart {
    width: 100%;
    height: auto;
    display: block;
  }
  .token-growth-frame {
    position: relative;
    height: 220px;
  }
  .token-data-hint {
    height: 3em;
    overflow: auto;
  }
  .token-growth-frame .token-chart {
    height: 220px;
  }
  .token-growth-empty {
    position: absolute;
    inset: 80px 20px auto 70px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
  }
  .token-usage-point {
    fill: ${unsafeCSS(colors.accent)};
  }
  .token-table-frame {
    overflow: auto;
    scrollbar-gutter: stable;
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .token-breakdown-frame {
    height: 180px;
  }
  .token-session-frame {
    height: 300px;
  }
  .token-round-frame {
    height: 240px;
  }
  .token-table-frame thead {
    position: sticky;
    top: 0;
    background: ${unsafeCSS(colors.bgCard)};
    z-index: 1;
  }
  .token-session-table {
    min-width: 850px;
  }
  .token-session-table td:last-child {
    min-width: 160px;
    max-width: 320px;
    overflow-wrap: anywhere;
  }
  .token-session-link {
    color: ${unsafeCSS(colors.accent)};
    border: 0;
    background: transparent;
    font: inherit;
    cursor: pointer;
    padding: 2px;
  }
  .token-grid-line {
    stroke: ${unsafeCSS(colors.textMuted)}22;
    stroke-width: 1;
  }
  .token-line {
    fill: none;
    stroke: ${unsafeCSS(colors.accent)};
    stroke-width: 2;
  }
  .token-point circle {
    fill: ${unsafeCSS(colors.bgCard)};
    stroke: ${unsafeCSS(colors.accent)};
    stroke-width: 2;
    cursor: pointer;
  }
  .token-point.selected circle {
    fill: ${unsafeCSS(colors.accent)};
  }
  .token-chart-legend,
  .token-legend-inline {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .token-legend-item {
    display: inline-flex;
    gap: 6px;
    align-items: center;
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: 999px;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: inherit;
    font-size: 10px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .token-legend-item.selected {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
  }
  .token-legend-cum {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .token-axis-label {
    fill: ${unsafeCSS(colors.textMuted)};
    font-size: 9px;
    font-family: inherit;
  }
  .token-missing-runs {
    margin-bottom: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)};
    border: 1px solid ${unsafeCSS(colors.statusWarn)}44;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.statusWarn)}0d;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
    line-height: 1.45;
  }
  .token-legend-inline {
    margin-bottom: ${unsafeCSS(spacing.sm)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }
  .token-legend-inline .swatch {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    margin-right: 4px;
    vertical-align: middle;
  }
  .token-legend-inline .swatch.input {
    background: #6366f1;
  }
  .token-legend-inline .swatch.output {
    background: #22c55e;
  }
  .token-legend-inline .swatch.cache {
    background: #f59e0b;
  }
  .token-model-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 11px;
  }
  .token-model-table th,
  .token-model-table td {
    border: 1px solid ${unsafeCSS(colors.textMuted)}1a;
    padding: 6px 8px;
    text-align: left;
    vertical-align: middle;
  }
  .token-model-table th.num,
  .token-model-table td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .token-model-table th {
    color: ${unsafeCSS(colors.textMuted)};
    font-weight: 600;
  }
  @media (max-width: 960px) {
    .token-grid {
      grid-template-columns: 1fr;
    }
  }
`;
