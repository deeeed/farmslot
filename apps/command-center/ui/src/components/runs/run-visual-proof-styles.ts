import { css, unsafeCSS } from 'lit';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

const token = unsafeCSS;

export const runVisualProofStyles = css`
  .visual-proof {
    display: grid;
    gap: ${token(spacing.md)};
    margin-bottom: ${token(spacing.md)};
    padding: ${token(spacing.md)};
    border: 1px solid ${token(colors.accent)}44;
    border-radius: ${token(radii.md)};
    background: ${token(colors.bgCard)};
  }
  .visual-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: ${token(spacing.sm)};
    font-size: ${token(fonts.sizeSm)};
  }
  .visual-empty {
    margin: 0 0 ${token(spacing.sm)};
    font-size: ${token(fonts.sizeXs)};
    color: ${token(colors.textMuted)};
  }
  .visual-pairs {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
    gap: ${token(spacing.md)};
  }
  .visual-pair {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: ${token(spacing.sm)};
  }
  .visual-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(200px, 45%), 1fr));
    gap: ${token(spacing.sm)};
  }
  .visual-tile {
    display: grid;
    gap: 4px;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: ${token(colors.textSecondary)};
    font: inherit;
    font-size: ${token(fonts.sizeXs)};
    text-align: left;
    cursor: pointer;
  }
  .visual-media {
    position: relative;
    display: grid;
    place-items: center;
    height: 150px;
    border: 1px solid ${token(colors.bgCardHover)};
    border-radius: ${token(radii.sm)};
    background: ${token(colors.bgBase)};
    overflow: hidden;
  }
  .visual-pair .visual-media {
    height: 240px;
  }
  .visual-tile:hover .visual-media,
  .visual-tile:focus-visible .visual-media {
    border-color: ${token(colors.accent)};
  }
  .visual-media img,
  .visual-media video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .visual-play {
    position: relative;
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    padding-left: 3px;
    box-sizing: border-box;
    border-radius: 50%;
    background: ${token(colors.accent)};
    color: ${token(colors.bgBase)};
    font-size: 18px;
  }
  .visual-label,
  .visual-step {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .visual-step {
    font-size: 11px;
    opacity: 0.75;
  }
`;
