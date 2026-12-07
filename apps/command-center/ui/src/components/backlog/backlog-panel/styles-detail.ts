import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const backlogDetailStyles = css`
  .compact-row.has-error {
    border-left: 2px solid ${unsafeCSS(colors.statusFail)};
    padding-left: 6px;
  }
  .compact-row .title {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 500;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .activity-link {
    align-items: center;
    color: ${unsafeCSS(colors.textSecondary)};
    display: flex;
    gap: 6px;
    min-width: 0;
    text-decoration: none;
  }
  .activity-link:hover {
    color: ${unsafeCSS(colors.accent)};
  }
  .activity-slot {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .no-activity {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .updated-cell {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .title {
    font-weight: 700;
  }
  /* The id people actually say out loud (MANUAL-000055, TAT-1234). Monospace
     and dimmed so it reads as an identifier without competing with the title. */
  .item-ref {
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    white-space: nowrap;
  }
  .badge.failed,
  .error {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .badge-link {
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    border-radius: 999px;
    color: ${unsafeCSS(colors.textPrimary)};
    display: inline-flex;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1;
    padding: 4px 8px;
    text-decoration: none;
    width: fit-content;
  }
  .badge-link:hover {
    background: ${unsafeCSS(colors.accent)}22;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .action-state {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textSecondary)};
    display: inline-flex;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1;
    padding: 8px 10px;
  }
  .action-state.ready {
    border-color: ${unsafeCSS(colors.statusOk)}66;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .message {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .empty {
    color: ${unsafeCSS(colors.textMuted)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .list-panel {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
  }
  .backlog-browser {
    display: contents;
  }
  .detail-panel {
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    min-height: 0;
    min-width: 0;
    overflow: auto;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
  }
  .detail-panel > * {
    flex: 0 0 auto;
    min-height: 0;
  }
  .detail-panel.empty-detail {
    border-color: ${unsafeCSS(colors.textMuted)}22;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .detail-top {
    display: block;
  }
  .detail-title-row {
    align-items: flex-start;
    display: flex;
    gap: 8px;
    justify-content: space-between;
  }
  .detail-top h2 {
    flex: 1 1 auto;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.35;
    margin: 0;
    min-width: 0;
  }
  .detail-meta {
    line-height: 1.35;
    margin: 4px 0 0;
  }
  .detail-badges {
    align-items: center;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 6px;
  }
  .detail-badges .badge {
    display: inline-flex;
    align-items: center;
    flex: 0 0 auto;
    line-height: 1.2;
    white-space: nowrap;
  }
  .detail-badges .badge-link {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 2px 7px;
  }
  .detail-cleanup {
    align-items: center;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    justify-content: space-between;
    padding: 6px 8px;
  }
  .detail-cleanup .actions {
    margin-left: auto;
  }
  .detail-panel button {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 4px 8px;
  }
  .detail-panel button.primary-action {
    padding: 4px 10px;
  }
  .detail-panel button.confirming {
    background: ${unsafeCSS(colors.statusWarn)}22;
    border-color: ${unsafeCSS(colors.statusWarn)};
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .detail-panel button.danger.confirming {
    background: ${unsafeCSS(colors.statusFail)}22;
    border-color: ${unsafeCSS(colors.statusFail)};
    color: ${unsafeCSS(colors.statusFail)};
  }
  .detail-panel .actions {
    gap: 4px;
  }
  .detail-panel .spec-attachment {
    padding: 6px 8px;
  }
  .detail-panel .dispatch-config-summary {
    gap: 6px;
    padding: 6px 8px;
  }
  .detail-panel .notes-view {
    min-height: 48px;
    padding: 8px;
  }
  .detail-panel header,
  .detail-toolbar {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: flex-start;
  }
  .notes-view {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    line-height: 1.4;
    margin: 0;
    min-height: 70px;
    padding: ${unsafeCSS(spacing.md)};
    white-space: pre-wrap;
  }
  .create-panel {
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgCard)};
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .create-panel header {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    align-items: flex-start;
  }
  .create-panel form {
    padding: 0;
  }
  .create-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: ${unsafeCSS(spacing.md)};
    align-items: start;
  }
  .wide {
    grid-column: 1 / -1;
  }
  .span-2 {
    grid-column: span 2;
  }
  .notes-field textarea {
    min-height: 180px;
  }
  @media (max-width: 860px) {
    .filter-toolbar {
      position: static;
    }
    .create-grid {
      grid-template-columns: 1fr;
    }
    .span-2 {
      grid-column: 1 / -1;
    }
  }
`;
