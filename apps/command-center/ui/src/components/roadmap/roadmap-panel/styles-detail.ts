import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../../styles/theme-tokens.js';

export const roadmapPanelDetailStyles = css`
  .promotion-spec {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    padding: ${unsafeCSS(spacing.md)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .promotion-review {
    border-color: ${unsafeCSS(colors.accent)}55;
    background: ${unsafeCSS(colors.accent)}0f;
  }
  .promotion-summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .promotion-draft-head {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: flex-start;
  }
  .path-panel {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)};
  }
  .backlog-cell {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
  }
  .delivery-links {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.xs)};
  }
  .delivery-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 2px 8px;
    color: ${unsafeCSS(colors.accent)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    text-decoration: none;
  }
  .delivery-link-inert {
    border-style: dashed;
    color: ${unsafeCSS(colors.textMuted)};
    cursor: default;
  }
  .delivery-link:hover {
    background: ${unsafeCSS(colors.accent)}14;
  }
  .delivery-link-kind {
    color: ${unsafeCSS(colors.textMuted)};
    text-transform: uppercase;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .delivery-findings {
    margin: 0;
    padding-left: ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.statusWarn)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    display: grid;
    gap: 4px;
  }
  .attachment-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .attachment-card {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)};
    text-align: left;
  }
  .attachment-card:hover {
    border-color: ${unsafeCSS(colors.accent)}66;
    background: ${unsafeCSS(colors.accent)}0d;
  }
  .attachment-card h3 {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .attachment-card p {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    overflow-wrap: anywhere;
  }
  .artifact-link {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.accent)};
    cursor: pointer;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    overflow-wrap: anywhere;
    padding: 6px 8px;
    text-align: left;
  }
  .artifact-link:hover {
    border-color: ${unsafeCSS(colors.accent)}66;
    background: ${unsafeCSS(colors.accent)}11;
  }
  .prompt-preview {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    line-height: 1.4;
    margin: 0;
    max-height: min(66vh, 760px);
    overflow: auto;
    padding: ${unsafeCSS(spacing.md)};
    white-space: pre-wrap;
  }
  .prompt-markdown {
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.55;
    max-height: min(66vh, 760px);
    overflow: auto;
    padding: ${unsafeCSS(spacing.lg)};
  }
  .prompt-markdown h1,
  .prompt-markdown h2,
  .prompt-markdown h3 {
    color: ${unsafeCSS(colors.textPrimary)};
    margin: 0 0 ${unsafeCSS(spacing.sm)};
  }
  .prompt-markdown p,
  .prompt-markdown ul,
  .prompt-markdown ol,
  .prompt-markdown pre {
    margin: 0 0 ${unsafeCSS(spacing.md)};
  }
  .prompt-markdown code,
  .prompt-markdown pre {
    font-family: ${unsafeCSS(fonts.mono)};
  }
  .prompt-markdown pre {
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.textMuted)}22;
    border-radius: ${unsafeCSS(radii.sm)};
    overflow: auto;
    padding: ${unsafeCSS(spacing.md)};
  }
  .artifact-header {
    min-width: 0;
  }
  .artifact-header h3,
  .artifact-header p {
    overflow-wrap: anywhere;
  }
  .artifact-toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    justify-content: flex-end;
    align-items: flex-start;
  }
  .artifact-mode {
    min-width: 210px;
  }
  .session-card {
    border: 1px solid ${unsafeCSS(colors.accent)}66;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.accent)}10;
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.md)};
  }
  .session-card header {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    align-items: flex-start;
  }
  .session-card code {
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    overflow-wrap: anywhere;
  }
  .draft-card-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: ${unsafeCSS(spacing.sm)};
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .draft-card {
    border: 1px solid ${unsafeCSS(colors.textMuted)}33;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    padding: ${unsafeCSS(spacing.md)};
  }
  .draft-card h3,
  .draft-card p {
    overflow-wrap: anywhere;
  }
  .draft-editor {
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
  }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: rgba(0, 0, 0, 0.72);
    display: grid;
    place-items: center;
    padding: ${unsafeCSS(spacing.xxl)};
  }
  .runner-modal {
    width: min(720px, 96vw);
    max-height: 88vh;
    overflow: auto;
    border: 1px solid ${unsafeCSS(colors.accent)}55;
    border-radius: ${unsafeCSS(radii.md)};
    background: ${unsafeCSS(colors.bgSurface)};
    display: grid;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.lg)};
  }
  .runner-modal header,
  .runner-modal footer {
    display: flex;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.md)};
    align-items: flex-start;
  }
  .runner-modal footer {
    align-items: center;
  }
  .artifact-modal {
    width: min(1280px, 98vw);
    max-height: 92vh;
  }
`;
