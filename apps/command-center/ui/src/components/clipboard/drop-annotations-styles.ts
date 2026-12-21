import { css, unsafeCSS } from 'lit';

import { colors, radii } from '../../styles/theme-tokens.js';

import { dropReviewStyles } from './drop-review-styles.js';

const NOTE = '#f5c451';

/** Review notes on a drop: annotate toggle, overlay pins and boxes, markdown triggers, tray. */
export const dropAnnotationsStyles = css`
  ${dropReviewStyles}
  .dn-body {
    flex: 1;
    display: flex;
    flex-direction: column;
    position: relative;
    min-height: 0;
    min-width: 0;
  }
  .dn-body[data-floating-tray] > .dn-tray {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 3;
    box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.35);
  }
  .dn-body[data-covered] > :not(.dn-tool, .dn-checker) {
    visibility: hidden;
  }
  .dn-tool {
    position: absolute;
    inset: 0;
    z-index: 4;
    display: flex;
    flex-direction: column;
    overflow: auto;
    background: ${unsafeCSS(colors.bgBase)};
  }
  .dn-count {
    margin-left: 6px;
    padding: 0 6px;
    border-radius: 999px;
    background: ${unsafeCSS(NOTE)};
    color: #0b0e14;
    font-size: 11px;
  }
  .btn[aria-pressed='true'] {
    border-color: ${unsafeCSS(NOTE)};
    color: ${unsafeCSS(NOTE)};
  }
  .dn-stage {
    position: relative;
    min-width: 0;
    min-height: 0;
  }
  .dn-stage.dn-frame {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .dn-stage.dn-frame > .frame {
    min-height: 0;
  }
  .img-preview {
    container-type: size;
  }
  .dn-stage.dn-image {
    line-height: 0;
  }
  .dn-stage.dn-image img {
    display: block;
    max-height: calc(100cqh - 48px);
  }
  .dn-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
    touch-action: none;
  }
  .dn-layer[data-mode='pin'],
  .dn-layer[data-mode='box'] {
    pointer-events: auto;
    cursor: crosshair;
    outline: 2px dashed ${unsafeCSS(NOTE)};
    outline-offset: -2px;
    background: rgba(245, 196, 81, 0.06);
  }
  .dn-pin,
  .dn-box {
    position: absolute;
    box-sizing: border-box;
    pointer-events: none;
  }
  .dn-pin {
    width: 22px;
    height: 22px;
    margin: -11px 0 0 -11px;
    border-radius: 50% 50% 50% 0;
    background: ${unsafeCSS(NOTE)};
    color: #0b0e14;
    font:
      700 11px/22px system-ui,
      sans-serif;
    text-align: center;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  }
  .dn-box {
    border: 2px solid ${unsafeCSS(NOTE)};
    background: rgba(245, 196, 81, 0.12);
  }
  .dn-box > span {
    position: absolute;
    top: -2px;
    left: -2px;
    padding: 0 5px;
    background: ${unsafeCSS(NOTE)};
    color: #0b0e14;
    font:
      700 11px/18px system-ui,
      sans-serif;
  }
  .dn-pin[data-active],
  .dn-box[data-active] {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 2px;
  }
  .dn-shape {
    display: inline-flex;
    gap: 4px;
  }
  .dn-md {
    position: relative;
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .dn-md[data-active] .md-doc-rendered > :hover {
    background: rgba(245, 196, 81, 0.06);
  }
  .md-doc-rendered > [data-dn-notes] {
    box-shadow: -10px 0 0 -7px ${unsafeCSS(NOTE)};
  }
  .md-doc-rendered > [data-dn-flash] {
    background: rgba(245, 196, 81, 0.18);
    transition: background 0.3s;
  }
  .dn-trigger {
    position: absolute;
    z-index: 2;
    min-width: 22px;
    height: 22px;
    padding: 0 6px;
    border: 0;
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(NOTE)};
    color: #0b0e14;
    font:
      700 12px system-ui,
      sans-serif;
    cursor: pointer;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);
  }
  .dn-tray {
    flex: 0 0 auto;
    max-height: 45%;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 12px;
    overflow: auto;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: 12px;
  }
  .dn-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .dn-row > .dn-grow {
    flex: 1 1 140px;
    min-width: 0;
  }
  .dn-tray select,
  .dn-tray textarea {
    box-sizing: border-box;
    max-width: 100%;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    font: inherit;
    padding: 5px 8px;
  }
  .dn-tray textarea {
    width: 100%;
    min-height: 56px;
    resize: vertical;
  }
  .dn-notes {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .dn-note {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 6px 8px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgCard)};
  }
  .dn-note[data-active] {
    border-color: ${unsafeCSS(NOTE)};
  }
  .dn-note-num {
    flex: 0 0 auto;
    font-weight: 700;
    color: ${unsafeCSS(NOTE)};
  }
  .dn-note-main {
    flex: 1;
    min-width: 0;
    appearance: none;
    border: 0;
    padding: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  .dn-where,
  .dn-quote {
    display: block;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .dn-quote {
    font-style: italic;
  }
  .dn-where > strong {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .dn-compose > .dn-row {
    margin: 6px 0;
  }
  .dn-note .btn {
    padding: 2px 6px;
  }
  .dn-notice {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .dn-error {
    color: ${unsafeCSS(colors.statusFail)};
    overflow-wrap: anywhere;
  }
`;
