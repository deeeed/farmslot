import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, shadows } from '../../../styles/theme-tokens.js';

export const nativeInteractiveCardMediaStyles = css`
  .media-strip {
    display: flex;
    gap: 10px;
    overflow-x: auto;
    padding-bottom: 4px;
  }
  .media-tile {
    flex: 0 0 184px;
    display: grid;
    gap: 6px;
    padding: 8px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid #2e2e4f;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    text-align: left;
    cursor: pointer;
    font: inherit;
    transition:
      border-color 0.14s ease,
      background 0.14s ease;
  }
  .media-tile:hover {
    border-color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .media-tile:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accentHover)};
    outline-offset: 2px;
  }
  .media-thumb-wrap {
    position: relative;
    width: 100%;
    height: 112px;
    border-radius: ${unsafeCSS(radii.sm)};
    overflow: hidden;
    background: #0b0b14;
    border: 1px solid #22223a;
    display: grid;
    place-items: center;
  }
  .media-thumb {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .media-video-poster {
    width: 100%;
    height: 100%;
    display: grid;
    place-items: center;
    align-content: center;
    gap: 6px;
    background: radial-gradient(circle at center, rgba(99, 102, 241, 0.22), #0b0b14 75%);
  }
  .media-video-play {
    width: 34px;
    height: 34px;
    border-radius: 999px;
    display: inline-grid;
    place-items: center;
    border: 1px solid rgba(129, 140, 248, 0.55);
    background: rgba(99, 102, 241, 0.24);
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 13px;
  }
  .media-video-meta {
    font-size: 10px;
    font-weight: 600;
    color: ${unsafeCSS(colors.textSecondary)};
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .media-kind-badge {
    position: absolute;
    right: 6px;
    top: 6px;
    padding: 2px 6px;
    border-radius: 999px;
    background: rgba(10, 10, 18, 0.82);
    border: 1px solid rgba(255, 255, 255, 0.16);
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .media-label {
    font-size: ${unsafeCSS(fonts.sizeSm)};
    font-weight: 600;
    color: ${unsafeCSS(colors.textPrimary)};
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .media-caption {
    font-size: 11px;
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .lightbox-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1200;
    background: rgba(6, 6, 12, 0.86);
    display: grid;
    place-items: center;
    padding: 20px;
  }
  .lightbox-dialog {
    width: min(920px, 100%);
    max-height: 90vh;
    overflow: auto;
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid #3a3a64;
    border-radius: ${unsafeCSS(radii.lg)};
    padding: 16px;
    display: grid;
    gap: 12px;
    box-shadow: ${unsafeCSS(shadows.card)};
  }
  .lightbox-media-frame {
    position: relative;
    display: grid;
    place-items: center;
    min-height: 160px;
    border-radius: ${unsafeCSS(radii.md)};
    background: #090910;
    overflow: hidden;
  }
  .lightbox-media {
    width: 100%;
    max-height: 68vh;
    object-fit: contain;
    border-radius: ${unsafeCSS(radii.md)};
    background: #090910;
  }
  .media-hidden {
    opacity: 0;
    pointer-events: none;
  }
  .media-unavailable {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    align-content: center;
    gap: 4px;
    padding: 8px;
    text-align: center;
    font-size: 11px;
    font-weight: 600;
    color: ${unsafeCSS(colors.lifecycleBusy)};
    background: rgba(16, 16, 28, 0.92);
  }
  .lightbox-error {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    padding: 20px 16px;
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid rgba(245, 158, 11, 0.45);
    background: rgba(16, 16, 28, 0.94);
    color: ${unsafeCSS(colors.lifecycleBusy)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
    text-align: center;
  }
`;
