import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const workGraphSwimlanesStyles = css`
  .swimlanes-card {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.lg)};
    background: #080d18;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    min-height: 0;
    overflow: hidden;
  }

  .swimlanes-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    background: #0b1220;
  }

  .swimlanes-banner-err {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    margin: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)} 0;
    padding: 7px 10px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid ${unsafeCSS(colors.statusFail)}88;
    background: ${unsafeCSS(colors.statusFail)}16;
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
  }

  .swimlanes-scroll {
    min-height: 0;
    overflow: auto;
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
    display: grid;
    align-content: start;
    gap: ${unsafeCSS(spacing.md)};
    background:
      radial-gradient(circle at 1px 1px, rgba(148, 163, 184, 0.1) 1px, transparent 0) 0 0 / 22px
        22px,
      #050816;
  }

  .swimlane-row {
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    background: #0a1020;
    display: grid;
    grid-template-columns: 184px minmax(0, 1fr);
    min-height: 112px;
    transition:
      border-color 120ms ease,
      background 120ms ease;
  }

  .swimlane-row.auto-lane {
    border-style: dashed;
    border-color: ${unsafeCSS(colors.accent)}55;
    background: #091224;
  }

  .swimlane-row.drop-active {
    border-color: ${unsafeCSS(colors.accent)};
    background: #0f1b33;
    box-shadow: inset 0 0 0 1px ${unsafeCSS(colors.accent)}66;
  }

  @media (max-width: 820px) {
    .swimlane-row {
      grid-template-columns: 1fr;
    }
  }

  .swimlane-head {
    padding: ${unsafeCSS(spacing.md)};
    border-right: 1px solid ${unsafeCSS(colors.bgCard)};
    background: #0d1527;
    display: grid;
    align-content: start;
    gap: 5px;
  }

  .swimlane-name {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 800;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow-wrap: anywhere;
  }

  .swimlane-sub {
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.35;
  }

  .swimlane-occ {
    display: inline-flex;
    align-items: center;
    justify-self: start;
    gap: 5px;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .swimlane-occ.ready {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: ${unsafeCSS(colors.statusOk)}55;
  }

  .swimlane-occ.busy,
  .swimlane-occ.warn {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}55;
  }

  .swimlane-track {
    display: flex;
    align-items: stretch;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    overflow-x: auto;
    min-height: 100px;
  }

  .swimlane-empty {
    display: flex;
    align-items: center;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    padding: 8px;
  }

  .swimlane-card {
    flex: 0 0 256px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    background: #0f172a;
    padding: 9px 10px;
    display: grid;
    align-content: space-between;
    gap: 7px;
    cursor: grab;
    transition:
      border-color 120ms ease,
      transform 120ms ease,
      box-shadow 120ms ease;
  }

  .swimlane-card.non-draggable {
    cursor: pointer;
    border-style: dashed;
    background: #171123;
  }

  .swimlane-card:hover {
    border-color: ${unsafeCSS(colors.accent)}88;
  }

  .swimlane-card.selected {
    border-color: ${unsafeCSS(colors.accent)};
    box-shadow: 0 0 0 1px ${unsafeCSS(colors.accent)}77;
    background: #131f37;
  }

  .swimlane-card.dragging {
    opacity: 0.48;
  }

  .swimlane-card-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 6px;
  }

  .swimlane-card-title {
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 800;
    color: ${unsafeCSS(colors.textPrimary)};
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .swimlane-card-ref {
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
  }

  .swimlane-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
  }

  .sl-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
    white-space: nowrap;
  }

  .sl-pill.flow {
    color: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)}55;
  }

  .sl-pill.dep {
    color: #93c5fd;
    border-color: #3b82f655;
    background: #1e3a8a26;
    max-width: 224px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sl-pill.tone-running,
  .sl-pill.tone-queued,
  .sl-pill.tone-waiting {
    color: ${unsafeCSS(colors.statusWarn)};
    border-color: ${unsafeCSS(colors.statusWarn)}55;
  }

  .sl-pill.tone-done,
  .sl-pill.tone-ready {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: ${unsafeCSS(colors.statusOk)}55;
  }

  .sl-pill.tone-parked,
  .sl-pill.tone-restore {
    color: #38bdf8;
    border-color: #38bdf866;
    background: #0c4a6e33;
  }

  .sl-pill.tone-attention,
  .sl-pill.tone-failed {
    color: ${unsafeCSS(colors.statusFail)};
    border-color: ${unsafeCSS(colors.statusFail)}66;
  }

  .stack-dropzone {
    border: 1px dashed ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 3px 6px;
    font-size: 10px;
    color: ${unsafeCSS(colors.textMuted)};
    text-align: center;
    transition:
      border-color 120ms ease,
      background 120ms ease,
      color 120ms ease;
  }

  .stack-dropzone.active {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}22;
    color: ${unsafeCSS(colors.accent)};
    font-weight: 800;
  }

  .swimlane-card-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    padding-top: 4px;
    border-top: 1px solid ${unsafeCSS(colors.bgCard)};
  }

  .sl-ctrl-btn {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
    padding: 2px 6px;
    font: inherit;
    font-size: 10px;
    font-weight: 700;
    cursor: pointer;
  }

  .sl-ctrl-btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .sl-ctrl-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .sl-ctrl-select {
    min-width: 0;
    max-width: 112px;
    padding: 2px 5px;
    font-size: 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }

  .sl-quick-edge {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 4px;
    padding-top: 4px;
  }

  .parked-tray {
    border-top: 1px solid ${unsafeCSS(colors.bgCard)};
    background: linear-gradient(180deg, #0b1426 0%, #09101d 100%);
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.lg)};
    display: grid;
    gap: 6px;
  }

  .parked-tray-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 800;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .parked-tray-items {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .parked-tray-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px;
    border-radius: 999px;
    border: 1px solid #38bdf855;
    background: #0c4a6e28;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
  }

  .parked-tray-pill:hover {
    border-color: #38bdf8;
    background: #0c4a6e44;
  }

  .parked-tray-status {
    font-size: 10px;
    font-weight: 800;
    color: #38bdf8;
  }

  .parked-tray-status.restore {
    color: ${unsafeCSS(colors.statusWarn)};
  }

  .parked-tray-status.decision {
    color: ${unsafeCSS(colors.statusFail)};
  }
`;
