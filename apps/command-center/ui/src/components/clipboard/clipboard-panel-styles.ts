import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export const clipboardPanelStyles = css`
  :host {
    display: flex;
    flex-direction: column;
    flex: 1;
    height: 100%;
    min-height: 0;
    color: ${unsafeCSS(colors.textPrimary)};
    font-family: inherit;
  }
  .shell {
    display: grid;
    grid-template-columns: minmax(300px, 380px) 1fr;
    grid-template-rows: minmax(0, 1fr);
    gap: 0;
    flex: 1;
    min-height: 0;
  }
  @media (max-width: 900px) {
    .shell {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: minmax(220px, 42%) 1fr;
    }
  }
  .list-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .toolbar {
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.md)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .toolbar-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .heading {
    flex: 1;
    margin: 0;
    font-size: 14px;
    font-weight: 700;
  }
  .count {
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .search {
    width: 100%;
    box-sizing: border-box;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 6px 10px;
    font-size: 12px;
    outline: none;
  }
  .search:focus {
    border-color: ${unsafeCSS(colors.accent)};
  }
  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pill {
    appearance: none;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 3px 8px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .pill.active {
    background: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
    color: #0b0e14;
  }
  .pill.source.active {
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 20%, transparent);
    color: ${unsafeCSS(colors.accentHover)};
  }
  .list {
    flex: 1;
    overflow-y: auto;
    padding: ${unsafeCSS(spacing.sm)};
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .item {
    text-align: left;
    width: 100%;
    appearance: none;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    cursor: pointer;
  }
  .item:hover {
    border-color: ${unsafeCSS(colors.textMuted)};
  }
  .item.selected {
    border-color: ${unsafeCSS(colors.accent)};
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 10%, ${unsafeCSS(colors.bgCard)});
  }
  .item-top {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .badge {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.05em;
    padding: 2px 6px;
    border-radius: 4px;
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 18%, transparent);
    color: ${unsafeCSS(colors.accentHover)};
    border: 1px solid color-mix(in srgb, ${unsafeCSS(colors.accent)} 40%, transparent);
    flex-shrink: 0;
  }
  .item-title {
    font-size: 13px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }
  .item-meta {
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .tag {
    font-size: 10px;
    color: ${unsafeCSS(colors.textSecondary)};
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 999px;
    padding: 1px 6px;
  }
  .preview-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: ${unsafeCSS(colors.bgBase)};
  }
  .preview-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
    background: ${unsafeCSS(colors.bgSurface)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }
  .preview-title-wrap {
    flex: 1;
    min-width: 180px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .preview-title {
    font-size: 14px;
    font-weight: 700;
  }
  .preview-meta {
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .btn {
    appearance: none;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    border-radius: ${unsafeCSS(radii.sm)};
    padding: 6px 10px;
    font-size: 12px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
  }
  .btn.primary {
    background: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
    color: #0b0e14;
  }
  .frame {
    flex: 1;
    width: 100%;
    border: 0;
    background: #ffffff;
  }
  .frame-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 12px;
  }
  .img-preview {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    overflow: auto;
  }
  .img-preview img {
    max-width: 100%;
    max-height: 100%;
    border-radius: 8px;
  }
  .text-preview {
    flex: 1;
    overflow: auto;
    padding: 20px;
  }
  .text-pre {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 13px;
    line-height: 1.55;
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: 16px;
  }
  .empty {
    padding: 28px 20px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 13px;
    line-height: 1.5;
  }
  .error {
    padding: 12px 16px;
    color: ${unsafeCSS(colors.statusFail)};
    font-size: 12px;
  }
  .frame-blocked {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
    padding: 28px 24px;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 13px;
    line-height: 1.5;
  }
`;
